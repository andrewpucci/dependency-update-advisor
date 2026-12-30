import {
  evidenceReadEnvelope,
  researchCacheLimits,
  researchShareUnits,
  researchShareParameters,
  researchShares,
  type ResearchShareParameters,
  type ResearchShares,
} from './budget.js';
import type { GithubComparison } from './github-read.js';
import { enrichAdvisories } from './evidence/advisories.js';
import { createAdvisoryReader, createMalwareReader } from './evidence/advisory-read.js';
import { createNpmPublishTimeReader, publishTimeCharge } from './evidence/npm-publish-times.js';
import { createNpmRegistryReader } from './evidence/npm-registry.js';
import { enrichPolicySignals } from './evidence/policy-signals.js';
import type { SignalAttempt } from './evidence/policy-signals.js';
import { createPolicySignalReader } from './evidence/policy-signals-read.js';
import type { PolicyMetadataReader } from './evidence/policy-signals-read.js';
import {
  enrichUpstream,
  identityGaps,
  type IdentityGap,
  type IdentityGapInput,
  type UpstreamAttempt,
} from './evidence/upstream.js';
import { createUpstreamReader, type TagExistenceMap } from './evidence/upstream-read.js';
import { createResearchCache, type ResearchCache } from './evidence/research-cache.js';
import { createGithubQuotaGuard, type GithubQuotaGuard } from './evidence/github-quota.js';
import type { NpmInventoryResult } from './evidence/npm.js';
import type { PacketChange, PacketExpected, PacketResult } from './schema.js';
import type { ChangeEvidence, EvidenceReason, NpmSide } from './schema.js';
import { DURATION_MS } from './format.js';
import { limit } from './limits.js';
import {
  isResearchPlaceholder,
  reconcilePacket,
  researchPacketBytes,
  type Reconciled,
} from './revalidation.js';

type Packet = Extract<PacketResult, { ok: true }>['packet'];
/** A packet change as the packet exposes it, which is readonly all the way down. */
type PacketChangeView = Packet['changes'][number];
type NpmInventory = Extract<NpmInventoryResult, { kind: 'inventory' }>;
type EnrichedEvidence = { changes: unknown; sources: unknown; findings: unknown };
type ResearchProgress = EnrichedEvidence & {
  publicIdentities: unknown;
  actionVersions: unknown;
  identityGaps: readonly IdentityGap[];
  upstreamAttempts: readonly UpstreamAttempt[];
  signalAttempts: readonly SignalAttempt[];
};
type Reader = { close: () => void };
type StageDependencies = Pick<ResearchInput, 'now' | 'fetch' | 'signal' | 'cache' | 'quota'>;
/** What the upstream readers alone receive: the token flag and the run's existence map. */
type UpstreamStageDependencies = StageDependencies & {
  githubToken: boolean;
  existence: TagExistenceMap;
};
type Fail = (
  stage: ResearchStage,
  reason: EvidenceReason,
  limit?: string | null,
  everyChangeDecided?: true,
) => void;
/** A stage whose research could not be established. */
export type UnavailableStage = Readonly<{
  stage: ResearchStage;
  reason: EvidenceReason;
  /** Only an upstream stop: every change's upstream lookups were already decided. */
  everyChangeDecided?: true;
}>;
export type ResearchStage = 'upstream' | 'advisories' | 'signals' | 'revalidation';
/** A stage boundary reported to an optional observer; carries no request data. */
export type ResearchObservation =
  | Readonly<{ kind: 'stage-start'; stage: ResearchStage }>
  | Readonly<{
      kind: 'stage-end';
      stage: ResearchStage;
      outcome: 'enriched' | 'unavailable';
      reason: EvidenceReason | null;
      /** Diagnostics: the reader limit whose exhaustion stopped the stage, when one is known. */
      limit?: string;
    }>;
export type ResearchInput = Readonly<{
  packet: Packet;
  trusted: PacketExpected;
  /** The authentic npm inventory, needed for npm identity proofs; absent when no npm evidence ran. */
  npmInventory: NpmInventory | null;
  /** A complete D1 comparison, used only as additional advisory evidence. */
  comparison: GithubComparison | null;
  /** Credential-free fetch for public registries and advisory sources. */
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  /**
   * Whether `fetch` adds a GitHub token to api.github.com requests, as `researchFetch` does. It
   * enables the batched tag existence query, which GitHub's GraphQL API serves only with a token;
   * off when absent.
   */
  githubToken?: boolean;
  /** The run's research cache, shared with collection's registry reads; created here when absent. */
  cache?: ResearchCache;
  /** Scaled-share parameters; the register's when absent. */
  shareParameters?: ResearchShareParameters;
  /** Wall time in Unix milliseconds, for GitHub's reset headers; `Date.now` when absent. */
  wallNow?: () => number;
  /** The run's research GitHub quota guard; created here when absent, as the cache is. */
  quota?: GithubQuotaGuard;
  now: () => number;
  /** Absolute time, in `now` units, by which research must be finished. */
  deadline: number;
  evaluationTime: number;
  signal?: AbortSignal;
  /** Receives stage boundaries in order; its errors are ignored. */
  observe?: (observation: ResearchObservation) => void;
}>;
export type ResearchResult =
  | Readonly<{
      kind: 'ready';
      packet: Packet;
      /** Stages whose research could not be established; their evidence stays as collected. */
      unavailable: readonly UnavailableStage[];
      upstreamAttempts: readonly UpstreamAttempt[];
      signalAttempts: readonly SignalAttempt[];
    }>
  | Readonly<{ kind: 'internal-failure' }>;

const MAX_JSON_ENTRIES = limit('research.maxJsonEntries');
const MAX_JSON_DEPTH = limit('research.maxJsonDepth');

function remaining(input: Pick<ResearchInput, 'now' | 'deadline'>): number {
  return Math.max(
    1,
    Math.min(evidenceReadEnvelope().totalTimeoutMs, Math.floor(input.deadline - input.now())),
  );
}

function limits(
  share: { maxRequests: number; maxTotalBytes: number },
  input: Pick<ResearchInput, 'now' | 'deadline'>,
  // The publish-time reader's cap is its share (#480); every other reader keeps the envelope's.
  responseCap: 'envelope' | 'share' = 'envelope',
) {
  const { maxRequests, maxTotalBytes } = share;
  return {
    maxRequests,
    maxPages: maxRequests,
    maxTagCandidates: limit('research.maxTagCandidates'),
    maxTagDepth: limit('research.maxTagDepth'),
    maxResponseBytes:
      responseCap === 'share'
        ? maxTotalBytes
        : Math.min(evidenceReadEnvelope().maxResponseBytes, maxTotalBytes),
    maxTotalBytes,
    maxJsonEntries: MAX_JSON_ENTRIES,
    maxJsonDepth: MAX_JSON_DEPTH,
    maxWork: limit('research.maxWork'),
    maxRetainedBytes: limit('research.maxRetainedBytes'),
    maxAttempts: limit('research.maxAttempts'),
    maxFindings: limit('research.maxFindings'),
    // A request may not be allowed longer than the whole read, so near the deadline both shrink.
    requestTimeoutMs: Math.min(evidenceReadEnvelope().requestTimeoutMs, remaining(input)),
    totalTimeoutMs: remaining(input),
  };
}

/** A Unix-millisecond time as whole-second UTC, rounded up so it is never before the reset. */
function wholeSecondUtc(ms: number): string {
  const second = DURATION_MS.second;
  return new Date(Math.ceil(ms / second) * second).toISOString().replace('.000Z', 'Z');
}

function failure(result: { kind: string; reason?: EvidenceReason }): EvidenceReason {
  return result.kind === 'unavailable' && result.reason ? result.reason : 'malformed';
}

/** The categories each stage owns; a stage's failure marks only these placeholders. */
const STAGE_CATEGORIES: Record<ResearchStage, readonly string[]> = {
  upstream: ['upstream', 'installScript'],
  advisories: ['vulnerability'],
  signals: ['malware'],
  revalidation: [],
};

/** Replaces a failed stage's placeholders with the stage's reason; copies, never mutates. */
function markStage(progress: ResearchProgress, stage: ResearchStage, reason: EvidenceReason): void {
  progress.changes = (progress.changes as readonly PacketChange[]).map((change) => {
    if ('basis' in change) return change;
    const evidence: Record<string, ChangeEvidence> = { ...change.evidence };
    for (const category of STAGE_CATEGORIES[stage]) {
      if (isResearchPlaceholder(evidence[category]))
        evidence[category] = { status: 'unavailable', reasons: [reason], sourceIds: [] };
    }
    return { ...change, evidence };
  });
}

function installsScript(
  inventory: NpmInventory,
  side: NpmSide | null,
  revision: 'base' | 'head',
): boolean {
  if (!side) return false;
  const root = inventory.roots.find((candidate) => candidate.root === side.root);
  return root?.[revision].packages[side.lockPath]?.hasInstallScript === true;
}

/** Research order (§3.5): direct and added, then install scripts, then the rest; stable within each. */
export function researchOrder<T extends PacketChangeView>(
  changes: readonly T[],
  npmInventory: NpmInventory | null,
): T[] {
  const rank = (change: T): number => {
    if (change.role === 'direct' || change.kind === 'addition') return 0;
    if (
      npmInventory &&
      change.ecosystem === 'npm' &&
      !('basis' in change) &&
      (installsScript(npmInventory, change.from, 'base') ||
        installsScript(npmInventory, change.to, 'head'))
    )
      return 1;
    return 2;
  };
  return [...changes].sort((a, b) => rank(a) - rank(b));
}

/** Puts the changes back in the packet's own order, so the returned packet keeps its shape. */
function restorePacketOrder(progress: ResearchProgress, packet: Packet): void {
  const position = new Map(packet.changes.map((change, index) => [change.id, index]));
  progress.changes = [...(progress.changes as readonly PacketChange[])].sort(
    (a, b) => (position.get(a.id) ?? 0) - (position.get(b.id) ?? 0),
  );
}

/** The signal categories with no required research: optional signals, license included. */
const OPTIONAL_SIGNAL_CATEGORIES = new Set([
  'publishTime',
  'deprecation',
  'trust',
  'publisher',
  'license',
]);

/**
 * Signal attempts as reconciliation left the packet: an attempt of a member whose optional signals
 * were stripped (optional categories) or whose research reverted (every category) becomes a skip
 * with the member's reason and no sources, as a member released to its reservation does, so no
 * attempt cites a source that left the packet.
 */
function reconciledAttempts(
  attempts: readonly SignalAttempt[],
  reconciled: Reconciled,
): SignalAttempt[] {
  return attempts.map((attempt) => {
    const reverted = reconciled.reverted.get(attempt.memberId);
    const stripped =
      reconciled.stripped.has(attempt.memberId) && OPTIONAL_SIGNAL_CATEGORIES.has(attempt.category);
    if (!reverted && !stripped) return attempt;
    return {
      ...attempt,
      url: null,
      outcome: 'skipped',
      reasons: [reverted ?? 'budget'],
      sourceIds: [],
      truncated: false,
    };
  });
}

function replaceEvidence(progress: ResearchProgress, evidence: EnrichedEvidence): void {
  progress.changes = evidence.changes;
  progress.sources = evidence.sources;
  progress.findings = evidence.findings;
}

async function enrichUpstreamStage(
  input: ResearchInput,
  dependencies: UpstreamStageDependencies,
  readers: Reader[],
  progress: ResearchProgress,
  fail: Fail,
  shares: ResearchShares,
  pypiReader?: PolicyMetadataReader,
): Promise<void> {
  // Required lookups may use the ceiling whatever the change's size; its share holds the optional ones.
  const { ceiling } = (input.shareParameters ?? researchShareParameters()).upstream.requests;
  const limitsForStage = limits({ ...shares.upstream, maxRequests: ceiling }, input);
  const opened = createUpstreamReader(limitsForStage, {
    ...dependencies,
    optionalRequests: shares.upstream.maxRequests,
  });
  if (opened.kind !== 'ready') return fail('upstream', 'malformed');
  readers.push(opened.reader);
  const upstream = await enrichUpstream(
    {
      binding: input.packet.binding,
      changes: progress.changes,
      sources: progress.sources,
      findings: progress.findings,
      limits: limitsForStage,
      packetBytes: researchPacketBytes(input.packet),
      ...(input.npmInventory ? { npmInventory: input.npmInventory } : {}),
    },
    { reader: opened.reader, ...(pypiReader ? { pypiReader } : {}) },
  );
  if (upstream.kind !== 'enriched') return fail('upstream', failure(upstream));
  replaceEvidence(progress, upstream);
  progress.publicIdentities = upstream.publicIdentities;
  progress.actionVersions = upstream.actionVersions;
  progress.upstreamAttempts = upstream.attempts;
  if (upstream.stopped)
    fail('upstream', upstream.stopped, opened.reader.stopLimit?.(), upstream.everyChangeDecided);
}

async function enrichAdvisoryStage(
  input: ResearchInput,
  dependencies: Pick<ResearchInput, 'now' | 'fetch' | 'signal'>,
  readers: Reader[],
  progress: ResearchProgress,
  fail: Fail,
  shares: ResearchShares,
): Promise<void> {
  const limitsForStage = limits(shares.advisory, input);
  const opened = createAdvisoryReader(limitsForStage, dependencies);
  if (opened.kind !== 'ready') return fail('advisories', 'malformed');
  readers.push(opened);
  const advisories = await enrichAdvisories(
    {
      binding: input.packet.binding,
      changes: progress.changes,
      sources: progress.sources,
      findings: progress.findings,
      publicIdentities: progress.publicIdentities,
      actionVersions: progress.actionVersions,
      identityGaps: progress.identityGaps,
      limits: limitsForStage,
      packetBytes: researchPacketBytes(input.packet),
      ...(input.comparison?.kind === 'available' ? { comparisons: [input.comparison] } : {}),
    } as never,
    { reader: opened },
  );
  if (advisories.kind !== 'enriched') return fail('advisories', failure(advisories));
  replaceEvidence(progress, advisories);
  if (advisories.stopped) fail('advisories', advisories.stopped);
}

async function enrichSignalsStage(
  input: ResearchInput,
  dependencies: UpstreamStageDependencies,
  readers: Reader[],
  progress: ResearchProgress,
  fail: Fail,
  metadata: PolicyMetadataReader | null,
  stageShares: ResearchShares,
): Promise<void> {
  const limitsForStage = limits(stageShares.signals, input);
  const { readers: shares } = stageShares.signals;
  const { githubToken, existence, ...shared } = dependencies;
  const malware = createMalwareReader(limits(shares.malware, input), shared);
  const registry = createNpmRegistryReader(limits(shares.registry, input), shared);
  // The publish-time reader streams each packument through its token parser and keeps only the
  // times it asked for, so it bypasses the research cache (#480): storing a packument would buffer
  // the whole body before the reader's byte share could stop it, and the cache saved little. Both
  // sides of a member are one read, no other reader asks for the packument, and an identical
  // target is answered from the reader's own results. The same name with other version targets
  // (another member of that package) is now read again; each such read is charged to the share and
  // the work cap like any other, so the repeats are bounded by them.
  // Its per-response cap is its byte share, not the envelope's response cap (#480, approved by the
  // maintainer on 2026-11-29): that cap guards bodies buffered before their size is checked, and
  // this reader buffers none. It still charges every chunk to the response and share totals as it
  // arrives. It charges limit:research.maxWork each read, parser token and decoded byte at its
  // measured cost, in whole millionths of a work unit (the register's charge, #523).
  const { cache: _cache, ...uncached } = shared;
  const times = createNpmPublishTimeReader(
    { ...limits(shares.publishTimes, input, 'share'), ...publishTimeCharge() },
    uncached,
  );
  const upstream = createUpstreamReader(limits(shares.upstream, input), {
    ...shared,
    githubToken,
    existence,
  });
  // The npm registry reader holds no timers or listeners, so it has nothing to close.
  for (const opened of [malware, times]) if (opened.kind === 'ready') readers.push(opened);
  if (upstream.kind === 'ready') readers.push(upstream.reader);
  if (
    malware.kind !== 'ready' ||
    registry.kind !== 'ready' ||
    times.kind !== 'ready' ||
    !metadata ||
    upstream.kind !== 'ready'
  )
    return fail('signals', 'malformed');
  const signals = await enrichPolicySignals(
    {
      binding: input.packet.binding,
      changes: progress.changes,
      sources: progress.sources,
      findings: progress.findings,
      publicIdentities: progress.publicIdentities,
      actionVersions: progress.actionVersions,
      identityGaps: progress.identityGaps,
      evaluationTime: input.evaluationTime,
      limits: limitsForStage,
      packetBytes: researchPacketBytes(input.packet),
      ...(input.npmInventory ? { npmInventory: input.npmInventory } : {}),
    },
    {
      malwareReader: malware,
      npmReader: registry,
      publishTimeReader: times,
      metadataReader: metadata,
      upstreamReader: upstream.reader,
    },
  );
  if (signals.kind !== 'enriched') return fail('signals', failure(signals));
  replaceEvidence(progress, signals);
  progress.signalAttempts = signals.attempts;
}

/**
 * Runs upstream research, advisory lookup, and policy signals over a validated packet, feeding each
 * stage's proofs and sources to the next. A stage that cannot be established leaves the evidence as
 * collected, so research is never reported as complete without its own result; the enriched packet
 * is reconciled per member, and only the members whose research fails validation revert.
 */
export async function runResearch(input: ResearchInput): Promise<ResearchResult> {
  const dependencies = {
    now: input.now,
    fetch: input.fetch,
    signal: input.signal,
    cache: input.cache ?? createResearchCache(researchCacheLimits()),
    // One guard for every research reader; snapshot, session, and freshness reads never get it.
    quota:
      input.quota ??
      createGithubQuotaGuard({
        reserve: limit('research.githubQuota.reserve'),
        wallNow: input.wallNow ?? Date.now,
        windowMs: limit('research.githubQuota.windowMs'),
      }),
  };
  // One existence map per run, shared by the upstream stage and the signals upstream reader; it
  // is never kept across runs (amendment item 7).
  const upstreamDependencies = {
    ...dependencies,
    githubToken: input.githubToken === true,
    existence: new Map() as TagExistenceMap,
  };
  const unavailable: UnavailableStage[] = [];
  const stopLimits = new Map<ResearchStage, string>();
  const readers: Reader[] = [];
  const observe = (observation: ResearchObservation) => {
    try {
      input.observe?.(observation);
    } catch {
      // An observer cannot change the research result.
    }
  };
  const runStage = async (stage: ResearchStage, run: () => Promise<void>) => {
    observe({ kind: 'stage-start', stage });
    const before = unavailable.length;
    await run();
    const failed = unavailable.slice(before).find((entry) => entry.stage === stage);
    const limit = stopLimits.get(stage);
    observe(
      failed
        ? {
            kind: 'stage-end',
            stage,
            outcome: 'unavailable',
            reason: failed.reason,
            ...(limit ? { limit } : {}),
          }
        : { kind: 'stage-end', stage, outcome: 'enriched', reason: null },
    );
  };
  try {
    const { packet } = input;
    const progress: ResearchProgress = {
      changes: researchOrder(packet.changes, input.npmInventory),
      sources: packet.sources,
      findings: packet.findings,
      publicIdentities: [],
      actionVersions: [],
      identityGaps: [],
      upstreamAttempts: [],
      signalAttempts: [],
    };
    const fail: Fail = (stage, reason, limit, everyChangeDecided) => {
      unavailable.push({ stage, reason, ...(everyChangeDecided ? { everyChangeDecided } : {}) });
      if (limit) stopLimits.set(stage, limit);
      // A stop after every change was decided leaves what the stage returned for each of them.
      if (!everyChangeDecided) markStage(progress, stage, reason);
    };
    // Every unit is known before research starts, so each reader's share is final when it opens.
    const shares = researchShares(researchShareUnits(packet.changes), input.shareParameters);
    const metadata = createPolicySignalReader(
      limits(shares.signals.readers.metadata, input),
      dependencies,
    );
    const sharedMetadata = metadata.kind === 'ready' ? metadata : null;
    if (sharedMetadata) readers.push(sharedMetadata);
    await runStage('upstream', () =>
      enrichUpstreamStage(
        input,
        upstreamDependencies,
        readers,
        progress,
        fail,
        shares,
        sharedMetadata ?? undefined,
      ),
    );
    // After upstream, including a failed stage's marks: the identities it tried and lost, and why.
    const gapInput: IdentityGapInput = {
      changes: progress.changes as readonly PacketChange[],
      sources: progress.sources as IdentityGapInput['sources'],
      ...(input.npmInventory ? { npmInventory: input.npmInventory } : {}),
      publicIdentities: progress.publicIdentities as IdentityGapInput['publicIdentities'],
      actionVersions: progress.actionVersions as IdentityGapInput['actionVersions'],
      attempts: progress.upstreamAttempts,
    };
    progress.identityGaps = identityGaps(gapInput);
    await runStage('advisories', () =>
      enrichAdvisoryStage(input, dependencies, readers, progress, fail, shares),
    );
    await runStage('signals', () =>
      enrichSignalsStage(
        input,
        upstreamDependencies,
        readers,
        progress,
        fail,
        sharedMetadata,
        shares,
      ),
    );

    restorePacketOrder(progress, packet);
    const retryAt = dependencies.quota.latestRetryAt();
    observe({ kind: 'stage-start', stage: 'revalidation' });
    const reconciled = reconcilePacket({
      collected: packet,
      enriched: { ...progress, retryAfter: retryAt === null ? null : wholeSecondUtc(retryAt) },
      trusted: input.trusted,
      priority: researchOrder(packet.changes, input.npmInventory).map((change) => change.id),
    });
    for (const reason of reconciled.reasons) unavailable.push({ stage: 'revalidation', reason });
    observe(
      reconciled.reasons.length === 0
        ? { kind: 'stage-end', stage: 'revalidation', outcome: 'enriched', reason: null }
        : {
            kind: 'stage-end',
            stage: 'revalidation',
            outcome: 'unavailable',
            reason: reconciled.reasons[0] ?? null,
          },
    );
    return {
      kind: 'ready',
      packet: reconciled.packet,
      unavailable,
      upstreamAttempts: reconciled.whole ? [] : progress.upstreamAttempts,
      signalAttempts: reconciled.whole
        ? []
        : reconciledAttempts(progress.signalAttempts, reconciled),
    };
  } catch {
    return { kind: 'internal-failure' };
  } finally {
    for (const reader of readers) {
      try {
        reader.close();
      } catch {
        // A close failure cannot change a result already computed.
      }
    }
  }
}
