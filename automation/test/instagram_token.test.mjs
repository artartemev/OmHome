import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { renewInstagramToken } from '../instagram.mjs';

const realFetch = globalThis.fetch;
const DAY = 86_400_000;
let file;
let asked;
const answer = (json) => {
  globalThis.fetch = async (url) => {
    asked.push(new URL(url).searchParams.get('access_token'));
    if (json instanceof Error) throw json;
    return { json: async () => json };
  };
};
const age = (changes) => writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), ...changes }));

beforeEach(() => {
  file = join(mkdtempSync(join(tmpdir(), 'ig-token-')), 'token.json');
  process.env.IG_TOKEN_FILE = file;
  process.env.IG_ACCESS_TOKEN = 'first';
  asked = [];
});
afterEach(() => {
  globalThis.fetch = realFetch;
  delete process.env.IG_TOKEN_FILE;
  delete process.env.IG_ACCESS_TOKEN;
});

test('the token is renewed once a week and each time from the latest one', async () => {
  answer({ access_token: 'second', expires_in: 5_184_000 });
  assert.equal(await renewInstagramToken(), null);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  await renewInstagramToken();
  assert.deepEqual(asked, ['first']);
  age({ renewedAt: Date.now() - 8 * DAY });
  await renewInstagramToken();
  assert.deepEqual(asked, ['first', 'second']);
});

test('a new IG_ACCESS_TOKEN wins over the saved one', async () => {
  answer({ access_token: 'second', expires_in: 5_184_000 });
  await renewInstagramToken();
  process.env.IG_ACCESS_TOKEN = 'issued again';
  await renewInstagramToken();
  assert.deepEqual(asked, ['first', 'issued again']);
});

test('a dead token is reported, a network failure is not', async () => {
  answer({ error: { code: 190, message: 'Session has expired' } });
  assert.match(await renewInstagramToken(), /больше не действует/);
  answer(new Error('fetch failed'));
  assert.equal(await renewInstagramToken(), null);
  assert.equal(existsSync(file), false);
});

test('warns two weeks ahead when renewal keeps failing', async () => {
  answer({ access_token: 'second', expires_in: 5_184_000 });
  await renewInstagramToken();
  answer(new Error('fetch failed'));
  age({ renewedAt: Date.now() - 20 * DAY });
  assert.equal(await renewInstagramToken(), null);
  age({ expiresAt: Date.now() + 10.5 * DAY });
  assert.match(await renewInstagramToken(), /осталось дней: 10/);
});
