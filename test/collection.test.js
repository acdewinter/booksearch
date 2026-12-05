// The collection: reading an epub's own details, tying files in the download
// folder to titles, and remembering how far each was read.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { makeMp3 } from '../dev/make-audio.js';
import { makeEpub, plainPng } from '../dev/make-epub.js';
import { Collection, CollectionError, guessBooks, kindOf, nameQuery } from '../server/collection/store.js';
import { EpubError, readEpub } from '../server/epub.js';
import { Zip, ZipError, makeZip } from '../server/zip.js';

function setup(t, options = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelfmark-col-'));
  const downloadDir = path.join(dataDir, 'downloads');
  fs.mkdirSync(downloadDir);
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const put = (name, data) => {
    fs.mkdirSync(path.dirname(path.join(downloadDir, name)), { recursive: true });
    fs.writeFileSync(path.join(downloadDir, name), data);
  };
  const make = () => {
    const collection = new Collection({ dataDir, downloadDir, ...options });
    collection.load();
    return collection;
  };
  return { dataDir, downloadDir, put, make };
}

const MORT = { hardcoverId: 104, title: 'Mort', authors: ['Terry Pratchett'], series: { name: 'Discworld', position: 4 }, year: 1987, cover: 'https://img.example/mort.jpg' };

test('a zip is read back entry by entry', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelfmark-zip-'));
  try {
    const file = path.join(dir, 'a.zip');
    fs.writeFileSync(file, makeZip([
      { name: 'mimetype', data: 'application/epub+zip', store: true },
      { name: 'deep/Folder/Tëxt.txt', data: 'hello '.repeat(500) },
      { name: 'empty.txt', data: '' },
    ]));
    const zip = Zip.open(file);
    assert.deepEqual([...zip.entries.keys()], ['mimetype', 'deep/Folder/Tëxt.txt', 'empty.txt']);
    assert.equal(zip.read('mimetype').toString(), 'application/epub+zip');
    assert.equal(zip.read('deep/Folder/Tëxt.txt').toString(), 'hello '.repeat(500));
    assert.equal(zip.read('empty.txt').length, 0);
    assert.equal(zip.find('DEEP/folder/tëxt.TXT'), 'deep/Folder/Tëxt.txt');
    assert.throws(() => zip.read('deep/Folder/Tëxt.txt', 100), ZipError, 'an entry larger than allowed is refused');
    assert.throws(() => zip.read('nope'), ZipError);
    zip.close();

    fs.writeFileSync(file, 'this is not a zip file at all, just some text that is long enough');
    assert.throws(() => Zip.open(file), ZipError);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an epub tells its title, author, series and cover', (t) => {
  const { downloadDir, put } = setup(t);
  put('book.epub', makeEpub({ title: 'By a Silver Thread & Other <Tales>', author: 'Aaron, Rachel', series: ['DFZ Changeling', 1], year: 2023 }));
  const meta = readEpub(path.join(downloadDir, 'book.epub'), { cover: true });
  assert.equal(meta.title, 'By a Silver Thread & Other <Tales>');
  assert.deepEqual(meta.authors, ['Rachel Aaron'], 'a name filed surname first is turned around');
  assert.deepEqual(meta.series, { name: 'DFZ Changeling', position: 1 });
  assert.equal(meta.year, 2023);
  assert.equal(meta.language, 'en');
  assert.equal(meta.description, 'A book that exists to be opened.', 'markup in the description is taken out');
  assert.equal(meta.hasCover, true);
  assert.equal(meta.cover.type, 'image/png');
  assert.deepEqual([...meta.cover.data.subarray(1, 4)], [0x50, 0x4e, 0x47]);

  put('bare.epub', makeEpub({ cover: false }));
  assert.equal(readEpub(path.join(downloadDir, 'bare.epub')).hasCover, false);

  put('fake.epub', 'not a zip');
  assert.throws(() => readEpub(path.join(downloadDir, 'fake.epub')), EpubError);
  put('other.epub', makeZip([{ name: 'readme.txt', data: 'a zip, but not a book' }]));
  assert.throws(() => readEpub(path.join(downloadDir, 'other.epub')), EpubError);
});

test('file names are told apart and turned into something to look up', () => {
  assert.equal(kindOf('epub'), 'ebook');
  assert.equal(kindOf('m4b'), 'audio');
  assert.equal(kindOf('rar'), 'archive');
  assert.equal(kindOf('nfo'), 'other');
  assert.equal(nameQuery('Aaron, Rachel - By a Silver Thread (retail) (epub).epub'), 'Aaron, Rachel - By a Silver Thread');
  assert.equal(nameQuery('Terry_Pratchett.-.Mort.[Discworld 4].epub'), 'Terry Pratchett - Mort');
});

test('the likeliest book of a library is guessed from a file name', () => {
  const books = [
    { id: 1, title: 'Mort', authors: ['Terry Pratchett'] },
    { id: 2, title: 'The Final Empire', authors: ['Brandon Sanderson'] },
    { id: 3, title: 'The Well of Ascension', authors: ['Brandon Sanderson'] },
    { id: 4, title: "Ender's Game", authors: ['Orson Scott Card'] },
    { id: 5, title: 'Good Omens: The Nice and Accurate Prophecies of Agnes Nutter, Witch', authors: ['Terry Pratchett', 'Neil Gaiman'] },
  ];
  const ids = (q) => guessBooks(q, books).map((b) => b.id);
  assert.deepEqual(ids('Pratchett, Terry - Discworld 04 - Mort'), [1]);
  assert.deepEqual(ids('Sanderson, Brandon - Mistborn 01 - The Final Empire'), [2]);
  assert.deepEqual(ids('Enders Game - Orson Scott Card'), [4]);
  assert.deepEqual(ids('Some Other Book Entirely'), []);
  assert.deepEqual(ids(''), []);
});

test('files are tied to titles, and the rest wait to be sorted', (t) => {
  const { put, make, downloadDir } = setup(t);
  put('Pratchett, Terry - Discworld 04 - Mort.epub', makeEpub({ title: 'Mort', author: 'Pratchett, Terry' }));
  put('Pratchett, Terry - Discworld 04 - Mort.mobi', 'mobi bytes');
  put('audio/Mort (audiobook).zip', 'zip bytes');
  put('half-done.epub.part', 'partial');
  put('.hidden', 'x');
  const collection = make();

  let list = collection.list('local');
  assert.deepEqual(list.books, []);
  assert.deepEqual(list.loose.map((f) => f.path).sort(), [
    'Pratchett, Terry - Discworld 04 - Mort.epub', 'Pratchett, Terry - Discworld 04 - Mort.mobi', 'audio/Mort (audiobook).zip',
  ], 'partial downloads and hidden files are left out');

  const info = collection.describeFile('Pratchett, Terry - Discworld 04 - Mort.epub');
  assert.deepEqual(info.embedded, { title: 'Mort', authors: ['Terry Pratchett'], series: null, year: 2024, hasCover: true });
  assert.equal(info.query, 'Mort Terry Pratchett');
  assert.equal(collection.describeFile('audio/Mort (audiobook).zip').query, 'Mort');

  // Two files of one Hardcover book become one title with two files.
  const book = collection.attach('Pratchett, Terry - Discworld 04 - Mort.epub', MORT);
  assert.equal(collection.attach('audio/Mort (audiobook).zip', MORT).id, book.id);
  list = collection.list('local');
  assert.equal(list.books.length, 1);
  assert.deepEqual(
    { title: list.books[0].title, hardcoverId: list.books[0].hardcoverId, series: list.books[0].series, formats: list.books[0].files.map((f) => f.format) },
    { title: 'Mort', hardcoverId: 104, series: { name: 'Discworld', position: 4 }, formats: ['epub', 'zip'] },
  );
  assert.ok(list.books[0].cover, 'a title from Hardcover has a cover to ask for');
  assert.deepEqual(list.loose.map((f) => f.name), ['Pratchett, Terry - Discworld 04 - Mort.mobi']);
  assert.deepEqual(collection.owned(), { 104: { id: book.id, formats: ['epub', 'zip'] } });

  // What was tied is remembered after a restart.
  const again = make();
  assert.equal(again.list('local').books[0].files.length, 2);
  const epub = again.list('local').books[0].files[0];
  assert.equal(again.fileOnDisk(epub.id).abs, path.join(downloadDir, 'Pratchett, Terry - Discworld 04 - Mort.epub'));

  // A renamed file keeps its title; a deleted one is shown as missing.
  fs.renameSync(path.join(downloadDir, 'Pratchett, Terry - Discworld 04 - Mort.epub'), path.join(downloadDir, 'Mort.epub'));
  fs.rmSync(path.join(downloadDir, 'audio/Mort (audiobook).zip'));
  again.scan({ force: true });
  const after = again.list('local').books[0].files;
  assert.deepEqual(after.map((f) => [f.name, f.missing]), [['Mort.epub', undefined], ['Mort (audiobook).zip', true]]);
  assert.equal(again.fileOnDisk(after[1].id), null);

  // Untying the last file takes the title out; the file itself stays.
  again.detach(after[1].id);
  again.detach(after[0].id);
  assert.deepEqual(again.list('local').books, []);
  assert.ok(fs.existsSync(path.join(downloadDir, 'Mort.epub')));
  assert.throws(() => again.detach('f999'), CollectionError);
});

test('a file can be added with its own details, and paths cannot leave the folder', (t) => {
  const { put, make, dataDir } = setup(t);
  put('practice.epub', makeEpub({ title: 'The Practice Book', author: 'Reader, Practice' }));
  put('notes.pdf', 'pdf');
  fs.writeFileSync(path.join(dataDir, 'secret.txt'), 'outside the folder');
  const collection = make();

  const own = collection.attach('practice.epub');
  assert.deepEqual({ title: own.title, authors: own.authors, hardcoverId: own.hardcoverId }, { title: 'The Practice Book', authors: ['Practice Reader'], hardcoverId: null });
  const typed = collection.attach('notes.pdf', { title: 'My Notes', authors: ['Me'] });
  assert.equal(typed.title, 'My Notes');
  assert.equal(collection.list('local').books.length, 2);

  for (const bad of ['../secret.txt', '/etc/passwd', 'nope.epub', '', 'a\0b']) {
    assert.throws(() => collection.attach(bad), CollectionError, bad);
  }

  collection.remove(typed.id);
  assert.deepEqual(collection.list('local').books.map((b) => b.title), ['The Practice Book']);
  assert.deepEqual(collection.list('local').loose.map((f) => f.name), ['notes.pdf']);
});

test('a download asked for from a book is tied to it when it arrives', async (t) => {
  const { put, make } = setup(t);
  const collection = make();
  const command = '!Bsk Pratchett, Terry - Discworld 04 - Mort.epub';
  collection.expect(command, 104, 'hc:4242');

  const facts = (id, account) => (id === 104 && account === 'hc:4242' ? MORT : null);
  assert.equal(await collection.downloaded({ command: '!Bsk Something else.epub', file: 'Something else.epub' }, facts), null);

  put('Pratchett, Terry - Discworld 04 - Mort.epub', makeEpub({ title: 'Mort' }));
  let changes = 0;
  collection.onChange(() => { changes += 1; });
  const book = await make().downloaded({ command, file: 'x' }, facts);
  assert.equal(book, null, 'a collection that was not told to expect it leaves the file alone');

  const tied = await collection.downloaded({ command, file: 'Pratchett, Terry - Discworld 04 - Mort.epub' }, facts);
  assert.equal(tied.title, 'Mort');
  assert.equal(changes, 1);
  assert.equal(await collection.downloaded({ command, file: 'Pratchett, Terry - Discworld 04 - Mort.epub' }, facts), null, 'only once');
  assert.equal(collection.list('hc:4242').books[0].hardcoverId, 104);
});

test('reading progress is kept per account, and the newest wins', (t) => {
  const { put, make } = setup(t);
  put('practice.epub', makeEpub());
  const collection = make();
  const book = collection.attach('practice.epub');
  const fileId = book.files[0].id;
  const now = Date.now();

  const first = collection.setProgress('hc:1', fileId, { fraction: 0.25, updatedAt: now - 5000, device: 'OnePlus 13', locator: { spine: 1, inner: 0.5, href: 'OEBPS/text/chapter-2.xhtml', junk: 'x' } });
  assert.deepEqual(first, { fraction: 0.25, locator: { spine: 1, href: 'OEBPS/text/chapter-2.xhtml', inner: 0.5 }, updatedAt: now - 5000, device: 'OnePlus 13', finished: undefined });

  // Something older (a phone that was offline) does not wind the book back.
  assert.equal(collection.setProgress('hc:1', fileId, { fraction: 0.1, updatedAt: now - 60000 }).fraction, 0.25);
  assert.equal(collection.setProgress('hc:1', fileId, { fraction: 0.4, updatedAt: now - 1000 }).fraction, 0.4);
  // A clock that runs ahead cannot claim the future.
  assert.ok(collection.setProgress('hc:1', fileId, { fraction: 1, updatedAt: now + 9e9 }).updatedAt <= Date.now());

  assert.equal(collection.list('hc:1').books[0].progress.fraction, 1);
  assert.equal(collection.list('hc:1').books[0].progress.finished, true);
  assert.equal(collection.list('hc:2').books[0].progress, undefined, 'someone else has their own place');
  assert.equal(make().getProgress('hc:1', fileId).fraction, 1, 'kept after a restart');

  assert.throws(() => collection.setProgress('hc:1', fileId, { fraction: 2 }), CollectionError);
  assert.throws(() => collection.setProgress('hc:1', 'f404', { fraction: 0.5 }), CollectionError);
});

test('a cover comes from Hardcover, or else from inside the epub', async (t) => {
  const asked = [];
  const { put, make } = setup(t, {
    fetchCover: async (url, stem) => {
      asked.push(url);
      if (url.includes('broken')) return null;
      fs.writeFileSync(`${stem}.jpg`, 'jpeg bytes');
      return { file: `${stem}.jpg`, type: 'image/jpeg' };
    },
  });
  put('mort.epub', makeEpub({ title: 'Mort' }));
  put('own.epub', makeEpub({ title: 'Own Cover' }));
  put('bare.epub', makeEpub({ title: 'No Cover', cover: false }));
  const collection = make();

  const mort = collection.attach('mort.epub', MORT);
  assert.equal((await collection.cover(mort.id)).type, 'image/jpeg');
  assert.equal((await collection.cover(mort.id)).type, 'image/jpeg');
  assert.deepEqual(asked, ['https://img.example/mort.jpg'], 'fetched once, then kept');

  const own = collection.attach('own.epub');
  const cover = await collection.cover(own.id);
  assert.equal(cover.type, 'image/png');
  assert.ok(fs.statSync(cover.file).size > 50);

  const fallback = collection.attach('own.epub', { hardcoverId: 7, title: 'Own Cover', authors: [], cover: 'https://img.example/broken.jpg' });
  assert.equal((await collection.cover(fallback.id)).type, 'image/png', 'when Hardcover has none, the epub is asked');

  const bare = collection.attach('bare.epub');
  assert.equal(collection.list('local').books.find((b) => b.id === bare.id).cover, undefined);
  assert.equal(await collection.cover(bare.id), null);
  assert.equal(await collection.cover('b404'), null);
});

// ------------------------------------------------------------- audiobooks

/** The files of a recording of the practice book: one per chapter, named as a ripper would. */
function recording(put, folder, { chapters = 5, seconds = (i) => 300 + i * 20, album = 'Mort', cover = false } = {}) {
  for (let i = 1; i <= chapters; i += 1) {
    put(`${folder}/${String(i).padStart(2, '0')} - Chapter ${i}.mp3`, makeMp3({
      seconds: seconds(i), title: `Chapter ${i}`, album, artist: 'Terry Pratchett', track: i, cover: cover && i === 1 ? plainPng('#335577') : undefined,
    }));
  }
}

test('a large archive is read, and entries are unpacked a piece at a time', async (t) => {
  const { dataDir } = setup(t);
  const big = Buffer.alloc(300000, 'abcdefg');
  for (const zip64 of [false, true]) {
    const file = path.join(dataDir, `a${zip64}.zip`);
    fs.writeFileSync(file, makeZip([
      { name: 'Book/01.mp3', data: big, store: true },
      { name: 'Book/02.mp3', data: big },
      { name: 'Book/empty.txt', data: '' },
    ], { zip64 }));
    const zip = Zip.open(file);
    assert.deepEqual([...zip.entries.values()].map((e) => [e.name, e.size]), [['Book/01.mp3', 300000], ['Book/02.mp3', 300000], ['Book/empty.txt', 0]]);
    for (const name of zip.entries.keys()) {
      const out = path.join(dataDir, 'out.bin');
      let told = 0;
      await zip.extract(name, out, (n) => { told += n; });
      assert.equal(fs.statSync(out).size, zip.entries.get(name).size);
      assert.equal(told, zip.entries.get(name).size);
      if (name !== 'Book/empty.txt') assert.ok(fs.readFileSync(out).equals(big));
    }
    zip.close();

    // One wrong byte inside is noticed, and nothing is left behind.
    const bytes = fs.readFileSync(file);
    bytes[200] ^= 0xff;
    fs.writeFileSync(file, bytes);
    const damaged = Zip.open(file);
    await assert.rejects(damaged.extract('Book/01.mp3', path.join(dataDir, 'bad.bin')), ZipError);
    assert.equal(fs.existsSync(path.join(dataDir, 'bad.bin')), false);
    damaged.close();
  }
});

test('a folder of audio files is one audiobook, beside the ebook of its title', async (t) => {
  const { put, make, downloadDir } = setup(t);
  put('Mort.epub', makeEpub({ title: 'Mort', author: 'Pratchett, Terry', chapters: 5 }));
  recording(put, 'Pratchett, Terry - Mort');
  put('Pratchett, Terry - Mort/cover.png', plainPng('#883322'));
  put('Pratchett, Terry - Mort/info.nfo', 'ripped by someone');
  const collection = make();

  // Listed once, as an audiobook; its cover and its note are not listed at all.
  let list = collection.list('local');
  assert.deepEqual(list.loose.map((f) => [f.path, f.kind, f.files]).sort(), [['Mort.epub', 'ebook', undefined], ['Pratchett, Terry - Mort', 'audiobook', 5]]);
  const info = collection.describeFile('Pratchett, Terry - Mort');
  assert.deepEqual(info.audiobook, { files: 5, duration: info.audiobook.duration, skipped: undefined });
  assert.ok(Math.abs(info.audiobook.duration - (320 + 340 + 360 + 380 + 400)) < 1);
  assert.deepEqual([info.kind, info.embedded.title, info.embedded.authors, info.query], ['audiobook', 'Mort', ['Terry Pratchett'], 'Mort Terry Pratchett']);

  const book = collection.attach('Mort.epub', MORT);
  assert.equal(collection.attach('Pratchett, Terry - Mort', { book: book.id }).id, book.id, 'added to the title that is there already');
  list = collection.list('local');
  assert.deepEqual(list.loose, []);
  assert.equal(list.books.length, 1);
  const [ebook, audio] = list.books[0].files;
  assert.deepEqual([ebook.kind, audio.kind, audio.format, audio.folder, audio.name], ['ebook', 'audiobook', 'mp3', true, 'Pratchett, Terry - Mort']);
  assert.deepEqual(audio.tracks.map((x) => [x.name, x.title, Math.round(x.duration)]), [1, 2, 3, 4, 5].map((i) => [`0${i} - Chapter ${i}.mp3`, `Chapter ${i}`, 300 + i * 20]));
  assert.deepEqual(audio.chapters.map((c) => [c.title, Math.round(c.start)]), [['Chapter 1', 0], ['Chapter 2', 320], ['Chapter 3', 660], ['Chapter 4', 1020], ['Chapter 5', 1400]]);
  assert.equal(Math.round(audio.duration), 1800);
  assert.equal(collection.fileOnDisk(audio.id, 2).abs, path.join(downloadDir, 'Pratchett, Terry - Mort/03 - Chapter 3.mp3'));
  assert.equal(collection.fileOnDisk(audio.id, 9), null);
  assert.deepEqual(collection.owned(), { 104: { id: book.id, formats: ['epub', 'mp3'] } });

  // The two are lined up by their chapters: the start of chapter 3 in the text is where it starts in the recording.
  const sync = collection.sync(book.id);
  assert.deepEqual([sync.ebook, sync.audio, sync.quality, sync.matched, sync.chapters], [ebook.id, audio.id, 'chapters', 5, 5]);
  const third = sync.points.find((p) => Math.abs(p[1] - 660) < 0.5);
  assert.ok(third && third[0] > 0.35 && third[0] < 0.45, JSON.stringify(sync.points));
  assert.equal(collection.sync(book.id), sync, 'worked out once');
  assert.equal(collection.sync('b404'), null);

  // Where the listener is: the second of the whole recording.
  const stored = collection.setProgress('hc:1', audio.id, { fraction: 0.5, updatedAt: Date.now() - 1000, locator: { position: 900.123, track: 2, chapter: 'Chapter 3', spine: 4 } });
  assert.deepEqual(stored.locator, { spine: 4, chapter: 'Chapter 3', position: 900.12, track: 2 });
  assert.equal(collection.list('hc:1').books[0].progress.file, audio.id);

  // Kept after a restart. A file that turns up in the folder later joins the audiobook by itself.
  const again = make();
  assert.equal(again.list('local').books[0].files[1].tracks.length, 5);
  put('Pratchett, Terry - Mort/06 - Epilogue.mp3', makeMp3({ seconds: 60, title: 'Epilogue', album: 'Mort' }));
  again.scan({ force: true });
  const grown = again.list('local');
  assert.deepEqual(grown.loose, []);
  assert.equal(grown.books[0].files[1].tracks.length, 6);
  assert.notEqual(grown.books[0].files[1].version, audio.version, 'the reader app is told the audiobook changed');
  assert.equal(again.sync(book.id).chapters, 6);

  // A missing file shows; untying leaves the files where they are, loose again.
  fs.rmSync(path.join(downloadDir, 'Pratchett, Terry - Mort/02 - Chapter 2.mp3'));
  again.scan({ force: true });
  assert.equal(again.list('local').books[0].files[1].tracks.length, 5, 'the folder is read again');
  again.detach(audio.id);
  assert.deepEqual(again.list('local').loose.map((f) => [f.path, f.files]), [['Pratchett, Terry - Mort', 5]]);
  assert.equal(again.sync(book.id), null, 'nothing to line up without the audiobook');
});

test('an audiobook can be a title by itself, with the cover from its files', async (t) => {
  const { put, make } = setup(t);
  recording(put, 'A/Sourcery', { chapters: 2, album: 'Sourcery', cover: true });
  recording(put, 'B/Unseen/CD 1', { chapters: 2, album: '' });
  recording(put, 'B/Unseen/CD 2', { chapters: 2, album: '' });
  put('B/Unseen/Folder.png', plainPng('#225544'));
  put('single.m4b', fs.readFileSync(new URL('./fixtures/audio/chapters.m4b', import.meta.url)));
  put('notes.wma', 'not something that can be played');
  const collection = make();

  assert.deepEqual(collection.list('local').loose.map((f) => [f.path, f.kind, f.files]).sort(), [
    ['A/Sourcery', 'audiobook', 2], ['B/Unseen', 'audiobook', 4], ['notes.wma', 'audio', undefined], ['single.m4b', 'audio', undefined],
  ], 'discs of one book are one audiobook');

  // With nothing said, the files speak for themselves.
  const own = collection.attach('A/Sourcery');
  assert.deepEqual([own.title, own.authors, own.hardcoverId, own.files.length], ['Sourcery', ['Terry Pratchett'], null, 1]);
  assert.equal((await collection.cover(own.id)).type, 'image/png', 'the picture inside the first file');

  // No album inside: the folder's name is the title, and the picture beside the files the cover.
  const discs = collection.attach('B/Unseen');
  assert.equal(discs.title, 'Unseen');
  const unseen = collection.list('local').books.find((b) => b.id === discs.id);
  assert.deepEqual(unseen.files[0].tracks.map((x) => x.name), ['01 - Chapter 1.mp3', '02 - Chapter 2.mp3', '01 - Chapter 1.mp3', '02 - Chapter 2.mp3']);
  assert.ok(unseen.cover);
  assert.ok(fs.statSync((await collection.cover(discs.id)).file).size > 50);

  // One file with its chapters inside.
  const single = collection.attach('single.m4b');
  assert.equal(single.title, 'The Practice Book');
  const file = collection.list('local').books.find((b) => b.id === single.id).files[0];
  assert.deepEqual([file.kind, file.tracks.length, file.chapters.map((c) => c.title)], ['audiobook', 1, ['Opening Credits', 'Chapter 1', 'Chapter 2: Ünïcode']]);
  assert.equal(collection.sync(single.id), null, 'no ebook to keep in step with');

  // What cannot be played is still a file of a title, as before.
  const odd = collection.attach('notes.wma', { title: 'Notes', authors: [] });
  assert.equal(collection.list('local').books.find((b) => b.id === odd.id).files[0].kind, 'audio');
  assert.match(collection.describeFile('single.m4b').query, /Practice Book/);
});

test('loose parts become one audiobook, together or as they arrive', async (t) => {
  const { put, make } = setup(t);
  for (const i of [1, 2, 10]) put(`The Stopped Heart-Part${String(i).padStart(2, '0')}.mp3`, makeMp3({ seconds: 100 * i }));
  put('The Stopped Heart-Cover.jpg', 'jpeg');
  put('Something Else.mp3', makeMp3({ seconds: 50 }));
  const collection = make();

  const info = collection.describeFile('The Stopped Heart-Part02.mp3');
  assert.deepEqual(info.audiobook.parts.map((p) => p.name), ['The Stopped Heart-Part01.mp3', 'The Stopped Heart-Part10.mp3']);
  assert.equal(info.query, 'The Stopped Heart-Part02');

  const book = collection.attach('The Stopped Heart-Part02.mp3', { title: 'The Stopped Heart', authors: ['Julie Myerson'] }, { parts: info.audiobook.parts.map((p) => p.path).concat('../outside.mp3', 'nope.mp3') });
  let files = collection.list('local').books[0].files;
  assert.equal(files.length, 1);
  assert.deepEqual(files[0].tracks.map((x) => [x.name, Math.round(x.duration)]), [['The Stopped Heart-Part01.mp3', 100], ['The Stopped Heart-Part02.mp3', 200], ['The Stopped Heart-Part10.mp3', 1000]], 'in the order of their numbers');
  assert.deepEqual(files[0].chapters.map((c) => c.title), ['The Stopped Heart-Part01', 'The Stopped Heart-Part02', 'The Stopped Heart-Part10']);
  assert.deepEqual(collection.list('local').loose.map((f) => f.name).sort(), ['Something Else.mp3', 'The Stopped Heart-Cover.jpg']);

  // A part that arrives later, asked for from the book's page, joins the same audiobook.
  put('The Stopped Heart-Part03.mp3', makeMp3({ seconds: 300 }));
  collection.expect('!Bot The Stopped Heart-Part03.mp3', 77, 'hc:1');
  const hc = collection.attach('The Stopped Heart-Part02.mp3', { hardcoverId: 77, title: 'The Stopped Heart', authors: ['Julie Myerson'] });
  assert.notEqual(hc.id, book.id);
  const tied = await collection.downloaded({ command: '!Bot The Stopped Heart-Part03.mp3', file: 'The Stopped Heart-Part03.mp3' }, () => ({ title: 'The Stopped Heart', authors: ['Julie Myerson'] }));
  assert.equal(tied.id, hc.id);
  files = collection.list('local').books[0].files;
  assert.equal(collection.list('local').books.length, 1, 'the title it was moved from is gone with its last file');
  assert.deepEqual(files[0].tracks.map((x) => x.name), ['The Stopped Heart-Part01.mp3', 'The Stopped Heart-Part02.mp3', 'The Stopped Heart-Part03.mp3', 'The Stopped Heart-Part10.mp3']);
});

test('an archive with an audiobook inside is unpacked when it is added', async (t) => {
  const { put, make, downloadDir } = setup(t);
  const tracks = [1, 2, 3].map((i) => ({ name: `Mort (Unabridged)/0${i} - Chapter ${i}.mp3`, data: makeMp3({ seconds: 200, title: `Chapter ${i}`, album: 'Mort', artist: 'Terry Pratchett' }), store: i === 1 }));
  const zipped = makeZip([
    ...tracks,
    { name: 'Mort (Unabridged)/cover.png', data: plainPng() },
    { name: 'Mort (Unabridged)/readme.txt', data: 'not wanted' },
    { name: '__MACOSX/Mort (Unabridged)/._01 - Chapter 1.mp3', data: 'junk' },
    { name: 'Mort (Unabridged)/../../escape.mp3', data: makeMp3({ seconds: 5 }) },
  ]);
  put('Pratchett, Terry - Discworld 04 - Mort (audiobook).zip', zipped);
  put('kept/Mort again (audiobook).zip', zipped);
  put('books.zip', makeZip([{ name: 'a.epub', data: 'x' }]));
  put('Mort.epub', makeEpub({ title: 'Mort', chapters: 3 }));
  const collection = make();
  const zipName = 'Pratchett, Terry - Discworld 04 - Mort (audiobook).zip';

  const info = collection.describeFile(zipName);
  assert.deepEqual([info.kind, info.unpack.files, info.query], ['audiobook', 4, 'Pratchett, Terry - Discworld 04 - Mort']);
  assert.equal(collection.describeFile('books.zip').unpack, undefined, 'an archive of something else is left as it is');
  assert.equal(collection.describeFile('books.zip').kind, 'archive');

  const book = collection.attach('Mort.epub', MORT);
  const tied = await collection.attachAny(zipName, { book: book.id });
  assert.equal(tied.id, book.id);
  const folder = 'Pratchett, Terry - Discworld 04 - Mort';
  assert.deepEqual(fs.readdirSync(path.join(downloadDir, folder)).sort(), ['01 - Chapter 1.mp3', '02 - Chapter 2.mp3', '03 - Chapter 3.mp3', 'cover.png', 'escape.mp3'], 'only the sound and the pictures, and nothing outside the new folder');
  assert.equal(fs.existsSync(path.join(downloadDir, '..', 'escape.mp3')), false);
  assert.equal(fs.existsSync(path.join(downloadDir, zipName)), false, 'the archive is gone once it is unpacked');
  assert.ok(fs.readFileSync(path.join(downloadDir, folder, '02 - Chapter 2.mp3')).equals(tracks[1].data));
  let list = collection.list('local');
  assert.deepEqual(list.books[0].files.map((f) => [f.kind, f.name, f.archive]), [['ebook', 'Mort.epub', undefined], ['audiobook', folder, undefined]]);
  assert.equal(collection.sync(book.id).quality, 'chapters');

  // Asked to keep the archive: it stays, belongs to the audiobook, and can be deleted from there.
  const second = await collection.attachAny('kept/Mort again (audiobook).zip', {}, { keepArchive: true });
  assert.equal(second.title, 'Mort', 'what the unpacked files say');
  assert.notEqual(second.id, book.id, 'a title from Hardcover and one without are not the same title');
  list = collection.list('local');
  const audio = list.books.find((b) => b.id === second.id).files[0];
  assert.deepEqual(audio.archive, { name: 'Mort again (audiobook).zip', size: zipped.length });
  assert.deepEqual(list.loose.map((f) => f.name), ['books.zip'], 'the kept archive does not wait to be sorted');
  collection.dropArchive(audio.id);
  assert.equal(fs.existsSync(path.join(downloadDir, 'kept/Mort again (audiobook).zip')), false);
  assert.equal(collection.list('local').books.find((b) => b.id === second.id).files[0].archive, undefined);
  assert.throws(() => collection.dropArchive(audio.id), CollectionError);
  assert.equal(fs.readdirSync(path.join(downloadDir, 'kept/Mort again')).length, 5);

  // An archive that is not one, or holds no sound, says so and leaves nothing behind.
  put('broken (audiobook).zip', zipped.subarray(0, zipped.length - 200));
  await assert.rejects(collection.unpack('broken (audiobook).zip'), CollectionError);
  await assert.rejects(collection.unpack('books.zip'), /no audio files/);
  await assert.rejects(collection.unpack('gone.zip'), CollectionError);
  assert.deepEqual(fs.readdirSync(downloadDir).filter((n) => n.startsWith('.')), []);
});

test('an archive is one audiobook however its folders are laid out', async (t) => {
  const { put, make, downloadDir } = setup(t);
  const mp3 = (n) => makeMp3({ seconds: 60, title: `Track ${n}`, album: 'Welcome to the Universe', artist: 'Neil deGrasse Tyson', track: n });
  // The ways audiobooks come packed, each with what should lie in the unpacked folder.
  const shapes = [
    ['a cover beside the folder', { 'cover.png': plainPng(), 'Book/01.mp3': mp3(1), 'Book/02.mp3': mp3(2) }, ['01.mp3', '02.mp3'], true],
    ['two folders deep', { 'Author/Book/01.mp3': mp3(1), 'Author/Book/02.mp3': mp3(2), 'Author/Book/folder.png': plainPng() }, ['01.mp3', '02.mp3'], true],
    ['discs that say how many there are', { 'Book/Disc 1 of 2/01.mp3': mp3(1), 'Book/Disc 2 of 2/01.mp3': mp3(2) }, ['Disc 1 of 2/01.mp3', 'Disc 2 of 2/01.mp3'], false],
    ['parts with names', { 'Book/Part One - Planets/01.mp3': mp3(1), 'Book/Part Two - Stars/01.mp3': mp3(2), 'Book/Part Two - Stars/02.mp3': mp3(3) },
      ['Part One - Planets - 01.mp3', 'Part Two - Stars - 01.mp3', 'Part Two - Stars - 02.mp3'], false],
    ['folders written the Windows way', { 'Book\\01.mp3': mp3(1), 'Book\\02.mp3': mp3(2) }, ['01.mp3', '02.mp3'], false],
    ['two files that would get the same name', { 'a/b/01.mp3': mp3(1), 'a - b/01.mp3': mp3(2), 'a/b - 01.mp3': mp3(3) }, ['a - b - 01 (2).mp3', 'a - b - 01 (3).mp3', 'a - b - 01.mp3'], false],
  ];
  put('Universe.epub', makeEpub({ title: 'Welcome to the Universe', chapters: 3 }));
  const collection = make();
  const text = collection.attach('Universe.epub', { title: 'Welcome to the Universe', authors: ['Neil deGrasse Tyson'] });

  for (const [what, files, expected, cover] of shapes) {
    const zipName = `${what} (audiobook).zip`;
    put(zipName, makeZip(Object.entries(files).map(([name, data]) => ({ name, data }))));
    collection.scan({ force: true });
    // Added to the title that has the ebook, as the page does it.
    const book = await collection.attachAny(zipName, { book: text.id });
    assert.equal(book.id, text.id, what);
    const audio = book.files.find((f) => f.path === what).audio;
    assert.deepEqual(audio.tracks.map((x) => x.path.slice(what.length + 1)).sort(), expected, what);
    assert.equal(Boolean(audio.cover), cover, `${what}: the cover`);
    assert.equal(fs.existsSync(path.join(downloadDir, zipName)), false, `${what}: the archive is gone once it is unpacked`);
    collection.detach(book.files.find((f) => f.path === what).id);
  }
  assert.deepEqual(collection.list('local').books.map((b) => b.files.map((f) => f.format)), [['epub']]);
});
