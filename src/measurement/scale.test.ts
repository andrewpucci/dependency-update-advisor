import { expect, test } from 'vite-plus/test';
import { buildRegister, checkSettings, definitionsOf, REGISTER } from '../limits.js';
import {
  effectiveSettings,
  aboveScaledMaximum,
  clampsByField,
  measuredLimits,
  measuredSettingsCheck,
  parseMeasureSettings,
  scaledDefinitions,
  settingsByField,
} from './scale.js';
import { corpusTable, summarizeCorpus } from './corpus.js';

const valueAt = (factor: number, id: string) =>
  buildRegister(scaledDefinitions(REGISTER, factor, buildRegister)).get(id)?.value;

test('scale 1 leaves every register value unchanged', () => {
  const scaled = buildRegister(scaledDefinitions(REGISTER, 1, buildRegister));
  expect([...scaled].map(([id, entry]) => [id, entry.value])).toEqual(
    [...REGISTER].map(([id, entry]) => [id, entry.value]),
  );
});

test('scales the hand-set evidence shares, envelope values, and research caps', () => {
  for (const id of [
    'evidence.allocation.signals.readers.upstream.maxRequests',
    'evidence.allocation.upstream.maxTotalBytes',
    'evidence.envelope.totalTimeoutMs',
    'evidence.envelope.maxResponseBytes',
    'research.maxJsonEntries',
  ])
    expect(valueAt(10, id), id).toBe(10 * (REGISTER.get(id)?.value ?? 0));
  // The attempt cap is derived from the change cap and the tag candidates (L11, item 5): no run
  // can record more, so it stays.
  expect(valueAt(10, 'research.maxAttempts')).toBe(REGISTER.get('research.maxAttempts')?.value);
});

test('scales the fitted share bases and rates with their ceilings, without binary noise', () => {
  for (const id of [
    'research.share.upstream.requests.base',
    'research.share.upstream.requests.rate.direct',
    'research.share.signals.malware.requests.rate.eligible',
    'collection.share.registry.requests.base',
    'collection.share.registry.requests.rate.npm',
    'research.share.upstream.bytes.rate.direct',
    'research.share.signals.metadata.bytes.rate.eligible',
  ])
    expect(valueAt(10, id), id).toBe(10 * (REGISTER.get(id)?.value ?? 0));
  // 5.9 × 3 is 17.700000000000003 in binary floating point; the scaled rate stays 17.7.
  expect(valueAt(3, 'research.share.upstream.requests.rate.direct')).toBe(17.7);
  expect(valueAt(3, 'research.share.signals.publishTimes.requests.rate.eligible')).toBe(3.75);
  // A base the fit kept at its ceiling is derived, so it follows the scaled ceiling.
  expect(valueAt(10, 'research.share.advisory.bytes.base')).toBe(
    10 * (REGISTER.get('evidence.allocation.advisory.maxTotalBytes')?.value ?? 0),
  );
  // The metadata bases are one uv member's two PyPI reads (L11, #383): the request count is
  // structural and stays, and the byte base follows the scaled response cap.
  expect(valueAt(10, 'research.share.signals.metadata.requests.base')).toBe(2);
  expect(valueAt(10, 'research.share.signals.metadata.bytes.base')).toBe(
    2 * 10 * (REGISTER.get('evidence.envelope.maxResponseBytes')?.value ?? 0),
  );
  // 2.5 × 3 stays 7.5.
  expect(valueAt(3, 'research.share.signals.metadata.requests.rate.eligible')).toBe(7.5);
});

test('derives the PyPI metadata ceilings from the packet change limit, scaled only through the share', () => {
  // Two reads per change is a structural bound, so the request ceiling does not scale; the byte
  // ceiling is the base and eligible rate for every change, so it scales with them.
  const requests = 'evidence.allocation.signals.readers.metadata.maxRequests';
  const bytes = 'evidence.allocation.signals.readers.metadata.maxTotalBytes';
  expect(valueAt(10, requests)).toBe(REGISTER.get(requests)?.value);
  expect(valueAt(10, bytes)).toBe(10 * (REGISTER.get(bytes)?.value ?? 0));
});

test('recomputes derived entries from the scaled inputs', () => {
  // The freshness reads are a structural count of fixed call sites, which no run exceeds, so only
  // the snapshot share scales in the transport total.
  expect(valueAt(10, 'evidence.allocation.transport.maxRequests')).toBe(
    10 * (REGISTER.get('evidence.allocation.transport.snapshot.maxRequests')?.value ?? 0) +
      (REGISTER.get('evidence.allocation.transport.freshness.maxRequests')?.value ?? 0),
  );
  for (const id of [
    'evidence.allocation.transport.maxTotalBytes',
    // The retained-byte cap copies the research cache total (#467), so it scales through it.
    'research.maxRetainedBytes',
    'w2.session.maxRequests',
    'w2.session.maxTotalBytes',
    'research.maxJsonEntries',
  ])
    expect(valueAt(10, id), id).toBe(10 * (REGISTER.get(id)?.value ?? 0));
  // The publish-time share follows its scaled maximum (#480), not 10 times its value, so the
  // signals and envelope byte totals scale by the other shares and that maximum.
  const share = 'evidence.allocation.signals.readers.publishTimes.maxTotalBytes';
  const lift = valueAt(10, share)! - 10 * (REGISTER.get(share)?.value ?? 0);
  expect(lift).toBeLessThan(0);
  for (const id of ['evidence.allocation.signals.maxTotalBytes', 'evidence.envelope.maxTotalBytes'])
    expect(valueAt(10, id), id).toBe(10 * (REGISTER.get(id)?.value ?? 0) + lift);
});

test('the advisory ceiling follows the scaled evidence deadline', () => {
  // It is floor(deadline ÷ slowest OSV response ÷ 2) (#467), so it grows with the deadline and,
  // rounded down from the scaled deadline, is at least ten times the production ceiling.
  const id = 'evidence.allocation.advisory.maxRequests';
  const production = REGISTER.get(id)?.value ?? 0;
  expect(valueAt(10, id)).toBeGreaterThanOrEqual(10 * production);
  expect(valueAt(10, id)).toBeLessThan(10 * (production + 1));
});

test('the CPU harm caps follow the scaled evidence deadline', () => {
  // A harm cap is the count whose parse takes a quarter of the deadline (L11, 2026-11-28), so a
  // demand run's longer deadline also lifts it, and the work it measures is not censored.
  for (const id of ['research.maxWork', 'w2.npm.maxJsonEntries'])
    expect(valueAt(10, id), id).toBeGreaterThan(REGISTER.get(id)?.value ?? 0);
});

test('leaves limits outside the read budget unchanged', () => {
  for (const id of [
    'packet.bytes',
    'job.budget',
    'runner.heapBytesPerPacketByte',
    'runner.unitExpansionHeapBytes',
    'analysis.replyHeapBytes',
    // Derived from the response cap, which scales, but held as a parse bound (#467).
    'w2.session.maxFileBytes',
    'w2.uv.maxFileBytes',
  ])
    expect(valueAt(10, id), id).toBe(REGISTER.get(id)?.value);
});

test('the packet byte limit stays at its production value while the heap terms scale', () => {
  // The off-heap buffers and the retained evidence grow with the read budget, which would lower
  // the packet cap; a demand run holds it, so it admits every packet production admits.
  const scaled = buildRegister(scaledDefinitions(REGISTER, 10, buildRegister));
  const at = (id: string) => scaled.get(id)?.value ?? 0;
  for (const id of ['runner.offHeapBytes', 'runner.evidenceRetainedHeapBytes'])
    expect(at(id), id).toBeGreaterThan(REGISTER.get(id)?.value ?? 0);
  expect(at('packet.bytes')).toBe(REGISTER.get('packet.bytes')?.value);
  expect(at('analysis.projectionBytes')).toBe(REGISTER.get('analysis.projectionBytes')?.value);
  // The config cap, a parse bound held beside the packet, stays too, though the blob one scaled
  // response carries grows.
  expect(at('snapshot.maxReadableBlobBytes')).toBeGreaterThan(
    REGISTER.get('snapshot.maxReadableBlobBytes')?.value ?? 0,
  );
  expect(at('config.maxBytes')).toBe(REGISTER.get('config.maxBytes')?.value);
});

test('rejects a scale that is not a positive integer', () => {
  for (const factor of [0, -2, 1.5, Number.NaN, Number.POSITIVE_INFINITY])
    expect(() => scaledDefinitions(REGISTER, factor, buildRegister), String(factor)).toThrow(
      /positive integer/,
    );
});

test('the snapshot blob cap follows the scaled response cap; the session file cap is held', () => {
  // The snapshot cap is what one blob response carries (L11, area 2), so a demand run's larger
  // response cap also admits larger config and excerpt blobs. The session file cap is derived the
  // same way but held as a parse bound (#467), with the npm and uv caps that copy it.
  expect(valueAt(10, 'snapshot.maxBlobBytes')).toBeGreaterThan(
    9 * (REGISTER.get('snapshot.maxBlobBytes')?.value ?? 0),
  );
  for (const id of ['w2.session.maxFileBytes', 'w2.npm.maxFileBytes'])
    expect(valueAt(10, id), id).toBe(REGISTER.get(id)?.value);
});

test('a scaled run holds the adopter settings to the production bounds', () => {
  const production = definitionsOf(REGISTER);
  const scaled = scaledDefinitions(REGISTER, 10, buildRegister);
  // The scaled defaults break the production joint maxima by design (the GitHub request shares
  // pass the token quota), so checking the scaled register would reject every config.
  expect(checkSettings(scaled, new Map()).problems).not.toEqual([]);
  const check = measuredSettingsCheck(checkSettings, production, buildRegister);
  const atDefaults = check(scaled, new Map());
  expect(atDefaults.problems).toEqual([]);
  expect(atDefaults.register.get('evidence.allocation.session.maxRequests')?.value).toBe(
    valueAt(10, 'evidence.allocation.session.maxRequests'),
  );
  // A setting production refuses is still refused.
  const id = 'evidence.allocation.transport.snapshot.maxRequests';
  const above = new Map([[id, (REGISTER.get('github.token.requestCapMax')?.value ?? 0) + 1]]);
  expect(check(scaled, above).problems).toEqual(checkSettings(production, above).problems);
  expect(check(scaled, above).problems).not.toEqual([]);
});

test('MEASURE_SETTINGS names adopter settings by config field, as the config parser reads them', () => {
  expect(parseMeasureSettings(undefined, REGISTER)).toEqual(new Map());
  expect(parseMeasureSettings(' ', REGISTER)).toEqual(new Map());
  const parsed = parseMeasureSettings('{"limits.coverage.packetChanges": 320}', REGISTER);
  expect(parsed).toEqual(new Map([['packet.changes', 320]]));
  expect(settingsByField(parsed, REGISTER)).toEqual({ 'limits.coverage.packetChanges': 320 });
  for (const text of ['[320]', '320', 'null'])
    expect(() => parseMeasureSettings(text, REGISTER), text).toThrow(/JSON object/u);
  expect(() => parseMeasureSettings('{"packet.changes": 320}', REGISTER)).toThrow(
    /not an adopter setting/u,
  );
  for (const value of ['0', '1.5', '"320"'])
    expect(() =>
      parseMeasureSettings(`{"limits.coverage.packetChanges": ${value}}`, REGISTER),
    ).toThrow(/safe integer/u);
});

test('a run at measured settings uses the production register at them, scaled, and refuses a broken bound', () => {
  const production = definitionsOf(REGISTER);
  const applied = new Map([['packet.changes', 320]]);
  const atSettings = checkSettings(production, applied).register;
  for (const factor of [1, 10]) {
    const { definitions, register } = measuredLimits(
      production,
      factor,
      applied,
      checkSettings,
      buildRegister,
    );
    expect(register.get('packet.changes')?.value).toBe(320);
    // The held packet cap is production's at the settings, below its default value.
    expect(register.get('packet.bytes')?.value).toBe(atSettings.get('packet.bytes')?.value);
    expect(register.get('packet.bytes')?.value).toBeLessThan(
      REGISTER.get('packet.bytes')?.value ?? 0,
    );
    expect(register.get('evidence.allocation.session.maxRequests')?.value).toBe(
      factor * (atSettings.get('evidence.allocation.session.maxRequests')?.value ?? 0),
    );
    // A config read later keeps the measured settings where it sets none of its own.
    expect(buildRegister(definitions, new Map()).get('packet.changes')?.value).toBe(320);
  }
  // At no settings the run is the scaled defaults.
  const values = (register: ReadonlyMap<string, { value: number }>) =>
    [...register].map(([id, entry]) => [id, entry.value]);
  expect(
    values(measuredLimits(production, 10, new Map(), checkSettings, buildRegister).register),
  ).toEqual(values(buildRegister(scaledDefinitions(REGISTER, 10, buildRegister))));
  const max = REGISTER.get('packet.changesMax')?.value ?? 0;
  expect(() =>
    measuredLimits(
      production,
      1,
      new Map([['packet.changes', max + 1]]),
      checkSettings,
      buildRegister,
    ),
  ).toThrow(/packet\.changesMax/u);
});

test('a config read at measured settings is checked together with them', () => {
  const production = definitionsOf(REGISTER);
  const calls = new Map([
    ['analysis.maxConcurrentCalls', REGISTER.get('analysis.maxConcurrentCallsMax')?.value ?? 0],
  ]);
  // The most concurrent calls that fit at the default change limit don't fit at 320 changes.
  expect(checkSettings(production, calls).problems).toEqual([]);
  const check = measuredSettingsCheck(
    checkSettings,
    production,
    buildRegister,
    new Map([['packet.changes', 320]]),
  );
  const { problems } = check(scaledDefinitions(REGISTER, 1, buildRegister), calls);
  expect(problems).toEqual(
    checkSettings(production, new Map([['packet.changes', 320], ...calls])).problems,
  );
  expect(problems).not.toEqual([]);
});

test('the effective settings are the run register values, read budgets at their scaled value', () => {
  const production = definitionsOf(REGISTER);
  const share = 'evidence.allocation.transport.snapshot.maxRequests';
  const field = REGISTER.get(share)?.configurable?.setting ?? '';
  const applied = new Map([['packet.changes', 320]]);
  const { definitions } = measuredLimits(production, 10, applied, checkSettings, buildRegister);
  // A config that sets the change limit too takes the requested value's place.
  const run = buildRegister(definitions, new Map([['packet.changes', 280]]));
  expect(effectiveSettings(['packet.changes', share, 'packet.changes'], run)).toEqual({
    'limits.coverage.packetChanges': 280,
    [field]: 10 * (REGISTER.get(share)?.value ?? 0),
  });
});

test('an unset share that follows its maximum follows its scaled maximum (#480)', () => {
  const id = 'evidence.allocation.signals.readers.publishTimes.maxTotalBytes';
  const maximum = 'signals.publishTimes.maxTotalBytesMax';
  const definitions = scaledDefinitions(REGISTER, 10, buildRegister);
  expect(definitions.find((definition) => definition.id === id)?.configurable).toMatchObject({
    followsMaximum: true,
  });
  const scaled = buildRegister(definitions);
  // The work cap grows slower than the deadline, so the scaled maximum is under 10 times the
  // production share; the share takes the maximum, never 10 times its production value.
  expect(scaled.get(maximum)!.value).toBeGreaterThan(REGISTER.get(id)!.value);
  expect(scaled.get(maximum)!.value).toBeLessThan(10 * REGISTER.get(id)!.value);
  expect(scaled.get(id)!.value).toBe(scaled.get(maximum)!.value);
  expect(aboveScaledMaximum(scaled, new Set([id]))).toEqual([]);
  // At factor 1 nothing scales, and the setting still follows its maximum.
  expect(buildRegister(scaledDefinitions(REGISTER, 1, buildRegister)).get(id)!.value).toBe(
    REGISTER.get(id)!.value,
  );
});

test('a measured setting of a following share stays pinned, held at most at its scaled maximum', () => {
  const id = 'evidence.allocation.signals.readers.publishTimes.maxTotalBytes';
  const maximum = 'signals.publishTimes.maxTotalBytesMax';
  const production = definitionsOf(REGISTER);
  const run = (factor: number, value: number) =>
    measuredLimits(production, factor, new Map([[id, value]]), checkSettings, buildRegister);
  const scaledMaximum = run(10, 1).register.get(maximum)!.value;
  // At factor 10 the scaled work cap would allow more, but the maximum is never above the largest
  // size the publish-time probe timed (#523, H7), so that size holds it.
  expect(scaledMaximum).toBe(REGISTER.get('npm.publishTimeProbedBytes')!.value);
  // Pinned and scaled by the factor, as every measured read budget is, while under the maximum.
  for (const value of [1_000_000, Math.floor(scaledMaximum / 10)]) {
    const at = run(10, value);
    expect(at.register.get(id)?.value).toBe(10 * value);
    expect(at.clamped).toEqual([]);
    expect(at.definitions.find((entry) => entry.id === id)?.configurable).not.toHaveProperty(
      'followsMaximum',
    );
  }
  // The default, scaled by 10, passes the scaled maximum, which grows by less: the run holds the
  // share at that maximum and records the clamp instead of refusing (measurement only).
  const held = run(10, REGISTER.get(id)!.value);
  expect(held.register.get(id)?.value).toBe(scaledMaximum);
  expect(held.clamped).toEqual([
    { id, scaled: 10 * REGISTER.get(id)!.value, value: scaledMaximum, maximum },
  ]);
  expect(clampsByField(held.clamped, REGISTER)).toEqual({
    'limits.evidenceBytes.publishTimeSignal': {
      scaled: 10 * REGISTER.get(id)!.value,
      value: scaledMaximum,
    },
  });
  // At factor 1 nothing passes its maximum, so nothing is clamped.
  for (const value of [1_000_000, REGISTER.get(id)!.value]) {
    expect(run(1, value).register.get(id)?.value).toBe(value);
    expect(run(1, value).clamped).toEqual([]);
  }
});

test('a config read in a measured run whose deadline lowers the maximum holds the pinned share there, without throwing', () => {
  const id = 'evidence.allocation.signals.readers.publishTimes.maxTotalBytes';
  const maximum = 'signals.publishTimes.maxTotalBytesMax';
  const deadline = 'evidence.envelope.totalTimeoutMs';
  const production = definitionsOf(REGISTER);
  for (const applied of [
    new Map<string, number>(),
    new Map([[id, 1_000_000]]),
    new Map([[id, 2_000_000]]),
  ]) {
    const measured = measuredLimits(production, 10, applied, checkSettings, buildRegister);
    const clamps: unknown[] = [];
    const check = measuredSettingsCheck(checkSettings, production, buildRegister, applied, (c) =>
      clamps.push(...c),
    );
    // The config sets the production deadline, unscaled, so the run's maximum is production's.
    const result = check(
      measured.definitions,
      new Map([[deadline, REGISTER.get(deadline)!.value]]),
    );
    const runMaximum = result.register.get(maximum)!.value;
    expect(runMaximum).toBe(REGISTER.get(maximum)!.value);
    expect(result.problems).toEqual([]);
    const pinned = applied.get(id);
    if (pinned === undefined || 10 * pinned <= runMaximum) {
      // An unset share follows the run's maximum; a pinned one under it stays.
      expect(result.register.get(id)!.value).toBe(pinned === undefined ? runMaximum : 10 * pinned);
      expect(clamps).toEqual([]);
    } else {
      expect(result.register.get(id)!.value).toBe(runMaximum);
      expect(clamps).toEqual([{ id, scaled: 10 * pinned, value: runMaximum, maximum }]);
    }
  }
  // A config that sets the share above its maximum is reported by the production check, never
  // clamped and never thrown.
  const measured = measuredLimits(production, 10, new Map(), checkSettings, buildRegister);
  const check = measuredSettingsCheck(checkSettings, production, buildRegister);
  const above = check(measured.definitions, new Map([[id, Number.MAX_SAFE_INTEGER]]));
  expect(above.problems.length).toBeGreaterThan(0);
  expect(above.register.get(id)?.value).toBe(Number.MAX_SAFE_INTEGER);
});

test('the corpus summary names a clamped setting with its scaled and held values', () => {
  const clamped = {
    'limits.evidenceBytes.publishTimeSignal': { scaled: 243_102_820, value: 126_170_760 },
  };
  const summary = summarizeCorpus(
    [],
    1,
    1,
    { 'limits.evidenceBytes.publishTimeSignal': 24_310_282 },
    clamped,
  );
  expect(summary.clamped).toEqual(clamped);
  expect(corpusTable(summary)).toContain(
    'Settings: limits.evidenceBytes.publishTimeSignal = 24310282 (held at 126170760, its scaled maximum, not the scaled 243102820).',
  );
});

test('at factor 1 a measured setting of a share that follows its maximum is kept, not the maximum', () => {
  const id = 'evidence.allocation.signals.readers.publishTimes.maxTotalBytes';
  const production = definitionsOf(REGISTER);
  const { definitions, register } = measuredLimits(
    production,
    1,
    new Map([[id, 1_000_000]]),
    checkSettings,
    buildRegister,
  );
  expect(register.get(id)?.value).toBe(1_000_000);
  expect(definitions.find((entry) => entry.id === id)?.configurable).not.toHaveProperty(
    'followsMaximum',
  );
  // Unset, at factor 1, it still follows its maximum.
  const unset = measuredLimits(production, 1, new Map(), checkSettings, buildRegister).register;
  expect(unset.get(id)?.value).toBe(REGISTER.get('signals.publishTimes.maxTotalBytesMax')?.value);
});
