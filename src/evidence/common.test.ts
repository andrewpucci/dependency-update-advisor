import { expect, test } from 'vite-plus/test';
import { comparisonUrlMatches } from './common.js';

// Rows from GitHub's dependency comparison of public repositories, read 2026-12-21.
test.each([
  ['npm', '@renovatebot/pep440', '6.0.1', false, 'pkg:npm/%40renovatebot/pep440@6.0.1'],
  ['npm', '@renovatebot/pep440', '6.0.0', true, 'pkg:npm/%40renovatebot/pep440'],
  ['pip', 'ruff', '0.17.8', false, 'pkg:pypi/ruff@0.17.8'],
  ['pip', 'ruff', '0.17.6', true, 'pkg:pypi/ruff'],
  [
    'actions',
    'astral-sh/setup-uv',
    '36300bab3f61b84e19f32b6bd26b7897f3c7e951',
    false,
    'pkg:githubactions/astral-sh/setup-uv@36300bab3f61b84e19f32b6bd26b7897f3c7e951',
  ],
  [
    'actions',
    'astral-sh/setup-uv',
    '1db35dd8eee11c5894872e0b383ae6c406cf738d',
    true,
    'pkg:githubactions/astral-sh/setup-uv',
  ],
] as const)(
  'GitHub links %s %s@%s (removed: %s) as %s',
  (ecosystem, name, version, removed, url) => {
    const row = { ecosystem, name, version };
    expect(comparisonUrlMatches(url, row, removed)).toBe(true);
    // Only a removed row may leave the version out.
    expect(
      comparisonUrlMatches(`pkg:${url.split(':')[1]!.split('/')[0]}/${name}`, row, false),
    ).toBe(false);
    expect(comparisonUrlMatches(url, { ...row, name: `${name}-other` }, removed)).toBe(false);
  },
);

test.each([
  ['another ecosystem', 'pkg:pypi/%40scope/tool@1.0.0'],
  ['another scope', 'pkg:npm/%40other/tool@1.0.0'],
  ['no scope', 'pkg:npm/tool@1.0.0'],
  ['no package type', '%40scope/tool@1.0.0'],
  ['another version', 'pkg:npm/%40scope/tool@1.0.1'],
])('a link with %s does not match', (_, url) => {
  const row = { ecosystem: 'npm', name: '@scope/tool', version: '1.0.0' } as const;
  expect(comparisonUrlMatches(url, row, false)).toBe(false);
  expect(comparisonUrlMatches(url, row, true)).toBe(false);
});
