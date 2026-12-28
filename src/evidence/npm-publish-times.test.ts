import { expect, test, vi } from 'vite-plus/test';
import {
  createNpmPublishTimeReader,
  publishTimeCharge,
  publishTimestamp,
} from './npm-publish-times.js';
import { limit, WORK_SUB_UNITS } from '../limits.js';
import { packetLimits } from '../schema.js';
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
  ...publishTimeCharge(),
};
/**
 * A test charge at a scale of 1 (#523, H3): a read 100 sub-units, a token 1 and a byte 1, so a
 * whole-unit cap falls on any total, and the least a read can spend (102) is more than a 17-byte
 * chunk of `response` charges, so a read stopped by the cap leaves less than that least.
 */
const SMALL_CHARGE = { workScale: 1, readWork: 100, tokenWork: 1, byteWork: 1 };
const SMALL_LEAST = SMALL_CHARGE.readWork + SMALL_CHARGE.tokenWork + SMALL_CHARGE.byteWork;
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
test('a body that ends partway through a character is malformed, not read as times', async () => {
  const body = new TextEncoder().encode(npmBody(target.name));
  const read = async (tail: number[]) => {
    const r = chargedReader({}, [
      () =>
        new Response(new Uint8Array([...body, ...tail]), {
          headers: { 'content-type': 'application/json' },
        }),
    ]);
    const result = await r.read();
    r.close();
    return result;
  };
  expect(await read([])).toMatchObject({ kind: 'times' });
  // The first byte of a three-byte character: only the decoder's final flush sees it is cut off.
  expect(await read([0xe2])).toEqual({ kind: 'unavailable', reason: 'malformed' });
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
// stopped on their first parser token. A spent cap or byte share now refuses the lookup unsent. The
// work case passes its own charge at a scale of 1, so its small cap still admits the first
// packument (#523, H3).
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
          ? { ...SMALL_CHARGE, maxWork: 1000 }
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
const npmUrlName = (url: string) =>
  decodeURIComponent(url.slice('https://registry.npmjs.org/'.length));
test('a read that spends exactly maxTotalBytes leaves the next lookup unsent', async () => {
  const calls: string[] = [];
  const fetch = async (url: string) => (calls.push(url), response(npmBody(npmUrlName(url))));
  const exact = (cap: number) => {
    const r = createNpmPublishTimeReader(
      { ...limits, maxRetainedBytes: 1 << 20, maxResponseBytes: cap, maxTotalBytes: cap },
      { now: () => 0, fetch },
    );
    if (r.kind !== 'ready') throw new Error('reader');
    return r;
  };
  const cap = Buffer.byteLength(npmBody('fixture-a'));
  const r = exact(cap);
  expect(await r.read({ ...target, name: 'fixture-a' })).toMatchObject({ kind: 'times' });
  expect(await r.read({ ...target, name: 'fixture-b' })).toEqual({
    kind: 'unavailable',
    reason: 'budget',
  });
  r.close();
  expect(calls).toHaveLength(1);
});
// With a fractional charge the smallest whole-unit cap that fits a read leaves less than a unit,
// always less than the least a read can spend, so the boundary is shown with a test charge at a
// scale of 1: a lookup is sent with exactly that least left, and refused unsent with one less
// (#523, H3).
test('a lookup is sent with exactly the least a read can spend left, and refused unsent with one less', async () => {
  const calls: string[] = [];
  const fetch = async (url: string) => (calls.push(url), response(npmBody(npmUrlName(url))));
  const reader = (maxWork: number) => {
    const r = createNpmPublishTimeReader(
      { ...limits, ...SMALL_CHARGE, maxRetainedBytes: 1 << 20, maxWork },
      { now: () => 0, fetch },
    );
    if (r.kind !== 'ready') throw new Error('reader');
    return r;
  };
  // The smallest cap the first packument fits is exactly what it spends.
  let spent = SMALL_LEAST;
  for (;;) {
    const probe = reader(spent);
    const fits = (await probe.read({ ...target, name: 'fixture-a' })).kind === 'times';
    probe.close();
    if (fits) break;
    spent++;
  }
  const after = async (left: number) => {
    calls.length = 0;
    const r = reader(spent + left);
    expect(await r.read({ ...target, name: 'fixture-a' })).toMatchObject({ kind: 'times' });
    const next = await r.read({ ...target, name: 'fixture-b' });
    r.close();
    return { next, requests: calls.length };
  };
  // Exactly the least left: the lookup is sent, charged its read, and stops on its first chunk.
  expect(await after(SMALL_LEAST)).toEqual({
    next: { kind: 'unavailable', reason: 'budget' },
    requests: 2,
  });
  expect(await after(SMALL_LEAST - 1)).toEqual({
    next: { kind: 'unavailable', reason: 'budget' },
    requests: 1,
  });
});

/** A response streaming `text` one byte a chunk. */
function byteChunks(text: string) {
  const bytes = new TextEncoder().encode(text);
  let position = 0;
  return new Response(
    new ReadableStream({
      pull(c) {
        if (position === bytes.length) c.close();
        else c.enqueue(bytes.slice(position, ++position));
      },
    }),
    { headers: { 'content-type': 'application/json' } },
  );
}
/** One reader that reads `bodies` in turn, one a lookup; it records how many lookups it sent. */
function chargedReader(value: Record<string, number>, bodies: (() => Response)[]) {
  let sent = 0;
  const r = createNpmPublishTimeReader(
    { ...limits, maxRetainedBytes: 1 << 20, ...value },
    {
      now: () => 0,
      fetch: async () => {
        const body = bodies[sent++];
        if (!body) throw new Error('no body');
        return body();
      },
    },
  );
  if (r.kind !== 'ready') throw new Error('reader');
  return {
    read: (name = target.name) => r.read({ ...target, name }),
    close: () => r.close(),
    get sent() {
      return sent;
    },
  };
}
// 68 bytes and 25 parser tokens read in one chunk: the probe's empty packument (EMPTY_PACKUMENT in
// scripts/probe-parse-cost/publish-times.ts).
const EMPTY_PACKUMENT = '{"name":"probe","pad":0,"time":{"1.0.0":"2020-01-01T00:00:00.000Z"}}';
test('the register charge for one read of the empty packument is 6,790,815,280 sub-units', async () => {
  expect(Buffer.byteLength(EMPTY_PACKUMENT)).toBe(68);
  const charge = publishTimeCharge();
  expect(charge.readWork + 25 * charge.tokenWork + 68 * charge.byteWork).toBe(6_790_815_280);
  const read = async (value: Record<string, number>) => {
    const r = chargedReader(value, [
      () => new Response(EMPTY_PACKUMENT, { headers: { 'content-type': 'application/json' } }),
    ]);
    const result = await r.read('probe');
    r.close();
    return result.kind === 'times' ? 'times' : result;
  };
  // At a scale of 1 the register's weights fall on a whole sub-unit cap: the read fits exactly.
  expect(await read({ ...charge, workScale: 1, maxWork: 6_790_815_280 })).toBe('times');
  expect(await read({ ...charge, workScale: 1, maxWork: 6_790_815_279 })).toEqual({
    kind: 'unavailable',
    reason: 'budget',
  });
  // At the register's scale it needs 6,791 work units, and 6,790 are too few.
  expect(charge.workScale).toBe(WORK_SUB_UNITS);
  expect(await read({ ...charge, maxWork: 6_791 })).toBe('times');
  expect(await read({ ...charge, maxWork: 6_790 })).toEqual({
    kind: 'unavailable',
    reason: 'budget',
  });
});
// A read 5, a token 3 and a byte 2: four tokens (an object, a key's start and end, an object)
// and seven bytes, fed a byte a chunk, charge 5 + 12 + 14 = 31 sub-units. The body is truncated,
// so a read that is not stopped by the cap is malformed.
const FOUR_TOKENS = '{"":  {';
const TEST_CHARGE = { readWork: 5, tokenWork: 3, byteWork: 2 };
test('a read of 4 tokens and 7 bytes in seven 1-byte chunks charges exactly 31 sub-units', async () => {
  expect(Buffer.byteLength(FOUR_TOKENS)).toBe(7);
  const read = async (maxWork: number) => {
    const r = chargedReader({ ...TEST_CHARGE, workScale: 1, maxWork }, [
      () => byteChunks(FOUR_TOKENS),
    ]);
    const result = await r.read();
    r.close();
    return result;
  };
  expect(await read(31)).toEqual({ kind: 'unavailable', reason: 'malformed' });
  expect(await read(30)).toEqual({ kind: 'unavailable', reason: 'budget' });
});
test('at a scale of 10 the 31 sub-unit read fits 4 units and leaves too little for another lookup', async () => {
  // A ceiling per chunk on byte work (7 x 10 sub-units) would charge 87 and stop this read; no read
  // charge would leave 14 sub-units, enough for the next lookup to be sent.
  const r = chargedReader({ ...TEST_CHARGE, workScale: 10, maxWork: 4 }, [
    () => byteChunks(FOUR_TOKENS),
    () => byteChunks(FOUR_TOKENS),
  ]);
  expect(await r.read()).toEqual({ kind: 'unavailable', reason: 'malformed' });
  expect(await r.read('fixture-b')).toEqual({ kind: 'unavailable', reason: 'budget' });
  r.close();
  expect(r.sent).toBe(1);
});
test.each([
  [
    'fetch fails',
    async (): Promise<Response> => {
      throw new Error('offline');
    },
  ],
  ['response is a 404', async () => new Response('{}', { status: 404 })],
])('a lookup whose %s is charged its read', async (_name, answer) => {
  // L = 10: after one failed lookup charged 5, a cap of 14 leaves 9 and refuses the next unsent;
  // a cap of 15 leaves exactly 10 and sends it.
  for (const [maxWork, sent] of [
    [14, 1],
    [15, 2],
  ] as const) {
    let calls = 0;
    const r = createNpmPublishTimeReader(
      { ...limits, ...TEST_CHARGE, workScale: 1, maxWork },
      {
        now: () => 0,
        fetch: async () => {
          calls++;
          return answer();
        },
      },
    );
    if (r.kind !== 'ready') throw new Error('reader');
    expect((await r.read(target)).kind).toBe('unavailable');
    expect(await r.read({ ...target, name: 'fixture-b' })).toMatchObject({ kind: 'unavailable' });
    r.close();
    expect(calls, `cap ${maxWork}`).toBe(sent);
  }
});
test('a chunk whose bytes pass what is left stops with budget before any of its tokens is accepted', async () => {
  // A duplicate time: read whole, a conflict. Its second chunk holds the duplicate.
  const text =
    '{"name":"@fixture/pkg","time":{"1.0.0":"2026-01-01T00:00:00Z","1.0.0":"2026-01-02T00:00:00Z"}}';
  const split = text.indexOf(',"1.0.0"', text.indexOf('"time"'));
  const [first, second] = [text.slice(0, split), text.slice(split)];
  const twoChunks = () => {
    const chunks = [first, second].map((part) => new TextEncoder().encode(part));
    return new Response(
      new ReadableStream({
        pull(c) {
          const next = chunks.shift();
          if (next) c.enqueue(next);
          else c.close();
        },
      }),
      { headers: { 'content-type': 'application/json' } },
    );
  };
  // A byte costs far more than all of the body's tokens together, so a cap one sub-unit short of the
  // read and both chunks' bytes leaves the first chunk's tokens room but not the second chunk's bytes.
  const charge = { workScale: 1, readWork: 1, tokenWork: 1, byteWork: 1000 };
  const bytes = Buffer.byteLength(text);
  const read = async (maxWork: number) => {
    const r = chargedReader({ ...charge, maxWork }, [twoChunks]);
    const result = await r.read();
    r.close();
    return result;
  };
  expect(await read(1 + 1000 * bytes + 1000)).toEqual({ kind: 'unavailable', reason: 'conflict' });
  expect(await read(1 + 1000 * bytes - 1)).toEqual({ kind: 'unavailable', reason: 'budget' });
});
test('a chunk longer than one decode slice is charged whole before any of its tokens', async () => {
  // The duplicate time, a conflict once parsed, sits in the first slice; padding fills a second.
  const slice = packetLimits().textBytes;
  const text = `{"name":"@fixture/pkg","time":{"1.0.0":"2026-01-01T00:00:00Z","1.0.0":"2026-01-02T00:00:00Z"},"pad":"${'x'.repeat(slice)}"}`;
  const bytes = Buffer.byteLength(text);
  expect(bytes).toBeGreaterThan(slice);
  const read = async (maxWork: number) => {
    const r = chargedReader({ workScale: 1, readWork: 1, tokenWork: 1, byteWork: 1000, maxWork }, [
      () => new Response(text, { headers: { 'content-type': 'application/json' } }),
    ]);
    const result = await r.read();
    r.close();
    return result;
  };
  expect(await read(1 + 1000 * bytes + 1000)).toEqual({ kind: 'unavailable', reason: 'conflict' });
  expect(await read(1 + 1000 * bytes - 1)).toEqual({ kind: 'unavailable', reason: 'budget' });
});
test('a refused charge is not added, so a later lookup that still fits is read', async () => {
  // One 5,000-byte chunk passes the cap of 1,000; only its read, 100, was charged. The empty
  // packument needs 193 of the 900 left. (At the register's charge this needs a chunk of more than
  // 202,669 bytes: a smaller refused chunk leaves less than a lookup's least, #523, H3.)
  const json = (text: string) => () =>
    new Response(text, { headers: { 'content-type': 'application/json' } });
  const r = chargedReader({ ...SMALL_CHARGE, maxWork: 1000 }, [
    json(JSON.stringify({ name: target.name, pad: 'x'.repeat(5000), time: {} })),
    json(EMPTY_PACKUMENT),
  ]);
  expect(await r.read()).toEqual({ kind: 'unavailable', reason: 'budget' });
  expect(await r.read('probe')).toMatchObject({ kind: 'times' });
  r.close();
  expect(r.sent).toBe(2);
});
test('a cache hit is charged its read, tokens and bytes to work', async () => {
  // The empty packument at the small charge: a read 100, 25 tokens and 68 bytes.
  const cache = createResearchCache({ maxEntryBytes: 1 << 20, maxTotalBytes: 1 << 22 });
  let calls = 0;
  const deps = {
    now: () => 0,
    fetch: async () => {
      calls++;
      return new Response(EMPTY_PACKUMENT, { headers: { 'content-type': 'application/json' } });
    },
    cache,
  };
  const read = async (maxWork: number) => {
    const r = createNpmPublishTimeReader({ ...limits, ...SMALL_CHARGE, maxWork }, deps);
    if (r.kind !== 'ready') throw new Error('reader');
    const result = await r.read({ ...target, name: 'probe' });
    r.close();
    return result;
  };
  expect(await read(193)).toMatchObject({ kind: 'times' });
  expect(await read(193)).toMatchObject({ kind: 'times' });
  expect(await read(192)).toEqual({ kind: 'unavailable', reason: 'budget' });
  expect(calls).toBe(1);
});
test('ten charges of 0.1 unit and ten of 0.2 spend exactly a cap of 3 units at a scale of 10', async () => {
  // A floating-point running total in units would pass the cap on the twentieth charge.
  let units = 0;
  for (const amount of [...Array<number>(10).fill(0.1), ...Array<number>(10).fill(0.2)])
    units += amount;
  expect(units).toBe(3.0000000000000004);
  // A read 1 sub-unit, nine tokens 1 each and ten bytes 2 each, fed a byte a chunk: ten charges of
  // 0.1 unit and ten of 0.2, 30 sub-units in all.
  const body = '{"":[[[[]]';
  expect(Buffer.byteLength(body)).toBe(10);
  const r = chargedReader({ workScale: 10, readWork: 1, tokenWork: 1, byteWork: 2, maxWork: 3 }, [
    () => byteChunks(body),
    () => byteChunks(body),
  ]);
  expect(await r.read()).toEqual({ kind: 'unavailable', reason: 'malformed' });
  expect(await r.read('fixture-b')).toEqual({ kind: 'unavailable', reason: 'budget' });
  r.close();
  expect(r.sent).toBe(1);
});
test('the publish-time request share allows exactly its count and refuses the next lookup unsent', async () => {
  const cap = limit('evidence.allocation.signals.readers.publishTimes.maxRequests');
  const calls: string[] = [];
  const r = createNpmPublishTimeReader(
    // The register's work cap covers every read of the share (#523, H6); the test cap may not.
    {
      ...limits,
      maxRequests: cap,
      maxRetainedBytes: 1 << 20,
      maxWork: limit('research.maxWork'),
    },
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
