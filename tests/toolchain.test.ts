import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { satisfies, validRange } from 'semver';
import { expect, test } from 'vite-plus/test';

test('runs TypeScript with Node built-ins and no DOM', () => {
  const fixturePath: string = 'tests/parity/README.md';
  expect(basename(fixturePath)).toBe('README.md');
  expect(globalThis).not.toHaveProperty('document');
});

test('pins one exact Node.js release in .tool-versions inside the engines range', () => {
  const toolVersions = readFileSync(new URL('../.tool-versions', import.meta.url), 'utf8');
  const { engines } = JSON.parse(
    readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
  ) as { engines: { node: string } };
  const nodeLines = toolVersions.split('\n').filter((line) => /^nodejs\b/.test(line));
  expect(nodeLines).toHaveLength(1);
  const pinned = nodeLines[0]?.match(/^nodejs (\d+\.\d+\.\d+)$/)?.[1] ?? '';
  expect(pinned, 'one exact nodejs X.Y.Z release').not.toBe('');
  expect(validRange(engines.node)).not.toBeNull();
  expect(satisfies(pinned, engines.node), `${pinned} satisfies ${engines.node}`).toBe(true);
});
