// Lets Node run the TypeScript sources directly: package.json's review:no-write passes it to
// --import. The heap probe's hooks are not used, since they can rewrite register limits.
import { register } from 'node:module';

register('../probe-publication/hooks.mjs', import.meta.url);
