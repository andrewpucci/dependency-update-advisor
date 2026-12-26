import type { UnavailableStage } from './research.js';
import type { DecisionCoverage } from './units.js';

type UnitGap = DecisionCoverage['policyProvenance']['assessments']['units'][number]['gaps'][number];
/** An evidence gap and the index of its unit, in inventory order. */
export type RequiredGap = Readonly<{ unitIndex: number; gap: UnitGap }>;
/** What keeps a review from success, for the status and the comment alike. */
export type RequiredEvidence = Readonly<{
  complete: boolean;
  /** Every unit's evidence gaps that block success. */
  blockingGaps: readonly RequiredGap[];
  /** The research stages that block success because they stopped or returned nothing. */
  blockingStages: readonly UnavailableStage[];
}>;

/**
 * The one check of whether required evidence is complete (Answered Release Lookup Amendment,
 * rule 8). The status and the comment both use it, so they cannot disagree.
 */
export function requiredEvidence(
  coverage: DecisionCoverage,
  unavailableStages: readonly UnavailableStage[],
): RequiredEvidence {
  const blockingGaps = coverage.policyProvenance.assessments.units.flatMap((unit, unitIndex) =>
    unit.gaps.map((gap) => ({ unitIndex, gap })),
  );
  return {
    complete:
      coverage.outcome.kind !== 'decision_incomplete' &&
      coverage.counts.unresolvedUnits === 0 &&
      coverage.inventoryGaps.length === 0 &&
      blockingGaps.length === 0 &&
      unavailableStages.length === 0,
    blockingGaps,
    blockingStages: unavailableStages,
  };
}
