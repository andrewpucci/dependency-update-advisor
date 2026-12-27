import { expect, test } from 'vite-plus/test';
import {
  createNpmPublishTimeReader,
  publishTimeCharge,
  type PublishTimeLimits,
} from '../evidence/npm-publish-times.js';
import { packetLimits } from '../schema.js';
import { atSettings } from '../../tests/support/settings.js';
import {
  countTokens,
  createPublishTimeRecorder,
  publishTimeFloor,
  publishTimeReport,
  type RecordedLookup,
} from './publish-times.js';

// SPEC-limit-register H13: a read 5, a token 3 and a byte 2 at a scale of 1, so the least a read can
// spend is 10. Four tokens (an object, a key's start and end, an object) in seven bytes charge
// 5 + 12 + 14 = 31.
const FOUR_TOKENS = '{"":  {';
const LIMITS = { workScale: 1, readWork: 5, tokenWork: 3, byteWork: 2, maxTotalBytes: 1000 };
const SLICE = 1024;
const bytes = (text: string) => new TextEncoder().encode(text);
const sent = (outcome: RecordedLookup['outcome'], text = FOUR_TOKENS): RecordedLookup => ({
  sent: true,
  outcome,
  chunks: text ? [bytes(text)] : [],
});
const refused: RecordedLookup = { sent: false, outcome: 'budget', chunks: [] };
const report = (
  lookups: RecordedLookup[],
  maxWork: number,
  options: {
    maxTotalBytes?: number;
    covered?: number;
    floor?: number | null;
    completed?: boolean;
  } = {},
) =>
  publishTimeReport(
    {
      limits: { ...LIMITS, maxWork, maxTotalBytes: options.maxTotalBytes ?? 1000 },
      slice: SLICE,
      lookups,
    },
    {
      completed: options.completed ?? true,
      covered: options.covered ?? 0,
      floor: options.floor ?? null,
    },
  );

test('the third 31-unit lookup passes a cap of 80 and is the stop', async () => {
  const result = await report([sent('times'), sent('times'), sent('budget'), refused], 80);
  expect(result.lookups).toEqual([
    row(1, 'times', 31),
    row(2, 'times', 62),
    row(3, 'budget', 93),
    {
      ...row(4, 'budget', 93),
      sent: false,
      bytes: 0,
      tokens: 0,
      chunks: 0,
      largestChunk: 0,
      charge: 0,
    },
  ]);
  expect(result).toMatchObject({
    cap: 80,
    share: 1000,
    delivered: 21,
    stop: 3,
    pastCap: 13,
    rules: { workCap: 'met', nothingElse: 'met', floor: null },
    problems: [],
  });
});
function row(position: number, outcome: string, total: number) {
  return {
    position,
    sent: true,
    outcome,
    bytes: 7,
    tokens: 4,
    chunks: 1,
    largestChunk: 7,
    charge: 31,
    total,
    upperBound: false,
  };
}
test('a lookup with less than the least left before it is the stop, and must be unsent', async () => {
  // A cap of 71 leaves 9 after two lookups; a cap of 72 leaves 10, so the third is sent.
  expect(await report([sent('times'), sent('times'), refused, refused], 71)).toMatchObject({
    stop: 3,
    pastCap: null,
    rules: { workCap: 'met' },
  });
  expect((await report([sent('times'), sent('times'), sent('budget')], 71)).rules.workCap).toBe(
    'not met',
  );
  expect((await report([sent('times'), sent('times'), refused], 72)).rules.workCap).toBe('not met');
  expect((await report([sent('times'), sent('times'), sent('budget')], 72)).rules.workCap).toBe(
    'met',
  );
});
test('a lookup that spends exactly the cap is not the stop', async () => {
  expect(await report([sent('times'), sent('times')], 62)).toMatchObject({
    stop: null,
    pastCap: null,
    rules: { workCap: 'met' },
  });
  expect((await report([sent('times'), sent('budget')], 62)).rules.workCap).toBe('not met');
});
test('an unsent stop with the cap spent exactly has no figure past it', async () => {
  expect(await report([sent('times'), sent('times'), refused], 62)).toMatchObject({
    stop: 3,
    pastCap: null,
    rules: { workCap: 'met' },
  });
});
test('a budget whose delivered prefix stays within the cap is another limit, and fails rule 1', async () => {
  const result = await report([sent('times'), sent('budget'), refused], 1000);
  expect(result.rules.workCap).toBe('not met');
  expect(result.problems).toEqual([
    'lookup 2: budget within the work cap',
    'lookup 3: refused unsent with enough work left',
  ]);
});
test('a stop that does not end in budget fails rule 1', async () => {
  expect((await report([sent('times'), sent('times'), sent('times')], 80)).rules.workCap).toBe(
    'not met',
  );
});
test('a lookup that fails for another reason before the stop is allowed and charged', async () => {
  // A 404 is charged its read alone: 5, 36, 67, then 98 passes 80.
  const result = await report(
    [sent('missing', ''), sent('times'), sent('times'), sent('budget')],
    80,
  );
  expect(result.lookups.map(({ total }) => total)).toEqual([5, 36, 67, 98]);
  expect(result).toMatchObject({ stop: 4, rules: { workCap: 'met' }, reasons: { missing: 1 } });
  expect(result.lookups[0]).toMatchObject({ upperBound: false });
  // One that failed partway counts every delivered token, so its charge is an upper bound.
  expect((await report([sent('malformed')], 80)).lookups[0]).toMatchObject({ upperBound: true });
});
test('a lookup the reader rejects before charging is neither sent nor refused by a budget', async () => {
  const rejected: RecordedLookup = { sent: false, outcome: 'unsupported', chunks: [] };
  expect(
    await report([rejected, sent('times'), sent('times'), sent('budget'), rejected, refused], 80),
  ).toMatchObject({ stop: 4, rules: { workCap: 'met', nothingElse: 'met' } });
  // With 9 left, too little for any lookup, the rejected one is still not the stop.
  expect(await report([sent('times'), sent('times'), rejected, refused], 71)).toMatchObject({
    stop: 4,
    rules: { workCap: 'met' },
  });
});
test('a lookup that gives times unsent, other than a repeat, fails rule 1', async () => {
  // Such as one answered from a response cache, whose charge the recorder could not see.
  const result = await report([sent('times'), { sent: false, outcome: 'times', chunks: [] }], 80);
  expect(result.rules.workCap).toBe('not met');
  expect(result.problems).toEqual(['lookup 2: gave times unsent']);
  // Alone, and after the stop, too.
  const unseen: RecordedLookup = { sent: false, outcome: 'times', chunks: [] };
  expect((await report([unseen], 80)).rules.workCap).toBe('not met');
  const stopped = [sent('times'), sent('times'), sent('budget'), unseen];
  expect((await report(stopped, 80)).rules.workCap).toBe('not met');
});
test('a run that measured nothing gives no verdict', async () => {
  const none = { workCap: 'no verdict', nothingElse: 'no verdict', floor: 'no verdict' };
  const unsent = (outcome: RecordedLookup['outcome']) => ({ sent: false, outcome, chunks: [] });
  expect((await report([], 80, { floor: 61 })).rules).toEqual(none);
  expect((await report([], 80)).rules).toEqual({ ...none, floor: null });
  const uncharged = [unsent('unsupported'), unsent('unknown')];
  expect((await report(uncharged, 80, { floor: 61 })).rules).toEqual(none);
  const stopped = [sent('times'), sent('times'), sent('budget')];
  expect((await report(stopped, 80, { floor: 61, completed: false })).rules).toEqual(none);
  // Every lookup sent and failed with nothing delivered, as when the registry is down.
  const failed = [sent('unknown', ''), sent('rate_limit', ''), sent('missing', '')];
  expect((await report(failed, 80, { floor: 61 })).rules).toEqual(none);
  // One lookup that measured something gives a verdict: it gave times, or part of a body came.
  expect((await report([...failed, sent('times')], 80)).rules.workCap).toBe('met');
  expect((await report([...failed, sent('malformed')], 80)).rules.workCap).toBe('met');
  // What was seen is still reported.
  expect(await report([refused, ...stopped], 80, { completed: false })).toMatchObject({
    pastCap: 13,
    problems: ['lookup 1: refused unsent with enough work left'],
    rules: { workCap: 'no verdict' },
  });
  // A first lookup refused with the whole cap left is a wrong refusal, not an empty run.
  expect((await report([refused], 80)).rules.workCap).toBe('not met');
});
test("the floor applies to R1 alone, at the register's own values", () => {
  const r1 = {
    repository: 'andrewpucci/dependency-update-advisor',
    pr: 276,
    scale: 1,
    settings: {},
  };
  expect(publishTimeFloor(r1)).toBe(61);
  expect(publishTimeFloor({ ...r1, repository: 'andrewpucci/other' })).toBeNull();
  expect(publishTimeFloor({ ...r1, pr: 277 })).toBeNull();
  expect(publishTimeFloor({ ...r1, scale: 10 })).toBeNull();
  expect(publishTimeFloor({ ...r1, settings: { 'limits.a.b': 1 } })).toBeNull();
});
test('a lookup sent after the stop fails, unless the refused chunk could leave enough for it', async () => {
  // The least, 10, is what 5 bytes charge: a refused chunk of up to 5 bytes leaves too little.
  const stop = (sizes: number[]): RecordedLookup => {
    const body = bytes(FOUR_TOKENS);
    let at = 0;
    return { sent: true, outcome: 'budget', chunks: sizes.map((n) => body.slice(at, (at += n))) };
  };
  const after = (sizes: number[]) =>
    report([sent('times'), sent('times'), stop(sizes), sent('times')], 80);
  expect(await after([5, 2])).toMatchObject({ largestRefusable: 5, rules: { workCap: 'not met' } });
  // The figure past the cap is the stop's own, not the total after the lookup sent later.
  expect(await after([6, 1])).toMatchObject({
    stop: 3,
    pastCap: 13,
    rules: { workCap: 'for the maintainer' },
  });
});
test('delivered bytes past the share, or a timeout, fail rule 2', async () => {
  const lookups = [sent('times'), sent('times'), sent('budget'), refused];
  expect((await report(lookups, 80, { maxTotalBytes: 21 })).rules.nothingElse).toBe('met');
  expect((await report(lookups, 80, { maxTotalBytes: 20 })).rules.nothingElse).toBe('not met');
  expect((await report([sent('timeout')], 80)).rules.nothingElse).toBe('not met');
});
test('fewer members than the floor go to the maintainer only when rules 1 and 2 are met', async () => {
  const lookups = [sent('times'), sent('times'), sent('budget')];
  expect((await report(lookups, 80, { covered: 61, floor: 61 })).rules.floor).toBe('met');
  expect((await report(lookups, 80, { covered: 60, floor: 61 })).rules.floor).toBe(
    'for the maintainer',
  );
  expect((await report(lookups, 1000, { covered: 60, floor: 61 })).rules.floor).toBe('not met');
});
test('tokens are counted in every delivered chunk, whole or cut short', async () => {
  // The probe's empty packument: 25 tokens read in one chunk.
  const empty = '{"name":"probe","pad":0,"time":{"1.0.0":"2020-01-01T00:00:00.000Z"}}';
  expect(await countTokens([bytes(empty)], SLICE)).toBe(25);
  expect(await countTokens([bytes(FOUR_TOKENS)], SLICE)).toBe(4);
  expect(
    await countTokens(
      [...bytes(FOUR_TOKENS)].map((byte) => Uint8Array.of(byte)),
      SLICE,
    ),
  ).toBe(4);
  expect(await countTokens([], SLICE)).toBe(0);
  // Cut inside a character, and malformed after four tokens: what came before still counts.
  expect(await countTokens([bytes(FOUR_TOKENS), Uint8Array.of(0xe2)], SLICE)).toBe(4);
  expect(await countTokens([bytes(FOUR_TOKENS), bytes('garbage')], SLICE)).toBe(4);
  // An invalid byte inside a string: the object, the key's start and end, the string's start and its
  // "a" count, and nothing from the invalid byte on. A decoder that replaced it would count on.
  const invalid = [bytes('{"":"a'), Uint8Array.of(0xff), bytes('b"}')];
  expect(await countTokens(invalid, SLICE)).toBe(5);
});

const DAY = '2020-01-01T00:00:00.000Z';
const packument = (name: string, pad: string) =>
  JSON.stringify({ name, pad, time: { '1.0.0': DAY } });
/** The production reader, recorded, over `bodies` by name in `chunk`-byte chunks. */
function recorded(
  bodies: Record<string, string>,
  chunk: number,
  value: Partial<PublishTimeLimits>,
) {
  const recorder = createPublishTimeRecorder();
  const reader = recorder.record(createNpmPublishTimeReader)(
    {
      maxRequests: 10,
      maxJsonEntries: 100,
      maxJsonDepth: 20,
      maxWork: 100_000,
      maxRetainedBytes: 100_000,
      requestTimeoutMs: 1000,
      totalTimeoutMs: 10_000,
      ...LIMITS,
      maxTotalBytes: 100_000,
      ...value,
      maxResponseBytes: value.maxTotalBytes ?? 100_000,
    },
    {
      now: () => 0,
      fetch: async (url: string) => {
        const name = decodeURIComponent(url.split('/').at(-1)!);
        const body = bodies[name];
        if (name === 'fixture-refused') throw new TypeError('connection refused');
        if (body === undefined) return new Response('{}', { status: 404 });
        const all = bytes(body);
        let at = 0;
        return new Response(
          new ReadableStream({
            pull(controller) {
              if (at >= all.length) controller.close();
              else controller.enqueue(all.slice(at, (at += chunk)));
            },
          }),
          { headers: { 'content-type': 'application/json' } },
        );
      },
    },
  );
  if (reader.kind !== 'ready') throw new Error('reader');
  const read = (name: string) =>
    reader.read({
      name,
      versions: ['1.0.0'],
      source: { kind: 'registry', identity: 'https://registry.npmjs.org' },
      evaluationTime: Date.parse('2026-01-01T00:00:00Z'),
    });
  return {
    read,
    result: () =>
      publishTimeReport(recorder.recording()!, { completed: true, covered: 0, floor: null }),
  };
}
const BODIES = {
  'fixture-a': packument('fixture-a', 'x'),
  'fixture-b': packument('fixture-b', 'y'.repeat(2000)),
  'fixture-c': packument('fixture-c', 'z'),
};
test('the production reader stopped by the work cap in its second packument meets rules 1 and 2', async () => {
  const run = recorded(BODIES, 16, { maxWork: 1500 });
  for (const name of ['fixture-a', 'fixture-b', 'fixture-c', 'fixture-a']) await run.read(name);
  const result = await run.result();
  // The repeat of fixture-a is answered from the reader's own results, so it is no lookup.
  expect(result.lookups.map(({ sent: wasSent, outcome }) => [wasSent, outcome])).toEqual([
    [true, 'times'],
    [true, 'budget'],
    [false, 'budget'],
  ]);
  expect(result).toMatchObject({ stop: 2, rules: { workCap: 'met', nothingElse: 'met' } });
  // Only the prefix the reader took is counted, not the whole body.
  expect(result.lookups[1].bytes).toBeLessThan(BODIES['fixture-b'].length);
});
test('the count agrees with the exact cap the production reader needs', async () => {
  const free = recorded(BODIES, 16, {});
  await free.read('fixture-a');
  const { charge } = (await free.result()).lookups[0];
  for (const [maxWork, kind] of [
    [charge, 'times'],
    [charge - 1, 'unavailable'],
  ] as const)
    expect((await recorded(BODIES, 16, { maxWork }).read('fixture-a')).kind).toBe(kind);
});
test("a recount after the run uses the run's own decode slices", async () => {
  // packet.textBytes follows this setting, and a string's tokens follow the slices, so a recount at
  // another slice is off by a token. The body has three-byte characters, cut at chunk and slice ends.
  const body = { 'fixture-a': packument('fixture-a', '\u20ac'.repeat(20_000)) };
  const outside = packetLimits().textBytes;
  for (const chunk of [outside - 1, 65_536]) {
    const run = await atSettings({ 'limits.analysis.completionTokens': 32_768 }, async () => {
      expect(packetLimits().textBytes).not.toBe(outside);
      const free = recorded(body, chunk, { maxWork: 1_000_000, maxTotalBytes: 1_000_000 });
      await free.read('fixture-a');
      return free;
    });
    const { charge } = (await run.result()).lookups[0];
    await atSettings({ 'limits.analysis.completionTokens': 32_768 }, async () => {
      const kind = async (maxWork: number) =>
        (await recorded(body, chunk, { maxWork, maxTotalBytes: 1_000_000 }).read('fixture-a')).kind;
      expect(await kind(charge), `chunk ${chunk}`).toBe('times');
      expect(await kind(charge - 1), `chunk ${chunk}`).toBe('unavailable');
    });
  }
});
test('the production reader stopped by its byte share meets neither rule', async () => {
  const run = recorded(BODIES, 16, { maxTotalBytes: 500 });
  await run.read('fixture-a');
  await run.read('fixture-b');
  expect((await run.result()).rules).toMatchObject({ workCap: 'not met', nothingElse: 'not met' });
});
test('a failed response is recorded with its reason, and the report names nothing it read', async () => {
  const run = recorded(BODIES, 16, publishTimeCharge());
  await run.read('fixture-a');
  await run.read('fixture-none');
  const result = await run.result();
  expect(result.reasons).toEqual({ missing: 1 });
  const text = JSON.stringify(result);
  for (const secret of ['fixture', '1.0.0', 'registry', 'http', '2020-01-01'])
    expect(text).not.toContain(secret);
});
test('a lookup whose fetch fails is sent, and charged its read alone', async () => {
  const run = recorded(BODIES, 16, {});
  await run.read('fixture-refused');
  expect((await run.result()).lookups).toMatchObject([
    { sent: true, outcome: 'unknown', bytes: 0, tokens: 0, charge: 5 },
  ]);
});
test('a repeat the reader sends again is recorded again', async () => {
  // The result fits what the reader may retain, but not with its key, so it is not kept.
  const kept = JSON.stringify({
    kind: 'times',
    url: 'https://registry.npmjs.org/fixture-a',
    times: { '1.0.0': DAY },
    reasons: {},
  }).length;
  const run = recorded(BODIES, 16, { maxRetainedBytes: kept });
  await run.read('fixture-a');
  await run.read('fixture-a');
  const result = await run.result();
  expect(result.lookups.map(({ sent: wasSent, outcome }) => [wasSent, outcome])).toEqual([
    [true, 'budget'],
    [true, 'budget'],
  ]);
  expect(result.lookups[1].charge).toBe(result.lookups[0].charge);
  expect(result.rules.workCap).toBe('not met');
});
test('a run that opened no publish-time reader has no recording', async () => {
  expect(createPublishTimeRecorder().recording()).toBeNull();
});
