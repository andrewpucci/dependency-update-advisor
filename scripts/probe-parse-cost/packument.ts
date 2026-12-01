/**
 * `npm run probe:parse-cost -- packument` (#480): the parser tokens the npm publish-time reader
 * spends per decoded byte of a full packument; the lowest is the rate
 * limit:npm.packumentMinTokensPerByte records.
 *
 * It reads each packument in PACKUMENTS from the public npm registry as the reader does
 * (src/evidence/npm-publish-times.ts): a GET of `https://registry.npmjs.org/<name>` with
 * `accept: application/json`, the decoded body sliced at `packetLimits().textBytes` (limit:packet.textBytes) and streamed
 * through the stream-json parser with the reader's options, one work unit per token. It prints one
 * line per packument, by its position in the list, with its decoded bytes and tokens, and then the
 * fixture line (tests/probe-parse-cost/fixtures/packument.json) with the lowest rate,
 * rounded down. It prints
 * no name or URL. It reads live registry documents, which grow with every release and which
 * nothing pins, so each run re-measures the rate against the documents as they are then rather
 * than reproducing an earlier one. It measures whole documents, as the reader parses them: its
 * per-response cap is its byte share (#480), so it reads each document up to the share.
 */
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type * as Core from './core.js';
import type * as Format from '../../src/format.js';
import type * as Limits from '../../src/limits.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
// Loaded by path, not by a static import, so Node can run this file directly (see check.ts).
const core = (await import(
  pathToFileURL(join(ROOT, 'scripts/probe-parse-cost/core.ts')).href
)) as typeof Core;
const { HTTP_STATUS, ISO_DATE_TIME } = (await import(
  pathToFileURL(join(ROOT, 'src/format.ts')).href
)) as typeof Format;
const { limit } = (await import(pathToFileURL(join(ROOT, 'src/limits.ts')).href)) as typeof Limits;
const { default: parser } = (await import('stream-json/parser.js')) as {
  default: { asStream: (options: Record<string, boolean>) => NodeJS.ReadWriteStream };
};

/**
 * The packuments read, fixed so a re-run reads the same set: widely used packages, packages with
 * long release histories (the largest packuments), and small single-purpose ones. Public registry
 * names only; the probe's output names none of them.
 */
export const PACKUMENTS = Object.freeze([
  // Widely used.
  'react',
  'lodash',
  'express',
  'axios',
  'chalk',
  'commander',
  'debug',
  'semver',
  'uuid',
  'tslib',
  'rxjs',
  'ws',
  'moment',
  'vue',
  'jest',
  // Long release histories.
  'typescript',
  '@types/node',
  'next',
  'webpack',
  'eslint',
  'aws-sdk',
  '@babel/core',
  'electron',
  '@angular/core',
  'esbuild',
  // Small.
  'left-pad',
  'is-number',
  'isarray',
  'ms',
  'inherits',
]);

/**
 * The registry's response for one packument, requested as the publish-time reader requests it: a
 * GET of `https://registry.npmjs.org/<name>` with `accept: application/json`. Shared with the
 * `publish-times` mode, which saves the bytes (run.ts).
 */
async function packumentResponse(name: string): Promise<Response & { body: ReadableStream }> {
  const response = await fetch('https://registry.npmjs.org/' + encodeURIComponent(name), {
    headers: { accept: 'application/json' },
  });
  if (response.status !== HTTP_STATUS.ok || !response.body)
    throw new Error(`status ${response.status}`);
  return response as Response & { body: ReadableStream };
}

/** One packument's bytes, as the registry sent them. */
export async function packumentBytes(name: string): Promise<Uint8Array> {
  return new Uint8Array(await (await packumentResponse(name)).arrayBuffer());
}

/** The decoded bytes and tokens of one packument, read the way the publish-time reader reads it. */
async function read(name: string): Promise<Core.PackumentPoint> {
  const body = (await packumentResponse(name)).body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  // The reader's slice, packetLimits().textBytes, is this register value.
  const slice = limit('packet.textBytes');
  let bytes = 0;
  let tokens = 0;
  async function* chunks() {
    for (;;) {
      const part = await body.read();
      if (part.done) break;
      bytes += part.value.byteLength;
      for (let i = 0; i < part.value.length; i += slice)
        yield decoder.decode(part.value.subarray(i, i + slice), { stream: true });
    }
    yield decoder.decode();
  }
  await pipeline(
    Readable.from(chunks()),
    parser.asStream({ packValues: false, streamValues: true, jsonStreaming: false }),
    async (stream: AsyncIterable<unknown>) => {
      for await (const _token of stream) tokens += 1;
    },
  );
  return { bytes, tokens };
}

export async function packumentProbe(): Promise<void> {
  const points: Core.PackumentPoint[] = [];
  for (const [index, name] of PACKUMENTS.entries()) {
    const point = await read(name);
    points.push(point);
    console.log(
      JSON.stringify({ packument: index + 1, ...point, tokensPerByte: point.tokens / point.bytes }),
    );
  }
  console.log(
    JSON.stringify({
      node: process.version,
      measured: new Date().toISOString().slice(ISO_DATE_TIME.year[0], ISO_DATE_TIME.day[1]),
      minTokensPerByte: core.packumentMinTokensPerByte(points),
      points,
    }),
  );
}
