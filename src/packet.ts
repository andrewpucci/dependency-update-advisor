import { record } from './event.js';
import { REGISTER } from './limits.js';
import { fitOptionalEvidence, type DroppedOptional } from './optional-evidence.js';
import {
  EVIDENCE_REASONS,
  packetLimits,
  validateReviewPacket,
  type EvidenceReason,
  type PacketResult,
} from './schema.js';

type Ecosystem = 'npm' | 'actions' | 'uv';
type Session = Readonly<{ close: () => void }>;
/**
 * Which source gave no usable evidence, and a fixed reason; never error text. A collector that a
 * register cap stopped also names the cap's id as `limit` and the count it measured, and so does a
 * whole packet over one of its own caps.
 */
export type PacketGap = Readonly<{
  source: Ecosystem | 'packet' | 'brief';
  reason: EvidenceReason;
  limit?: string;
  count?: number;
}>;

function gapReason(value: unknown): EvidenceReason {
  if (!record(value, ['kind'])) return 'malformed';
  if (value.kind !== 'unavailable') return 'malformed';
  return EVIDENCE_REASONS.find((reason) => reason === value.reason) ?? 'unknown';
}
/** A budget gap that names its stopping cap only when `limit` is a register id and `count` a count. */
function budgetGap(source: PacketGap['source'], limit: unknown, count: unknown): PacketGap {
  return typeof limit === 'string' &&
    REGISTER.has(limit) &&
    typeof count === 'number' &&
    Number.isSafeInteger(count) &&
    count >= 0
    ? { source, reason: 'budget', limit, count }
    : { source, reason: 'budget' };
}
/** A collector's gap, keeping its stopping cap only when it is a register id with a count. */
function collectorGap(value: unknown, source: Ecosystem): PacketGap {
  const reason = gapReason(value);
  if (reason !== 'budget' || !record(value, ['limit', 'count'])) return { source, reason };
  return budgetGap(source, value.limit, value.count);
}
/** The packet's own count caps, by the field T4 reports and in the order T4 checks them. */
const PACKET_COUNTS = [
  ['changes', 'packet.changes'],
  ['findings', 'packet.findings'],
  ['relationships', 'packet.relationships'],
  ['reachability', 'packet.reachability'],
  ['sources', 'packet.sources'],
] as const;
/**
 * The gap for an assembled packet T4 rejected for its budget. T4 reports only the field, so the
 * assembler measures what it built: a whole-packet rejection names `packet.bytes` with the built
 * packet's size, and a list rejection names that list's cap with its length. A cap is named only
 * when the measurement confirms the overflow; a budget inside a list entry names none.
 */
function packetBudgetGap(candidate: Readonly<Record<string, unknown>>, field: string): PacketGap {
  if (field === 'packet') {
    // T4 does not trim, coerce, or repair values (SPEC-review-packet), so this equals its measure.
    const bytes = Buffer.byteLength(JSON.stringify(candidate));
    return bytes > packetLimits().bytes
      ? budgetGap('packet', 'packet.bytes', bytes)
      : { source: 'packet', reason: 'budget' };
  }
  const counted = PACKET_COUNTS.find(([name]) => name === field);
  const list = counted ? candidate[counted[0]] : undefined;
  return counted && Array.isArray(list) && list.length > packetLimits()[counted[0]]
    ? budgetGap('packet', counted[1], list.length)
    : { source: 'packet', reason: 'budget' };
}
export type PacketAssemblyResult =
  | Readonly<{
      kind: 'ready';
      packet: Extract<PacketResult, { ok: true }>['packet'];
      /** Optional reachability evidence dropped to fit packet budgets; empty when everything fit. */
      droppedOptional: readonly DroppedOptional[];
    }>
  | Readonly<{ kind: 'incomplete'; gaps: readonly PacketGap[] }>
  | Readonly<{ kind: 'stale' | 'internal-failure' }>
  /** C2 could not produce a usable context; `category` is C2's own failure category. */
  | Readonly<{ kind: 'context-failure'; category: string }>;
export type PacketAssemblyInput<S extends Session = Session> = Readonly<{
  /** Binding, base SHA, and context revision; `context` too unless `collectContext` supplies it. */
  trusted: unknown;
  /** Collects C2 context for the changes the collectors found, before the packet is validated. */
  collectContext?: (changes: readonly unknown[]) => Promise<unknown>;
  isCurrent: () => boolean;
  openSession: () => Promise<S>;
  collectors: Readonly<Record<Ecosystem, (session: S) => Promise<unknown>>>;
  /** Optional shared source; collectors normally carry their own, including not-applicable proofs. */
  inventorySource: unknown;
}>;

type Fragment = Readonly<{
  ecosystem: Ecosystem;
  coverage: unknown;
  changes: unknown;
  sources: unknown;
  findings: unknown;
  relationships: unknown;
  /** Absent means the collector supplied no absence evidence; the packet field is always present. */
  reachability?: unknown;
  /** Proofs beyond those a group needs; the assembler may drop them to fit packet budgets. */
  optionalRelationships?: unknown;
}>;

type CollectedFragments =
  | Readonly<{ kind: 'ready'; fragments: readonly Fragment[] }>
  | Readonly<{ kind: 'incomplete'; gaps: readonly PacketGap[] }>
  | Readonly<{ kind: 'stale' }>;
type TrustedContext =
  | Readonly<{ kind: 'ready'; trusted: Record<string, unknown> }>
  | Readonly<{ kind: 'context-failure'; category: string }>
  | Readonly<{ kind: 'internal-failure' | 'stale' }>;

function fragment(value: unknown, ecosystem: Ecosystem): Fragment | null {
  if (
    !record(value, [
      'kind',
      'ecosystem',
      'coverage',
      'changes',
      'sources',
      'findings',
      'relationships',
    ]) ||
    value.kind !== 'complete' ||
    value.ecosystem !== ecosystem ||
    !Array.isArray(value.changes) ||
    !Array.isArray(value.sources) ||
    !Array.isArray(value.findings) ||
    !Array.isArray(value.relationships) ||
    (value.reachability !== undefined && !Array.isArray(value.reachability)) ||
    (value.optionalRelationships !== undefined && !Array.isArray(value.optionalRelationships))
  )
    return null;
  return value as Fragment;
}

async function collectFragments<S extends Session>(
  input: PacketAssemblyInput<S>,
  session: S,
): Promise<CollectedFragments> {
  const fragments: Fragment[] = [];
  for (const ecosystem of ['npm', 'actions', 'uv'] as const) {
    if (!input.isCurrent()) return { kind: 'stale' };
    const result = await input.collectors[ecosystem](session);
    const value = fragment(result, ecosystem);
    if (!value || !input.isCurrent())
      return input.isCurrent()
        ? { kind: 'incomplete', gaps: [collectorGap(result, ecosystem)] }
        : { kind: 'stale' };
    fragments.push(value);
  }
  return { kind: 'ready', fragments };
}

async function collectTrustedContext<S extends Session>(
  input: PacketAssemblyInput<S>,
  fragments: readonly Fragment[],
): Promise<TrustedContext> {
  if (!record(input.trusted, ['binding', 'baseSha', 'contextRevision']))
    return { kind: 'internal-failure' };
  let trusted: Record<string, unknown> = input.trusted;
  if (input.collectContext) {
    const context = await input.collectContext(fragments.flatMap((item) => item.changes));
    if (!input.isCurrent()) return { kind: 'stale' };
    if (!record(context, ['ok'])) return { kind: 'internal-failure' };
    if (context.ok !== true)
      return {
        kind: 'context-failure',
        category: record(context.error, ['category']) ? String(context.error.category) : 'unknown',
      };
    trusted = { ...trusted, context };
  } else if (!Object.hasOwn(trusted, 'context')) return { kind: 'internal-failure' };
  return { kind: 'ready', trusted };
}

/** Owns one read session and delegates all structural acceptance to T4 validation. */
export async function assembleReviewPacket<S extends Session>(
  input: PacketAssemblyInput<S>,
): Promise<PacketAssemblyResult> {
  let session: S | undefined;
  try {
    if (!input.isCurrent()) return { kind: 'stale' };
    session = await input.openSession();
    const collected = await collectFragments(input, session);
    if (collected.kind !== 'ready') return collected;
    const context = await collectTrustedContext(input, collected.fragments);
    if (context.kind !== 'ready') return context;
    const fragments = collected.fragments;
    const list = (pick: (item: Fragment) => unknown) =>
      fragments.flatMap((item) => {
        const value = pick(item);
        return Array.isArray(value) ? value : [];
      });
    const build = (reachability: readonly unknown[], relationships: readonly unknown[]) => ({
      version: 1,
      binding: context.trusted.binding,
      baseSha: context.trusted.baseSha,
      contextRevision: context.trusted.contextRevision,
      context: context.trusted.context,
      coverage: Object.fromEntries(fragments.map((item) => [item.ecosystem, item.coverage])),
      changes: fragments.flatMap((item) => item.changes),
      sources: [
        ...(input.inventorySource === null || input.inventorySource === undefined
          ? []
          : [input.inventorySource]),
        ...fragments.flatMap((item) => item.sources),
      ],
      findings: fragments.flatMap((item) => item.findings),
      relationships,
      reachability,
      // Collection knows no rate-limit stop; research sets the retry time.
      retryAfter: null,
    });
    const required = list((item) => item.relationships),
      optionalProofs = list((item) => item.optionalRelationships),
      verdicts = list((item) => item.reachability);
    const fitted = fitOptionalEvidence({
      baseBytes: Buffer.byteLength(JSON.stringify(build([], []))),
      requiredProofs: required,
      optionalProofs,
      verdicts,
    });
    const current = fitted.current();
    const candidate = build(current.reachability, current.relationships);
    const packet = validateReviewPacket(candidate, context.trusted);
    if (packet.ok)
      return {
        kind: 'ready',
        packet: packet.packet,
        droppedOptional: current.dropped,
      };
    return {
      kind: 'incomplete',
      gaps: [
        packet.error.category === 'budget'
          ? packetBudgetGap(candidate, packet.error.field)
          : { source: 'packet', reason: 'malformed' },
      ],
    };
  } catch {
    return { kind: 'internal-failure' };
  } finally {
    try {
      session?.close();
    } catch {
      // A close failure cannot revive or replace the result already computed.
    }
  }
}
