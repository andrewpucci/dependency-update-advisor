import { analyzeDecisionUnits } from '../../src/analysis/batches.js';
import {
  analysisLimits,
  preparedSnapshot,
  type PreparedAnalysisBatch,
} from '../../src/analysis/contract.js';
import { analyzeMistralBatch } from '../../src/analysis/mistral.js';
import { validateReviewPacket, type ChangeEvidence } from '../../src/schema.js';
import { formDecisionUnits, type UnitInventory } from '../../src/units.js';
import { analysisDocument, analysisScenario } from './analysis.js';
import { atSettings } from '../support/settings.js';
import type { SignalScenarioOptions } from './policy-signals.js';
import { replayConfig, replayFollowupReferences, shapeForReplay } from './replay-shape.js';

const CHILD_CATEGORIES = ['upstream', 'vulnerability', 'malware', 'installScript'];

export type LargeInventoryOptions = {
  members?: number;
  duplicateNames?: number;
  mode?: SignalScenarioOptions['mode'];
  /** `current` is the change's evidence for that category, or undefined when it has none. */
  evidence?: (
    memberIndex: number,
    category: string,
    current: ChangeEvidence | undefined,
  ) => ChangeEvidence | null;
  /** Other npm packages whose evidence `evidence` also replaces, called with index -1. */
  evidenceAlso?: readonly string[];
  unresolved?: number;
  followups?: number;
  /**
   * Follow-ups per merge_with_followups unit; the first uses followupText, the rest add ` (n)`.
   * A function gets the child's index, as `evidence` does; other units get one.
   */
  followupsPerUnit?: number | ((memberIndex: number) => number);
  /** `alias` is the unit's batch alias, for text that leaks it as a real model does. */
  followupText?: (index: number, name: string, alias: string) => string;
  /** The model asks for a follow-up on each unit policy would merge, so it is stricter than policy. */
  stricterModel?: boolean;
  /** Collector options beside the ones this builder sets; these win. */
  inventory?: SignalScenarioOptions['inventory'];
  /** Each follow-up cites its unit's first member's lockfile source, alternating proposed and base. */
  followupCitations?: boolean;
  /**
   * Reshapes the packet with every case the #412 link and finding checks need (replay-shape.ts),
   * and has follow-ups cite the unit's upstream, lockfile, and context references instead.
   */
  replayShape?: boolean;
  /** Passed to the signal scenario: its retained-bytes budget, needed past about 196 children. */
  retainedBytes?: number;
  /** Adopter settings (`limits.<group>.<name>`): the build runs at them and its config carries them. */
  settings?: Readonly<Record<string, number>>;
};

type Packet = UnitInventory['packet'];
type Change = Packet['changes'][number];

function nameOf(change: Change) {
  const side = change.to ?? change.from;
  if (!side) throw new Error('large inventory change side');
  return 'name' in side ? side.name : side.action;
}

function isChild(change: Change) {
  return change.ecosystem === 'npm' && nameOf(change).startsWith('child-');
}

/**
 * Replaces child research categories before units form; null keeps the collected evidence.
 * Children from `incompleteFrom` onward also get an unavailable vulnerability unless the
 * caller supplied one, so their units are merge_with_followups and each needs one follow-up.
 */
function withEvidence(
  packet: Packet,
  evidence: NonNullable<LargeInventoryOptions['evidence']>,
  incompleteFrom: number,
  also: readonly string[],
) {
  let memberIndex = 0;
  const changes = packet.changes.map((change) => {
    const child = isChild(change);
    if (!child && !(change.ecosystem === 'npm' && also.includes(nameOf(change)))) return change;
    const index = child ? memberIndex++ : -1;
    const replaced: Record<string, ChangeEvidence> = {};
    for (const category of CHILD_CATEGORIES) {
      const incomplete: ChangeEvidence | null =
        category === 'vulnerability' && index >= incompleteFrom
          ? { status: 'unavailable', reasons: ['budget'], sourceIds: [] }
          : null;
      const current = (change.evidence as Record<string, ChangeEvidence | undefined>)[category];
      const next = evidence(index, category, current) ?? incomplete;
      if (next && category in change.evidence) replaced[category] = next;
    }
    return { ...change, evidence: { ...change.evidence, ...replaced } };
  });
  return { ...packet, changes };
}

/** A reference to one side's lockfile source of the unit's first member, in model aliases. */
function lockfileReference(
  snapshot: NonNullable<ReturnType<typeof preparedSnapshot>>,
  unit: { members: readonly { id: string }[] },
  side: 'base' | 'head',
) {
  const member = snapshot.members.find((entry) => entry.id === unit.members[0].id)!;
  const value = side === 'head' ? member.value.to : member.value.from;
  if (!value || !('sourceId' in value))
    throw new Error(`large inventory: member has no ${side} side`);
  const source = snapshot.sources.find((entry) => entry.id === value.sourceId)!;
  return {
    kind: 'source',
    sourceId: source.alias,
    memberId: member.alias,
    side,
    category: source.value.kind,
  };
}

function followupText(index: number, name: string) {
  return `Confirm the recorded evidence gap for ${name} (unit ${index}) with a fresh lookup, then rerun the dependency review before merging the pull request.`;
}

/** Cuts text to at most `bytes` UTF-8 bytes without splitting a character. */
function truncateUtf8(text: string, bytes: number) {
  let out = '';
  let used = 0;
  for (const character of text) {
    used += Buffer.byteLength(character);
    if (used > bytes) break;
    out += character;
  }
  return out;
}

function completion(finishReason: 'stop' | 'length', content: string) {
  return Response.json({
    choices: [{ index: 0, finish_reason: finishReason, message: { role: 'assistant', content } }],
  });
}

/**
 * Stub model: a batch whose units are all unresolved fails (HTTP 500); a batch with some
 * unresolved units asks for a split until each unresolved unit is alone. Every other batch
 * answers with the analysis document, giving each merge_with_followups unit one follow-up.
 */
function stubReply(
  batch: PreparedAnalysisBatch,
  state: {
    unresolved: Set<string>;
    order: Map<string, number>;
    names: Map<string, string>;
    childOrder: Map<string, number>;
    followupText: (index: number, name: string, alias: string) => string;
    stricterModel: boolean;
    followupsPerUnit: number | ((memberIndex: number) => number);
    followupCitations: boolean;
    replayShape: boolean;
  },
) {
  if (batch.unitIds.every((id) => state.unresolved.has(id)))
    return Response.json({}, { status: 500 });
  if (batch.unitIds.some((id) => state.unresolved.has(id))) return completion('length', '');
  const snapshot = preparedSnapshot(batch)!;
  const document = analysisDocument(batch);
  const assessments = document.assessments.map((entry) => {
    const verdict =
      state.stricterModel && entry.verdict === 'merge' ? 'merge_with_followups' : entry.verdict;
    if (verdict !== 'merge_with_followups') return entry;
    const unit = snapshot.units.find((item) => item.alias === entry.unitId)!;
    const base = state.followupText(
      state.order.get(unit.id)!,
      state.names.get(unit.id)!,
      unit.alias,
    );
    const side = state.order.get(unit.id)! % 2 ? 'base' : 'head';
    const citations = state.followupCitations
      ? [lockfileReference(snapshot, unit.value, side)]
      : [];
    const childIndex = state.childOrder.get(unit.id);
    const references = (index: number) =>
      state.replayShape
        ? replayFollowupReferences(snapshot, unit.value, childIndex, index)
        : citations;
    const length =
      typeof state.followupsPerUnit === 'number'
        ? state.followupsPerUnit
        : childIndex === undefined
          ? 1
          : state.followupsPerUnit(childIndex);
    const followups = Array.from({ length }, (_, index) => ({
      description: truncateUtf8(
        index === 0 ? base : `${base} (${index + 1})`,
        analysisLimits().followupBytes,
      ),
      blocking: false,
      references: references(index),
    }));
    return { ...entry, verdict, followups };
  });
  return completion('stop', JSON.stringify({ assessments }));
}

/**
 * Twice the 2026-11-21 R1 recording's counts (#412): 208 children and two nested same-named
 * copies are 210 npm units, and the builder's two other updates make 212 changes. The signal
 * scenario's test-only retained-bytes budget stops the builder at 196 children, so it is raised.
 */
export const TWICE_R1 = Object.freeze({
  members: 208,
  retainedBytes: 20_000_000,
  /**
   * The change setting at the packet's change count, and the call budget at two calls per batch of
   * `limit:analysis.maxUnits`, as the default gave at 128 changes: 2 × ⌈212 / 8⌉ = 54. At the
   * default 32, the stub's failed and split batches leave units unattempted on call_budget.
   */
  settings: Object.freeze({
    'limits.coverage.packetChanges': 212,
    'limits.analysis.maxCalls': 54,
  }),
});

/**
 * Shaped like the review of PR #579: a few direct updates and more than a hundred transitive ones,
 * with additions, a removal, a changed declared range, one evidence gap repeated on every child and
 * on one direct update, and follow-ups that repeat the gap under a batch alias. Every value is
 * invented.
 */
export const PR_579_SHAPE: LargeInventoryOptions = Object.freeze({
  members: 120,
  inventory: { extras: true, extrasCarrier: true, declaration: true, uvDirect: 2 },
  evidenceAlso: ['carrier'],
  evidence: (_index: number, category: string, current: ChangeEvidence | undefined) =>
    category === 'upstream'
      ? {
          status: 'partial' as const,
          reasons: ['missing' as const, 'unsupported' as const, 'conflict' as const],
          sourceIds: current?.sourceIds ?? [],
          disposition: 'none' as const,
        }
      : null,
  followupText: (_index: number, _name: string, alias: string) =>
    `Complete the upstream evidence for ${alias} and re-run the review.`,
});

/** A hold: malware on one package and an unresolved update, in a smaller PR #579-shaped review. */
export const HOLD_SHAPE: LargeInventoryOptions = Object.freeze({
  ...PR_579_SHAPE,
  members: 12,
  mode: 'malware',
  unresolved: 1,
});

/**
 * Shaped like the review of PR #590: one Action pinned by commit, past its release-age window and
 * with complete evidence, where a follow-up about that window is all that holds the merge back.
 */
export const PR_590_SHAPE: LargeInventoryOptions = Object.freeze({
  members: 1,
  duplicateNames: 0,
  inventory: { actionOnly: true },
  stricterModel: true,
  followupText: () =>
    'Review the release against the minimum release-age window and recheck the release time before merging.',
});

/**
 * Invented npm inventory through the real collectors and unit formation. Members are the
 * standalone children of an unchanged anchor, with nested same-named copies appended.
 * `unresolved` marks the first children unresolved; `followups` puts an incomplete-evidence
 * gap on the last children. Both are realized through the packet, not the renderer.
 */
export function largeInventoryScenario(options: LargeInventoryOptions = {}) {
  return options.settings
    ? atSettings(options.settings, () => buildLargeInventory(options))
    : buildLargeInventory(options);
}

async function buildLargeInventory(options: LargeInventoryOptions) {
  const members = options.members ?? 93;
  const duplicateNames = options.duplicateNames ?? 2;
  const unresolved = options.unresolved ?? 0;
  const followups = options.followups ?? 0;
  const { scenario, input: base } = await analysisScenario({
    mode: options.mode,
    inventory: {
      children: members,
      anchorUnchanged: true,
      duplicateNames,
      ...options.inventory,
    },
    retainedBytes: options.retainedBytes,
    settings: options.settings,
  });
  const childCount = base.inventory.packet.changes.filter(isChild).length;
  if (unresolved + followups > childCount)
    throw new Error('large inventory: unresolved and followups exceed the members');
  const edited = withEvidence(
    base.inventory.packet,
    options.evidence ?? (() => null),
    childCount - followups,
    options.evidenceAlso ?? [],
  );
  const shaped = options.replayShape
    ? shapeForReplay(edited, scenario.fixture.expected)
    : { packet: edited, expected: scenario.fixture.expected };
  const validated = validateReviewPacket(shaped.packet, shaped.expected);
  if (!validated.ok)
    throw new Error(`large inventory packet failed validation: ${JSON.stringify(validated.error)}`);
  const inventory = formDecisionUnits(validated.packet);
  const input = {
    ...base,
    ...(options.replayShape ? { config: replayConfig(base.config) } : {}),
    inventory,
    unitIds: inventory.units.map((unit) => unit.id),
  };
  const childOrder = new Map(
    validated.packet.changes.filter(isChild).map((change, index) => [change.id, index]),
  );
  const state = {
    unresolved: new Set(
      inventory.units
        .filter((unit) => unit.members.some(({ id }) => childOrder.get(id)! < unresolved))
        .map((unit) => unit.id),
    ),
    order: new Map(inventory.units.map((unit, index) => [unit.id, index])),
    names: new Map(inventory.units.map((unit) => [unit.id, unit.members[0].name])),
    childOrder: new Map(
      inventory.units.flatMap((unit) => {
        const index = childOrder.get(unit.members[0].id);
        return index === undefined ? [] : [[unit.id, index] as const];
      }),
    ),
    followupText: options.followupText ?? followupText,
    stricterModel: options.stricterModel ?? false,
    followupsPerUnit: options.followupsPerUnit ?? 1,
    followupCitations: options.followupCitations ?? false,
    replayShape: options.replayShape ?? false,
  };
  const analysis = await analyzeDecisionUnits(
    input,
    { apiKey: 'test', deadlineMs: 700_000 },
    {
      now: () => 0,
      analyze: (batch, call) =>
        analyzeMistralBatch(batch, call, {
          now: () => 0,
          fetch: async () => stubReply(batch, state),
        }),
    },
  );
  if (!analysis.ok) throw new Error('large inventory analysis failed');
  return {
    input,
    packet: validated.packet,
    analysis,
    render: {
      binding: inventory.packet.binding,
      generatedAt: '2026-11-08T00:00:00.000Z',
      coverage: analysis.coverage,
      records: analysis.records,
      analysisUnavailable: analysis.analysisUnavailable,
      signalAttempts: scenario.result.attempts,
      unavailableStages: [],
      signalBinding: scenario.result.binding,
    },
  };
}
