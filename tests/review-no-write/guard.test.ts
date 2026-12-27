import { expect, test } from 'vite-plus/test';
import { createNoWriteGuard, MODEL_URL } from '../../scripts/review-no-write/guard.js';
import { tagExistenceQuery, tagExistenceVariables } from '../../src/evidence/upstream-read.js';

const READ = 'Bearer read-token';
const MODEL = 'Bearer model-key';
const API = 'https://api.github.com';
const OSV = 'https://api.osv.dev/v1/query';
const tagBody = (query = tagExistenceQuery(2)) =>
  JSON.stringify({
    query,
    variables: tagExistenceVariables([
      { repository: 'example/one', tag: 'v1' },
      { repository: 'example/two', tag: 'v2' },
    ] as never),
  });

function setup() {
  const sent: { url: string; init: RequestInit }[] = [];
  const guard = createNoWriteGuard({
    readToken: 'read-token',
    modelKey: 'model-key',
    fetch: async (url, init) => {
      sent.push({ url, init });
      return new Response('{}');
    },
  });
  return { guard, sent };
}
type Case = [name: string, url: string, method: string, token?: string, body?: string];
const initOf = ([, , method, token, body]: Case): RequestInit => ({
  method,
  headers: token ? { authorization: token } : {},
  ...(body === undefined ? {} : { body }),
});

const ALLOWED: Case[] = [
  ['a GitHub read', `${API}/repos/a/b`, 'GET', READ],
  ['a public read', 'https://registry.npmjs.org/a', 'GET'],
  ['the model call', MODEL_URL, 'POST', MODEL, '{}'],
  ['the OSV query', OSV, 'POST', undefined, '{}'],
  ['the tag existence query', `${API}/graphql`, 'POST', READ, tagBody()],
];
test.each(ALLOWED)('allows %s', async (...entry) => {
  const { guard, sent } = setup();
  await guard.fetch(entry[1], initOf(entry));
  expect(sent).toHaveLength(1);
  expect(guard.refusals()).toEqual([]);
});

const REFUSED: Case[] = [
  ['a status write', `${API}/repos/a/b/statuses/c`, 'POST', READ, '{}'],
  ['a comment update', `${API}/repos/a/b/issues/comments/1`, 'PATCH', READ, '{}'],
  ['a delete', `${API}/repos/a/b/issues/comments/1`, 'DELETE', READ],
  ['a mutation', `${API}/graphql`, 'POST', READ, tagBody('mutation { x }')],
  [
    'a mutation after the fixed query',
    `${API}/graphql`,
    'POST',
    READ,
    tagBody(`${tagExistenceQuery(2)} mutation { x }`),
  ],
  ['the query for another count', `${API}/graphql`, 'POST', READ, tagBody(tagExistenceQuery(1))],
  ['a tag query with no token', `${API}/graphql`, 'POST', undefined, tagBody()],
  ['a tag query with another token', `${API}/graphql`, 'POST', MODEL, tagBody()],
  ['a PUT of the tag query', `${API}/graphql`, 'PUT', READ, tagBody()],
  ['a non-JSON GraphQL body', `${API}/graphql`, 'POST', READ, 'mutation'],
  ['an OSV query with a credential', OSV, 'POST', READ, '{}'],
  ['another OSV path', 'https://api.osv.dev/v1/querybatch', 'POST', undefined, '{}'],
  ['a PUT to OSV', OSV, 'PUT', undefined, '{}'],
  ['the model call without the model key', MODEL_URL, 'POST', READ, '{}'],
  ['another model path', 'https://api.mistral.ai/v1/files', 'POST', MODEL, '{}'],
  ['a POST to an unknown host', 'https://example.com/', 'POST', undefined, '{}'],
  ['the read token sent elsewhere', 'https://registry.npmjs.org/a', 'GET', READ],
  ['the model key on a read', `${API}/repos/a/b`, 'GET', MODEL],
  ['plain http', 'http://registry.npmjs.org/a', 'GET'],
  ['a URL with credentials', 'https://user:pass@registry.npmjs.org/a', 'GET'],
];
test.each(REFUSED)('refuses %s and records it', async (...entry) => {
  const { guard, sent } = setup();
  await expect(guard.fetch(entry[1], initOf(entry))).rejects.toThrow('request refused');
  expect(sent).toEqual([]);
  expect(guard.requests()).toEqual({});
  expect(guard.refusals()).toEqual([`${entry[2]} ${new URL(entry[1]).origin}`]);
});

test('never lets fetch follow a redirect the guard would not see', async () => {
  const { guard, sent } = setup();
  await guard.fetch(`${API}/a`, {});
  await guard.fetch(`${API}/a`, { redirect: 'follow' });
  await guard.fetch(`${API}/a`, { redirect: 'error' });
  expect(sent.map(({ init }) => init.redirect)).toEqual(['manual', 'manual', 'error']);
});

test('counts REST requests apart from GraphQL', async () => {
  const { guard } = setup();
  for (const entry of ALLOWED) await guard.fetch(entry[1], initOf(entry));
  expect(guard.githubRestRequests()).toBe(1);
  expect(guard.requests()[API]).toBe(2);
});
