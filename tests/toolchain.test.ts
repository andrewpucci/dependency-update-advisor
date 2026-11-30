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
  const nodeLines = toolVersions.split(/\r?\n/).filter((line) => /^nodejs\s/.test(line));
  expect(nodeLines).toHaveLength(1);
  // Spaces only: asdf does not read a tab-separated version.
  const exactRelease = /^nodejs +(\d+\.\d+\.\d+)$/;
  expect(nodeLines[0], 'one exact nodejs X.Y.Z release').toMatch(exactRelease);
  const pinned = nodeLines[0]?.match(exactRelease)?.[1] ?? '';
  // actions/setup-node v7.1.0 reads the first line matching this pattern, which can be
  // a `node` or bare-version line that asdf ignores, so CI must land on the same release.
  const setupNodeReads = toolVersions.match(/^(?:node(js)?\s+)?v?(?<version>[^\s]+)$/m);
  expect(setupNodeReads?.groups?.version, 'the release setup-node reads').toBe(pinned);
  expect(validRange(engines.node)).not.toBeNull();
  expect(satisfies(pinned, engines.node), `${pinned} satisfies ${engines.node}`).toBe(true);
  // In GitHub Actions, also check the release setup-node actually installed.
  if (process.env.GITHUB_ACTIONS === 'true') {
    expect(process.versions.node, 'the Node.js release CI runs').toBe(pinned);
  }
});
