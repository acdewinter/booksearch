// The collection: the books you actually have, each tied to one or more
// files in the download folder, and how far each has been read.
//
// The files stay where they are. The collection only remembers which file
// belongs to which title, in <data>/collection.json:
//
//   books     a title (from Hardcover, or from the file's own details) and its files
//             An audiobook counts as one file, however many files it is made
//             of: a single m4b, a folder of mp3s, or loose parts. It can sit
//             beside an ebook of the same title, or be a title by itself.
//   expected  downloads that were asked for from a book's page, so the file
//             can be tied to that book by itself when it arrives
//   progress  per account, per file: where the reader app last was. An ebook
//             and an audiobook of one title each have their own; the app
//             carries the place from one to the other (see ../sync.js)
//
// The download folder is shared by everyone who can sign in, and so is the
// collection. Reading progress is kept per account.
//
// Files also come in from your own computer (see incoming()), and a file that
// is not an epub can be made into one beside it (see convert()), which is
// what the reader app opens.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { AudioError, PLAYABLE, readAudio } from '../audio.js';
import { CONVERTIBLE, ConvertError } from '../convert.js';
import { EpubError, readEpub, readEpubStructure } from '../epub.js';
import { fold, words } from '../match.js';
import { buildSync } from '../sync.js';
import { Zip, ZipError } from '../zip.js';

const SCAN_FRESH_MS = 2500;
const MAX_DEPTH = 5;
const MAX_FILES = 20000;
const EXPECT_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_EXPECTED = 500;
const COVER_EXTS = { '.jpg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif', '.avif': 'image/avif' };

const EBOOK = new Set([
  'epub', 'mobi', 'azw', 'azw3', 'azw4', 'prc', 'kfx', 'pdf', 'fb2', 'fbz', 'djvu', 'lit', 'lrf', 'pdb', 'chm', 'htmlz',
  'cbz', 'cbr', 'txt', 'rtf', 'doc', 'docx', 'odt',
]);
const AUDIO = new Set(['mp3', 'm4b', 'm4a', 'flac', 'ogg', 'opus', 'aac', 'wav', 'wma']);
const ARCHIVE = new Set(['zip', 'rar', '7z', 'tar', 'gz']);
const IMAGE = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif']);
const IMAGE_TYPES = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif' };
// A folder that is one disc or part of an audiobook belongs to the folder above it.
const DISC = /^(cd|disc|disk|part|volume|vol)[ ._-]*\d+([ ._-]*of[ ._-]*\d+)?$/i;
const MAX_TRACKS = 2000;
const MAX_PROBES = 6000;
// What is left free on the disk after unpacking an archive or taking in an upload.
const SPARE_BYTES = 200 * 1024 * 1024;
// What an upload or a conversion leaves behind when the app stops in the middle of it.
const LEFTOVER = /^\.(upload|convert)-[0-9a-f]+\.tmp$/;
const FAILED_SHOWN_MS = 60 * 60 * 1000;
// A scan of a book comes out of a conversion as pictures of its pages, with next to no text.
const MIN_TEXT = 300;

/** 2, 10, 1 in the order a person would put them, not as text. */
const natural = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

/** An error whose message is meant for the person using the app. */
export class CollectionError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

function writeJson(file, value) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

const text = (value, max = 500) => (typeof value === 'string' ? value.trim().slice(0, max) : '');
const number = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const dirOf = (relPath) => (relPath.includes('/') ? relPath.slice(0, relPath.lastIndexOf('/')) : '');

/** The folder an audio file's audiobook is: the one it is in, or the one above a "CD 2". Empty for the download folder itself. */
function audiobookDir(relPath) {
  const dir = dirOf(relPath);
  const parent = dirOf(dir);
  return parent && DISC.test(dir.slice(parent.length + 1)) ? parent : dir;
}

/**
 * Where the files of an archive go inside the folder it is unpacked into, so that the folder is
 * one audiobook whichever way the archive was packed: the folders every audio file sits in are
 * not repeated, discs each in a folder of their own ("CD 1", "Disc 2 of 9") stay that way, and
 * any other folders inside are folded into the names of the files, which keeps their order.
 * A picture from outside the audio's folder (a cover lying beside it) goes to the top.
 *
 * @param {string[]} wanted names in the archive
 * @returns {Array<[string, string[]]>} each name with the parts of its new path
 */
function unpackLayout(wanted) {
  // Every part of a name is made safe, so nothing can be written outside the new folder.
  // Archives made on Windows may use its slash between folders.
  const split = (name) => name.split(/[\\/]+/).map((part) => part.replace(/[\0-\x1f<>:"|?*]/g, '_').trim()).filter((part) => part && part !== '.' && part !== '..');
  const all = wanted.map((name) => ({ name, parts: split(name), audio: kindOf(formatOf(name)) === 'audio' })).filter((f) => f.parts.length);
  const audio = all.filter((f) => f.audio);

  let shared = audio.length ? audio[0].parts.slice(0, -1) : [];
  for (const f of audio) {
    let same = 0;
    while (same < shared.length && same < f.parts.length - 1 && f.parts[same] === shared[same]) same += 1;
    shared = shared.slice(0, same);
  }
  for (const f of all) {
    const within = f.parts.length > shared.length && shared.every((part, i) => f.parts[i] === part);
    f.rest = within ? f.parts.slice(shared.length) : f.parts.slice(-1);
  }

  const inDisc = (rest) => rest.length === 1 || (rest.length === 2 && DISC.test(rest[0]));
  const discs = audio.every((f) => inDisc(f.rest));
  const used = new Set();
  const out = [];
  for (const f of all) {
    const dirs = discs && inDisc(f.rest) ? f.rest.slice(0, -1) : [];
    const base = dirs.length ? f.rest[f.rest.length - 1] : f.rest.join(' - ');
    const ext = path.extname(base);
    let name = base;
    // Two files that would land on the same name both stay.
    for (let i = 2; used.has([...dirs, name].join('/').toLowerCase()); i += 1) name = `${base.slice(0, base.length - ext.length)} (${i})${ext}`;
    used.add([...dirs, name].join('/').toLowerCase());
    out.push([f.name, [...dirs, name]]);
  }
  return out;
}

/**
 * A file name from someone's computer, made safe to keep in the download folder: no folders, no
 * characters a file system refuses, not hidden, and not too long. Empty when nothing is left.
 */
function safeName(raw) {
  const base = String(raw || '').split(/[\\/]/).pop().normalize('NFC')
    .replace(/[\0-\x1f\x7f<>:"|?*]/g, '').replace(/\s+/g, ' ').trim().replace(/^[.\s]+/, '');
  const ext = path.extname(base);
  let stem = base.slice(0, base.length - ext.length).trim();
  while (stem && Buffer.byteLength(stem + ext) > 200) stem = stem.slice(0, -1).trim();
  return stem ? stem + ext : '';
}

/** Whether two files hold the same bytes. */
function sameBytes(a, b) {
  let fa;
  let fb;
  try {
    fa = fs.openSync(a, 'r');
    fb = fs.openSync(b, 'r');
    if (fs.fstatSync(fa).size !== fs.fstatSync(fb).size) return false;
    const one = Buffer.alloc(1024 * 1024);
    const two = Buffer.alloc(1024 * 1024);
    for (;;) {
      const got = fs.readSync(fa, one, 0, one.length, null);
      if (fs.readSync(fb, two, 0, two.length, null) !== got) return false;
      if (!got) return true;
      if (one.compare(two, 0, got, 0, got) !== 0) return false;
    }
  } catch {
    return false;
  } finally {
    if (fa !== undefined) fs.closeSync(fa);
    if (fb !== undefined) fs.closeSync(fb);
  }
}

/** A name without the numbers that tell its parts apart: "Heart-Part01.mp3" and "Heart-Part02.mp3" come out alike. */
const partSkeleton = (name) => fold(name).replace(/\d+/g, '#').replace(/\s+/g, ' ');

/** The kinds of file that count as an ebook, which are the ones that can be uploaded. */
export const EBOOK_FORMATS = [...EBOOK];

export function formatOf(name) {
  return path.extname(name).slice(1).toLowerCase();
}

/** What a file is, going by its extension: an ebook, audio, an archive, or something else. */
export function kindOf(format) {
  if (EBOOK.has(format)) return 'ebook';
  if (AUDIO.has(format)) return 'audio';
  if (ARCHIVE.has(format)) return 'archive';
  return 'other';
}

/**
 * A file name as words to look a book up with.
 *   "Aaron, Rachel - By a Silver Thread (retail) (epub).epub" -> "Aaron, Rachel - By a Silver Thread"
 */
export function nameQuery(name) {
  return path.basename(name, path.extname(name))
    .replace(/\s*[([{][^)\]}]*[)\]}]/g, ' ')
    .replace(/[_.]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** The same for a folder, whose name has no extension to take off. */
const folderQuery = (name) => nameQuery(`${name}.x`);

/** The facts kept about a title, from whatever described it. */
function bookFacts(source) {
  const series = source.series && text(source.series.name)
    ? { name: text(source.series.name, 200), position: number(source.series.position) }
    : null;
  return {
    title: text(source.title, 300) || 'Untitled',
    subtitle: text(source.subtitle, 300),
    authors: (Array.isArray(source.authors) ? source.authors : []).map((a) => text(a, 120)).filter(Boolean).slice(0, 8),
    series,
    year: number(source.year),
    pages: number(source.pages),
    description: text(source.description, 6000),
    slug: text(source.slug, 200),
    coverUrl: /^https?:\/\//i.test(text(source.cover, 1000)) ? text(source.cover, 1000) : '',
    color: /^#[0-9a-f]{3,8}$/i.test(text(source.color)) ? text(source.color) : '',
  };
}

const titleKey = (book) => `${fold(book.title).replace(/[^\p{L}\p{N}]+/gu, ' ').trim()}|${fold(book.authors[0] || '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim()}`;

export class Collection {
  /**
   * @param {object} o
   * @param {string} o.dataDir
   * @param {string} o.downloadDir the folder the files are in
   * @param {(url: string, stem: string) => Promise<{file: string, type: string} | null>} [o.fetchCover]
   *        fetch a cover image from Hardcover into `stem` + its extension
   * @param {import('../convert.js').Converter} [o.converter] makes epubs out of other ebooks; without it nothing is converted
   */
  constructor(o) {
    this.statePath = path.join(o.dataDir, 'collection.json');
    this.coverDir = path.join(o.dataDir, 'collection-covers');
    this.downloadDir = path.resolve(o.downloadDir);
    this.fetchCover = o.fetchCover || (async () => null);
    this.books = new Map();    // book id -> book
    this.expected = new Map(); // list command -> { hardcoverId, account, at }
    this.progress = {};        // account -> { file id -> { fraction, locator, updatedAt, device } }
    this.seq = 0;
    this.scanned = null;       // { at, files: Map<relative path, {path, name, size, mtimeMs}> }
    this.coverJobs = new Map();
    this.listeners = new Set();
    this.probes = new Map();    // "path|size|mtime" -> what readAudio() said, or the error it gave
    this.unpacking = new Map(); // archive path -> the promise of the folder it is unpacked into
    this.syncs = new Map();     // book id -> { key, sync }
    this.converter = o.converter || null;
    this.workDir = path.join(o.dataDir, 'convert-tmp');
    this.jobs = new Map();      // path of a file being made into an epub -> { path, name, format, state, error, ... }
    this.convertQueue = Promise.resolve(); // one conversion at a time
    this.convertedListeners = new Set();
  }

  load() {
    const saved = readJson(this.statePath);
    if (!saved || typeof saved !== 'object') return;
    this.seq = Number.isInteger(saved.seq) ? saved.seq : 0;
    for (const book of Array.isArray(saved.books) ? saved.books : []) {
      if (book && typeof book.id === 'string' && Array.isArray(book.files)) this.books.set(book.id, book);
    }
    const now = Date.now();
    for (const [command, entry] of Object.entries(saved.expected || {})) {
      if (entry && now - entry.at < EXPECT_MS) this.expected.set(command, entry);
    }
    if (saved.progress && typeof saved.progress === 'object') this.progress = saved.progress;
  }

  #save() {
    try {
      writeJson(this.statePath, {
        version: 1,
        seq: this.seq,
        books: [...this.books.values()],
        expected: Object.fromEntries(this.expected),
        progress: this.progress,
      });
    } catch (err) {
      console.error(`Could not save the collection: ${err.message}`);
    }
  }

  /** Call fn() whenever the collection changes, so open pages can be told. */
  onChange(fn) {
    this.listeners.add(fn);
  }

  #changed() {
    this.#save();
    this.#notify();
  }

  /** Something to show changed that is not kept in the collection's file: a new file in the folder, a conversion under way. */
  #notify() {
    for (const fn of this.listeners) fn();
  }

  // ------------------------------------------------------------ the folder

  /** Turn a path from a request into one inside the download folder, or null. */
  #inside(relative) {
    const rel = text(relative, 1000);
    if (!rel || rel.includes('\0')) return null;
    const abs = path.resolve(this.downloadDir, rel);
    if (abs !== this.downloadDir && !abs.startsWith(this.downloadDir + path.sep)) return null;
    return abs;
  }

  /** Every file in the download folder, by its path inside it. Looked at again every few seconds. */
  scan({ force = false } = {}) {
    if (!force && this.scanned && Date.now() - this.scanned.at < SCAN_FRESH_MS) return this.scanned.files;
    const files = new Map();
    const walk = (dir, rel, depth) => {
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (files.size >= MAX_FILES) return;
        if (entry.name.startsWith('.')) continue;
        const relPath = rel ? `${rel}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          if (depth < MAX_DEPTH) walk(path.join(dir, entry.name), relPath, depth + 1);
        } else if (entry.isFile() && !entry.name.endsWith('.part')) {
          try {
            const stat = fs.statSync(path.join(dir, entry.name));
            files.set(relPath, { path: relPath, name: entry.name, size: stat.size, mtimeMs: Math.round(stat.mtimeMs) });
          } catch {
            // gone again already
          }
        }
      }
    };
    walk(this.downloadDir, '', 0);
    this.scanned = { at: Date.now(), files };
    this.#relink(files);
    this.#refreshAudio(files);
    return files;
  }

  /** A file that was renamed or moved keeps its title: the one loose file of the same size takes its place. */
  #relink(files) {
    const taken = this.#taken();
    let changed = false;
    for (const book of this.books.values()) {
      for (const f of book.files) {
        if (f.audio || files.has(f.path)) continue;
        const same = [...files.values()].filter((c) => !taken.has(c.path) && c.size === f.size && formatOf(c.name) === f.format);
        if (same.length !== 1) continue;
        taken.add(same[0].path);
        f.path = same[0].path;
        changed = true;
      }
    }
    if (changed) this.#save();
  }

  // -------------------------------------------------------------- audiobooks

  /** Every path in the download folder that belongs to a title already. */
  #taken() {
    const taken = new Set();
    for (const book of this.books.values()) {
      for (const f of book.files) {
        if (!f.audio) {
          taken.add(f.path);
          continue;
        }
        for (const t of f.audio.tracks) taken.add(t.path);
        if (f.audio.archive) taken.add(f.audio.archive);
        if (f.audio.cover?.image) taken.add(f.audio.cover.image);
      }
    }
    return taken;
  }

  /** The folders that are audiobooks in the collection. What else lies in them (a cover, a note) is theirs. */
  #audioDirs() {
    const dirs = new Set();
    for (const book of this.books.values()) for (const f of book.files) if (f.audio?.folder) dirs.add(f.path);
    return dirs;
  }

  /**
   * Audio files by the folder they are an audiobook in. Files in the download folder itself are
   * left out: each of those is on its own until it is said which belong together.
   * @param {Iterable<object>} entries files as scan() lists them
   * @returns {Map<string, object[]>} folder -> its audio files, in playing order
   */
  #audioFolders(entries) {
    const groups = new Map();
    for (const f of entries) {
      if (kindOf(formatOf(f.name)) !== 'audio') continue;
      const dir = audiobookDir(f.path);
      if (!dir) continue;
      if (!groups.has(dir)) groups.set(dir, []);
      groups.get(dir).push(f);
    }
    for (const list of groups.values()) list.sort((a, b) => natural.compare(a.path, b.path));
    return groups;
  }

  /** What an audio file says about itself, read once and then remembered while the file stays as it is. */
  #probe(entry) {
    const key = `${entry.path}|${entry.size}|${entry.mtimeMs}`;
    let known = this.probes.get(key);
    if (!known) {
      try {
        known = { info: readAudio(path.join(this.downloadDir, entry.path)) };
      } catch (err) {
        known = { error: err instanceof AudioError ? err.message : 'This file could not be read.' };
      }
      this.probes.set(key, known);
      if (this.probes.size > MAX_PROBES) this.probes.delete(this.probes.keys().next().value);
    }
    return known;
  }

  /**
   * Put an audiobook together from its files.
   * @param {object[]} entries audio files as scan() lists them, in playing order
   * @param {object[]} [images] pictures lying next to them, one of which may be the cover
   * @returns {object | null} what is kept of it, or null when none of the files can be played
   */
  #buildAudio(entries, images = []) {
    const tracks = [];
    const probes = [];
    let skipped = 0;
    for (const entry of entries.slice(0, MAX_TRACKS)) {
      const known = this.#probe(entry);
      if (!known.info) {
        skipped += 1;
        continue;
      }
      tracks.push({ path: entry.path, size: entry.size, mtimeMs: entry.mtimeMs, duration: known.info.duration, title: '' });
      probes.push(known.info);
    }
    if (!tracks.length) return null;

    // The titles inside the files, unless they are no use: missing, or the same in every file.
    const own = probes.map((p) => p.title);
    const telling = own.every(Boolean) && (tracks.length === 1 || new Set(own).size === tracks.length);
    tracks.forEach((t, i) => {
      t.title = telling ? own[i] : path.basename(t.path, path.extname(t.path)).replace(/[_]+/g, ' ').trim();
    });

    // Chapters, counted from the start of the whole book: those a file marks itself, or else one per file.
    const chapters = [];
    let at = 0;
    tracks.forEach((t, i) => {
      if (probes[i].chapters.length) {
        for (const c of probes[i].chapters) chapters.push({ title: c.title || `Chapter ${chapters.length + 1}`, start: Math.round((at + c.start) * 1000) / 1000 });
      } else if (tracks.length > 1) {
        chapters.push({ title: t.title, start: Math.round(at * 1000) / 1000 });
      }
      at += t.duration;
    });

    let cover = null;
    const withArt = probes.findIndex((p) => p.hasCover);
    if (withArt >= 0) {
      cover = { track: withArt };
    } else if (images.length) {
      const named = images.filter((f) => /cover|folder|front/i.test(f.name));
      const pick = (named.length ? named : images).slice().sort((a, b) => b.size - a.size)[0];
      cover = { image: pick.path };
    }

    const first = probes[0];
    return {
      audio: {
        duration: Math.round(at * 1000) / 1000,
        tracks,
        chapters,
        cover: cover || undefined,
        skipped: skipped || undefined,
        stamp: tracks.map((t) => `${t.path}|${t.size}|${t.mtimeMs}`).join('\n'),
      },
      size: tracks.reduce((sum, t) => sum + t.size, 0),
      format: formatOf(tracks[0].path),
      // What the files say the book is. In an audiobook the "album" is the book and the "artist" its author.
      facts: {
        title: first.album || (tracks.length === 1 ? first.title : ''),
        authors: [first.albumArtist || first.artist].filter(Boolean).flatMap((a) => a.split(/\s*[;/]\s*|\s+&\s+/)).filter(Boolean).slice(0, 4),
        year: first.year,
      },
    };
  }

  /** The files a folder's audiobook is made of right now, and the pictures beside them. */
  #folderContents(dir, files) {
    const entries = this.#audioFolders(files.values()).get(dir) || [];
    const images = [...files.values()].filter((f) => IMAGE.has(formatOf(f.name)) && audiobookDir(f.path) === dir);
    return { entries, images };
  }

  /**
   * Audiobooks follow their files: a folder that gained or lost a file is read again, and an audio
   * file tied to a title by an older version becomes an audiobook that can be played.
   */
  #refreshAudio(files) {
    let changed = false;
    for (const book of this.books.values()) {
      for (const f of book.files) {
        if (f.audio?.folder) {
          const { entries, images } = this.#folderContents(f.path, files);
          if (!entries.length) continue; // gone: shown as missing, and found again if it comes back
          const stamp = entries.map((e) => `${e.path}|${e.size}|${e.mtimeMs}`).join('\n');
          if (stamp === f.audio.stamp) continue;
          const built = this.#buildAudio(entries, images);
          if (!built) continue;
          f.audio = { ...built.audio, folder: true, archive: f.audio.archive };
          f.size = built.size;
          f.format = built.format;
          f.hasCover = Boolean(built.audio.cover);
          changed = true;
        } else if (!f.audio && !f.plain && PLAYABLE.has(f.format) && files.has(f.path)) {
          const built = this.#buildAudio([files.get(f.path)]);
          if (built) {
            f.audio = { ...built.audio, folder: false };
            f.hasCover = Boolean(built.audio.cover);
          } else {
            f.plain = true;
          }
          changed = true;
        }
      }
    }
    if (changed) {
      this.syncs.clear();
      this.#save();
    }
  }

  // ------------------------------------------------------------- looking up

  #fileRecord(fileId) {
    for (const book of this.books.values()) {
      const file = book.files.find((f) => f.id === fileId);
      if (file) return { book, file };
    }
    return null;
  }

  #byPath(relPath) {
    for (const book of this.books.values()) {
      const file = book.files.find((f) => f.path === relPath || f.audio?.tracks.some((t) => t.path === relPath));
      if (file) return { book, file };
    }
    return null;
  }

  /**
   * Where a collected file is on disk, for sending it to the reader app.
   * @param {string} fileId
   * @param {number} [track] for an audiobook: which of its files, counted from 0
   */
  fileOnDisk(fileId, track = 0) {
    const found = this.#fileRecord(text(fileId, 40));
    if (!found) return null;
    const relPath = found.file.audio ? found.file.audio.tracks[track]?.path : found.file.path;
    const abs = relPath && this.#inside(relPath);
    if (!abs) return null;
    try {
      const stat = fs.statSync(abs);
      if (!stat.isFile()) return null;
      return { abs, size: stat.size, mtimeMs: Math.round(stat.mtimeMs), name: path.basename(relPath), format: formatOf(relPath) };
    } catch {
      return null;
    }
  }

  /** The title a file in the download folder belongs to, if it has one. */
  titleOfFile(relPath) {
    const found = this.#byPath(text(relPath, 1000));
    return found ? { id: found.book.id, title: found.book.title } : null;
  }

  byHardcoverId(hardcoverId) {
    for (const book of this.books.values()) if (book.hardcoverId === hardcoverId) return book;
    return null;
  }

  // ------------------------------------------------------------ what to show

  #publicFile(file, files) {
    if (file.audio) return this.#publicAudio(file, files);
    const onDisk = files.get(file.path);
    return {
      id: file.id,
      name: path.basename(file.path),
      path: file.path,
      format: file.format,
      kind: kindOf(file.format),
      size: onDisk?.size ?? file.size,
      addedAt: file.addedAt,
      // Changes when the file itself does, so the reader app knows to fetch it again.
      version: `${onDisk?.size ?? file.size}-${onDisk?.mtimeMs ?? 0}`,
      missing: !onDisk || undefined,
    };
  }

  /** An audiobook as the page and the reader app see it: one thing to play, with its files and chapters. */
  #publicAudio(file, files) {
    const { audio } = file;
    const tracks = audio.tracks.map((t) => {
      const onDisk = files.get(t.path);
      return {
        name: path.basename(t.path),
        title: t.title,
        format: formatOf(t.path),
        size: onDisk?.size ?? t.size,
        duration: t.duration,
        version: `${onDisk?.size ?? t.size}-${onDisk?.mtimeMs ?? 0}`,
        missing: !onDisk || undefined,
      };
    });
    const archive = audio.archive && files.get(audio.archive);
    return {
      id: file.id,
      name: path.basename(file.path),
      path: file.path,
      format: file.format,
      kind: 'audiobook',
      folder: audio.folder || undefined,
      size: tracks.reduce((sum, t) => sum + t.size, 0),
      addedAt: file.addedAt,
      version: crypto.createHash('sha1').update(tracks.map((t) => t.version).join(',')).digest('hex').slice(0, 12),
      missing: tracks.some((t) => t.missing) || undefined,
      duration: audio.duration,
      tracks,
      chapters: audio.chapters,
      skipped: audio.skipped,
      // The archive it was unpacked from, while that is still in the folder.
      archive: archive ? { name: archive.name, size: archive.size } : undefined,
    };
  }

  #coverStamp(book) {
    if (book.coverUrl) return crypto.createHash('sha1').update(book.coverUrl).digest('hex').slice(0, 10);
    const own = book.files.find((f) => f.hasCover);
    return own ? `f${own.id.slice(1)}` : '';
  }

  #publicBook(book, files, account) {
    const mine = this.progress[account] || {};
    let progress = null;
    // The ebook and the audiobook of a title each have a place; the newest is the one the title shows.
    const places = {};
    for (const f of book.files) {
      const p = mine[f.id];
      if (!p) continue;
      places[f.id] = p;
      if (!progress || p.updatedAt > progress.updatedAt) progress = { file: f.id, ...p };
    }
    return {
      id: book.id,
      hardcoverId: book.hardcoverId || undefined,
      title: book.title,
      subtitle: book.subtitle || undefined,
      authors: book.authors,
      series: book.series || undefined,
      year: book.year ?? undefined,
      pages: book.pages ?? undefined,
      description: book.description || undefined,
      slug: book.slug || undefined,
      color: book.color || undefined,
      cover: this.#coverStamp(book) || undefined,
      addedAt: book.addedAt,
      files: book.files.map((f) => this.#publicFile(f, files)),
      progress: progress || undefined,
      places: progress ? places : undefined,
    };
  }

  /**
   * What in the download folder has no title yet. A folder of audio files is one audiobook, listed
   * once; what else lies in such a folder (its cover, a note) is not listed at all.
   */
  #loose(files) {
    const taken = this.#taken();
    const free = [...files.values()].filter((f) => !taken.has(f.path));
    const groups = this.#audioFolders(free);
    const ownDirs = this.#audioDirs();
    const out = [];
    for (const [dir, entries] of groups) {
      // New files in a folder that is an audiobook already join it by themselves (see #refreshAudio).
      if (ownDirs.has(dir)) continue;
      out.push({
        path: dir,
        name: path.posix.basename(dir),
        size: entries.reduce((sum, e) => sum + e.size, 0),
        modifiedAt: Math.max(...entries.map((e) => e.mtimeMs)),
        format: formatOf(entries[0].name),
        kind: 'audiobook',
        folder: true,
        files: entries.length,
      });
    }
    for (const f of free) {
      const format = formatOf(f.name);
      const kind = kindOf(format);
      const dir = audiobookDir(f.path);
      const inAudiobook = dir && (groups.has(dir) || ownDirs.has(dir));
      if (inAudiobook && (kind === 'audio' || kind === 'other')) continue;
      out.push({ path: f.path, name: f.name, size: f.size, modifiedAt: f.mtimeMs, format, kind });
    }
    return out.sort((a, b) => b.modifiedAt - a.modifiedAt);
  }

  /** Everything the Collection page and the reader app show. */
  list(account) {
    const files = this.scan();
    return {
      books: [...this.books.values()].map((b) => this.#publicBook(b, files, account)).sort((a, b) => b.addedAt - a.addedAt),
      loose: this.#loose(files),
      conversions: this.conversions(files),
    };
  }

  /** The titles of the collection, for finding the one a new file belongs to. */
  titles() {
    return [...this.books.values()].map((b) => ({
      id: b.id,
      hardcoverId: b.hardcoverId || undefined,
      title: b.title,
      subtitle: b.subtitle || undefined,
      authors: b.authors,
      series: b.series || undefined,
      year: b.year ?? undefined,
      color: b.color || undefined,
      cover: this.#coverStamp(b) || undefined,
      has: [...new Set(b.files.map((f) => (f.audio ? 'audiobook' : f.format)))],
    }));
  }

  /** Which Hardcover books are in the collection, for the marks on the Library page: id -> formats. */
  owned() {
    const out = {};
    for (const book of this.books.values()) {
      if (book.hardcoverId) out[book.hardcoverId] = { id: book.id, formats: [...new Set(book.files.map((f) => f.format))] };
    }
    return out;
  }

  /** What is inside a zip, as far as an audiobook goes: its audio files and the pictures beside them. */
  #peekArchive(abs) {
    let zip;
    try {
      zip = Zip.open(abs);
    } catch (err) {
      return { problem: err instanceof ZipError ? err.message : 'This archive could not be opened.' };
    }
    try {
      const wanted = [];
      let audio = 0;
      let bytes = 0;
      for (const entry of zip.entries.values()) {
        const base = entry.name.split(/[\\/]/).pop();
        if (base.startsWith('.') || /^__MACOSX[\\/]/.test(entry.name)) continue;
        const format = formatOf(base);
        const isAudio = kindOf(format) === 'audio';
        if (!isAudio && !IMAGE.has(format)) continue;
        wanted.push(entry.name);
        bytes += entry.size;
        if (isAudio) audio += 1;
      }
      return { audio, bytes, wanted, protected: wanted.some((name) => zip.entries.get(name).encrypted) };
    } finally {
      zip.close();
    }
  }

  /**
   * What a loose file, or a loose folder of audio files, says about itself, and the words to look it up with.
   * @returns {{path: string, name: string, format: string, kind: string, size: number, embedded: object|null,
   *   query: string, problem?: string,
   *   audiobook?: {files: number, duration: number, skipped?: number, parts?: Array<{path: string, name: string}>},
   *   unpack?: {files: number, bytes: number}}}
   *   `audiobook`: it can be played as one. `parts`: other loose files that look like the rest of it.
   *   `unpack`: an archive that holds an audiobook, which is unpacked when it is added.
   */
  describeFile(relPath) {
    const abs = this.#inside(relPath);
    const files = this.scan();
    const rel = abs ? path.relative(this.downloadDir, abs).split(path.sep).join('/') : '';
    const known = rel && files.get(rel);

    if (!known) {
      // Not a file: perhaps a folder of audio files, which is one audiobook.
      const { entries, images } = rel ? this.#folderContents(rel, files) : { entries: [] };
      const taken = this.#taken();
      const free = entries.filter((e) => !taken.has(e.path));
      if (!free.length) throw new CollectionError('That file is no longer in the download folder.', 404);
      const built = this.#buildAudio(free, images);
      const name = path.posix.basename(rel);
      const out = {
        path: rel, name, format: formatOf(free[0].name), kind: 'audiobook', folder: true,
        size: free.reduce((sum, e) => sum + e.size, 0), embedded: null, query: folderQuery(name),
      };
      if (!built) {
        out.problem = `None of the ${free.length === 1 ? 'audio in this folder' : `${free.length} audio files in this folder`} can be played: ${this.#probe(free[0]).error}`;
        return out;
      }
      out.audiobook = { files: built.audio.tracks.length, duration: built.audio.duration, skipped: built.audio.skipped };
      if (built.facts.title) {
        out.embedded = { title: built.facts.title, authors: built.facts.authors, series: null, year: built.facts.year, hasCover: Boolean(built.audio.cover) };
        out.query = `${built.facts.title} ${built.facts.authors[0] || ''}`.trim();
      }
      return out;
    }

    const format = formatOf(known.name);
    const kind = kindOf(format);
    let embedded = null;
    let problem;
    let audiobook;
    let unpack;
    if (format === 'epub') {
      try {
        const meta = readEpub(abs);
        embedded = { title: meta.title, authors: meta.authors, series: meta.series, year: meta.year, hasCover: meta.hasCover };
      } catch (err) {
        problem = err instanceof EpubError ? err.message : 'This epub could not be read.';
      }
    } else if (kind === 'audio') {
      const built = this.#buildAudio([known]);
      if (built) {
        // Other loose files beside it whose names differ only in a number are the rest of the same book.
        const taken = this.#taken();
        const skeleton = partSkeleton(known.name);
        const parts = [...files.values()]
          .filter((f) => f.path !== known.path && !taken.has(f.path) && dirOf(f.path) === dirOf(known.path) && partSkeleton(f.name) === skeleton && /\d/.test(f.name))
          .sort((x, y) => natural.compare(x.path, y.path))
          .slice(0, MAX_TRACKS)
          .map((f) => ({ path: f.path, name: f.name, size: f.size }));
        audiobook = { files: 1, duration: built.audio.duration, parts: parts.length ? parts : undefined };
        if (built.facts.title) embedded = { title: built.facts.title, authors: built.facts.authors, series: null, year: built.facts.year, hasCover: Boolean(built.audio.cover) };
      } else {
        problem = this.#probe(known).error;
      }
    } else if (format === 'zip') {
      const inside = this.#peekArchive(abs);
      if (inside.problem) problem = inside.problem;
      else if (inside.audio && inside.protected) problem = 'This archive is protected with a password, so it cannot be unpacked here.';
      else if (inside.audio) unpack = { files: inside.audio, bytes: inside.bytes };
    }
    const query = embedded?.title
      ? `${embedded.title} ${embedded.authors[0] || ''}`.trim()
      : nameQuery(known.name);
    return {
      path: known.path, name: known.name, format, kind: audiobook || unpack ? 'audiobook' : kind, size: known.size,
      embedded, query, problem, audiobook, unpack,
    };
  }

  // -------------------------------------------------------------- changing

  /** The title a file is to be tied to: one that is there already, or a new one. */
  #titleFor(title, fallback) {
    const hardcoverId = Number.isInteger(title.hardcoverId) && title.hardcoverId > 0 ? title.hardcoverId : null;
    // Said outright: this title of the collection, such as the one whose ebook is there already.
    if (typeof title.book === 'string' && title.book) {
      const book = this.books.get(title.book);
      if (!book) throw new CollectionError('That title is no longer in the collection.', 404);
      return book;
    }
    const facts = hardcoverId || text(title.title) ? bookFacts(title) : bookFacts(fallback());
    let book = hardcoverId ? this.byHardcoverId(hardcoverId) : null;
    if (!book && !hardcoverId) {
      const key = titleKey(facts);
      book = [...this.books.values()].find((b) => !b.hardcoverId && titleKey(b) === key) || null;
    }
    if (book) {
      // A known title gets another file. Fresh facts from Hardcover replace the old ones.
      if (hardcoverId) Object.assign(book, facts);
      return book;
    }
    book = { id: `b${++this.seq}`, hardcoverId, ...facts, addedAt: Date.now(), files: [] };
    this.books.set(book.id, book);
    return book;
  }

  /**
   * Tie a file in the download folder to a title. A folder of audio files, or an audio file with
   * its other parts, is tied as one audiobook.
   *
   * @param {string} relPath the file or folder, as a path inside the download folder
   * @param {object} title   `{book}` for a title of the collection, `{hardcoverId, ...facts}` for a Hardcover
   *                         book, or `{...facts}` typed in or taken from the file; with none of these, the
   *                         file's own details are used
   * @param {object} [o]
   * @param {string[]} [o.parts]   other loose audio files that are the rest of this audiobook
   * @param {string} [o.archive]   the archive this folder was unpacked from, kept with it
   * @returns {object} the book as stored
   */
  attach(relPath, title = {}, o = {}) {
    const info = this.describeFile(relPath);
    const files = this.scan();

    // An audiobook: the files it is made of, in playing order.
    let built = null;
    if (info.folder) {
      const { entries, images } = this.#folderContents(info.path, files);
      const taken = this.#taken();
      built = this.#buildAudio(entries.filter((e) => !taken.has(e.path)), images);
      if (!built) throw new CollectionError(info.problem || 'Nothing in this folder can be played.');
    } else if (info.audiobook) {
      const wanted = new Set([info.path]);
      const taken = this.#taken();
      // A part of an audiobook that is given another title takes the rest of that audiobook along.
      const whole = this.#byPath(info.path)?.file.audio;
      if (whole && !whole.folder) for (const t of whole.tracks) if (files.has(t.path)) wanted.add(t.path);
      for (const part of Array.isArray(o.parts) ? o.parts.slice(0, MAX_TRACKS) : []) {
        const entry = files.get(text(part, 1000));
        if (entry && !taken.has(entry.path) && kindOf(formatOf(entry.name)) === 'audio') wanted.add(entry.path);
      }
      built = this.#buildAudio([...wanted].map((p) => files.get(p)).sort((a, b) => natural.compare(a.path, b.path)));
    }

    const existing = info.folder ? null : this.#byPath(info.path);
    if (existing) this.#detachRecord(existing.book, existing.file, { keepProgress: true });

    const book = this.#titleFor(title, () => {
      // No title given: the file speaks for itself.
      const e = info.embedded;
      return e?.title ? e : { title: info.folder ? folderQuery(info.name) : nameQuery(info.name) };
    });

    // Loose parts that arrive one at a time (a book asked for file by file) end up as one audiobook.
    const growing = built && !info.folder ? book.files.find((f) => f.audio && !f.audio.folder) : null;
    if (growing) {
      const all = new Map(growing.audio.tracks.filter((t) => files.has(t.path)).map((t) => [t.path, files.get(t.path)]));
      for (const t of built.audio.tracks) all.set(t.path, files.get(t.path));
      const joined = this.#buildAudio([...all.values()].sort((a, b) => natural.compare(a.path, b.path)));
      growing.audio = { ...joined.audio, folder: false };
      growing.path = joined.audio.tracks[0].path;
      growing.size = joined.size;
      growing.format = joined.format;
      growing.hasCover = Boolean(joined.audio.cover);
    } else {
      const file = {
        id: existing?.file.id || `f${++this.seq}`,
        path: info.path,
        size: built ? built.size : info.size,
        format: built ? built.format : info.format,
        hasCover: built ? Boolean(built.audio.cover) : Boolean(info.embedded?.hasCover),
        addedAt: Date.now(),
      };
      if (built) {
        file.audio = { ...built.audio, folder: Boolean(info.folder), archive: info.folder && o.archive ? o.archive : undefined };
        if (!info.folder) file.path = built.audio.tracks[0].path;
      }
      book.files.push(file);
    }
    this.syncs.delete(book.id);
    this.#changed();
    return book;
  }

  /**
   * Unpack the audiobook inside a zip into a folder beside it. Only the audio files and the
   * pictures come out. The archive itself is left as it is.
   * @returns {Promise<string>} the new folder, as a path inside the download folder
   */
  unpack(relPath) {
    const abs = this.#inside(relPath);
    const rel = abs ? path.relative(this.downloadDir, abs).split(path.sep).join('/') : '';
    if (!rel || !this.scan().has(rel)) return Promise.reject(new CollectionError('That file is no longer in the download folder.', 404));
    let job = this.unpacking.get(rel);
    if (!job) {
      job = this.#unpack(abs, rel).finally(() => this.unpacking.delete(rel));
      this.unpacking.set(rel, job);
    }
    return job;
  }

  async #unpack(abs, rel) {
    const inside = this.#peekArchive(abs);
    if (inside.problem) throw new CollectionError(inside.problem);
    if (!inside.audio) throw new CollectionError('There are no audio files in this archive.');
    if (inside.protected) throw new CollectionError('This archive is protected with a password, so it cannot be unpacked here.');
    try {
      const free = fs.statfsSync(this.downloadDir);
      if (free.bavail * free.bsize < inside.bytes + SPARE_BYTES) {
        throw new CollectionError('There is not enough room on the disk to unpack this archive.', 507);
      }
    } catch (err) {
      if (err instanceof CollectionError) throw err;
      // the room cannot be told here: try, and fail if it runs out
    }

    const parent = path.dirname(abs);
    const stem = path.basename(abs, path.extname(abs)).replace(/\s*\(audiobook\)\s*$/i, '').trim() || 'Audiobook';
    let target = path.join(parent, stem);
    for (let i = 2; fs.existsSync(target); i += 1) target = path.join(parent, `${stem} (${i})`);
    // Unpacked out of sight first: a folder half full is never taken for an audiobook.
    const work = path.join(parent, `.unpacking-${crypto.randomBytes(4).toString('hex')}`);
    const zip = Zip.open(abs);
    try {
      fs.mkdirSync(work, { recursive: true });
      for (const [name, parts] of unpackLayout(inside.wanted)) {
        const out = path.join(work, ...parts);
        if (!out.startsWith(work + path.sep)) continue;
        fs.mkdirSync(path.dirname(out), { recursive: true });
        await zip.extract(name, out);
      }
      fs.renameSync(work, target);
    } catch (err) {
      fs.rmSync(work, { recursive: true, force: true });
      if (err instanceof ZipError) throw new CollectionError(`The archive could not be unpacked: ${err.message}`);
      if (err.code === 'ENOSPC') throw new CollectionError('The disk filled up while unpacking this archive.', 507);
      throw err;
    } finally {
      zip.close();
    }
    this.scan({ force: true });
    return path.relative(this.downloadDir, target).split(path.sep).join('/');
  }

  /**
   * Tie a file to a title, unpacking it first when it is an archive with an audiobook inside.
   * @param {object} [o] as for attach(), and `keepArchive`: leave the archive in the folder once it is unpacked
   * @returns {Promise<object>} the book as stored
   */
  async attachAny(relPath, title = {}, o = {}) {
    const info = this.describeFile(relPath);
    if (!info.unpack) return this.attach(relPath, title, o);
    const folder = await this.unpack(info.path);
    let book;
    try {
      book = this.attach(folder, title, { archive: info.path });
    } catch (err) {
      // Nothing in it could be played after all: the folder that was just made goes again.
      fs.rmSync(this.#inside(folder), { recursive: true, force: true });
      this.scan({ force: true });
      throw err;
    }
    if (!o.keepArchive) {
      const record = book.files.find((f) => f.audio?.archive === info.path);
      if (record) this.dropArchive(record.id);
    }
    return book;
  }

  /** Delete the archive an audiobook was unpacked from. The audiobook itself stays. */
  dropArchive(fileId) {
    const found = this.#fileRecord(text(fileId, 40));
    const archive = found?.file.audio?.archive;
    if (!archive) throw new CollectionError('That audiobook has no archive in the folder any more.', 404);
    const abs = this.#inside(archive);
    // Only ever the zip that was unpacked, and only while the audiobook it became is whole.
    const files = this.scan({ force: true });
    if (found.file.audio.tracks.some((t) => !files.has(t.path))) {
      throw new CollectionError('Some of the unpacked files are missing, so the archive is kept.');
    }
    if (abs && formatOf(archive) === 'zip') fs.rmSync(abs, { force: true });
    delete found.file.audio.archive;
    this.scan({ force: true });
    this.#changed();
  }

  #detachRecord(book, file, { keepProgress = false } = {}) {
    book.files = book.files.filter((f) => f !== file);
    this.syncs.delete(book.id);
    if (!keepProgress) for (const mine of Object.values(this.progress)) delete mine[file.id];
    if (!book.files.length) {
      this.books.delete(book.id);
      this.#dropCovers(book.id);
    }
  }

  /** Untie a file from its title. The file stays in the folder. A title without files leaves the collection. */
  detach(fileId) {
    const found = this.#fileRecord(text(fileId, 40));
    if (!found) throw new CollectionError('That file is not in the collection.', 404);
    this.#detachRecord(found.book, found.file);
    this.#changed();
  }

  /** Take a title out of the collection. Its files stay in the folder. */
  remove(bookId) {
    const book = this.books.get(text(bookId, 40));
    if (!book) throw new CollectionError('That book is not in the collection.', 404);
    for (const file of [...book.files]) this.#detachRecord(book, file);
    this.books.delete(book.id);
    this.#dropCovers(book.id);
    this.#changed();
  }

  // ------------------------------------------------ files from your computer

  /** A name in a folder that no file has yet: "Book.epub", or "Book (2).epub" when that is taken. */
  #freeName(dir, name) {
    const ext = path.extname(name);
    const stem = name.slice(0, name.length - ext.length);
    let target = path.join(dir, name);
    for (let i = 2; fs.existsSync(target); i += 1) target = path.join(dir, `${stem} (${i})${ext}`);
    return target;
  }

  /** Remove what an upload or a conversion left behind when the app stopped in the middle of it. */
  tidy() {
    fs.rmSync(this.workDir, { recursive: true, force: true });
    const walk = (dir, depth) => {
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (entry.isDirectory()) {
          if (depth < MAX_DEPTH && !entry.name.startsWith('.')) walk(path.join(dir, entry.name), depth + 1);
        } else if (LEFTOVER.test(entry.name)) {
          fs.rmSync(path.join(dir, entry.name), { force: true });
        }
      }
    };
    walk(this.downloadDir, 0);
  }

  /**
   * Make room for a file that is being uploaded. It is written out of sight first, and only shows
   * up in the download folder, under its own name, once all of it has arrived and it is what its
   * name says.
   *
   * @param {string} fileName the name it has on the computer it comes from
   * @param {number} [bytes]  how large it is said to be
   * @returns {{name: string, format: string, tmp: string, keep: () => {path: string, existed: boolean}, discard: () => void}}
   *   write the file to `tmp`, then call keep() for its path inside the download folder (`existed`:
   *   the very same file was there already, and that one is kept), or discard().
   *   Throws CollectionError when the file is not one the collection takes.
   */
  incoming(fileName, bytes = 0) {
    const name = safeName(fileName);
    const format = formatOf(name);
    if (!name) throw new CollectionError('That file has no name it can be kept under.');
    if (kindOf(format) !== 'ebook') {
      throw new CollectionError(`“${name}” is not an ebook, so it cannot be uploaded here. Epubs, PDFs, Kindle files and documents can.`, 415);
    }
    try {
      fs.mkdirSync(this.downloadDir, { recursive: true });
      fs.accessSync(this.downloadDir, fs.constants.W_OK);
    } catch {
      throw new CollectionError('The download folder cannot be written to, so nothing can be uploaded.', 500);
    }
    try {
      const free = fs.statfsSync(this.downloadDir);
      if (bytes && free.bavail * free.bsize < bytes + SPARE_BYTES) {
        throw new CollectionError('There is not enough room on the disk for this file.', 507);
      }
    } catch (err) {
      if (err instanceof CollectionError) throw err;
      // the room cannot be told here: try, and fail if it runs out
    }

    const tmp = path.join(this.downloadDir, `.upload-${crypto.randomBytes(6).toString('hex')}.tmp`);
    const discard = () => fs.rmSync(tmp, { force: true });
    const keep = () => {
      try {
        if (format === 'epub') {
          try {
            readEpub(tmp);
          } catch (err) {
            throw new CollectionError(`“${name}” is not an epub that can be read${err instanceof EpubError ? `: ${err.message}` : '.'}`);
          }
        } else if (format === 'pdf') {
          const fd = fs.openSync(tmp, 'r');
          const head = Buffer.alloc(1024);
          const got = fs.readSync(fd, head, 0, head.length, 0);
          fs.closeSync(fd);
          if (!head.subarray(0, got).includes('%PDF-')) throw new CollectionError(`“${name}” is not a PDF, whatever its name says.`);
        }
        // Sent a second time: the copy that is there stays, and nothing is doubled.
        const there = path.join(this.downloadDir, name);
        if (fs.existsSync(there) && sameBytes(there, tmp)) {
          discard();
          return { path: name, existed: true };
        }
        const target = this.#freeName(this.downloadDir, name);
        fs.renameSync(tmp, target);
        this.scan({ force: true });
        this.#notify();
        return { path: path.basename(target), existed: false };
      } catch (err) {
        discard();
        throw err;
      }
    };
    return { name, format, tmp, keep, discard };
  }

  // --------------------------------------------------------- making an epub

  /** Called with { name, epub?: {path, name}, book?: {id, title}, error?: string } when a conversion ends. */
  onConverted(fn) {
    this.convertedListeners.add(fn);
  }

  #publicJob(job) {
    return {
      path: job.path, name: job.name, state: job.state, error: job.error || undefined, startedAt: job.startedAt || undefined,
      // How far calibre says it is, once it has said so.
      percent: job.state === 'working' && job.stage ? job.percent : undefined,
      stage: job.state === 'working' && job.stage ? job.stage : undefined,
    };
  }

  /** The files that are being made into an epub, waiting for it, or that could not be. */
  conversions(files = this.scan()) {
    const now = Date.now();
    for (const [key, job] of this.jobs) {
      // A failure is shown for a while, or until its file is gone.
      if (job.state === 'failed' && (now - job.endedAt > FAILED_SHOWN_MS || !files.has(key))) this.jobs.delete(key);
    }
    return [...this.jobs.values()].map((job) => this.#publicJob(job));
  }

  /**
   * Make an epub out of a file in the download folder: a PDF, a Kindle file, a document. The epub
   * is written beside it under the same name. When the file belongs to a title, the epub is added
   * to that title; otherwise it waits to be sorted like any new file.
   *
   * This only starts it: converting takes a while, one file at a time. See conversions() and onConverted().
   *
   * @param {string} relPath
   * @param {object} [o]
   * @param {boolean} [o.removeSource] delete the file once its epub is made (only while it belongs to no title)
   */
  convert(relPath, { removeSource = false } = {}) {
    const abs = this.#inside(relPath);
    const files = this.scan();
    const rel = abs ? path.relative(this.downloadDir, abs).split(path.sep).join('/') : '';
    const known = rel && files.get(rel);
    if (!known) throw new CollectionError('That file is no longer in the download folder.', 404);
    const format = formatOf(known.name);
    if (format === 'epub') throw new CollectionError('This file is an epub already.');
    if (!CONVERTIBLE.has(format)) throw new CollectionError(`${format ? format.toUpperCase() : 'These'} files cannot be made into an epub.`);
    if (!this.converter?.available) {
      throw new CollectionError('Calibre is not installed on the server, so files cannot be converted. DEPLOYMENT.md says how to add it.', 501);
    }
    const waiting = this.jobs.get(rel);
    if (waiting && waiting.state !== 'failed') return this.#publicJob(waiting);

    const job = {
      path: rel, name: known.name, format, state: 'waiting', error: '', removeSource, startedAt: 0, endedAt: 0,
      percent: 0, stage: '', stopping: new AbortController(), stopped: false,
    };
    this.jobs.set(rel, job);
    this.convertQueue = this.convertQueue.then(() => this.#convertNow(job)).catch((err) => console.error(err));
    this.#notify();
    return this.#publicJob(job);
  }

  /** Stop showing a conversion that failed, take back one that has not started yet, or stop the one under way. */
  dismissConversion(relPath) {
    const job = this.jobs.get(text(relPath, 1000));
    if (!job) return;
    if (job.state === 'working') {
      // It leaves the list once calibre has really gone (see #convertNow).
      job.stopped = true;
      job.stopping.abort();
      return;
    }
    this.jobs.delete(job.path);
    this.#notify();
  }

  async #convertNow(job) {
    if (this.jobs.get(job.path) !== job) return; // taken back while it waited
    job.state = 'working';
    job.startedAt = Date.now();
    this.#notify();

    const source = this.#inside(job.path);
    let work = null;
    let result = null;
    try {
      if (!source || !fs.existsSync(source)) throw new CollectionError('The file is no longer in the download folder.');
      fs.mkdirSync(this.workDir, { recursive: true });
      work = fs.mkdtempSync(path.join(this.workDir, 'job-'));
      const scratch = path.join(work, 'tmp');
      fs.mkdirSync(scratch);
      const made = path.join(work, 'book.epub');
      await this.converter.convert(source, made, {
        workDir: scratch,
        signal: job.stopping.signal,
        onProgress: ({ percent, stage }) => {
          const news = stage !== job.stage;
          job.percent = percent;
          job.stage = stage;
          if (news) {
            console.log(`Converting "${job.name}": ${stage} (${percent}%), ${Math.round((Date.now() - job.startedAt) / 1000)} s in.`);
            this.#notify();
          }
        },
      });

      // What came out has to be a book that can be read, with words in it.
      let letters = 0;
      try {
        readEpub(made);
        letters = readEpubStructure(made).spine.reduce((sum, s) => sum + s.chars, 0);
      } catch {
        throw new CollectionError('What calibre made of this file is not an epub that can be read.');
      }
      if ((job.format === 'pdf' || job.format === 'djvu') && letters < MIN_TEXT) {
        throw new CollectionError(`This ${job.format === 'pdf' ? 'PDF' : 'file'} holds pictures of its pages (a scan) and no text, so an epub of it would read no better.`);
      }

      // Beside the file it was made from. Copied in out of sight, then given its name in one step.
      const dir = path.dirname(source);
      const hidden = path.join(dir, `.convert-${crypto.randomBytes(6).toString('hex')}.tmp`);
      let target;
      try {
        await fs.promises.copyFile(made, hidden);
        target = this.#freeName(dir, `${path.basename(source, path.extname(source))}.epub`);
        fs.renameSync(hidden, target);
      } catch (err) {
        fs.rmSync(hidden, { force: true });
        throw new CollectionError(err.code === 'ENOSPC' ? 'The disk filled up while the epub was being saved.' : `The epub could not be saved in the download folder: ${err.message}`);
      }
      const epub = path.relative(this.downloadDir, target).split(path.sep).join('/');
      this.scan({ force: true });

      // The epub of a file that has a title belongs to that title too.
      const tied = this.#byPath(job.path);
      let book = null;
      if (tied && !tied.file.audio) {
        book = this.attach(epub, { book: tied.book.id });
      } else if (!tied && job.removeSource) {
        fs.rmSync(source, { force: true });
        this.scan({ force: true });
      }
      result = { name: job.name, epub: { path: epub, name: path.basename(epub) }, book: book ? { id: book.id, title: book.title } : undefined };
      this.jobs.delete(job.path);
    } catch (err) {
      const mine = err instanceof CollectionError || err instanceof ConvertError;
      if (!mine) console.error(err);
      if (job.stopped) {
        // Stopped by hand: nothing failed, and there is nothing to report.
        this.jobs.delete(job.path);
        console.log(`Converting "${job.name}" was stopped.`);
      } else {
        job.state = 'failed';
        job.endedAt = Date.now();
        job.error = mine ? err.message : 'Something went wrong on the server while converting.';
        result = { name: job.name, error: job.error };
        // What calibre itself said last, for whoever reads the log to find out why.
        const tail = String(err.output || '').trim().split(/\r?\n/).slice(-15).join('\n  ');
        if (tail) console.log(`Calibre's last words on "${job.name}":\n  ${tail}`);
      }
    } finally {
      if (work) fs.rmSync(work, { recursive: true, force: true });
    }
    this.#notify();
    if (result) for (const fn of this.convertedListeners) fn(result);
  }

  // ------------------------------------------------- downloads asked for a book

  /** Remember that a list command was asked for with a book in mind. */
  expect(command, hardcoverId, account) {
    const key = text(command, 500);
    if (!key || !Number.isInteger(hardcoverId)) return;
    this.expected.delete(key);
    this.expected.set(key, { hardcoverId, account, at: Date.now() });
    while (this.expected.size > MAX_EXPECTED) this.expected.delete(this.expected.keys().next().value);
    this.#save();
  }

  /**
   * A download finished. If it was asked for from a book's page, tie it to that book. An archive
   * with an audiobook inside is unpacked for it (and kept; it can be deleted from the book's page).
   * @param {{command: string, file: string}} item the finished queue entry
   * @param {(hardcoverId: number, account: string) => object | null} findBook the book's facts
   * @returns {Promise<object | null>} the book it was added to
   */
  async downloaded(item, findBook) {
    const entry = item.command && this.expected.get(item.command);
    if (!entry || !item.file) return null;
    this.expected.delete(item.command);
    const facts = findBook(entry.hardcoverId, entry.account);
    if (!facts) {
      this.#save();
      return null;
    }
    try {
      this.scan({ force: true });
      return await this.attachAny(item.file, { ...facts, hardcoverId: entry.hardcoverId }, { keepArchive: true });
    } catch (err) {
      console.error(`Could not add "${item.file}" to the collection: ${err.message}`);
      this.#save();
      return null;
    }
  }

  // --------------------------------------------------------------- progress

  getProgress(account, fileId) {
    return this.progress[account]?.[fileId] || null;
  }

  /**
   * Remember where the reader is. The newer of what is stored and what is sent wins,
   * so a phone that was offline for a while cannot wind a book back.
   * @returns {object} what is stored afterwards
   */
  setProgress(account, fileId, input) {
    const found = this.#fileRecord(text(fileId, 40));
    if (!found) throw new CollectionError('That file is not in the collection.', 404);
    const fraction = Number(input?.fraction);
    if (!Number.isFinite(fraction) || fraction < 0 || fraction > 1) throw new CollectionError('That is not a place in the book.');
    const now = Date.now();
    const updatedAt = Math.min(Number.isFinite(Number(input.updatedAt)) && Number(input.updatedAt) > 0 ? Number(input.updatedAt) : now, now);
    const mine = this.progress[account] || (this.progress[account] = {});
    const stored = mine[found.file.id];
    if (stored && stored.updatedAt >= updatedAt) return stored;

    const locator = {};
    const l = input.locator && typeof input.locator === 'object' ? input.locator : {};
    if (Number.isInteger(l.spine) && l.spine >= 0) locator.spine = l.spine;
    if (typeof l.href === 'string') locator.href = l.href.slice(0, 500);
    if (Number.isFinite(l.inner) && l.inner >= 0 && l.inner <= 1) locator.inner = l.inner;
    if (typeof l.chapter === 'string') locator.chapter = l.chapter.slice(0, 200);
    // An audiobook: the second of the whole recording, and which of its files that is in.
    if (Number.isFinite(l.position) && l.position >= 0) locator.position = Math.round(l.position * 100) / 100;
    if (Number.isInteger(l.track) && l.track >= 0) locator.track = l.track;

    mine[found.file.id] = {
      fraction,
      locator,
      updatedAt,
      device: text(input.device, 80),
      finished: fraction >= 0.995 || undefined,
    };
    this.#changed();
    return mine[found.file.id];
  }

  // ------------------------------------------------- reading and listening

  /**
   * How a title's ebook and its audiobook go together, so that the place in one can be found in
   * the other. Worked out once and kept while both stay as they are.
   * @returns {{ebook: string, audio: string, quality: 'chapters'|'rough', matched: number, chapters: number,
   *   duration: number, points: Array<[number, number]>, key: string} | null} null when the title has not got both
   */
  sync(bookId) {
    const book = this.books.get(text(bookId, 40));
    if (!book) return null;
    const files = this.scan();
    const ebook = book.files.find((f) => f.format === 'epub' && files.has(f.path));
    const audio = book.files.find((f) => f.audio && f.audio.tracks.every((t) => files.has(t.path)));
    if (!ebook || !audio) return null;
    const onDisk = files.get(ebook.path);
    const key = crypto.createHash('sha1').update(`2|${ebook.id}|${onDisk.size}|${onDisk.mtimeMs}|${audio.id}|${audio.audio.stamp}`).digest('hex').slice(0, 16);
    const known = this.syncs.get(book.id);
    if (known?.key === key) return known.sync;
    let sync = null;
    try {
      const built = buildSync(readEpubStructure(this.#inside(ebook.path)), { duration: audio.audio.duration, chapters: audio.audio.chapters });
      sync = { ebook: ebook.id, audio: audio.id, ...built, duration: audio.audio.duration, key };
    } catch (err) {
      if (!(err instanceof EpubError)) console.error(`Could not line up "${book.title}" with its audiobook: ${err.message}`);
    }
    this.syncs.set(book.id, { key, sync });
    return sync;
  }

  // ----------------------------------------------------------------- covers

  #dropCovers(bookId) {
    try {
      for (const name of fs.readdirSync(this.coverDir)) {
        if (name.startsWith(`${bookId}-`)) fs.rmSync(path.join(this.coverDir, name), { force: true });
      }
    } catch {
      // no covers were kept yet
    }
  }

  /**
   * A book's cover: Hardcover's if it has one, otherwise the one inside the epub.
   * Fetched or unpacked once, then kept.
   * @returns {Promise<{file: string, type: string} | null>}
   */
  async cover(bookId) {
    const book = this.books.get(text(bookId, 40));
    if (!book) return null;
    const stamp = this.#coverStamp(book);
    if (!stamp) return null;
    const stem = path.join(this.coverDir, `${book.id}-${stamp}`);
    for (const [ext, type] of Object.entries(COVER_EXTS)) {
      if (fs.existsSync(stem + ext)) return { file: stem + ext, type };
    }
    let job = this.coverJobs.get(stem);
    if (!job) {
      job = this.#makeCover(book, stem).finally(() => this.coverJobs.delete(stem));
      this.coverJobs.set(stem, job);
    }
    return job;
  }

  async #makeCover(book, stem) {
    fs.mkdirSync(this.coverDir, { recursive: true });
    if (book.coverUrl) {
      const fetched = await this.fetchCover(book.coverUrl, stem);
      if (fetched) return fetched;
    }
    const keep = (data, ext, type) => {
      // Kept under the stamp that was asked for, so it is found again next time.
      const tmp = `${stem}.tmp-${crypto.randomBytes(4).toString('hex')}`;
      fs.writeFileSync(tmp, data);
      fs.renameSync(tmp, stem + ext);
      return { file: stem + ext, type };
    };
    for (const f of book.files) {
      if (!f.hasCover) continue;
      try {
        if (f.audio) {
          // The picture inside one of the audio files, or the one lying next to them.
          const { cover } = f.audio;
          if (cover?.image) {
            const format = formatOf(cover.image);
            const abs = this.#inside(cover.image);
            if (!abs || !IMAGE_TYPES[format] || fs.statSync(abs).size > 12 * 1024 * 1024) continue;
            return keep(fs.readFileSync(abs), format === 'jpeg' ? '.jpg' : `.${format}`, IMAGE_TYPES[format]);
          }
          const track = f.audio.tracks[cover?.track ?? 0];
          const { art } = readAudio(this.#inside(track.path), { art: true });
          if (!art) continue;
          return keep(art.data, art.ext, art.type);
        }
        const { cover } = readEpub(this.#inside(f.path), { cover: true });
        if (!cover) continue;
        return keep(cover.data, cover.ext, cover.type);
      } catch {
        // try the next file
      }
    }
    return null;
  }
}

/**
 * The books of a Hardcover library that a file most likely is, best first.
 * A book counts when every telling word of its title is in the file's words;
 * the author's surname being there too puts it ahead.
 */
export function guessBooks(query, books, limit = 6) {
  const typed = words(query);
  if (!typed.length) return [];
  const exact = new Set(typed);
  // As in the search: a longer word may be the start of one in the file name ("ender" in "enders").
  const has = (w) => exact.has(w) || (w.length >= 4 && typed.some((t) => t.startsWith(w)));
  const scored = [];
  for (const book of books) {
    const title = words(book.title).filter((w) => w.length > 1);
    if (!title.length) continue;
    const hit = title.filter(has).length;
    const telling = title.filter((w) => w.length > 3);
    const allTelling = telling.length ? telling.every(has) : hit === title.length;
    if (!allTelling || hit === 0) continue;
    const surname = words(book.authors?.[0] || '').pop();
    const author = surname && has(surname) ? 1 : 0;
    scored.push({ book, score: hit / title.length + author * 2 + Math.min(title.length, 6) / 10 });
  }
  return scored.sort((a, b) => b.score - a.score).slice(0, limit).map((s) => s.book);
}
