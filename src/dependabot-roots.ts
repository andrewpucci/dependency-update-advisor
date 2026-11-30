import { Composer, Parser, isMap, isSeq } from 'yaml';
import type { RepositoryIdentity } from './event.js';
import { expand, preflight, stopAtFirstError, YamlFailure } from './evidence/actions-yaml.js';
import { limit, perRun } from './limits.js';
import type { EvidenceReason } from './schema.js';

/** Bounds on the Dependabot configuration file and the roots read from it. */
export const dependabotRootLimits = perRun(() =>
  Object.freeze({
    maxFileBytes: limit('dependabot.maxFileBytes'),
    maxYamlNodes: limit('dependabot.maxYamlNodes'),
    maxYamlDepth: limit('dependabot.maxYamlDepth'),
    maxAliasExpansions: limit('dependabot.maxAliasExpansions'),
    maxUpdates: limit('dependabot.maxUpdates'),
    maxRoots: limit('dependabot.maxRoots'),
  }),
);

const MAX_PATH_BYTES = limit('dependabot.maxPathBytes');

type Revision = Readonly<{ repository: RepositoryIdentity; sha: string }>;

export type EcosystemRoots =
  | Readonly<{ kind: 'roots'; roots: readonly string[] }>
  | Readonly<{ kind: 'unavailable'; reason: EvidenceReason }>;
export type DependabotRoots =
  | Readonly<{ kind: 'roots'; npm: EcosystemRoots; uv: EcosystemRoots }>
  | Readonly<{ kind: 'unavailable'; reason: EvidenceReason }>;

type Path = { kind: 'ok'; path: string } | { kind: 'glob' } | { kind: 'bad' };
type Ecosystem = 'npm' | 'uv';
type Collected = { roots: Set<string>; malformed: boolean; unsupported: boolean };

function fail(reason: EvidenceReason): never {
  throw new YamlFailure(reason);
}

/** One leading and one trailing slash are Dependabot syntax; everything else must be a plain path. */
function canonicalPath(directory: string): Path {
  if (/[\p{Cc}\p{Cs}\\]/u.test(directory)) return { kind: 'bad' };
  let path = directory === '/' ? '.' : directory;
  if (path !== '.') {
    if (path.startsWith('/')) path = path.slice(1);
    if (path.endsWith('/')) path = path.slice(0, -1);
    if (path === '' || path.split('/').some((part) => part === '' || part === '.' || part === '..'))
      return { kind: 'bad' };
  }
  if (Buffer.byteLength(path, 'utf8') > MAX_PATH_BYTES) return { kind: 'bad' };
  return /[*?[{]/u.test(path) ? { kind: 'glob' } : { kind: 'ok', path };
}

function directoriesOf(entry: Map<unknown, unknown>): string[] {
  const single = entry.has('directory');
  const several = entry.has('directories');
  if (single === several) fail('malformed');
  if (single) {
    const value = entry.get('directory');
    if (typeof value !== 'string') fail('malformed');
    return [value];
  }
  const value = entry.get('directories');
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) fail('malformed');
  return value as string[];
}

function settle(collected: Collected): EcosystemRoots {
  const reason: EvidenceReason | null = collected.malformed
    ? 'malformed'
    : collected.unsupported
      ? 'unsupported'
      : collected.roots.size > dependabotRootLimits().maxRoots
        ? 'budget'
        : null;
  if (reason) return Object.freeze({ kind: 'unavailable', reason });
  return Object.freeze({ kind: 'roots', roots: Object.freeze([...collected.roots].sort()) });
}

function collectEntry(entry: unknown, collected: Record<Ecosystem, Collected>): void {
  if (!(entry instanceof Map)) fail('malformed');
  const ecosystem: unknown = entry.get('package-ecosystem');
  if (typeof ecosystem !== 'string') fail('malformed');
  // Entries for other ecosystems are never interpreted, so their other keys cannot fail the file.
  if (ecosystem !== 'npm' && ecosystem !== 'uv') return;
  const target = collected[ecosystem];
  for (const directory of directoriesOf(entry)) {
    const path = canonicalPath(directory);
    if (path.kind === 'bad') target.malformed = true;
    else if (path.kind === 'glob') target.unsupported = true;
    else target.roots.add(path.path);
  }
}

function extract(document: unknown): DependabotRoots {
  if (!(document instanceof Map) || document.get('version') !== 2) fail('malformed');
  const updates: unknown = document.get('updates');
  if (!Array.isArray(updates)) fail('malformed');
  if (updates.length > dependabotRootLimits().maxUpdates) fail('budget');
  const collected: Record<Ecosystem, Collected> = {
    npm: { roots: new Set(), malformed: false, unsupported: false },
    uv: { roots: new Set(), malformed: false, unsupported: false },
  };
  for (const entry of updates) collectEntry(entry, collected);
  return Object.freeze({ kind: 'roots', npm: settle(collected.npm), uv: settle(collected.uv) });
}

type RootBudget = { nodes: number; aliases: number; occurrences: number };
type RootLimits = ReturnType<typeof dependabotRootLimits> & { maxOccurrences: number };

/**
 * The single document's tokens, charged by preflight. Only one document is accepted, so a second
 * stops before it is inspected or composed. A parse error is malformed, as the composer would
 * report it, so a run of error tokens, which preflight does not charge, never reaches the
 * composer one error object each; so is a document end with no document before it, which the
 * composer would also report without its error handler (see stopAtFirstError).
 */
function documentTokens(text: string, limits: RootLimits, budget: RootBudget) {
  const tokens = [];
  let documents = 0;
  for (const token of new Parser().parse(text)) {
    if (token.type === 'error') fail('malformed');
    if (token.type === 'doc-end' && documents !== 1) fail('malformed');
    if (token.type === 'document' && ++documents > 1) fail('malformed');
    preflight(token, limits, budget);
    tokens.push(token);
  }
  return tokens;
}

/** The one composed document's contents; any error, warning or second document is malformed. */
function composedContents(tokens: ReturnType<typeof documentTokens>) {
  const composer = new Composer({
    version: '1.2',
    schema: 'core',
    strict: true,
    stringKeys: true,
    uniqueKeys: true,
    merge: false,
    resolveKnownTags: false,
    prettyErrors: false,
    logLevel: 'silent',
  });
  // The first composer error throws malformed; a warning is only recorded, and is malformed too.
  const warned = stopAtFirstError(composer);
  const documents = [...composer.compose(tokens)];
  if (documents.length !== 1) fail('malformed');
  const [document] = documents;
  const clean = !warned.value && document.errors.length === 0 && document.warnings.length === 0;
  const contents = document.contents;
  if (!clean || !contents || (!isMap(contents) && !isSeq(contents))) fail('malformed');
  return contents;
}

/** Parses bounded Dependabot configuration bytes into exact npm and uv roots; never echoes input. */
export function parseDependabotRoots(bytes: Uint8Array): DependabotRoots {
  try {
    if (bytes.byteLength > dependabotRootLimits().maxFileBytes) fail('budget');
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const limits = { ...dependabotRootLimits(), maxOccurrences: 0 };
    const contents = composedContents(
      documentTokens(text, limits, { nodes: 0, aliases: 0, occurrences: 0 }),
    );
    // Aliases expand as in workflow files. The composed nodes get a budget of their own at the
    // node cap, so the cap still bounds the source's nodes and an expansion cannot pass it.
    // Keys are read leniently, as toJS read them: extract looks up only the keys it knows.
    return extract(
      expand(contents, limits, { nodes: 0, aliases: 0, occurrences: 0 }, { lenientKeys: true }),
    );
  } catch (error) {
    const reason = error instanceof YamlFailure ? error.reason : 'malformed';
    return Object.freeze({ kind: 'unavailable', reason });
  }
}

/** The snapshot's result: parsed roots attributed to its revision, confirmed absence, or a failure. */
export type DependabotRootsOutcome =
  | Readonly<{ kind: 'roots'; revision: Revision; npm: EcosystemRoots; uv: EcosystemRoots }>
  | Readonly<{ kind: 'absent'; revision: Revision }>
  | Readonly<{ kind: 'unavailable'; reason: EvidenceReason }>;
export type CollectorRoots =
  | Readonly<{ kind: 'roots'; roots: readonly string[]; configRevision: Revision }>
  | Readonly<{ kind: 'unavailable'; reason: EvidenceReason }>;

/**
 * What a collector may be given. Absence or an unconfigured ecosystem passes no configured roots,
 * so the collector reports its own ownership gaps; a failure never becomes an empty list.
 */
export function collectorRoots(
  outcome: DependabotRootsOutcome,
  ecosystem: Ecosystem,
): CollectorRoots {
  if (outcome.kind === 'unavailable') return outcome;
  if (outcome.kind === 'absent')
    return { kind: 'roots', roots: [], configRevision: outcome.revision };
  const configured = outcome[ecosystem];
  return configured.kind === 'roots'
    ? { kind: 'roots', roots: configured.roots, configRevision: outcome.revision }
    : configured;
}
