/**
 * Validates the floor packets (floorPacket in src/limits.ts) at a change count under T4, for the
 * packet floor test at the change maximum (src/schema.test.ts). Usage: floor.ts <changes>, run
 * with the hooks in register.mjs and HEAP_LIMIT_OVERRIDES=packet.changes=<changes>, so T4 checks
 * the packet against the register at that setting. Prints each shape's serialized bytes, or null
 * when T4 rejects it.
 */
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type * as Limits from '../../src/limits.js';
import type * as Schema from '../../src/schema.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
// Loaded by path, not by a static import, so Node can run this file directly (see check.ts).
const load = async <T>(file: string): Promise<T> =>
  (await import(pathToFileURL(join(ROOT, file)).href)) as T;
const { FLOOR_SHAPES, floorPacket, limit } = await load<typeof Limits>('src/limits.ts');
const { validateReviewPacket } = await load<typeof Schema>('src/schema.ts');

const changes = Number(process.argv[2]);
const caps = {
  listEntries: limit('packet.listEntries'),
  idCodeUnits: limit('packet.idCodeUnits'),
  identityBytes: limit('packet.identityBytes'),
};
const bytes = Object.fromEntries(
  FLOOR_SHAPES.map((shape) => {
    const floor = floorPacket(changes, caps, shape);
    const result = validateReviewPacket(floor.packet, floor.expected);
    return [shape, result.ok ? Buffer.byteLength(JSON.stringify(result.packet)) : null];
  }),
);
console.log(
  JSON.stringify({
    changes: limit('packet.changes'),
    floorBytes: limit('packet.floorBytes'),
    packetBytes: limit('packet.bytes'),
    bytes,
  }),
);
