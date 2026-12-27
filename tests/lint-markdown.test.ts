import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vite-plus/test';

// Keep the child bound below the per-test timeout so a hang fails as a lint error.
const childTimeout = 10_000;
const testTimeout = childTimeout + 5_000;

const root = resolve(import.meta.dirname, '..');
const lintCommand: string = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).scripts[
  'lint:md'
];
let fixture: string;

beforeEach(() => {
  fixture = mkdtempSync(join(tmpdir(), 'markdown-lint-'));
  writeFileSync(
    join(fixture, '.markdownlint.json'),
    readFileSync(join(root, '.markdownlint.json'), 'utf8'),
  );
  for (const directory of ['.hidden', 'nested', '.context', 'node_modules']) {
    mkdirSync(join(fixture, directory));
  }
});

afterEach(() => {
  rmSync(fixture, { recursive: true, force: true });
});

function lint() {
  // Linters read their own variables and home config files, which can change the
  // result or, with RUMDL_BINARY, the linter; only the fixture config may apply.
  // CLICOLOR_FORCE would put color codes in the output that `reported` reads.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !/^(?:(?:markdownlint|rumdl)_|CLICOLOR_FORCE$)/i.test(name),
    ),
  );
  return spawnSync(lintCommand, {
    shell: true,
    cwd: fixture,
    env: {
      ...env,
      HOME: fixture,
      USERPROFILE: fixture,
      PATH: `${join(root, 'node_modules/.bin')}${delimiter}${process.env.PATH}`,
    },
    encoding: 'utf8',
    timeout: childTimeout,
  });
}

function write(files: Readonly<Record<string, string>>) {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(fixture, file)), { recursive: true });
    writeFileSync(join(fixture, file), text);
  }
}

/** Every reported error as `file:line rule`, sorted. */
function reported({ stdout, stderr }: ReturnType<typeof lint>): string[] {
  return `${stdout}\n${stderr}`
    .split('\n')
    .flatMap((line) => {
      const [, place, rule] = line.match(/^(\S+\.md:\d+)\b.*?\b(MD\d{3})\b/) ?? [];
      return place && rule ? [`${place} ${rule}`] : [];
    })
    .sort();
}

test(
  'reports hidden and nested Markdown errors without modifying the files',
  () => {
    const invalid = 'Missing heading\n';
    for (const file of ['.hidden/invalid.md', 'nested/invalid.md']) {
      writeFileSync(join(fixture, file), invalid);
    }

    const result = lint();

    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    for (const file of ['.hidden/invalid.md', 'nested/invalid.md']) {
      expect(result.stderr + result.stdout).toContain(file);
      expect(readFileSync(join(fixture, file), 'utf8')).toBe(invalid);
    }
  },
  testTimeout,
);

test(
  'retains disabled rules and excludes workspace notes and installed dependencies',
  () => {
    // Separate words: rumdl exempts one unbroken word from the length limit anyway.
    const long = 'x '.repeat(50).trim();
    const valid = `# Fixture\n\n\`\`\`text\n${long}\n\`\`\`\n\n| Column |\n| ------ |\n| ${long} |\n\nTrailing spaces.  \n`;
    writeFileSync(join(fixture, 'README.md'), valid);
    for (const directory of ['.context', 'node_modules']) {
      writeFileSync(join(fixture, directory, 'ignored.md'), 'Missing heading\n');
    }

    const result = lint();

    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(readFileSync(join(fixture, 'README.md'), 'utf8')).toBe(valid);
  },
  testTimeout,
);

test(
  'fails for malformed configuration',
  () => {
    writeFileSync(join(fixture, '.markdownlint.json'), '{ malformed');
    writeFileSync(join(fixture, 'README.md'), '# Fixture\n');

    const result = lint();

    expect(result.error).toBeUndefined();
    expect(result.status).not.toBeNull();
    expect(result.status).not.toBe(0);
    expect(readFileSync(join(fixture, '.markdownlint.json'), 'utf8')).toBe('{ malformed');
  },
  testTimeout,
);

test(
  'fails for an unknown rule option',
  () => {
    const config = JSON.parse(readFileSync(join(fixture, '.markdownlint.json'), 'utf8'));
    write({
      '.markdownlint.json': JSON.stringify({ ...config, MD024: { sibling_only: false } }),
      'README.md': '# Title\n',
    });

    const result = lint();

    expect(result.status).toBe(2);
    expect(result.stdout + result.stderr).toContain('sibling-only');
  },
  testTimeout,
);

test(
  'reports a planted error for every enabled rule',
  () => {
    // Written out, not read from the config: a dropped or misspelled rule is otherwise silent.
    const planted: Readonly<Record<string, readonly [line: number, text: string]>> = {
      MD001: [3, '# Title\n\n### Skipped a level\n'],
      // One word over the limit, so a raised limit is noticed.
      MD013: [3, `# Title\n\n${'word '.repeat(16)}end\n`],
      MD024: [5, '# Title\n\n## Same\n\n## Same\n'],
      MD025: [3, '# Title\n\n# Second title\n'],
      MD036: [3, '# Title\n\n**Not a heading**\n\nText.\n'],
      MD040: [3, '# Title\n\n```\ncode\n```\n'],
      MD041: [1, 'Text before any heading.\n'],
      MD042: [3, '# Title\n\n[Empty target]()\n'],
      MD045: [3, '# Title\n\n![](image.png)\n'],
      MD051: [3, '# Title\n\n[Missing section](#missing)\n'],
      MD052: [3, '# Title\n\n[Missing definition][missing]\n'],
      MD056: [5, '# Title\n\n| A | B |\n| - | - |\n| 1 |\n'],
      MD059: [3, '# Title\n\n[click here](https://example.com)\n'],
    };
    write(
      Object.fromEntries(Object.entries(planted).map(([rule, [, text]]) => [`${rule}.md`, text])),
    );

    const result = lint();

    expect(result.status).toBe(1);
    expect(reported(result)).toEqual(
      Object.entries(planted).map(([rule, [line]]) => `${rule}.md:${line} ${rule}`),
    );
  },
  testTimeout,
);

test(
  'keeps the strict form of rules whose options can loosen them',
  () => {
    write({
      'heading.md': `# ${'word '.repeat(16)}end\n`,
      'link-url.md': `# Title\n\n[Text](https://example.com/${'x'.repeat(80)}) and more words.\n`,
      'other-level.md': '# Title\n\n## Same\n\n### Same\n',
      'other-parent.md': '# Title\n\n## One\n\n### Same\n\n## Two\n\n### Same\n',
      'other-case.md': '# Title\n\n## Section\n\n[Wrong case](#Section)\n',
    });

    expect(reported(lint())).toEqual([
      'heading.md:1 MD013',
      'link-url.md:3 MD013',
      'other-case.md:5 MD051',
      'other-level.md:5 MD024',
      'other-parent.md:9 MD024',
    ]);
  },
  testTimeout,
);

test(
  'fails on an error it could fix, without fixing it',
  () => {
    const fixable = '# Title\n\n```\ncode\n```\n';
    write({ 'fixable.md': fixable });

    const result = lint();

    expect(result.status).toBe(1);
    expect(reported(result)).toEqual(['fixable.md:3 MD040']);
    expect(readFileSync(join(fixture, 'fixable.md'), 'utf8')).toBe(fixable);
  },
  testTimeout,
);

test(
  'checks Git-ignored files, and excludes notes and dependencies only at the root',
  () => {
    const invalid = 'Text before any heading.\n';
    write({
      '.gitignore': 'ignored.md\n',
      'ignored.md': invalid,
      'nested/.context/notes.md': invalid,
      'nested/node_modules/readme.md': invalid,
    });

    expect(reported(lint())).toEqual([
      'ignored.md:1 MD041',
      'nested/.context/notes.md:1 MD041',
      'nested/node_modules/readme.md:1 MD041',
    ]);
  },
  testTimeout,
);

test(
  'leaves no new file behind',
  () => {
    write({ 'README.md': '# Title\n' });
    const files = () => readdirSync(fixture, { recursive: true }).sort();
    const before = files();

    expect(lint().status).toBe(0);
    expect(files()).toEqual(before);
  },
  testTimeout,
);
