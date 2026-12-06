// Files from your own computer: taking them into the download folder, and
// making an epub out of the ones that are something else. Calibre's part is
// played by dev/fake-ebook-convert.js.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { startApp } from '../dev/app-harness.js';
import { makeEpub } from '../dev/make-epub.js';
import { Collection, CollectionError } from '../server/collection/store.js';
import { Converter, explainFailure, readProgress } from '../server/convert.js';

const FAKE = fileURLToPath(new URL('../dev/fake-ebook-convert.js', import.meta.url));
const PDF = Buffer.from('%PDF-1.7\n% a stand-in: the practice converter does not read it\n');

function setup(t, { converter = true } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelfmark-up-'));
  const downloadDir = path.join(dataDir, 'downloads');
  fs.mkdirSync(downloadDir);
  process.env.FAKE_CONVERT_MS = '20';
  const conv = converter ? new Converter({ dataDir, command: converter === true ? FAKE : converter }) : null;
  t.after(() => {
    conv?.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const collection = new Collection({ dataDir, downloadDir, converter: conv });
  collection.load();
  const put = (name, data) => {
    fs.mkdirSync(path.dirname(path.join(downloadDir, name)), { recursive: true });
    fs.writeFileSync(path.join(downloadDir, name), data);
    collection.scan({ force: true });
  };
  /** Take a file in the way an upload does. */
  const send = (name, data) => {
    const slot = collection.incoming(name, data.length);
    fs.writeFileSync(slot.tmp, data);
    return slot.keep();
  };
  /** Wait for the next conversion to end, one way or the other. */
  const converted = () => new Promise((resolve) => {
    const once = (result) => {
      collection.convertedListeners.delete(once);
      resolve(result);
    };
    collection.onConverted(once);
  });
  const names = () => fs.readdirSync(downloadDir).sort();
  return { dataDir, downloadDir, collection, converter: conv, put, send, converted, names };
}

test('an uploaded file lands in the download folder under a safe name', (t) => {
  const { collection, send, names, downloadDir } = setup(t, { converter: false });
  const epub = makeEpub({ title: 'Mort', author: 'Pratchett, Terry' });

  assert.deepEqual(send('Mort.epub', epub), { path: 'Mort.epub', existed: false });
  assert.deepEqual(collection.list('local').loose.map((f) => [f.name, f.kind]), [['Mort.epub', 'ebook']]);

  // The very same file again is not doubled; another book under that name gets a name of its own.
  assert.deepEqual(send('Mort.epub', epub), { path: 'Mort.epub', existed: true });
  assert.deepEqual(send('Mort.epub', makeEpub({ title: 'Mort, revised' })), { path: 'Mort (2).epub', existed: false });

  // Folders and odd characters in the name never reach the disk.
  assert.equal(send('..\\..\\secret/../../Up:and?"Away".PDF', PDF).path, 'UpandAway.PDF');
  assert.equal(send('.hidden.epub', epub).path, 'hidden.epub');
  assert.equal(send(`${'long '.repeat(80)}.epub`, makeEpub({ title: 'Long' })).path.length <= 200, true);
  assert.deepEqual(names().filter((n) => n.startsWith('.')), [], 'nothing is left behind out of sight');

  // Only ebooks, and only ones that are what their name says.
  assert.throws(() => collection.incoming('setup.exe'), (err) => err instanceof CollectionError && err.status === 415);
  assert.throws(() => collection.incoming('track01.mp3'), CollectionError);
  assert.throws(() => collection.incoming('...'), CollectionError);
  assert.throws(() => send('fake.epub', Buffer.from('not a zip at all')), /not an epub that can be read/);
  assert.throws(() => send('fake.pdf', Buffer.from('<html>an error page</html>')), /not a PDF/);
  assert.equal(fs.existsSync(path.join(downloadDir, 'fake.epub')), false);
  assert.deepEqual(names().filter((n) => n.startsWith('.')), []);

  // Without calibre nothing is converted, and the reason is given.
  assert.throws(() => collection.convert('UpandAway.PDF'), (err) => err instanceof CollectionError && err.status === 501);
});

test('a PDF is made into an epub beside it', async (t) => {
  const { collection, converter, put, converted, names } = setup(t);
  assert.deepEqual(await converter.check(), { command: FAKE, version: '0.0.1' });
  put('Pratchett, Terry - Mort.pdf', PDF);
  put('notes.epub', makeEpub({ title: 'Notes' }));
  put('cover.jpg', 'a picture');

  assert.throws(() => collection.convert('notes.epub'), /an epub already/);
  assert.throws(() => collection.convert('cover.jpg'), /cannot be made into an epub/);
  assert.throws(() => collection.convert('gone.pdf'), (err) => err.status === 404);
  assert.throws(() => collection.convert('../collection.json'), (err) => err.status === 404);

  const done = converted();
  assert.equal(collection.convert('Pratchett, Terry - Mort.pdf').state, 'waiting');
  assert.deepEqual(collection.list('local').conversions.map((c) => c.path), ['Pratchett, Terry - Mort.pdf']);
  // Asking twice does not start it twice.
  collection.convert('Pratchett, Terry - Mort.pdf');
  assert.equal(collection.jobs.size, 1);

  const result = await done;
  assert.deepEqual(result, { name: 'Pratchett, Terry - Mort.pdf', epub: { path: 'Pratchett, Terry - Mort.epub', name: 'Pratchett, Terry - Mort.epub' }, book: undefined });
  assert.deepEqual(names(), ['Pratchett, Terry - Mort.epub', 'Pratchett, Terry - Mort.pdf', 'cover.jpg', 'notes.epub'], 'the PDF stays unless asked otherwise');
  const list = collection.list('local');
  assert.deepEqual(list.conversions, []);
  assert.equal(collection.describeFile('Pratchett, Terry - Mort.epub').embedded.title, 'Mort');

  // Converted again, the first epub is not written over.
  const again = converted();
  collection.convert('Pratchett, Terry - Mort.pdf', { removeSource: true });
  assert.equal((await again).epub.name, 'Pratchett, Terry - Mort (2).epub');
  assert.equal(names().includes('Pratchett, Terry - Mort.pdf'), false, 'asked to, the PDF goes once its epub is made');
});

test('the epub of a file that has a title joins that title', async (t) => {
  const { collection, converter, put, converted, names } = setup(t);
  await converter.check();
  put('books/Mort.mobi', 'mobi bytes');
  const book = collection.attach('books/Mort.mobi', { title: 'Mort', authors: ['Terry Pratchett'] });

  const done = converted();
  collection.convert('books/Mort.mobi', { removeSource: true });
  const result = await done;
  assert.deepEqual(result.book, { id: book.id, title: 'Mort' });
  assert.equal(result.epub.path, 'books/Mort.epub', 'in the folder the file is in');
  const [listed] = collection.list('local').books;
  assert.deepEqual(listed.files.map((f) => f.format), ['mobi', 'epub']);
  assert.deepEqual(collection.list('local').loose, []);
  assert.deepEqual(names(), ['books'], 'a file that has a title is never deleted');
  assert.equal(fs.existsSync(path.join(collection.downloadDir, 'books/Mort.mobi')), true);
});

test('a conversion that fails says why, and leaves the file alone', async (t) => {
  const { collection, converter, put, converted, names, dataDir } = setup(t);
  await converter.check();
  put('Kindle book with DRM.azw3', 'azw3 bytes');
  put('Old scan.pdf', PDF);
  put('broken.docx', 'docx bytes');

  let done = converted();
  collection.convert('Kindle book with DRM.azw3', { removeSource: true });
  assert.equal((await done).error, 'This file is protected (DRM), so it cannot be converted.');

  done = converted();
  collection.convert('Old scan.pdf', { removeSource: true });
  assert.match((await done).error, /pictures of its pages \(a scan\)/);

  done = converted();
  collection.convert('broken.docx');
  assert.equal((await done).error, 'Calibre could not convert this file: No text found in the file');

  assert.deepEqual(names(), ['Kindle book with DRM.azw3', 'Old scan.pdf', 'broken.docx'], 'nothing was deleted and no epub was left');
  assert.deepEqual(collection.list('local').conversions.map((c) => [c.name, c.state]), [
    ['Kindle book with DRM.azw3', 'failed'], ['Old scan.pdf', 'failed'], ['broken.docx', 'failed'],
  ]);
  assert.deepEqual(fs.readdirSync(path.join(dataDir, 'convert-tmp')), [], 'the working folders are emptied');

  // A failure can be put away, and goes by itself when its file does.
  collection.dismissConversion('broken.docx');
  fs.rmSync(path.join(collection.downloadDir, 'Old scan.pdf'));
  collection.scan({ force: true });
  assert.deepEqual(collection.list('local').conversions.map((c) => c.name), ['Kindle book with DRM.azw3']);
});

test('conversions run one at a time, and say how far they are', async (t) => {
  const { collection, converter, put, converted } = setup(t);
  await converter.check();
  put('one.pdf', PDF);
  put('two.pdf', PDF);
  process.env.FAKE_CONVERT_MS = '600';
  const first = converted();
  collection.convert('one.pdf');
  collection.convert('two.pdf');
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(collection.list('local').conversions.map((c) => [c.state, c.stage]), [['working', undefined], ['waiting', undefined]]);
  // The one that waits can be taken back before its turn comes.
  collection.dismissConversion('two.pdf');
  assert.deepEqual(collection.list('local').conversions.map((c) => c.path), ['one.pdf']);

  // What calibre says it is doing is passed on as it goes.
  const seen = [];
  collection.onChange(() => {
    const [job] = collection.conversions();
    if (job?.stage && seen.at(-1) !== `${job.stage} ${job.percent}%`) seen.push(`${job.stage} ${job.percent}%`);
  });
  assert.equal((await first).epub.name, 'one.epub');
  assert.deepEqual(seen, ['reading the file 1%', 'tidying the text 34%', 'writing the epub 67%']);
  await collection.convertQueue;
  assert.equal(fs.existsSync(path.join(collection.downloadDir, 'two.epub')), false);
});

test('a conversion that takes too long is stopped, and one under way can be stopped by hand', async (t) => {
  const { collection, converter, put, converted, names } = setup(t);
  await converter.check();
  put('one.pdf', PDF);
  put('two.pdf', PDF);

  converter.timeoutMs = 1700;
  process.env.FAKE_CONVERT_MS = '3000';
  const slow = converted();
  collection.convert('one.pdf', { removeSource: true });
  assert.equal((await slow).error, 'Converting took longer than 0 minutes and was stopped while calibre was tidying the text (34%).');
  assert.equal(converter.running.size, 0);

  // Stopped by hand: nothing is reported as failed, and the file is as it was.
  converter.timeoutMs = 60_000;
  let reported = 0;
  collection.onConverted(() => {
    reported += 1;
  });
  collection.convert('two.pdf', { removeSource: true });
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(collection.list('local').conversions.find((c) => c.path === 'two.pdf').state, 'working');
  collection.dismissConversion('two.pdf');
  await collection.convertQueue;
  assert.equal(converter.running.size, 0);
  assert.deepEqual(collection.list('local').conversions.map((c) => [c.path, c.state]), [['one.pdf', 'failed']]);
  assert.equal(reported, 0);
  assert.deepEqual(names(), ['one.pdf', 'two.pdf']);
});

test('without calibre the app says so and stays as it was', async (t) => {
  const { collection, converter, put } = setup(t, { converter: '/nowhere/ebook-convert' });
  assert.equal(await converter.check(), null);
  assert.equal(converter.available, false);
  put('book.pdf', PDF);
  assert.throws(() => collection.convert('book.pdf'), /Calibre is not installed/);
  await assert.rejects(converter.convert('a.pdf', 'b.epub'), /Calibre is not installed/);
});

test('what calibre prints becomes a reason a person can read', () => {
  assert.equal(explainFailure('calibre.ebooks.DRMError: x.azw3 has DRM', 'azw3'), 'This file is protected (DRM), so it cannot be converted.');
  assert.equal(explainFailure('Error: Incorrect password', 'pdf'), 'This PDF is protected with a password, so it cannot be converted.');
  assert.equal(explainFailure('Traceback (most recent call last):\n  File "a.py", line 3, in main\n    run()\nValueError: bad thing\n', 'docx'), 'Calibre could not convert this file: bad thing');
  assert.equal(explainFailure('', 'txt'), 'Calibre could not convert this file.');
  assert.deepEqual(readProgress('1% Converting input to HTML...'), { percent: 1, stage: 'reading the file' });
  assert.deepEqual(readProgress('  34% Running transforms on e-book...'), { percent: 34, stage: 'tidying the text' });
  assert.deepEqual(readProgress('67% Running EPUB Output plugin'), { percent: 67, stage: 'writing the epub' });
  assert.deepEqual(readProgress('50% Something new'), { percent: 50, stage: 'Something new' });
  assert.equal(readProgress('InputFormatPlugin: PDF Input running'), null);
  assert.equal(readProgress('Parsed 100% of nothing'), null);
});

test('leftovers of an upload or conversion that was cut off are cleared at the start', (t) => {
  const { collection, put, names, dataDir } = setup(t, { converter: false });
  put('.upload-00aa11bb22cc.tmp', 'half a file');
  put('books/.convert-00aa11bb22cc.tmp', 'half an epub');
  put('.keep-me', 'somebody else\'s hidden file');
  put('real.epub', makeEpub());
  fs.mkdirSync(path.join(dataDir, 'convert-tmp/job-abc'), { recursive: true });
  collection.tidy();
  assert.deepEqual(names(), ['.keep-me', 'books', 'real.epub']);
  assert.deepEqual(fs.readdirSync(path.join(collection.downloadDir, 'books')), []);
  assert.equal(fs.existsSync(path.join(dataDir, 'convert-tmp')), false);
});

// ------------------------------------------------------------ through the web

async function signedIn(t, env = {}) {
  const app = await startApp(t, { EBOOK_CONVERT: FAKE, FAKE_CONVERT_MS: '40', ...env });
  const downloads = path.join(app.dataDir, 'downloads');
  const v = app.visit();
  await v.follow('/auth/hardcover');
  await app.library(v);
  /** Send a file the way the page does. */
  const upload = (name, data, query = '', headers = {}) => fetch(new URL(`/api/collection/upload${query}`, app.base), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/octet-stream',
      'X-Filename': encodeURIComponent(name),
      Origin: app.base,
      Cookie: [...v.jar].map(([k, value]) => `${k}=${value}`).join('; '),
      ...headers,
    },
    body: data,
  });
  /** The collection once nothing is being converted any more. */
  const settled = async () => {
    for (let i = 0; i < 400; i += 1) {
      const data = await v.json('/api/collection');
      if (!data.conversions.some((c) => c.state !== 'failed')) return data;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error('The conversion never ended.');
  };
  return { app, v, upload, settled, downloads };
}

test('an epub is uploaded and added to the collection', async (t) => {
  const { v, upload, downloads } = await signedIn(t);
  const epub = makeEpub({ title: 'Mort', author: 'Pratchett, Terry' });

  const first = await v.json('/api/collection');
  assert.deepEqual(first.convert.available, true);
  assert.equal(first.convert.version, '0.0.1');
  assert.ok(first.convert.formats.includes('pdf') && !first.convert.formats.includes('epub'));
  assert.equal(first.upload.maxBytes, 512 * 1024 * 1024);
  assert.ok(first.upload.formats.includes('epub'));

  const res = await upload('Pratchett, Terry – Mort (Ünïcode).epub', epub);
  assert.equal(res.status, 200);
  const sent = await res.json();
  assert.deepEqual([sent.path, sent.size, sent.format, sent.converting], ['Pratchett, Terry – Mort (Ünïcode).epub', epub.length, 'epub', undefined]);
  assert.deepEqual(fs.readFileSync(path.join(downloads, sent.path)), epub);

  const data = await v.json('/api/collection');
  assert.deepEqual(data.loose.map((f) => f.name), [sent.path]);
  const info = await v.json(`/api/collection/describe?path=${encodeURIComponent(sent.path)}`);
  assert.equal(info.embedded.title, 'Mort');
  assert.equal((await v.post('/api/collection/attach', { path: sent.path, hardcoverId: info.guesses[0].id })).status, 200);
  const [mort] = (await v.json('/api/collection')).books;
  assert.deepEqual([mort.title, mort.files[0].format], ['Mort', 'epub']);

  // Sent once more, it is not doubled, and the answer says it has its title already.
  const repeat = await (await upload(sent.path, epub)).json();
  assert.deepEqual([repeat.path, repeat.existed, repeat.book], [sent.path, true, { id: mort.id, title: 'Mort' }]);

  // An epub is never "converted", whatever was asked.
  const second = await (await upload('Piranesi.epub', makeEpub({ title: 'Piranesi' }), '?convert=1')).json();
  assert.equal(second.converting, undefined);

  // What is refused, and why.
  assert.equal((await upload('x.epub', epub, '', { Origin: 'https://elsewhere.example' })).status, 403);
  assert.equal((await upload('x.epub', epub, '', { 'Content-Type': 'multipart/form-data; boundary=x' })).status, 415);
  assert.equal((await upload('virus.exe', epub)).status, 415);
  assert.equal((await upload('', epub)).status, 400);
  assert.equal((await upload('empty.epub', Buffer.alloc(0))).status, 400);
  const bad = await upload('fake.epub', Buffer.from('not an epub'));
  assert.equal(bad.status, 400);
  assert.match((await bad.json()).error, /not an epub that can be read/);
  assert.deepEqual(fs.readdirSync(downloads).sort(), ['Piranesi.epub', sent.path].sort(), 'a refused upload leaves nothing behind');
});

test('a PDF is uploaded and made into an epub on the way', async (t) => {
  const { v, upload, settled, downloads } = await signedIn(t);

  // By default the PDF goes once its epub is there.
  const res = await upload('Clarke, Susanna - Piranesi.pdf', PDF, '?convert=1');
  assert.equal(res.status, 200);
  assert.deepEqual((({ path: p, converting }) => [p, converting])(await res.json()), ['Clarke, Susanna - Piranesi.pdf', true]);
  let data = await settled();
  assert.deepEqual(data.loose.map((f) => f.name), ['Clarke, Susanna - Piranesi.epub']);
  assert.deepEqual(data.conversions, []);
  assert.equal((await v.json(`/api/collection/describe?path=${encodeURIComponent('Clarke, Susanna - Piranesi.epub')}`)).embedded.title, 'Piranesi');

  // Asked to, it stays.
  await upload('Mort.mobi', Buffer.from('mobi bytes'), '?convert=1&keep=1');
  data = await settled();
  assert.deepEqual(data.loose.map((f) => f.name).sort(), ['Clarke, Susanna - Piranesi.epub', 'Mort.epub', 'Mort.mobi']);

  // Without convert=1 it is only uploaded, and can be converted later, from its title too.
  await upload('Thesis.pdf', PDF);
  assert.deepEqual((await v.json('/api/collection')).conversions, []);
  assert.equal((await v.post('/api/collection/attach', { path: 'Thesis.pdf', title: 'My Thesis', authors: 'Me' })).status, 200);
  const started = await v.post('/api/collection/convert', { path: 'Thesis.pdf' });
  assert.equal(started.status, 200);
  assert.equal((await started.json()).conversion.path, 'Thesis.pdf');
  data = await settled();
  assert.deepEqual(data.books.map((b) => [b.title, b.files.map((f) => f.format)]), [['My Thesis', ['pdf', 'epub']]]);

  // A file that cannot be converted is kept, with the reason; the reason can be put away.
  await upload('Locked with DRM.azw3', Buffer.from('azw3 bytes'), '?convert=1');
  data = await settled();
  assert.deepEqual(data.conversions.map((c) => [c.path, c.state, c.error]), [['Locked with DRM.azw3', 'failed', 'This file is protected (DRM), so it cannot be converted.']]);
  assert.ok(fs.existsSync(path.join(downloads, 'Locked with DRM.azw3')));
  assert.equal((await v.post('/api/collection/convert-dismiss', { path: 'Locked with DRM.azw3' })).status, 200);
  assert.deepEqual((await v.json('/api/collection')).conversions, []);

  assert.equal((await v.post('/api/collection/convert', { path: 'Mort.epub' })).status, 400);
  assert.equal((await v.post('/api/collection/convert', { path: '../auth.json' })).status, 404);
  assert.equal((await v.post('/api/collection/convert', { path: 'Mort.mobi' }, { Origin: 'https://elsewhere.example' })).status, 403);
});

test('uploads have a size limit, and a paired reader app cannot upload', async (t) => {
  const { app, v, upload, downloads } = await signedIn(t, { MAX_UPLOAD_MB: '1' });
  const big = await upload('big.pdf', Buffer.concat([PDF, Buffer.alloc(1024 * 1024 + 10)]));
  assert.equal(big.status, 413);
  assert.match((await big.json()).error, /larger than the 1 MB limit/);
  assert.deepEqual(fs.existsSync(downloads) ? fs.readdirSync(downloads) : [], []);

  const made = await (await v.post('/api/devices/code')).json();
  const { token } = await (await fetch(new URL('/api/pair', app.base), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: made.code, name: 'Phone' }) })).json();
  const asPhone = (url, body, type) => fetch(new URL(url, app.base), { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': type, 'X-Filename': 'a.epub' }, body });
  assert.equal((await asPhone('/api/collection/upload', makeEpub(), 'application/octet-stream')).status, 403);
  assert.equal((await asPhone('/api/collection/convert', JSON.stringify({ path: 'a.pdf' }), 'application/json')).status, 403);
  assert.equal((await fetch(new URL('/api/collection/upload', app.base), { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-Filename': 'a.epub' }, body: makeEpub() })).status, 401);
});

test('on a server without calibre a file is uploaded as it is', async (t) => {
  const { v, upload, downloads } = await signedIn(t, { EBOOK_CONVERT: '/nowhere/ebook-convert' });
  assert.deepEqual((await v.json('/api/collection')).convert.available, false);
  const res = await upload('Thesis.pdf', PDF, '?convert=1');
  assert.equal(res.status, 200);
  const sent = await res.json();
  assert.equal(sent.converting, undefined);
  assert.match(sent.notConverted, /Calibre is not installed/);
  assert.deepEqual(fs.readdirSync(downloads), ['Thesis.pdf']);
  assert.equal((await v.post('/api/collection/convert', { path: 'Thesis.pdf' })).status, 501);
});
