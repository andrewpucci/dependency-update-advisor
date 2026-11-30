import { types } from 'node:util';
import { limit } from '../limits.js';
import { packetLimits } from '../schema.js';

/** Plain data only: no proxy, foreign prototype, accessor, symbol, or prototype-shaped key. */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (
    !value ||
    typeof value !== 'object' ||
    types.isProxy(value) ||
    Object.getPrototypeOf(value) !== Object.prototype
  )
    return false;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  return Reflect.ownKeys(descriptors).every(
    (k) =>
      typeof k === 'string' &&
      !['__proto__', 'constructor', 'prototype'].includes(k) &&
      'value' in descriptors[k],
  );
}
/** Stricter than D1's transport check: collectors reject every colon, not only a scheme prefix. */
export function isEvidencePath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    Buffer.byteLength(value) <= limit('packet.identityBytes') &&
    !/[\\:\p{Cc}\p{Cs}]/u.test(value) &&
    value.split('/').every((p) => p && p !== '.' && p !== '..')
  );
}
export function byCodeUnit(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0;
}
export function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}
/**
 * Searches for the longest fitting prefix. It relies on fit being monotonic in the prefix length:
 * retained size never grows as changes are dropped, and a packet never grows as more members'
 * optional signals are stripped or their research reverted.
 */
export function longestFittingPrefix<T>(
  length: number,
  prefix: (count: number) => T,
  fits: (value: T) => boolean,
): T | null {
  if (!fits(prefix(0))) return null;
  let low = 0,
    high = length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (fits(prefix(mid))) low = mid;
    else high = mid - 1;
  }
  return prefix(low);
}

/**
 * A page-size retry ladder from a register page size down to 1: each size is the one above divided
 * by its smallest prime factor, so every size divides every larger one. From a power of two this is
 * plain halving.
 */
export function divisorChain(start: number): number[] {
  const sizes = [start];
  for (let size = start; size > 1; sizes.push(size)) {
    let factor = 2;
    while (size % factor !== 0) factor++;
    size /= factor;
  }
  return sizes;
}
const PACKET_FIELDS = new Set(['changes', 'sources', 'findings']);
/**
 * Serialized sizes of a stage's output, each part serialized once: `packet` is what it adds to the
 * review packet (changes, sources, findings), and `retained` is the whole output. Everything else
 * (attempts, lookups, identities, binding) is a diagnostic outside the packet, so it counts only
 * toward retained bytes. Both equal `Buffer.byteLength(JSON.stringify(...))` of the corresponding
 * object.
 */
export function enrichmentBytes(output: object): { packet: number; retained: number } {
  const object = (sizes: number[]) =>
    2 + sizes.reduce((total, size) => total + size, 0) + Math.max(sizes.length - 1, 0);
  const members = Object.entries(output).flatMap(([key, value]) => {
    const json = JSON.stringify(value);
    return json === undefined
      ? []
      : [{ key, size: Buffer.byteLength(JSON.stringify(key)) + 1 + Buffer.byteLength(json) }];
  });
  return {
    packet: object(members.filter((m) => PACKET_FIELDS.has(m.key)).map((m) => m.size)),
    retained: object(members.map((m) => m.size)),
  };
}
/**
 * Whether a stage input's research byte bound is valid: absent, or a positive whole number of
 * bytes no larger than the packet limit.
 */
export function validPacketBytes(value: unknown): boolean {
  return (
    value === undefined ||
    (Number.isSafeInteger(value) && Number(value) > 0 && Number(value) <= packetLimits().bytes)
  );
}
/**
 * The bytes a stage's changes, sources, and findings may take: the input's research byte bound,
 * or the whole packet limit for a caller whose packet holds nothing else.
 */
export function packetBytesOf(input: { packetBytes?: number }): number {
  return input.packetBytes ?? packetLimits().bytes;
}
