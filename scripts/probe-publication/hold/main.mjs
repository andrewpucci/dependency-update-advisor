// The hold action's entry (action.yml). Like the reviewer's own entry (src/index.ts) it runs as a
// node24 JavaScript action and relaunches itself through src/relaunch.ts, so the runner signals and
// kills the same process tree the reviewer has. It registers the TypeScript resolve hook first;
// the relaunched child runs this file again and registers it again.
import { register } from 'node:module';

register('../hooks.mjs', import.meta.url);
const { main } = await import('../hold.ts');
await main(process.env);
