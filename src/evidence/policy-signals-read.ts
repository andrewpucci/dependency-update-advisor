import { packetLimits, type EvidenceReason } from '../schema.js';
import { advisoryCheck, AdvisoryFailure, copyAdvisoryData, advisoryText } from './advisory-read.js';
import { isPlainObject, freeze } from './common.js';
import type { PublishTimeLimits } from './npm-publish-times.js';
import {
  boundedGet,
  boundedLimits,
  BoundedClock,
  type BoundedDependencies,
} from './bounded-request.js';
import { HTTP_STATUS } from '../format.js';

export type MetadataQuery = {
  kind: 'pypi' | 'pypi-provenance';
  name: string;
  version: string;
  source: { kind: 'registry'; identity: string };
  filename?: string;
};
export type MetadataRead =
  | { kind: 'data'; url: string; data: Readonly<Record<string, unknown>> }
  | { kind: 'absent'; url: string }
  | { kind: 'unavailable'; reason: EvidenceReason };
export type PolicyMetadataReader = {
  limits: PublishTimeLimits;
  read: (value: unknown) => Promise<MetadataRead>;
  spend: (amount: number) => void;
  close: () => void;
};
export function metadataUrl(value: unknown): { query: MetadataQuery; url: string } {
  advisoryCheck(isPlainObject(value) && isPlainObject(value.source), 'unsupported');
  advisoryCheck(
    ['pypi', 'pypi-provenance'].includes(String(value.kind)) &&
      advisoryText(value.name) &&
      /^[a-z\d]+(?:-[a-z\d]+)*$/u.test(value.name) &&
      advisoryText(value.version) &&
      value.version !== '.' &&
      value.version !== '..' &&
      !/[\s/@,<>=~^*|]/u.test(value.version),
    'unsupported',
  );
  advisoryCheck(
    value.source.kind === 'registry' && typeof value.source.identity === 'string',
    'unsupported',
  );
  const origin = new URL(value.source.identity);
  advisoryCheck(
    origin.origin === 'https://pypi.org' &&
      ['/simple', '/simple/'].includes(origin.pathname) &&
      !origin.username &&
      !origin.password &&
      !origin.search &&
      !origin.hash,
    'unsupported',
  );
  const name = encodeURIComponent(value.name),
    version = encodeURIComponent(value.version);
  if (value.kind === 'pypi-provenance')
    advisoryCheck(
      advisoryText(value.filename) &&
        value.filename !== '.' &&
        value.filename !== '..' &&
        !/[/\\?#\s]/u.test(value.filename),
      'unsupported',
    );
  const query = {
    kind: value.kind,
    name: value.name,
    version: value.version,
    source: { kind: 'registry', identity: value.source.identity },
    ...(value.kind === 'pypi-provenance' ? { filename: value.filename } : {}),
  } as MetadataQuery;
  return {
    query,
    url:
      query.kind === 'pypi'
        ? `https://pypi.org/pypi/${name}/${version}/json`
        : `https://pypi.org/integrity/${name}/${version}/${encodeURIComponent(query.filename!)}/provenance`,
  };
}
function httpReason(response: Response): EvidenceReason {
  if (
    response.status === HTTP_STATUS.tooManyRequests ||
    (response.status === HTTP_STATUS.forbidden &&
      (response.headers.has('retry-after') ||
        response.headers.get('x-ratelimit-remaining') === '0'))
  )
    return 'rate_limit';
  if (response.status === HTTP_STATUS.unauthorized || response.status === HTTP_STATUS.forbidden)
    return 'permission';
  if (response.status === HTTP_STATUS.notFound) return 'missing';
  return response.status >= HTTP_STATUS.redirectMin && response.status < HTTP_STATUS.clientErrorMin
    ? 'unsupported'
    : 'unknown';
}
function boundedDescription(value: unknown) {
  if (typeof value !== 'string') return value;
  const clean = value.replace(/[\p{Cc}\p{Cs}]/gu, (point) =>
    ['\t', '\n', '\r'].includes(point) ? point : ' ',
  );
  let description = '',
    bytes = 0;
  for (const point of clean) {
    const next = Buffer.byteLength(point);
    if (bytes + next > packetLimits().textBytes) break;
    description += point;
    bytes += next;
  }
  return description;
}
function releaseProjection(data: Record<string, unknown>) {
  const info = data.info;
  advisoryCheck(isPlainObject(info));
  const releaseInfo = info as Record<string, unknown>;
  const retainedInfo = Object.fromEntries(
    ['name', 'version', 'description', 'yanked', 'yanked_reason', 'license_expression', 'license']
      .filter((key) => Object.hasOwn(releaseInfo, key))
      .map((key) => [
        key,
        key === 'description' ? boundedDescription(releaseInfo[key]) : releaseInfo[key],
      ]),
  );
  const repository = releaseInfo.repository;
  if (typeof repository === 'string') retainedInfo.repository = repository;
  else if (isPlainObject(repository))
    retainedInfo.repository = Object.fromEntries(
      ['url', 'directory']
        .filter((key) => Object.hasOwn(repository, key))
        .map((key) => [key, repository[key]]),
    );
  if (isPlainObject(releaseInfo.project_urls)) {
    const projectUrls = Object.fromEntries(
      Object.entries(releaseInfo.project_urls).filter(([key]) =>
        ['source', 'source code', 'repository'].includes(key.toLowerCase()),
      ),
    );
    if (Object.keys(projectUrls).length) retainedInfo.project_urls = projectUrls;
  }
  const urls = Array.isArray(data.urls)
    ? data.urls.map((entry) => {
        if (!isPlainObject(entry)) return entry;
        const retained = Object.fromEntries(
          ['filename', 'upload_time_iso_8601', 'yanked', 'yanked_reason']
            .filter((key) => Object.hasOwn(entry, key))
            .map((key) => [key, entry[key]]),
        );
        const digests = entry.digests;
        if (isPlainObject(digests))
          retained.digests = Object.fromEntries(
            ['sha256']
              .filter((key) => Object.hasOwn(digests, key))
              .map((key) => [key, digests[key]]),
          );
        return retained;
      })
    : data.urls;
  return Object.freeze({
    info: retainedInfo,
    ...(urls === undefined ? {} : { urls }),
  });
}
class MetadataReader {
  private requests = 0;
  private bytes = 0;
  private work = { entries: 0 };
  private operations = 0;
  private retained = 0;
  private readonly clock: BoundedClock;
  private active: (() => void) | null = null;
  private stopped: EvidenceReason | null = null;
  private busy = false;
  private generation = 0;
  private cache = new Map<string, MetadataRead>();
  private pending = new Map<string, Promise<MetadataRead>>();
  constructor(
    readonly limits: PublishTimeLimits,
    private deps: BoundedDependencies,
  ) {
    this.clock = new BoundedClock(limits.totalTimeoutMs, deps);
  }
  close() {
    this.stopped = 'unknown';
    this.generation++;
    this.active?.();
    this.cache.clear();
    this.pending.clear();
    this.retained = 0;
  }
  private remaining() {
    return this.clock.remaining(this.stopped);
  }
  spend(amount: number) {
    advisoryCheck(Number.isSafeInteger(amount) && amount >= 0);
    this.operations += amount;
    advisoryCheck(this.operations <= this.limits.maxWork, 'budget');
    this.remaining();
  }
  private async body(response: Response, aborted: Promise<never>, cached: boolean) {
    advisoryCheck(response.body);
    const stream = response.body.getReader(),
      chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const part = await Promise.race([stream.read(), aborted]);
        if (part.done) break;
        size += part.value.byteLength;
        if (!cached) this.bytes += part.value.byteLength;
        advisoryCheck(
          size <= this.limits.maxResponseBytes &&
            (cached || this.bytes <= this.limits.maxTotalBytes),
          'budget',
        );
        this.spend(1);
        chunks.push(part.value);
      }
      return Buffer.concat(chunks, size);
    } finally {
      void stream.cancel().catch(() => {});
      stream.releaseLock();
    }
  }
  private async fetch(query: MetadataQuery, url: string): Promise<MetadataRead> {
    const request = {
      url,
      accept: query.kind === 'pypi' ? 'application/json' : 'application/vnd.pypi.integrity.v1+json',
      timeoutMs: Math.min(this.remaining(), this.limits.requestTimeoutMs),
      charge: () => advisoryCheck(++this.requests <= this.limits.maxRequests, 'budget'),
    };
    return boundedGet(
      this.deps,
      request,
      (cancel) => {
        this.active = cancel;
      },
      async (response, aborted, cached) => {
        advisoryCheck(
          !response.redirected && (!response.url || response.url === url),
          'unsupported',
        );
        if (response.status === HTTP_STATUS.notFound && query.kind === 'pypi-provenance')
          return { kind: 'absent', url };
        if (response.status !== HTTP_STATUS.ok) {
          const reason = httpReason(response);
          if (reason === 'rate_limit') this.stopped = reason;
          throw new AdvisoryFailure(reason);
        }
        advisoryCheck(
          /^application\/(?:[\w.+-]*\+)?json(?:\s*;|$)/iu.test(
            response.headers.get('content-type') ?? '',
          ),
          'unsupported',
        );
        const bytes = await this.body(response, aborted, cached);
        let parsed: unknown;
        try {
          parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
        } catch {
          throw new AdvisoryFailure('malformed');
        }
        const previousEntries = this.work.entries;
        const data = copyAdvisoryData(
          parsed,
          {
            ...this.limits,
            maxPages: this.limits.maxRequests,
            maxFindings: packetLimits().findings,
          },
          this.work,
        );
        this.spend(this.work.entries - previousEntries);
        advisoryCheck(isPlainObject(data));
        if (query.kind === 'pypi')
          advisoryCheck(
            isPlainObject(data.info) &&
              typeof data.info.name === 'string' &&
              data.info.name.toLowerCase().replace(/[-_.]+/gu, '-') === query.name &&
              data.info.version === query.version,
            'conflict',
          );
        return freeze({
          kind: 'data',
          url,
          data: query.kind === 'pypi' ? releaseProjection(data) : data,
        });
      },
    );
  }
  async read(value: unknown): Promise<MetadataRead> {
    try {
      this.remaining();
      const { query, url } = metadataUrl(value);
      const old = this.cache.get(url);
      if (old) return old;
      const inFlight = this.pending.get(url);
      if (inFlight) return await inFlight;
      if (this.busy) return { kind: 'unavailable', reason: 'conflict' };
      this.busy = true;
      const pending = this.readFresh(query, url, this.generation);
      this.pending.set(url, pending);
      try {
        return await pending;
      } finally {
        this.pending.delete(url);
        this.busy = false;
      }
    } catch (error) {
      return {
        kind: 'unavailable',
        reason: error instanceof AdvisoryFailure ? error.reason : 'unsupported',
      };
    }
  }
  private async readFresh(
    query: MetadataQuery,
    url: string,
    generation: number,
  ): Promise<MetadataRead> {
    try {
      const result = await this.fetch(query, url);
      advisoryCheck(generation === this.generation, 'unknown');
      const size = Buffer.byteLength(url) + Buffer.byteLength(JSON.stringify(result));
      advisoryCheck(this.retained + size <= this.limits.maxRetainedBytes, 'budget');
      this.retained += size;
      this.cache.set(url, result);
      return result;
    } catch (error) {
      return {
        kind: 'unavailable',
        reason: error instanceof AdvisoryFailure ? error.reason : 'unknown',
      };
    }
  }
}
export function createPolicySignalReader(
  value: unknown,
  dependencies: BoundedDependencies,
): ({ kind: 'ready' } & PolicyMetadataReader) | { kind: 'invalid' } {
  try {
    const limits = boundedLimits(value),
      reader = new MetadataReader(limits, dependencies);
    return Object.freeze({
      kind: 'ready',
      limits: freeze(limits),
      read: (v: unknown) => reader.read(v),
      spend: (n: number) => reader.spend(n),
      close: () => reader.close(),
    });
  } catch {
    return { kind: 'invalid' };
  }
}
