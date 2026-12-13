import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { types } from 'node:util';
import parser, { type Token } from 'stream-json/parser.js';
import { packetLimits, type EvidenceReason } from '../schema.js';
import { advisoryCheck, AdvisoryFailure, advisoryText } from './advisory-read.js';
import { freeze, isPlainObject } from './common.js';
import {
  boundedGet,
  boundedLimits,
  BoundedClock,
  type BoundedDependencies,
  type BoundedLimits,
} from './bounded-request.js';
import { HTTP_STATUS, ISO_DATE_TIME } from '../format.js';
import { limit, WORK_SUB_UNITS } from '../limits.js';

/**
 * The reader's charge against limit:research.maxWork (the Publish-Time Token Charge Amendment,
 * #523, H1 and H2): a read, a parser token and a decoded byte, each in whole sub-units, `workScale`
 * of them to a research work unit, so a fractional charge is exact and no floating-point product is
 * formed while the reader runs.
 */
export type PublishTimeCharge = {
  workScale: number;
  readWork: number;
  tokenWork: number;
  byteWork: number;
};
/** The shared bounded limits, whose `maxWork` stays in work units, and the charge. */
export type PublishTimeLimits = BoundedLimits & PublishTimeCharge;
const CHARGE_KEYS = ['workScale', 'readWork', 'tokenWork', 'byteWork'] as const;
/** The register's charge (#523, H12); research passes it to the reader with its share. */
export function publishTimeCharge(): PublishTimeCharge {
  return {
    workScale: WORK_SUB_UNITS,
    readWork: limit('npm.publishTimeReadWork'),
    tokenWork: limit('npm.publishTimeTokenWork'),
    byteWork: limit('npm.publishTimeByteWork'),
  };
}
/**
 * The shared bounded limits and the charge, each a positive safe integer, with the work cap and the
 * least a read can spend still safe integers in sub-units; anything else leaves the reader invalid.
 */
function publishTimeLimits(value: unknown): PublishTimeLimits {
  const bounded = boundedLimits(value);
  advisoryCheck(isPlainObject(value));
  advisoryCheck(CHARGE_KEYS.every((k) => Number.isSafeInteger(value[k]) && Number(value[k]) > 0));
  const charge = Object.fromEntries(CHARGE_KEYS.map((k) => [k, value[k]])) as PublishTimeCharge;
  advisoryCheck(
    Number.isSafeInteger(bounded.maxWork * charge.workScale) &&
      Number.isSafeInteger(charge.readWork + charge.tokenWork + charge.byteWork),
  );
  return { ...bounded, ...charge };
}
type Target = {
  name: string;
  versions: string[];
  source: { kind: 'registry'; identity: string };
  evaluationTime: number;
};
export type NpmTimesResult =
  | {
      kind: 'times';
      url: string;
      times: Readonly<Record<string, number>>;
      reasons: Readonly<Record<string, EvidenceReason>>;
    }
  | { kind: 'unavailable'; reason: EvidenceReason };
export type NpmPublishTimeReader = {
  limits: PublishTimeLimits;
  read: (value: unknown) => Promise<NpmTimesResult>;
  close: () => void;
};
function target(value: unknown): Target {
  advisoryCheck(isPlainObject(value) && isPlainObject(value.source), 'unsupported');
  const v = value,
    source = v.source as Record<string, unknown>;
  advisoryCheck(
    advisoryText(v.name) && /^(?:@[a-z\d][a-z\d._-]*\/)?[a-z\d][a-z\d._-]*$/iu.test(v.name),
    'unsupported',
  );
  advisoryCheck(source.kind === 'registry' && typeof source.identity === 'string', 'unsupported');
  const origin = new URL(source.identity);
  advisoryCheck(
    origin.origin === 'https://registry.npmjs.org' &&
      !origin.username &&
      !origin.password &&
      !origin.search &&
      !origin.hash,
    'unsupported',
  );
  advisoryCheck(
    Array.isArray(v.versions) &&
      !types.isProxy(v.versions) &&
      Object.getPrototypeOf(v.versions) === Array.prototype &&
      v.versions.length > 0 &&
      v.versions.length <= 2,
    'unsupported',
  );
  advisoryCheck(
    Reflect.ownKeys(v.versions).every(
      (k) =>
        typeof k === 'string' &&
        (k === 'length' || /^(?:0|[1-9]\d*)$/u.test(k)) &&
        'value' in Object.getOwnPropertyDescriptor(v.versions, k)!,
    ),
    'unsupported',
  );
  advisoryCheck(
    v.versions.every((x) => advisoryText(x) && !/[/\s@,]/u.test(x)),
    'unsupported',
  );
  advisoryCheck(Number.isSafeInteger(v.evaluationTime) && Number(v.evaluationTime) >= 0);
  return {
    name: v.name,
    versions: [...new Set(v.versions)] as string[],
    source: { kind: 'registry', identity: String(source.identity) },
    evaluationTime: Number(v.evaluationTime),
  };
}
export function publishTimestamp(value: unknown, evaluationTime: number): number | null {
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/u.test(value)
  )
    return null;
  const year = Number(value.slice(...ISO_DATE_TIME.year)),
    month = Number(value.slice(...ISO_DATE_TIME.month)),
    day = Number(value.slice(...ISO_DATE_TIME.day));
  if (
    month < 1 ||
    month > ISO_DATE_TIME.maxMonth ||
    day < 1 ||
    day > new Date(Date.UTC(year, month, 0)).getUTCDate() ||
    Number(value.slice(...ISO_DATE_TIME.hour)) > ISO_DATE_TIME.maxHour ||
    Number(value.slice(...ISO_DATE_TIME.minute)) > ISO_DATE_TIME.maxMinute ||
    Number(value.slice(...ISO_DATE_TIME.second)) > ISO_DATE_TIME.maxSecond
  )
    return null;
  const time = Date.parse(value);
  return Number.isSafeInteger(time) && time >= 0 && time <= evaluationTime ? time : null;
}
function extractor(t: Target, limits: PublishTimeLimits, spend: () => void) {
  const frames: { kind: 'object' | 'array'; key: string | null }[] = [],
    times: Record<string, number> = {},
    reasons: Record<string, EvidenceReason> = {};
  const seen = new Set<string>();
  let text = '',
    collectingKey = false,
    capture: string | null = null,
    nameSeen = false,
    timeSeen = false;
  // Long enough to recognize the `name` and `time` keys and every version key.
  const keyLimit = Math.max('name'.length, 'time'.length, ...t.versions.map((v) => v.length));
  function selected() {
    const f = frames.at(-1);
    return frames.length === 2 &&
      timeSeen &&
      frames[0].key === 'time' &&
      f?.kind === 'object' &&
      f.key &&
      t.versions.includes(f.key)
      ? f.key
      : null;
  }
  function beginValue(kind: string) {
    const f = frames.at(-1);
    if (frames.length === 1 && f?.key === 'time') {
      advisoryCheck(kind === 'object');
      advisoryCheck(!timeSeen, 'conflict');
      timeSeen = true;
    }
    if (frames.length === 1 && f?.key === 'name') {
      advisoryCheck(kind === 'string');
      advisoryCheck(!nameSeen, 'conflict');
      nameSeen = true;
      return 'name';
    }
    const version = selected();
    if (version) {
      advisoryCheck(!seen.has(version), 'conflict');
      seen.add(version);
      if (kind !== 'string') reasons[version] = 'malformed';
      return kind === 'string' ? version : null;
    }
    return null;
  }
  function appendText(value: string) {
    if (collectingKey) {
      if (text.length <= keyLimit) text = (text + value).slice(0, keyLimit + 1);
    } else if (capture) {
      text += value;
      advisoryCheck(Buffer.byteLength(text) <= packetLimits().identityBytes, 'budget');
    }
  }
  function finishString() {
    if (capture === 'name') advisoryCheck(text === t.name, 'conflict');
    else if (capture) {
      const time = publishTimestamp(text, t.evaluationTime);
      if (time === null)
        reasons[capture] =
          Number.isFinite(Date.parse(text)) && Date.parse(text) > t.evaluationTime
            ? 'conflict'
            : 'malformed';
      else times[capture] = time;
    }
    capture = null;
  }
  function accept(token: Token) {
    spend();
    switch (token.name) {
      case 'startObject':
      case 'startArray': {
        beginValue(token.name === 'startObject' ? 'object' : 'array');
        advisoryCheck(frames.length || token.name === 'startObject');
        frames.push({ kind: token.name === 'startObject' ? 'object' : 'array', key: null });
        advisoryCheck(frames.length <= limits.maxJsonDepth, 'budget');
        break;
      }
      case 'endObject':
      case 'endArray':
        frames.pop();
        break;
      case 'startKey':
        collectingKey = true;
        text = '';
        break;
      case 'endKey':
        frames.at(-1)!.key = text.length <= keyLimit ? text : null;
        collectingKey = false;
        break;
      case 'startString':
        capture = beginValue('string');
        text = '';
        break;
      case 'stringChunk':
        appendText(token.value);
        break;
      case 'endString':
        finishString();
        break;
      case 'startNumber':
      case 'trueValue':
      case 'falseValue':
      case 'nullValue':
        beginValue('other');
        break;
    }
  }
  return {
    accept,
    finish() {
      advisoryCheck(nameSeen && timeSeen, 'missing');
      for (const v of t.versions) if (times[v] === undefined && !reasons[v]) reasons[v] = 'missing';
      advisoryCheck(
        Object.keys(times).length + Object.keys(reasons).length <= limits.maxJsonEntries,
        'budget',
      );
      return { times, reasons };
    },
  };
}
function validateResponse(response: Response, url: string) {
  advisoryCheck(!response.redirected && (!response.url || response.url === url), 'unsupported');
  if (response.status === HTTP_STATUS.tooManyRequests) throw new AdvisoryFailure('rate_limit');
  if (response.status !== HTTP_STATUS.ok)
    throw new AdvisoryFailure(
      response.status === HTTP_STATUS.notFound
        ? 'missing'
        : response.status === HTTP_STATUS.unauthorized || response.status === HTTP_STATUS.forbidden
          ? 'permission'
          : response.status >= HTTP_STATUS.redirectMin &&
              response.status < HTTP_STATUS.clientErrorMin
            ? 'unsupported'
            : 'unknown',
    );
  advisoryCheck(
    /^application\/json(?:\s*;|$)/iu.test(response.headers.get('content-type') ?? ''),
    'unsupported',
  );
}
class TimeReader {
  private requests = 0;
  private bytes = 0;
  /** Work spent, in sub-units; it never passes `cap` (#523, H1). */
  private work = 0;
  /** limit:research.maxWork in sub-units. */
  private readonly cap: number;
  /** The least a read can spend and still parse a token: its read, one token and one byte (H3). */
  private readonly least: number;
  private readonly clock: BoundedClock;
  private stopped = false;
  private busy = false;
  private active: (() => void) | null = null;
  private retained = 0;
  private cache = new Map<string, NpmTimesResult>();
  constructor(
    readonly limits: PublishTimeLimits,
    private deps: BoundedDependencies,
  ) {
    this.clock = new BoundedClock(limits.totalTimeoutMs, deps);
    this.cap = limits.maxWork * limits.workScale;
    this.least = limits.readWork + limits.tokenWork + limits.byteWork;
  }
  close() {
    this.stopped = true;
    this.active?.();
  }
  private remaining() {
    return this.clock.remaining(this.stopped ? 'unknown' : null);
  }
  /**
   * Adds `amount` sub-units of work, or stops with budget and adds nothing, so the total never
   * passes the cap. Compared against what is left, so no sum past the cap is formed.
   */
  private charge(amount: number) {
    advisoryCheck(Number.isSafeInteger(amount) && amount <= this.cap - this.work, 'budget');
    this.work += amount;
  }
  /** Each parser token, as the reader accepts it. */
  private spend = () => {
    this.charge(this.limits.tokenWork);
    this.remaining();
  };
  private async fetch(t: Target): Promise<NpmTimesResult> {
    const timeoutMs = Math.min(this.remaining(), this.limits.requestTimeoutMs);
    const url = 'https://registry.npmjs.org/' + encodeURIComponent(t.name);
    return boundedGet(
      this.deps,
      {
        url,
        accept: 'application/json',
        timeoutMs,
        // A lookup is sent only while its read charge, one token and one byte still fit the work
        // cap, and some of the byte share and a request are left; otherwise it could parse nothing,
        // so it is refused unsent (#512, #523 H3). The work and byte checks run before the request
        // counts. A sent request is charged its read, whatever the response. A cache hit skips this
        // charge and is charged its read when it is parsed.
        charge: () => {
          advisoryCheck(
            this.least <= this.cap - this.work &&
              this.bytes < this.limits.maxTotalBytes &&
              ++this.requests <= this.limits.maxRequests,
            'budget',
          );
          this.work += this.limits.readWork;
        },
      },
      (cancel) => {
        this.active = cancel;
      },
      async (response, aborted, cached) => {
        if (cached) this.charge(this.limits.readWork);
        validateResponse(response, url);
        advisoryCheck(response.body);
        const stream = response.body.getReader(),
          decoder = new TextDecoder('utf-8', { fatal: true });
        let size = 0;
        const state = extractor(t, this.limits, this.spend);
        // Each chunk's bytes are charged as it arrives, before any of its tokens is parsed: to the
        // response cap and the share (a cache hit's to neither total share), and to the work.
        const debitBytes = (count: number) => {
          size += count;
          if (!cached) this.bytes += count;
          advisoryCheck(
            size <= this.limits.maxResponseBytes &&
              (cached || this.bytes <= this.limits.maxTotalBytes),
            'budget',
          );
          this.charge(count * this.limits.byteWork);
          this.remaining();
        };
        async function* chunks() {
          try {
            for (;;) {
              const part = await Promise.race([
                stream.read().catch(() => {
                  throw new AdvisoryFailure('unknown');
                }),
                aborted,
              ]);
              if (part.done) break;
              debitBytes(part.value.byteLength);
              for (let i = 0; i < part.value.length; i += packetLimits().textBytes)
                yield decoder.decode(part.value.subarray(i, i + packetLimits().textBytes), {
                  stream: true,
                });
            }
            yield decoder.decode();
          } finally {
            void stream.cancel().catch(() => {});
            stream.releaseLock();
          }
        }
        try {
          await pipeline(
            Readable.from(chunks()),
            parser.asStream({ packValues: false, streamValues: true, jsonStreaming: false }),
            // Each token is accepted synchronously: awaiting every token was most of the read's CPU.
            new Writable({
              objectMode: true,
              write(token: Token, _encoding, done) {
                try {
                  state.accept(token);
                } catch (error) {
                  done(error instanceof Error ? error : new AdvisoryFailure('malformed'));
                  return;
                }
                done();
              },
            }),
          );
        } catch (error) {
          throw error instanceof AdvisoryFailure ? error : new AdvisoryFailure('malformed');
        }
        const result = { kind: 'times' as const, url, ...state.finish() };
        advisoryCheck(
          Buffer.byteLength(JSON.stringify(result)) <= this.limits.maxRetainedBytes,
          'budget',
        );
        return freeze(result);
      },
    );
  }
  async read(value: unknown): Promise<NpmTimesResult> {
    if (this.busy) return { kind: 'unavailable', reason: 'conflict' };
    this.busy = true;
    try {
      this.remaining();
      const t = target(value),
        key = JSON.stringify(t);
      const cached = this.cache.get(key);
      if (cached) return cached;
      let result: NpmTimesResult;
      try {
        result = await this.fetch(t);
      } catch (error) {
        result = {
          kind: 'unavailable',
          reason: error instanceof AdvisoryFailure ? error.reason : 'unknown',
        };
      }
      const retained = Buffer.byteLength(key) + Buffer.byteLength(JSON.stringify(result));
      advisoryCheck(this.retained + retained <= this.limits.maxRetainedBytes, 'budget');
      this.retained += retained;
      this.cache.set(key, result);
      return result;
    } catch (error) {
      return {
        kind: 'unavailable',
        reason: error instanceof AdvisoryFailure ? error.reason : 'unknown',
      };
    } finally {
      this.busy = false;
    }
  }
}
export function createNpmPublishTimeReader(
  value: unknown,
  dependencies: BoundedDependencies,
): ({ kind: 'ready' } & NpmPublishTimeReader) | { kind: 'invalid' } {
  try {
    const limits = publishTimeLimits(value),
      reader = new TimeReader(limits, dependencies);
    return Object.freeze({
      kind: 'ready',
      limits: freeze(limits),
      read: (v: unknown) => reader.read(v),
      close: () => reader.close(),
    });
  } catch {
    return { kind: 'invalid' };
  }
}
