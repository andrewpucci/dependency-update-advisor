import type { UnavailableStage } from './research.js';
import type { ChangeEvidence, DeepReadonly, UpstreamDisposition } from './schema.js';
import type { DecisionCoverage, EvidenceLink } from './units.js';

type UnitGap = DecisionCoverage['policyProvenance']['assessments']['units'][number]['gaps'][number];
/** An evidence gap and the index of its unit, in inventory order. */
export type RequiredGap = Readonly<{ unitIndex: number; gap: UnitGap }>;
/** A gap that does not block success, because another lookup would not change what it means. */
export type AnsweredGap = RequiredGap & Readonly<{ memberId: string; answered: AnsweredCase }>;
/** What keeps a review from success, for the status and the comment alike. */
export type RequiredEvidence = Readonly<{
  complete: boolean;
  /** Every unit's evidence gaps that block success. */
  blockingGaps: readonly RequiredGap[];
  /** Every unit's other gaps. They stay visible and still limit the verdict. */
  answeredGaps: readonly AnsweredGap[];
  /** The research stages that block success because they stopped or returned nothing. */
  blockingStages: readonly UnavailableStage[];
}>;

/** An answered upstream lookup that found nothing usable, or could not be kept whole. */
export type AnsweredNotes = Exclude<UpstreamDisposition, 'reviewed' | 'unneeded' | 'failed'>;
/**
 * `removedScript` is a removed npm package whose lockfile entry and registry metadata don't settle
 * whether it had an install script (SPEC-npm-relationships, Removed Package Script Amendment).
 */
export type AnsweredCase = AnsweredNotes | 'removedScript';
const ANSWERED: readonly (UpstreamDisposition | undefined)[] = [
  'clipped',
  'limited',
  'unlinked',
  'none',
  'unsourced',
] satisfies readonly AnsweredNotes[];

/**
 * Which answered case an evidence gap is, or null for every other gap: another category, an Actions
 * change, a changed declaration, and a lookup that failed or recorded nothing.
 */
export function answeredCase(
  packet: DecisionCoverage['inventory']['packet'],
  link: Pick<EvidenceLink, 'memberId' | 'category'> | undefined,
): AnsweredCase | null {
  if (link?.category !== 'upstream' && link?.category !== 'installScript') return null;
  const change = packet.changes.find((entry) => entry.id === link.memberId);
  if (!change || 'basis' in change || change.ecosystem === 'actions') return null;
  if (link.category === 'installScript')
    return change.ecosystem === 'npm' &&
      change.kind === 'removal' &&
      isUnsettledScript(change.evidence.installScript)
      ? 'removedScript'
      : null;
  const { disposition } = change.evidence.upstream;
  return ANSWERED.includes(disposition) ? (disposition as AnsweredNotes) : null;
}

/**
 * Whether the registry answered for the exact locked package and the script is still unsettled. A
 * failed lookup, or an answer for another name, version, or integrity, is `unavailable` instead.
 */
function isUnsettledScript({ status, reasons }: DeepReadonly<ChangeEvidence>): boolean {
  return status === 'partial' && reasons.length === 1 && reasons[0] === 'conflict';
}

/**
 * The one check of whether required evidence is complete (Answered Release Lookup Amendment,
 * rule 8). The status and the comment both use it, so they cannot disagree. A lookup that got an
 * answer does not block success, even when it found no usable notes, and neither does an unsettled
 * install script on a removed package.
 */
export function requiredEvidence(
  coverage: DecisionCoverage,
  unavailableStages: readonly UnavailableStage[],
): RequiredEvidence {
  const { packet, units } = coverage.inventory;
  const blockingGaps: RequiredGap[] = [];
  const answeredGaps: AnsweredGap[] = [];
  for (const [unitIndex, unit] of coverage.policyProvenance.assessments.units.entries())
    for (const gap of unit.gaps) {
      const link = units[unitIndex]?.evidenceLinks.find((entry) => entry.id === gap.sourceId);
      const answered = answeredCase(packet, link);
      if (link && answered)
        answeredGaps.push({ unitIndex, gap, memberId: link.memberId, answered });
      else blockingGaps.push({ unitIndex, gap });
    }
  // An upstream stop blocks through the changes it left undecided; every other stage blocks itself.
  const blockingStages = unavailableStages.filter(
    ({ stage, everyChangeDecided }) => !(stage === 'upstream' && everyChangeDecided),
  );
  return {
    complete:
      coverage.outcome.kind !== 'decision_incomplete' &&
      coverage.counts.unresolvedUnits === 0 &&
      coverage.inventoryGaps.length === 0 &&
      blockingGaps.length === 0 &&
      blockingStages.length === 0,
    blockingGaps,
    answeredGaps,
    blockingStages,
  };
}
