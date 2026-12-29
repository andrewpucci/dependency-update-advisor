import type { DeepReadonly, PacketChange, UpstreamDisposition } from '../schema.js';
import type { TagRead, UpstreamResearch } from './upstream-github.js';

/** What the deciding stages of one npm or uv change found. */
export type DecidingLookups = Readonly<{
  /** The change's upstream evidence is `available`: notes or a complete comparison, kept whole. */
  available: boolean;
  /** The registry metadata of every side the change has was read. */
  metadataRead: boolean;
  /** Absent when the stage could not run, which is only when metadata is missing. */
  release?: UpstreamResearch;
  /** Absent for an addition or a removal, and when metadata is missing. */
  comparison?: UpstreamResearch;
  /** A removal whose registry metadata was read, so nothing else is looked up. */
  removed?: boolean;
}>;

/**
 * Whether the upstream stage had decided every change when its reader stopped at change `stoppedAt`.
 * An npm or uv change is decided once it has a disposition. An Actions change has none, so one that
 * was reached last or never must be fully available.
 */
export function everyChangeDecided(
  changes: readonly DeepReadonly<PacketChange>[],
  stoppedAt: number,
): boolean {
  return changes.every((change, index) => {
    if ('basis' in change) return true;
    const { upstream } = change.evidence;
    if (change.ecosystem === 'actions') return index < stoppedAt || upstream.status === 'available';
    return upstream.disposition !== undefined;
  });
}

/** The release stage also proves the tag; what it says of the notes is not the comparison's. */
const proof = ({ outcome }: TagRead) =>
  outcome === 'notes' || outcome === 'no_notes' ? 'proven' : outcome;
/** Whether the comparison stage read a tag the release stage did and got another answer. */
function moved(release: readonly TagRead[], comparison: readonly TagRead[]): boolean {
  return comparison.some((later) => {
    const earlier = release.find((read) => read.tag === later.tag);
    return !!earlier && (proof(earlier) !== proof(later) || earlier.sha !== later.sha);
  });
}

/**
 * A change's upstream disposition, from the outcome each lookup recorded and never from reason
 * codes (Answered Release Lookup Amendment, rule 3). The first line that applies decides.
 */
export function upstreamDisposition(lookups: DecidingLookups): UpstreamDisposition {
  const { available, metadataRead, release, comparison, removed } = lookups;
  if (available) return 'reviewed';
  if (removed) return 'unneeded';
  const tags = release?.tags ?? [];
  const has = (outcome: TagRead['outcome']) => tags.some((read) => read.outcome === outcome);
  // Read in full but not kept whole, so only the excerpt is shortened.
  if (has('notes') || comparison?.comparison === 'complete') return 'clipped';
  if (metadataRead && release?.unsourced) return 'unsourced';
  if (
    !metadataRead ||
    // No tag was read, so the repository itself could not be.
    !tags.length ||
    has('failed') ||
    // This also covers a tag whose read failed only in the comparison stage.
    moved(tags, comparison?.tags ?? []) ||
    comparison?.comparison === 'failed'
  )
    return 'failed';
  if (comparison?.comparison === 'limited') return 'limited';
  return has('other_package') && !has('no_notes') ? 'unlinked' : 'none';
}
