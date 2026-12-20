// Module hook for the hold action (hold/main.mjs): inside this repository a `./x.js` import
// resolves to `./x.ts` when that file exists, as the TypeScript sources are written, so the
// action can run src/relaunch.ts from a plain checkout with no build or install.
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const ROOT = new URL('../../', import.meta.url).href;

export async function resolve(specifier, context, next) {
  if (
    specifier.startsWith('.') &&
    specifier.endsWith('.js') &&
    context.parentURL?.startsWith(ROOT)
  ) {
    const ts = new URL(specifier.replace(/\.js$/, '.ts'), context.parentURL);
    if (existsSync(fileURLToPath(ts))) return next(ts.href, context);
  }
  return next(specifier, context);
}
