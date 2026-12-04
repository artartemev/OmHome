// One command from a schedule message to posters, the website afisha and posts everywhere.
//
//   node automation/publish.mjs schedule.txt --photo kirtan=./kirtan.jpg --photo шляпа=./hat.jpg [--palette brown] [--send]
//   node automation/publish.mjs schedule.txt --ai-photo                      # короткий анонс Gemini развернёт сам, FLUX рисует фото
//   node automation/publish.mjs schedule.txt --poster "Мантра-йога=./ready.jpg"  # готовая афиша — как есть
//   node automation/publish.mjs free-text.txt                                   # свободный текст — Gemini разберёт
//   node automation/publish.mjs free-text.txt --photo a.jpg --photo b.jpg       # фото без подписи — по порядку событий
//
// One event = one post. A photo you attach (--photo) goes into the branded arch frame as is — nothing is searched
// or generated for that event. Without a photo, recurring events (kirtan) rotate through automation/photos/<type>/;
// --ai-photo only fills what is still missing.
// --site adds one more approval: commit + push public/events.json and posters so omhome.space updates.
// --only telegram,site,instagram,threads limits the run to those kinds of actions.
// Poster colour is fixed per event type (kirtan — teal, cinema — ocean, games — navy, …); --palette overrides it.
// Without --send it is a dry run: posters are rendered, public/events.json is updated and the posts are printed.
//
// With --send NOTHING goes out without your approval: every action — channel post, reposts, site update,
// Instagram post — is shown to you first (in Telegram with ✅/❌ buttons when
// TELEGRAM_APPROVAL_CHAT_ID is set, otherwise in the terminal) and runs only after ✅. See approval.mjs.
// ❌ on an event's post opens «Что поправить?»: reply with text and/or a photo — Gemini applies the edit, the poster,
// caption and site entry are rebuilt and the preview comes again; «🗑 Отменить анонс» drops the event everywhere.
//
// Env (only needed for --send):
//   TELEGRAM_BOT_TOKEN        token of the OmHome bot (admin in the channel)
//   TELEGRAM_CHANNEL_ID       @omhome_thai
//   TELEGRAM_APPROVAL_CHAT_ID your chat with the bot, where previews with ✅/❌ arrive
//   TELEGRAM_REPOST_CHAT_IDS  chats where the bot is a member, "id=Name,id=Name" (e.g. -1001234=Волшебный чат)
//   (Волшебный чат and @VeronikaKirpichenko get the whole week in one message — weekly.mjs)
//   IG_ACCESS_TOKEN (IG_USER_ID optional) Instagram post + story (see instagram.mjs)
//   THREADS_TOKEN                       Threads post from @artartemev (see threads.mjs)
//   GEMINI_API_KEY, CLOUDFLARE_*        for --ai-text / --ai-photo

import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  CATEGORY_PALETTE,
  daysText,
  foldIntoMain,
  formatPost,
  guessCategory,
  looksStrict,
  mergeRepeats,
  parseSchedule,
  todayIso,
  previousOf,
  toScheduleBlock,
  toSiteEvent,
  wantsOnePost
} from './announcement.mjs';
import { notify, requestPhoto, runWithApproval } from './approval.mjs';
import {
  editAnnouncement,
  generatePhoto,
  matchPhotos,
  fitDescription,
  rewriteDescription,
  structureAnnouncement
} from './gemini.mjs';
import { instagramConfigured, publishPost, toInstagramCaption } from './instagram.mjs';
import { publishThread, threadsConfigured, toThreadsText } from './threads.mjs';
import { markPoolPhotoUsed, pickPoolPhoto, rememberEventPhoto, rememberedEventPhoto } from './photo_pool.mjs';
import { renderPoster, storyFromPoster } from './poster/render.mjs';

const EVENTS_FILE = resolve('public/events.json');

// Any crash is told in the chat with its reason, not only as «упала (код 1)» from the bot.
process.on('uncaughtException', async (error) => {
  console.error(error);
  await notify(`⚠️ Ошибка: ${error.message}`.slice(0, 3500));
  process.exit(1);
});
const POSTERS_DIR = 'public/posters';
// Descriptions shorter than this are written out by Gemini (--ai-text auto).
const SHORT_DESCRIPTION = 200;

async function telegram(method, body, isForm = false) {
  const response = await fetch(`https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: 'POST',
    ...(isForm ? { body } : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  });
  const json = await response.json();
  if (!json.ok) throw new Error(`${method}: ${json.description}`);
  return json.result;
}

// Telegram allows 1024 characters under a photo (counted without the HTML tags). build() shortens the description to
// fit; if it still doesn't, the poster goes followed right away by its full text. Returns the poster message.
const CAPTION_LIMIT = 1024;
// The post is shortened to this, so the approval preview («Подтвердить? …» above the text) shows it whole as well.
const CAPTION_TARGET = 960;
const visibleLength = (html) => html.replace(/<[^>]+>/g, '').replace(/&(lt|gt|amp|quot);/g, ' ').length;

async function sendPhoto(chatId, posterPath, caption) {
  const fits = visibleLength(caption) <= CAPTION_LIMIT;
  const form = new FormData();
  form.set('chat_id', chatId);
  if (fits) {
    form.set('caption', caption);
    form.set('parse_mode', 'HTML');
  }
  form.set('photo', new Blob([await readFile(posterPath)], { type: 'image/jpeg' }), 'poster.jpg');
  const photo = await telegram('sendPhoto', form, true);
  if (!fits) {
    photo.textMessage = await telegram('sendMessage', {
      chat_id: chatId,
      text: caption,
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true }
    });
  }
  return photo;
}

const repostChats = () =>
  (process.env.TELEGRAM_REPOST_CHAT_IDS ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const [id, ...name] = entry.split('=');
      return { id: id.trim(), name: name.join('=').trim() || id.trim() };
    });

// Outward actions for one event, each approved separately. Fields are read from the state at approval time, so
// after an edit the preview and the post show the new version. Edits are offered until something of the event is out.
function eventActions(state) {
  const channel = process.env.TELEGRAM_CHANNEL_ID;
  const title = () => state.event.title;
  const editable = (action) =>
    Object.defineProperty(action, 'onEdit', { get: () => (state.published ? undefined : (edit) => editState(state, edit)) });
  const actions = [
    editable({
      kind: 'telegram',
      group: state,
      label: () => `📣 Пост в канал ${channel} — ${title()}`,
      image: () => state.posterPath,
      text: () => state.caption,
      run: async () => {
        state.channelMessage = await sendPhoto(channel, state.posterPath, state.caption);
        state.published = true;
        // The post's link goes to the afisha: the weekly announcement and the site link to it.
        if (/^@/.test(channel)) {
          state.event.post = `https://t.me/${channel.slice(1)}/${state.channelMessage.message_id}`;
          site.events = site.events.map((existing) => (existing.id === state.event.id ? { ...existing, post: state.event.post } : existing));
          await saveSite();
        }
      }
    }),
    ...repostChats().map((chat) =>
      editable({
        kind: 'telegram',
        group: state,
        label: () => `🔁 Репост в «${chat.name}» — ${title()}`,
        image: () => state.posterPath,
        text: () => state.caption,
        run: async () => {
          // Forward keeps the link to the channel; if the channel post was skipped, send the poster itself.
          if (state.channelMessage) {
            for (const message of [state.channelMessage, state.channelMessage.textMessage].filter(Boolean)) {
              await telegram('forwardMessage', { chat_id: chat.id, from_chat_id: channel, message_id: message.message_id });
            }
          } else {
            await sendPhoto(chat.id, state.posterPath, state.caption);
          }
          state.published = true;
        }
      })
    )
  ];
  return actions;
}

// Puts one event on omhome.space: events.json as it is in main plus this event only, and its posters. Other events
// of the run stay out until their own step is approved.
function siteAction(state) {
  return {
    kind: 'site',
    group: state,
    label: () => `🌐 Афиша на omhome.space — ${state.event.title}`,
    image: () => state.posterPath,
    text: () => `Добавлю «${state.event.title}» (${state.event.date} ${state.event.time}) в афишу сайта — Vercel пересоберёт его за пару минут.`,
    run: async () => {
      const git = (...args) => execFileSync('git', args, { stdio: 'inherit' });
      const entry = site.events.find((existing) => existing.id === state.event.id);
      const committed = JSON.parse(execFileSync('git', ['show', 'HEAD:public/events.json'], { encoding: 'utf8' }));
      committed.events = [...committed.events.filter((existing) => existing.id !== state.event.id), ...(entry ? [entry] : [])];
      committed.events.sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time));
      committed.updatedAt = new Date().toISOString().slice(0, 10);
      await writeFile(EVENTS_FILE, `${JSON.stringify(committed, null, 2)}\n`);
      const posters = [`${POSTERS_DIR}/${state.event.id}.jpg`, `${POSTERS_DIR}/${state.event.id}-story.jpg`].filter((path) => existsSync(path));
      // Its photo stays for next time («как всегда» → the same picture). Pool photos (kirtan) keep rotating instead.
      const remembered = await rememberEventPhoto(state.event.id.slice(11), state.photo).catch(() => null);
      if (remembered) posters.push(remembered);
      try {
        git('add', 'public/events.json', ...posters, 'automation/photos/history.json');
        // Nothing new for the site (the same event is already there) — nothing to commit, and that is fine.
        const staged = execFileSync('git', ['diff', '--cached', '--name-only'], { encoding: 'utf8' }).trim();
        if (staged) {
          git('commit', '-m', `Афиша: ${state.event.title}`);
          git('push', 'origin', 'HEAD:main');
        }
      } finally {
        await saveSite(); // the working copy keeps the whole run again
      }
      state.published = true;
    }
  };
}

// Instagram downloads the poster from omhome.space, so these run after the site update (and are not editable:
// the site already has this version of the poster).
function instagramActions(state) {
  if (!instagramConfigured()) return [];
  const caption = () => {
    const tags = (state.event.instagram ?? []).map((handle) => `@${handle}`).join(' ');
    return toInstagramCaption(state.caption, `${tags ? `\n\n${tags}` : ''}\n\nАдрес и запись — в шапке профиля и в Telegram: t.me/omhome_thai`);
  };
  // Only the post goes out; the story is shared by hand from the app (a shared post links back to it),
  // so after the post the bot sends a reminder with its link.
  return [
    {
      kind: 'instagram',
      group: state,
      label: () => `📸 Пост в Instagram — ${state.event.title}`,
      image: () => state.posterPath,
      text: caption,
      run: async () => {
        const link = await publishPost(state.posterPath, caption());
        await notify(`📱 Не забудь поделиться постом «${state.event.title}» в историю${link ? `:\n${link}` : ' — он уже в профиле omhome.cnx.'}`);
      }
    }
  ];
}

// Threads also takes the poster from omhome.space, so it goes after the site, next to Instagram. 500 characters at most:
// the post is cut to fit, with a link to the afisha and the channel at the end.
function threadsActions(state) {
  if (!threadsConfigured()) return [];
  const text = () => toThreadsText(state.caption, '\n\nАфиша: omhome.space · t.me/omhome_thai');
  return [
    {
      kind: 'threads',
      group: state,
      label: () => `🧵 Пост в Threads — ${state.event.title}`,
      image: () => state.posterPath,
      text,
      run: async () => {
        const link = await publishThread(state.posterPath, text());
        if (link) await notify(`🧵 «${state.event.title}» в Threads:\n${link}`);
      }
    }
  ];
}

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    photo: { type: 'string', multiple: true, default: [] },
    poster: { type: 'string', multiple: true, default: [] },
    site: { type: 'boolean', default: false },
    only: { type: 'string' },
    'ai-parse': { type: 'boolean', default: false },
    'photo-match': { type: 'string', default: 'order' },
    palette: { type: 'string' },
    'ai-text': { type: 'string', default: 'auto' },
    'ai-photo': { type: 'boolean', default: false },
    send: { type: 'boolean', default: false }
  }
});

if (!positionals[0]) {
  console.error('Usage: node automation/publish.mjs schedule.txt --photo <title>=<path> [--palette teal] [--send]');
  process.exit(1);
}

if (values.send) {
  if (!process.env.TELEGRAM_APPROVAL_CHAT_ID && !process.stdin.isTTY) {
    console.error('Нет TELEGRAM_APPROVAL_CHAT_ID и нет терминала для подтверждения — без одобрения ничего не отправляется.');
    process.exit(1);
  }
  for (const key of ['TELEGRAM_BOT_TOKEN', 'TELEGRAM_CHANNEL_ID']) {
    if (!process.env[key]) {
      console.error(`${key} is not set`);
      process.exit(1);
    }
  }
}

const byTitle = (entries) =>
  Object.fromEntries(
    entries.filter((entry) => entry.includes('=')).map((entry) => {
      const [title, ...path] = entry.split('=');
      return [title.trim().toLowerCase(), path.join('=')];
    })
  );
const photos = byTitle(values.photo);
const readyPosters = byTitle(values.poster);
const workDir = await mkdtemp(join(tmpdir(), 'omhome-'));
const states = [];
// Free text works too: if the message is not in the strict format (or --ai-parse), Gemini turns it into that format
// first, and the result is printed so you can see exactly how it was understood.
const message = await readFile(positionals[0], 'utf8');
// A request for one post goes through Gemini even in the strict format: one event gets the poster, the rest are only
// mentioned in its text (event.also).
let onePost = wantsOnePost(message);
let events = values['ai-parse'] || onePost ? [] : mergeRepeats(parseSchedule(message));
if (!looksStrict(events)) {
  let structured;
  try {
    structured = await structureAnnouncement(message, todayIso());
  } catch (error) {
    await notify(`⚠️ Не смог разобрать свободный текст — ${error.message}. Пришлите анонс в формате «дата время / название / описание».`);
    process.exit(1);
  }
  console.log(`\n🧠 Gemini разобрал анонс так:\n${structured}\n`);
  onePost ||= /^\s*ОДИН ПОСТ/i.test(structured);
  events = mergeRepeats(parseSchedule(structured));
  // Gemini answered with separate events anyway: the first one is the post, the others its mention.
  if (onePost) events = foldIntoMain(events);
  // A short summary, not the intermediate text: the post itself comes in the house format with the preview.
  if (events.length) {
    const list = events.map((event) => `• ${daysText(event)}, ${event.time} — ${event.title}${event.also ? `\n  + в тексте: ${event.also}` : ''}`);
    await notify(`🧠 Понял анонс: ${events.length === 1 ? 'одно событие' : `событий: ${events.length}`}\n${list.join('\n')}\n\n${events.length === 1 ? 'Превью поста придёт' : 'Превью постов придут'} следом.`);
  } else {
    await notify('⚠️ Не нашёл в тексте ни одного события с датой. Напишите, когда и что будет.');
  }
}
const defaults = JSON.parse(await readFile(resolve('automation/defaults.json'), 'utf8'));

// Photos attached without a title (--photo ./a.jpg ./b.jpg) go to the events in the same order as in the text:
// the first photo to the first event, and so on. Events here look alike, so guessing by the picture is unreliable;
// --photo-match ai lets Gemini choose instead (leftovers still go in order). The posters are approved anyway.
const loosePhotos = values.photo.filter((entry) => !entry.includes('='));
if (loosePhotos.length) {
  let match = events.map(() => -1);
  if (values['photo-match'] === 'ai') {
    try {
      match = await matchPhotos(events, loosePhotos);
    } catch (error) {
      console.warn(`⚠️  Gemini не подобрал фото, раскладываю по порядку — ${error.message}`);
    }
  }
  const used = new Set(match.filter((index) => index >= 0));
  const spare = loosePhotos.map((_, index) => index).filter((index) => !used.has(index));
  events.forEach((event, index) => {
    if (match[index] < 0 && spare.length) match[index] = spare.shift();
    if (match[index] >= 0 && !photos[event.title.toLowerCase()]) photos[event.title.toLowerCase()] = loosePhotos[match[index]];
  });
  console.log('📎 Фото по событиям:');
  for (const event of events) console.log(`   ${event.title} ← ${photos[event.title.toLowerCase()]?.split('/').pop() ?? 'без фото'}`);
}
// On the server the afisha starts from main exactly: an abandoned earlier run must not leave its event behind
// to be committed together with this one.
if (process.env.BOT_SYNC_GIT) {
  execFileSync('git', ['checkout', '--', 'public/events.json', 'automation/photos/history.json'], { stdio: 'inherit' });
  execFileSync('git', ['clean', '-fdq', POSTERS_DIR], { stdio: 'inherit' });
}
const site = JSON.parse(await readFile(EVENTS_FILE, 'utf8'));

async function saveSite() {
  site.events.sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time));
  site.updatedAt = new Date().toISOString().slice(0, 10);
  await writeFile(EVENTS_FILE, `${JSON.stringify(site, null, 2)}\n`);
}

const tracked = (path) => {
  try {
    execFileSync('git', ['ls-files', '--error-unmatch', path], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
};

// Removes an event from the afisha; its posters too, unless they are already on the site from an earlier run.
async function dropEvent(id) {
  site.events = site.events.filter((existing) => existing.id !== id);
  for (const path of [`${POSTERS_DIR}/${id}.jpg`, `${POSTERS_DIR}/${id}-story.jpg`]) {
    if (existsSync(path) && !tracked(path)) await rm(path);
  }
}

// Poster (post + story), channel caption and site entry from the current state of the event.
async function build(state) {
  const { event } = state;
  state.posterPath = undefined;
  if (state.readyPoster) {
    state.posterPath = `${POSTERS_DIR}/${event.id}.jpg`;
    if (resolve(state.readyPoster) !== resolve(state.posterPath)) await copyFile(state.readyPoster, state.posterPath);
    const storyPath = state.posterPath.replace(/\.jpg$/, '-story.jpg');
    if (!existsSync(storyPath) || state.rebuilt) await storyFromPoster(state.posterPath, storyPath);
  } else if (state.photo) {
    const out = `${POSTERS_DIR}/${event.id}`;
    await renderPoster({ ...event, photo: state.photo, palette: values.palette ?? CATEGORY_PALETTE[event.category], out });
    state.posterPath = `${out}.jpg`;
  } else {
    console.warn(`⚠️  ${event.title}: нет фото (--photo "${event.title}=path" или --ai-photo), афиша не собрана`);
  }
  state.caption = formatPost(event);
  await fitCaption(state);
  if (!state.posterPath) {
    site.events = site.events.filter((existing) => existing.id !== event.id);
    return;
  }
  state.captionFile = join(workDir, `${event.id}.html`);
  await writeFile(state.captionFile, state.caption);
  const siteEvent = toSiteEvent(event, state.posterPath ? `/${state.posterPath.replace(/^public\//, '')}` : undefined);
  site.events = [...site.events.filter((existing) => existing.id !== event.id), siteEvent];
}

// A long post (the plot of a play, say) is shortened by Gemini to fit under the poster instead of being split in two.
async function fitCaption(state) {
  const { event } = state;
  for (let attempt = 0; attempt < 3 && event.description; attempt++) {
    const over = visibleLength(state.caption) - CAPTION_TARGET;
    if (over <= 0) return;
    const maxChars = Math.max(80, event.description.length - over - 40 * attempt);
    try {
      event.description = await fitDescription(event, maxChars);
    } catch (error) {
      console.warn(`⚠️  ${event.title}: не удалось сократить текст — ${error.message}`);
      break;
    }
    state.caption = formatPost(event);
    console.log(`✂️  ${event.title}: текст сокращён, чтобы влезть под афишу (${visibleLength(state.caption)} знаков)`);
  }
  // Last resort without Gemini.
  const over = visibleLength(state.caption) - CAPTION_TARGET;
  if (over > 0 && event.description) {
    event.description = cutAtSentence(event.description, event.description.length - over - 1);
    state.caption = formatPost(event);
    console.warn(`✂️  ${event.title}: текст обрезан по предложению, чтобы влезть под афишу`);
  }
}

function cutAtSentence(text, maxChars) {
  const room = text.slice(0, Math.max(0, maxChars));
  const end = Math.max(room.lastIndexOf('. '), room.lastIndexOf('! '), room.lastIndexOf('? '), room.lastIndexOf('\n'));
  return (end > 0 ? room.slice(0, end + 1) : `${room}…`).trim();
}

// An edit from the approval dialogue: text goes to Gemini together with the announcement, a photo replaces the one in
// the arch frame. Everything is rebuilt; the preview is then asked again.
async function editState(state, { text, photo }) {
  const oldId = state.event.id;
  // «картинка: два человека у костра» / «нарисуй …» on its own is about the photo only: no text edit at all.
  const pictureOnly = text?.trim().match(/^(?:картинк[аеуой]|фото|изображени[ея])\s*[:—–-]\s*([\s\S]+)$|^(?:на)?рисуй\s+([\s\S]+)$/i);
  let wish = pictureOnly ? (pictureOnly[1] ?? pictureOnly[2]).trim() : undefined;
  if (text && !pictureOnly) {
    const answer = await editAnnouncement(toScheduleBlock(state.event), text, todayIso());
    const [edited] = parseSchedule(answer);
    if (!edited) throw new Error(`Gemini вернул анонс, который не читается:\n${answer}`);
    for (const warning of edited.warnings) console.warn(`⚠️  ${edited.title}: ${warning}`);
    edited.category = guessCategory(edited);
    // «картинка: …» from Gemini — the organizer wants another picture: FLUX draws it, the text stays as it is.
    const { picture, ...event } = edited;
    state.event = event;
    wish = picture;
  }
  {
    const { event } = state;
    if (wish && !photo) {
      await notify(`🎨 ${event.title}: рисую новое фото — «${wish}», это ~полминуты…`);
      try {
        photo = await generatePhoto(event, join(workDir, `${event.id}-${Date.now()}.png`), { wish });
      } catch (error) {
        await notify(`⚠️ ${event.title}: новое фото не получилось нарисовать — ${error.message}. Пришлите фото реплаем на превью.`);
      }
    }
  }
  if (photo) {
    state.photo = photo;
    state.readyPoster = undefined;
  }
  if (state.event.id !== oldId) await dropEvent(oldId);
  state.rebuilt = true;
  await build(state);
  await saveSite();
  console.log(`\n──── ${state.event.title} (после правки) ────\n${state.caption}`);
}

const live = () => states.filter((state) => !state.cancelled && state.posterPath);

for (const event of events) {
  for (const warning of event.warnings) console.warn(`⚠️  ${event.title}: ${warning}`);
  event.category = guessCategory(event);
  // How this kind of evening goes (a play reading: everyone takes a role) — Gemini tells it in the post.
  const haystack = [event.title, event.subtitle, event.description].filter(Boolean).join(' ').toLowerCase();
  event.formatNote = Object.entries(defaults.formats ?? {}).find(([key]) => haystack.includes(key))?.[1];
  // «Кровь на часовой башне как всегда» — no text given, but the event was announced before: its last text (retold
  // anew) and subtitle are taken from the site instead of a generic one.
  // Kinds with a standard text of their own (kirtan) keep it: their last post may carry one-off news.
  const previous = event.description || defaults.descriptions[event.category] ? undefined : previousOf(event, site.events);
  if (previous) {
    event.subtitle ??= previous.subtitle;
    event.description = previous.description;
    try {
      event.description = await rewriteDescription(event, 'vary');
    } catch (error) {
      console.warn(`⚠️  ${event.title}: прошлый текст без пересказа — ${error.message}`);
    }
    console.log(`♻️  ${event.title}: текст взят из анонса ${previous.date} и пересказан заново`);
  }
  const standardText = Boolean(previous) || (!event.description && Boolean(defaults.descriptions[event.category]));
  // "As usual" events get the standard text, retold by Gemini each time so the posts don't repeat word for word.
  if (!event.description && defaults.descriptions[event.category]) {
    event.description = defaults.descriptions[event.category];
    try {
      event.description = await rewriteDescription(event, 'vary');
      console.log(`✍️  ${event.title}: стандартное описание пересказано заново`);
    } catch (error) {
      console.warn(`⚠️  ${event.title}: стандартное описание без пересказа — ${error.message}`);
    }
  }

  // --ai-text auto (default): a short note («квартирник в пятницу, приносите инструменты») becomes 1–2 paragraphs;
  // a full text is kept, only a paragraph about the evening itself is added when it tells just the play or film.
  // --ai-text polish|expand|shorten applies to every event, --ai-text off — never.
  const auto = (event.description ?? '').length < SHORT_DESCRIPTION ? 'expand' : standardText ? null : 'frame';
  const aiText = values['ai-text'] === 'auto' ? auto : values['ai-text'];
  if (aiText && aiText !== 'off') {
    const before = event.description;
    try {
      event.description = await rewriteDescription(event, aiText);
      if (aiText === 'expand') console.log(`✍️  ${event.title}: короткий анонс развёрнут в текст`);
      if (aiText === 'frame' && event.description !== before) console.log(`✍️  ${event.title}: добавлено, как пройдёт встреча`);
    } catch (error) {
      console.warn(`⚠️  ${event.title}: текст оставлен как есть — ${error.message}`);
    }
  }

  const readyPoster = readyPosters[event.title.toLowerCase()];
  let photo = readyPoster ? undefined : photos[event.title.toLowerCase()];
  // Recurring events (kirtan) without an attached photo take the next one from automation/photos/<category>/.
  if (!readyPoster && !photo) {
    photo = await pickPoolPhoto(event.category);
    if (photo) console.log(`🖼  ${event.title}: фото из ротации — ${photo.split('/').pop()}`);
  }
  // The same event again: the photo of its last poster, not a new drawing.
  if (!readyPoster && !photo) {
    photo = rememberedEventPhoto(event.id.slice(11));
    if (photo) console.log(`🖼  ${event.title}: фото как в прошлый раз`);
  }
  if (!readyPoster && !photo && values['ai-photo']) {
    await notify(`🎨 ${event.title}: фото не приложено — рисую (FLUX), это ~полминуты…`);
    try {
      photo = await generatePhoto(event, join(workDir, `${event.id}.png`));
      console.log(`🎨 ${event.title}: фото сгенерировано`);
    } catch (error) {
      await notify(`⚠️ ${event.title}: фото не получилось нарисовать — ${error.message}`);
      // Nothing drawn: you get the prompt, draw the picture yourself and send it back.
      if (error.prompt && values.send) {
        photo = await requestPhoto(
          `🎨 ${event.title}: нарисуйте фото сами (Gemini, Midjourney…) по этому промпту и пришлите его сюда — поставлю в афишу.\n\n${error.prompt}`
        );
      }
    }
  }

  const state = { event, photo, readyPoster };
  await build(state);
  if (photo && !readyPoster) await markPoolPhotoUsed(resolve(photo), event.date);
  states.push(state);
  if (!state.posterPath) {
    await notify(`⚠️ ${event.title}: афиша не собрана — нет фото. Пришлите анонс ещё раз вместе с фото.`);
  }

  console.log(`\n──── ${event.title} ────\n${state.caption}`);
  if (state.posterPath) console.log(`🖼  ${state.posterPath}`);
}
await saveSite();

const ready = states.filter((state) => state.posterPath);

const actions = [];
if (values.send) {
  // Friendly chats (Волшебный чат) and partners (@VeronikaKirpichenko) get the whole week in one message on /week
  // (weekly.mjs), not a post per announcement.

  // On the server the site is updated by a push with GITHUB_TOKEN; without it the push (and Instagram, which takes the
  // poster from the site) can only fail — say so once instead of offering them.
  const canPushSite = !process.env.BOT_SYNC_GIT || Boolean(process.env.GITHUB_TOKEN);
  if (values.site && ready.length && !canPushSite) {
    await notify('ℹ️ Сайт и Instagram пропускаю: на сервере нет GITHUB_TOKEN. Пост в канал — как обычно.');
  }

  // Each announcement goes through its own steps in order — channel, site, Instagram, Threads — so every event gets its own
  // site preview (one shared step for several events showed only the first poster and looked like the rest were skipped).
  for (const state of ready) {
    actions.push(...eventActions(state));
    if (canPushSite) actions.push(...(values.site ? [siteAction(state)] : []), ...instagramActions(state), ...threadsActions(state));
  }
}

// --only instagram,site — ask only about these kinds (e.g. Instagram for an event already posted to Telegram).
const onlyKinds = values.only?.split(',').map((kind) => kind.trim());
const selected = onlyKinds ? actions.filter((action) => onlyKinds.includes(action.kind)) : actions;

if (selected.length) {
  const results = await runWithApproval(selected, {
    // «🗑 Отменить анонс»: the event leaves the afisha (unless it is already published somewhere).
    onCancel: async (state) => {
      state.cancelled = true;
      if (!state.published) {
        await dropEvent(state.event.id);
        await saveSite();
      }
    }
  });
  const count = (status) => results.filter((result) => result.status === status).length;
  console.log(
    `\nИтого: выполнено ${count('done')}, пропущено ${count('skipped')}, отменено ${count('cancelled')}, с ошибкой ${count('failed')}`
  );
}

console.log(`\n📅 ${EVENTS_FILE} обновлён: в афише ${live().length} из ${states.length} событ.`);
