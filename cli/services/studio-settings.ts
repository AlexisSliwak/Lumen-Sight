import {randomUUID} from 'node:crypto';
import {closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, renameSync, unlinkSync, writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {acquireDirectory, writeLockedFile} from './directory-lock.js';
import {
  defaults, exportPreferences, importPreferences, maximumPreferenceBytes, preferenceFormat, preferences, savedPreferences, type Preferences,
} from '../../shared/preferences.js';

export interface Bounds {x: number; y: number; width: number; height: number}
export interface Placement extends Bounds {maximized: boolean}

export function readSmallFile(path: string): string {
  if (!lstatSync(path).isFile()) throw new Error('Choose a regular preferences file.');
  const fd = openSync(path, 'r');
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > maximumPreferenceBytes) throw new Error('File too large.');
    const buffer = Buffer.alloc(maximumPreferenceBytes + 1);
    if (readSync(fd, buffer) !== stat.size) throw new Error('File changed.');
    return buffer.toString('utf8', 0, stat.size);
  } finally { closeSync(fd); }
}

function write(path: string, contents: string): void {
  const temp = path + '.' + randomUUID() + '.tmp';
  try {
    mkdirSync(dirname(path), {recursive: true, mode: 0o700});
    writeFileSync(temp, contents, {flag: 'wx', mode: 0o600});
    renameSync(temp, path);
  } catch {
    try { unlinkSync(temp); } catch { /* No unfinished file. */ }
    throw new Error('Could not save preferences. Check free space and access to your settings folder, then retry.');
  }
}

async function lockedPreferences(directory: string, edit: (file: string) => void | Promise<void>) {
  mkdirSync(directory, {recursive: true, mode: 0o700});
  const file = join(directory, 'preferences.json');
  const release = await acquireDirectory(file + '.lock', 3000, 'Settings are busy in another window. Try again.');
  try { await edit(file); }
  finally { await release(); }
}

function isEditorFile(file: string) {
  try {
    const raw: unknown = JSON.parse(readSmallFile(file));
    if (!raw || typeof raw !== 'object' || !('value' in raw) || !('answered' in raw) ||
        typeof raw.answered !== 'boolean' || !('dismissed' in raw) || typeof raw.dismissed !== 'string' ||
        Object.keys(raw).some(key => !['value', 'answered', 'dismissed', 'downloads'].includes(key)) ||
        ('downloads' in raw && typeof raw.downloads !== 'boolean')) return false;
    const value = savedPreferences(raw.value);
    return raw.answered || !value.automaticChecks;
  } catch { return false; }
}

/** Older standalone installations used the same path as Studio, with a
 * different envelope. Keep their permissions exclusive to the editor. */
export async function separateEditorPreferences(directory: string) {
  if (!isEditorFile(join(directory, 'preferences.json'))) return;
  try {
    await lockedPreferences(directory, file => {
      const target = join(directory, 'editor', 'preferences.json');
      if (existsSync(target) || !isEditorFile(file)) return;
      mkdirSync(dirname(target), {recursive: true, mode: 0o700});
      renameSync(file, target);
    });
  } catch {
    // A locked or read-only profile must not prevent launch. Both readers
    // show a warning and disable automatic updates for unrecognized data.
  }
}

interface UpdateChoices {
  readonly askForUpdates: boolean;
  readonly automaticDownloads: boolean;
}
const answered: UpdateChoices = {askForUpdates: false, automaticDownloads: false};

/** Only nonsecret preferences cross channels. Credentials and controller state stay in their profiles. */
export function loadPreferences(directory: string) {
  try {
    const source = readSmallFile(join(directory, 'preferences.json'));
    const stored: unknown = JSON.parse(source);
    if (!stored || typeof stored !== 'object' || !('studio' in stored)) {
      // Existing v1 files were written after a choice. Never opt them into downloads.
      return {value: importPreferences(source), warning: '', ...answered};
    }
    const {studio} = stored;
    if (!('format' in stored) || stored.format !== preferenceFormat || !('preferences' in stored) ||
        Object.keys(stored).length !== 3 || !studio || typeof studio !== 'object' ||
        !('askForUpdates' in studio) || typeof studio.askForUpdates !== 'boolean' ||
        !('automaticDownloads' in studio) || typeof studio.automaticDownloads !== 'boolean' ||
        Object.keys(studio).length !== 2) throw new Error('Invalid update choices.');
    const value = preferences(stored.preferences);
    if (studio.askForUpdates && value.automaticChecks || studio.automaticDownloads && !value.automaticChecks) {
      throw new Error('Inconsistent update choices.');
    }
    return {value, warning: '', askForUpdates: studio.askForUpdates, automaticDownloads: studio.automaticDownloads};
  } catch (error) {
    const missing = error instanceof Error && 'code' in error && error.code === 'ENOENT';
    return {value: defaults, automaticDownloads: false, askForUpdates: missing, warning: missing ? '' :
      'Could not load preferences. Defaults are in use. Import a saved copy or restore defaults.'};
  }
}

function preferenceContents(value: Preferences, choices: UpdateChoices) {
  // Store local permissions atomically with the settings they qualify. Portable
  // exports never transfer permission to download files to another computer.
  const studio = {askForUpdates: !value.automaticChecks && choices.askForUpdates,
    automaticDownloads: value.automaticChecks && choices.automaticDownloads};
  return studio.askForUpdates || studio.automaticDownloads
    ? JSON.stringify({format: preferenceFormat, preferences: preferences(value), studio}) + '\n'
    : exportPreferences(value);
}

export function savePreferences(directory: string, value: Preferences, choices: UpdateChoices = answered): void {
  write(join(directory, 'preferences.json'), preferenceContents(value, choices));
}

type Saved = ReturnType<typeof loadPreferences>;

export async function editPreferences(directory: string, edit: (saved: Saved) => UpdateChoices & {value: Preferences}) {
  await lockedPreferences(directory, async file => {
    const saved = loadPreferences(directory);
    if (saved.warning && isEditorFile(file) && !existsSync(join(directory, 'editor', 'preferences.json'))) {
      throw new Error('Could not move editor preferences. Check folder permissions and reopen LumenSight.');
    }
    const next = edit(saved);
    try {
      await writeLockedFile(file, preferenceContents(next.value, next));
    } catch {
      throw new Error('Could not save preferences. Check free space and access to your settings folder, then retry.');
    }
  });
}

type WindowName = 'studio' | 'study';
/** A closed Light study still has its own placement. Only forget these two files. */
export function clearPlacements(directory: string): void {
  for (const name of ['studio-window.json', 'study-window.json']) {
    try { unlinkSync(join(directory, name)); }
    catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
        throw new Error('Could not reset window positions. Check access to your profile and retry.');
      }
    }
  }
}

export function savePlacement(directory: string, name: WindowName, placement: Placement): void {
  write(join(directory, name + '-window.json'), JSON.stringify(placement));
}

export function loadPlacement(directory: string, name: WindowName): Placement | undefined {
  try {
    const p: unknown = JSON.parse(readSmallFile(join(directory, name + '-window.json')));
    if (!p || typeof p !== 'object' || !('maximized' in p) || typeof p.maximized !== 'boolean' ||
        !('x' in p) || typeof p.x !== 'number' || !('y' in p) || typeof p.y !== 'number' ||
        !('width' in p) || typeof p.width !== 'number' || !('height' in p) || typeof p.height !== 'number' ||
        ![p.x, p.y, p.width, p.height].every(Number.isSafeInteger) || p.width <= 0 || p.height <= 0) return;
    return {x: p.x, y: p.y, width: p.width, height: p.height, maximized: p.maximized};
  } catch { return undefined; }
}

export function restorePlacement(saved: Placement | undefined, primary: Bounds, areas: readonly Bounds[]) {
  let screen = primary;
  let coverage = 0;
  if (saved) {
    for (const area of areas) {
      const dx = Math.min(area.x + area.width, saved.x + saved.width) - Math.max(area.x, saved.x);
      const dy = Math.min(area.y + area.height, saved.y + saved.height) - Math.max(area.y, saved.y);
      if (dx > 0 && dy > 0 && dx * dy > coverage) {
        screen = area;
        coverage = dx * dy;
      }
    }
  }
  const width = Math.min(screen.width, Math.max(800, saved?.width ?? 1440));
  const height = Math.min(screen.height, Math.max(560, saved?.height ?? 938));
  const x = saved && coverage ? Math.max(screen.x, Math.min(saved.x, screen.x + screen.width - width))
    : screen.x + Math.floor((screen.width - width) / 2);
  const y = saved && coverage ? Math.max(screen.y, Math.min(saved.y, screen.y + screen.height - height))
    : screen.y + Math.floor((screen.height - height) / 2);
  return {x, y, width, height, minWidth: Math.min(800, screen.width), minHeight: Math.min(560, screen.height)};
}
