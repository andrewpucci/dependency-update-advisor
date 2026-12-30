import { expect, test } from 'vite-plus/test';
import {
  analysisDocument,
  analysisScenario,
  analysisWithContext,
  capabilityDocument,
  preparedAnalysis,
} from '../tests/parity/analysis.js';
import {
  analysisLimits,
  prepareAnalysisBatch,
  preparedSnapshot,
  receiveAnalysisReply,
  validateAnalysisReply,
  type PreparedAnalysisBatch,
  type ResolvedReference,
} from './analysis/contract.js';
import { analyzeMistralBatch } from './analysis/mistral.js';
import { reviewPacket } from './assessment.js';
import { parseReviewConfig } from './config.js';
import { validateReviewPacket, type ReviewPacket } from './schema.js';
import { formDecisionUnits } from './units.js';

/*
 * SPEC-mistral-transport.md, Citation Repair Amendment, from a raw model reply to the rendered
 * comment. reference-category.test.ts holds the side rule to every fixture source.
 */

type Wire = Record<string, unknown>;
type Snapshot = NonNullable<ReturnType<typeof preparedSnapshot>>;
type Document = ReturnType<typeof analysisDocument>;
type Place = 'reason' | 'blocker' | 'followup';
type Side = 'base' | 'head';

const other = (side: Side): Side => (side === 'base' ? 'head' : 'base');

async function validate(batch: PreparedAnalysisBatch, document: unknown) {
  return validateAnalysisReply(batch, await receiveAnalysisReply(batch, async () => document));
}

/** Cites `references` from the first unit that has `memberId`'s package, in one kind of list. */
function cite(snapshot: Snapshot, document: Document, references: Wire[], place: Place = 'reason') {
  const member = snapshot.members.find(({ alias }) => alias === references[0].memberId)!;
  const unit = snapshot.units.find(({ value }) => value.memberIds.includes(member.id))!;
  const row = document.assessments.find(({ unitId }) => unitId === unit.alias)!;
  if (place === 'reason') row.reason.references = references;
  if (place === 'blocker')
    row.blockers[0].evidence.push({ text: 'More evidence for the hold.', references });
  if (place === 'followup') {
    row.verdict = 'merge_with_followups';
    row.followups = [{ description: 'Check the cited evidence.', blocking: false, references }];
  }
  return unit.id;
}

/** The validated references of one list, or the category of the rejected reply. */
async function resolve(
  batch: PreparedAnalysisBatch,
  references: Wire[],
  place: Place = 'reason',
): Promise<readonly ResolvedReference[] | string> {
  const document = analysisDocument(batch);
  const unitId = cite(preparedSnapshot(batch)!, document, references, place);
  const result = await validate(batch, document);
  if (result.kind !== 'validated') return result.category;
  const row = result.assessments.find((entry) => entry.unitId === unitId)!;
  if (place === 'reason') return row.reason.references;
  return place === 'followup'
    ? row.followups[0].references
    : row.blockers[0].evidence.at(-1)!.references;
}

/** Every reference to an available source that is right as written, in model aliases. */
function sourceReferences(snapshot: Snapshot): (Wire & { side: Side; category: string })[] {
  return snapshot.members.flatMap(({ id, alias: memberId, value }) => {
    const files = (['base', 'head'] as const).flatMap((side) => {
      const record = side === 'base' ? value.from : value.to;
      const source = snapshot.sources.find((entry) => entry.id === record?.sourceId);
      return source
        ? [{ kind: 'source', sourceId: source.alias, memberId, side, category: source.value.kind }]
        : [];
    });
    const upstream = Object.entries(value.evidence).flatMap(([category, { sourceIds }]) =>
      snapshot.sources.flatMap((source) =>
        sourceIds.includes(source.id) &&
        source.value.status !== 'unavailable' &&
        source.value.provenance.kind === 'upstream'
          ? source.value.provenance.subjects
              .filter((subject) => subject.memberId === id)
              .map(({ side }) => ({
                kind: 'source',
                sourceId: source.alias,
                memberId,
                side: side as Side,
                category,
              }))
          : [],
      ),
    );
    return [...files, ...upstream];
  });
}

/** One package's `trust` source on `side`; both sides' sources have the same title. */
function trustReference(snapshot: Snapshot, side: Side, name = 'child-0') {
  const member = snapshot.members.find(({ value }) => {
    const record = value.to ?? value.from;
    return record && 'name' in record && record.name === name;
  })!;
  return sourceReferences(snapshot).find(
    (ref) => ref.memberId === member.alias && ref.category === 'trust' && ref.side === side,
  )!;
}

test('the fields of a reference decide its kind, whatever string the model gave', async () => {
  const { batch } = await analysisWithContext();
  const snapshot = preparedSnapshot(batch)!;
  const sources = sourceReferences(snapshot);
  const contexts = snapshot.contexts.map(({ alias, value }) => ({
    kind: 'context',
    contextId: alias,
    memberId: snapshot.members.find(({ id }) => id === value.memberId)!.alias,
  }));
  expect(sources.length).toBeGreaterThan(20);
  expect(contexts.length).toBeGreaterThan(0);
  for (const right of [...sources, ...contexts]) {
    const expected = await resolve(batch, [right]);
    expect(expected).toHaveLength(1);
    for (const kind of ['upstream', 'source', 'context', ''])
      expect(await resolve(batch, [{ ...right, kind }])).toEqual(expected);
  }
  for (const right of [sources[0], contexts[0]] as Wire[]) {
    const [, ...fields] = Object.keys(right);
    const without = (key: string) =>
      Object.fromEntries(Object.entries(right).filter(([name]) => name !== key));
    for (const wrong of [
      without('kind'),
      { ...right, kind: null },
      { ...right, kind: 1 },
      { ...right, extra: 'x' },
      { ...right, contextId: 'c0', sourceId: 's0' },
      ...fields.map(without),
    ])
      // `cite` needs the member to find the unit, so a list that lacks it goes in by hand.
      if ('memberId' in wrong) expect(await resolve(batch, [wrong])).toBe('schema');
      else {
        const document = analysisDocument(batch);
        document.assessments[0].reason.references = [wrong];
        expect(await validate(batch, document)).toMatchObject({ category: 'schema' });
      }
  }
});

test('a swapped side is corrected and marked, and a right one is left alone', async () => {
  const { batch } = await preparedAnalysis();
  const snapshot = preparedSnapshot(batch)!;
  for (const right of sourceReferences(snapshot)) {
    const [expected] = (await resolve(batch, [right])) as readonly ResolvedReference[];
    expect(expected).not.toHaveProperty('sideCorrected');
    expect(await resolve(batch, [{ ...right, side: other(right.side) }])).toEqual([
      { ...expected, sideCorrected: true },
    ]);
    for (const side of ['proposed', 'Head', '', null])
      expect(await resolve(batch, [{ ...right, side }])).toBe('reference');
  }
});

test('repairs reach blocker evidence and follow-ups as well as reasons', async () => {
  const malware = (await preparedAnalysis({ mode: 'malware' })).batch;
  const clean = (await preparedAnalysis()).batch;
  for (const [batch, place] of [
    [clean, 'reason'],
    [malware, 'blocker'],
    [clean, 'followup'],
  ] as const) {
    const right = trustReference(preparedSnapshot(batch)!, 'base');
    const expected = (await resolve(batch, [right], place)) as readonly ResolvedReference[];
    expect(expected).toHaveLength(1);
    expect(await resolve(batch, [{ ...right, kind: 'trust' }], place)).toEqual(expected);
    expect(await resolve(batch, [{ ...right, side: 'head' }], place)).toEqual([
      { ...expected[0], sideCorrected: true },
    ]);
  }
});

test('equal references become one, which keeps the mark, and the list limit still counts them', async () => {
  const { batch } = await preparedAnalysis();
  const snapshot = preparedSnapshot(batch)!;
  const right = trustReference(snapshot, 'base');
  const swapped = { ...right, side: 'head' };
  const second = trustReference(snapshot, 'head');
  const plain = (await resolve(batch, [right])) as readonly ResolvedReference[];
  const [marked] = (await resolve(batch, [swapped])) as readonly ResolvedReference[];
  const [last] = (await resolve(batch, [second])) as readonly ResolvedReference[];
  expect(marked).toHaveProperty('sideCorrected', true);
  expect(await resolve(batch, [right, right])).toEqual(plain);
  expect(await resolve(batch, [right, { ...right, kind: 'x' }])).toEqual(plain);
  for (const list of [
    [right, swapped],
    [swapped, right],
    [swapped, swapped],
    [right, right, swapped],
  ])
    expect(await resolve(batch, list)).toEqual([marked]);
  expect(await resolve(batch, [right, second, swapped])).toEqual([marked, last]);
  const { references } = snapshot.limits;
  expect(await resolve(batch, Array(references).fill(right))).toEqual(plain);
  expect(await resolve(batch, Array(references + 1).fill(right))).toBe('schema');
});

/** security-fix, with the advisory its finding cites also listed as the package's own evidence. */
async function twoCategoryBatch() {
  const { input, scenario } = await analysisScenario({ mode: 'security-fix' });
  const original = input.inventory.packet;
  const finding = original.findings.find(({ kind }) => kind === 'vulnerability')!;
  const source = original.sources.find(
    ({ id, kind }) => kind === 'advisory' && finding.references.includes(id),
  )!;
  const packet = {
    ...original,
    changes: original.changes.map((change) => {
      if (change.id !== finding.memberId) return change;
      const { vulnerability } = change.evidence;
      const sourceIds = [...vulnerability.sourceIds, source.id];
      const evidence = { ...change.evidence, vulnerability: { ...vulnerability, sourceIds } };
      return { ...change, evidence };
    }),
  };
  const accepted = validateReviewPacket(packet, scenario.fixture.expected);
  if (!accepted.ok) throw new Error(`packet rejected: ${JSON.stringify(accepted.error)}`);
  const prepared = prepareAnalysisBatch({
    ...input,
    inventory: formDecisionUnits(accepted.packet),
    limits: analysisLimits(),
  });
  if (prepared.kind !== 'prepared') throw new Error('preparation');
  const snapshot = preparedSnapshot(prepared.batch)!;
  const alias = snapshot.sources.find(({ id }) => id === source.id)!.alias;
  const right = sourceReferences(snapshot).find(({ sourceId }) => sourceId === alias)!;
  return { batch: prepared.batch, right, kind: source.kind };
}

test('references that differ in any one field are both kept', async () => {
  const clean = (await preparedAnalysis()).batch;
  const snapshot = preparedSnapshot(clean)!;
  const all = sourceReferences(snapshot);
  const differ = (from: Wire, field: string, among: readonly Wire[] = all) =>
    among.filter((ref) =>
      Object.keys(ref).every((key) => (ref[key] === from[key]) === (key !== field)),
    );
  // Two packages of one group in one lockfile, and two publisher records of one version.
  const file = all.find((ref) => ref.category === 'file' && differ(ref, 'memberId').length)!;
  const publisher = all.find((ref) => ref.category === 'publisher')!;
  const pairs: [PreparedAnalysisBatch, Wire, Wire][] = [
    [clean, file, differ(file, 'memberId')[0]],
    [clean, publisher, differ(publisher, 'sourceId')[0]],
  ];
  const categories = await twoCategoryBatch();
  pairs.push([
    categories.batch,
    categories.right,
    { ...categories.right, category: categories.kind },
  ]);
  // A finding's source that covers both versions.
  const supply = (await preparedAnalysis({ mode: 'supply' })).batch;
  const { sources, members } = preparedSnapshot(supply)!;
  const [source, memberId] = sources.flatMap(({ alias, value }) => {
    if (value.kind !== 'trust' || value.provenance.kind !== 'upstream') return [];
    const { subjects } = value.provenance;
    if (subjects.length !== 2) return [];
    return [[alias, members.find(({ id }) => id === subjects[0].memberId)!.alias]];
  })[0];
  const both = { kind: 'source', sourceId: source, memberId, category: 'trust' };
  pairs.push([supply, { ...both, side: 'base' }, { ...both, side: 'head' }]);
  // One file that two packages of one group use.
  const context = (await analysisWithContext()).batch;
  const facts = preparedSnapshot(context)!;
  const [one, two] = facts.contexts;
  expect(one.value.path).toBe(two.value.path);
  const fact = ({ alias, value }: typeof one): Wire => ({
    kind: 'context',
    contextId: alias,
    memberId: facts.members.find(({ id }) => id === value.memberId)!.alias,
  });
  pairs.push([context, fact(one), fact(two)]);
  for (const [batch, first, second] of pairs) {
    const [a] = (await resolve(batch, [first])) as readonly ResolvedReference[];
    const [b] = (await resolve(batch, [second])) as readonly ResolvedReference[];
    expect(await resolve(batch, [first, second, first])).toEqual([a, b]);
  }
});

test('repeated finding ids are still rejected', async () => {
  const { batch } = await preparedAnalysis({ mode: 'malware' });
  const snapshot = preparedSnapshot(batch)!;
  const document = analysisDocument(batch);
  const finding = snapshot.findings[0];
  const unit = snapshot.units.find(({ value }) =>
    value.findings.some(({ id }) => id === finding.id),
  )!;
  const row = document.assessments.find(({ unitId }) => unitId === unit.alias)!;
  row.findingIds = [finding.alias];
  expect((await validate(batch, document)).kind).toBe('validated');
  row.findingIds = [finding.alias, finding.alias];
  expect(await validate(batch, document)).toMatchObject({ category: 'reference' });
});

test('a wrong source, member, category or fact is never repaired', async () => {
  const { batch } = await analysisWithContext();
  const snapshot = preparedSnapshot(batch)!;
  const right = trustReference(snapshot, 'base');
  const member = snapshot.members.find(({ alias }) => alias === right.memberId)!;
  const foreign = snapshot.sources.find(({ value }) => !value.memberIds.includes(member.id))!;
  const wrong: Wire[] = [
    { ...right, sourceId: 'sunknown' },
    { ...right, sourceId: foreign.alias },
    { ...right, category: 'publisher' },
    { ...right, category: 'invented' },
  ];
  for (const ref of wrong)
    for (const side of ['base', 'head'])
      for (const kind of ['source', 'invented'])
        expect(await resolve(batch, [{ ...ref, side, kind }])).toBe('reference');
  const fact = snapshot.contexts.find(({ value }) => value.memberId !== member.id)!;
  for (const contextId of ['cunknown', fact.alias])
    for (const kind of ['context', 'invented'])
      expect(await resolve(batch, [{ kind, contextId, memberId: member.alias }])).toBe('reference');
  // One reference beyond repair rejects the reply, however many others were repaired.
  const swapped = { ...right, side: 'head' };
  expect(await resolve(batch, [swapped])).toHaveLength(1);
  expect(await resolve(batch, [swapped, wrong[2]])).toBe('reference');
});

test('a citation of a failed lookup that is still sent is never repaired', async () => {
  const { batch } = await preparedAnalysis({ mode: 'optional-failed' });
  const { sources, members } = preparedSnapshot(batch)!;
  const failed = sources.filter(({ value }) => value.status === 'unavailable');
  expect(failed.length).toBeGreaterThan(0);
  for (const { alias: sourceId, value } of failed) {
    const { alias: memberId } = members.find(({ id }) => value.memberIds.includes(id))!;
    for (const side of ['base', 'head'])
      for (const kind of ['source', 'invented'])
        expect(
          await resolve(batch, [{ kind, sourceId, memberId, side, category: value.kind }]),
        ).toBe('reference');
  }
});

test('a capability cannot rest on a source that covers only the old version', async () => {
  const { input, scenario } = await analysisScenario();
  const original = input.inventory.packet;
  const unit = input.inventory.units.find(({ kind }) => kind === 'direct_group')!;
  const change = original.changes.find(({ id }) => id === unit.anchorId)!;
  const current = original.sources.find(
    ({ id, kind }) => kind === 'release' && change.evidence.upstream.sourceIds.includes(id),
  )!;
  if (current.provenance.kind !== 'upstream' || !change.from || !('version' in change.from))
    throw new Error('fixture release');
  // The release of the version being replaced, as a collector could record it.
  const value = change.from.version;
  const old = {
    ...current,
    id: `${current.id}-old`,
    provenance: {
      ...current.provenance,
      url: current.provenance.url.replace('2.0.0', value),
      subjects: [{ memberId: change.id, side: 'base', value }],
      range: { from: value, to: null },
    },
  };
  const upstream = {
    ...change.evidence.upstream,
    sourceIds: [...change.evidence.upstream.sourceIds, old.id],
  };
  const packet = {
    ...original,
    sources: [...original.sources, old],
    changes: original.changes.map((entry) =>
      entry === change ? { ...change, evidence: { ...change.evidence, upstream } } : entry,
    ),
  };
  const accepted = validateReviewPacket(packet, scenario.fixture.expected);
  if (!accepted.ok) throw new Error(`packet rejected: ${JSON.stringify(accepted.error)}`);
  const prepared = prepareAnalysisBatch({
    ...input,
    inventory: formDecisionUnits(accepted.packet),
    limits: analysisLimits(),
  });
  if (prepared.kind !== 'prepared') throw new Error('preparation');
  const { batch } = prepared;
  const { document, feature, member } = capabilityDocument(batch);
  Object.assign(feature, { usefulness: 'not_relevant', action: null, contextId: null });
  const alias = (id: string) =>
    preparedSnapshot(batch)!.sources.find((source) => source.id === id)!.alias;
  feature.sourceId = alias(current.id);
  expect((await validate(batch, document)).kind).toBe('validated');
  feature.sourceId = alias(old.id);
  expect(await validate(batch, document)).toMatchObject({ category: 'reference' });
  // The same source is citable in a reason, where the note shows its version.
  const reference = { kind: 'source', sourceId: alias(old.id), memberId: member.alias };
  expect(
    await resolve(batch, [{ ...reference, side: 'head', category: 'upstream' }]),
  ).toMatchObject([{ side: 'base', sideCorrected: true }]);
});

/** The comment for one raw model reply, through the real transport, validator, and renderer. */
async function comment(
  mode: 'clean' | 'malware' | 'recent',
  edit: (s: Snapshot, d: Document) => void,
  { change = (packet: ReviewPacket) => packet, verdicts = {} } = {},
) {
  const { scenario, input } = await analysisScenario({ mode });
  const packet = validateReviewPacket(
    change(structuredClone(input.inventory.packet) as ReviewPacket),
    scenario.fixture.expected,
  );
  if (!packet.ok) throw new Error(`packet rejected: ${JSON.stringify(packet.error)}`);
  const analysis = { provider: 'mistral', model: 'synthetic-model' };
  const result = await reviewPacket({
    packet: packet.packet,
    config: parseReviewConfig(JSON.stringify({ version: 1, analysis, policy: { verdicts } })),
    apiKey: 'test',
    unavailableStages: [],
    evaluatedAt: input.evaluatedAt,
    deadlineMs: 700_000,
    signalAttempts: scenario.result.attempts,
    model: {
      now: () => 0,
      analyze: (batch, options) =>
        analyzeMistralBatch(batch, options, {
          now: () => 0,
          fetch: async () => {
            const document = analysisDocument(batch);
            edit(preparedSnapshot(batch)!, document);
            const message = { role: 'assistant', content: JSON.stringify(document) };
            return Response.json({ choices: [{ index: 0, finish_reason: 'stop', message }] });
          },
        }),
    },
  });
  if (!('body' in result) || typeof result.body !== 'string') throw new Error(result.kind);
  return result.body;
}

test.each([
  ['clean', 'reason', 'trust'],
  ['malware', 'blocker', 'trust'],
  ['clean', 'followup', 'trust'],
  ['clean', 'reason', 'file'],
  ['malware', 'blocker', 'file'],
  ['clean', 'followup', 'file'],
] as const)(
  'in a %s review, a corrected %s citation of a %s source says which version it covers',
  async (mode, place, category) => {
    for (const [side, note] of [
      ['base', ' (old version)'],
      ['head', ' (new version)'],
    ] as const) {
      const bodies = [];
      for (const named of [side, other(side)])
        bodies.push(
          await comment(mode, (snapshot, document) => {
            const trust = trustReference(snapshot, side);
            const right = sourceReferences(snapshot).find(
              (ref) =>
                ref.memberId === trust.memberId && ref.category === category && ref.side === side,
            )!;
            cite(snapshot, document, [{ ...right, side: named }], place);
          }),
        );
      const [right, swapped] = bodies;
      expect(right).not.toMatch(/\((?:old|new) version\)/u);
      expect(swapped.split(note)).toHaveLength(2);
      // The note is the only difference, so it follows the citation and nothing else moved.
      expect(swapped.replace(note, '')).toBe(right);
    }
  },
);

test('a line that cites one source several times notes its version each time', async () => {
  // The hold's own source: the blocker must cite it, and the line links it again at its end.
  const hold = await comment('malware', (_, document) => {
    const [reference] = document.assessments.flatMap(({ blockers }) =>
      blockers.flatMap(({ evidence }) => (evidence as { references: Wire[] }[])[0].references),
    );
    expect(reference).toMatchObject({ category: 'malware', side: 'head' });
    reference.side = 'base';
  });
  const line = holdLine(hold);
  expect(line.match(/\[Synthetic malware\]\([^)]*\)/gu)).toHaveLength(2);
  expect(line.match(/\[Synthetic malware\]\([^)]*\) \(new version\)/gu)).toHaveLength(2);

  // Two claims of one blocker, and two packages of one group in one lockfile.
  const claims = await comment('malware', (snapshot, document) => {
    const right = trustReference(snapshot, 'base');
    cite(snapshot, document, [{ ...right, side: 'head' }], 'blocker');
    cite(snapshot, document, [right], 'blocker');
  });
  expect(claims.match(/\[Exact trust observation\]\([^)]*\) \(old version\)/gu)).toHaveLength(2);
  for (const place of ['reason', 'followup'] as const) {
    const body = await comment('clean', (snapshot, document) => {
      const files = ['child-0', 'orbit'].map((name) => {
        const { memberId } = trustReference(snapshot, 'base', name);
        return sourceReferences(snapshot).find(
          (ref) => ref.memberId === memberId && ref.category === 'file' && ref.side === 'base',
        )!;
      });
      expect(files[0].sourceId).toBe(files[1].sourceId);
      cite(snapshot, document, [{ ...files[0], side: 'head' }, files[1]], place);
    });
    expect(body.match(/ \(old version\)/gu)).toHaveLength(2);
  }
});

/** The first Reasons-not-to-merge line. */
function holdLine(body: string) {
  const [, section] = body.split('## Reasons not to merge');
  return section.split('\n').find((line) => line.startsWith('- '))!;
}

test.each([0, 1])(
  'two rules hold one finding, and a side corrected in blocker %i is noted across the line',
  async (swapped) => {
    const deprecated = (packet: ReviewPacket): ReviewPacket => ({
      ...packet,
      findings: packet.findings.map((finding) => {
        if (finding.kind !== 'releaseMetadata') return finding;
        const change = packet.changes.find(({ id }) => id === finding.memberId)!;
        if (!change.to || !('lockPath' in change.to) || change.to.name !== 'orbit') return finding;
        const references = [...finding.references, ...change.evidence.deprecation.sourceIds];
        return { ...finding, deprecated: { marker: 'deprecated' as const }, references };
      }),
    });
    const body = await comment(
      'recent',
      (snapshot, document) => {
        const [first, second] = snapshot.holds.filter(({ value }) => value.trace.findingId);
        expect(second.value.trace.findingId).toBe(first.value.trace.findingId);
        const unit = snapshot.units.find(({ id }) => id === first.value.unitId)!;
        const row = document.assessments.find(({ unitId }) => unitId === unit.alias)!;
        const [blocker] = row.blockers;
        row.blockers = [first, second].map(({ alias }, index) => {
          const [claim] = structuredClone(blocker.evidence) as { references: Wire[] }[];
          expect(claim.references).toMatchObject([{ side: 'head' }]);
          if (index === swapped) claim.references[0].side = 'base';
          return { ...blocker, holdId: alias, evidence: [claim] };
        });
      },
      {
        change: deprecated,
        verdicts: { recentRelease: 'do_not_merge', deprecatedRelease: 'do_not_merge' },
      },
    );
    // Both blockers and the finding's own link cite the one source; its other source has no note.
    const links = holdLine(body).match(/\]\([^)]*\)(?: \((?:old|new) version\))?/gu)!;
    expect(links.filter((link) => link.endsWith(' (new version)'))).toHaveLength(3);
    expect(links.filter((link) => !link.endsWith('version)'))).toHaveLength(1);
  },
);

test("a finding's own link is noted for its package only, when another shares the source", async () => {
  const shared = (packet: ReviewPacket): ReviewPacket => {
    const finding = packet.findings.find(({ kind }) => kind === 'malware')!;
    const other = packet.changes.find(
      ({ id, to }) => id !== finding.memberId && to && 'lockPath' in to,
    )!;
    return {
      ...packet,
      sources: packet.sources.map((source) => {
        if (!finding.references.includes(source.id) || source.provenance.kind !== 'upstream')
          return source;
        const subject = { memberId: other.id, side: 'head' as const, value: '2.0.0' };
        const subjects = [...source.provenance.subjects, subject];
        const memberIds = [...source.memberIds, other.id];
        return { ...source, memberIds, provenance: { ...source.provenance, subjects } };
      }),
    };
  };
  const body = await comment(
    'malware',
    (_, document) => {
      const [claim] = document.assessments.flatMap(({ blockers }) =>
        blockers.flatMap(({ evidence }) => evidence as { references: Wire[] }[]),
      );
      claim.references[0].side = 'base';
    },
    { change: shared },
  );
  expect(holdLine(body).match(/\((?:old|new) version\)/gu)).toHaveLength(2);
});

test('a reason that does not cite the release still links it', async () => {
  const body = await comment('clean', (snapshot, document) => {
    cite(snapshot, document, [trustReference(snapshot, 'base')]);
  });
  const line = body.split('\n').find((entry) => entry.includes('[Exact trust observation]'))!;
  expect(line).toMatch(/\[Exact trust observation\]\([^)]*\) \[2\.0\.0 fixture release\]\(/u);
});

test('a corrected release citation is not listed a second time without its note', async () => {
  const cited = (side: Side) =>
    comment('clean', (snapshot, document) => {
      const right = sourceReferences(snapshot).find((ref) => ref.category === 'upstream')!;
      expect(right.side).toBe('head');
      cite(snapshot, document, [{ ...right, side }]);
    });
  const [right, swapped] = [await cited('head'), await cited('base')];
  expect(swapped).toContain(' (new version)');
  expect(swapped.replace(' (new version)', '')).toBe(right);
});
