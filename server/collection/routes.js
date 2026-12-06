// The /api/collection/* endpoints: what the Collection page shows and
// changes, and what the reader app on a phone fetches (the list, the files,
// the covers) and reports back (how far a book has been read). Also where a
// file from your own computer is taken in, and made into an epub if asked.

import fs from 'node:fs';
import path from 'node:path';
import { hardcoverIdOf, readJsonBody } from '../auth.js';
import { CONVERTIBLE } from '../convert.js';
import { coverStamp } from '../hardcover/service.js';
import { CollectionError, EBOOK_FORMATS, guessBooks } from './store.js';

const FILE_TYPES = {
  epub: 'application/epub+zip',
  pdf: 'application/pdf',
  mobi: 'application/x-mobipocket-ebook',
  azw3: 'application/vnd.amazon.ebook',
  cbz: 'application/vnd.comicbook+zip',
  mp3: 'audio/mpeg',
  m4b: 'audio/mp4',
  m4a: 'audio/mp4',
  mp4: 'audio/mp4',
  flac: 'audio/flac',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  opus: 'audio/ogg',
  wav: 'audio/wav',
  zip: 'application/zip',
};
const FOUND_MS = 30 * 60 * 1000;
const MAX_FOUND = 400;

// What a paired device may do. Everything else is for someone signed in on the web.
const DEVICE_GET = new Set(['', 'file', 'cover', 'progress', 'sync']);
const DEVICE_POST = new Set(['progress']);

/**
 * @param {object} o
 * @param {import('./store.js').Collection} o.collection
 * @param {import('../hardcover/service.js').Hardcover} o.hardcover
 * @param {string} o.downloadDir
 * @param {number} o.maxUploadBytes the largest file that may be uploaded
 * @param {import('../convert.js').Converter} [o.converter]
 * @param {object} http helpers from the web server: sendJson, sendError, sameOrigin
 */
export function createCollectionRoutes({ collection, hardcover, downloadDir, maxUploadBytes, converter }, { sendJson, sendError, sameOrigin }) {
  // Books found on Hardcover a moment ago, so one of them can be picked by its id alone.
  const found = new Map(); // "account|book id" -> { facts, at }

  function remember(account, books) {
    const now = Date.now();
    for (const book of books) {
      found.delete(`${account}|${book.id}`);
      found.set(`${account}|${book.id}`, { facts: book, at: now });
    }
    for (const [key, entry] of found) {
      if (found.size <= MAX_FOUND && now - entry.at < FOUND_MS) break;
      found.delete(key);
    }
  }

  /** The facts of a Hardcover book this account may tie a file to: from its library, or from a search just now. */
  function hardcoverFacts(hardcoverId, account) {
    const userId = hardcoverIdOf(account);
    const data = userId ? hardcover.library(userId) : null;
    const book = data?.byId.get(hardcoverId);
    if (book) {
      const entry = data.entryById.get(hardcoverId);
      return { ...book, pages: entry?.editionPages || book.pages, cover: entry?.editionCover || book.cover };
    }
    const recent = found.get(`${account}|${hardcoverId}`);
    return recent && Date.now() - recent.at < FOUND_MS ? recent.facts : null;
  }

  /** A book as the lookup lists it. */
  const choice = (book, inLibrary) => ({
    id: book.id,
    title: book.title,
    subtitle: book.subtitle || undefined,
    authors: book.authors,
    series: book.series || undefined,
    year: book.year ?? undefined,
    color: book.color || undefined,
    inLibrary,
    inCollection: Boolean(collection.byHardcoverId(book.id)) || undefined,
    // Where its cover is served from: with the library's covers, or with the ones just looked up.
    cover: book.cover ? (inLibrary ? 'library' : 'lookup') : undefined,
    coverStamp: book.cover ? coverStamp(book.cover) : undefined,
  });

  /** The titles already in the collection that a file most likely belongs to, such as the ebook of an audiobook. */
  const ownTitles = (query) => guessBooks(query, collection.titles(), 4).map((b) => ({
    bookId: b.id,
    hardcoverId: b.hardcoverId,
    title: b.title,
    subtitle: b.subtitle,
    authors: b.authors,
    series: b.series,
    year: b.year,
    color: b.color,
    coverStamp: b.cover,
    has: b.has,
  }));

  function capabilities(account) {
    const userId = hardcoverIdOf(account);
    const connected = Boolean(userId && hardcover.describe(userId));
    return {
      hardcover: hardcover.configured,
      library: connected && Boolean(hardcover.library(userId)),
      catalog: connected && hardcover.canSearch(userId),
      connected,
    };
  }

  async function lookup(req, res, url, account) {
    const q = (url.searchParams.get('q') || '').trim().slice(0, 200);
    const userId = hardcoverIdOf(account);
    const can = capabilities(account);
    const library = can.library && q ? guessBooks(q, hardcover.library(userId).books, 8) : [];
    const out = { q, can, mine: q ? ownTitles(q) : [], library: library.map((b) => choice(b, true)), catalog: [], catalogError: undefined };
    if (can.catalog && q) {
      try {
        const inLibrary = new Set(library.map((b) => b.id));
        const hits = (await hardcover.search(userId, q, 12)).filter((b) => !inLibrary.has(b.id));
        remember(account, hits);
        out.catalog = hits.map((b) => choice(b, Boolean(hardcover.library(userId)?.byId.has(b.id))));
      } catch (err) {
        if (err.code === 'insufficient_scope' || err.status === 403) out.can.catalog = false;
        else out.catalogError = err.message;
      }
    }
    return sendJson(req, res, 200, out);
  }

  /** What the page needs to know before it offers to upload or convert anything. */
  const intake = () => ({
    upload: { maxBytes: maxUploadBytes, formats: EBOOK_FORMATS },
    convert: { available: Boolean(converter?.available), version: converter?.version || undefined, formats: [...CONVERTIBLE] },
  });

  /** Just after starting, the app may still be finding out whether calibre is there. */
  const settled = () => converter?.checking || Promise.resolve();

  // ------------------------------------------------------------- uploading

  /**
   * Take in one file from someone's computer: the body is the file, its name is in X-Filename.
   * With ?convert=1 it is made into an epub afterwards, and with ?keep=1 the file itself stays too.
   */
  function upload(req, res, url) {
    const refuse = (status, message) => {
      req.resume();
      sendError(req, res, status, message);
    };
    if (!sameOrigin(req)) return refuse(403, 'Uploads are only accepted from this app.');
    if (!/^application\/octet-stream/i.test(req.headers['content-type'] || '')) return refuse(415, 'Send the file as application/octet-stream.');
    const limitMb = Math.round(maxUploadBytes / 1024 / 1024);
    const declared = Number(req.headers['content-length'] || 0);
    if (declared > maxUploadBytes) return refuse(413, `This file is larger than the ${limitMb} MB limit.`);

    let fileName = '';
    try {
      fileName = decodeURIComponent(String(req.headers['x-filename'] || ''));
    } catch {
      // refused below, for want of a name
    }
    let slot;
    try {
      slot = collection.incoming(fileName, declared);
    } catch (err) {
      if (err instanceof CollectionError) return refuse(err.status, err.message);
      throw err;
    }

    const out = fs.createWriteStream(slot.tmp);
    let received = 0;
    let failed = false;
    const fail = (status, message) => {
      if (failed) return;
      failed = true;
      req.unpipe(out);
      out.destroy();
      fs.rm(slot.tmp, { force: true }, () => {});
      if (!res.headersSent) {
        res.setHeader('Connection', 'close');
        sendError(req, res, status, message);
      }
      req.resume();
    };
    req.on('data', (chunk) => {
      received += chunk.length;
      if (received > maxUploadBytes) fail(413, `This file is larger than the ${limitMb} MB limit.`);
    });
    req.on('close', () => {
      if (!req.complete) fail(400, 'The upload was interrupted.');
    });
    req.on('error', () => fail(400, 'The upload was interrupted.'));
    out.on('error', (err) => fail(err.code === 'ENOSPC' ? 507 : 500, err.code === 'ENOSPC' ? 'The disk filled up while the file was being saved.' : `Could not save the upload: ${err.message}`));
    out.on('finish', () => {
      if (failed) return;
      if (received === 0) {
        fail(400, `“${slot.name}” is empty.`);
        return;
      }
      settled().then(() => {
        const kept = slot.keep();
        const answer = {
          ok: true, path: kept.path, name: kept.path, size: received, format: slot.format,
          existed: kept.existed || undefined,
          // Sent before and given a title since: there is nothing left to do with it.
          book: (kept.existed && collection.titleOfFile(kept.path)) || undefined,
        };
        if (url.searchParams.get('convert') === '1' && slot.format !== 'epub') {
          // The file is in either way. When it cannot be converted, the answer says why.
          try {
            collection.convert(kept.path, { removeSource: url.searchParams.get('keep') !== '1' && !kept.existed });
            answer.converting = true;
          } catch (err) {
            if (!(err instanceof CollectionError)) throw err;
            answer.notConverted = err.message;
          }
        }
        sendJson(req, res, 200, answer);
      }).catch((err) => {
        failed = true;
        if (err instanceof CollectionError) return sendError(req, res, err.status, err.message);
        console.error(err);
        return sendError(req, res, 500, 'Something went wrong on the server.');
      });
    });
    req.pipe(out);
    return undefined;
  }

  // ---------------------------------------------------------------- files

  /** Send a file, whole or the part asked for, so a download that broke off can pick up again. */
  function sendFile(req, res, file) {
    const etag = `"${file.size}-${file.mtimeMs}"`;
    const headers = {
      'Content-Type': FILE_TYPES[file.format] || 'application/octet-stream',
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'private, no-cache',
      ETag: etag,
    };
    let start = 0;
    let end = file.size - 1;
    let status = 200;
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    const ifRange = req.headers['if-range'];
    if (range && (range[1] || range[2]) && (!ifRange || ifRange === etag)) {
      if (range[1]) {
        start = Number(range[1]);
        if (range[2]) end = Math.min(Number(range[2]), file.size - 1);
      } else {
        start = Math.max(0, file.size - Number(range[2]));
      }
      if (start > end || start >= file.size) {
        res.writeHead(416, { 'Content-Range': `bytes */${file.size}` });
        res.end();
        return;
      }
      status = 206;
      headers['Content-Range'] = `bytes ${start}-${end}/${file.size}`;
    }
    headers['Content-Length'] = file.size ? end - start + 1 : 0;
    res.writeHead(status, headers);
    if (req.method === 'HEAD' || !file.size) {
      res.end();
      return;
    }
    fs.createReadStream(file.abs, { start, end }).on('error', () => res.destroy()).pipe(res);
  }

  /** The cover of a book that was just looked up and is not in the collection or the library yet. */
  async function lookupCover(url, account) {
    const id = Number.parseInt(url.searchParams.get('id') || '', 10);
    const recent = found.get(`${account}|${id}`);
    if (!recent?.facts.cover) return null;
    fs.mkdirSync(collection.coverDir, { recursive: true });
    const stem = path.join(collection.coverDir, `lookup-${id}-${coverStamp(recent.facts.cover)}`);
    for (const ext of ['.jpg', '.png', '.webp', '.gif', '.avif']) {
      if (fs.existsSync(stem + ext)) return { file: stem + ext, type: { '.jpg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif', '.avif': 'image/avif' }[ext] };
    }
    return hardcover.coverFromUrl(recent.facts.cover, stem);
  }

  async function cover(req, res, url, account) {
    const foundCover = account === undefined
      ? await collection.cover(url.searchParams.get('book') || '')
      : await lookupCover(url, account);
    let size = 0;
    try {
      if (foundCover) size = fs.statSync(foundCover.file).size;
    } catch {
      // treated as no cover
    }
    if (!size) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'private, max-age=600' });
      res.end('No cover');
      return;
    }
    res.writeHead(200, {
      'Content-Type': foundCover.type,
      'Content-Length': size,
      // The address carries a stamp of the cover, so this copy never goes stale.
      'Cache-Control': 'private, max-age=31536000, immutable',
    });
    if (req.method === 'HEAD') res.end();
    else fs.createReadStream(foundCover.file).on('error', () => res.destroy()).pipe(res);
  }

  // -------------------------------------------------------------- changes

  const actions = {
    async attach(body, account) {
      const hardcoverId = Number.isInteger(body.hardcoverId) ? body.hardcoverId : null;
      let title = {};
      if (typeof body.book === 'string' && body.book) {
        // A title that is in the collection already: the audiobook of an ebook, say.
        title = { book: body.book };
      } else if (hardcoverId) {
        const facts = hardcoverFacts(hardcoverId, account);
        if (!facts) throw new CollectionError('That book could not be found any more. Look it up again.', 404);
        title = { ...facts, hardcoverId };
      } else if (typeof body.title === 'string' && body.title.trim()) {
        title = {
          title: body.title,
          authors: String(body.authors || '').split(/\s*[,;&]\s*|\s+and\s+/i).filter(Boolean),
        };
      }
      // An archive with an audiobook inside is unpacked first, which can take a while.
      const book = await collection.attachAny(body.path, title, {
        parts: Array.isArray(body.parts) ? body.parts.filter((p) => typeof p === 'string') : undefined,
        keepArchive: body.keepArchive === true,
      });
      return { book: { id: book.id, title: book.title } };
    },
    'drop-archive': (body) => {
      collection.dropArchive(body.file);
    },
    detach(body) {
      collection.detach(body.file);
    },
    remove(body) {
      collection.remove(body.book);
    },
    expect(body, account) {
      const commands = Array.isArray(body.commands) ? body.commands.slice(0, 200) : [];
      for (const command of commands) collection.expect(command, body.book, account);
    },
    async convert(body) {
      await settled();
      return { conversion: collection.convert(body.path, { removeSource: body.removeSource === true }) };
    },
    'convert-dismiss': (body) => {
      collection.dismissConversion(body.path);
    },
    progress(body, account, session) {
      return {
        progress: collection.setProgress(account, body.file, { ...body, device: body.device || session.device?.name || 'Web' }),
      };
    },
  };

  /** Whether a paired device (the reader app) may make this request. */
  function allowsDevice(req, url) {
    if (url.pathname !== '/api/collection' && !url.pathname.startsWith('/api/collection/')) return false;
    const name = url.pathname.slice('/api/collection/'.length);
    if (req.method === 'GET' || req.method === 'HEAD') return DEVICE_GET.has(name);
    return req.method === 'POST' && DEVICE_POST.has(name);
  }

  /** Returns true when the request was for this part of the API. The visitor is signed in. */
  function handle(req, res, url, session) {
    if (url.pathname !== '/api/collection' && !url.pathname.startsWith('/api/collection/')) return false;
    const name = url.pathname.slice('/api/collection/'.length);
    const { account } = session;
    const q = url.searchParams;

    const fail = (err) => {
      if (err instanceof CollectionError) return sendError(req, res, err.status, err.message);
      console.error(err);
      if (res.headersSent) return res.destroy();
      return sendError(req, res, 500, 'Something went wrong on the server.');
    };

    if (req.method === 'GET' || req.method === 'HEAD') {
      try {
        if (name === '') {
          settled().then(() => {
            sendJson(req, res, 200, { ...collection.list(account), folder: downloadDir, can: capabilities(account), ...intake(), now: Date.now() });
          }).catch(fail);
        } else if (name === 'owned') {
          sendJson(req, res, 200, { owned: collection.owned() });
        } else if (name === 'file') {
          const file = collection.fileOnDisk(q.get('id') || '', Math.max(0, Number.parseInt(q.get('track') || '0', 10) || 0));
          if (!file) sendError(req, res, 404, 'That file is not in the collection, or it is gone from the download folder.');
          else sendFile(req, res, file);
        } else if (name === 'cover') {
          cover(req, res, url).catch(fail);
        } else if (name === 'lookup-cover') {
          cover(req, res, url, account).catch(fail);
        } else if (name === 'progress') {
          sendJson(req, res, 200, { progress: collection.getProgress(account, q.get('file') || ''), now: Date.now() });
        } else if (name === 'sync') {
          sendJson(req, res, 200, { sync: collection.sync(q.get('book') || '') });
        } else if (name === 'describe') {
          const info = collection.describeFile(q.get('path') || '');
          const userId = hardcoverIdOf(account);
          const library = userId ? hardcover.library(userId) : null;
          const guesses = library ? guessBooks(`${info.query} ${info.name}`, library.books, 4) : [];
          sendJson(req, res, 200, { ...info, can: capabilities(account), mine: ownTitles(`${info.query} ${info.name}`), guesses: guesses.map((b) => choice(b, true)) });
        } else if (name === 'lookup') {
          lookup(req, res, url, account).catch(fail);
        } else {
          sendError(req, res, 404, 'Not found.');
        }
      } catch (err) {
        fail(err);
      }
      return true;
    }

    if (req.method !== 'POST') {
      req.resume();
      sendError(req, res, 405, 'Method not allowed.');
      return true;
    }
    if (name === 'upload') {
      try {
        upload(req, res, url);
      } catch (err) {
        req.resume();
        fail(err);
      }
      return true;
    }
    const action = Object.hasOwn(actions, name) ? actions[name] : null;
    if (!action) {
      req.resume();
      sendError(req, res, 404, 'Not found.');
      return true;
    }
    if (!sameOrigin(req) || !/^application\/json/i.test(req.headers['content-type'] || '')) {
      req.resume();
      sendError(req, res, 403, 'This is only accepted from the app itself.');
      return true;
    }
    readJsonBody(req)
      .then((body) => action(body, account, session))
      .then((out) => sendJson(req, res, 200, { ok: true, ...(out || {}) }))
      .catch((err) => {
        if (err instanceof CollectionError) fail(err);
        else if (/request/.test(err.message || '')) sendError(req, res, 400, err.message);
        else fail(err);
      });
    return true;
  }

  return { handle, allowsDevice, hardcoverFacts };
}
