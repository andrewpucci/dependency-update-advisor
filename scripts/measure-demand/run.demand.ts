/**
 * Measures research read demand for one Dependabot PR, open or closed, with no model call and no
 * write. A closed PR is measured as if open (see `reopenPullRequest`); the report counts the
 * reads that shim changed in `reopenedPullReads`. The run fails, after writing its report, when
 * research does not complete; when a collector stopped at a packet cap, such as `packet.changes`,
 * its gap in `result` and the error name the cap and the count it measured.
 * Usage: MEASURE_PR=276 GITHUB_TOKEN=... npm run measure:demand
 * Optional: MEASURE_REPO (default andrewpucci/dependency-update-advisor), MEASURE_CI_WORKFLOW
 * (default .github/workflows/ci.yml), MEASURE_OUT (write the JSON report to this path),
 * MEASURE_SCALE (a positive integer; multiplies the read budget, see `isReadBudget`, so the run
 * shows demand the current shares would cut off; a report with `censored` stages is still capped).
 * Its `units` are the counts research shares scale with, from the packet before research, so a
 * re-measure at the same revision gives the same units; `researched` holds counts read off the
 * researched packet, which follow upstream data (see `measureAssembled`, which also decides `completed`).
 * Its `inventory` gives each ecosystem's inventory status and reasons before research.
 * The report holds no URL, token, or response body, and header values appear only in the opt-in
 * quota trace below; otherwise it holds counts. Its `coverage` field counts members' evidence
 * states and reasons per category, which shows members a share stopped one at a time while the
 * stage itself ended `enriched`. Its `github` field gives research's GitHub requests beside their
 * approved ceiling, the quota guard's refusals, and the remaining quota by the guard's validity
 * and counter rules over all of the run's GitHub API responses (each counter's reset and lowest
 * core value, and the lowest among counters still live at the end, with its reset; not the guard's
 * own estimate); a run the guard cut short is re-measured after the reset.
 * Its `publishTimes` field says whether the work cap stopped the npm publish-time reader where its
 * charge says (#523, H11 and H13): each lookup by position, with its bytes, tokens counted again
 * from what the reader took, and running total, and each of H11's rules as met, not met or for the
 * maintainer. It is null when research opened no publish-time reader.
 * Optional: MEASURE_QUOTA_TRACE=1 adds `github.trace`, each GitHub API response's rate-limit
 * header values (resource, limit, remaining, used, reset, each a short lowercase token or digits,
 * else `invalid`) with its start order, phase at start, and status, and no URL.
 * Optional: MEASURE_TARGETS_OUT (a path under `.context/`) also writes the targets the advisory and
 * malware readers settled and the tag candidates the run requested (see `measurement/targets.ts`).
 * That file names public packages and tags, so it stays out of the report and is never committed.
 * The `github` field also splits GitHub API requests into REST and GraphQL and sums GraphQL point
 * cost from each `/graphql` response's `data.rateLimit.cost`, read from the recorder's own copy of
 * the body; a missing or invalid cost is counted under `graphqlPoints.unknown`, never as 0.
 *
 * Corpus mode: MEASURE_CORPUS (a path under `.context/`, a JSON array of PR numbers) measures each
 * PR in turn, one test per PR, in place of MEASURE_PR. Each PR is named by its 1-based position in
 * that array, never by number: `prIndex` replaces `pr` in its report. Reports go to
 * MEASURE_OUT_DIR (a path under `.context/`, default `.context/demand-corpus/`) as
 * `pr-<index>.json`, and `summary.json` and `summary.md` there hold per-PR rows (scale, total,
 * research, REST, and GraphQL GitHub requests, and GraphQL points), their max, median, and sum,
 * and the comparison with the baseline below. A completed PR whose shares were cut (a stage stop,
 * a member's `budget`, `timeout` or `rate_limit` coverage
 * reason, or a quota refusal) is marked as a lower bound on those shares, and
 * the per-share fit rows split each share's uncensored PRs from its lower bounds (see
 * `summarizeCorpus`). MEASURE_TARGETS_OUT is refused in corpus mode.
 *
 * Optional: MEASURE_SETTINGS (a JSON object of adopter settings by config field, for example
 * `{"limits.coverage.packetChanges": 256}`) measures as if the adopter's config set them: the run
 * refuses settings that break a production bound, as the config parser would, and builds the
 * register at them before MEASURE_SCALE lifts the read budget (see `measuredLimits`). A config the
 * run reads is checked together with them. Each report's `settings` field holds the settings asked
 * for (`requested`), the measured repository config's own (`config`), and, for every id of either,
 * the value the run register used (`effective`): a config setting in place of a requested one,
 * and a read-budget setting at its value scaled by MEASURE_SCALE (`clamped` names a setting that
 * follows its maximum held there, measurement only, when the scaled value passes it, #480). In corpus mode `summary.json`
 * and `summary.md` name the requested settings and each PR's effective ones.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, test, vi } from 'vite-plus/test';
import { authenticatedFetch, researchFetchWithToken } from '../../src/adapters.js';
import {
  evidenceReadAllocation,
  evidenceReadEnvelope,
  researchCacheLimits,
} from '../../src/budget.js';
import { createEvidenceCollectors, openEvidenceSession } from '../../src/collection.js';
import { parseReviewBinding } from '../../src/event.js';
import {
  corpusRow,
  corpusTable,
  parseCorpus,
  summarizeCorpus,
  type CorpusRow,
} from '../../src/measurement/corpus.js';
import { createGithubQuotaGuard } from '../../src/evidence/github-quota.js';
import { createResearchCache } from '../../src/evidence/research-cache.js';
import { limit, REGISTER, runLimits, type RunLimits } from '../../src/limits.js';
import {
  createDemandRecorder,
  incompleteRunMessage,
  labelShare,
  measureAssembled,
  newestDependabotRun,
  type DemandCoverage,
  type DemandInventory,
  type DemandPhase,
} from '../../src/measurement/demand.js';
import {
  createPublishTimeRecorder,
  publishTimeReport,
} from '../../src/measurement/publish-times.js';
import { reopenPullRequest } from '../../src/measurement/reopen.js';
import {
  clampsByField,
  effectiveSettings,
  parseMeasureSettings,
  settingsByField,
} from '../../src/measurement/scale.js';
import { settledTargets, tagCandidates } from '../../src/measurement/targets.js';
import { assembleReviewPacket } from '../../src/packet.js';
import { dependencyIdentities } from '../../src/pipeline.js';
import { runResearch } from '../../src/research.js';
import { createGithubTransport } from '../../src/runtime.js';
import { createGithubSnapshotReads, withTrustedSnapshot } from '../../src/snapshot.js';

// Mock factories run before imports, so they share the recorder's phase through this holder, and,
// for MEASURE_TARGETS_OUT, every advisory and malware read and the sides each target was read for.
const hooks = vi.hoisted(() => ({
  phase: (): DemandPhase => 'pre-research',
  reads: [] as import('../../src/measurement/targets.js').ReaderRead[],
  sides: new Map() as import('../../src/measurement/targets.js').TargetSides,
  // The explicit settings of the last config the run checked, as register ids to values.
  config: new Map<string, number>(),
  // Measurement-only clamps (#480): MEASURE_SETTINGS held at a scaled maximum for the whole run,
  // and the last config check's, whose own settings lowered that maximum.
  measuredClamps: [] as import('../../src/measurement/scale.js').MeasuredClamp[],
  configClamps: [] as import('../../src/measurement/scale.js').MeasuredClamp[],
  // The PR's publish-time recorder (#523, H13); null outside a measured PR.
  publishTimes: null as ReturnType<
    typeof import('../../src/measurement/publish-times.js').createPublishTimeRecorder
  > | null,
}));

vi.mock('../../src/limits.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/limits.js')>();
  const { measuredLimits, measuredSettingsCheck, parseMeasureSettings } =
    await import('../../src/measurement/scale.js');
  const factor = Number(process.env.MEASURE_SCALE ?? '1');
  const production = actual.definitionsOf(actual.REGISTER);
  // MEASURE_SETTINGS stands in the adopter's config, held to the production bounds.
  const applied = parseMeasureSettings(process.env.MEASURE_SETTINGS, actual.REGISTER);
  const measured = measuredLimits(
    production,
    factor,
    applied,
    actual.checkSettings,
    actual.buildRegister,
  );
  hooks.measuredClamps = measured.clamped;
  // Inside a run (`withRunLimits`, as the snapshot starts one at the config's settings) reads give
  // that run's register, as production's do; outside one, the measured register.
  const runLimits = () => {
    const current = actual.runLimits();
    return current.register === actual.REGISTER ? measured : current;
  };
  const limitEntry = (id: string) => {
    const entry = runLimits().register.get(id);
    if (entry === undefined) throw new Error(`unknown limit id: ${id}`);
    return entry;
  };
  const perRun = <T>(build: () => T): (() => T) => {
    const built = new WeakMap<ReadonlyMap<string, unknown>, T>();
    return () => {
      const { register } = runLimits();
      if (!built.has(register)) built.set(register, build());
      return built.get(register) as T;
    };
  };
  const checked = measuredSettingsCheck(
    actual.checkSettings,
    production,
    actual.buildRegister,
    applied,
    (clamped) => {
      hooks.configClamps = [...clamped];
    },
  );
  return {
    ...actual,
    REGISTER: measured.register,
    runLimits,
    perRun,
    // Config settings are held to the production bounds; the run uses the scaled register.
    checkSettings: (
      definitions: Parameters<typeof actual.checkSettings>[0],
      settings: ReadonlyMap<string, number>,
    ) => {
      hooks.config = new Map(settings);
      return checked(definitions, settings);
    },
    limitEntry,
    limit: (id: string) => limitEntry(id).value,
  };
});

// Each research reader's requests count against its allocation share.
vi.mock('../../src/evidence/upstream-read.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/evidence/upstream-read.js')>();
  const { labelReader } = await import('../../src/measurement/demand.js');
  const phase = () => hooks.phase();
  return {
    ...actual,
    createUpstreamReader: labelReader('upstream', actual.createUpstreamReader, phase),
  };
});
vi.mock('../../src/evidence/advisory-read.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/evidence/advisory-read.js')>();
  const { labelReader } = await import('../../src/measurement/demand.js');
  const { recordReads } = await import('../../src/measurement/targets.js');
  const phase = () => hooks.phase();
  // Reads are kept as the reader answered them: the stage may roll a member back or reconcile it.
  const recorded =
    (type: 'reviewed' | 'malware', create: typeof actual.createAdvisoryReader) =>
    (limits: unknown, deps: Parameters<typeof actual.createAdvisoryReader>[1]) => {
      const opened = create(limits, deps);
      return opened.kind === 'ready' ? recordReads(opened, type, hooks.reads) : opened;
    };
  return {
    ...actual,
    createAdvisoryReader: labelReader(
      'advisory',
      recorded('reviewed', actual.createAdvisoryReader),
      phase,
    ),
    createMalwareReader: labelReader(
      'malware',
      recorded('malware', actual.createMalwareReader),
      phase,
    ),
  };
});
// Request URLs carry no side, so each target's sides come from the stage's own target resolver.
vi.mock('../../src/evidence/advisories.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/evidence/advisories.js')>();
  const { addTargetSides } = await import('../../src/measurement/targets.js');
  return {
    ...actual,
    enrichAdvisories: (...args: Parameters<typeof actual.enrichAdvisories>) => {
      addTargetSides(hooks.sides, args[0], 'reviewed', actual);
      return actual.enrichAdvisories(...args);
    },
  };
});
vi.mock('../../src/evidence/policy-signals.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/evidence/policy-signals.js')>();
  const advisories = await vi.importActual<typeof import('../../src/evidence/advisories.js')>(
    '../../src/evidence/advisories.js',
  );
  const { addTargetSides } = await import('../../src/measurement/targets.js');
  return {
    ...actual,
    enrichPolicySignals: (...args: Parameters<typeof actual.enrichPolicySignals>) => {
      addTargetSides(hooks.sides, args[0], 'malware', advisories);
      return actual.enrichPolicySignals(...args);
    },
  };
});
vi.mock('../../src/evidence/npm-publish-times.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/evidence/npm-publish-times.js')>();
  const { labelReader } = await import('../../src/measurement/demand.js');
  const phase = () => hooks.phase();
  return {
    ...actual,
    createNpmPublishTimeReader: labelReader(
      'publishTimes',
      (...args: Parameters<typeof actual.createNpmPublishTimeReader>) => {
        const create = actual.createNpmPublishTimeReader;
        return (hooks.publishTimes?.record(create) ?? create)(...args);
      },
      phase,
    ),
  };
});
vi.mock('../../src/evidence/npm-registry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/evidence/npm-registry.js')>();
  const { labelReader } = await import('../../src/measurement/demand.js');
  const phase = () => hooks.phase();
  return {
    ...actual,
    createNpmRegistryReader: labelReader('npmRegistry', actual.createNpmRegistryReader, phase),
  };
});
vi.mock('../../src/evidence/policy-signals-read.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/evidence/policy-signals-read.js')>();
  const { labelReader } = await import('../../src/measurement/demand.js');
  const phase = () => hooks.phase();
  return {
    ...actual,
    createPolicySignalReader: labelReader('metadata', actual.createPolicySignalReader, phase),
  };
});

const env = process.env;
// The adopter settings MEASURE_SETTINGS asked for; the limits mock already checked them.
const requested = parseMeasureSettings(env.MEASURE_SETTINGS, REGISTER);
const settings = settingsByField(requested, REGISTER);
const [owner, name] = (env.MEASURE_REPO ?? 'andrewpucci/dependency-update-advisor').split('/');
const workflowPath = env.MEASURE_CI_WORKFLOW ?? '.github/workflows/ci.yml';
const contextDir = fileURLToPath(new URL('../../.context/', import.meta.url));

/**
 * Total GitHub requests for one PR before batching, measured on 2026-11-19: the 556 the advisory
 * lookup and policy signals specs cite, which #397 compares the batched corpus run with.
 */
// oxlint-disable-next-line limits/no-literal-limit -- a measured baseline the report compares with, not a limit
const BASELINE_GITHUB_REQUESTS_PER_PR = 556;

/**
 * R1, whose publish-time coverage has a floor (#523, H11): the members that had a publish time in
 * the run of 2026-11-30. No other PR has one.
 */
const R1_REPOSITORY = 'andrewpucci/dependency-update-advisor';
// oxlint-disable-next-line limits/no-literal-limit -- a pull request number, not a limit
const R1_PULL = 276;
// oxlint-disable-next-line limits/no-literal-limit -- a recorded result the report compares with, not a limit
const R1_PUBLISH_TIME_FLOOR = 61;

/** The resolved path for `variable`, which must lie under `.context/`. */
function contextPath(variable: string, value: string): string {
  const path = resolve(value);
  if (!path.startsWith(contextDir.endsWith(sep) ? contextDir : contextDir + sep))
    throw new Error(`${variable} must be a path under .context/`);
  return path;
}

type Observed = { url: string; status: string };
/** Keeps each request's URL and status for MEASURE_TARGETS_OUT; nothing reaches the report. */
function observeRequests(
  observed: Observed[],
  fetch: (url: string, init: RequestInit) => Promise<Response>,
) {
  return async (url: string, init: RequestInit): Promise<Response> => {
    try {
      const response = await fetch(url, init);
      observed.push({ url, status: String(response.status) });
      return response;
    } catch (error) {
      observed.push({ url, status: 'error' });
      throw error;
    }
  };
}

async function api(token: string, path: string): Promise<any> {
  const response = await fetch(`https://api.github.com/${path}`, {
    headers: {
      authorization: `Bearer ${token}`,
      accept: 'application/vnd.github+json',
    },
  });
  if (!response.ok) throw new Error(`binding read failed: ${response.status}`);
  return response.json();
}

/** Builds a binding from the PR and its CI run; freshness is not checked, so closed PRs work. */
async function binding(token: string, pr: number) {
  const repo = await api(token, `repos/${owner}/${name}`);
  const pull = await api(token, `repos/${owner}/${name}/pulls/${pr}`);
  const compare = await api(
    token,
    `repos/${owner}/${name}/compare/${pull.base.sha}...${pull.head.sha}`,
  );
  const workflow = await api(
    token,
    `repos/${owner}/${name}/actions/workflows/${workflowPath.split('/').pop()}`,
  );
  const runs = await api(
    token,
    `repos/${owner}/${name}/actions/workflows/${workflow.id}/runs?head_sha=${pull.head.sha}&event=pull_request&per_page=${limit('github.pageSize')}`,
  );
  // The reviewer only binds a Dependabot run; binding a person's run on the head would fail later
  // as a session conflict and surface only as `internal-failure`.
  const run = newestDependabotRun<any>(runs.workflow_runs ?? []);
  if (!run) throw new Error('no Dependabot-started CI run exists for the PR head');
  const value = {
    repository: { id: repo.id, owner, name },
    workflow: { id: workflow.id, path: workflow.path },
    runId: run.id,
    runAttempt: run.run_attempt,
    pullNumber: pr,
    headRepository: {
      id: pull.head.repo.id,
      owner: pull.head.repo.owner.login,
      name: pull.head.repo.name,
    },
    headSha: pull.head.sha,
    baseRef: pull.base.ref,
    baseSha: pull.base.sha,
    mergeBaseSha: compare.merge_base_commit.sha,
    actorId: run.actor.id,
    conclusion: run.conclusion,
    identity: [repo.id, workflow.id, run.id, run.run_attempt, pr, pull.head.sha],
  };
  const parsed = parseReviewBinding(value);
  if (!parsed) throw new Error('binding invalid');
  return { binding: parsed, repository: parsed.repository };
}

type Measured = {
  report: Record<string, unknown> & ReturnType<ReturnType<typeof createDemandRecorder>['report']>;
  completed: boolean;
  snapshot: unknown;
  /** The limits the snapshot run held, at its config's settings; the measured ones if none ran. */
  limits: RunLimits;
  observed: Observed[];
  /** The run register's value of each requested or config setting, by config field. */
  effective: Record<string, number>;
  clamped: Record<string, { scaled: number; value: number }>;
};

/** Measures one PR; `label` is what its report names it by, the number or a corpus position. */
async function measurePr(
  token: string,
  pr: number,
  label: Readonly<Record<string, number>>,
): Promise<Measured> {
  hooks.reads.length = 0;
  hooks.sides.clear();
  hooks.config = new Map();
  hooks.configClamps = [];
  const publishTimes = (hooks.publishTimes = createPublishTimeRecorder());
  const now = () => performance.now();
  const recorder = createDemandRecorder(now, {
    trace: env.MEASURE_QUOTA_TRACE === '1',
  });
  hooks.phase = recorder.phase;
  const observed: Observed[] = [];
  const base = recorder.wrap(observeRequests(observed, (url, init) => fetch(url, init)));
  const { binding: bound, repository } = await binding(token, pr);
  const started = now();
  const deadline = started + evidenceReadEnvelope().totalTimeoutMs;
  // Freshness reads never run here (isCurrent is always true), so transport is all snapshot.
  const transport = createGithubTransport({
    token,
    fetch: labelShare('transport', base),
    now,
    startedAt: started,
  });
  const publicFetch = researchFetchWithToken(token, base);
  const reopened = reopenPullRequest(labelShare('session', base), pr);
  let npmInventory: unknown = null;
  // As in the pipeline: one cache shared by collection's registry reads and research.
  const researchCache = createResearchCache(researchCacheLimits());
  // Research's real quota guard, kept here so the report can say how often it refused.
  const quota = createGithubQuotaGuard({
    reserve: limit('research.githubQuota.reserve'),
    wallNow: Date.now,
    windowMs: limit('research.githubQuota.windowMs'),
  });
  // Units come from the packet before research; research-output counts are reported apart.
  let measured: Record<string, number> = {};
  let researchCounts: Record<string, number> = {};
  let completed = false;
  let coverage: DemandCoverage = {};
  let inventory: DemandInventory = {};
  // Packet assembly turns a thrown session failure into internal-failure; keep why it failed.
  let sessionOutcome = 'not opened';
  // The limits the run evaluated: the snapshot's, at the config's settings, once it starts one.
  let runAt = runLimits();
  const snapshot = await withTrustedSnapshot(
    { repository, reads: createGithubSnapshotReads(transport) },
    async (trusted) => {
      runAt = runLimits();
      const collectors = createEvidenceCollectors({
        binding: bound,
        dependabot: await trusted.dependabotRoots(),
        registryFetch: labelShare('registry', publicFetch),
        researchCache,
        onNpmInventory: (inventory) => (npmInventory = inventory),
        now,
        deadline,
      });
      const trustedBase = {
        binding: bound,
        baseSha: bound.baseSha,
        contextRevision: trusted.contextRevision,
      };
      const assembled = await assembleReviewPacket({
        trusted: trustedBase,
        collectContext: (changes: readonly unknown[]) =>
          trusted.collectContext(dependencyIdentities(changes)),
        isCurrent: () => true,
        openSession: async () => {
          const opened = await openEvidenceSession({
            binding: bound,
            fetch: authenticatedFetch(token, reopened.fetch),
            now,
            deadline,
          });
          sessionOutcome = opened.kind;
          if (opened.kind !== 'ready') throw new Error('no evidence session');
          return opened.session;
        },
        collectors,
        inventorySource: null,
      } as never);
      const run = await measureAssembled(
        assembled,
        (packet) =>
          runResearch({
            packet,
            trusted: { ...trustedBase, context: packet.context as never },
            npmInventory: npmInventory as never,
            comparison: null,
            fetch: publicFetch,
            githubToken: publicFetch.githubToken,
            cache: researchCache,
            quota,
            now,
            deadline,
            evaluationTime: Date.now(),
            observe: recorder.observe,
          }),
        () => sessionOutcome,
      );
      ({ units: measured, researched: researchCounts, coverage, inventory, completed } = run);
      return run.result;
    },
  );
  const effective = effectiveSettings(
    [...requested.keys(), ...hooks.config.keys()],
    runAt.register,
  );
  // Where the run held a setting at its scaled maximum, the effective value is that maximum; the
  // clamp records the scaled value it replaced (measurement only, #480).
  const clamped = clampsByField([...hooks.measuredClamps, ...hooks.configClamps], REGISTER);
  hooks.publishTimes = null;
  const recording = publishTimes.recording();
  const isR1 = `${owner}/${name}` === R1_REPOSITORY && pr === R1_PULL;
  const report = {
    ...label,
    measuredAt: new Date().toISOString(),
    totalMs: Math.round(now() - started),
    result: snapshot,
    scale: Number(env.MEASURE_SCALE ?? '1'),
    settings: {
      requested: settings,
      config: settingsByField(hooks.config, REGISTER),
      effective,
      clamped,
    },
    reopenedPullReads: reopened.rewrites(),
    effectiveLimits: {
      envelope: evidenceReadEnvelope(),
      allocation: evidenceReadAllocation(),
      researchMaxAttempts: limit('research.maxAttempts'),
      researchMaxRetainedBytes: limit('research.maxRetainedBytes'),
    },
    inventory,
    researched: researchCounts,
    ...recorder.report(measured, quota, coverage),
    // Counted after the run, so the count adds nothing to the measured time.
    publishTimes:
      recording &&
      (await publishTimeReport(
        recording,
        coverage.publishTime?.available ?? 0,
        isR1 ? R1_PUBLISH_TIME_FLOOR : null,
      )),
  };
  return {
    report,
    completed,
    snapshot,
    limits: runAt,
    observed,
    effective,
    clamped,
  };
}

const token = env.GITHUB_TOKEN ?? '';
const scale = Number(env.MEASURE_SCALE ?? '1');

if (env.MEASURE_CORPUS) {
  if (env.MEASURE_PR || env.MEASURE_TARGETS_OUT || env.MEASURE_OUT)
    throw new Error('MEASURE_CORPUS replaces MEASURE_PR, MEASURE_OUT, and MEASURE_TARGETS_OUT');
  const corpus = parseCorpus(
    readFileSync(contextPath('MEASURE_CORPUS', env.MEASURE_CORPUS), 'utf8'),
  );
  const outDir = contextPath('MEASURE_OUT_DIR', env.MEASURE_OUT_DIR ?? '.context/demand-corpus');
  const rows: CorpusRow[] = [];
  afterAll(() => {
    const summary = summarizeCorpus(
      rows,
      corpus.length,
      BASELINE_GITHUB_REQUESTS_PER_PR,
      settings,
      clampsByField(hooks.measuredClamps, REGISTER),
    );
    const table = corpusTable(summary);
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');
    writeFileSync(join(outDir, 'summary.md'), table + '\n');
    console.log(table);
  });
  for (const [position, pr] of corpus.entries()) {
    const prIndex = position + 1;
    test(`measure research read demand, PR ${prIndex}`, async () => {
      if (!token) throw new Error('GITHUB_TOKEN required');
      const { report, completed, effective, clamped } = await measurePr(token, pr, { prIndex });
      mkdirSync(outDir, { recursive: true });
      writeFileSync(join(outDir, `pr-${prIndex}.json`), JSON.stringify(report, null, 2) + '\n');
      rows.push(corpusRow(prIndex, scale, completed, report, effective, clamped));
      if (!completed) throw new Error(`research did not complete for PR ${prIndex}`);
    });
  }
} else {
  test('measure research read demand', async () => {
    const pr = Number(env.MEASURE_PR);
    if (!token || !Number.isSafeInteger(pr))
      throw new Error('GITHUB_TOKEN and MEASURE_PR required');
    const targetsOut = env.MEASURE_TARGETS_OUT
      ? contextPath('MEASURE_TARGETS_OUT', env.MEASURE_TARGETS_OUT)
      : null;
    const { report, completed, snapshot, observed, limits } = await measurePr(token, pr, { pr });
    const text = JSON.stringify(report, null, 2);
    if (env.MEASURE_OUT) writeFileSync(env.MEASURE_OUT, text + '\n');
    console.log(text);
    if (targetsOut) {
      const requested = new Set(observed.map(({ url }) => url));
      const targets = {
        pr,
        measuredAt: report.measuredAt,
        targets: settledTargets(hooks.reads, hooks.sides, requested),
        tagCandidates: tagCandidates(observed),
      };
      mkdirSync(dirname(targetsOut), { recursive: true });
      writeFileSync(targetsOut, JSON.stringify(targets, null, 2) + '\n');
    }
    if (!completed) throw new Error(incompleteRunMessage(snapshot, limits));
  });
}
