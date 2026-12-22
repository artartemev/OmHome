import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Instagram publishing through the official Instagram API with Instagram Login (token starts with IG…).
//
// Env:
//   IG_USER_ID        optional: Instagram professional account id (default: me)
//   IG_ACCESS_TOKEN   Instagram User token (IG…) with instagram_business_content_publish
//   IG_PUBLIC_BASE_URL where posters are publicly reachable, default https://omhome.space
//   IG_TOKEN_FILE     where the renewed token is kept, default <tmp>/omhome-instagram-token.json
//
// Instagram downloads the image itself, so the poster must already be online: commit and deploy public/posters first.
//
// The token lives 60 days. Instagram renews a living one, but answers with a NEW token, which is kept in IG_TOKEN_FILE;
// an expired one can only be issued again by hand. The bot renews it weekly (see renewInstagramToken), every post too.
// After a server rebuild the file is gone and IG_ACCESS_TOKEN is used again: the bot tells at once if it has expired.

const GRAPH = 'https://graph.instagram.com/v21.0';

export const instagramConfigured = () => Boolean(process.env.IG_ACCESS_TOKEN);

const TOKEN_FILE = () => process.env.IG_TOKEN_FILE ?? join(tmpdir(), 'omhome-instagram-token.json');
const WEEK = 7 * 86_400_000;
const origin = () => createHash('sha256').update(process.env.IG_ACCESS_TOKEN ?? '').digest('hex');

// The renewed token, if it grew from the IG_ACCESS_TOKEN set now: after a new one is put there, the old file is ignored.
function saved() {
  try {
    const data = JSON.parse(readFileSync(TOKEN_FILE(), 'utf8'));
    return data.token && data.from === origin() && data.expiresAt > Date.now() ? data : null;
  } catch {
    return null;
  }
}

const token = () => saved()?.token ?? process.env.IG_ACCESS_TOKEN;

// Renews the token when the last renewal is a week old. → null when all is well, or a text for the chat when the
// token is dead or about to be. Never throws: a network failure is only logged, the next check tries again.
export async function renewInstagramToken() {
  if (!instagramConfigured()) return null;
  const current = saved();
  if (current && Date.now() - current.renewedAt < WEEK) return null;
  try {
    const query = new URLSearchParams({ grant_type: 'ig_refresh_token', access_token: token() });
    const json = await (await fetch(`https://graph.instagram.com/refresh_access_token?${query}`)).json();
    if (json.access_token) {
      const data = { from: origin(), token: json.access_token, renewedAt: Date.now(), expiresAt: Date.now() + json.expires_in * 1000 };
      writeFileSync(TOKEN_FILE(), JSON.stringify(data), { mode: 0o600 });
      console.log(`🔑 Instagram: токен продлён до ${new Date(data.expiresAt).toISOString().slice(0, 10)}`);
      return null;
    }
    console.warn(`⚠️  Instagram: токен не продлён — ${json.error?.message ?? 'пустой ответ'}`);
    if (json.error?.code === 190) return '🔑 Токен Instagram больше не действует, посты туда не уйдут.';
  } catch (error) {
    console.warn(`⚠️  Instagram: токен не продлён — ${error.message}`);
  }
  const days = current ? Math.floor((current.expiresAt - Date.now()) / 86_400_000) : Infinity;
  return days <= 14 ? `🔑 Токен Instagram не продлевается, а жить ему осталось дней: ${days}.` : null;
}

// With Instagram Login the token already belongs to the account, so "me" works when IG_USER_ID is not set.
const account = () => process.env.IG_USER_ID || 'me';

export function publicUrl(localPath) {
  const base = (process.env.IG_PUBLIC_BASE_URL ?? 'https://omhome.space').replace(/\/$/, '');
  return `${base}/${localPath.replace(/^public\//, '')}`;
}

async function graph(path, params) {
  const body = new URLSearchParams({ ...params, access_token: token() });
  const response = await fetch(`${GRAPH}/${path}`, { method: 'POST', body });
  const json = await response.json();
  if (json.error) throw new Error(`Instagram: ${json.error.message}`);
  return json;
}

// Right after the site commit Vercel still builds for a minute or two: wait until the poster online is the same
// file as the local one (same size), so Instagram and Threads never pick up an older version.
export async function assertOnline(url, localPath, timeoutMs = 8 * 60 * 1000) {
  const expected = localPath ? (await stat(localPath)).size : null;
  const deadline = Date.now() + timeoutMs;
  let status;
  while (Date.now() < deadline) {
    const response = await fetch(`${url}?v=${Date.now()}`, { method: 'HEAD', cache: 'no-store' }).catch(() => null);
    status = response?.status ?? 'нет ответа';
    const size = Number(response?.headers.get('content-length'));
    if (status === 200 && (expected === null || !size || size === expected)) return;
    await new Promise((resolve) => setTimeout(resolve, 10_000));
  }
  throw new Error(`${url}: на сайте ещё нет этой версии афиши (${status}) — обновите сайт и повторите`);
}

async function waitUntilReady(containerId) {
  for (let attempt = 0; attempt < 20; attempt++) {
    const response = await fetch(`${GRAPH}/${containerId}?fields=status_code&access_token=${token()}`);
    const { status_code: status } = await response.json();
    if (status === 'FINISHED') return;
    if (status === 'ERROR') throw new Error('Instagram не смог обработать картинку');
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }
  throw new Error('Instagram слишком долго обрабатывает картинку');
}

async function publish(params, localPath) {
  await assertOnline(params.image_url, localPath);
  const container = await graph(`${account()}/media`, params);
  await waitUntilReady(container.id);
  // Right after FINISHED Instagram often answers "Media ID is not available" / "resource does not exist" for a few
  // seconds: wait and retry the publish step a few times before giving up.
  let lastError;
  for (let attempt = 0; attempt < 6; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, attempt === 0 ? 5000 : 10_000));
    try {
      return await graph(`${account()}/media_publish`, { creation_id: container.id });
    } catch (error) {
      lastError = error;
      if (!/not available|does not exist|not ready/i.test(error.message)) throw error;
    }
  }
  throw lastError;
}

// → link to the published post (for the «поделись в историю» reminder).
export async function publishPost(imagePath, caption) {
  const { id } = await publish({ image_url: publicUrl(imagePath), caption }, imagePath);
  await renewInstagramToken();
  try {
    const response = await fetch(`${GRAPH}/${id}?fields=permalink&access_token=${token()}`);
    return (await response.json()).permalink ?? null;
  } catch {
    return null;
  }
}

export const publishStory = (imagePath) =>
  publish({ image_url: publicUrl(imagePath), media_type: 'STORIES' }, imagePath);

// Telegram captions are HTML; Instagram wants plain text and does not make links clickable.
export function toInstagramCaption(htmlCaption, extra = '') {
  const text = htmlCaption
    // «📍 Адрес» is only a link — useless in Instagram, where the address is in the profile header (see `extra`).
    .replace(/^📍 <a [^>]*>[^<]*<\/a>\n?/m, '')
    // Links are not clickable in Instagram captions: keep the donation URL as plain text, drop the rest.
    .replace(/<a href="(https:\/\/omhome\.space\/donate)">[^<]+<\/a>/g, 'поддержать: omhome.space/donate')
    .replace(/<a href="([^"]+)">([^<]+)<\/a>/g, '$2')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    // Telegram usernames would tag random Instagram accounts: show them as t.me links instead.
    .replace(/(^|[\s(])@([A-Za-z0-9_]{4,})/g, '$1t.me/$2');
  return `${text}${extra}`;
}
