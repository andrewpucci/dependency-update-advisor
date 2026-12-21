/**
 * The pure part of the response-size probe (docs/specs/SPEC-review-publication.md, requirements 13
 * and 15; G1 Task 3, #564, committed with Task 10, #571): the character classes, the corpus texts
 * the hand steps write, decoded byte counts, and the largest response. The runner in run.ts does
 * the network calls; everything here takes its inputs.
 */

/** One class of text: each stresses a different JSON escape or UTF-8 width. */
export type CharacterClass = Readonly<{ name: string; unit: string }>;

export const CHARACTER_CLASSES: readonly CharacterClass[] = Object.freeze(
  [
    { name: 'ascii', unit: 'a' },
    { name: 'lt', unit: '<' },
    { name: 'quote', unit: '"' },
    { name: 'backslash', unit: '\\' },
    { name: 'control', unit: '\u0001' },
    { name: 'linesep', unit: '\u2028' },
    { name: 'astral', unit: '\u{1F600}' },
  ].map((entry) => Object.freeze(entry)),
);

export const classNamed = (name: string): CharacterClass | undefined =>
  CHARACTER_CLASSES.find((entry) => entry.name === name);

/** The UTF-8 length of a text: what a decoded response body of it weighs. */
export const utf8Length = (text: string): number => new TextEncoder().encode(text).byteLength;

/** A field of `chars` characters (code points) of the class's unit: a PR body. */
export const fieldText = (entry: CharacterClass, chars: number): string => entry.unit.repeat(chars);

/**
 * A commit message whose body is the field. The run read carries it as `head_commit.message`, and
 * the compare carries it whole.
 */
export const commitMessage = (entry: CharacterClass, chars: number): string =>
  `probe size ${entry.name}\n\n${fieldText(entry, chars)}\n`;

/** The longest body of the class's unit within `maxBytes` UTF-8 bytes: a maximum comment. */
export const commentBody = (entry: CharacterClass, maxBytes: number): string =>
  entry.unit.repeat(Math.floor(maxBytes / utf8Length(entry.unit)));

export type ReadName = 'pull' | 'run' | 'compare' | 'comment page';

/** One response as measured: its decoded byte count, or null when it was not read. */
export type Sample = Readonly<{ read: ReadName; label: string; bytes: number | null }>;

/** The largest measured response, or null when none was measured. */
export function largest(samples: readonly Sample[]): (Sample & Readonly<{ bytes: number }>) | null {
  let best: (Sample & Readonly<{ bytes: number }>) | null = null;
  for (const sample of samples) {
    const { bytes } = sample;
    if (bytes !== null && (best === null || bytes > best.bytes)) best = { ...sample, bytes };
  }
  return best;
}
