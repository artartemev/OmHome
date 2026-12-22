import { readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertOnline, publicUrl } from './instagram.mjs';

// Threads publishing through the official Threads API (graph.threads.net).
//
// Env:
//   THREADS_TOKEN       long-lived Threads user token with threads_content_publish (60 days)
//   THREADS_TOKEN_FILE  where the refreshed token is kept, default <tmp>/omhome-threads-token
//
// Like Instagram, Threads downloads the image itself, so the poster must already be on omhome.space.
// The token lives 60 days; every publish also refreshes it (a token older than a day can be refreshed) and keeps the
// fresh one in THREADS_TOKEN_FILE, so it does not expire while announcements keep going out. After a server rebuild
// the file is gone and THREADS_TOKEN from the variables is used again — it still works if it was refreshed in time.

const GRAPH = 'https://graph.threads.net/v1.0';
const TOKEN_FILE = process.env.THREADS_TOKEN_FILE ?? join(tmpdir(), 'omhome-threads-token');

// Threads allows 500 characters per post.
export const THREADS_LIMIT = 500;

export const threadsConfigured = () => Boolean(process.env.THREADS_TOKEN);

function token() {
  try {
    return readFileSync(TOKEN_FILE, 'utf8').trim() || process.env.THREADS_TOKEN;
  } catch {
    return process.env.THREADS_TOKEN;
  }
}

async function call(path, params = {}, method = 'POST') {
  const query = new URLSearchParams({ ...params, access_token: token() });
  const response = await fetch(`${GRAPH}/${path}${method === 'GET' ? `?${query}` : ''}`, {
    method,
    ...(method === 'POST' ? { body: query } : {})
  });
  const json = await response.json();
  if (json.error) throw new Error(`Threads: ${json.error.message}`);
  return json;
}

async function refreshToken() {
  try {
    const query = new URLSearchParams({ grant_type: 'th_refresh_token', access_token: token() });
    const json = await (await fetch(`https://graph.threads.net/refresh_access_token?${query}`)).json();
    if (json.access_token) writeFileSync(TOKEN_FILE, json.access_token, { mode: 0o600 });
  } catch (error) {
    console.warn(`⚠️  Threads: не удалось продлить токен — ${error.message}`);
  }
}

async function waitUntilReady(containerId) {
  for (let attempt = 0; attempt < 20; attempt++) {
    const { status, error_message: message } = await call(containerId, { fields: 'status,error_message' }, 'GET');
    if (status === 'FINISHED') return;
    if (status === 'ERROR' || status === 'EXPIRED') throw new Error(`Threads не смог обработать пост: ${message ?? status}`);
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }
  throw new Error('Threads слишком долго обрабатывает картинку');
}

// → link to the published post.
export async function publishThread(imagePath, text) {
  const image = imagePath ? { media_type: 'IMAGE', image_url: publicUrl(imagePath) } : { media_type: 'TEXT' };
  // Its own wait: Instagram, which goes first and waits too, may be skipped or not configured.
  if (imagePath) await assertOnline(publicUrl(imagePath), imagePath);
  const container = await call('me/threads', { ...image, text });
  await waitUntilReady(container.id);
  const { id } = await call('me/threads_publish', { creation_id: container.id });
  await refreshToken();
  try {
    return (await call(id, { fields: 'permalink' }, 'GET')).permalink ?? null;
  } catch {
    return null;
  }
}

// Telegram captions are HTML; Threads wants plain text of at most 500 characters. Links in Threads are clickable, so
// the address link becomes a plain URL; the rest of the post is cut at a sentence or line to fit together with `extra`.
export function toThreadsText(htmlCaption, extra = '') {
  const text = htmlCaption
    .replace(/^📍 <a href="([^"]+)">([^<]*)<\/a>/m, '📍 $2')
    .replace(/<a href="(https:\/\/omhome\.space\/donate)">[^<]+<\/a>/g, 'поддержать: omhome.space/donate')
    .replace(/<a href="([^"]+)">([^<]+)<\/a>/g, '$2')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  const room = THREADS_LIMIT - extra.length;
  if (text.length <= room) return `${text}${extra}`;
  const head = text.slice(0, room - 1);
  const end = Math.max(head.lastIndexOf('. '), head.lastIndexOf('! '), head.lastIndexOf('? '), head.lastIndexOf('\n'));
  return end > room / 2 ? `${head.slice(0, end + 1).trim()}${extra}` : `${head.trim()}…${extra}`;
}
