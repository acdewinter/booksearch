// The Collection page: the books you have, each tied to files in the
// download folder (an ebook, an audiobook, or both), how far each has been
// read or listened to in the reader app, and the files that still have to be
// given a title. Books can be uploaded from the device the page is open on,
// and a PDF or Kindle file made into an epub on the server.

import { $, askConfirm, formatBytes, getJson, h, icon, n, plural, postJson, setChildren, toast } from './dom.js';
import { ago, audioLength, coverEl, day, seriesLabel } from './library.js';
import { hardcoverSignInUrl, session } from './session.js';

const PREFS_KEY = 'shelfmark.collection';
const SORTS = [
  ['added', 'Recently added'],
  ['read', 'Recently read'],
  ['title', 'Title'],
  ['author', 'Author'],
];

const memory = { data: null, filter: '' };
const prefs = { sort: 'added' };
try {
  Object.assign(prefs, JSON.parse(localStorage.getItem(PREFS_KEY) || '{}'));
} catch {
  // start with the defaults
}

let view = null;

const fold = (text) => String(text || '').normalize('NFD').replace(/\p{M}+/gu, '').toLowerCase();
const sortTitle = (title) => fold(title).replace(/^(the|a|an)\s+/, '');
const surname = (name) => fold(name).trim().split(/\s+/).pop() || '';

const KIND = { ebook: 'Ebook', audio: 'Audio', audiobook: 'Audiobook', archive: 'Archive', other: 'File' };

/** "epub" -> "EPUB" */
const formatLabel = (format) => (format ? format.toUpperCase() : 'FILE');

const coverSrc = (book) => `/api/collection/cover?book=${encodeURIComponent(book.id)}&v=${book.cover}`;

/** "42%", or "Finished". */
function progressLabel(progress) {
  if (!progress) return '';
  if (progress.finished) return 'Finished';
  return `${Math.max(1, Math.round(progress.fraction * 100))}%`;
}

function progressBar(progress) {
  const pct = Math.round(Math.min(1, Math.max(0, progress.fraction)) * 100);
  const bar = h('span', { class: 'read-bar' });
  bar.style.width = `${pct}%`; // set this way because the page's rules forbid style attributes
  return h('span', {
    class: 'read-track', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(pct),
    'aria-label': `Read ${pct}%`,
  }, bar);
}

const readable = (book) => book.files.some((f) => (f.format === 'epub' || f.kind === 'audiobook') && !f.missing);

/** "12 MP3 files · 9 h 2 min", or "M4B · 9 h 2 min" for an audiobook that is one file. */
function audiobookFacts(files, format, duration) {
  return [files > 1 ? `${n(files)} ${formatLabel(format)} files` : formatLabel(format), audioLength(duration)].filter(Boolean).join(' · ');
}

/** "Book.Name.EPUB" -> "epub" */
const extOf = (name) => (name.lastIndexOf('.') > 0 ? name.slice(name.lastIndexOf('.') + 1).toLowerCase() : '');

/** Whether the server can make an epub out of a file of this kind right now. */
const canConvert = (format) => Boolean(memory.data?.convert?.available && memory.data.convert.formats.includes(format));

/** What is being done about making a file into an epub, if anything: { state, error }. */
const conversionOf = (path) => memory.data?.conversions?.find((c) => c.path === path) || null;

/** A bar that moves without saying how far it is, for work whose end cannot be told. */
const busyBar = (label) => h('div', { class: 'progress-track is-unknown', role: 'progressbar', 'aria-label': label }, h('div', { class: 'progress-bar' }));

/**
 * The lines under a file that say how making its epub is going, and the button that starts it.
 * @param {{path: string, name: string, format: string}} file
 * @param {object} o
 * @param {string} o.started what to say once it has started
 * @param {() => void} o.onChange
 * @returns {{lines: Array<HTMLElement>, button: HTMLElement | null}}
 */
function conversionParts(file, { started, onChange }) {
  const job = conversionOf(file.path);
  const lines = [];
  const act = (name, body, after) => async (e) => {
    const pressed = e.currentTarget;
    pressed.disabled = true;
    try {
      await postJson(`/api/collection/${name}`, body);
      after?.();
      onChange();
    } catch (err) {
      toast(err.message);
      pressed.disabled = false;
    }
  };
  if (job?.state === 'working') {
    // What calibre says it is doing, so a slow conversion can be told from a stuck one.
    const since = job.startedAt ? ` Started ${ago(new Date(job.startedAt).toISOString())}.` : '';
    lines.push(
      h('p', { class: 'dl-text' },
        job.stage ? `Being made into an epub: ${job.stage} (${job.percent}%).` : 'Being made into an epub. A long book can take a few minutes.',
        since, ' ',
        h('button', { type: 'button', class: 'text-button', onclick: act('convert-dismiss', { path: file.path }) }, 'Stop')),
      busyBar(`Converting ${file.name}`),
    );
  } else if (job?.state === 'waiting') {
    lines.push(h('p', { class: 'dl-text' }, 'Waiting its turn to be made into an epub. ',
      h('button', { type: 'button', class: 'text-button', onclick: act('convert-dismiss', { path: file.path }) }, 'Don’t convert')));
  } else if (job?.state === 'failed') {
    lines.push(h('p', { class: 'dl-text dl-problem' }, `No epub was made: ${job.error} `,
      h('button', { type: 'button', class: 'text-button', onclick: act('convert-dismiss', { path: file.path }) }, 'Hide this')));
  }
  const idle = !job || job.state === 'failed';
  const button = idle && canConvert(file.format) ? h('button', {
    type: 'button', class: 'button is-quiet',
    title: 'Make an epub out of this file, which reads better and opens in the reader app. The file itself stays.',
    onclick: act('convert', { path: file.path }, () => toast(started, { done: true })),
  }, job ? 'Try again' : 'Convert to epub') : null;
  return { lines, button };
}

// ------------------------------------------------------------- the dialogs

/** Send one file to the server's download folder. Resolves with what the server says it did with it. */
function sendBook(file, { convert, keep }, onProgress, sending) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    sending.xhr = xhr;
    xhr.open('POST', `/api/collection/upload${convert ? `?convert=1${keep ? '&keep=1' : ''}` : ''}`);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.setRequestHeader('X-Filename', encodeURIComponent(file.name));
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress(e.loaded / e.total);
    };
    xhr.onload = () => {
      let body = null;
      try {
        body = JSON.parse(xhr.responseText);
      } catch {
        // not JSON
      }
      if (xhr.status >= 200 && xhr.status < 300 && body?.path) return resolve(body);
      return reject(new Error(body?.error || `Uploading ${file.name} failed (${xhr.status}).`));
    };
    xhr.onerror = () => reject(new Error('The upload was interrupted. Check your connection and try again.'));
    xhr.onabort = () => reject(new Error('The upload was stopped.'));
    xhr.send(file);
  });
}

/**
 * Upload books from this device into the download folder, where they wait to be given a title.
 * Files that are not epubs can be made into one on the way.
 *
 * @param {File[]} [dropped] files to start with, such as ones dropped on the page
 * @param {object} o
 * @param {() => void} o.onDone        the folder may have changed
 * @param {(file: {path: string, name: string}) => void} o.onOne a single book was uploaded: say which book it is
 */
export function openUpload(dropped, { onDone, onOne }) {
  const dialog = $('upload-dialog');
  const body = $('upload-body');
  const limit = memory.data?.upload?.maxBytes || 0;
  const formats = memory.data?.upload?.formats || ['epub'];
  const convert = memory.data?.convert || { available: false, formats: [] };
  const sending = { xhr: null, alive: true };
  let next = null;
  const fileInput = h('input', { type: 'file', multiple: true, class: 'visually-hidden', tabindex: '-1' });

  dialog.addEventListener('close', () => {
    sending.alive = false;
    sending.xhr?.abort();
    onDone();
    next?.();
  }, { once: true });
  // A file let go of beside the box must not make the browser open it in place of the app.
  if (!dialog.dataset.guarded) {
    dialog.dataset.guarded = 'yes';
    for (const type of ['dragover', 'drop']) dialog.addEventListener(type, (e) => e.preventDefault());
  }

  function idle(error) {
    const drop = h('div', { class: 'drop' },
      h('p', null, 'Drop books here, or choose them from this device. You can add several at once.'),
      h('div', { class: 'drop-actions' },
        h('button', { type: 'button', class: 'button is-primary', onclick: () => fileInput.click() }, icon('upload'), 'Choose files'),
      ),
    );
    drop.addEventListener('dragover', (e) => {
      e.preventDefault();
      drop.classList.add('is-over');
    });
    drop.addEventListener('dragleave', () => drop.classList.remove('is-over'));
    drop.addEventListener('drop', (e) => {
      e.preventDefault();
      e.stopPropagation();
      drop.classList.remove('is-over');
      const files = [...(e.dataTransfer?.files || [])];
      if (files.length) chosen(files);
    });
    setChildren(body,
      h('p', null, convert.available
        ? 'Epubs go into your collection as they are. A PDF, a Kindle file (MOBI, AZW3) or a document (DOCX, RTF, TXT and the like) can be made into an epub on the way, which reads better on a phone and opens in the reader app.'
        : 'Epubs open in the reader app. Other ebooks, such as PDFs and Kindle files, are kept as they are.'),
      error ? h('p', { class: 'callout is-error', role: 'alert' }, error) : null,
      drop,
      fileInput,
      convert.available ? null : h('p', { class: 'field-hint upload-note' },
        'This server cannot make epubs out of other files yet: that takes calibre, which is not installed on it. DEPLOYMENT.md in the app’s folder says how to add it.'),
    );
  }

  function chosen(files) {
    const picks = files.map((file, i) => {
      const format = extOf(file.name);
      const problem = !formats.includes(format) ? 'Not an ebook, so it is left out.'
        : limit && file.size > limit ? `Over the ${formatBytes(limit)} upload limit, so it is left out.`
          : file.size === 0 ? 'An empty file, so it is left out.' : '';
      const convertible = !problem && format !== 'epub' && convert.formats.includes(format);
      const box = convertible && convert.available ? h('input', { type: 'checkbox', id: `upload-convert-${i}` }) : null;
      if (box) box.checked = true;
      return {
        file,
        problem,
        convertible,
        convert: () => Boolean(box?.checked),
        box,
        el: h('li', { class: `pick${problem ? ' is-left-out' : ''}` },
          h('p', { class: 'drop-file' }, `${file.name} (${formatBytes(file.size)})`),
          problem ? h('p', { class: 'field-hint' }, problem) : null,
          box ? h('div', { class: 'field is-check' }, h('label', null, box, h('span', null, 'Convert to epub'))) : null,
          convertible && !convert.available ? h('p', { class: 'field-hint' }, `Uploaded as ${formatLabel(format)}: this server cannot convert yet.`) : null,
        ),
      };
    });
    const good = picks.filter((p) => !p.problem);
    if (!good.length) {
      idle(picks.length === 1 ? `${picks[0].file.name}: ${picks[0].problem.replace(', so it is left out', '')}` : 'None of these files are ebooks that can be uploaded.');
      return;
    }

    // What happens to a file once its epub is made is asked once, for all of them.
    const keepBox = h('input', { type: 'checkbox' });
    const keepField = h('div', { class: 'field is-check' },
      h('label', null, keepBox, h('span', null, 'Keep the original files on the server too')),
      h('p', { class: 'field-hint' }, 'Otherwise only the epub is kept there. The files on this device are not touched either way.'));
    const showKeep = () => {
      keepField.hidden = !good.some((p) => p.convert());
    };
    for (const p of good) p.box?.addEventListener('change', showKeep);
    showKeep();

    setChildren(body,
      h('div', { class: 'drop' },
        h('ul', { class: 'picks' }, picks.map((p) => p.el)),
        keepField,
        h('div', { class: 'drop-actions' },
          h('button', { type: 'button', class: 'button is-primary', onclick: () => run(good, keepBox.checked) },
            icon('upload'), good.length === 1 ? 'Upload' : `Upload ${n(good.length)} files`),
          h('button', { type: 'button', class: 'button is-quiet', onclick: () => idle() }, 'Choose different files'),
        ),
      ),
      fileInput,
    );
  }

  async function run(picks, keep) {
    const label = h('p', { class: 'drop-file' });
    const text = h('span');
    const percent = h('span');
    const bar = h('div', { class: 'progress-bar' });
    const track = h('div', { class: 'progress-track', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100' }, bar);
    const show = (fraction) => {
      const pct = Math.round(Math.min(1, Math.max(0, fraction)) * 100);
      percent.textContent = `${pct}%`;
      bar.style.width = `${pct}%`; // set this way because the page's rules forbid style attributes
      track.setAttribute('aria-valuenow', String(pct));
    };
    text.textContent = 'Uploading…';
    setChildren(body, h('div', { class: 'drop' }, label,
      h('div', { class: 'progress' }, h('div', { class: 'progress-label' }, text, percent), track),
      h('div', { class: 'drop-actions' }, h('button', { type: 'button', class: 'button is-quiet', onclick: () => dialog.close() }, 'Stop'))));

    const total = picks.reduce((sum, p) => sum + p.file.size, 0) || 1;
    const results = [];
    let sent = 0;
    for (const [i, pick] of picks.entries()) {
      if (!sending.alive) return;
      label.textContent = picks.length > 1 ? `${pick.file.name} (${i + 1} of ${picks.length})` : pick.file.name;
      const base = sent;
      show(base / total);
      try {
        const res = await sendBook(pick.file, { convert: pick.convert(), keep }, (f) => show((base + f * pick.file.size) / total), sending);
        results.push({ pick, res });
      } catch (err) {
        if (!sending.alive) return;
        results.push({ pick, error: err.message });
      }
      sent += pick.file.size;
    }
    sending.xhr = null;
    if (sending.alive) finished(results);
  }

  function finished(results) {
    const ok = results.filter((r) => r.res);
    // One book, there and ready: straight on to saying which book it is.
    if (results.length === 1 && ok.length === 1 && !ok[0].res.converting && !ok[0].res.notConverted) {
      const { res } = ok[0];
      if (res.book) {
        toast(`“${res.name}” is in your collection already, as ${res.book.title}.`, { done: true });
      } else {
        next = () => onOne({ path: res.path, name: res.name });
        toast(res.existed ? `“${res.name}” was on the server already.` : `Uploaded “${res.name}”.`, { done: true });
      }
      dialog.close();
      return;
    }
    const converting = ok.filter((r) => r.res.converting).length;
    const row = ({ pick, res, error }) => h('li', { class: `dl${error ? ' is-failed' : ''}` }, h('div', { class: 'dl-main' },
      h('p', { class: 'dl-name' }, res?.name || pick.file.name),
      h('p', { class: 'dl-text' }, error
        || (res.converting ? 'Uploaded. It is being made into an epub now.'
          : res.notConverted ? `Uploaded as it is. ${res.notConverted}`
            : res.book ? `In your collection already, as ${res.book.title}.`
              : res.existed ? 'Was on the server already.' : 'Uploaded.')),
    ));
    setChildren(body,
      ok.length ? h('p', { class: 'callout is-done', role: 'status' },
        `${plural(ok.length, 'file')} uploaded.`,
        converting ? ` ${converting === ok.length ? (converting === 1 ? 'It is' : 'They are') : `${n(converting)} of them ${converting === 1 ? 'is' : 'are'}`} being made into ${converting === 1 ? 'an epub' : 'epubs'}, one at a time.` : '')
        : h('p', { class: 'callout is-error', role: 'alert' }, results.length === 1 ? 'The file was not uploaded.' : 'None of the files were uploaded.'),
      h('ul', { class: 'dl-list upload-results' }, results.map(row)),
      ok.length ? h('p', null, converting
        ? 'Each epub shows up under “Not sorted yet” on the Collection page when it is ready, usually within a few minutes. There you say which book it is.'
        : 'They wait under “Not sorted yet” on the Collection page, where you say which book each one is.') : null,
      h('div', { class: 'form-actions' },
        h('button', { type: 'button', class: 'button is-primary', onclick: () => dialog.close() }, 'Done'),
        h('button', { type: 'button', class: 'button is-quiet', onclick: () => idle() }, 'Upload more'),
      ),
    );
    onDone();
  }

  fileInput.addEventListener('change', () => {
    const files = [...(fileInput.files || [])];
    fileInput.value = '';
    if (files.length) chosen(files);
  });

  if (dropped?.length) chosen(dropped);
  else idle();
  dialog.showModal();
}

/** Tie a loose file to a title: from the library, from Hardcover, or with the file's own details. */
function openAttach(file, { onDone }) {
  const dialog = $('attach-dialog');
  const body = $('attach-body');
  let alive = true;
  let typing = null;
  let asked = 0;
  let info = null;

  const says = h('p', { class: 'attach-says' });
  // What is asked about an audiobook before it is added: its other parts, and the archive it comes in.
  const partsBox = h('input', { type: 'checkbox' });
  partsBox.checked = true;
  const partsText = h('span');
  const partsField = h('div', { class: 'field is-check', hidden: true }, h('label', null, partsBox, partsText));
  const archiveBox = h('input', { type: 'checkbox' });
  archiveBox.checked = true;
  const archiveField = h('div', { class: 'field is-check', hidden: true },
    h('label', null, archiveBox, h('span', null, 'Delete the archive once it is unpacked')),
    h('p', { class: 'field-hint' }, 'The audio files are unpacked into a folder next to it. Without the archive they take up the room only once.'));
  const input = h('input', {
    type: 'search', class: 'lib-input attach-input', placeholder: 'Title and author', 'aria-label': 'Look for the book',
    spellcheck: 'false', autocomplete: 'off', enterkeyhint: 'search',
  });
  const results = h('div', { class: 'attach-results', 'aria-live': 'polite' });
  const note = h('div', { class: 'attach-note' });
  const ownTitle = h('input', { type: 'text', id: 'attach-title', autocomplete: 'off' });
  const ownAuthors = h('input', { type: 'text', id: 'attach-authors', autocomplete: 'off' });
  const ownSubmit = h('button', { type: 'submit', class: 'button' }, 'Add with these details');
  const own = h('details', { class: 'more-options' },
    h('summary', null, 'Not on Hardcover? Add it by hand'),
    h('form', { class: 'form', onsubmit: (e) => {
      e.preventDefault();
      attach({ title: ownTitle.value, authors: ownAuthors.value }, ownSubmit);
    } },
      h('div', { class: 'field' }, h('label', { for: 'attach-title' }, 'Title'), ownTitle),
      h('div', { class: 'field' }, h('label', { for: 'attach-authors' }, 'Author'), ownAuthors,
        h('p', { class: 'field-hint' }, 'Leave both as they are to use what the file says about itself.')),
      h('div', { class: 'form-actions' }, ownSubmit),
    ),
  );

  setChildren(body,
    h('p', { class: 'dl-name attach-file' }, file.name),
    says,
    partsField,
    archiveField,
    h('form', { class: 'attach-search', role: 'search', onsubmit: (e) => {
      e.preventDefault();
      clearTimeout(typing);
      look();
    } }, input, h('button', { type: 'submit', class: 'button' }, 'Look up')),
    results,
    note,
    own,
  );

  async function attach(choice, button) {
    button.disabled = true;
    const extra = {};
    if (info?.audiobook?.parts && partsBox.checked) extra.parts = info.audiobook.parts.map((part) => part.path);
    if (info?.unpack) {
      extra.keepArchive = !archiveBox.checked;
      says.textContent = 'Unpacking the archive. A large one takes a minute…';
    }
    try {
      const res = await postJson('/api/collection/attach', { path: file.path, ...choice, ...extra });
      dialog.close();
      toast(`Added to your collection: ${res.book.title}`, { done: true });
      onDone();
    } catch (err) {
      toast(err.message);
      if (alive && info?.unpack) says.textContent = err.message;
      button.disabled = false;
    }
  }

  /** A title that is in the collection already: the file is added to it, beside what it has. */
  function ownButton(book) {
    const has = book.has.map((f) => (f === 'audiobook' ? 'an audiobook' : `the ${formatLabel(f)}`));
    const facts = [book.authors.join(', '), book.series ? seriesLabel(book.series) : '', book.year].filter(Boolean).join(' · ');
    const button = h('button', { type: 'button', class: 'choice', onclick: () => attach({ book: book.bookId }, button) },
      coverEl(book, book.coverStamp ? `/api/collection/cover?book=${encodeURIComponent(book.bookId)}&v=${book.coverStamp}` : ''),
      h('span', { class: 'choice-main' },
        h('span', { class: 'choice-title' }, book.title),
        h('span', { class: 'choice-facts' }, facts || 'Author unknown'),
        h('span', { class: 'book-tags' },
          h('span', { class: 'status is-have' }, 'In your collection'),
          h('span', { class: 'status is-reading' }, `Has ${has.join(' and ')}`),
        ),
      ),
    );
    return button;
  }

  function choiceButton(book) {
    const src = book.cover === 'library'
      ? `/api/hardcover/cover?book=${book.id}&v=${book.coverStamp}`
      : `/api/collection/lookup-cover?id=${book.id}&v=${book.coverStamp}`;
    const facts = [book.authors.join(', '), book.series ? seriesLabel(book.series) : '', book.year].filter(Boolean).join(' · ');
    const button = h('button', { type: 'button', class: 'choice', onclick: () => attach({ hardcoverId: book.id }, button) },
      coverEl(book, book.cover ? src : ''),
      h('span', { class: 'choice-main' },
        h('span', { class: 'choice-title' }, book.title),
        book.subtitle ? h('span', { class: 'choice-facts' }, book.subtitle) : null,
        h('span', { class: 'choice-facts' }, facts || 'Author unknown'),
        h('span', { class: 'book-tags' },
          h('span', { class: `status${book.inLibrary ? ' is-read' : ''}` }, book.inLibrary ? 'In your library' : 'On Hardcover'),
          book.inCollection ? h('span', { class: 'status is-reading' }, 'Already has a file') : null,
        ),
      ),
    );
    return button;
  }

  function renderResults(found, { looking = false } = {}) {
    // A title of the collection comes first, and is not listed a second time as a book on Hardcover.
    const mine = found.mine || [];
    const listed = new Set(mine.map((b) => b.hardcoverId).filter(Boolean));
    const all = [...found.library, ...found.catalog].filter((b) => !listed.has(b.id));
    if (all.length || mine.length) {
      setChildren(results, mine.map(ownButton), all.map(choiceButton));
    } else if (looking) {
      setChildren(results, h('p', { class: 'dl-empty' }, 'Looking…'));
    } else if (!found.can.connected) {
      setChildren(results);
    } else {
      setChildren(results, h('p', { class: 'dl-empty' }, found.q
        ? `Nothing ${found.can.catalog ? 'on Hardcover' : 'in your Hardcover library'} matches “${found.q}”.`
        : 'Type a title to look for.'));
    }

    const notes = [];
    if (found.catalogError) notes.push(h('p', { class: 'callout is-error' }, `Hardcover could not be searched: ${found.catalogError}`));
    if (!found.can.hardcover) {
      notes.push(h('p', { class: 'field-hint' }, 'Hardcover is not set up on this server, so titles cannot be looked up. The file can still be added with its own details.'));
    } else if (!found.can.connected) {
      notes.push(h('p', { class: 'field-hint' },
        'Connect your Hardcover account to tie files to its books. ',
        h('a', { class: 'text-button', href: hardcoverSignInUrl('/?v=collection') }, 'Connect Hardcover')));
    } else if (!found.can.catalog) {
      notes.push(h('p', { class: 'field-hint' },
        'Only the books in your Hardcover library are looked in. To find any book, allow the scope ',
        h('code', null, 'read:catalog:search'), ' on your app at hardcover.app, then ',
        h('a', { class: 'text-button', href: '/auth/hardcover?catalog=1&next=%2F%3Fv%3Dcollection' }, 'sign in once more'), '.'));
    }
    setChildren(note, notes);
  }

  async function look() {
    const q = input.value.trim();
    const mine = ++asked;
    if (!q) {
      renderResults({ q: '', mine: info?.mine || [], library: info?.guesses || [], catalog: [], can: info?.can || { hardcover: true, connected: true, catalog: true } });
      return;
    }
    try {
      const found = await getJson(`/api/collection/lookup?q=${encodeURIComponent(q)}`);
      if (!alive || mine !== asked) return;
      // What the file name itself suggested stays on top when it still fits the search.
      renderResults(found);
    } catch (err) {
      if (alive && mine === asked) setChildren(results, h('p', { class: 'callout is-error' }, err.message));
    }
  }

  input.addEventListener('input', () => {
    clearTimeout(typing);
    typing = setTimeout(look, 350);
  });

  dialog.addEventListener('close', () => {
    alive = false;
    clearTimeout(typing);
  }, { once: true });

  says.textContent = 'Reading the file…';
  setChildren(results);
  dialog.showModal();

  getJson(`/api/collection/describe?path=${encodeURIComponent(file.path)}`).then((described) => {
    if (!alive) return;
    info = described;
    const e = described.embedded;
    const a = described.audiobook;
    const length = a ? `An audiobook: ${audiobookFacts(a.files + (a.parts?.length || 0), described.format, a.parts ? 0 : a.duration)}. ` : '';
    if (described.unpack) {
      says.textContent = `This archive holds an audiobook: ${plural(described.unpack.files, 'audio file')}, ${formatBytes(described.unpack.bytes)}. Which book is it?`;
      archiveField.hidden = false;
      ownTitle.value = described.query;
    } else if (e?.title) {
      says.textContent = `${length}${described.folder ? 'Its files say' : 'The file says'} it is “${e.title}”${e.authors.length ? ` by ${e.authors.join(', ')}` : ''}.`;
      ownTitle.value = e.title;
      ownAuthors.value = e.authors.join(', ');
    } else {
      says.textContent = described.problem
        || (described.format === 'epub' ? 'The file does not say what it is.'
          : a ? `${length}Which book is it?`
            : `${KIND[described.kind]} file, ${formatBytes(described.size)}. Which book is it?`);
      ownTitle.value = described.query;
    }
    if (a?.skipped) says.textContent += ` ${plural(a.skipped, 'file')} in the folder cannot be played and ${a.skipped === 1 ? 'is' : 'are'} left out.`;
    if (a?.parts) {
      partsField.hidden = false;
      partsText.textContent = `Add the ${plural(a.parts.length, 'other part')} with it, as one audiobook`;
    }
    input.value = described.query;
    renderResults({ q: described.query, mine: described.mine, library: described.guesses, catalog: [], can: described.can }, { looking: described.can.connected && Boolean(described.query) });
    if (described.can.connected && described.query) look();
    if (window.matchMedia('(hover: hover) and (pointer: fine)').matches) input.select();
  }).catch((err) => {
    if (!alive) return;
    says.textContent = err.message;
  });
}

/** One title: what it is, its files, and how far it was read. */
function openBook(book, { onChange, onFind }) {
  const dialog = $('collection-dialog');
  const body = $('collection-body');
  $('collection-title').textContent = book.title;

  const facts = [book.year, book.pages ? `${n(book.pages)} pages` : ''].filter(Boolean);
  const p = book.progress;
  const progressFile = p && book.files.find((f) => f.id === p.file);

  // Where the place in the ebook and the place in the audiobook are taken from one another.
  const ebook = book.files.find((f) => f.format === 'epub' && !f.missing);
  const audiobook = book.files.find((f) => f.kind === 'audiobook' && !f.missing);
  const step = h('p', { class: 'bookcard-facts own-sync', hidden: true });
  if (ebook && audiobook) {
    getJson(`/api/collection/sync?book=${encodeURIComponent(book.id)}`).then(({ sync }) => {
      if (!sync) return;
      step.hidden = false;
      step.textContent = sync.quality === 'chapters'
        ? `Reading and listening are kept in step chapter by chapter (${n(sync.matched)} of the recording’s ${plural(sync.chapters, 'chapter')} found in the book): the reader app carries your place from one to the other.`
        : 'Reading and listening are kept in step only roughly: the chapters of the recording could not be found in the book, so the place is carried over by how far through you are.';
    }).catch(() => {});
  }

  const dropArchive = (file) => {
    const button = h('button', {
      type: 'button', class: 'text-button',
      onclick: async () => {
        button.disabled = true;
        try {
          await postJson('/api/collection/drop-archive', { file: file.id });
          dialog.close();
          toast(`Deleted “${file.archive.name}”. The audiobook stays.`, { done: true });
          onChange();
        } catch (err) {
          toast(err.message);
          button.disabled = false;
        }
      },
    }, 'Delete the archive');
    return h('p', { class: 'dl-text' }, `The archive it was unpacked from is still in the folder (${formatBytes(file.archive.size)}). `, button);
  };

  const fileText = (file) => {
    if (file.missing) {
      return file.kind === 'audiobook' && file.tracks.some((x) => !x.missing)
        ? `${plural(file.tracks.filter((x) => x.missing).length, 'file')} of this audiobook ${file.tracks.filter((x) => x.missing).length === 1 ? 'is' : 'are'} no longer in the download folder.`
        : 'This file is no longer in the download folder.';
    }
    if (file.kind === 'audiobook') {
      return [
        'Audiobook', audiobookFacts(file.tracks.length, file.format, file.duration),
        file.chapters.length ? plural(file.chapters.length, 'chapter') : '',
        formatBytes(file.size), 'plays in the reader app',
      ].filter(Boolean).join(' · ');
    }
    return `${formatLabel(file.format)} · ${formatBytes(file.size)}${file.format === 'epub' ? ' · opens in the reader app' : ''}`;
  };

  const hasEpub = book.files.some((f) => f.format === 'epub');
  const fileRow = (file) => {
    const one = file.kind !== 'audiobook' || file.tracks.length === 1;
    const untie = h('button', {
      type: 'button', class: 'button is-quiet', title: `Take this ${file.kind === 'audiobook' ? 'audiobook' : 'file'} off this title. ${one ? 'The file stays' : 'Its files stay'} in the download folder.`,
      onclick: async () => {
        untie.disabled = true;
        try {
          await postJson('/api/collection/detach', { file: file.id });
          dialog.close();
          toast(`“${file.name}” is waiting to be sorted again.`, { done: true });
          onChange();
        } catch (err) {
          toast(err.message);
          untie.disabled = false;
        }
      },
    }, 'Untie');
    // A title without an epub can get one made out of the file it has.
    const making = file.kind === 'audiobook' || file.missing || (hasEpub && !conversionOf(file.path)) ? { lines: [], button: null } : conversionParts(file, {
      started: `Making an epub of “${file.name}”. It is added to this title when it is ready.`,
      onChange: () => {
        dialog.close();
        onChange();
      },
    });
    return h('li', { class: `dl${file.missing ? ' is-failed' : ''}` },
      h('div', { class: 'dl-main' },
        h('p', { class: 'dl-name' }, file.name),
        h('p', { class: 'dl-text' }, fileText(file)),
        making.lines,
        file.skipped ? h('p', { class: 'dl-text' }, `${plural(file.skipped, 'file')} in its folder cannot be played and ${file.skipped === 1 ? 'is' : 'are'} left out.`) : null,
        file.archive ? dropArchive(file) : null,
      ),
      h('div', { class: 'dl-actions' },
        // An audiobook of many files has no one file to save.
        making.button,
        file.missing || !one ? null : h('a', { class: 'button is-quiet', href: `/api/collection/file?id=${encodeURIComponent(file.id)}`, download: file.kind === 'audiobook' ? file.tracks[0].name : file.name }, icon('download'), 'Save'),
        untie,
      ),
    );
  };

  const remove = h('button', {
    type: 'button', class: 'button is-quiet',
    onclick: async () => {
      dialog.close();
      const ok = await askConfirm({
        title: `Take “${book.title}” out of your collection?`,
        text: `${book.files.length === 1 ? 'Its file stays' : `Its ${book.files.length} files stay`} in the download folder and can be added again. Where you were in the book is forgotten.`,
        action: 'Take it out',
      });
      if (!ok) return;
      try {
        await postJson('/api/collection/remove', { book: book.id });
        onChange();
      } catch (err) {
        toast(err.message);
      }
    },
  }, 'Take out of the collection');

  setChildren(body,
    h('div', { class: 'own-head' },
      coverEl(book, book.cover ? coverSrc(book) : ''),
      h('div', { class: 'bookcard-main' },
        book.subtitle ? h('p', { class: 'bookcard-sub' }, book.subtitle) : null,
        h('p', { class: 'bookcard-by' },
          book.authors.length ? `by ${book.authors.join(', ')}` : 'Author unknown',
          book.series ? h('span', { class: 'bookcard-series' }, ` · ${seriesLabel(book.series)}`) : null,
        ),
        facts.length ? h('p', { class: 'bookcard-facts' }, facts.join(' · ')) : null,
        h('p', { class: 'bookcard-facts' }, `Added ${day(new Date(book.addedAt).toISOString())}${book.hardcoverId ? '' : ' · not tied to Hardcover'}`),
        p ? h('div', { class: 'own-progress' },
          progressBar(p),
          h('p', { class: 'bookcard-facts' },
            h('strong', null, progressLabel(p)),
            p.locator?.chapter ? ` · ${p.locator.chapter}` : '',
            ` · ${progressFile?.kind === 'audiobook' ? 'listened' : 'read'} ${ago(new Date(p.updatedAt).toISOString())}${p.device ? ` on ${p.device}` : ''}`,
            progressFile && progressFile.kind !== 'audiobook' && book.files.length > 1 ? ` (${formatLabel(progressFile.format)})` : ''),
        ) : readable(book) ? h('p', { class: 'bookcard-facts' }, 'Not opened in the reader app yet.') : null,
        step,
      ),
    ),
    book.description ? h('p', { class: 'bookcard-text own-text' }, book.description) : null,
    h('ul', { class: 'dl-list own-files' }, book.files.map(fileRow)),
    h('div', { class: 'form-actions' },
      book.hardcoverId && onFind ? h('button', {
        type: 'button', class: 'button',
        onclick: () => {
          dialog.close();
          onFind(book);
        },
      }, 'Find more files') : null,
      book.slug ? h('a', { class: 'button is-quiet', href: `https://hardcover.app/books/${encodeURIComponent(book.slug)}`, target: '_blank', rel: 'noopener noreferrer' }, 'Open on Hardcover', icon('out')) : null,
      remove,
    ),
  );
  dialog.showModal();
}

/** Pair the reader app on a phone, and see or remove the devices that are paired. */
export function openReaderApp() {
  const dialog = $('devices-dialog');
  const body = $('devices-body');
  let alive = true;
  let timer = null;
  dialog.addEventListener('close', () => {
    alive = false;
    clearTimeout(timer);
  }, { once: true });

  const onPhone = /Android/i.test(navigator.userAgent);
  const address = location.origin;
  const codeEl = h('strong', { class: 'pair-code' }, '····-····');
  const codeNote = h('span', { class: 'field-hint' });
  const openLink = h('a', { class: 'button is-primary', href: '#', hidden: true }, 'Open in the reader app');
  const list = h('ul', { class: 'dl-list' });
  const listTitle = h('h3', { class: 'section-title', hidden: true }, 'Paired devices');
  const apk = h('p', { class: 'field-hint', hidden: true });

  async function newCode() {
    clearTimeout(timer);
    try {
      const made = await postJson('/api/devices/code');
      if (!alive) return;
      codeEl.textContent = made.code;
      const minutes = Math.round((made.expiresAt - Date.now()) / 60000);
      codeNote.textContent = `Works once, for ${minutes} minutes.`;
      openLink.href = `shelfmark://pair?server=${encodeURIComponent(address)}&code=${encodeURIComponent(made.code)}`;
      openLink.hidden = !onPhone;
      // A code that ran out is replaced while the dialog stays open.
      timer = setTimeout(newCode, Math.max(30_000, made.expiresAt - Date.now() - 5000));
    } catch (err) {
      if (alive) codeNote.textContent = err.message;
    }
  }

  function renderDevices(devices) {
    listTitle.hidden = devices.length === 0;
    setChildren(list, devices.map((d) => {
      const remove = h('button', {
        type: 'button', class: 'button is-quiet',
        onclick: async () => {
          remove.disabled = true;
          try {
            const res = await postJson('/api/devices/remove', { id: d.id });
            if (alive) renderDevices(res.devices);
          } catch (err) {
            toast(err.message);
            remove.disabled = false;
          }
        },
      }, 'Remove');
      return h('li', { class: 'dl' },
        h('div', { class: 'dl-main' },
          h('p', { class: 'dl-name' }, d.name),
          h('p', { class: 'dl-text' }, `Paired ${day(new Date(d.createdAt).toISOString())} · last seen ${ago(new Date(d.seenAt).toISOString())}`)),
        h('div', { class: 'dl-actions' }, remove),
      );
    }));
  }

  const steps = session.authRequired
    ? h('ol', { class: 'pair-steps' },
      h('li', null, 'Install Shelfmark Reader on your Android phone and open it.'),
      h('li', null, 'Give it the address of this Shelfmark: ', h('code', null, address)),
      h('li', null, 'And this code: ', codeEl, ' ', codeNote),
    )
    : h('ol', { class: 'pair-steps' },
      h('li', null, 'Install Shelfmark Reader on your Android phone and open it.'),
      h('li', null, 'Give it the address of this Shelfmark: ', h('code', null, address)),
      h('li', null, 'That is all: this Shelfmark has no sign-in, so the app needs no code.'),
    );

  setChildren(body,
    h('p', null, 'Shelfmark Reader is the Android app for the epubs and audiobooks in your collection. It keeps them on the phone for reading and listening anywhere, carries your place between the two, and tells this page how far you are.'),
    steps,
    apk,
    session.authRequired ? h('div', { class: 'form-actions' },
      openLink,
      h('button', { type: 'button', class: 'button is-quiet', onclick: newCode }, 'New code'),
    ) : null,
    listTitle,
    list,
  );
  dialog.showModal();

  if (session.authRequired) newCode();
  getJson('/api/devices').then((res) => {
    if (!alive) return;
    renderDevices(res.devices);
    if (res.apk) {
      apk.hidden = false;
      setChildren(apk, 'The app is not in any store. ', h('a', { class: 'text-button', href: res.apk, download: '' }, 'Download the APK'), ' and open it on the phone to install it.');
    }
  }).catch(() => {});
}

// ---------------------------------------------------------------- the page

const compare = {
  added: (a, b) => b.addedAt - a.addedAt,
  read: (a, b) => (b.progress?.updatedAt || 0) - (a.progress?.updatedAt || 0) || compare.added(a, b),
  title: (a, b) => sortTitle(a.title).localeCompare(sortTitle(b.title)),
  author: (a, b) => surname(a.authors[0]).localeCompare(surname(b.authors[0])) || compare.title(a, b),
};

function bookItem(book) {
  const formats = [...new Set(book.files.map((f) => (f.kind === 'audiobook' ? 'audiobook' : f.format)))];
  const p = book.progress;
  return h('li', null, h('button', { type: 'button', class: 'book is-owned', 'data-id': book.id, title: `Show the files of “${book.title}”` },
    coverEl(book, book.cover ? coverSrc(book) : ''),
    p ? progressBar(p) : null,
    h('span', { class: 'book-main' },
      h('span', { class: 'book-title' }, book.title),
      book.authors.length ? h('span', { class: 'book-author' }, book.authors.join(', ')) : null,
      book.series ? h('span', { class: 'book-series' }, seriesLabel(book.series)) : null,
    ),
    h('span', { class: 'book-tags' },
      formats.map((f) => h('span', { class: `status${f === 'epub' || f === 'audiobook' ? ' is-read' : ''}` }, formatLabel(f))),
      p ? h('span', { class: 'book-stars' }, progressLabel(p)) : null,
      book.files.some((f) => f.missing) ? h('span', { class: 'status is-dnf' }, 'File missing') : null,
    ),
  ));
}

/**
 * Build the Collection page inside `container`.
 *
 * @param {HTMLElement} container
 * @param {object} o
 * @param {(book: object) => void} [o.onFind] look for more files of a book in the lists
 */
export function mountCollection(container, o = {}) {
  unmountCollection();
  const state = { alive: true };

  const meta = h('p', { class: 'place-meta' });
  const notes = h('div');
  const looseList = h('ul', { class: 'dl-list' });
  const looseCount = h('span', { class: 'group-count' });
  const looseMore = h('div', { class: 'group-foot', hidden: true });
  const looseSection = h('section', { class: 'group', hidden: true },
    h('header', { class: 'group-head' },
      h('h2', { class: 'section-title' }, 'Not sorted yet'),
      h('div', { class: 'group-actions' }, looseCount),
    ),
    looseList,
    looseMore,
  );
  const filter = h('input', {
    type: 'search', class: 'lib-input', placeholder: 'Filter by title, author or series',
    'aria-label': 'Filter the books', spellcheck: 'false', autocomplete: 'off',
  });
  filter.value = memory.filter;
  const sortSelect = h('select', { class: 'lib-input', 'aria-label': 'Sort the books' },
    SORTS.map(([value, label]) => h('option', { value }, label)));
  sortSelect.value = prefs.sort;
  if (sortSelect.value !== prefs.sort) sortSelect.value = prefs.sort = 'added';
  const count = h('p', { class: 'summary lib-count', 'aria-live': 'polite' });
  const bar = h('div', { class: 'lib-bar', hidden: true }, count, h('div', { class: 'lib-tools' }, filter, sortSelect));
  const grid = h('ul', { class: 'books' });
  const body = h('div');
  let showAllLoose = false;

  const reload = () => load({ quiet: true });
  const upload = (files) => {
    // Not while another dialog is open, and not before the page knows what the server takes.
    if (!memory.data || document.querySelector('dialog[open]')) return;
    openUpload(files, { onDone: reload, onOne: (file) => openAttach(file, { onDone: reload }) });
  };
  const uploadButton = h('button', { type: 'button', class: 'button is-primary', hidden: true, onclick: () => upload() }, icon('upload'), 'Upload');

  container.replaceChildren(
    h('div', { class: 'place' },
      h('div', { class: 'place-row' }, h('h1', null, 'Collection'), uploadButton),
      meta,
    ),
    notes, looseSection, bar, body,
  );

  // Books dropped anywhere on the page are uploaded, instead of the browser opening them.
  const dropping = new AbortController();
  let overTimer = null;
  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
  container.addEventListener('dragover', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    container.classList.add('is-over');
    clearTimeout(overTimer);
    overTimer = setTimeout(() => container.classList.remove('is-over'), 150);
  }, { signal: dropping.signal });
  container.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    container.classList.remove('is-over');
    const files = [...e.dataTransfer.files];
    if (files.length) upload(files);
  }, { signal: dropping.signal });

  function looseRow(file) {
    const add = h('button', {
      type: 'button', class: 'button', onclick: () => openAttach(file, { onDone: reload }),
    }, 'Add to collection');
    const folder = file.path.includes('/') ? file.path.slice(0, file.path.lastIndexOf('/')) : '';
    const making = file.folder ? { lines: [], button: null } : conversionParts(file, {
      started: `Making an epub of “${file.name}”. It shows up here when it is ready.`,
      onChange: reload,
    });
    return h('li', { class: 'dl' },
      h('div', { class: 'dl-main' },
        h('p', { class: 'dl-name' }, file.name),
        h('p', { class: 'dl-text' }, [
          file.folder ? `Audiobook · ${n(file.files)} ${formatLabel(file.format)} ${file.files === 1 ? 'file' : 'files'}`
            : KIND[file.kind] === 'File' ? formatLabel(file.format) : `${KIND[file.kind]} · ${formatLabel(file.format)}`,
          formatBytes(file.size),
          `arrived ${ago(new Date(file.modifiedAt).toISOString())}`,
          folder ? `in ${folder}` : '',
        ].filter(Boolean).join(' · ')),
        making.lines,
      ),
      h('div', { class: 'dl-actions' }, making.button, add),
    );
  }

  function render() {
    const { books, loose, folder } = memory.data;
    uploadButton.hidden = false;
    const reading = books.filter((b) => b.progress && !b.progress.finished).length;
    setChildren(meta,
      books.length ? `${plural(books.length, 'book')}${reading ? `, ${n(reading)} being read` : ''} · ` : null,
      'files in ', h('code', null, folder), ' · ',
      h('button', { type: 'button', class: 'text-button', onclick: openReaderApp }, 'Reader app'),
    );

    // Books and audio first; covers, notes and the like wait behind "Show all".
    const main = loose.filter((f) => f.kind !== 'other');
    const shown = showAllLoose ? loose : main;
    looseSection.hidden = loose.length === 0;
    looseCount.textContent = shown.some((f) => f.folder) ? `${n(shown.length)} to sort` : plural(shown.length, 'file');
    setChildren(looseList, shown.slice(0, 200).map(looseRow));
    const hidden = loose.length - main.length;
    looseMore.hidden = hidden === 0;
    setChildren(looseMore, h('button', {
      type: 'button', class: 'text-button',
      onclick: () => {
        showAllLoose = !showAllLoose;
        render();
      },
    }, showAllLoose ? 'Only show books and audio' : `Also show ${plural(hidden, 'other file')}`));

    bar.hidden = books.length === 0;
    const terms = fold(memory.filter.trim()).split(/\s+/).filter(Boolean);
    const matching = books.filter((book) => {
      if (!terms.length) return true;
      const hay = fold(`${book.title} ${book.subtitle || ''} ${book.authors.join(' ')} ${book.series?.name || ''} ${book.files.map((f) => `${f.format} ${f.kind}`).join(' ')}`);
      return terms.every((t) => hay.includes(t));
    }).sort(compare[prefs.sort] || compare.added);

    count.replaceChildren();
    if (matching.length) {
      count.append(h('strong', null, plural(matching.length, 'book')), terms.length ? ' match the filter.' : ' in your collection.');
      grid.replaceChildren(...matching.map(bookItem));
      setChildren(body, grid);
    } else if (books.length) {
      setChildren(body, h('div', { class: 'notice' },
        h('h1', null, `No books match “${memory.filter.trim()}”`),
        h('button', {
          type: 'button', class: 'button',
          onclick: () => {
            filter.value = memory.filter = '';
            render();
          },
        }, 'Clear the filter'),
      ));
    } else {
      setChildren(body, h('div', { class: 'notice' },
        h('h1', null, 'Nothing in your collection yet'),
        h('p', null, loose.length
          ? 'The files above are in your download folder but do not belong to a title yet. Add one to start your collection.'
          : 'Your collection is made of the files in your download folder, each tied to a title: an ebook, an audiobook, or both.'),
        h('ul', null,
          h('li', null, 'Pick a book in your Library and get a file for it: when the download finishes, it is added here under that title.'),
          h('li', null, 'Or get any file from Search: it then waits here to be given its title, with a lookup on Hardcover.'),
          h('li', null, 'Or ', h('button', { type: 'button', class: 'text-button', onclick: () => upload() }, 'upload a book'),
            memory.data.convert?.available
              ? ' you have on this device: an epub, or a PDF or Kindle file that is made into an epub on the way.'
              : ' you have on this device.'),
        ),
        h('p', null, 'Epubs and audiobooks in your collection can be read and listened to on your phone with the ',
          h('button', { type: 'button', class: 'text-button', onclick: openReaderApp }, 'reader app'), '.'),
      ));
    }
  }

  async function load({ quiet = false } = {}) {
    if (!quiet && !memory.data) {
      setChildren(body, h('div', { class: 'notice' }, h('h1', null, 'Loading your collection'), h('p', null, 'One moment.')));
    }
    try {
      const data = await getJson('/api/collection');
      if (!state.alive) return;
      memory.data = data;
      render();
    } catch (err) {
      if (!state.alive) return;
      bar.hidden = true;
      looseSection.hidden = true;
      setChildren(body, h('div', { class: 'notice' },
        h('h1', null, 'Your collection could not be loaded'),
        h('p', null, err.status ? err.message : 'The server did not answer. Check that it is running, then try again.'),
        h('button', { type: 'button', class: 'button', onclick: () => load() }, 'Try again'),
      ));
    }
  }

  let typing = null;
  filter.addEventListener('input', () => {
    memory.filter = filter.value;
    clearTimeout(typing);
    typing = setTimeout(render, 120);
  });
  sortSelect.addEventListener('change', () => {
    prefs.sort = sortSelect.value;
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
    } catch {
      // not remembered, that is all
    }
    render();
  });
  grid.addEventListener('click', (e) => {
    const button = e.target.closest('.book');
    const book = button && memory.data.books.find((b) => b.id === button.dataset.id);
    if (book) openBook(book, { onChange: reload, onFind: o.onFind });
  });

  view = {
    stop() {
      state.alive = false;
      clearTimeout(typing);
      clearTimeout(overTimer);
      dropping.abort();
      container.classList.remove('is-over');
    },
    reload,
  };

  window.scrollTo({ top: 0 });
  if (memory.data) render();
  load({ quiet: Boolean(memory.data) });
}

export function unmountCollection() {
  view?.stop();
  view = null;
}

/** The collection changed on the server (a download was added, progress came in): show it. */
export function collectionChanged() {
  if (view) view.reload();
  else memory.data = null;
}

/** Forget what was loaded, such as after signing out. */
export function forgetCollection() {
  memory.data = null;
}
