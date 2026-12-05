// Reading what audio files say about themselves, and lining an audiobook up
// with the text of its book.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { makeMp3, makeWav } from '../dev/make-audio.js';
import { makeEpub, plainPng } from '../dev/make-epub.js';
import { AudioError, readAudio } from '../server/audio.js';
import { readEpubStructure } from '../server/epub.js';
import { buildSync, chapterKey, toAudio, toText } from '../server/sync.js';

const fixture = (name) => fileURLToPath(new URL(`./fixtures/audio/${name}`, import.meta.url));

function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelfmark-audio-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return (name, data) => {
    fs.writeFileSync(path.join(dir, name), data);
    return path.join(dir, name);
  };
}

const CHAPTERS = [{ title: 'Opening Credits', start: 0 }, { title: 'Chapter 1', start: 0.5 }, { title: 'Chapter 2: Ünïcode', start: 1.2 }];

test('files made by a real encoder tell their length, chapters, tags and cover', () => {
  // These four came out of ffmpeg: two seconds of a tone each.
  const m4b = readAudio(fixture('chapters.m4b'), { art: true });
  assert.ok(Math.abs(m4b.duration - 2) < 0.1, `m4b is ${m4b.duration}s`);
  assert.deepEqual(m4b.chapters, CHAPTERS);
  assert.deepEqual([m4b.title, m4b.album, m4b.artist], ['The Practice Book', 'The Practice Book', 'Practice Reader']);
  assert.equal(m4b.hasCover, true);
  assert.equal(m4b.art.type, 'image/png');
  assert.equal(readAudio(fixture('chapters.m4b')).art, undefined, 'the picture is only read when asked for');

  const mp3 = readAudio(fixture('chapters.mp3'), { art: true });
  assert.ok(Math.abs(mp3.duration - 2) < 0.1, `mp3 is ${mp3.duration}s`);
  assert.deepEqual(mp3.chapters, CHAPTERS);
  assert.equal(mp3.album, 'The Practice Book');
  assert.equal(mp3.art.type, 'image/png');

  const flac = readAudio(fixture('plain.flac'));
  assert.deepEqual([flac.duration, flac.title, flac.album, flac.artist, flac.chapters.length], [2, 'Chapter 3', 'The Practice Book', 'Practice Reader', 0]);
  assert.ok(Math.abs(readAudio(fixture('plain.opus')).duration - 2) < 0.05);
});

test('an mp3 is measured with or without a count of its frames', (t) => {
  const put = tmp(t);
  const counted = readAudio(put('a.mp3', makeMp3({ seconds: 600, title: 'Chapter 7', album: 'Mort', artist: 'Terry Pratchett', track: 7, cover: plainPng() })), { art: true });
  assert.ok(Math.abs(counted.duration - 600) < 0.05);
  assert.deepEqual([counted.title, counted.album, counted.artist, counted.track, counted.hasCover], ['Chapter 7', 'Mort', 'Terry Pratchett', 7, true]);
  assert.equal(counted.art.ext, '.png');

  const bare = readAudio(put('b.mp3', makeMp3({ seconds: 600, count: false })));
  // Worked out from the size and the bitrate, which is right to within half a percent for these frames.
  assert.ok(Math.abs(bare.duration - 600) < 3, `${bare.duration}s`);
  assert.equal(bare.title, '');

  const marked = readAudio(put('c.mp3', makeMp3({ seconds: 100, chapters: [{ title: 'One', start: 0 }, { title: 'Two', start: 40 }] })));
  assert.deepEqual(marked.chapters, [{ title: 'One', start: 0 }, { title: 'Two', start: 40 }]);

  assert.equal(readAudio(put('d.wav', makeWav({ seconds: 3 }))).duration, 3);
});

test('what is not sound is refused, in words fit to show', (t) => {
  const put = tmp(t);
  for (const name of ['x.mp3', 'x.m4b', 'x.flac', 'x.ogg', 'x.wav']) {
    assert.throws(() => readAudio(put(name, 'this is text, whatever the file is called. '.repeat(40))), AudioError, name);
  }
  assert.throws(() => readAudio(put('empty.mp3', '')), AudioError);
  assert.throws(() => readAudio(put('old.wma', 'x')), /WMA files cannot be played/);
  assert.throws(() => readAudio('/nowhere/at/all.mp3'), AudioError);
});

test('chapter titles are read for which chapter they are', () => {
  const key = (title, skip) => {
    const k = chapterKey(title, skip);
    return [k.kind, k.num, k.name].filter((v) => v !== null && v !== '').join(' ');
  };
  assert.equal(key('Chapter Twelve'), 'chapter 12');
  assert.equal(key('012 - Chapter 11: Home'), 'chapter 11 home');
  assert.equal(key('Part Two, Chapter 5'), 'chapter 5');
  assert.equal(key('Kapitel 3'), 'chapter 3');
  assert.equal(key('XII'), 'bare 12');
  assert.equal(key('Twenty-One'), 'bare 21');
  assert.equal(key('3 of 24'), 'bare 3');
  assert.equal(key('Prologue'), 'prologue');
  assert.equal(key('Opening Credits'), 'credits');
  assert.equal(key("Author's Note"), 'author');
  assert.equal(key('Book One: The Fall'), 'part 1 the fall');
  assert.equal(key('03 The Boy Who Lived'), 'name the boy who lived');
  assert.equal(key('Mort - Chapter 4', 1), 'chapter 4', 'the name of the book in front is passed over');
});

/** A book and its recording, made up: front matter, a prologue, chapters of uneven length, back matter. */
function pair({ chapters = 24, textName = (i) => `Chapter ${i}`, audioName = (i) => `Chapter ${i}`, toc = true, pace = 0.062 } = {}) {
  const spine = [];
  const contents = [];
  const add = (title, chars) => {
    spine.push({ path: `text/${spine.length}.xhtml`, size: Math.round(chars * 1.1 + 900), chars, heading: title });
    if (toc) contents.push({ title, spine: spine.length - 1, inner: 0, depth: 0 });
  };
  let seed = 7;
  const random = () => {
    seed = (seed * 16807) % 2147483647;
    return seed / 2147483647;
  };
  const marks = [];
  let time = 0;
  const say = (title, seconds) => {
    marks.push({ title, start: Math.round(time * 100) / 100 });
    time += seconds;
  };
  const starts = [];
  for (const [title, chars] of [['Cover', 10], ['Title Page', 120], ['Copyright', 1800], ['Dedication', 90]]) add(title, chars);
  say('Opening Credits', 22);
  add('Prologue', 6000);
  say('Prologue', 6000 * pace);
  for (let i = 1; i <= chapters; i += 1) {
    const chars = Math.round(9000 + random() * 26000);
    starts.push({ spine: spine.length, time });
    add(textName(i), chars);
    // A narrator does not read every chapter at quite the same pace.
    say(audioName(i), chars * pace * (0.93 + random() * 0.14));
  }
  add('Epilogue', 5000);
  say('Epilogue', 5000 * pace);
  say('End Credits', 40);
  add('Acknowledgments', 2500);
  add('About the Author', 800);
  add('An excerpt from the next book', 30000);
  const total = spine.reduce((sum, s) => sum + s.size, 0);
  let bytes = 0;
  const pos = spine.map((s) => {
    const p = bytes / total;
    bytes += s.size;
    return p;
  });
  return { structure: { spine, toc: contents, total }, audio: { duration: time, chapters: marks }, starts: starts.map((s) => ({ pos: pos[s.spine], time: s.time })) };
}

/** The furthest any chapter's start in the text lands from where that chapter starts in the recording, in seconds. */
const worst = (sync, starts) => Math.max(...starts.map((s) => Math.abs(toAudio(sync.points, s.pos) - s.time)));

test('a book and its recording are lined up chapter by chapter', () => {
  const cases = {
    'the same names on both sides': {},
    'words in the book, numbers in the recording': { textName: (i) => ['One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten'][i - 1] || `${i}` },
    'roman numerals in the book': { textName: (i) => ['I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X', 'XI', 'XII', 'XIII', 'XIV', 'XV', 'XVI', 'XVII', 'XVIII', 'XIX', 'XX', 'XXI', 'XXII', 'XXIII', 'XXIV'][i - 1] },
    'named chapters, the recording adds numbers': { textName: (i) => `The ${i % 2 ? 'Road' : 'River'} to Town ${i}`, audioName: (i) => `Chapter ${i}: The ${i % 2 ? 'Road' : 'River'} to Town ${i}` },
    // The files are numbered from the opening credits on, so the numbers are two ahead of the chapters.
    'files that are only numbered': { audioName: (i) => `Some Book - ${String(i + 2).padStart(3, '0')}` },
    'a book without a table of contents': { toc: false, audioName: (i) => `Track ${i + 2}` },
  };
  for (const [name, options] of Object.entries(cases)) {
    const made = pair(options);
    const sync = buildSync(made.structure, made.audio);
    assert.equal(sync.quality, 'chapters', name);
    assert.ok(sync.matched >= 24, `${name}: ${sync.matched} of ${sync.chapters} chapters were paired`);
    assert.ok(worst(sync, made.starts) < 1, `${name}: a chapter start is ${worst(sync, made.starts).toFixed(1)}s off`);
    // The points rise both ways, from the start of both to the end of both.
    assert.deepEqual(sync.points[0], [0, 0], name);
    assert.deepEqual(sync.points.at(-1), [1, Math.round(made.audio.duration * 100) / 100], name);
    for (let i = 1; i < sync.points.length; i += 1) {
      assert.ok(sync.points[i][0] > sync.points[i - 1][0] && sync.points[i][1] > sync.points[i - 1][1], `${name}: point ${i} does not rise`);
    }
  }
});

test('what cannot be paired is laid out roughly, and says so', () => {
  const made = pair();
  // The recording cut into pieces of ten minutes, which are not chapters.
  const pieces = [];
  for (let t = 0, i = 1; t < made.audio.duration; t += 600, i += 1) pieces.push({ title: `Some Book ${String(i).padStart(2, '0')}`, start: t });
  for (const chapters of [pieces, []]) {
    const sync = buildSync(made.structure, { duration: made.audio.duration, chapters });
    assert.equal(sync.quality, 'rough');
    assert.equal(sync.matched, 0);
    // Still close: the story is laid along the recording without the front and back of the book.
    assert.ok(worst(sync, made.starts) < made.audio.duration * 0.02, `off by ${worst(sync, made.starts).toFixed(0)}s`);
    assert.ok(sync.points[1][0] > 0.005 && sync.points[1][1] > 0, 'the story does not start at the cover');
    assert.ok(sync.points.at(-2)[0] < 0.96, 'the excerpt at the back is not part of the recording');
  }
});

test('a place is carried from the text to the recording and back', () => {
  const made = pair({ chapters: 5 });
  const { points } = buildSync(made.structure, made.audio);
  for (const fraction of [0, 0.1, 0.33, 0.5, 0.77]) {
    assert.ok(Math.abs(toText(points, toAudio(points, fraction)) - fraction) < 1e-6, `${fraction} comes back as itself`);
  }
  assert.equal(toAudio(points, -1), 0);
  assert.equal(toAudio(points, 2), points.at(-1)[1]);
  assert.equal(toText(points, 1e9), 1);
  assert.equal(toAudio([], 0.5), 0, 'no points, no place');
  // Half way through a chapter of the text is half way through that chapter of the recording.
  const [a, b] = [made.starts[2], made.starts[3]];
  assert.ok(Math.abs(toAudio(points, (a.pos + b.pos) / 2) - (a.time + b.time) / 2) < 1);
});

test('the chapters of an epub are read with their sizes and where the contents point', (t) => {
  const put = tmp(t);
  const structure = readEpubStructure(put('book.epub', makeEpub({ chapters: 4 })));
  assert.deepEqual(structure.spine.map((s) => [s.path, s.heading]), [1, 2, 3, 4].map((i) => [`OEBPS/text/chapter-${i}.xhtml`, `Chapter ${i}`]));
  assert.deepEqual(structure.toc, [0, 1, 2, 3].map((i) => ({ title: `Chapter ${i + 1}`, spine: i, inner: 0, depth: 0 })));
  assert.equal(structure.total, structure.spine.reduce((sum, s) => sum + s.size, 0));
  assert.ok(structure.spine.every((s) => s.chars > 5000 && s.chars < s.size), 'the text is counted without its markup');
});
