import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, test } from 'vite-plus/test';

const root = resolve(import.meta.dirname, '..');

/**
 * Line numbers of table rows with an unescaped `|` inside a code span. GitHub ends the cell there
 * and drops the cells that no longer fit, and rumdl does not report it. `vp fmt --check` requires
 * a leading `|` on every row, so a line without one is not a row.
 */
function splitCodeSpans(markdown: string): number[] {
  const lines: number[] = [];
  let fence: string | undefined;
  for (const [index, line] of markdown.split('\n').entries()) {
    // Drop indents, quote marks, and list markers: a fence can open on a list item's first line.
    const text = line.replace(/^(?:[\s>]|[-*+]\s|\d+[.)]\s)+/, '');
    const [, marker, info] = text.match(/^(`{3,}(?=[^`]*$)|~{3,})(.*)$/) ?? [];
    if (fence !== undefined) {
      if (marker?.startsWith(fence) && !info?.trim()) fence = undefined;
      continue;
    }
    if (marker) {
      fence = marker;
      continue;
    }
    if (!text.startsWith('|')) continue;
    const codeSpans = text.matchAll(/(?<![`\\])(`+)(?!`)(.*?)(?<!`)\1(?!`)/g);
    if ([...codeSpans].some(([, , code]) => /(?<!\\)\|/.test(code ?? ''))) lines.push(index + 1);
  }
  return lines;
}

test('finds an unescaped pipe in a table code span, and nothing else', () => {
  const table = '| A | B |\n| - | - |\n';
  const row = (cell: string) => splitCodeSpans(`${table}| ${cell} | end |\n`);

  expect(row('`a | b`'), 'as written').toEqual([3]);
  expect(row('`a  | b` '), 'after the formatter split it').toEqual([3]);
  expect(row('``a ` | b``'), 'longer backtick run').toEqual([3]);
  const quoted = `${table}| \`a | b\` | end |`.replaceAll(/^/gm, '> ');
  expect(splitCodeSpans(quoted), 'in a block quote').toEqual([3]);

  expect(row('`a \\| b`'), 'escaped').toEqual([]);
  expect(row('`a` | `b`'), 'between code spans').toEqual([]);
  expect(row('\\` `a | b`'), 'after an escaped backtick').toEqual([3]);
  expect(row('\\` | `b`'), 'escaped backtick in another cell').toEqual([]);
  expect(splitCodeSpans('Prose with `a | b`.\n'), 'prose').toEqual([]);
  const fenced = '````text\n```\n| `a | b` |\n````\n';
  expect(splitCodeSpans(fenced), 'fenced code').toEqual([]);
  expect(splitCodeSpans(`${fenced}\n| \`a | b\` |\n`), 'after fenced code').toEqual([6]);
  // Only a bare marker at least as long as the opening one closes a fence.
  for (const [open, close] of [
    ['```sh', '```'],
    ['~~~', '~~~~'],
    ['1. ```sh', '   ```'],
    ['- ~~~', '  ~~~'],
  ]) {
    const block = `${open}\n| \`a | b\` |\n\`\`\`text\n| \`a | b\` |\n${close}\n`;
    expect(splitCodeSpans(`${block}\n| \`a | b\` |\n`), open).toEqual([7]);
  }
  expect(splitCodeSpans(`\`\`\`x\`\`\` is inline code.\n\n${table}| \`a | b\` | end |\n`)).toEqual([
    5,
  ]);
});

test('no tracked Markdown table has a code span split by a pipe', () => {
  const files = execFileSync('git', ['ls-files', '-z', '--', '*.md'], {
    cwd: root,
    encoding: 'utf8',
  })
    .split('\0')
    .filter(Boolean);

  expect(files).toEqual(expect.arrayContaining(['README.md', 'docs/specs/README.md']));
  expect(
    files.flatMap((file) =>
      splitCodeSpans(readFileSync(join(root, file), 'utf8')).map((line) => `${file}:${line}`),
    ),
    'escape the pipe as \\|',
  ).toEqual([]);
});
