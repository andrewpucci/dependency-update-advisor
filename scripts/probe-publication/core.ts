/**
 * The pure part of the publication probe (docs/specs/SPEC-review-publication.md, Success
 * Criterion 4 and Open Question 3): how one status description write is classified, the bounded
 * search for GitHub's description limit, the lag summary, and the byte comparison of comment
 * bodies. The runner in run.ts does the network calls; everything here takes injected answers.
 */
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type * as Format from '../../src/format.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
// Loaded by path, not by a static import, so Node can run this file directly (see check.ts).
const { HTTP_STATUS } = (await import(
  pathToFileURL(join(ROOT, 'src/format.ts')).href
)) as typeof Format;

/** One write as the runner saw it: an HTTP answer, or a failure with no answer. */
export type Answer = { status: number; data: unknown } | { error: string };

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

/**
 * `stored`: created with the description unchanged. `truncated`: created, but GitHub stored a
 * different description, so T2's receipt check (which compares the description) would fail.
 * `rejected`: a 422. Anything else is `inconclusive`.
 */
export type DescriptionOutcome = 'stored' | 'truncated' | 'rejected' | 'inconclusive';

export type DescriptionTrial = {
  length: number;
  outcome: DescriptionOutcome;
  status: number | null;
  /** The stored description's length, when GitHub stored a different one. */
  storedLength?: number;
};

export function classifyDescription(sent: string, answer: Answer): DescriptionTrial {
  const length = sent.length;
  if ('error' in answer) return { length, outcome: 'inconclusive', status: null };
  const { status, data } = answer;
  if (status === HTTP_STATUS.unprocessableContent) return { length, outcome: 'rejected', status };
  if (status !== HTTP_STATUS.created || !isRecord(data) || typeof data.description !== 'string')
    return { length, outcome: 'inconclusive', status };
  return data.description === sent
    ? { length, outcome: 'stored', status }
    : { length, outcome: 'truncated', status, storedLength: data.description.length };
}

export type DescriptionResult = {
  /** The longest ASCII description stored unchanged, with one more code unit not stored. */
  maxChars: number | 'inconclusive';
  /** What GitHub does with a description over the limit. */
  overLimit: 'rejected' | 'truncated' | 'mixed' | 'not seen';
  reason?: string;
  trials: DescriptionTrial[];
};

/**
 * Sends the ceiling first, then halves the gap between the longest stored length (0 to start)
 * and the shortest length not stored, until they are one apart. One inconclusive write, or a
 * ceiling stored whole, stops the search inconclusive.
 */
export async function searchDescription(
  ceiling: number,
  write: (length: number) => Promise<DescriptionTrial | { stop: string }>,
): Promise<DescriptionResult> {
  const trials: DescriptionTrial[] = [];
  const overLimit = (): DescriptionResult['overLimit'] => {
    const kinds = new Set(
      trials.flatMap((trial) =>
        trial.outcome === 'rejected' || trial.outcome === 'truncated' ? [trial.outcome] : [],
      ),
    );
    if (kinds.size === 0) return 'not seen';
    return kinds.size === 1 ? [...kinds][0]! : 'mixed';
  };
  const stop = (reason: string): DescriptionResult => ({
    maxChars: 'inconclusive',
    overLimit: overLimit(),
    reason,
    trials,
  });
  let stored = 0;
  let notStored = ceiling;
  let length = ceiling;
  for (;;) {
    const trial = await write(length);
    if ('stop' in trial) return stop(trial.stop);
    trials.push(trial);
    if (trial.outcome === 'inconclusive') return stop(`write of ${length} was inconclusive`);
    if (trial.outcome === 'stored') {
      if (length === ceiling) return stop('the ceiling was stored whole');
      stored = length;
    } else notStored = length;
    if (notStored - stored <= 1) break;
    length = stored + Math.floor((notStored - stored) / 2);
  }
  if (stored === 0) return stop('no description length was stored');
  return { maxChars: stored, overLimit: overLimit(), trials };
}

export type LagResult = {
  samples: number;
  /** Milliseconds from each create's answer to the first list read that showed it. */
  seenMs: number[];
  unseen: number;
  maxMs: number | null;
};

export function summarizeLag(samples: readonly (number | null)[]): LagResult {
  const seenMs = samples.filter((sample): sample is number => sample !== null);
  return {
    samples: samples.length,
    seenMs,
    unseen: samples.length - seenMs.length,
    maxMs: seenMs.length === 0 ? null : Math.max(...seenMs),
  };
}

/** Whether GitHub returned exactly the bytes sent, compared as UTF-8. */
export function sameBytes(sent: string, returned: unknown): boolean {
  return (
    typeof returned === 'string' && Buffer.from(sent, 'utf8').equals(Buffer.from(returned, 'utf8'))
  );
}

/**
 * Comment bodies with the characters most likely to be normalized: a CRLF and a lone CR, trailing
 * spaces, a tab, a non-BMP character, a combining mark, and T3's hidden marker shape.
 */
export const COMMENT_BODIES = {
  create:
    '<!-- g1-publication-probe -->\r\ncreate body \t with trailing spaces   \r\n\u{1F600} e\u0301 lone\rCR\n',
  update:
    '<!-- g1-publication-probe -->\nupdate body\r\n\r\n> quoted \u00e9\u3042\u{1F600}  \n\ttrailing tab\t',
} as const;
