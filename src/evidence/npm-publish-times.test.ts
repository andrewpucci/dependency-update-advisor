import { expect, test, vi } from 'vite-plus/test';
import { createNpmPublishTimeReader, publishTimestamp } from './npm-publish-times.js';
import { limit } from '../limits.js';
import { researchShares } from '../budget.js';
import { atSettings, LARGE_CHANGE } from '../../tests/support/settings.js';
import { createResearchCache } from './research-cache.js';
import { enrichPolicySignals } from './policy-signals.js';
import { createMalwareReader } from './advisory-read.js';
import { createUpstreamReader } from './upstream-read.js';
import { enrichUpstream } from './upstream.js';
import { upstreamScenario, upstreamTestLimits } from '../../tests/parity/upstream.js';

const limits = {
  maxRequests: 10,
  maxResponseBytes: 2_000_000,
  maxTotalBytes: 4_000_000,
  maxJsonEntries: 10,
  maxJsonDepth: 20,
  maxWork: 2_000_000,
  maxRetainedBytes: 4096,
  requestTimeoutMs: 1000,
  totalTimeoutMs: 10000,
};
const target = {
  name: '@fixture/pkg',
  source: { kind: 'registry', identity: 'https://registry.npmjs.org' },
  versions: ['1.0.0', '2.0.0'],
  evaluationTime: Date.parse('2026-11-07T00:00:00Z'),
};
test.each([
  '2026-02-30T00:00:00Z',
  '2026-01-01T24:00:00Z',
  '2026-01-01T00:00:00+24:00',
  '2026-11-01T00:00:00',
])('invalid calendar/zone timestamp %s cannot become verified release age', (date) =>
  expect(publishTimestamp(date, target.evaluationTime)).toBeNull(),
);
test('proxy and accessor version arrays are rejected before executing traps or network', async () => {
  let trapped = false,
    requests = 0;
  const r = createNpmPublishTimeReader(limits, {
    now: () => 0,
    fetch: async () => {
      requests++;
      return Response.json({});
    },
  });
  if (r.kind !== 'ready') throw new Error('reader');
  const versions = new Proxy(['1.0.0'], {
    ownKeys() {
      trapped = true;
      return ['0', 'length'];
    },
  });
  expect(await r.read({ ...target, versions })).toMatchObject({ kind: 'unavailable' });
  expect(trapped).toBe(false);
  expect(requests).toBe(0);
  r.close();
});
test('timestamp timeout and close cancel even a fetch that ignores AbortSignal', async () => {
  vi.useFakeTimers();
  try {
    for (const action of ['timeout', 'close']) {
      let signal: AbortSignal | undefined;
      const r = createNpmPublishTimeReader(limits, {
        now: () => 0,
        fetch: async (_url, init) => {
          signal = init.signal as AbortSignal;
          return new Promise<Response>(() => {});
        },
      });
      if (r.kind !== 'ready') throw new Error('reader');
      const pending = r.read(target);
      if (action === 'close') r.close();
      else await vi.advanceTimersByTimeAsync(limits.requestTimeoutMs);
      expect(await pending).toMatchObject({
        kind: 'unavailable',
        reason: action === 'close' ? 'unknown' : 'timeout',
      });
      expect(signal?.aborted).toBe(true);
      r.close();
    }
  } finally {
    vi.useRealTimers();
  }
});
test('a deadline exhausted before I/O allocates no cancellation listener', async () => {
  const controller = new AbortController();
  let reads = 0,
    requests = 0;
  const add = vi.spyOn(controller.signal, 'addEventListener');
  const r = createNpmPublishTimeReader(limits, {
    signal: controller.signal,
    now: () => (++reads < 3 ? 0 : limits.totalTimeoutMs + 1),
    fetch: async () => {
      requests++;
      return Response.json({});
    },
  });
  if (r.kind !== 'ready') throw new Error('reader');
  expect(await r.read(target)).toEqual({ kind: 'unavailable', reason: 'timeout' });
  expect(requests).toBe(0);
  expect(add).not.toHaveBeenCalled();
  r.close();
});
test('npm optional timestamp failure cannot erase completed malware coverage', async () => {
  const f = await upstreamScenario();
  const upstreamReader = createUpstreamReader(upstreamTestLimits, { now: () => 0, fetch: f.fetch });
  if (upstreamReader.kind !== 'ready') throw new Error('reader');
  const upstream = await enrichUpstream(f.input, upstreamReader);
  upstreamReader.reader.close();
  if (upstream.kind !== 'enriched') throw new Error('upstream');
  const malware = createMalwareReader(f.advisoryLimits, {
    now: () => 0,
    fetch: async () => Response.json([]),
  });
  const times = createNpmPublishTimeReader(limits, {
    now: () => 0,
    fetch: async () => Response.json({}, { status: 403 }),
  });
  if (malware.kind !== 'ready' || times.kind !== 'ready') throw new Error('reader');
  const out = await enrichPolicySignals(
    {
      ...upstream,
      evaluationTime: target.evaluationTime,
      limits: { ...f.advisoryLimits, maxAttempts: 1000 },
    },
    { malwareReader: malware, publishTimeReader: times },
  );
  malware.close();
  times.close();
  if (out.kind !== 'enriched') throw new Error(JSON.stringify(out));
  expect(
    out.changes
      .filter((c) => c.ecosystem === 'npm')
      .every(
        (c) =>
          c.evidence.malware.status === 'available' &&
          c.evidence.publishTime.status === 'unavailable' &&
          c.evidence.publishTime.reasons[0] === 'permission',
      ),
  ).toBe(true);
});
function response(text: string) {
  const bytes = new TextEncoder().encode(text);
  let position = 0;
  return new Response(
    new ReadableStream({
      pull(c) {
        if (position === bytes.length) c.close();
        else {
          const end = Math.min(bytes.length, position + 17);
          c.enqueue(bytes.slice(position, end));
          position = end;
        }
      },
    }),
    { headers: { 'content-type': 'application/json' } },
  );
}
test('streams full metadata retaining two timestamps despite many skipped entries and split UTF-8', async () => {
  const text = JSON.stringify({
    name: target.name,
    description: '🪼'.repeat(5000),
    versions: { ignored: { readme: 'x'.repeat(10000) } },
    time: {
      ...Object.fromEntries(
        Array.from({ length: 10000 }, (_, i) => ['old-' + i, '2020-01-01T00:00:00Z']),
      ),
      '1.0.0': '2026-10-01T00:00:00Z',
      '2.0.0': '2026-11-01T00:00:00Z',
    },
  });
  let calls = 0;
  const r = createNpmPublishTimeReader(limits, {
    now: () => 0,
    fetch: async (url, init) => {
      calls++;
      expect(new URL(url).origin).toBe('https://registry.npmjs.org');
      expect(init.credentials).toBe('omit');
      return response(text);
    },
  });
  if (r.kind !== 'ready') throw new Error('reader');
  const out = await r.read(target);
  expect(out).toMatchObject({
    kind: 'times',
    times: {
      '1.0.0': Date.parse('2026-10-01T00:00:00Z'),
      '2.0.0': Date.parse('2026-11-01T00:00:00Z'),
    },
  });
  expect(JSON.stringify(out).length).toBeLessThan(limits.maxRetainedBytes);
  expect(await r.read(target)).toEqual(out);
  expect(calls).toBe(1);
  r.close();
});
test.each([
  [
    'duplicate',
    '{"name":"@fixture/pkg","time":{"1.0.0":"2026-01-01T00:00:00Z","1.0.0":"2026-01-02T00:00:00Z"}}',
    'conflict',
  ],
  ['trailing', '{"name":"@fixture/pkg","time":{}} garbage', 'malformed'],
  ['identity', '{"name":"other","time":{}}', 'conflict'],
  ['wrong type', '{"name":"@fixture/pkg","time":[]}', 'malformed'],
  ['truncated', '{"name":"@fixture/pkg","time":', 'malformed'],
])('rejects %s instead of retaining misleading times', async (_name, text, reason) => {
  const r = createNpmPublishTimeReader(limits, { now: () => 0, fetch: async () => response(text) });
  if (r.kind !== 'ready') throw new Error('reader');
  expect(await r.read(target)).toMatchObject({ kind: 'unavailable', reason });
  r.close();
});
test('a future or missing side is unknown without erasing the valid opposite timestamp', async () => {
  const r = createNpmPublishTimeReader(limits, {
    now: () => 0,
    fetch: async () =>
      response(
        JSON.stringify({
          name: target.name,
          time: { '1.0.0': '2026-01-01T00:00:00Z', '2.0.0': '2099-01-01T00:00:00Z' },
        }),
      ),
  });
  if (r.kind !== 'ready') throw new Error('reader');
  expect(await r.read(target)).toMatchObject({
    kind: 'times',
    times: { '1.0.0': Date.parse('2026-01-01T00:00:00Z') },
    reasons: { '2.0.0': 'conflict' },
  });
  r.close();
});
test.each(['maxResponseBytes', 'maxWork', 'maxJsonDepth'] as const)(
  'optional %s exhaustion and invalid/private targets never become success',
  async (field) => {
    let calls = 0;
    const r = createNpmPublishTimeReader(
      { ...limits, [field]: 1 },
      {
        now: () => 0,
        fetch: async () => {
          calls++;
          return response(JSON.stringify({ name: target.name, time: {} }));
        },
      },
    );
    if (r.kind !== 'ready') throw new Error('reader');
    expect(
      await r.read({
        ...target,
        source: { kind: 'registry', identity: 'https://private.example' },
      }),
    ).toMatchObject({ kind: 'unavailable', reason: 'unsupported' });
    expect(calls).toBe(0);
    expect(await r.read(target)).toMatchObject({ kind: 'unavailable', reason: 'budget' });
    r.close();
  },
);

const npmName = '@fixture/pkg';
const npmOtherName = '@fixture/pkx';
const npmBody = (name: string) =>
  JSON.stringify({
    name,
    time: { '1.0.0': '2026-01-01T00:00:00Z', '2.0.0': '2026-02-01T00:00:00Z' },
  });
const npmBodyBytes = Buffer.byteLength(npmBody(npmName));
function npmCachedFetch(calls: string[]) {
  return async (url: string) => {
    calls.push(url);
    const name = decodeURIComponent(url.slice('https://registry.npmjs.org/'.length));
    return new Response(npmBody(name), { headers: { 'content-type': 'application/json' } });
  };
}
test('a cache hit costs no request', async () => {
  const cache = createResearchCache({ maxEntryBytes: 1 << 20, maxTotalBytes: 1 << 22 });
  const calls: string[] = [];
  const deps = { now: () => 0, fetch: npmCachedFetch(calls), cache };
  const a = createNpmPublishTimeReader(limits, deps);
  if (a.kind !== 'ready') throw new Error('reader');
  const expected = await a.read({ ...target, name: npmName });
  a.close();
  const b = createNpmPublishTimeReader({ ...limits, maxRequests: 1 }, deps);
  if (b.kind !== 'ready') throw new Error('reader');
  await b.read({ ...target, name: npmOtherName });
  const hit = await b.read({ ...target, name: npmName });
  b.close();
  expect(expected.kind).toBe('times');
  expect(hit).toEqual(expected);
  expect(calls).toHaveLength(2);
});
test('a cache hit debits no total bytes', async () => {
  const cache = createResearchCache({ maxEntryBytes: 1 << 20, maxTotalBytes: 1 << 22 });
  const calls: string[] = [];
  const deps = { now: () => 0, fetch: npmCachedFetch(calls), cache };
  const a = createNpmPublishTimeReader(limits, deps);
  if (a.kind !== 'ready') throw new Error('reader');
  const expected = await a.read({ ...target, name: npmName });
  a.close();
  const fits = npmBodyBytes + 1;
  const b = createNpmPublishTimeReader(
    { ...limits, maxResponseBytes: fits, maxTotalBytes: fits },
    deps,
  );
  if (b.kind !== 'ready') throw new Error('reader');
  const live = await b.read({ ...target, name: npmOtherName });
  const hit = await b.read({ ...target, name: npmName });
  b.close();
  expect(live.kind).toBe('times');
  expect(hit).toEqual(expected);
  expect(calls).toHaveLength(2);
});
test('a cached response still respects the per-response cap', async () => {
  const cache = createResearchCache({ maxEntryBytes: 1 << 20, maxTotalBytes: 1 << 22 });
  const calls: string[] = [];
  const deps = { now: () => 0, fetch: npmCachedFetch(calls), cache };
  const a = createNpmPublishTimeReader(limits, deps);
  if (a.kind !== 'ready') throw new Error('reader');
  await a.read({ ...target, name: npmName });
  a.close();
  const small = npmBodyBytes - 1;
  const c = createNpmPublishTimeReader(
    { ...limits, maxResponseBytes: small, maxTotalBytes: small },
    deps,
  );
  if (c.kind !== 'ready') throw new Error('reader');
  const result = await c.read({ ...target, name: npmName });
  c.close();
  expect(result).toEqual({ kind: 'unavailable', reason: 'budget' });
  expect(calls).toHaveLength(1);
});
// R1 (#276) spent the work cap after 61 of 105 members, then sent 44 more requests that each
// stopped on their first parser token. A spent cap or byte share now refuses the lookup unsent.
test.each(['maxWork', 'maxTotalBytes'] as const)(
  'once %s is spent, the next lookup is refused with budget and never sent',
  async (field) => {
    const calls: string[] = [];
    const small = Buffer.byteLength(npmBody('fixture-a'));
    const r = createNpmPublishTimeReader(
      {
        ...limits,
        maxRetainedBytes: 1 << 20,
        // Room for the first, small packument only; the second is padded far past either cap.
        ...(field === 'maxWork'
          ? { maxWork: 1000 }
          : { maxResponseBytes: 2 * small, maxTotalBytes: 2 * small }),
      },
      {
        now: () => 0,
        fetch: async (url) => {
          calls.push(url);
          const name = decodeURIComponent(url.slice('https://registry.npmjs.org/'.length));
          const body = JSON.parse(npmBody(name)) as Record<string, unknown>;
          if (name !== 'fixture-a') body.pad = Array.from({ length: 5000 }, () => 0);
          return response(JSON.stringify(body));
        },
      },
    );
    if (r.kind !== 'ready') throw new Error('reader');
    expect(await r.read({ ...target, name: 'fixture-a' })).toMatchObject({ kind: 'times' });
    expect(await r.read({ ...target, name: 'fixture-b' })).toEqual({
      kind: 'unavailable',
      reason: 'budget',
    });
    expect(calls).toHaveLength(2);
    expect(await r.read({ ...target, name: 'fixture-c' })).toEqual({
      kind: 'unavailable',
      reason: 'budget',
    });
    r.close();
    expect(calls).toHaveLength(2);
  },
);
test.each(['maxWork', 'maxTotalBytes'] as const)(
  'a read that spends exactly %s leaves the next lookup unsent',
  async (field) => {
    const calls: string[] = [];
    const fetch = async (url: string) => {
      calls.push(url);
      return response(npmBody(decodeURIComponent(url.slice('https://registry.npmjs.org/'.length))));
    };
    const exact = async (cap: number) => {
      const r = createNpmPublishTimeReader(
        {
          ...limits,
          maxRetainedBytes: 1 << 20,
          ...(field === 'maxWork'
            ? { maxWork: cap }
            : { maxResponseBytes: cap, maxTotalBytes: cap }),
        },
        { now: () => 0, fetch },
      );
      if (r.kind !== 'ready') throw new Error('reader');
      return r;
    };
    // The smallest cap the first packument fits is exactly what it spends.
    let cap = field === 'maxWork' ? 1 : Buffer.byteLength(npmBody('fixture-a'));
    for (;;) {
      const probe = await exact(cap);
      const fits = (await probe.read({ ...target, name: 'fixture-a' })).kind === 'times';
      probe.close();
      if (fits) break;
      cap++;
    }
    calls.length = 0;
    const r = await exact(cap);
    expect(await r.read({ ...target, name: 'fixture-a' })).toMatchObject({ kind: 'times' });
    expect(await r.read({ ...target, name: 'fixture-b' })).toEqual({
      kind: 'unavailable',
      reason: 'budget',
    });
    r.close();
    expect(calls).toHaveLength(1);
  },
);
test('the publish-time request share allows exactly its count and refuses the next lookup unsent', async () => {
  const cap = limit('evidence.allocation.signals.readers.publishTimes.maxRequests');
  const calls: string[] = [];
  const r = createNpmPublishTimeReader(
    { ...limits, maxRequests: cap, maxRetainedBytes: 1 << 20 },
    { now: () => 0, fetch: npmCachedFetch(calls) },
  );
  if (r.kind !== 'ready') throw new Error('reader');
  for (let i = 0; i < cap; i++)
    expect(await r.read({ ...target, name: `fixture-pkg-${i}` })).toMatchObject({ kind: 'times' });
  expect(await r.read({ ...target, name: `fixture-pkg-${cap}` })).toMatchObject({
    kind: 'unavailable',
    reason: 'budget',
  });
  r.close();
  expect(calls).toHaveLength(cap);
});

async function expectPublishTimeShare(total: number) {
  const half = Math.floor(total / 2);
  // The first body spends half the share; the second spends `second` bytes more.
  const secondRead = async (second: number) => {
    const sized = (name: string, bytes: number) => {
      const body = (pad: number) =>
        JSON.stringify({ ...JSON.parse(npmBody(name)), pad: 'x'.repeat(pad) });
      return new Response(body(bytes - Buffer.byteLength(body(0))), {
        headers: { 'content-type': 'application/json' },
      });
    };
    const r = createNpmPublishTimeReader(
      { ...limits, maxResponseBytes: total, maxTotalBytes: total, maxRetainedBytes: 1 << 20 },
      {
        now: () => 0,
        fetch: async (url) =>
          sized(
            decodeURIComponent(url.slice('https://registry.npmjs.org/'.length)),
            url.endsWith('fixture-a') ? half : second,
          ),
      },
    );
    if (r.kind !== 'ready') throw new Error('reader');
    const first = await r.read({ ...target, name: 'fixture-a' });
    const next = await r.read({ ...target, name: 'fixture-b' });
    r.close();
    return { first, next };
  };
  expect((await secondRead(total - half)).next).toMatchObject({ kind: 'times' });
  expect((await secondRead(total - half + 1)).next).toEqual({
    kind: 'unavailable',
    reason: 'budget',
  });
}

test('the publish-time byte share allows exactly its total and refuses the read that exceeds it', async () => {
  await expectPublishTimeShare(
    limit('evidence.allocation.signals.readers.publishTimes.maxTotalBytes'),
  );
});

test('a cache hit leaves the total-byte share for later live reads', async () => {
  const cache = createResearchCache({ maxEntryBytes: 1 << 20, maxTotalBytes: 1 << 22 });
  const calls: string[] = [];
  const deps = { now: () => 0, fetch: npmCachedFetch(calls), cache };
  const a = createNpmPublishTimeReader(limits, deps);
  if (a.kind !== 'ready') throw new Error('reader');
  await a.read({ ...target, name: npmName });
  a.close();
  const fits = Buffer.byteLength(npmBody(npmOtherName)) + 1;
  const b = createNpmPublishTimeReader(
    { ...limits, maxResponseBytes: fits, maxTotalBytes: fits },
    deps,
  );
  if (b.kind !== 'ready') throw new Error('reader');
  const hit = await b.read({ ...target, name: npmName });
  const live = await b.read({ ...target, name: npmOtherName });
  b.close();
  expect(hit.kind).toBe('times');
  expect(live.kind).toBe('times');
  expect(calls).toHaveLength(2);
});

// Test 1 (SPEC-limit-register Verification, Amended L12): below its default, the byte share the
// run gives the reader is the setting, and the reader stops there with budget.
test('limits.evidenceBytes.publishTimeSignal below its default: the publish-time reader stops at the setting with budget', async () => {
  const total = 3 * 256 * 1024;
  expect(total).toBeLessThan(
    limit('evidence.allocation.signals.readers.publishTimes.maxTotalBytes'),
  );
  await atSettings({ 'limits.evidenceBytes.publishTimeSignal': total }, async () => {
    const share = researchShares(LARGE_CHANGE).signals.readers.publishTimes.maxTotalBytes;
    expect(share).toBe(total);
    await expectPublishTimeShare(share);
  });
});

test('a body that sends one chunk and then stalls past the request timeout is a timeout, and its source is cancelled', async () => {
  let cancelled = false;
  // The per-response cap is the share (#480), so nothing but the timeout stops a stalled body.
  const share = 50_000_000;
  const reader = createNpmPublishTimeReader(
    { ...limits, maxResponseBytes: share, maxTotalBytes: share, requestTimeoutMs: 200 },
    {
      now: () => Date.now(),
      fetch: async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"name":"p","versions":{"pad":"xxxx'));
            },
            cancel() {
              cancelled = true;
            },
          }),
          { headers: { 'content-type': 'application/json' } },
        ),
    },
  );
  if (reader.kind !== 'ready') throw new Error('reader');
  const result = await reader.read({ ...target, name: 'p', versions: ['1.0.0'] });
  reader.close();
  expect(result).toEqual({ kind: 'unavailable', reason: 'timeout' });
  expect(cancelled).toBe(true);
});
