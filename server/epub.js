// What an .epub says about itself: its title, who wrote it, and its cover.
//
// An epub is a zip. META-INF/container.xml names the "package" file, and that
// lists the book's details and every file in it. Node has no XML reader, so
// the few tags needed are picked out by hand; anything unexpected is skipped.

import path from 'node:path';
import { Zip, ZipError } from './zip.js';

const IMAGE_TYPES = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif' };
const TYPE_BY_EXT = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif' };
const MAX_PACKAGE = 4 * 1024 * 1024;
const MAX_COVER = 8 * 1024 * 1024;

export class EpubError extends Error {}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function unescape(text) {
  return String(text).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name) => {
    if (name[0] === '#') {
      const code = name[1].toLowerCase() === 'x' ? Number.parseInt(name.slice(2), 16) : Number.parseInt(name.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    }
    return ENTITIES[name.toLowerCase()] ?? whole;
  });
}

/** The text inside a tag, without markup or runs of white space. */
const textOf = (inner) => unescape(String(inner).replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();

/** `id="a" href='b'` -> { id: 'a', href: 'b' } */
function attributes(tag) {
  const out = {};
  for (const m of tag.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) out[m[1].toLowerCase()] = unescape(m[2] ?? m[3]);
  return out;
}

/** Every `<name ...>` (opening or self-closing) in the text, as its attributes. */
function tags(xml, name) {
  const re = new RegExp(`<(?:[\\w.-]+:)?${name}\\b([^>]*)>`, 'gi');
  return [...xml.matchAll(re)].map((m) => attributes(m[1]));
}

/** Every `<name ...>text</name>`, as { attrs, text }. */
function elements(xml, name) {
  const re = new RegExp(`<((?:[\\w.-]+:)?${name})\\b([^>]*)>([\\s\\S]*?)</\\1\\s*>`, 'gi');
  return [...xml.matchAll(re)].map((m) => ({ attrs: attributes(m[2]), text: textOf(m[3]) }));
}

/** "Sanderson, Brandon" -> "Brandon Sanderson" */
const firstNameFirst = (name) => {
  const m = /^([^,]+),\s*([^,]+)$/.exec(name);
  return m ? `${m[2]} ${m[1]}` : name;
};

/** Where a file named in the package really is inside the zip. */
function resolve(base, href) {
  let clean = href.split('#')[0];
  try {
    clean = decodeURIComponent(clean);
  } catch {
    // keep it as written
  }
  return path.posix.normalize(path.posix.join(base, clean)).replace(/^(\.\.\/)+/, '');
}

/**
 * Read the details of an epub.
 *
 * @param {string} file
 * @param {{cover?: boolean}} [o] also return the cover image itself
 * @returns {{title: string, authors: string[], series: {name: string, position: number|null}|null,
 *   language: string, description: string, year: number|null, hasCover: boolean,
 *   cover?: {data: Buffer, type: string, ext: string} | null}}
 *   Throws EpubError when the file is not an epub that can be read.
 */
export function readEpub(file, { cover = false } = {}) {
  let zip;
  try {
    zip = Zip.open(file);
  } catch (err) {
    throw new EpubError(err instanceof ZipError ? 'This file is not an epub that can be read.' : err.message);
  }
  try {
    const containerName = zip.find('META-INF/container.xml');
    if (!containerName) throw new EpubError('This file is not an epub: it has no table of contents.');
    const container = zip.read(containerName, MAX_PACKAGE).toString('utf8');
    const rootfile = tags(container, 'rootfile').find((r) => r['full-path']);
    const packageName = rootfile && zip.find(resolve('', rootfile['full-path']));
    if (!packageName) throw new EpubError('This file is not an epub: its package file is missing.');
    const opf = zip.read(packageName, MAX_PACKAGE).toString('utf8');
    const base = path.posix.dirname(packageName) === '.' ? '' : path.posix.dirname(packageName);

    const metadata = /<(?:[\w.-]+:)?metadata\b[\s\S]*?<\/(?:[\w.-]+:)?metadata\s*>/i.exec(opf)?.[0] || opf;
    const metas = tags(metadata, 'meta');
    const named = (name) => metas.find((m) => m.name?.toLowerCase() === name)?.content || '';

    const title = elements(metadata, 'title')[0]?.text || '';
    const creators = elements(metadata, 'creator');
    const writers = creators.filter((c) => !c.attrs['opf:role'] || c.attrs['opf:role'].toLowerCase() === 'aut');
    const authors = [...new Set((writers.length ? writers : creators).map((c) => firstNameFirst(c.text)).filter(Boolean))].slice(0, 6);

    let series = null;
    const calibre = named('calibre:series');
    const collection = elements(metadata, 'meta').find((m) => m.attrs.property === 'belongs-to-collection');
    if (calibre) {
      const index = Number.parseFloat(named('calibre:series_index'));
      series = { name: calibre, position: Number.isFinite(index) ? index : null };
    } else if (collection?.text) {
      const refined = elements(metadata, 'meta').find((m) => m.attrs.property === 'group-position' && (!collection.attrs.id || m.attrs.refines === `#${collection.attrs.id}`));
      const index = Number.parseFloat(refined?.text);
      series = { name: collection.text, position: Number.isFinite(index) ? index : null };
    }

    const year = Number.parseInt(/\b(1[5-9]\d\d|20\d\d)\b/.exec(elements(metadata, 'date')[0]?.text || '')?.[1] || '', 10);

    // The cover: marked as such (EPUB 3), named by a <meta name="cover"> (EPUB 2), or an image called "cover".
    const items = tags(opf, 'item').filter((i) => i.href);
    const isImage = (i) => Boolean(IMAGE_TYPES[i['media-type']] || TYPE_BY_EXT[path.posix.extname(i.href).toLowerCase()]);
    const coverId = named('cover');
    const coverItem = items.find((i) => /(^|\s)cover-image(\s|$)/.test(i.properties || '') && isImage(i))
      || (coverId && items.find((i) => i.id === coverId && isImage(i)))
      || items.find((i) => isImage(i) && /cover/i.test(`${i.id || ''} ${i.href}`));
    const coverName = coverItem ? zip.find(resolve(base, coverItem.href)) : null;

    const out = {
      title,
      authors,
      series,
      language: elements(metadata, 'language')[0]?.text || '',
      // Descriptions often carry markup of their own, written out as text.
      description: textOf(elements(metadata, 'description')[0]?.text || '').slice(0, 4000),
      year: Number.isFinite(year) ? year : null,
      hasCover: Boolean(coverName),
    };
    if (cover) {
      out.cover = null;
      if (coverName && zip.entries.get(coverName).size <= MAX_COVER) {
        const type = IMAGE_TYPES[coverItem['media-type']] ? coverItem['media-type'] : TYPE_BY_EXT[path.posix.extname(coverName).toLowerCase()];
        out.cover = { data: zip.read(coverName, MAX_COVER), type, ext: IMAGE_TYPES[type] };
      }
    }
    return out;
  } catch (err) {
    if (err instanceof EpubError) throw err;
    throw new EpubError(err instanceof ZipError ? err.message : 'This epub could not be read.');
  } finally {
    zip.close();
  }
}

// ------------------------------------------------- the book's own structure
//
// For keeping an audiobook in step with the text: the chapters in reading
// order, how much text each holds, and where the table of contents points.
// The reader app counts a place in the book the same way (the bytes of the
// chapters before it, plus a share of the chapter it is in), so a place
// worked out here means the same page there.

const MAX_CHAPTER = 24 * 1024 * 1024;
const MAX_TEXT = 200 * 1024 * 1024;

/** How many letters of text a piece of a chapter's markup holds. */
function textLength(html) {
  return html.replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, ' ').replace(/<[^>]*>/g, ' ').replace(/&[#\w]+;/g, ' ').replace(/\s+/g, ' ').length;
}

/** The table of contents of an EPUB 2 book: the nested navPoints of its NCX file, in the order written. */
function readNcx(xml, base) {
  const out = [];
  let depth = 0;
  let title = '';
  for (const m of xml.matchAll(/<(\/?)(?:[\w.-]+:)?(navPoint|text|content)\b([^>]*)>(?:([^<]*)<\/(?:[\w.-]+:)?text\s*>)?/gi)) {
    const name = m[2].toLowerCase();
    if (name === 'navpoint') {
      depth += m[1] ? -1 : 1;
      if (!m[1]) title = '';
    } else if (name === 'text' && !m[1] && depth > 0) {
      title = textOf(m[4] || '');
    } else if (name === 'content' && !m[1] && depth > 0) {
      const src = attributes(m[3]).src || '';
      if (src) out.push({ title: title || 'Untitled', path: resolve(base, src), fragment: src.includes('#') ? src.slice(src.indexOf('#') + 1) : '', depth: depth - 1 });
    }
  }
  return out;
}

/** The table of contents of an EPUB 3 book: the links inside its <nav epub:type="toc">. */
function readNav(xml, base) {
  const nav = [...xml.matchAll(/<(?:[\w.-]+:)?nav\b([^>]*)>([\s\S]*?)<\/(?:[\w.-]+:)?nav\s*>/gi)]
    .find((m) => /(^|\s)toc(\s|$)/.test(attributes(m[1])['epub:type'] || 'toc'));
  if (!nav) return [];
  const out = [];
  let depth = 0;
  for (const m of nav[2].matchAll(/<(\/?)(?:[\w.-]+:)?(?:ol|ul)\b[^>]*>|<(?:[\w.-]+:)?a\b([^>]*)>([\s\S]*?)<\/(?:[\w.-]+:)?a\s*>/gi)) {
    if (m[2] === undefined) {
      depth += m[1] ? -1 : 1;
    } else {
      const href = attributes(m[2]).href || '';
      const title = textOf(m[3] || '');
      if (href && title) out.push({ title, path: resolve(base, href), fragment: href.includes('#') ? href.slice(href.indexOf('#') + 1) : '', depth: Math.max(0, depth - 1) });
    }
  }
  return out;
}

/**
 * The chapters of an epub and its table of contents.
 *
 * @param {string} file
 * @returns {{
 *   spine: Array<{path: string, size: number, chars: number, heading: string}>,
 *   toc: Array<{title: string, spine: number, inner: number, depth: number}>,
 *   total: number}}
 *   `size` is in bytes, as the reader app counts; `inner` is how far into the chapter the entry points, 0 to 1.
 *   Throws EpubError when the file is not an epub that can be read.
 */
export function readEpubStructure(file) {
  let zip;
  try {
    zip = Zip.open(file);
  } catch (err) {
    throw new EpubError(err instanceof ZipError ? 'This file is not an epub that can be read.' : err.message);
  }
  try {
    const containerName = zip.find('META-INF/container.xml');
    if (!containerName) throw new EpubError('This file is not an epub: it has no table of contents.');
    const rootfile = tags(zip.read(containerName, MAX_PACKAGE).toString('utf8'), 'rootfile').find((r) => r['full-path']);
    const packageName = rootfile && zip.find(resolve('', rootfile['full-path']));
    if (!packageName) throw new EpubError('This file is not an epub: its package file is missing.');
    const opf = zip.read(packageName, MAX_PACKAGE).toString('utf8');
    const base = path.posix.dirname(packageName) === '.' ? '' : path.posix.dirname(packageName);

    const items = new Map();
    for (const item of tags(opf, 'item')) if (item.href) items.set(item.id || '', { ...item, path: resolve(base, item.href) });

    // The chapters, in reading order. Counted exactly as the reader app does, so both mean the same place.
    const spine = [];
    const texts = [];
    let read = 0;
    for (const ref of tags(opf, 'itemref')) {
      const item = items.get(ref.idref || '');
      const name = item && zip.find(item.path);
      if (!name) continue;
      const size = Math.max(1, zip.entries.get(name).size);
      let html = '';
      if (size <= MAX_CHAPTER && read + size <= MAX_TEXT) {
        try {
          html = zip.read(name, MAX_CHAPTER).toString('utf8');
          read += size;
        } catch {
          // counted by its size alone
        }
      }
      const body = html.replace(/^[\s\S]*?<body\b[^>]*>/i, '');
      const heading = textOf(/<h[1-3]\b[^>]*>([\s\S]*?)<\/h[1-3]\s*>/i.exec(body)?.[1] || '') || textOf(/<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(html)?.[1] || '');
      spine.push({ path: name, size, chars: html ? Math.max(1, textLength(body)) : size, heading: heading.slice(0, 200) });
      texts.push({ html, bodyAt: html.length - body.length });
    }
    if (!spine.length) throw new EpubError('This epub has no chapters to read.');
    const indexOf = new Map();
    spine.forEach((s, i) => {
      if (!indexOf.has(s.path.toLowerCase())) indexOf.set(s.path.toLowerCase(), i);
    });

    let contents = [];
    const navItem = [...items.values()].find((i) => /(^|\s)nav(\s|$)/.test(i.properties || ''));
    const navName = navItem && zip.find(navItem.path);
    if (navName) {
      try {
        contents = readNav(zip.read(navName, MAX_PACKAGE).toString('utf8'), path.posix.dirname(navName) === '.' ? '' : path.posix.dirname(navName));
      } catch {
        contents = [];
      }
    }
    if (!contents.length) {
      const ncxId = tags(opf, 'spine')[0]?.toc || '';
      const ncxItem = items.get(ncxId) || [...items.values()].find((i) => i['media-type'] === 'application/x-dtbncx+xml');
      const ncxName = ncxItem && zip.find(ncxItem.path);
      if (ncxName) {
        try {
          contents = readNcx(zip.read(ncxName, MAX_PACKAGE).toString('utf8'), path.posix.dirname(ncxName) === '.' ? '' : path.posix.dirname(ncxName));
        } catch {
          contents = [];
        }
      }
    }

    const toc = [];
    for (const entry of contents) {
      const at = indexOf.get(entry.path.toLowerCase());
      if (at === undefined) continue;
      // An entry that points into the middle of a file: how much of the file's text comes before that spot.
      let inner = 0;
      const { html, bodyAt } = texts[at];
      if (entry.fragment && html) {
        let id = entry.fragment;
        try {
          id = decodeURIComponent(id);
        } catch {
          // as written
        }
        const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const found = new RegExp(`<[^>]*\\s(?:id|name)\\s*=\\s*["']${escaped}["']`, 'i').exec(html);
        if (found && found.index > bodyAt) inner = Math.min(0.9999, textLength(html.slice(bodyAt, found.index)) / spine[at].chars);
      }
      toc.push({ title: entry.title.slice(0, 200), spine: at, inner, depth: entry.depth });
    }
    return { spine, toc, total: spine.reduce((sum, s) => sum + s.size, 0) };
  } catch (err) {
    if (err instanceof EpubError) throw err;
    throw new EpubError(err instanceof ZipError ? err.message : 'This epub could not be read.');
  } finally {
    zip.close();
  }
}
