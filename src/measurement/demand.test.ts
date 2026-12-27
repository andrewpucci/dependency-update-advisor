import { expect, test, vi } from 'vite-plus/test';
import {
  coverageCounts,
  createDemandRecorder,
  graphqlCost,
  incompleteRunMessage,
  inventoryCoverage,
  labelReader,
  labelShare,
  measureAssembled,
  measuredUnits,
  type MeasuredAssembly,
  newestDependabotRun,
  readerShare,
  researchedCounts,
} from './demand.js';
import { buildRegister, limit, REGISTER, runLimits } from '../limits.js';
import { createNpmPublishTimeReader, publishTimeCharge } from '../evidence/npm-publish-times.js';
import { scaledDefinitions } from './scale.js';
import type {
  ChangeEvidence,
  EvidenceReason,
  EvidenceStatus,
  PacketChange,
  PacketSource,
} from '../schema.js';
import { validateReviewPacket } from '../schema.js';
import type { PacketAssemblyResult } from '../packet.js';
import type { SnapshotResult } from '../snapshot.js';
import type { ResearchResult } from '../research.js';
import { upstreamScenario } from '../../tests/parity/upstream.js';
import { atSettings } from '../../tests/support/settings.js';

const fakeFetch =
  (body = 'abc', status = 200) =>
  async (_url: string, _init: RequestInit) =>
    new Response(body, { status });

test('attributes requests to the research stage in progress', async () => {
  let t = 0;
  const now = () => t;
  const recorder = createDemandRecorder(now);
  const fetch = recorder.wrap(fakeFetch());
  const url = 'https://api.github.com/repos/o/r';

  await fetch(url, {});
  await fetch(url, {});
  recorder.observe({ kind: 'stage-start', stage: 'upstream' });
  await fetch(url, {});
  recorder.observe({ kind: 'stage-end', stage: 'upstream', outcome: 'enriched', reason: null });
  await fetch(url, {});

  const report = recorder.report({});
  expect(Object.keys(report.byPhaseHost).sort()).toEqual([
    'post-research api.github.com',
    'pre-research api.github.com',
    'upstream api.github.com',
  ]);
  expect(report.byPhaseHost['pre-research api.github.com']?.requests).toBe(2);
  expect(report.byPhaseHost['upstream api.github.com']?.requests).toBe(1);
  expect(report.byPhaseHost['post-research api.github.com']?.requests).toBe(1);
  expect(report.totalRequests).toBe(4);
});

test('counts repeated full URLs, distinguishing query strings', async () => {
  const recorder = createDemandRecorder(() => 0);
  const fetch = recorder.wrap(fakeFetch());

  await fetch('https://api.github.com/advisories?type=malware&affects=a@1', {});
  await fetch('https://api.github.com/advisories?type=malware&affects=a@1', {});
  await fetch('https://api.github.com/advisories?type=reviewed&affects=a@1', {});

  expect(recorder.report({}).repeatedUrlRequests).toBe(1);
});

test('records stage outcomes, reasons, and durations', () => {
  let t = 0;
  const recorder = createDemandRecorder(() => t);

  recorder.observe({ kind: 'stage-start', stage: 'upstream' });
  t = 50;
  recorder.observe({
    kind: 'stage-end',
    stage: 'upstream',
    outcome: 'unavailable',
    reason: 'budget',
  });

  expect(recorder.report({}).stages).toEqual([
    { stage: 'upstream', outcome: 'unavailable', reason: 'budget', ms: 50 },
  ]);
});

test('a stage duration runs from its own start, not the recorder start', () => {
  let t = 0;
  const recorder = createDemandRecorder(() => t);
  t = 10;
  recorder.observe({ kind: 'stage-start', stage: 'upstream' });
  t = 35;
  recorder.observe({ kind: 'stage-end', stage: 'upstream', outcome: 'enriched', reason: null });

  expect(recorder.report({}).stages[0]?.ms).toBe(25);
});

test('reports the unit counts it is given', () => {
  // A zero count is real: an ecosystem with no members in the change.
  const units = { packets: 3, members: 0 };
  expect(createDemandRecorder(() => 0).report(units).units).toEqual(units);
});

test('a row reports its slowest request, not its first or last', async () => {
  let t = 0;
  const recorder = createDemandRecorder(() => t);
  const durations = [15, 40, 20];
  const fetch = recorder.wrap(async () => {
    t += durations.shift() ?? 0;
    return new Response('abc');
  });

  await fetch('https://registry.npmjs.org/a', {});
  await fetch('https://registry.npmjs.org/b', {});
  await fetch('https://registry.npmjs.org/c', {});

  expect(recorder.report({}).byPhaseHost['pre-research registry.npmjs.org']?.maxMs).toBe(40);
});

test('never records headers, bodies, or URLs', async () => {
  const recorder = createDemandRecorder(() => 0);
  const fetch = recorder.wrap(fakeFetch('SECRET-BODY'));

  const response = await fetch('https://registry.npmjs.org/pkg?q=SECRET-QUERY', {
    headers: { authorization: 'Bearer SECRET-TOKEN' },
  });
  await response.text();

  const report = recorder.report({});
  const serialized = JSON.stringify(report);
  expect(serialized).not.toContain('SECRET-BODY');
  expect(serialized).not.toContain('SECRET-TOKEN');
  expect(serialized).not.toContain('SECRET-QUERY');
  expect(report.byPhaseHost['pre-research registry.npmjs.org']?.bytes).toBe(11);
});

test('records only the bytes the consumer read before cancelling, not the whole body', async () => {
  const recorder = createDemandRecorder(() => 0);
  const chunk = new Uint8Array(1000);
  let pulled = 0;
  let cancelled = false;
  // A ten-chunk body, the way a share stops a stream: read three chunks, then cancel.
  const fetch = recorder.wrap(
    async () =>
      new Response(
        new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              pulled += 1;
              if (pulled > 10) controller.close();
              else controller.enqueue(chunk);
            },
            cancel() {
              cancelled = true;
            },
          },
          { highWaterMark: 0 },
        ),
      ),
  );
  const reads = labelShare('signals.publishTimes', fetch);

  const reader = (await reads('https://registry.npmjs.org/a', {})).body!.getReader();
  let read = 0;
  for (let part = 0; part < 3; part += 1) read += (await reader.read()).value!.byteLength;
  await reader.cancel();

  // A body the consumer reads to the end counts in full; one it never reads counts nothing.
  pulled = 0;
  const whole = await (await reads('https://registry.npmjs.org/b', {})).arrayBuffer();
  pulled = 0;
  await reads('https://registry.npmjs.org/c', {});

  expect(read).toBe(3000);
  expect(cancelled).toBe(true);
  expect(recorder.report({}).byShare['signals.publishTimes']).toMatchObject({
    requests: 3,
    bytes: read + whole.byteLength,
  });
  expect(whole.byteLength).toBe(10000);
});

test('a body whose source fails part way records the bytes read before the failure', async () => {
  const recorder = createDemandRecorder(() => 0);
  let pulled = 0;
  const fetch = recorder.wrap(
    async () =>
      new Response(
        new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              pulled += 1;
              if (pulled > 2) controller.error(new Error('connection reset'));
              else controller.enqueue(new Uint8Array(500));
            },
          },
          { highWaterMark: 0 },
        ),
      ),
  );
  const response = await labelShare('registry', fetch)('https://registry.npmjs.org/a/1.0.0', {});
  // The consumer sees the source's own failure, and the two chunks it read are counted.
  await expect(response.arrayBuffer()).rejects.toThrow('connection reset');
  expect(recorder.report({}).byShare.registry).toMatchObject({ requests: 1, bytes: 1000 });
});

test('a response the copy cannot carry is returned as it is, its bytes left at 0', async () => {
  const recorder = createDemandRecorder(() => 0);
  const original = new Response('abc');
  // A null-body status with a body: Response refuses to build the counting copy.
  Object.defineProperty(original, 'status', { value: 204 });
  expect(() => new Response(new ReadableStream(), { status: 204 })).toThrow();
  const returned = await labelShare(
    'registry',
    recorder.wrap(async () => original),
  )('https://registry.npmjs.org/a/1.0.0', {});
  expect(returned).toBe(original);
  // The body was never taken, so the consumer can still read it.
  expect(await returned.text()).toBe('abc');
  expect(recorder.report({}).byShare.registry).toMatchObject({
    requests: 1,
    bytes: 0,
    statuses: { '204': 1 },
  });
});

test('a publish-time read stopped by its byte share records what it read, not the packument', async () => {
  const recorder = createDemandRecorder(() => 0);
  const chunkBytes = 1000;
  const chunks = 50;
  // A packument padded past the share, streamed in fixed chunks as a registry would.
  const packument = new TextEncoder().encode(
    JSON.stringify({ name: 'p', versions: { pad: 'x'.repeat(chunkBytes * chunks) }, time: {} }),
  );
  const fetch = recorder.wrap(async () => {
    let offset = 0;
    return new Response(
      new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            if (offset >= packument.length) return controller.close();
            controller.enqueue(packument.subarray(offset, (offset += chunkBytes)));
          },
        },
        { highWaterMark: 0 },
      ),
      { headers: { 'content-type': 'application/json' } },
    );
  });
  const maxTotalBytes = 10 * chunkBytes;
  const reader = createNpmPublishTimeReader(
    {
      maxRequests: 1,
      maxResponseBytes: maxTotalBytes,
      maxTotalBytes,
      maxJsonEntries: 10,
      maxJsonDepth: 20,
      maxWork: 2_000_000,
      maxRetainedBytes: 4096,
      requestTimeoutMs: 1000,
      totalTimeoutMs: 10000,
      ...publishTimeCharge(),
    },
    { now: () => 0, fetch: labelShare('signals.publishTimes', fetch) },
  );
  if (reader.kind !== 'ready') throw new Error('reader');
  const result = await reader.read({
    name: 'p',
    source: { kind: 'registry', identity: 'https://registry.npmjs.org' },
    versions: ['1.0.0'],
    evaluationTime: 0,
  });
  reader.close();

  expect(result).toEqual({ kind: 'unavailable', reason: 'budget' });
  // The reader stops on the first chunk past its share: that chunk is the last it read.
  expect(recorder.report({}).byShare['signals.publishTimes']?.bytes).toBe(
    maxTotalBytes + chunkBytes,
  );
  expect(packument.length).toBeGreaterThan(5 * maxTotalBytes);
});

test('returns the original response, body counted, and rethrows fetch errors', async () => {
  const response = new Response('abc', {
    status: 201,
    statusText: 'Created',
    headers: { 'content-type': 'application/json', etag: '"e"' },
  });
  const url = 'https://registry.npmjs.org/pkg';
  Object.defineProperty(response, 'url', { value: url });
  Object.defineProperty(response, 'redirected', { value: true });
  const ok = createDemandRecorder(() => 0).wrap(async () => response);
  const returned = await ok(url, {});
  // A copy whose body counts what the consumer reads; production sees the original's every field.
  expect(returned.status).toBe(201);
  expect(returned.statusText).toBe('Created');
  expect([...returned.headers]).toEqual([...response.headers]);
  expect(returned.url).toBe(url);
  expect(returned.redirected).toBe(true);
  expect(returned.type).toBe(response.type);
  expect(await returned.text()).toBe('abc');

  // A body-less response is returned as it is.
  const empty = new Response(null, { status: 204 });
  expect(await createDemandRecorder(() => 0).wrap(async () => empty)(url, {})).toBe(empty);

  const recorder = createDemandRecorder(() => 0);
  const failing = recorder.wrap(async () => {
    throw new Error('network down');
  });
  await expect(failing('https://registry.npmjs.org/pkg', {})).rejects.toThrow('network down');
  expect(recorder.report({}).byPhaseHost['pre-research registry.npmjs.org']?.statuses).toEqual({
    error: 1,
  });
});

test('attributes each request to the share its fetch was labeled with', async () => {
  const recorder = createDemandRecorder(() => 0);
  const base = recorder.wrap(fakeFetch());
  const url = 'https://api.github.com/repos/o/r';

  await labelShare('session', base)(url, {});
  await labelShare('session', base)(url, {});
  await labelShare('transport', base)(url, {});
  await base(url, {});

  const { byShare } = recorder.report({});
  expect(Object.keys(byShare).sort()).toEqual(['session', 'transport', 'unattributed']);
  expect(byShare.session?.requests).toBe(2);
  expect(byShare.transport?.requests).toBe(1);
  expect(byShare.unattributed?.requests).toBe(1);
});

test('a nested label keeps the outermost share', async () => {
  const recorder = createDemandRecorder(() => 0);
  const base = recorder.wrap(fakeFetch());
  // The upstream reader builds its own npm registry reader; its reads count against upstream.
  await labelShare('upstream', labelShare('signals.registry', base))(
    'https://registry.npmjs.org/a',
    {},
  );

  expect(Object.keys(recorder.report({}).byShare)).toEqual(['upstream']);
});

test('concurrent requests keep their own labels', async () => {
  const recorder = createDemandRecorder(() => 0);
  const releases: (() => void)[] = [];
  const base = recorder.wrap(async () => {
    await new Promise<void>((resolve) => releases.push(resolve));
    return new Response('abc');
  });
  const url = 'https://registry.npmjs.org/a';
  const pending = [
    labelShare('advisory', base)(url, {}),
    labelShare('signals.malware', base)(url, {}),
    labelShare('signals.malware', base)(url, {}),
  ];
  while (releases.length < 3) await Promise.resolve();
  for (const release of releases.reverse()) release();
  await Promise.all(pending);

  const { byShare } = recorder.report({});
  expect(byShare.advisory?.requests).toBe(1);
  expect(byShare['signals.malware']?.requests).toBe(2);
});

test('maps each research reader to the share it reads against', () => {
  expect(readerShare('upstream', 'upstream')).toBe('upstream');
  expect(readerShare('upstream', 'signals')).toBe('signals.upstream');
  expect(readerShare('advisory', 'advisories')).toBe('advisory');
  expect(readerShare('malware', 'signals')).toBe('signals.malware');
  expect(readerShare('publishTimes', 'signals')).toBe('signals.publishTimes');
  expect(readerShare('metadata', 'pre-research')).toBe('signals.metadata');
  expect(readerShare('npmRegistry', 'signals')).toBe('signals.registry');
  // Outside the signals stage the registry reader belongs to collection's registry share or to
  // the upstream reader that built it, so it adds no label of its own.
  expect(readerShare('npmRegistry', 'pre-research')).toBeNull();
  expect(readerShare('npmRegistry', 'upstream')).toBeNull();
});

test('keeps the reader limit research names for a stopped stage', () => {
  const recorder = createDemandRecorder(() => 0);
  recorder.observe({ kind: 'stage-start', stage: 'upstream' });
  recorder.observe({
    kind: 'stage-end',
    stage: 'upstream',
    outcome: 'unavailable',
    reason: 'budget',
    limit: 'npm.maxRetainedBytes',
  });
  recorder.observe({ kind: 'stage-start', stage: 'advisories' });
  recorder.observe({ kind: 'stage-end', stage: 'advisories', outcome: 'enriched', reason: null });
  expect(recorder.report({}).stages).toEqual([
    {
      stage: 'upstream',
      outcome: 'unavailable',
      reason: 'budget',
      limit: 'npm.maxRetainedBytes',
      ms: 0,
    },
    { stage: 'advisories', outcome: 'enriched', reason: null, ms: 0 },
  ]);
});

test('reports a stage that stopped short of its demand as censored', () => {
  const recorder = createDemandRecorder(() => 0);
  const end = (stage: 'upstream' | 'advisories' | 'signals' | 'revalidation', reason: any) => {
    recorder.observe({ kind: 'stage-start', stage });
    recorder.observe({ kind: 'stage-end', stage, outcome: 'unavailable', reason });
  };
  end('upstream', 'budget');
  end('advisories', 'malformed');
  end('signals', 'timeout');
  end('revalidation', 'rate_limit');

  expect(recorder.report({}).censored).toEqual([
    { stage: 'upstream', reason: 'budget' },
    { stage: 'signals', reason: 'timeout' },
    { stage: 'revalidation', reason: 'rate_limit' },
  ]);
});

test('an enriched run is not censored', () => {
  const recorder = createDemandRecorder(() => 0);
  recorder.observe({ kind: 'stage-start', stage: 'upstream' });
  recorder.observe({ kind: 'stage-end', stage: 'upstream', outcome: 'enriched', reason: null });
  expect(recorder.report({}).censored).toEqual([]);
});

test('a labeled reader factory reads against the share for the phase it was built in', async () => {
  const recorder = createDemandRecorder(() => 0);
  const base = recorder.wrap(fakeFetch());
  const factory = (_limits: null, deps: { fetch: typeof base }) => deps.fetch;
  const build = labelReader('upstream', factory, recorder.phase);
  const registry = labelReader('npmRegistry', factory, recorder.phase);
  const url = 'https://registry.npmjs.org/a';

  const upstream = build(null, { fetch: base });
  const collection = registry(null, { fetch: base });
  recorder.observe({ kind: 'stage-start', stage: 'signals' });
  const signals = build(null, { fetch: base });
  await upstream(url, {});
  await collection(url, {});
  await signals(url, {});

  expect(Object.keys(recorder.report({}).byShare).sort()).toEqual([
    'signals.upstream',
    'unattributed',
    'upstream',
  ]);
});

/** 2026-11-25T00:00:00Z, and a reset half an hour after it, in the header's Unix seconds. */
const WALL = Date.UTC(2026, 10, 25);
const RESET = String(WALL / 1000 + 30 * 60);
const quotaHeaders = (remaining: string, reset = RESET, extra: Record<string, string> = {}) => ({
  headers: { 'x-ratelimit-remaining': remaining, 'x-ratelimit-reset': reset, ...extra },
});

test('reports research GitHub requests against the R1 ceiling, with refusals and the last quota', async () => {
  const recorder = createDemandRecorder(() => 0, { wallNow: () => WALL });
  let remaining = 100;
  const fetch = recorder.wrap(async (url) =>
    new URL(url).host === 'api.github.com'
      ? new Response('{}', quotaHeaders(String(remaining--)))
      : new Response('{}', quotaHeaders('0')),
  );
  // A read before research spends quota but is not research's.
  await fetch('https://api.github.com/repos/o/r/pulls/1', {});
  recorder.observe({ kind: 'stage-start', stage: 'upstream' });
  await fetch('https://api.github.com/repos/o/r/releases', {});
  await fetch('https://api.github.com/repos/o/r/tags', {});
  // Another host's rate-limit header is never read as GitHub's quota.
  await fetch('https://registry.npmjs.org/pkg', {});
  recorder.observe({ kind: 'stage-end', stage: 'upstream', outcome: 'enriched', reason: null });

  const report = recorder.report({}, { refusals: () => 3 });
  expect(report.github).toEqual({
    totalRequests: 3,
    restRequests: 3,
    graphqlRequests: 0,
    graphqlPoints: { known: 0, unknown: 0 },
    researchRequests: 2,
    ceiling: limit('research.githubQuota.researchCeiling'),
    refusals: 3,
    lastRemaining: 98,
    lastReset: '2026-11-25T00:30:00.000Z',
    counters: [{ reset: '2026-11-25T00:30:00.000Z', lowestRemaining: 98 }],
    risesWithinCounter: 0,
    ignoredReadings: 0,
  });
  // No body, token, or URL reaches the report.
  expect(JSON.stringify(report)).not.toContain('repos/o/r');
});

test('without a guard, the report shows no refusals and no quota until GitHub reports one', () => {
  const report = createDemandRecorder(() => 0).report({});
  expect(report.github).toEqual({
    totalRequests: 0,
    restRequests: 0,
    graphqlRequests: 0,
    graphqlPoints: { known: 0, unknown: 0 },
    researchRequests: 0,
    ceiling: limit('research.githubQuota.researchCeiling'),
    refusals: 0,
    lastRemaining: null,
    lastReset: null,
    counters: [],
    risesWithinCounter: 0,
    ignoredReadings: 0,
  });
});

test('the R1 ceiling is the sum of the research request ceilings and scales with them', () => {
  const sum = (register: ReadonlyMap<string, { value: number }>) =>
    [
      'evidence.allocation.upstream.maxRequests',
      'evidence.allocation.advisory.maxRequests',
      'evidence.allocation.signals.maxRequests',
    ].reduce((total, id) => total + (register.get(id)?.value ?? Number.NaN), 0);
  expect(limit('research.githubQuota.researchCeiling')).toBe(sum(REGISTER));
  const scaled = buildRegister(scaledDefinitions(REGISTER, 10, buildRegister));
  expect(scaled.get('research.githubQuota.researchCeiling')?.value).toBe(sum(scaled));
  expect(sum(scaled)).toBeGreaterThan(sum(REGISTER));
});

test('counts only research-stage GitHub requests and keeps the lowest quota in the counter', async () => {
  const recorder = createDemandRecorder(() => 0, { wallNow: () => WALL });
  const remaining = ['40', '30', '35', '50'];
  let call = 0;
  const fetch = recorder.wrap(
    async () => new Response('{}', quotaHeaders(remaining[call++] ?? '0')),
  );
  recorder.observe({ kind: 'stage-start', stage: 'upstream' });
  await fetch('https://api.github.com/repos/o/r/releases', {});
  recorder.observe({ kind: 'stage-end', stage: 'upstream', outcome: 'enriched', reason: null });
  // Between stages and after research, a GitHub read is not research's.
  await fetch('https://api.github.com/repos/o/r/pulls/1', {});
  recorder.observe({ kind: 'stage-start', stage: 'signals' });
  await fetch('https://api.github.com/advisories?type=malware', {});
  recorder.observe({ kind: 'stage-end', stage: 'signals', outcome: 'enriched', reason: null });
  await fetch('https://api.github.com/repos/o/r/pulls/1', {});
  const report = recorder.report({});
  expect(report.github.researchRequests).toBe(2);
  // Within one counter the report never rises: 35 and 50 arrived after 30 for the same reset.
  expect(report.github).toMatchObject({ lastRemaining: 30, risesWithinCounter: 2 });
  expect(report.github.counters).toHaveLength(1);
});

test('reports the quota as the guard reads it: core only, lowest per counter, one counter per reset (#438)', async () => {
  const wall = { now: WALL };
  const later = String(Number(RESET) + 60 * 60);
  // Out of completion order, with other resources, another host, and invalid resets mixed in.
  const sequence: [string, ResponseInit][] = [
    ['https://api.github.com/a', quotaHeaders('97')],
    ['https://api.github.com/b', quotaHeaders('99')],
    [
      'https://api.github.com/c',
      quotaHeaders('4990', later, { 'x-ratelimit-resource': 'graphql' }),
    ],
    ['https://api.github.com/d', quotaHeaders('29', RESET, { 'x-ratelimit-resource': 'search' })],
    ['https://codeload.github.com/o/r', quotaHeaders('4999', later)],
    ['https://api.github.com/e', quotaHeaders('650', String(WALL / 1000 - 1))],
    ['https://api.github.com/f', quotaHeaders('96', RESET, { 'x-ratelimit-resource': 'core' })],
    ['https://api.github.com/g', quotaHeaders('98')],
  ];
  const responses = new Map(sequence);
  const recorder = createDemandRecorder(() => 0, { wallNow: () => wall.now });
  const fetch = recorder.wrap(async (url) => new Response('{}', responses.get(url)));
  const seen: (number | null)[] = [];
  for (const [url] of sequence) {
    await fetch(url, {});
    seen.push(recorder.report({}).github.lastRemaining);
  }
  expect(seen).toEqual([97, 97, 97, 97, 97, 97, 96, 96]);
  expect(recorder.report({}).github).toMatchObject({
    lastReset: '2026-11-25T00:30:00.000Z',
    counters: [{ reset: '2026-11-25T00:30:00.000Z', lowestRemaining: 96 }],
    risesWithinCounter: 2,
    ignoredReadings: 3,
  });

  // Once the first counter resets, its late reading is invalid and the next counter's reading
  // is the live one; the counter that reset is still listed.
  wall.now = WALL + 31 * 60 * 1000;
  responses.set('https://api.github.com/h', quotaHeaders('3'));
  responses.set('https://api.github.com/i', quotaHeaders('999', later));
  await fetch('https://api.github.com/h', {});
  await fetch('https://api.github.com/i', {});
  expect(recorder.report({}).github).toMatchObject({
    lastRemaining: 999,
    lastReset: '2026-11-25T01:30:00.000Z',
    counters: [
      { reset: '2026-11-25T00:30:00.000Z', lowestRemaining: 96 },
      { reset: '2026-11-25T01:30:00.000Z', lowestRemaining: 999 },
    ],
    ignoredReadings: 4,
  });

  // A reset earlier than the latest one but still ahead of the wall clock is another live counter,
  // not an ignored reading, and its lower reading is the one reported; a response without
  // rate-limit headers is not counted at all.
  const earlier = String(Number(RESET) + 10 * 60);
  responses.set('https://api.github.com/j', quotaHeaders('5', earlier));
  responses.set('https://api.github.com/k', {});
  await fetch('https://api.github.com/j', {});
  await fetch('https://api.github.com/k', {});
  expect(recorder.report({}).github).toMatchObject({
    lastRemaining: 5,
    lastReset: '2026-11-25T00:40:00.000Z',
    risesWithinCounter: 2,
    ignoredReadings: 4,
  });
  expect(recorder.report({}).github.counters).toHaveLength(3);
  expect(recorder.report({}).github.trace).toBeUndefined();

  // A resource-mismatch reading is ignored and counted; a header-less response after it is not.
  responses.set(
    'https://api.github.com/l',
    quotaHeaders('7', RESET, { 'x-ratelimit-resource': 'search' }),
  );
  responses.set('https://api.github.com/m', {});
  await fetch('https://api.github.com/l', {});
  await fetch('https://api.github.com/m', {});
  expect(recorder.report({}).github.ignoredReadings).toBe(5);
});

/** A recorder that has seen one GitHub API response per `[remaining, reset]` reading, in order. */
async function recorded(readings: readonly [string, string][], wall: { now: number }) {
  const recorder = createDemandRecorder(() => 0, { wallNow: () => wall.now });
  let call = 0;
  const fetch = recorder.wrap(async () => {
    const [remaining, reset] = readings[call++]!;
    return new Response('{}', quotaHeaders(remaining, reset));
  });
  for (let i = 0; i < readings.length; i++) await fetch('https://api.github.com/rate', {});
  return recorder;
}

test('reports the lower of two interleaved live counters and lists both (#447)', async () => {
  const wall = { now: WALL };
  // Two core counters on one token, one resetting about 770 s before the other. Here the
  // later-reset counter is the lower one, and each counter's readings arrive between the other's.
  const early = String(Number(RESET) - 770);
  const recorder = await recorded(
    [
      ['4000', early],
      ['60', RESET],
      ['3998', early],
      ['58', RESET],
      ['3997', early],
    ],
    wall,
  );
  expect(recorder.report({}).github).toMatchObject({
    lastRemaining: 58,
    lastReset: '2026-11-25T00:30:00.000Z',
    counters: [
      { reset: '2026-11-25T00:17:10.000Z', lowestRemaining: 3997 },
      { reset: '2026-11-25T00:30:00.000Z', lowestRemaining: 58 },
    ],
    risesWithinCounter: 0,
    ignoredReadings: 0,
  });

  // With the earlier-reset counter the lower one, the other is reported once it resets.
  const flipped = await recorded(
    [
      ['4000', RESET],
      ['40', early],
      ['3999', RESET],
    ],
    wall,
  );
  expect(flipped.report({}).github).toMatchObject({
    lastRemaining: 40,
    lastReset: '2026-11-25T00:17:10.000Z',
  });
  wall.now = Number(early) * 1000;
  expect(flipped.report({}).github).toMatchObject({
    lastRemaining: 3999,
    lastReset: '2026-11-25T00:30:00.000Z',
  });
  expect(flipped.report({}).github.counters).toHaveLength(2);
});

test('a quota trace reports an unexpected header value as invalid', async () => {
  const recorder = createDemandRecorder(() => 0, { wallNow: () => WALL, trace: true });
  const atLimit = '9'.repeat(limit('measureDemand.quotaTraceValueUnits'));
  const fetch = recorder.wrap(
    async () =>
      new Response('{}', {
        headers: {
          ...quotaHeaders('98').headers,
          'x-ratelimit-resource': 'Core/x',
          'x-ratelimit-limit': atLimit,
          'x-ratelimit-used': `${atLimit}9`,
        },
      }),
  );
  await fetch('https://api.github.com/repos/o/r', {});
  expect(recorder.report({}).github.trace).toEqual([
    expect.objectContaining({
      resource: 'invalid',
      limit: atLimit,
      used: 'invalid',
      remaining: '98',
      reset: RESET,
    }),
  ]);
});

test('a quota trace records the phase a request started in, not the one it completed in', async () => {
  const recorder = createDemandRecorder(() => 0, { wallNow: () => WALL, trace: true });
  let release = () => {};
  const fetch = recorder.wrap(async () => {
    await new Promise<void>((resolve) => (release = resolve));
    return new Response('{}', quotaHeaders('98'));
  });
  recorder.observe({ kind: 'stage-start', stage: 'upstream' });
  const pending = fetch('https://api.github.com/repos/o/r', {});
  recorder.observe({ kind: 'stage-end', stage: 'upstream', outcome: 'enriched', reason: null });
  recorder.observe({ kind: 'stage-start', stage: 'advisories' });
  release();
  await pending;
  expect(recorder.report({}).github.trace).toEqual([
    expect.objectContaining({ started: 1, phase: 'upstream' }),
  ]);
});

test('a quota trace lists GitHub rate-limit headers in completion order, without URLs', async () => {
  const recorder = createDemandRecorder(() => 0, { wallNow: () => WALL, trace: true });
  const gates = new Map<string, () => void>();
  const fetch = recorder.wrap(async (url) => {
    await new Promise<void>((resolve) => gates.set(url, resolve));
    return new Response('{}', {
      status: url.endsWith('/b') ? 404 : 200,
      headers: {
        ...quotaHeaders(url.endsWith('/a') ? '99' : '98').headers,
        'x-ratelimit-resource': 'core',
        'x-ratelimit-limit': '1000',
        'x-ratelimit-used': url.endsWith('/a') ? '1' : '2',
      },
    });
  });
  recorder.observe({ kind: 'stage-start', stage: 'upstream' });
  const first = fetch('https://api.github.com/repos/secret/a', {});
  const second = fetch('https://api.github.com/repos/secret/b', {});
  const npm = fetch('https://registry.npmjs.org/secret', {});
  await Promise.resolve();
  gates.get('https://api.github.com/repos/secret/b')!();
  await second;
  gates.get('https://api.github.com/repos/secret/a')!();
  gates.get('https://registry.npmjs.org/secret')!();
  await Promise.all([first, npm]);
  const report = recorder.report({});
  expect(report.github.trace).toEqual([
    {
      started: 2,
      phase: 'upstream',
      status: '404',
      resource: 'core',
      limit: '1000',
      remaining: '98',
      used: '2',
      reset: RESET,
    },
    {
      started: 1,
      phase: 'upstream',
      status: '200',
      resource: 'core',
      limit: '1000',
      remaining: '99',
      used: '1',
      reset: RESET,
    },
  ]);
  expect(JSON.stringify(report)).not.toContain('secret');
});

test('counts members by evidence status and reason per category, skipping declarations', () => {
  const evidence = (status: EvidenceStatus, reasons: EvidenceReason[] = []): ChangeEvidence => ({
    status,
    reasons,
    sourceIds: [],
  });
  const member = (id: string, evidence: Record<string, ChangeEvidence>): PacketChange => ({
    id,
    kind: 'update',
    role: 'transitive',
    ecosystem: 'npm',
    from: null,
    to: null,
    evidence,
  });
  const declaration: PacketChange = {
    id: 'declaration',
    kind: 'update',
    role: 'direct',
    ecosystem: 'npm',
    basis: 'declaration',
    from: null,
    to: null,
    evidence: { vulnerability: evidence('unavailable', ['missing']) },
  };
  const coverage = coverageCounts([
    member('a', { vulnerability: evidence('available'), malware: evidence('available') }),
    member('b', {
      vulnerability: evidence('unavailable', ['budget']),
      malware: evidence('partial', ['budget', 'timeout', 'budget']),
    }),
    member('c', { vulnerability: evidence('unavailable', ['budget']) }),
    declaration,
  ]);

  expect(coverage).toEqual({
    vulnerability: { available: 1, partial: 0, unavailable: 2, reasons: { budget: 2 } },
    malware: { available: 1, partial: 1, unavailable: 0, reasons: { budget: 1, timeout: 1 } },
  });
});

test('counts npm and uv members by upstream disposition, and those with none as missing', () => {
  const member = (ecosystem: string, disposition?: string) =>
    ({
      id: `${ecosystem}:${disposition}`,
      ecosystem,
      evidence: {
        upstream: {
          status: 'partial',
          reasons: ['unsupported'],
          sourceIds: [],
          ...(disposition ? { disposition } : {}),
        },
      },
    }) as unknown as PacketChange;
  const { upstream } = coverageCounts([
    member('npm', 'none'),
    member('uv', 'none'),
    member('npm', 'failed'),
    member('npm'),
    member('actions'),
  ]);
  expect(upstream.dispositions).toEqual({ none: 2, failed: 1, missing: 1 });
  expect(coverageCounts([member('actions')]).upstream).not.toHaveProperty('dispositions');
});

test('reports the coverage it is given, and none by default', () => {
  const recorder = createDemandRecorder(() => 0);
  const coverage = {
    malware: { available: 3, partial: 0, unavailable: 1, reasons: { budget: 1 } },
  };

  expect(recorder.report({}).coverage).toEqual({});
  expect(recorder.report({}, undefined, coverage).coverage).toEqual(coverage);
});

test('the newest run Dependabot started is bound, skipping people and runs with no actor', () => {
  const dependabot = { id: 49_699_333, login: 'dependabot[bot]', type: 'Bot' };
  const person = { id: 7, login: 'octocat', type: 'User' };
  const lookalike = { id: 8, login: 'dependabot[bot]', type: 'User' };
  // GitHub lists a head's runs newest first.
  const runs = [
    { id: 5, actor: person },
    { id: 4, actor: null },
    { id: 3 },
    { id: 2, actor: lookalike },
    { id: 1, actor: dependabot },
    { id: 0, actor: dependabot },
  ];
  expect(newestDependabotRun(runs)?.id).toBe(1);
  expect(newestDependabotRun(runs.slice(0, 4))).toBeNull();
  expect(newestDependabotRun([])).toBeNull();
});

test('an incomplete run names the packet cap a collector stopped at, with its count', () => {
  const cap = limit('packet.changes');
  const result = {
    packet: 'incomplete',
    gaps: [{ source: 'npm', reason: 'budget', limit: 'packet.changes', count: cap + 15 }],
  };
  expect(incompleteRunMessage(result)).toBe(
    `npm collection stopped at packet.changes: measured ${cap + 15}, over the cap of ${cap} (count)`,
  );
  const unnamed = { packet: 'incomplete', gaps: [{ source: 'npm', reason: 'budget' }] };
  expect(incompleteRunMessage(unnamed)).toBe(
    `research did not complete: ${JSON.stringify(unnamed)}`,
  );
  expect(incompleteRunMessage({ research: 'stale' })).toBe(
    'research did not complete: {"research":"stale"}',
  );
});

test.each([
  ['npm', 'w2.npm.maxRetainedBytes', 'npm collection'],
  ['npm', 'w2.graph.maxGraphWork', 'npm collection'],
  ['npm', 'w2.graph.maxRetainedBytes', 'npm collection'],
  ['actions', 'w2.actions.maxRetainedBytes', 'actions collection'],
  ['uv', 'w2.graph.maxGraphWork', 'uv collection'],
  ['uv', 'w2.uv.maxRetainedBytes', 'uv collection'],
  ['packet', 'packet.bytes', 'packet assembly'],
  ['packet', 'packet.changes', 'packet assembly'],
] as const)('an incomplete run names the %s cap %s', (source, id, stage) => {
  const cap = REGISTER.get(id)!;
  const result = {
    packet: 'incomplete',
    gaps: [{ source, reason: 'budget', limit: id, count: cap.value + 1 }],
  };
  expect(incompleteRunMessage(result)).toBe(
    `${stage} stopped at ${id}: measured ${cap.value + 1}, over the cap of ${cap.value} (${cap.unit})`,
  );
});

test("an incomplete run gives the cap's value at the run's settings, not the default", () => {
  const id = 'w2.actions.maxRetainedBytes';
  const result = {
    packet: 'incomplete',
    gaps: [{ source: 'actions', reason: 'budget', limit: id, count: 9_378 }],
  };
  expect(
    atSettings({ 'limits.evidenceBytes.actionsRetained': 1 }, () => incompleteRunMessage(result)),
  ).toBe(`actions collection stopped at ${id}: measured 9378, over the cap of 1 (bytes)`);
  // Outside that run the default register applies, whose cap the count does not exceed: the
  // message must not claim it does (a measured PR's own config lowered the cap).
  expect(incompleteRunMessage(result)).toBe(
    `actions collection stopped at ${id}: measured 9378 (bytes), within this register's cap of ${limit(id)}, so the run's settings lowered it`,
  );
});

test('an incomplete run cites the cap of the run it was given, raised or lowered', () => {
  // A single-PR measurement builds the message after its snapshot run has ended, so it passes the
  // limits that run held rather than relying on the register in scope.
  const id = 'w2.actions.maxRetainedBytes';
  const at = (count: number) => ({
    packet: 'incomplete',
    gaps: [{ source: 'actions', reason: 'budget', limit: id, count }],
  });
  const raised = atSettings({ 'limits.evidenceBytes.actionsRetained': 3_000_000 }, runLimits);
  expect(incompleteRunMessage(at(3_500_000), raised)).toBe(
    `actions collection stopped at ${id}: measured 3500000, over the cap of 3000000 (bytes)`,
  );
  const lowered = atSettings({ 'limits.evidenceBytes.actionsRetained': 1 }, runLimits);
  expect(incompleteRunMessage(at(9_378), lowered)).toBe(
    `actions collection stopped at ${id}: measured 9378, over the cap of 1 (bytes)`,
  );
});

test('an incomplete run reported inside its trusted snapshot still names its cap', () => {
  // A single-PR run passes the report's result, which the snapshot wraps.
  const cap = limit('packet.changes');
  const gaps = [{ source: 'npm', reason: 'budget', limit: 'packet.changes', count: cap + 15 }];
  const capped = {
    kind: 'ready',
    value: { packet: 'incomplete', gaps },
  } satisfies SnapshotResult<MeasuredAssembly['result']>;
  expect(incompleteRunMessage(capped)).toBe(
    `npm collection stopped at packet.changes: measured ${cap + 15}, over the cap of ${cap} (count)`,
  );
  // Without a cap to name, it reports the run's own result, not the snapshot around it.
  const failed = {
    kind: 'ready',
    value: { research: 'internal-failure' },
  } satisfies SnapshotResult<MeasuredAssembly['result']>;
  expect(incompleteRunMessage(failed)).toBe(
    'research did not complete: {"research":"internal-failure"}',
  );
  const unavailable = { kind: 'unavailable' } satisfies SnapshotResult<MeasuredAssembly['result']>;
  expect(incompleteRunMessage(unavailable)).toBe(
    'research did not complete: {"kind":"unavailable"}',
  );
});

const GRAPHQL = 'https://api.github.com/graphql';
const post = (query = 'q') => ({ method: 'POST', body: JSON.stringify({ query }) });
const graphqlBody = (cost: unknown) => JSON.stringify({ data: { rateLimit: { cost } } });

test('sums the GraphQL point cost each response reports, apart from REST requests', async () => {
  const recorder = createDemandRecorder(() => 0);
  const costs = [3, 1, 7];
  const fetch = recorder.wrap(async (url) =>
    url === GRAPHQL ? new Response(graphqlBody(costs.shift())) : new Response('[]'),
  );
  recorder.observe({ kind: 'stage-start', stage: 'upstream' });
  await fetch(GRAPHQL, post());
  await fetch('https://api.github.com/repos/o/r/releases', {});
  await fetch(GRAPHQL, post());
  await fetch(GRAPHQL, post());
  // Another host's request is neither REST nor GraphQL GitHub demand.
  await fetch('https://registry.npmjs.org/pkg', {});
  recorder.observe({ kind: 'stage-end', stage: 'upstream', outcome: 'enriched', reason: null });
  await fetch('https://api.github.com/repos/o/r/pulls/1', {});

  const { github, totalRequests } = recorder.report({});
  expect(totalRequests).toBe(6);
  expect(github).toMatchObject({
    totalRequests: 5,
    restRequests: 2,
    graphqlRequests: 3,
    graphqlPoints: { known: 11, unknown: 0 },
    researchRequests: 4,
  });
});

test('a GraphQL request with a missing or invalid cost counts as unknown, not 0', async () => {
  const recorder = createDemandRecorder(() => 0);
  const bodies = [
    graphqlBody(5),
    JSON.stringify({ data: { tags: [] } }),
    graphqlBody(-1),
    graphqlBody(1.5),
    graphqlBody('4'),
    'not json',
    JSON.stringify({ errors: [{ type: 'RATE_LIMITED' }] }),
  ];
  const fetch = recorder.wrap(async () => new Response(bodies.shift() ?? ''));
  for (let sent = 0; sent < 7; sent += 1) await fetch(GRAPHQL, post());
  // A request that fails before any response also has an unknown cost.
  const failing = recorder.wrap(async () => {
    throw new Error('network');
  });
  await expect(failing(GRAPHQL, post())).rejects.toThrow('network');

  expect(recorder.report({}).github).toMatchObject({
    totalRequests: 8,
    restRequests: 0,
    graphqlRequests: 8,
    graphqlPoints: { known: 5, unknown: 7 },
  });
});

test('a GraphQL response whose body cannot be read is recorded with unknown cost, not thrown', async () => {
  const recorder = createDemandRecorder(() => 0);
  const broken = () =>
    new Response(
      new ReadableStream({
        pull(controller) {
          controller.error(new Error('connection reset'));
        },
      }),
    );
  const sent: Response[] = [];
  const fetch = recorder.wrap(async () => {
    const response = broken();
    sent.push(response);
    return response;
  });
  // The production path gets the response it was given, and the read failure stays its own.
  const response = await fetch(GRAPHQL, post());
  expect(response.status).toBe(sent[0]!.status);
  await expect(response.text()).rejects.toThrow('connection reset');
  await fetch('https://api.github.com/repos/o/r', {});

  const report = recorder.report({});
  expect(report.totalRequests).toBe(2);
  expect(report.github).toMatchObject({
    totalRequests: 2,
    restRequests: 1,
    graphqlRequests: 1,
    graphqlPoints: { known: 0, unknown: 1 },
  });
});

test('reads a GraphQL cost only from a whole non-negative data.rateLimit.cost', () => {
  const bytes = (text: string) => new TextEncoder().encode(text).buffer as ArrayBuffer;
  expect(graphqlCost(bytes(graphqlBody(0)))).toBe(0);
  expect(graphqlCost(bytes(graphqlBody(12)))).toBe(12);
  expect(graphqlCost(bytes(graphqlBody(null)))).toBeNull();
  expect(graphqlCost(bytes('null'))).toBeNull();
  expect(graphqlCost(bytes('{"data":null}'))).toBeNull();
  expect(graphqlCost(bytes(''))).toBeNull();
});

test('the GraphQL cost never reaches the report as a body or URL', async () => {
  const recorder = createDemandRecorder(() => 0);
  const fetch = recorder.wrap(
    async () =>
      new Response(JSON.stringify({ data: { secretTag: 'SECRET', rateLimit: { cost: 1 } } })),
  );
  await fetch(GRAPHQL, post('SECRET-QUERY'));
  const text = JSON.stringify(recorder.report({}));
  expect(text).not.toContain('SECRET');
  expect(text).not.toContain('/graphql');
});

// A declaration record and members across roles, kinds, and ecosystems, before research. Each
// eligibility count differs from the others, so a swapped or misnamed key shows.
const side = { name: 'pkg', version: '1.0.0' };
const unresearched = { status: 'unavailable', reasons: ['missing'], sourceIds: [] };
const member = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  ecosystem: 'npm',
  role: 'transitive',
  kind: 'update',
  from: side,
  to: side,
  evidence: { vulnerability: unresearched },
  ...overrides,
});
const collected = [
  { id: 'declaration', basis: 'declaration', ecosystem: 'npm', role: 'direct', kind: 'update' },
  member('direct', { role: 'direct' }),
  member('unknown', { role: 'unknown' }),
  member('added', { kind: 'addition', from: null }),
  member('removed', { kind: 'removal', to: null }),
  member('uv', { ecosystem: 'uv' }),
  member('action', { ecosystem: 'actions', role: 'direct' }),
  member('action-2', { ecosystem: 'actions' }),
];

test('measured units are the counts research shares scale with, never declaration records', () => {
  expect(measuredUnits(collected)).toEqual({
    direct: 2,
    transitive: 5,
    added: 1,
    removed: 1,
    'eligible.malware': 7,
    'eligible.publishTimes': 4,
    'eligible.registry': 4,
    'eligible.metadata': 1,
    'eligible.upstream': 2,
  });
});

test('measured units stay the same whatever research finds, unlike the researched counts', () => {
  // Measurement tooling item 3: a re-measure at the same revision gives the same units, though
  // upstream data, and so the researched packet, may differ between the two runs.
  const before = { changes: collected, sources: [], findings: [] };
  const found = { status: 'available', reasons: [], sourceIds: ['release'] };
  const after = {
    changes: collected.map((change) =>
      'basis' in change ? change : { ...change, evidence: { vulnerability: found } },
    ),
    // Two upstream release sources share one release, and one release source is not upstream.
    sources: [
      { id: 'release', kind: 'release', provenance: { kind: 'upstream', url: 'u' } },
      { id: 'release-again', kind: 'release', provenance: { kind: 'upstream', url: 'u' } },
      { id: 'registry', kind: 'release', provenance: { kind: 'registry', url: 'v' } },
    ],
    findings: [{ id: 'finding' }, { id: 'other-finding' }],
  };
  expect(researchedCounts(after)).toEqual({
    records: 8,
    releaseSources: 1,
    sources: 3,
    findings: 2,
    packetBytes: Buffer.byteLength(JSON.stringify(after)),
  });
  expect(researchedCounts(after)).not.toEqual(researchedCounts(before));
  expect(measuredUnits(after.changes)).toEqual(measuredUnits(before.changes));
});

test('the inventory coverage gives each ecosystem its status and reasons, and no source id', () => {
  expect(
    inventoryCoverage({
      npm: { status: 'partial', reasons: ['unsupported'], sourceIds: ['npm:inventory'] },
      actions: { status: 'not_applicable', reasons: [], sourceIds: [] },
      uv: { status: 'complete', reasons: [], sourceIds: [] },
    }),
  ).toEqual({
    npm: { status: 'partial', reasons: ['unsupported'] },
    actions: { status: 'not_applicable', reasons: [] },
    uv: { status: 'complete', reasons: [] },
  });
});

// The measured run around research: what `run.demand.ts` reports for each packet and research outcome.
// The ready packet is validated, as packet assembly hands it to research, and carries a declaration
// record, which units never count.
async function assembledReady() {
  const fixture = await upstreamScenario({ declaration: true });
  const validated = validateReviewPacket(
    {
      version: 1,
      ...fixture.expected,
      changes: fixture.input.changes,
      sources: fixture.input.sources,
      findings: fixture.input.findings,
      coverage: fixture.coverage,
      relationships: fixture.relationships,
      reachability: [],
      retryAfter: null,
    },
    fixture.expected,
  );
  if (!validated.ok) throw new Error(`fixture packet: ${JSON.stringify(validated)}`);
  return {
    kind: 'ready',
    packet: validated.packet,
    droppedOptional: [],
  } as const satisfies PacketAssemblyResult;
}
const notReady = { units: {}, inventory: {}, researched: {}, coverage: {}, completed: false };
const researchReady = (
  packet: Awaited<ReturnType<typeof assembledReady>>['packet'],
  unavailable: Extract<ResearchResult, { kind: 'ready' }>['unavailable'] = [],
): ResearchResult => ({
  kind: 'ready',
  packet,
  unavailable,
  upstreamAttempts: [],
  signalAttempts: [],
});

test.each<[PacketAssemblyResult, MeasuredAssembly['result']]>([
  [
    { kind: 'incomplete', gaps: [{ source: 'npm', reason: 'budget' }] },
    { packet: 'incomplete', gaps: [{ source: 'npm', reason: 'budget' }] },
  ],
  [
    { kind: 'context-failure', category: 'context' },
    { packet: 'context-failure', category: 'context' },
  ],
  [{ kind: 'stale' }, { packet: 'stale', session: 'unavailable' }],
  [{ kind: 'internal-failure' }, { packet: 'internal-failure', session: 'unavailable' }],
])('a %o packet is not researched or measured', async (assembled, result) => {
  const research = vi.fn(async () => researchReady((await assembledReady()).packet));
  // Not the run's initial 'not opened', so a result that ignores the session's outcome fails.
  expect(await measureAssembled(assembled, research, () => 'unavailable')).toEqual({
    ...notReady,
    result,
  });
  expect(research).not.toHaveBeenCalled();
});

test('a run whose research fails keeps the packet units but is not completed', async () => {
  const assembled = await assembledReady();
  const research = vi.fn(async (): Promise<ResearchResult> => ({ kind: 'internal-failure' }));
  const run = await measureAssembled(assembled, research, () => 'ready');
  // Researching twice would double the demand the run measures.
  expect(research).toHaveBeenCalledTimes(1);
  expect(research).toHaveBeenCalledWith(assembled.packet);
  expect(run).toEqual({
    ...notReady,
    units: measuredUnits(assembled.packet.changes),
    inventory: inventoryCoverage(assembled.packet.coverage),
    result: { research: 'internal-failure' },
  });
});

test('research that throws ends the measured run with its error, not a failed result', async () => {
  // The corpus pushes a row for every measured run that returns, so a swallowed error would be
  // reported as a run that did not complete instead of failing the measurement.
  const error = new Error('research threw');
  const research = async (): Promise<ResearchResult> => {
    throw error;
  };
  await expect(measureAssembled(await assembledReady(), research, () => 'ready')).rejects.toBe(
    error,
  );
});

test('a completed run takes units from the packet and the rest from research', async () => {
  const assembled = await assembledReady();
  const { packet } = assembled;
  // Research returns one member and one finding fewer and an upstream release more, so every count
  // differs: a field read from the wrong packet, or two fields swapped, shows.
  const dropped = packet.changes.findIndex((change) => !('basis' in change));
  const release: PacketSource = {
    id: 'release-found',
    kind: 'release',
    ecosystems: ['npm'],
    memberIds: [],
    status: 'available',
    reasons: [],
    provenance: {
      kind: 'upstream',
      url: 'https://github.com/example/project/releases/tag/v2.0.0',
      title: 'v2.0.0',
      excerpt: '',
      excerptTruncated: false,
      subjects: [],
      range: null,
    },
  };
  const researchedPacket = {
    ...packet,
    changes: packet.changes.filter((_, index) => index !== dropped),
    sources: [...packet.sources, release],
    findings: packet.findings.slice(1),
  };
  const unavailable = [{ stage: 'signals', reason: 'budget' }] as const;
  const research = vi.fn(async () => researchReady(researchedPacket, unavailable));
  const run = await measureAssembled(assembled, research, () => 'ready');
  expect(research).toHaveBeenCalledTimes(1);
  expect(research).toHaveBeenCalledWith(packet);
  expect(measuredUnits(researchedPacket.changes)).not.toEqual(measuredUnits(packet.changes));
  const before = researchedCounts(packet);
  for (const [field, count] of Object.entries(researchedCounts(researchedPacket)))
    expect(count, field).not.toBe(before[field]);
  expect(coverageCounts(researchedPacket.changes)).not.toEqual(coverageCounts(packet.changes));
  expect(run).toEqual({
    result: { unavailable },
    units: measuredUnits(packet.changes),
    inventory: inventoryCoverage(packet.coverage),
    researched: researchedCounts(researchedPacket),
    coverage: coverageCounts(researchedPacket.changes),
    completed: true,
  });
  expect(run.coverage).not.toEqual({});
  // Every member counts once as direct or transitive; the declaration record counts nowhere.
  const members = packet.changes.filter((change) => !('basis' in change));
  expect(members.length).toBeLessThan(packet.changes.length);
  expect(run.units.direct! + run.units.transitive!).toBe(members.length);
});
