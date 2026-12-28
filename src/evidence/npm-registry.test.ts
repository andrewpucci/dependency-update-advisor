import { describe, expect, test, vi } from 'vite-plus/test';
import { createNpmRegistryReader, interpretNpmLifecycle } from './npm-registry.js';
import { createResearchCache } from './research-cache.js';
import type { PacketChange, NpmSide } from '../schema.js';
import type { NpmNode } from './npm.js';
import { limit } from '../limits.js';
import { researchShares } from '../budget.js';
import { w2EvidenceLimits } from '../collection.js';
import { atSettings, LARGE_CHANGE } from '../../tests/support/settings.js';

const integrity = 'sha512-' + Buffer.alloc(64, 7).toString('base64');
const request = {
  name: '@fixture/widget',
  version: '1.2.3',
  integrity,
  source: {
    kind: 'registry',
    identity: 'https://registry.npmjs.org/@fixture/widget/-/widget-1.2.3.tgz',
  },
};
const limits = {
  maxRequests: 10,
  maxResponseBytes: 50_000,
  maxTotalBytes: 500_000,
  maxJsonEntries: 10_000,
  maxJsonDepth: 32,
  maxRetainedBytes: 500_000,
  requestTimeoutMs: 1000,
  totalTimeoutMs: 10_000,
};
function document(extra = {}) {
  return {
    _id: '@fixture/widget@1.2.3',
    name: request.name,
    version: request.version,
    dist: { integrity },
    scripts: { test: 'node --test' },
    ...extra,
  };
}
function reader(response: unknown = document(), overrides = {}) {
  const calls: { url: string; init: RequestInit }[] = [];
  const created = createNpmRegistryReader(
    { ...limits, ...overrides },
    {
      now: () => 0,
      fetch: async (url, init) => {
        calls.push({ url, init });
        return response instanceof Response
          ? response
          : new Response(JSON.stringify(response), {
              headers: { 'content-type': 'application/json' },
            });
      },
    },
  );
  if (created.kind !== 'ready') throw new Error('expected reader');
  return { ...created, calls };
}

test('reads full exact-version metadata using a locally constructed credential-free request', async () => {
  const f = reader();
  const result = await f.read(request);
  expect(result.kind).toBe('metadata');
  expect(f.calls).toHaveLength(1);
  expect(f.calls[0].url).toBe('https://registry.npmjs.org/%40fixture%2Fwidget/1.2.3');
  expect(f.calls[0].init).toMatchObject({
    method: 'GET',
    redirect: 'manual',
    credentials: 'omit',
    headers: { accept: 'application/json' },
  });
  expect(JSON.stringify(f.calls)).not.toContain('Authorization');
  if (result.kind === 'metadata') {
    expect(result.document.name).toBe(request.name);
    expect(Object.isFrozen(result.document)).toBe(true);
  }
});

test.each([
  ['wrong version', document({ version: '9.9.9' })],
  ['wrong name', document({ name: 'other' })],
  [
    'wrong integrity',
    document({ dist: { integrity: 'sha512-' + Buffer.alloc(64, 2).toString('base64') } }),
  ],
  [
    'abbreviated content',
    new Response(JSON.stringify(document()), {
      headers: { 'content-type': 'application/vnd.npm.install-v1+json' },
    }),
  ],
  ['abbreviated object', document({ _id: undefined })],
  [
    'redirect',
    new Response(null, { status: 302, headers: { location: 'https://example.com/private' } }),
  ],
])('keeps %s unresolved', async (_name, value) => {
  const result = await reader(value).read(request);
  expect(result.kind).toBe('unavailable');
});

test('never contacts a custom/private source or queries an unbound artifact', async () => {
  const f = reader();
  for (const identity of [
    'https://private.example/widget.tgz',
    'https://user:password@registry.npmjs.org/widget.tgz',
  ]) {
    expect(await f.read({ ...request, source: { kind: 'registry', identity } })).toMatchObject({
      kind: 'unavailable',
      reason: 'unsupported',
    });
  }
  expect(await f.read({ ...request, integrity: null })).toMatchObject({
    kind: 'unavailable',
    reason: 'missing',
  });
  expect(f.calls).toHaveLength(0);
});

test('binds every cached use to its own integrity and keeps caches attempt-local', async () => {
  const f = reader();
  expect((await f.read(request)).kind).toBe('metadata');
  expect((await f.read(request)).kind).toBe('metadata');
  expect(f.calls).toHaveLength(1);
  expect(
    await f.read({ ...request, integrity: 'sha512-' + Buffer.alloc(64, 3).toString('base64') }),
  ).toMatchObject({ kind: 'unavailable', reason: 'conflict' });
  const other = reader();
  expect((await other.read(request)).kind).toBe('metadata');
  expect(other.calls).toHaveLength(1);
});

test('matches sha1 integrity against dist.shasum', async () => {
  const sha = Buffer.alloc(20, 6);
  const result = await reader(document({ dist: { shasum: sha.toString('hex') } })).read({
    ...request,
    integrity: 'sha1-' + sha.toString('base64'),
  });
  expect(result.kind).toBe('metadata');
});

test.each([
  { maxResponseBytes: 8 },
  { maxRetainedBytes: 8 },
  { maxJsonEntries: 1 },
  { maxJsonDepth: 1 },
])('enforces response, retention, entry, and depth bounds: %j', async (override) => {
  expect(await reader(document(), override).read(request)).toMatchObject({
    kind: 'unavailable',
    reason: 'budget',
  });
});

const jsonInit = { headers: { 'content-type': 'application/json' } };
function versionRequest(version: string) {
  return { ...request, version };
}
function versionDocument(version: string, extra = {}) {
  return document({ _id: `@fixture/widget@${version}`, version, ...extra });
}
// A reader whose fetch answers with `body(version)` for the exact version each request asks for.
function versionedReader(overrides: Partial<typeof limits>, body: (version: string) => Response) {
  const calls: string[] = [];
  const created = createNpmRegistryReader(
    { ...limits, ...overrides },
    {
      now: () => 0,
      fetch: async (url) => {
        calls.push(url);
        return body(decodeURIComponent(url.slice(url.lastIndexOf('/') + 1)));
      },
    },
  );
  if (created.kind !== 'ready') throw new Error('expected reader');
  return { ...created, calls };
}
// A document whose serialized body is exactly `bytes` long.
function sizedResponse(version: string, bytes: number) {
  const body = (pad: number) => JSON.stringify(versionDocument(version, { pad: 'x'.repeat(pad) }));
  return new Response(body(bytes - Buffer.byteLength(body(0))), jsonInit);
}
async function expectRequestShare(cap: number) {
  const f = versionedReader(
    { maxRequests: cap },
    (version) => new Response(JSON.stringify(versionDocument(version)), jsonInit),
  );
  for (let i = 0; i < cap; i++)
    expect(await f.read(versionRequest(`1.0.${i}`))).toMatchObject({ kind: 'metadata' });
  expect(await f.read(versionRequest(`1.0.${cap}`))).toMatchObject({
    kind: 'unavailable',
    reason: 'budget',
  });
  expect(f.calls).toHaveLength(cap);
}
// The first read spends half the share; the second spends `second` more bytes.
async function secondReadAfterHalfShare(total: number, second: number) {
  const half = Math.floor(total / 2);
  const f = versionedReader(
    { maxResponseBytes: total, maxTotalBytes: total, maxRetainedBytes: 2 * total },
    (version) => sizedResponse(version, version === '1.2.3' ? half : second),
  );
  expect(await f.read(versionRequest('1.2.3'))).toMatchObject({ kind: 'metadata' });
  return f.read(versionRequest('1.2.4'));
}
async function expectByteShare(total: number) {
  const half = Math.floor(total / 2);
  expect(await secondReadAfterHalfShare(total, total - half)).toMatchObject({ kind: 'metadata' });
  expect(await secondReadAfterHalfShare(total, total - half + 1)).toMatchObject({
    kind: 'unavailable',
    reason: 'budget',
  });
}

test('a response exactly at the envelope per-response cap reads; one byte more fails only that read', async () => {
  const cap = limit('evidence.envelope.maxResponseBytes');
  const f = versionedReader(
    { maxResponseBytes: cap, maxTotalBytes: cap * 4, maxRetainedBytes: cap * 4 },
    (version) => sizedResponse(version, version === '1.2.4' ? cap + 1 : cap),
  );
  expect(await f.read(versionRequest('1.2.3'))).toMatchObject({ kind: 'metadata' });
  expect(await f.read(versionRequest('1.2.4'))).toMatchObject({
    kind: 'unavailable',
    reason: 'budget',
  });
  expect(await f.read(versionRequest('1.2.5'))).toMatchObject({ kind: 'metadata' });
});

test('the registry request share allows exactly its count and refuses the next read unsent', async () => {
  await expectRequestShare(limit('evidence.allocation.registry.maxRequests'));
});

test('the registry byte share allows exactly its total and refuses the read that exceeds it', async () => {
  await expectByteShare(limit('evidence.allocation.registry.maxTotalBytes'));
});

test('the signals registry request share allows exactly its count and refuses the next read unsent', async () => {
  await expectRequestShare(limit('evidence.allocation.signals.readers.registry.maxRequests'));
});

test('the signals registry byte share allows exactly its total and refuses the read that exceeds it', async () => {
  await expectByteShare(limit('evidence.allocation.signals.readers.registry.maxTotalBytes'));
});

test('registry JSON entries at the cap parse and one more entry is a budget failure', async () => {
  const cap = limit('w2.registry.maxJsonEntries');
  // Root has six values (_id, name, version, dist, scripts, pad), dist and scripts one each,
  // and the pad array one per element.
  const withEntries = (entries: number) => document({ pad: Array(entries - 8).fill(0) });
  // The cap is the CPU harm point (L11, 2026-11-28), above what a document at the byte caps can
  // hold, so they are lifted to reach it: each padding entry takes 2 bytes.
  const roomy = {
    maxJsonEntries: cap,
    maxResponseBytes: 4 * cap,
    maxTotalBytes: 8 * cap,
    maxRetainedBytes: 4 * cap,
  };
  expect(await reader(withEntries(cap), roomy).read(request)).toMatchObject({ kind: 'metadata' });
  expect(await reader(withEntries(cap + 1), roomy).read(request)).toMatchObject({
    kind: 'unavailable',
    reason: 'budget',
  });
}, 60_000);

test('registry JSON nesting at the depth cap parses and one level deeper is a budget failure', async () => {
  const cap = limit('w2.registry.maxJsonDepth');
  // The root is depth 1, so a chain of `levels` empty objects under pad reaches depth 1 + levels.
  const chain = (levels: number) => {
    let value: Record<string, unknown> = {};
    for (let i = 1; i < levels; i++) value = { x: value };
    return value;
  };
  expect(await reader(document({ pad: chain(cap - 1) })).read(request)).toMatchObject({
    kind: 'metadata',
  });
  expect(await reader(document({ pad: chain(cap) })).read(request)).toMatchObject({
    kind: 'unavailable',
    reason: 'budget',
  });
});

test('an integrity string at the code-unit cap binds and one more code unit is malformed', async () => {
  const cap = limit('npm.maxIntegrityCodeUnits');
  // Whitespace-separated hash tokens are trimmed and split, so padding with spaces keeps the hash.
  const padded = (length: number) => integrity.padEnd(length);
  expect(
    await reader(document({ dist: { integrity: padded(cap) } })).read({
      ...request,
      integrity: padded(cap),
    }),
  ).toMatchObject({ kind: 'metadata' });
  expect(await reader().read({ ...request, integrity: padded(cap + 1) })).toMatchObject({
    kind: 'unavailable',
    reason: 'malformed',
  });
});

test('a request budget stops subsequent uncached reads', async () => {
  const f = reader(document(), { maxRequests: 1 });
  await f.read(request);
  expect(await f.read({ ...request, version: '1.2.4' })).toMatchObject({
    kind: 'unavailable',
    reason: 'budget',
  });
  expect(f.calls).toHaveLength(1);
});

test('cancellation stops an ignored fetch and all subsequent reads', async () => {
  const controller = new AbortController();
  let calls = 0;
  const created = createNpmRegistryReader(limits, {
    now: () => 0,
    signal: controller.signal,
    fetch: async () => {
      calls++;
      return new Promise<Response>(() => {});
    },
  });
  if (created.kind !== 'ready') throw new Error('expected reader');
  const pending = created.read(request);
  controller.abort();
  expect(await pending).toMatchObject({ kind: 'unavailable', reason: 'unknown' });
  expect(await created.read(request)).toMatchObject({ kind: 'unavailable', reason: 'unknown' });
  expect(calls).toBe(1);
});

test('request deadlines bound a fetch and stalled body even when transport ignores abort', async () => {
  vi.useFakeTimers();
  try {
    for (const fetch of [
      async () => new Promise<Response>(() => {}),
      async () =>
        new Response(new ReadableStream({ pull: () => new Promise(() => {}) }), {
          headers: { 'content-type': 'application/json' },
        }),
    ]) {
      const created = createNpmRegistryReader(limits, { now: () => 0, fetch });
      if (created.kind !== 'ready') throw new Error('expected reader');
      const pending = created.read(request);
      await vi.advanceTimersByTimeAsync(limits.requestTimeoutMs);
      expect(await pending).toMatchObject({ kind: 'unavailable', reason: 'timeout' });
    }
  } finally {
    vi.useRealTimers();
  }
});

test('total deadlines and byte exhaustion stop later requests', async () => {
  let time = 0,
    calls = 0;
  const created = createNpmRegistryReader(limits, {
    now: () => time,
    fetch: async () => {
      calls++;
      return new Response(JSON.stringify(document()), {
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  if (created.kind !== 'ready') throw new Error('expected reader');
  time = limits.totalTimeoutMs;
  expect(await created.read(request)).toMatchObject({ reason: 'timeout' });
  expect(calls).toBe(0);
  const size = Buffer.byteLength(JSON.stringify(document()));
  const f = reader(document(), { maxResponseBytes: size + 1, maxTotalBytes: 2 * size - 1 });
  expect((await f.read(request)).kind).toBe('metadata');
  expect(await f.read({ ...request, version: '1.2.4' })).toMatchObject({ reason: 'budget' });
  expect(await f.read({ ...request, version: '1.2.5' })).toMatchObject({ reason: 'budget' });
  expect(f.calls).toHaveLength(2);
});

function routed(respond: (url: string) => Response, overrides = {}) {
  const urls: string[] = [];
  const created = createNpmRegistryReader(
    { ...limits, ...overrides },
    {
      now: () => 0,
      fetch: async (url) => {
        urls.push(url);
        return respond(url);
      },
    },
  );
  if (created.kind !== 'ready') throw new Error('expected reader');
  return { ...created, urls };
}
function json(value: unknown) {
  return new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });
}

test('an oversized response fails only its own read', async () => {
  const small = document({ _id: '@fixture/widget@1.2.4', version: '1.2.4' });
  const f = routed(
    (url) => (url.endsWith('/1.2.3') ? json(document({ padding: 'x'.repeat(1000) })) : json(small)),
    { maxResponseBytes: Buffer.byteLength(JSON.stringify(small)) + 1 },
  );
  expect(await f.read(request)).toMatchObject({ kind: 'unavailable', reason: 'budget' });
  expect((await f.read({ ...request, version: '1.2.4' })).kind).toBe('metadata');
  expect(f.urls).toHaveLength(2);
});

test('a failed identity is reused within the attempt instead of fetched again', async () => {
  const f = routed(() => new Response('', { status: 404 }));
  expect(await f.read(request)).toMatchObject({ kind: 'unavailable', reason: 'missing' });
  expect(await f.read(request)).toMatchObject({ kind: 'unavailable', reason: 'missing' });
  expect(f.urls).toHaveLength(1);
  expect(await f.read({ ...request, version: '1.2.4' })).toMatchObject({ reason: 'missing' });
  expect(f.urls).toHaveLength(2);
});

test('a rate-limited response stops subsequent reads', async () => {
  const f = routed(() => new Response('', { status: 429 }));
  for (const version of ['1.2.3', '1.2.4', '1.2.5'])
    expect(await f.read({ ...request, version })).toMatchObject({
      kind: 'unavailable',
      reason: 'rate_limit',
    });
  expect(f.urls).toHaveLength(1);
});

test('rejects hostile descriptors without invoking them', async () => {
  let invoked = false;
  const value = {
    ...request,
    get integrity() {
      invoked = true;
      throw new Error('sensitive');
    },
  };
  const result = await reader().read(value);
  expect(result).toEqual({ kind: 'unavailable', reason: 'malformed' });
  expect(invoked).toBe(false);
});

test('disposes an unexpected redirect body without reading it', async () => {
  let cancelled = false;
  const response = new Response(
    new ReadableStream({
      cancel() {
        cancelled = true;
      },
    }),
    {
      status: 302,
      headers: { location: 'http://localhost/private' },
    },
  );
  expect(await reader(response).read(request)).toMatchObject({ reason: 'unsupported' });
  expect(cancelled).toBe(true);
});

async function lifecycleSide(
  version: string,
  signal: boolean | null,
  scripts: Record<string, string> = {},
  extra = {},
) {
  const instance: NpmSide = {
    root: '.',
    lockPath: 'node_modules/widget',
    name: request.name,
    version,
    source: { ...request.source, kind: 'registry' },
    sourceId: version === '1.2.2' ? 'base-lock' : 'head-lock',
  };
  const metadata = await reader(
    document({ _id: request.name + '@' + version, version, scripts, ...extra }),
  ).read({ ...request, version });
  const node: NpmNode = {
    instance,
    integrity,
    hasInstallScript: signal,
    dependencies: {},
    optionalDependencies: {},
    peerDependencies: {},
    link: null,
  };
  return { node, metadata };
}
function lifecycleChange(from: NpmSide | null, to: NpmSide | null): PacketChange {
  return {
    id: 'changed-widget',
    ecosystem: 'npm',
    kind: from ? (to ? 'update' : 'removal') : 'addition',
    role: 'transitive',
    from,
    to,
    evidence: {},
  };
}

test.each([null, false])(
  'no explicit command is complete with a %s lock signal and full bound metadata',
  async (signal) => {
    const head = await lifecycleSide('1.2.3', signal);
    const result = interpretNpmLifecycle(lifecycleChange(null, head.node.instance), { head });
    expect(result.change.evidence.installScript).toMatchObject({
      status: 'available',
      reasons: [],
    });
    expect(result.findings).toContainEqual(
      expect.objectContaining({
        kind: 'informational',
        detail: expect.stringContaining('implicit'),
        rationale:
          'This review sees only the install scripts a package declares, not those npm runs on its own.',
      }),
    );
    expect(result.findings.some((f) => f.kind === 'supplyChainChange')).toBe(false);
  },
);

test.each([
  [null, { install: 'node setup.js' }, {}],
  [true, {}, {}],
  [false, {}, { gypfile: true }],
] as const)(
  'conflicting lock and command facts stay unresolved (%s)',
  async (signal, scripts, extra) => {
    const head = await lifecycleSide('1.2.3', signal, scripts, extra);
    const result = interpretNpmLifecycle(lifecycleChange(null, head.node.instance), { head });
    expect(result.change.evidence.installScript.status).not.toBe('available');
    expect(result.change.evidence.installScript.reasons).toContain('conflict');
    expect(result.findings.some((f) => f.kind === 'supplyChainChange')).toBe(false);
  },
);

test('changed commands under an unchanged true flag produce a finding bound to both sides', async () => {
  const base = await lifecycleSide('1.2.2', true, { install: 'node old.js' });
  const head = await lifecycleSide('1.2.3', true, { install: 'node new.js' });
  const change = lifecycleChange(base.node.instance, head.node.instance);
  const result = interpretNpmLifecycle(change, { base, head });
  expect(result.change.evidence.installScript.status).toBe('available');
  expect(result.findings).toContainEqual(
    expect.objectContaining({
      kind: 'supplyChainChange',
      rationale: 'The proposed version adds or changes an install script.',
      change: 'install_script',
      memberId: change.id,
      references: result.change.evidence.installScript.sourceIds,
    }),
  );
  expect(
    result.sources.flatMap((s) => (s.provenance.kind === 'upstream' ? s.provenance.subjects : [])),
  ).toEqual(
    expect.arrayContaining([
      { memberId: change.id, side: 'base', value: '1.2.2' },
      { memberId: change.id, side: 'head', value: '1.2.3' },
    ]),
  );
  expect(change.evidence).toEqual({});
});

test('a missing side never becomes a verified changed-script finding', async () => {
  const head = await lifecycleSide('1.2.3', true, { install: 'node new.js' });
  const base = await lifecycleSide('1.2.2', true, { install: 'node old.js' });
  const result = interpretNpmLifecycle(lifecycleChange(base.node.instance, head.node.instance), {
    head,
  });
  expect(result.change.evidence.installScript.status).toBe('partial');
  expect(result.findings.some((f) => f.kind === 'supplyChainChange')).toBe(false);
});

test('removed commands and removed packages are observations, not proposed-risk findings', async () => {
  const base = await lifecycleSide('1.2.2', true, { install: 'node old.js' });
  const head = await lifecycleSide('1.2.3', null);
  for (const change of [
    lifecycleChange(base.node.instance, head.node.instance),
    lifecycleChange(base.node.instance, null),
  ]) {
    const result = interpretNpmLifecycle(change, { base, head });
    expect(result.change.evidence.installScript.status).toBe('available');
    expect(result.findings.some((f) => f.kind === 'supplyChainChange')).toBe(false);
    expect(result.findings).toContainEqual(
      expect.objectContaining({
        kind: 'informational',
        detail: expect.stringContaining('removed'),
        rationale: 'Removes a package or some of its declared install scripts.',
      }),
    );
  }
});

test('identical commands do not produce a changed-script finding and command text never enters excerpts', async () => {
  const command = 'node setup.js\nnode finish.js';
  const base = await lifecycleSide('1.2.2', true, { install: command });
  const head = await lifecycleSide('1.2.3', true, { install: command }, { gypfile: true });
  const result = interpretNpmLifecycle(lifecycleChange(base.node.instance, head.node.instance), {
    base,
    head,
  });
  expect(result.change.evidence.installScript.status).toBe('available');
  expect(result.findings.some((f) => f.kind === 'supplyChainChange')).toBe(false);
  expect(JSON.stringify(result.sources)).not.toContain('setup.js');
});

test('declarations retain empty evidence and acquire no lifecycle claims', () => {
  const change: PacketChange = {
    id: 'declaration',
    ecosystem: 'npm',
    basis: 'declaration',
    role: 'direct',
    kind: 'addition',
    from: null,
    to: { root: '.', name: 'widget', specifiers: { dependencies: '^1' }, sourceId: 'manifest' },
    evidence: {},
  };
  expect(interpretNpmLifecycle(change, {})).toEqual({ change, sources: [], findings: [] });
});

describe('run-scoped research cache', () => {
  const other = { ...request, name: '@fixture/other', version: '2.0.0' };
  const otherDocument = document({
    _id: '@fixture/other@2.0.0',
    name: other.name,
    version: other.version,
  });
  const json = (value: unknown) =>
    new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });
  const setup = () => {
    const cache = createResearchCache({ maxEntryBytes: 1 << 20, maxTotalBytes: 1 << 22 });
    const fetch = vi.fn(async (url: string) =>
      json(url.includes('other') ? otherDocument : document()),
    );
    const open = (overrides = {}) => {
      const created = createNpmRegistryReader(
        { ...limits, ...overrides },
        { now: () => 0, fetch, cache },
      );
      if (created.kind !== 'ready') throw new Error('expected reader');
      return created;
    };
    return { fetch, open };
  };
  const size = Buffer.byteLength(JSON.stringify(document()));

  test('a cache hit costs no request', async () => {
    const { fetch, open } = setup();
    expect((await open().read(request)).kind).toBe('metadata');
    const b = open({ maxRequests: 1 });
    expect((await b.read(other)).kind).toBe('metadata');
    expect((await b.read(request)).kind).toBe('metadata');
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  test('a cache hit debits no total bytes', async () => {
    const { open } = setup();
    await open().read(request);
    const cap = Math.max(size, Buffer.byteLength(JSON.stringify(otherDocument))) + 1;
    const b = open({ maxResponseBytes: cap, maxTotalBytes: cap });
    expect((await b.read(other)).kind).toBe('metadata');
    expect((await b.read(request)).kind).toBe('metadata');
  });

  test('a cached response still respects the per-response cap', async () => {
    const { fetch, open } = setup();
    await open().read(request);
    expect(await open({ maxResponseBytes: size - 1 }).read(request)).toEqual({
      kind: 'unavailable',
      reason: 'budget',
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

// Test 1 (SPEC-limit-register Verification, Amended L12): below its default, the byte share the
// run gives the reader is the setting, and the reader stops there with budget.
test('limits.evidenceBytes.registry below its default: the collection registry reader stops at the setting with budget', async () => {
  const total = 2 * 1024 * 1024;
  expect(total).toBeLessThan(limit('evidence.allocation.registry.maxTotalBytes'));
  await atSettings({ 'limits.evidenceBytes.registry': total }, async () => {
    expect(w2EvidenceLimits().registry.maxTotalBytes).toBe(total);
    await expectByteShare(w2EvidenceLimits().registry.maxTotalBytes);
  });
});
test('limits.evidenceBytes.registrySignal below its default: the signals registry reader stops at the setting with budget', async () => {
  const total = 1024 * 1024;
  expect(total).toBeLessThan(limit('evidence.allocation.signals.readers.registry.maxTotalBytes'));
  await atSettings({ 'limits.evidenceBytes.registrySignal': total }, async () => {
    const share = researchShares(LARGE_CHANGE).signals.readers.registry.maxTotalBytes;
    expect(share).toBe(total);
    await expectByteShare(share);
  });
});
