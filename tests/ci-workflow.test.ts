import { readFileSync } from 'node:fs';
import { expect, test } from 'vite-plus/test';

const workflow = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
const quality = workflow.match(/^ {2}quality:\n((?: {4}[^\n]*\n|\n)*)/m)?.[1] ?? '';
const steps = quality.split(/(?=^ {6}- )/m).slice(1);
const runSteps = steps.filter((step) => /^ {8}run:/m.test(step));

test('runs every check in order, then builds and rejects bundle drift', () => {
  expect(runSteps.map((step) => step.match(/^ {8}run: (.+)$/m)?.[1])).toEqual([
    '|',
    'npm ci',
    'npm run lint',
    'npm run check:limits',
    'npm run format:check',
    'npm run check',
    'npm test -- --run',
    'npm run build',
    'git diff --exit-code',
    `test -z "$(git status --porcelain --ignored --untracked-files=all | grep -v '^!! node_modules/')"`,
  ]);
  expect(quality).not.toMatch(/^ {4,}(?:if|continue-on-error|shell|permissions|defaults):/m);
  expect(workflow).not.toMatch(/^defaults:/m);
});

test('identifies the checkout and environment before validation', () => {
  const revisionCommands = runSteps[0]?.match(/^ {8}run: \|\n((?: {10}[^\n]*\n)*)/m)?.[1];
  expect(
    revisionCommands
      ?.trim()
      .split('\n')
      .map((line) => line.trim()),
  ).toEqual([
    'git rev-parse HEAD',
    'test "$(git rev-parse HEAD)" = "$GITHUB_SHA"',
    'node --version',
    'npm --version',
  ]);
});

test('preserves eligible events and the required check identity', () => {
  const events = workflow.match(/^on:\n((?: {2}[^\n]*\n|\n)*)/m)?.[1];
  expect(events?.trim()).toBe('pull_request:\n    branches: [main]\n  push:\n    branches: [main]');
  expect(workflow).toMatch(/^name: CI$/m);
  expect(quality).toMatch(/^ {4}name: Repository quality$/m);
  expect(quality).toMatch(/^ {4}runs-on: ubuntu-latest$/m);
  expect(quality).toMatch(/^ {4}timeout-minutes: 10$/m);
  expect(workflow).toMatch(
    /^concurrency:\n {2}group: \$\{\{ github.workflow \}\}-\$\{\{ github.ref \}\}\n {2}cancel-in-progress: true$/m,
  );
});

test('uses pinned setup with read-only access and default event checkout', () => {
  expect(workflow).toMatch(/^permissions:\n {2}contents: read\n\n/m);
  expect(steps[0]?.trim()).toBe(
    '- uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1\n' +
      '        with:\n          persist-credentials: false',
  );
  expect(steps[1]?.trim()).toBe(
    '- uses: actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1 # v7.1.0\n' +
      '        with:\n          node-version-file: .tool-versions\n          package-manager-cache: false',
  );
  expect(steps).toHaveLength(12);
  expect(quality).not.toMatch(/\$\{\{\s*secrets(?:\.|\[)/);
});
