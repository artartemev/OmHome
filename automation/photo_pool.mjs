// Rotating photos for recurring events without an attached photo (e.g. the Saturday kirtan).
// automation/photos/<category>/ holds the pool; automation/photos/history.json remembers when each photo was used,
// so every time the least recently used one is taken and the same photo never appears twice in a row.

import { existsSync } from 'node:fs';
import { copyFile, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const ROOT = resolve('automation/photos');
const HISTORY = join(ROOT, 'history.json');

async function readHistory() {
  try {
    return JSON.parse(await readFile(HISTORY, 'utf8'));
  } catch {
    return {};
  }
}

export async function pickPoolPhoto(category) {
  let files;
  try {
    files = (await readdir(join(ROOT, category))).filter((file) => /\.(jpe?g|png|webp)$/i.test(file)).sort();
  } catch {
    return null;
  }
  if (!files.length) return null;
  const history = (await readHistory())[category] ?? {};
  // Never used first, then the oldest use.
  files.sort((a, b) => (history[a] ?? '').localeCompare(history[b] ?? ''));
  return join(ROOT, category, files[0]);
}

export async function markPoolPhotoUsed(photoPath, date) {
  if (!photoPath?.startsWith(ROOT)) return;
  const [category, file] = photoPath.slice(ROOT.length + 1).split('/');
  const history = await readHistory();
  history[category] = { ...(history[category] ?? {}), [file]: date };
  await writeFile(HISTORY, `${JSON.stringify(history, null, 2)}\n`);
}

// The photo of the last announcement of an event (without a pool of its own), kept so that next time «как всегда»
// gets the same picture instead of a new FLUX drawing: automation/photos/events/<slug>.jpg.
export const eventPhotoPath = (slug) => join(ROOT, 'events', `${slug}.jpg`);

export function rememberedEventPhoto(slug) {
  const path = eventPhotoPath(slug);
  return existsSync(path) ? path : null;
}

export async function rememberEventPhoto(slug, photoPath) {
  if (!photoPath || photoPath.startsWith(ROOT)) return null; // pool photos and the remembered one itself stay as they are
  await mkdir(join(ROOT, 'events'), { recursive: true });
  const path = eventPhotoPath(slug);
  await copyFile(photoPath, path);
  return path;
}
