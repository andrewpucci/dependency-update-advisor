import { expect, test } from 'vite-plus/test';
import {
  detailText,
  sinkDiagnostics,
  type DiagnosticDetail,
  type Diagnostics,
  type DiagnosticsAt,
  type DiagnosticsOf,
  type EndedAt,
  type EndPoint,
  type TraceDiagnosticsAt,
} from './diagnostics.js';
import type { AnalysisTiming } from './review.js';

const model = { owner: 'model-unavailable', reason: 'http-auth' } as const;
const assessment = { owner: 'assessment', reason: 'render-size' } as const;
const freshness = { owner: 'freshness', field: 'run', reason: 'budget' } as const;
const timing: AnalysisTiming = {
  callsDispatched: 1,
  callDurationsMs: [12],
  callOutcomes: ['validated'],
  retryCalls: 0,
  maxSplitDepth: 0,
};

test.each<[DiagnosticDetail, string]>([
  [model, 'http-auth'],
  [assessment, 'render-size'],
  [freshness, 'run budget'],
])('gives the fixed text of %o', (detail, text) => {
  expect(detailText(detail)).toBe(text);
});

const REFUSED = null;
const NO_DETAIL = {};
const kept = (detail: unknown) => ({ diagnostics: { detail } });
const unlisted = (detail: DiagnosticDetail, over: object) =>
  ({ ...detail, ...over }) as DiagnosticDetail;

// Every row of the spec's sink table that is about a detail, and every owner at every kind of end.
test.each<[string, EndPoint, DiagnosticDetail | undefined, unknown]>([
  ['its own reason', 'model-unavailable', model, kept(model)],
  [
    'an unlisted reason',
    'model-unavailable',
    unlisted(model, { reason: 'RAW' }),
    kept({ owner: 'model-unavailable', reason: 'unknown' }),
  ],
  ['no detail', 'model-unavailable', undefined, REFUSED],
  ['an assessment detail', 'model-unavailable', assessment, REFUSED],
  ['a freshness detail', 'model-unavailable', freshness, REFUSED],
  ['its own reason', 'assessment', assessment, kept(assessment)],
  ['an unlisted reason', 'assessment', unlisted(assessment, { reason: 'RAW' }), REFUSED],
  ['no detail', 'assessment', undefined, REFUSED],
  ['a model detail', 'assessment', model, REFUSED],
  ['a freshness detail', 'assessment', freshness, REFUSED],
  ['its own detail', 'freshness', freshness, kept(freshness)],
  ['no detail', 'freshness', undefined, NO_DETAIL],
  ['a model detail', 'freshness', model, NO_DETAIL],
  ['an assessment detail', 'freshness', assessment, REFUSED],
  [
    'an unlisted field',
    'freshness',
    unlisted(freshness, { field: 'other' }),
    kept({ ...freshness, field: 'other' }),
  ],
  [
    'an unlisted reason',
    'freshness',
    unlisted(freshness, { reason: 'other' }),
    kept({ ...freshness, reason: 'other' }),
  ],
  ['no detail', 'complete', undefined, NO_DETAIL],
  ['a model detail', 'complete', model, NO_DETAIL],
  ['an assessment detail', 'complete', assessment, REFUSED],
  ['a freshness detail', 'complete', freshness, NO_DETAIL],
  ['a detail of no known owner', 'complete', unlisted(model, { owner: 'other' }), NO_DETAIL],
])('given %s, ends %s as the sink rules say', (_name, end, detail, expected) => {
  expect(sinkDiagnostics(end, detail && { detail })).toEqual(expected);
});

test.each([
  ['model-unavailable', model],
  ['assessment', assessment],
  ['freshness', freshness],
] as const)('copies only known fields when the owner is %s', (end, detail) => {
  const given = { ...detail, extra: 'sentinel' };
  expect(sinkDiagnostics(end, { detail: given })?.diagnostics).toEqual({ detail });
});

test('copies known fields only, and freezes every level', () => {
  const given = {
    detail: { ...freshness, extra: 'sentinel' },
    analysisTiming: { ...timing, extra: 'sentinel' },
    extra: 'sentinel',
  };
  const diagnostics = sinkDiagnostics('freshness', given)?.diagnostics;
  expect(diagnostics).toEqual({ detail: freshness, analysisTiming: timing });
  expect(diagnostics?.detail).not.toBe(given.detail);
  for (const part of [
    diagnostics,
    diagnostics?.detail,
    diagnostics?.analysisTiming,
    diagnostics?.analysisTiming?.callDurationsMs,
    diagnostics?.analysisTiming?.callOutcomes,
  ])
    expect(Object.isFrozen(part)).toBe(true);
});

test('drops malformed timing and narrows an unlisted call outcome', () => {
  const record = (over: object) =>
    sinkDiagnostics('complete', { analysisTiming: { ...timing, ...over } as AnalysisTiming });
  expect(record({ callDurationsMs: [-1] })).toEqual(NO_DETAIL);
  expect(record({ callOutcomes: ['RAW'] })?.diagnostics?.analysisTiming?.callOutcomes).toEqual([
    'unknown',
  ]);
});

/** Takes a value of exactly `T`, so a case that must not compile fails on its own line. */
const typed = <T>(value: T) => value;
type Trace<P extends EndPoint = EndPoint> = { [K in P]: EndedAt<K> & TraceDiagnosticsAt<K> }[P];

test('ties each detail to where the review ended, at compile time', () => {
  typed<DiagnosticsAt<'assessment'>>({ diagnostics: { detail: assessment } });
  // @ts-expect-error -- its reason is required
  typed<DiagnosticsAt<'assessment'>>({ diagnostics: {} });
  // @ts-expect-error -- so is the record that holds it
  typed<DiagnosticsAt<'assessment'>>({});
  // @ts-expect-error -- another owner's detail
  typed<DiagnosticsAt<'assessment'>>({ diagnostics: { detail: freshness } });
  typed<DiagnosticsAt<'complete'>>({ diagnostics: { analysisTiming: timing } });
  // @ts-expect-error -- no owner belongs to `complete`
  typed<DiagnosticsAt<'complete'>>({ diagnostics: { detail: model } });

  typed<DiagnosticsOf<'internal-failure'>>({});
  typed<DiagnosticsOf<'internal-failure'>>({ diagnostics: { detail: freshness } });
  // @ts-expect-error -- a model reason belongs to no stage
  typed<DiagnosticsOf<'internal-failure'>>({ diagnostics: { detail: model } });
  // @ts-expect-error -- its reason is required
  typed<DiagnosticsOf<'model-unavailable'>>({});

  typed<Trace>({
    kind: 'internal-failure',
    stage: 'assessment',
    diagnostics: { detail: assessment },
  });
  // @ts-expect-error -- its reason is required
  typed<Trace>({ kind: 'internal-failure', stage: 'assessment' });
  typed<Trace>({ kind: 'internal-failure', stage: 'freshness' });
  // @ts-expect-error -- another owner's detail
  typed<Trace>({ kind: 'internal-failure', stage: 'freshness', diagnostics: { detail: model } });

  // The shape the assessment result takes: timing is required once a review was assessed.
  type Assessed =
    | (Readonly<{ kind: 'complete' }> &
        DiagnosticsAt<'complete'> &
        Readonly<{ diagnostics: Required<Pick<Diagnostics, 'analysisTiming'>> }>)
    | (Readonly<{ kind: 'internal-failure' }> & DiagnosticsAt<'assessment'>);
  typed<Assessed>({ kind: 'complete', diagnostics: { analysisTiming: timing } });
  // @ts-expect-error -- its timing is required
  typed<Assessed>({ kind: 'complete', diagnostics: {} });
  // @ts-expect-error -- its reason is required
  typed<Assessed>({ kind: 'internal-failure' });
});
