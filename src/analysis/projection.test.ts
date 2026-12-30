import { expect, test, vi } from 'vite-plus/test';
import { analysisScenario } from '../../tests/parity/analysis.js';
import { parseReviewConfig } from '../config.js';
import { validateReviewPacket } from '../schema.js';
import { formDecisionUnits } from '../units.js';
import { analysisLimits, prepareAnalysisBatch, preparedSnapshot } from './contract.js';
import { snapshotData } from './projection.js';
import * as limitsModule from '../limits.js';

const { ANALYSIS_REQUEST_TEXT, limit } = limitsModule;

test('projects actual mixed collector units with short aliases and independent coverage', async () => {
  const { input } = await analysisScenario();
  const result = prepareAnalysisBatch({ ...input, limits: analysisLimits() });
  expect(result.kind).toBe('prepared');
  if (result.kind !== 'prepared') throw new Error('preparation');
  const { batch } = result;
  const projection = JSON.parse(batch.request.messages[1].content);
  expect(batch.unitIds).toEqual(input.unitIds);
  expect(Math.max(...input.unitIds.map((id) => id.length))).toBeGreaterThan(128);
  expect(projection.units.map((unit: { id: string }) => unit.id)).toEqual(
    input.unitIds.map((_, i) => 'u' + i.toString(36)),
  );
  expect(Object.keys(projection.coverage)).toEqual(['npm', 'actions', 'uv']);
  expect(batch.requestBytes).toBe(Buffer.byteLength(JSON.stringify(batch.request)));
  const { packet } = input.inventory;
  const rawIds = [
    ...input.unitIds,
    ...packet.changes.map((change) => change.id),
    ...packet.sources.map((source) => source.id),
    ...packet.findings.map((finding) => finding.id),
  ];
  // Compare decoded leaves: quoted unit IDs never match the escaped wire text.
  const leaves: string[] = [];
  const collect = (value: unknown): void => {
    if (typeof value === 'string') leaves.push(value);
    else if (value && typeof value === 'object')
      for (const [key, item] of Object.entries(value)) {
        leaves.push(key);
        collect(item);
      }
  };
  collect(projection);
  expect(rawIds.filter((id) => leaves.some((leaf) => leaf.includes(id)))).toEqual([]);
  expect(Object.isFrozen(batch)).toBe(true);
  expect(Object.isFrozen(batch.request.messages)).toBe(true);
});

test.each([
  { name: 'just inside the window', offset: -1, fixed: false, result: 'inside' },
  { name: 'at the window end', offset: 0, fixed: false, result: 'passed' },
  { name: 'inside the window but fixing an advisory', offset: -1, fixed: true, result: 'exempt' },
])('sends the release-age result for a version $name', async ({ offset, fixed, result }) => {
  const { input } = await analysisScenario();
  const packet = structuredClone(input.inventory.packet);
  const release = packet.findings.find((finding) => finding.kind === 'releaseMetadata');
  if (release?.kind !== 'releaseMetadata' || release.publishedAt === undefined)
    throw new Error('fixture has no dated release finding');
  // The fixture's own steps are what the model must not be asked to repeat once the window passed.
  expect(release.remediation.length).toBeGreaterThan(0);
  const windowEndsAt = release.publishedAt + 86_400_000;
  const findings = [
    release,
    ...(fixed
      ? [
          {
            id: 'fix',
            memberId: release.memberId,
            kind: 'vulnerability' as const,
            applicability: 'resolved_by_proposed' as const,
            references: release.references,
            rationale: 'Synthetic fix.',
            remediation: [],
            validation: [],
          },
        ]
      : []),
  ];
  const inventory = formDecisionUnits({ ...packet, findings });
  const prepared = prepareAnalysisBatch({
    ...input,
    inventory,
    evaluatedAt: windowEndsAt + offset,
    limits: analysisLimits(),
  });
  if (prepared.kind !== 'prepared') throw new Error(`preparation: ${JSON.stringify(prepared)}`);
  const snapshot = preparedSnapshot(prepared.batch)!;
  const projection = JSON.parse(prepared.batch.request.messages[1].content);
  const memberId = snapshot.members.find(({ id }) => id === release.memberId)!.alias;
  const findingId = snapshot.findings.find(({ id }) => id === release.id)!.alias;
  const wired = projection.units.flatMap(
    (item: { policy: { releaseAges: unknown[] } }) => item.policy.releaseAges,
  );
  expect(wired).toEqual([
    {
      memberId,
      findingId,
      result,
      ...(result === 'inside' ? { windowEndsAt: new Date(windowEndsAt).toISOString() } : {}),
    },
  ]);
  const sent = projection.findings.find(({ id }: { id: string }) => id === findingId);
  const steps = result === 'inside' ? release : { remediation: [], validation: [] };
  expect(sent.remediation).toEqual(steps.remediation);
  expect(sent.validation).toEqual(steps.validation);
  // The packet the snapshot holds keeps every step.
  expect(snapshot.findings.find(({ id }) => id === release.id)!.value).toEqual(release);
});

/** The fixture's packet cut to its first dated release finding, with `edit` applied to it. */
async function releaseScenario(edit: object = {}) {
  const { input } = await analysisScenario();
  const packet = structuredClone(input.inventory.packet);
  const found = packet.findings.find((finding) => finding.kind === 'releaseMetadata');
  if (found?.kind !== 'releaseMetadata' || found.publishedAt === undefined)
    throw new Error('fixture has no dated release finding');
  const release = { ...found, publishedAt: found.publishedAt, ...edit };
  return { input, release, inventory: formDecisionUnits({ ...packet, findings: [release] }) };
}

test('keeps the steps of a deprecated release whose window has passed', async () => {
  const { input, release, inventory } = await releaseScenario({
    deprecated: { marker: 'deprecated', reason: 'Synthetic registry reason' },
  });
  const prepared = prepareAnalysisBatch({
    ...input,
    inventory,
    evaluatedAt: release.publishedAt + 86_400_000,
    limits: analysisLimits(),
  });
  if (prepared.kind !== 'prepared') throw new Error(`preparation: ${JSON.stringify(prepared)}`);
  const projection = JSON.parse(prepared.batch.request.messages[1].content);
  expect(
    projection.units.flatMap((unit: { policy: { releaseAges: { result: string }[] } }) =>
      unit.policy.releaseAges.map(({ result }) => result),
    ),
  ).toEqual(['passed']);
  expect(release.remediation.length).toBeGreaterThan(0);
  expect(projection.findings[0].remediation).toEqual(release.remediation);
  expect(projection.findings[0].validation).toEqual(release.validation);
});

test('prepares a batch whose release window ends past the last date a timestamp can hold', async () => {
  const { input, release, inventory } = await releaseScenario();
  const config = parseReviewConfig(
    JSON.stringify({
      version: 1,
      analysis: { provider: 'mistral', model: 'synthetic-model' },
      policy: { minimumReleaseAgeDays: 100_000_000 },
    }),
  );
  expect(config.ok).toBe(true);
  const prepared = prepareAnalysisBatch({
    ...input,
    config,
    inventory,
    evaluatedAt: release.publishedAt,
    limits: analysisLimits(),
  });
  if (prepared.kind !== 'prepared') throw new Error(`preparation: ${JSON.stringify(prepared)}`);
  const snapshot = preparedSnapshot(prepared.batch)!;
  const projection = JSON.parse(prepared.batch.request.messages[1].content);
  expect(
    projection.units.flatMap(
      (unit: { policy: { releaseAges: unknown[] } }) => unit.policy.releaseAges,
    ),
  ).toEqual([
    {
      memberId: snapshot.members.find(({ id }) => id === release.memberId)!.alias,
      findingId: 'f0',
      result: 'inside',
    },
  ]);
});

test('the request is the same with and without an upstream disposition', async () => {
  const { input, scenario } = await analysisScenario();
  const request = (disposed: boolean) => {
    const candidate = structuredClone(input.inventory.packet) as unknown as {
      changes: { ecosystem: string; evidence: Record<string, Record<string, unknown>> }[];
    };
    let entries = 0;
    for (const { ecosystem, evidence } of candidate.changes) {
      if (ecosystem === 'actions' || !evidence.upstream) continue;
      delete evidence.upstream.disposition;
      if (!disposed) continue;
      entries += 1;
      evidence.upstream.disposition =
        evidence.upstream.status === 'available' ? 'reviewed' : 'unlinked';
    }
    const result = validateReviewPacket(candidate, scenario.fixture.expected);
    if (!result.ok) throw new Error('fixture packet rejected');
    const inventory = formDecisionUnits(result.packet);
    const prepared = prepareAnalysisBatch({ ...input, inventory, limits: analysisLimits() });
    if (prepared.kind !== 'prepared') throw new Error('preparation');
    return { entries, text: JSON.stringify(prepared.batch.request) };
  };
  const disposed = request(true);
  expect(disposed.entries).toBeGreaterThan(0);
  expect(disposed.text).toBe(request(false).text);
});

test('a removal shows the model no release evidence to complete', async () => {
  const { input, scenario } = await analysisScenario({ inventory: { extras: true } });
  const packet = structuredClone(input.inventory.packet) as unknown as {
    changes: { id: string; kind: string; evidence: Record<string, Record<string, unknown>> }[];
  };
  const removal = packet.changes.find((change) => change.kind === 'removal')!;
  const shown = (disposition: string) => {
    removal.evidence.upstream = {
      status: 'partial',
      reasons: ['unsupported'],
      sourceIds: [],
      disposition,
    };
    const accepted = validateReviewPacket(packet, scenario.fixture.expected);
    if (!accepted.ok) throw new Error('fixture packet rejected');
    const inventory = formDecisionUnits(accepted.packet);
    const result = prepareAnalysisBatch({ ...input, inventory, limits: analysisLimits() });
    if (result.kind !== 'prepared') throw new Error('preparation');
    const { alias } = preparedSnapshot(result.batch)!.members.find((m) => m.id === removal.id)!;
    const { units } = JSON.parse(result.batch.request.messages[1].content) as {
      units: {
        members: { id: string; evidence: object }[];
        evidence: { memberId: string; category: string }[];
        policy: { gaps: { memberId: string; category: string }[] };
      }[];
    };
    const ofRemoval = (links: { memberId: string; category: string }[]) =>
      links.filter((link) => link.memberId === alias).map((link) => link.category);
    return {
      member: units.flatMap((unit) => unit.members).find((m) => m.id === alias)!.evidence,
      links: units.flatMap((unit) => ofRemoval(unit.evidence)),
      gaps: units.flatMap((unit) => ofRemoval(unit.policy.gaps)),
    };
  };
  const [none, unneeded] = [shown('none'), shown('unneeded')];
  expect(none.member).toHaveProperty('upstream');
  expect(none.gaps).toContain('upstream');
  const { upstream: _upstream, ...rest } = none.member as Record<string, unknown>;
  expect(unneeded).toEqual({
    member: rest,
    links: none.links.filter((category) => category !== 'upstream'),
    gaps: none.gaps.filter((category) => category !== 'upstream'),
  });
});

test('shortens multibyte upstream text without changing source identity or other evidence', async () => {
  const { input, scenario } = await analysisScenario();
  const candidate = {
    ...input.inventory.packet,
    sources: input.inventory.packet.sources.map((source) =>
      source.provenance.kind === 'upstream'
        ? {
            ...source,
            provenance: { ...source.provenance, excerpt: '🙂"🙂"🙂"', excerptTruncated: false },
          }
        : source,
    ),
  };
  const accepted = validateReviewPacket(candidate, scenario.fixture.expected);
  if (!accepted.ok) throw new Error('fixture packet rejected');
  const inventory = formDecisionUnits(accepted.packet);
  const result = prepareAnalysisBatch({
    ...input,
    inventory,
    limits: { ...analysisLimits(), sourceBytes: 5 },
  });
  expect(result.kind).toBe('prepared');
  if (result.kind !== 'prepared') throw new Error('preparation');
  const data = JSON.parse(result.batch.request.messages[1].content);
  for (const source of data.sources.filter(
    (s: { provenance: { kind: string } }) => s.provenance.kind === 'upstream',
  )) {
    expect(source.provenance.excerpt).toBe('🙂"');
    expect(source.provenance.excerptTruncated).toBe(true);
    const original = preparedSnapshot(result.batch)!.sources.find(
      (entry) => entry.alias === source.id,
    )!.value;
    expect(source.status).toBe(original.status);
    if (original.provenance.kind === 'upstream')
      expect(source.provenance.url).toBe(original.provenance.url);
  }
  expect(result.batch.requestBytes).toBe(Buffer.byteLength(JSON.stringify(result.batch.request)));
});

test('configuration failure, missing selection, and invalid time cannot yield a prepared batch', async () => {
  const { input } = await analysisScenario();
  for (const config of [
    parseReviewConfig('{'),
    parseReviewConfig('{"version":1}'),
    parseReviewConfig('{"version":1,"analysis":{"provider":"other","model":"x"}}'),
  ]) {
    expect(prepareAnalysisBatch({ ...input, config, limits: analysisLimits() })).toMatchObject({
      kind: 'unavailable',
      category: 'configuration',
      attempted: false,
    });
  }
  for (const evaluatedAt of [NaN, Infinity, 1.5])
    expect(prepareAnalysisBatch({ ...input, evaluatedAt, limits: analysisLimits() }).kind).toBe(
      'invalid',
    );
});

test('rejects an out-of-order or caller-forged inventory instead of trusting supplied policy', async () => {
  const { input } = await analysisScenario();
  expect(
    prepareAnalysisBatch({
      ...input,
      limits: analysisLimits(),
      unitIds: [...input.unitIds].reverse(),
    }),
  ).toMatchObject({ kind: 'invalid', attempted: false });
  expect(
    prepareAnalysisBatch({
      ...input,
      limits: analysisLimits(),
      policy: { effectiveCeiling: 'merge' },
    }),
  ).toMatchObject({ kind: 'invalid', attempted: false });
  const inventory = {
    ...structuredClone(input.inventory),
    units: [...input.inventory.units].reverse(),
  };
  expect(prepareAnalysisBatch({ ...input, inventory, limits: analysisLimits() })).toMatchObject({
    kind: 'invalid',
  });
});

test('binds config and evaluation time locally without placing the binding in the request', async () => {
  const { input } = await analysisScenario();
  const first = prepareAnalysisBatch({ ...input, limits: analysisLimits() });
  const second = prepareAnalysisBatch({
    ...input,
    evaluatedAt: input.evaluatedAt + 1,
    limits: analysisLimits(),
  });
  expect(first.kind).toBe('prepared');
  expect(second.kind).toBe('prepared');
  if (first.kind !== 'prepared' || second.kind !== 'prepared') throw new Error('preparation');
  expect(second.batch.batchId).not.toBe(first.batch.batchId);
  expect(JSON.stringify(first.batch.request)).not.toContain(first.batch.batchId);
});

test.each(['malware', 'security-fix', 'optional-failed', 'recent'] as const)(
  'preserves actual C3 evaluation and lookup distinctions for %s',
  async (mode) => {
    const { input } = await analysisScenario({ mode });
    const result = prepareAnalysisBatch({ ...input, limits: analysisLimits() });
    expect(result.kind).toBe('prepared');
    if (result.kind !== 'prepared') throw new Error('preparation');
    const snapshot = preparedSnapshot(result.batch)!;
    const data = JSON.parse(result.batch.request.messages[1].content);
    expect(
      data.units.map(
        (unit: { policy: { effectiveCeiling: string } }) => unit.policy.effectiveCeiling,
      ),
    ).toEqual(
      input.inventory.units.map(
        (unit) => snapshot.policy.units.find((p) => p.id === unit.id)!.effectiveCeiling,
      ),
    );
    expect(data.context.dependencies).toHaveLength(snapshot.members.length);
    expect(
      data.context.dependencies.every(
        (context: { status: string }) => context.status === 'disabled',
      ),
    ).toBe(true);
    if (mode === 'malware') expect(snapshot.holds.length).toBeGreaterThan(0);
    if (mode === 'optional-failed')
      expect(snapshot.policy.units.flatMap((unit) => unit.uncheckedSignals).length).toBeGreaterThan(
        0,
      );
  },
);

test('exposes no unrelated members through shared source subjects in a subset', async () => {
  const { input } = await analysisScenario();
  const result = prepareAnalysisBatch({
    ...input,
    unitIds: [input.unitIds[0]],
    limits: analysisLimits(),
  });
  expect(result.kind).toBe('prepared');
  if (result.kind !== 'prepared') throw new Error('preparation');
  const snapshot = preparedSnapshot(result.batch)!;
  const data = JSON.parse(result.batch.request.messages[1].content);
  expect(data.units).toHaveLength(1);
  const memberAliases = snapshot.members.map((member) => member.alias);
  for (const source of data.sources) {
    expect(source.memberIds.every((id: string) => memberAliases.includes(id))).toBe(true);
    if (source.provenance.kind === 'upstream')
      expect(
        source.provenance.subjects.every((subject: { memberId: string }) =>
          memberAliases.includes(subject.memberId),
        ),
      ).toBe(true);
  }
  expect(preparedSnapshot({ ...result.batch })).toBeUndefined();
});

test('retains a partial coverage reference without disclosing unrelated upstream text', async () => {
  const { input, scenario } = await analysisScenario();
  const upstream = input.inventory.packet.sources.filter(
    (source) => source.ecosystems.includes('uv') && source.provenance.kind === 'upstream',
  );
  const unrelated =
    upstream.find((source) => source.provenance.kind === 'upstream' && source.provenance.range) ??
    upstream[0];
  if (!unrelated || unrelated.provenance.kind !== 'upstream') throw new Error('fixture source');
  const sentinel = 'UNRELATED_COVERAGE_EXCERPT_SENTINEL';
  const candidate = {
    ...input.inventory.packet,
    sources: input.inventory.packet.sources.map((source) =>
      source.id === unrelated.id
        ? {
            ...source,
            provenance: {
              ...unrelated.provenance,
              title: sentinel + '_TITLE',
              excerpt: sentinel,
              advisoryId: sentinel + '_ADVISORY',
              affectedRange: sentinel + '_RANGE',
            },
          }
        : source,
    ),
    coverage: {
      ...input.inventory.packet.coverage,
      uv: { status: 'partial', reasons: ['unknown'], sourceIds: [unrelated.id] },
    },
  };
  const packet = validateReviewPacket(candidate, scenario.fixture.expected);
  if (!packet.ok) throw new Error('fixture packet: ' + JSON.stringify(packet));
  const inventory = formDecisionUnits(packet.packet);
  const npm = inventory.units.find((unit) => unit.ecosystem === 'npm')!;
  const prepared = prepareAnalysisBatch({
    ...input,
    inventory,
    unitIds: [npm.id],
    limits: analysisLimits(),
  });
  if (prepared.kind !== 'prepared') throw new Error('preparation: ' + JSON.stringify(prepared));
  const wire = JSON.parse(prepared.batch.request.messages[1].content);
  const source = wire.sources.find(
    (item: { id: string }) => item.id === wire.coverage.uv.sourceIds[0],
  );
  expect(source.provenance).toEqual({
    kind: 'upstream',
    url: unrelated.provenance.url,
    title: '',
    excerpt: '',
    excerptTruncated: true,
    subjects: [],
    range: null,
  });
  expect(JSON.stringify(prepared.batch.request)).not.toContain(sentinel);
  const related = wire.sources.find(
    (item: { memberIds: string[]; provenance: { kind: string } }) =>
      item.memberIds.length && item.provenance.kind === 'upstream',
  );
  expect(related.provenance.title).not.toBe('');
});

test('enforces the final escaped UTF-8 request boundary, and truncates only source text', async () => {
  const { input } = await analysisScenario();
  const result = prepareAnalysisBatch({
    ...input,
    limits: { ...analysisLimits(), sourceBytes: 20 },
  });
  expect(result.kind).toBe('prepared');
  if (result.kind !== 'prepared') throw new Error('preparation');
  const n = result.batch.requestBytes;
  const exact = { ...analysisLimits(), sourceBytes: 20, requestBytes: n };
  expect(prepareAnalysisBatch({ ...input, limits: exact }).kind).toBe('prepared');
  expect(prepareAnalysisBatch({ ...input, limits: { ...exact, requestBytes: n - 1 } })).toEqual({
    kind: 'invalid',
    attempted: false,
    category: 'budget',
  });
  const data = JSON.parse(result.batch.request.messages[1].content);
  const upstream = data.sources.filter(
    (source: { provenance: { kind: string } }) => source.provenance.kind === 'upstream',
  );
  expect(
    upstream.some(
      (source: { provenance: { excerptTruncated: boolean } }) => source.provenance.excerptTruncated,
    ),
  ).toBe(true);
  for (const source of upstream)
    expect(Buffer.byteLength(source.provenance.excerpt)).toBeLessThanOrEqual(20);
  expect(
    prepareAnalysisBatch({ ...input, limits: { ...analysisLimits(), unitBytes: 1 } }).kind,
  ).toBe('invalid');
});

test('does not execute supplied accessors or accept invalid limits, duplicate or empty units', async () => {
  const { input } = await analysisScenario();
  const getter = vi.fn(() => input.inventory);
  const candidate = { ...input, limits: analysisLimits() };
  Object.defineProperty(candidate, 'inventory', { get: getter, enumerable: true });
  expect(prepareAnalysisBatch(candidate).kind).toBe('invalid');
  expect(getter).not.toHaveBeenCalled();
  for (const unitIds of [[], [input.unitIds[0], input.unitIds[0]], ['unknown']])
    expect(prepareAnalysisBatch({ ...input, unitIds, limits: analysisLimits() }).kind).toBe(
      'invalid',
    );
  for (const maxUnits of [0, -1, 9, NaN, Infinity, 1.5])
    expect(prepareAnalysisBatch({ ...input, limits: { ...analysisLimits(), maxUnits } }).kind).toBe(
      'invalid',
    );
  const result = prepareAnalysisBatch({ ...input, limits: analysisLimits() });
  if (result.kind !== 'prepared') throw new Error('preparation');
  if (input.config.ok && input.config.config.analysis)
    input.config.config.analysis.model = 'changed';
  expect(result.batch.request.model).toBe('synthetic-model');
  expect(() =>
    Object.defineProperty(result.batch.request.messages[1], 'content', { value: 'changed' }),
  ).toThrow();
});

test('the fixed request bytes are the skeleton and system prompt the projection sends', async () => {
  const { input } = await analysisScenario();
  const result = prepareAnalysisBatch({ ...input, limits: analysisLimits() });
  if (result.kind !== 'prepared') throw new Error('preparation');
  const { request } = result.batch;
  const [system, user] = request.messages;
  const bare = {
    ...request,
    model: '',
    max_tokens: Number.MAX_SAFE_INTEGER,
    messages: [system, { ...user, content: '' }],
  };
  expect(Buffer.byteLength(JSON.stringify(bare))).toBe(ANALYSIS_REQUEST_TEXT.fixedBytes);
  // The model id and the user message are the only other bytes in the request.
  expect(result.batch.requestBytes).toBe(
    ANALYSIS_REQUEST_TEXT.fixedBytes -
      String(Number.MAX_SAFE_INTEGER).length +
      String(request.max_tokens).length +
      Buffer.byteLength(request.model) +
      Buffer.byteLength(JSON.stringify(user.content)) -
      2,
  );
  expect(limit('analysis.fixedRequestBytes')).toBe(
    ANALYSIS_REQUEST_TEXT.fixedBytes + limit('config.maxModelCodeUnits'),
  );
});

test('the system prompt states the #413 reference category rule', async () => {
  const { input } = await analysisScenario();
  const result = prepareAnalysisBatch({ ...input, limits: analysisLimits() });
  if (result.kind !== 'prepared') throw new Error('preparation');
  const system = result.batch.request.messages[0].content;
  // SPEC-mistral-transport, Reference Category Revision (#413), decision 1, word for word.
  expect(system).toContain(
    "Category is the member's evidence key whose sourceIds list the source. Only if no key lists it, use the source's top-level kind, and only when a unit finding for that member cites it or it is the sourceId of the cited side (base is from, head is to). Never name a key that does not list the source. Do not cite a source no category fits.",
  );
  expect(system).not.toContain("the category may be the source's own kind");
});

test('the system prompt states the #663 prose and follow-up rules', async () => {
  const { input } = await analysisScenario();
  const result = prepareAnalysisBatch({ ...input, limits: analysisLimits() });
  if (result.kind !== 'prepared') throw new Error('preparation');
  const system = result.batch.request.messages[0].content;
  // SPEC-comment-disclosure, section 5, item 1, word for word.
  expect(system).toContain(
    "In prose, name packages, never aliases. Do not use a followup to restate a supplied evidence gap or ask for it to be completed; the comment reports it. Do not ask for a check whose result is supplied. A releaseAges result of passed or exempt needs no followup; for inside, when the verdict is merge_with_followups, give the time the window ends and ask for a re-run then. Do not make a non-blocking followup a condition of merging. Give an action for this repository's maintainer, not a package owner.",
  );
  expect(system).toContain(
    "Only merge_with_followups has followups. It requires at least one, unless incompleteEvidence is the only rule setting the unit's merge_with_followups ceiling; then followups may be empty.",
  );
  expect(system).not.toContain('has followups and it requires at least one');
  expect(system).not.toContain('or upstream');
});

test('sends the exact fixed request: greedy sampling with top_p 1 and no reasoning effort', async () => {
  const { input } = await analysisScenario();
  const result = prepareAnalysisBatch({ ...input, limits: analysisLimits() });
  if (result.kind !== 'prepared') throw new Error('preparation');
  const { messages, ...fixed } = result.batch.request;
  // Mistral rejects temperature 0 without top_p 1 (HTTP 400, code 3054). Reasoning effort is
  // never sent: reasoning-capable models accept it, others reject it.
  expect(fixed).toEqual({
    model: 'synthetic-model',
    temperature: 0,
    top_p: 1,
    n: 1,
    stream: false,
    max_tokens: analysisLimits().completionTokens,
    response_format: { type: 'json_object' },
  });
  expect(Object.keys(result.batch.request)).toEqual([
    'model',
    'temperature',
    'top_p',
    'n',
    'stream',
    'max_tokens',
    'response_format',
    'messages',
  ]);
  expect(result.batch.request).not.toHaveProperty('reasoning_effort');
  expect(messages).toHaveLength(2);
});

test('the snapshot byte budget admits exactly its registered string bytes of input and refuses one byte more', () => {
  // Exercise the default budget wiring without allocating production-sized fixtures.
  const cap = 11;
  const lookup = vi
    .spyOn(limitsModule, 'limit')
    .mockImplementation((id) => (id === 'analysis.projectionBytes' ? cap : limit(id)));
  try {
    expect(() => snapshotData('a'.repeat(cap))).not.toThrow();
    expect(() => snapshotData('a'.repeat(cap + 1))).toThrow('budget');
    const multibyte = 'é'.repeat(5) + 'a';
    expect(Buffer.byteLength(multibyte)).toBe(cap);
    expect(() => snapshotData(multibyte)).not.toThrow();
    expect(() => snapshotData(multibyte + 'a')).toThrow('budget');
  } finally {
    lookup.mockRestore();
  }
});

test('the snapshot entry budget admits exactly its registered count of values and refuses one more', () => {
  const row = [0, 0, 0];
  // The root, two row visits, and six leaves use nine entries.
  const lookup = vi
    .spyOn(limitsModule, 'limit')
    .mockImplementation((id) => (id === 'analysis.projectionEntries' ? 9 : limit(id)));
  try {
    expect(() => snapshotData([row, row])).not.toThrow();
    expect(() => snapshotData([row, row, 0])).toThrow('budget');
    expect(() => snapshotData(row, { entries: row.length + 1, bytes: 0 })).not.toThrow();
    expect(() => snapshotData(row, { entries: row.length, bytes: 0 })).toThrow('budget');
  } finally {
    lookup.mockRestore();
  }
});

test('the snapshot depth cap admits a leaf at the registered depth and refuses one level deeper', () => {
  const cap = limit('analysis.maxProjectionDepth');
  const nested = (levels: number) => {
    let value: unknown = 'leaf';
    for (let i = 0; i < levels; i++) value = [value];
    return value;
  };
  expect(() => snapshotData(nested(cap))).not.toThrow();
  expect(() => snapshotData(nested(cap + 1))).toThrow('budget');
});

test('a packet near its caps with the largest unit expansion passes the projection', async () => {
  const { expansionPacket } = await import('../../tests/parity/expansion-packet.js');
  const { packet, config, evaluatedAt } = await expansionPacket();
  const inventory = formDecisionUnits(packet);
  const result = prepareAnalysisBatch({
    inventory,
    config,
    evaluatedAt,
    unitIds: inventory.units.slice(0, limit('analysis.maxUnits')).map((unit) => unit.id),
    limits: analysisLimits(),
  });
  expect(result.kind).toBe('prepared');
}, 120_000);

test('the batch identity hashes the run once and still binds every run-wide input', async () => {
  // L11, D1(b) batch identity (approved by the maintainer on 2026-11-29, #383): the run-wide
  // inputs are hashed once per run and that digest stands in each batch's identity.
  const { input } = await analysisScenario();
  const id = (changes: Partial<typeof input> & { limits?: ReturnType<typeof analysisLimits> }) => {
    const result = prepareAnalysisBatch({ ...input, limits: analysisLimits(), ...changes });
    if (result.kind !== 'prepared') throw new Error('preparation');
    return result.batch.batchId;
  };
  const base = id({});
  expect(base).toMatch(/^v2:[0-9a-f]{64}$/u);
  expect(id({})).toBe(base);
  const limits = { ...analysisLimits(), maxUnits: analysisLimits().maxUnits - 1 };
  const [first] = input.unitIds;
  // A policy-affecting config field, and an inventory whose packet differs only in a run-wide
  // field the model request never carries, so only the run digest can tell them apart.
  const config = parseReviewConfig(
    JSON.stringify({
      version: 1,
      analysis: { provider: 'mistral', model: 'synthetic-model' },
      policy: { minimumReleaseAgeDays: 30 },
    }),
  );
  const inventory = {
    ...input.inventory,
    packet: { ...input.inventory.packet, retryAfter: '2026-11-21T00:01:00Z' },
  };
  const request = (changes: Partial<typeof input>) => {
    const result = prepareAnalysisBatch({ ...input, limits: analysisLimits(), ...changes });
    if (result.kind !== 'prepared') throw new Error('preparation');
    return result.batch.request;
  };
  expect(request({ inventory })).toEqual(request({}));
  for (const [label, changed] of [
    ['evaluation time', id({ evaluatedAt: input.evaluatedAt + 1 })],
    ['limits', id({ limits })],
    ['selection', id({ unitIds: [first] })],
    ['config', id({ config })],
    ['inventory', id({ inventory })],
  ] as const)
    expect(changed, label).not.toBe(base);
});
