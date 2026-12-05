// Keeping a book's text and its audiobook in step.
//
// Nothing here listens to the recording. What is known of the audiobook is
// where its chapters start; what is known of the text is where its chapters
// start and how much text each holds. So the two are lined up chapter by
// chapter: a chapter of the recording is paired with the chapter of the text
// that has the same number or name, or failing that with the one that is as
// long as it should be for the time it takes to read aloud. Inside a
// chapter, the place is taken to move through the text at an even pace.
//
// That lands within a page or so of the right spot, not on the word. When
// the chapters cannot be paired at all (a recording cut into pieces of equal
// length, say), the story as a whole is laid along the recording as a whole,
// which is rougher; the result says which of the two it is.
//
// The outcome is a list of points [place in the text, seconds into the
// recording], both rising. The place is a fraction of the whole book, counted
// as the reader app counts it.

import { fold } from './match.js';

const MAX_UNITS = 1500;

const SMALL = { zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19 };
const TENS = { twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };
const ORDINAL = { first: 1, second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6, seventh: 7, eighth: 8, ninth: 9, tenth: 10, eleventh: 11, twelfth: 12 };

const CHAPTER_WORDS = new Set(['chapter', 'chap', 'ch', 'kapitel', 'chapitre', 'capitulo', 'capitolo', 'hoofdstuk']);
const PART_WORDS = new Set(['part', 'book', 'volume', 'section', 'act', 'teil', 'partie']);
// Pieces that have a name of their own. Each stands for itself; the lists further down say which are not the story.
const NAMED = [
  ['prologue', /^prolog(ue)?\b/], ['epilogue', /^epilog(ue)?\b/], ['introduction', /^intro(duction)?\b/], ['preface', /^preface\b/],
  ['foreword', /^foreword\b/], ['afterword', /^afterword\b/], ['interlude', /^interlude\b/],
  ['credits', /^(opening|closing|end|audible)? ?credits?\b/], ['acknowledgments', /^acknowledge?ments?\b/], ['author', /^(about the author|a note from the author|authors? note)\b/],
  ['dedication', /^dedication\b/], ['epigraph', /^epigraph\b/], ['copyright', /^copyright\b/], ['titlepage', /^(title ?page|half title|cover|frontispiece)\b/],
  ['contents', /^(table of )?contents\b/], ['alsoby', /^(also by|other books|books by|praise for|more from)\b/], ['map', /^maps?\b/],
  ['excerpt', /^(excerpt|preview|teaser|sneak peek|an excerpt|read on)\b/], ['newsletter', /^(newsletter|mailing list|sign up|stay in touch)\b/],
  ['glossary', /^glossary\b/], ['appendix', /^appendi(x|ces)\b/], ['notes', /^(end)?notes\b/], ['index', /^index\b/], ['bibliography', /^(bibliography|references|sources)\b/],
];
const FRONT = new Set(['titlepage', 'copyright', 'dedication', 'epigraph', 'contents', 'alsoby', 'map', 'credits']);
const BACK = new Set(['acknowledgments', 'author', 'alsoby', 'excerpt', 'newsletter', 'copyright', 'glossary', 'appendix', 'notes', 'index', 'bibliography', 'credits']);

function roman(word) {
  const m = /^(c{0,3})(xc|xl|l?x{0,3})(ix|iv|v?i{0,3})$/.exec(word);
  if (!m || !word) return null;
  const value = { c: 100, l: 50, x: 10, v: 5, i: 1 };
  let total = 0;
  for (let k = 0; k < word.length; k += 1) {
    const here = value[word[k]];
    total += here < (value[word[k + 1]] || 0) ? -here : here;
  }
  return total;
}

/**
 * A number at the start of `tokens`, however it is written: 12, twelve, twenty one, xii, first.
 * @returns {{value: number, used: number, written: 'digits'|'words'|'roman'} | null}
 */
function numberAt(tokens, at = 0) {
  const t = tokens[at];
  if (t === undefined) return null;
  if (/^\d{1,4}$/.test(t)) return { value: Number(t), used: 1, written: 'digits' };
  if (t in ORDINAL) return { value: ORDINAL[t], used: 1, written: 'words' };
  if (t in SMALL) return { value: SMALL[t], used: 1, written: 'words' };
  if (t in TENS) {
    const next = tokens[at + 1];
    if (next in SMALL && SMALL[next] > 0 && SMALL[next] < 10) return { value: TENS[t] + SMALL[next], used: 2, written: 'words' };
    return { value: TENS[t], used: 1, written: 'words' };
  }
  const r = roman(t);
  if (r) return { value: r, used: 1, written: 'roman' };
  return null;
}

const tokensOf = (title) => fold(title).replace(/['’]/g, '').split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/**
 * What a chapter's title says: which chapter it is, or what it is called.
 *   "Chapter Twelve"           -> { kind: 'chapter', num: 12 }
 *   "012 - Chapter 11: Home"   -> { kind: 'chapter', num: 11, name: 'home' }
 *   "XII"                      -> { kind: 'bare', num: 12 }       a number and nothing else
 *   "Prologue"                 -> { kind: 'prologue' }
 *   "The Boy Who Lived"        -> { kind: 'name', name: 'the boy who lived' }
 *
 * @param {string} title
 * @param {number} [skip] words at the start that every title of the recording shares (the book's name)
 */
export function chapterKey(title, skip = 0) {
  let tokens = tokensOf(title).slice(skip);
  const key = { kind: 'name', num: null, name: '' };

  // "Part Two, Chapter 5" is chapter 5; the first chapter word followed by a number decides.
  for (let i = 0; i < tokens.length; i += 1) {
    if (!CHAPTER_WORDS.has(tokens[i])) continue;
    const n = numberAt(tokens, i + 1);
    if (!n) continue;
    return { kind: 'chapter', num: n.value, name: tokens.slice(i + 1 + n.used).join(' ') };
  }

  // A number in front of words is the place in the recording, not the chapter: "03 The Boy Who Lived".
  if (tokens.length > 1 && /^\d{1,4}$/.test(tokens[0]) && tokens[1] !== 'of' && !numberAt(tokens, 1)) tokens = tokens.slice(1);

  const joined = tokens.join(' ');
  for (const [kind, pattern] of NAMED) {
    if (!pattern.test(joined)) continue;
    const rest = tokensOf(joined.replace(pattern, ''));
    return { kind, num: numberAt(rest)?.value ?? null, name: '' };
  }
  if (tokens.length && PART_WORDS.has(tokens[0])) {
    const n = numberAt(tokens, 1);
    if (n) return { kind: 'part', num: n.value, name: tokens.slice(1 + n.used).join(' ') };
  }
  // Nothing but a number, or numbers: "12", "Twenty-One", "3 of 24".
  const n = numberAt(tokens);
  if (n && (n.used === tokens.length || (tokens[n.used] === 'of' && numberAt(tokens, n.used + 1)?.used === tokens.length - n.used - 1))) {
    // A lone roman "I" or a word like "One" is a chapter heading; digits may only be the order of the files.
    return { kind: 'bare', num: n.value, name: '', written: n.written };
  }
  key.name = joined;
  return key;
}

/** How sure the titles are that these two are the same chapter: 0 (they say nothing) to 3. */
function titleScore(audio, text) {
  if (audio.kind === 'chapter' && (text.kind === 'chapter' || text.kind === 'bare') && audio.num === text.num) return 3;
  if (audio.kind === 'bare' && audio.written !== 'digits' && (text.kind === 'chapter' || text.kind === 'bare') && audio.num === text.num) return 3;
  if (audio.kind === 'part' && text.kind === 'part' && audio.num === text.num) return 3;
  // Bare digits on the recording's side are often just the order of the files.
  if (audio.kind === 'bare' && (text.kind === 'chapter' || text.kind === 'bare') && audio.num === text.num) return 1;
  if (audio.kind === text.kind && audio.kind !== 'name' && audio.kind !== 'chapter' && audio.kind !== 'bare' && audio.kind !== 'part') {
    return audio.num === text.num ? 2.5 : 0;
  }
  const a = audio.name;
  const b = text.name;
  if (a && b && a.length >= 4 && b.length >= 4) {
    if (a === b) return 3;
    const [short, long] = a.length < b.length ? [a, b] : [b, a];
    if (short.length >= 8 && (long.startsWith(`${short} `) || long.endsWith(` ${short}`))) return 2;
  }
  return 0;
}

/** How many words every title starts with: the name of the book, as a rule. Never a word that names a chapter. */
function sharedStart(titles) {
  if (titles.length < 3) return 0;
  const lists = titles.map(tokensOf);
  let n = 0;
  for (;;) {
    const word = lists[0][n];
    if (word === undefined || CHAPTER_WORDS.has(word) || PART_WORDS.has(word) || numberAt([word])) break;
    if (!lists.every((l) => l[n] === word && l.length > n + 1)) break;
    n += 1;
  }
  return n;
}

// ------------------------------------------------------------------ the text

/**
 * The pieces of the text: one per line of the table of contents, or per file when the book has no real one.
 * @returns {Array<{title: string, pos: number, chars: number, key: object}>} `pos` is the fraction of the book where it starts
 */
function textUnits(structure) {
  const { spine, total } = structure;
  const bytesBefore = [];
  const charsBefore = [];
  let bytes = 0;
  let chars = 0;
  for (const s of spine) {
    bytesBefore.push(bytes);
    charsBefore.push(chars);
    bytes += s.size;
    chars += s.chars;
  }
  const at = (index, inner) => ({
    pos: (bytesBefore[index] + spine[index].size * inner) / total,
    charsAt: charsBefore[index] + spine[index].chars * inner,
  });

  let marks = structure.toc.map((e) => ({ title: e.title, ...at(e.spine, e.inner) }));
  if (marks.length < 3) {
    // No table of contents to speak of: every file with a fair amount of text is taken as a chapter.
    marks = spine.map((s, i) => ({ title: s.heading, ...at(i, 0), small: s.chars < 400 })).filter((m) => !m.small);
  }
  marks.sort((a, b) => a.pos - b.pos);
  const units = [];
  for (const mark of marks) {
    const key = chapterKey(mark.title);
    const last = units[units.length - 1];
    if (last && mark.pos - last.pos < 1e-9) {
      // Two lines pointing at the same spot ("Part One" and "Chapter 1"): the chapter is the one to go by.
      if (key.kind === 'chapter' || (last.key.kind !== 'chapter' && key.kind === 'bare')) Object.assign(last, { title: mark.title, key });
      continue;
    }
    units.push({ title: mark.title, pos: mark.pos, charsAt: mark.charsAt, key });
  }
  units.forEach((u, i) => {
    u.chars = Math.max(1, (i + 1 < units.length ? units[i + 1].charsAt : chars) - u.charsAt);
  });
  return units.slice(0, MAX_UNITS);
}

// ---------------------------------------------------------------- lining up

/**
 * Pair the chapters of the recording with the pieces of the text, in order.
 * @param {Array<{start: number, length: number, key: object}>} audio
 * @param {Array<{chars: number, key: object}>} text
 * @param {number} rate seconds of reading aloud per letter of text
 * @returns {Array<{a: number, t: number, title: number, off: number}>} `off`: how far the lengths disagree (0 = not at all)
 */
function align(audio, text, rate) {
  const A = audio.length;
  const T = text.length;
  const D = audio.reduce((sum, a) => sum + a.length, 0) || 1;
  const C = text.reduce((sum, t) => sum + t.chars, 0) || 1;
  const skipA = audio.map((a) => 0.15 + (4 * a.length) / D);
  const skipT = text.map((t) => 0.15 + (4 * t.chars) / C);
  const width = T + 1;
  const best = new Float64Array((A + 1) * width);
  const move = new Uint8Array((A + 1) * width); // 1: pair, 2: skip a chapter of the recording, 3: skip a piece of text
  for (let i = 1; i <= A; i += 1) {
    best[i * width] = best[(i - 1) * width] - skipA[i - 1];
    move[i * width] = 2;
  }
  for (let j = 1; j <= T; j += 1) {
    best[j] = best[j - 1] - skipT[j - 1];
    move[j] = 3;
  }
  const pairScore = (i, j) => {
    const title = titleScore(audio[i].key, text[j].key);
    const off = Math.abs(Math.log(Math.max(audio[i].length, 0.5) / (rate * text[j].chars)));
    const fit = Math.max(-1.5, 1 - off / 0.7);
    return { title, off, score: title > 0 ? title + 0.5 * fit : fit - 0.2 };
  };
  for (let i = 1; i <= A; i += 1) {
    for (let j = 1; j <= T; j += 1) {
      const pair = best[(i - 1) * width + j - 1] + pairScore(i - 1, j - 1).score;
      const dropA = best[(i - 1) * width + j] - skipA[i - 1];
      const dropT = best[i * width + j - 1] - skipT[j - 1];
      let value = pair;
      let how = 1;
      if (dropA > value) {
        value = dropA;
        how = 2;
      }
      if (dropT > value) {
        value = dropT;
        how = 3;
      }
      best[i * width + j] = value;
      move[i * width + j] = how;
    }
  }
  const pairs = [];
  let i = A;
  let j = T;
  while (i > 0 || j > 0) {
    const how = move[i * width + j];
    if (how === 1) {
      const { title, off } = pairScore(i - 1, j - 1);
      pairs.push({ a: i - 1, t: j - 1, title, off });
      i -= 1;
      j -= 1;
    } else if (how === 2) {
      i -= 1;
    } else {
      j -= 1;
    }
  }
  return pairs.reverse();
}

const round = (n, digits) => Math.round(n * 10 ** digits) / 10 ** digits;

/**
 * Points that rise in both directions, from the start of both to the end of both.
 * @param {Array<[number, number]>} starts where paired chapters start: these are kept
 * @param {Array<[number, number]>} ends   where they end: kept where they fit between two of the others
 */
function tidy(starts, ends, duration) {
  const between = (p, s, before, after) => p > before[0] + 1e-6 && s > before[1] + 0.05 && p < after[0] - 1e-6 && s < after[1] - 0.05;
  const out = [[0, 0]];
  const end = [1, duration];
  for (const [p, s] of starts.slice().sort((x, y) => x[0] - y[0])) {
    if (between(p, s, out[out.length - 1], end)) out.push([p, s]);
  }
  out.push(end);
  for (const [p, s] of ends) {
    const at = out.findIndex((q) => q[0] >= p - 1e-6);
    if (at > 0 && between(p, s, out[at - 1], out[at])) out.splice(at, 0, [p, s]);
  }
  return out.map(([p, s]) => [round(p, 6), round(s, 2)]);
}

/**
 * Work out how a book's text and its recording go together.
 *
 * @param {{spine: Array, toc: Array, total: number}} structure from readEpubStructure()
 * @param {{duration: number, chapters: Array<{title: string, start: number}>}} audio
 * @returns {{quality: 'chapters'|'rough', matched: number, chapters: number, points: Array<[number, number]>}}
 */
export function buildSync(structure, audio) {
  const duration = audio.duration;
  const text = textUnits(structure);
  const marks = (audio.chapters || []).slice(0, MAX_UNITS);
  const skip = sharedStart(marks.map((c) => c.title));
  const chapters = marks.map((c, i) => ({
    start: c.start,
    length: Math.max(0.5, (i + 1 < marks.length ? marks[i + 1].start : duration) - c.start),
    key: chapterKey(c.title, skip),
  }));

  if (chapters.length >= 2 && text.length >= 2) {
    const totalChars = text.reduce((sum, t) => sum + t.chars, 0);
    let rate = duration / totalChars;
    let pairs = align(chapters, text, rate);
    // The pace is first guessed from the whole of both, which is off by whatever is in one and not the
    // other (credits, a preview of the next book). The pairs that came out tell it better.
    const telling = pairs.filter((p) => p.title >= 2 || p.off < 0.3);
    if (telling.length >= 2) {
      rate = telling.reduce((sum, p) => sum + chapters[p.a].length, 0) / telling.reduce((sum, p) => sum + text[p.t].chars, 0);
      pairs = align(chapters, text, rate);
    }

    const sure = pairs.filter((p) => p.title >= 2);
    const fits = pairs.filter((p) => p.off < 0.3);
    const fitSeconds = fits.reduce((sum, p) => sum + chapters[p.a].length, 0);
    const fitChars = fits.reduce((sum, p) => sum + text[p.t].chars, 0);
    const byName = sure.length >= 3 || (sure.length >= 2 && sure.length >= Math.min(chapters.length, text.length) / 2);
    const byLength = fits.length >= 4 && fitSeconds >= duration * 0.7 && fitChars >= totalChars * 0.6;
    if (byName || byLength) {
      // With names to go by, a pair that only fits by length counts when it sits between named ones.
      const kept = pairs.filter((p) => p.title >= 2 || p.off < 0.3);
      const starts = kept.map((p) => [text[p.t].pos, chapters[p.a].start]);
      // Where a chapter ends is known too, when its length agrees on both sides.
      const ends = kept.filter((p) => p.off < 0.35).map((p) => [
        p.t + 1 < text.length ? text[p.t + 1].pos : 1,
        p.a + 1 < chapters.length ? chapters[p.a + 1].start : duration,
      ]);
      return { quality: 'chapters', matched: kept.length, chapters: chapters.length, points: tidy(starts, ends, duration) };
    }
  }

  // No pairing to trust: the story, without what comes before and after it, is laid along the whole recording.
  let from = 0;
  let to = 1;
  const story = text.findIndex((t) => !FRONT.has(t.key.kind));
  if (story > 0) from = text[story].pos;
  for (let k = text.length - 1; k > Math.max(story, 0); k -= 1) {
    if (!BACK.has(text[k].key.kind)) break;
    to = text[k].pos;
  }
  if (!(to > from + 0.2)) {
    from = 0;
    to = 1;
  }
  const lead = Math.min(20, duration * 0.004);
  const tail = Math.min(45, duration * 0.006);
  return { quality: 'rough', matched: 0, chapters: chapters.length, points: tidy([[from, lead], [to, duration - tail]], [], duration) };
}

function along(points, value, from, to) {
  if (!Array.isArray(points) || points.length < 2) return 0;
  const last = points[points.length - 1];
  if (value <= points[0][from]) return points[0][to];
  if (value >= last[from]) return last[to];
  for (let i = 1; i < points.length; i += 1) {
    if (value > points[i][from]) continue;
    const a = points[i - 1];
    const b = points[i];
    const span = b[from] - a[from];
    return span > 0 ? a[to] + ((value - a[from]) / span) * (b[to] - a[to]) : a[to];
  }
  return last[to];
}

/** The second of the recording that goes with a place in the text (a fraction of the book). */
export const toAudio = (points, fraction) => along(points, fraction, 0, 1);

/** The place in the text (a fraction of the book) that goes with a second of the recording. */
export const toText = (points, seconds) => along(points, seconds, 1, 0);
