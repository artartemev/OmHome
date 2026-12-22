// Inbox of @OmHome_Sch_bot: write an announcement to the bot (any text — strict format or free words), attach photos
// if you like, and it runs publish.mjs with it: posters → previews with ✅/❌ → only approved actions go out.
//
//   node --env-file=.env automation/bot.mjs
//
// Only messages from TELEGRAM_APPROVAL_CHAT_ID are read. Photos sent as an album with the text go to the events in
// order (first photo — first event). While one announcement is being approved the bot does not take new ones.
// PUBLISH_ARGS (default "--send --site --ai-photo": FLUX draws a photo when none is attached) — flags for publish.mjs.
// A file path as an argument is published first (e.g. to redo an announcement): node automation/bot.mjs ann.txt
//
// On /week (only on request — no schedule) the bot gathers the week's afisha into one message for Волшебный чат and
// @VeronikaKirpichenko (weekly.mjs) — previews come for ✅/❌ as usual.

import { execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renewInstagramToken } from './instagram.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CHAT = String(process.env.TELEGRAM_APPROVAL_CHAT_ID ?? '');
const PUBLISH_ARGS = (process.env.PUBLISH_ARGS ?? '--send --site --ai-photo').split(/\s+/).filter(Boolean);
const HELP = `Пришлите анонс одним сообщением — в строгом формате или свободным текстом, можно с фото (альбомом, подпись — анонс).
Я соберу афиши и пришлю каждое действие на ✅/❌. На ❌ можно ответить правкой текстом или новым фото.

/week — собрать подборку на неделю для Волшебного чата и Вероники («/week фитильки» — в центре другое событие) — только по этой команде, сама не собирается.`;

if (!process.env.TELEGRAM_BOT_TOKEN || !CHAT) {
  console.error('Нужны TELEGRAM_BOT_TOKEN и TELEGRAM_APPROVAL_CHAT_ID');
  process.exit(1);
}

async function telegram(method, body) {
  const response = await fetch(`https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  const json = await response.json();
  if (!json.ok) throw new Error(`${method}: ${json.description}`);
  return json.result;
}

const say = (text) => telegram('sendMessage', { chat_id: CHAT, text }).catch((error) => console.error(error.message));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let offset = 0;
async function poll(timeout) {
  const updates = await telegram('getUpdates', { offset, timeout, allowed_updates: ['message', 'callback_query'] });
  for (const update of updates) offset = update.update_id + 1;
  return updates.map((update) => update.message).filter((message) => message && String(message.chat.id) === CHAT);
}

async function download(message, dir) {
  const fileId = message.photo?.at(-1)?.file_id ?? (/^image\//.test(message.document?.mime_type ?? '') ? message.document.file_id : null);
  if (!fileId) return null;
  const file = await telegram('getFile', { file_id: fileId });
  const response = await fetch(`https://api.telegram.org/file/bot${process.env.TELEGRAM_BOT_TOKEN}/${file.file_path}`);
  const path = join(dir, `${message.message_id}-${file.file_path.split('/').pop()}`);
  await writeFile(path, Buffer.from(await response.arrayBuffer()));
  return path;
}

function runScript(args) {
  // On the server (BOT_SYNC_GIT=1) the clone is brought up to date with main first: fresh code and afisha.
  if (process.env.BOT_SYNC_GIT) {
    try {
      // Exactly main: whatever an earlier run left behind (an abandoned announcement in events.json, its posters)
      // must not reach the site with the next one.
      execFileSync('git', ['fetch', '--depth', '1', 'origin', 'main'], { cwd: ROOT, stdio: 'inherit' });
      execFileSync('git', ['reset', '--hard', 'origin/main'], { cwd: ROOT, stdio: 'inherit' });
      execFileSync('git', ['clean', '-fd', 'public/posters'], { cwd: ROOT, stdio: 'inherit' });
    } catch (error) {
      console.error(`⚠️ git pull: ${error.message}`);
    }
  }
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd: ROOT, stdio: 'inherit', env: process.env });
    child.on('exit', async (code) => {
      if (process.env.BOT_SYNC_GIT) {
        dropFileCache();
        await logMemory('после прогона');
      }
      resolve(code);
    });
  });
}

// Railway bills the container's file cache as memory, and it can stay for days after a run: git, Chromium and the
// system libraries it loads are taken out of it as soon as the run ends. Not the whole /usr: walking its 23 000 files
// adds about 80 MB of kernel memory, which is billed too.
function dropFileCache() {
  const system = ['/usr/lib/x86_64-linux-gnu', '/usr/share/fonts', '/usr/lib/node_modules', process.execPath];
  const paths = [ROOT, process.env.PLAYWRIGHT_BROWSERS_PATH ?? '/ms-playwright', tmpdir(), ...system].filter(existsSync);
  try {
    execFileSync('vmtouch', ['-eq', ...paths], { stdio: 'ignore' });
  } catch (error) {
    console.warn(`⚠️ vmtouch: ${error.message}`);
  }
}

// One line for comparing with the Railway graph: what the processes hold, what is cache, whether a Chromium is left.
async function logMemory(when) {
  try {
    const stat = await readFile('/sys/fs/cgroup/memory.stat', 'utf8');
    const mb = (key) => Math.round(Number(stat.match(new RegExp(`^${key} (\\d+)`, 'm'))?.[1] ?? 0) / 1e6);
    const total = Math.round(Number(await readFile('/sys/fs/cgroup/memory.current', 'utf8')) / 1e6);
    const pids = (await readdir('/proc')).filter((name) => /^\d+$/.test(name));
    const names = await Promise.all(pids.map((pid) => readFile(`/proc/${pid}/comm`, 'utf8').catch(() => '')));
    const chromium = names.filter((name) => /chrome|headless/i.test(name)).length;
    console.log(`🧮 Память (${when}): всего ${total} МБ, процессы ${mb('anon')} МБ, файловый кэш ${mb('file')} МБ, ядро ${mb('slab')} МБ, Chromium: ${chromium}`);
  } catch (error) {
    console.warn(`⚠️ Замер памяти: ${error.message}`);
  }
}

const publish = (file, photos) =>
  runScript(['automation/publish.mjs', file, ...photos.flatMap((photo) => ['--photo', photo]), ...PUBLISH_ARGS]);

// «/week фитильки» — the week's announcement told around that event (the kirtan by default).
async function weekly(feature = '') {
  const code = await runScript(['automation/weekly.mjs', ...(feature ? ['--feature', feature] : [])]);
  if (code !== 0) await say(`⚠️ Подборка на неделю упала (код ${code}) — подробности в логе.`);
}

async function handle(messages) {
  const text = messages.map((message) => message.text ?? message.caption ?? '').filter(Boolean).join('\n\n').trim();
  if (/^\/(start|help)\b/.test(text)) return say(HELP);
  if (/^\/week\b/.test(text)) return weekly(text.replace(/^\/week\s*/, ''));
  if (!text) return say('Нужен текст анонса — пришлите его вместе с фото (подписью) или отдельным сообщением.');

  const dir = await mkdtemp(join(tmpdir(), 'omhome-inbox-'));
  const photos = [];
  for (const message of messages) {
    const photo = await download(message, dir);
    if (photo) photos.push(photo);
  }
  const file = join(dir, 'announcement.txt');
  await writeFile(file, text);
  await say(`🛠 Принял${photos.length ? ` (+${photos.length} фото)` : ''}. Собираю афиши — превью придут сюда на ✅/❌.`);
  const code = await publish(file, photos);
  await say(code === 0 ? '🏁 Готово. Жду следующий анонс.' : `⚠️ Публикация упала (код ${code}) — подробности в логе. Жду следующий анонс.`);
}

// A queue on the server's disk: an announcement prepared outside the chat (e.g. by Claude over `railway ssh`) —
// a folder with announcement.txt and its photos (in name order: first — first event). Taken between polls, then it
// goes exactly like a message: previews come to the chat for ✅/❌. announcement.txt is written last (it marks the job ready).
const QUEUE = process.env.BOT_QUEUE ?? join(tmpdir(), 'omhome-queue');
async function nextJob() {
  const names = existsSync(QUEUE) ? (await readdir(QUEUE)).filter((name) => !name.startsWith('.')).sort() : [];
  for (const name of names) {
    const dir = join(QUEUE, name);
    if (!existsSync(join(dir, 'announcement.txt'))) continue;
    const taken = join(QUEUE, `.${name}`);
    await rename(dir, taken); // never twice, even if the run fails
    const photos = (await readdir(taken)).filter((file) => /\.(jpe?g|png|webp)$/i.test(file)).sort().map((file) => join(taken, file));
    return { file: join(taken, 'announcement.txt'), photos };
  }
  return null;
}

async function runJob(job) {
  await say(`🛠 Анонс из очереди${job.photos.length ? ` (+${job.photos.length} фото)` : ''}:\n\n${await readFile(job.file, 'utf8')}\n\nСобираю афиши — превью придут сюда на ✅/❌.`);
  const code = await publish(job.file, job.photos);
  await say(code === 0 ? '🏁 Готово. Жду следующий анонс.' : `⚠️ Публикация упала (код ${code}) — подробности в логе. Жду следующий анонс.`);
}

for (const file of process.argv.slice(2)) {
  await say('🛠 Собираю афиши — превью придут сюда на ✅/❌.');
  const code = await publish(resolve(file), []);
  await say(code === 0 ? '🏁 Готово. Жду следующий анонс.' : `⚠️ Публикация упала (код ${code}). Жду следующий анонс.`);
}

// Instagram's token is kept alive even when nothing is posted for weeks; if it cannot be, the chat hears about it
// before an announcement fails — at start, and then at most once a week.
let tokenWarnedAt = 0;
async function checkTokens() {
  const problem = await renewInstagramToken();
  if (!problem || Date.now() - tokenWarnedAt < 7 * 86_400_000) return;
  tokenWarnedAt = Date.now();
  await say(`${problem}\n\nВыпустите новый: developers.facebook.com/apps → приложение → Instagram API → «Сгенерируйте маркеры доступа», и вставьте его в IG_ACCESS_TOKEN на Railway.`);
}

console.log('📬 Бот слушает анонсы…');
checkTokens();
setInterval(checkTokens, 86_400_000);
if (process.env.BOT_SYNC_GIT) setInterval(() => logMemory('раз в час'), 3_600_000);
for (;;) {
  try {
    const job = await nextJob();
    if (job) {
      await runJob(job);
      continue;
    }
    const messages = await poll(20);
    if (!messages.length) continue;
    // An album arrives as several messages in a row: give the rest of it a moment to come.
    if (messages.some((message) => message.media_group_id)) messages.push(...(await poll(3)));
    await handle(messages);
  } catch (error) {
    console.error(`⚠️ ${error.message}`);
    await sleep(5000);
  }
}
