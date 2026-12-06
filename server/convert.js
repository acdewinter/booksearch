// Making an epub out of another kind of ebook (a PDF, a Kindle file, a Word
// document). Shelfmark does not do this itself: it runs calibre's
// `ebook-convert`, when that is installed on the machine. Without it
// everything else works, and the app says what is missing.
//
// A conversion can take minutes and a good deal of memory, so it runs as a
// process of its own, at low priority, one at a time (the collection sees to
// that), and is stopped when it takes too long or when someone says so.
// Calibre says how far it is as it goes ("34% Running transforms on
// e-book..."), which is passed on, so a slow conversion can be told from a
// stuck one.

import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** What calibre can read and turn into an epub. Comics are left out: an epub of pictures reads no better. */
export const CONVERTIBLE = new Set([
  'pdf', 'mobi', 'azw', 'azw3', 'azw4', 'prc', 'fb2', 'fbz', 'docx', 'odt', 'rtf', 'txt',
  'lit', 'lrf', 'pdb', 'htmlz', 'chm', 'djvu',
]);

// Where calibre puts the program when it is not on the PATH.
const USUAL_PLACES = [
  'ebook-convert',
  '/opt/calibre/ebook-convert',
  '/Applications/calibre.app/Contents/MacOS/ebook-convert',
];
const RECHECK_MS = 60 * 1000;
const VERSION_TIMEOUT_MS = 30 * 1000;
const KEPT_OUTPUT = 16 * 1024;

/** An error whose message is meant for the person using the app. `output` is the last of what calibre printed. */
export class ConvertError extends Error {}

/** One of calibre's progress lines in plain words: "34% Running transforms on e-book..." -> { percent: 34, stage: 'tidying the text' }. */
export function readProgress(line) {
  const m = /^\s*(\d{1,3})%\s+(.*\S)/.exec(line);
  if (!m || Number(m[1]) > 100) return null;
  const said = m[2].replace(/\.+$/, '');
  const stage = /converting input/i.test(said) ? 'reading the file'
    : /transforms/i.test(said) ? 'tidying the text'
      : /output/i.test(said) ? 'writing the epub'
        : said.slice(0, 80);
  return { percent: Number(m[1]), stage };
}

/** Why calibre gave up, from what it printed, in words for the person waiting. */
export function explainFailure(output, format) {
  if (/DRMError|\bDRM\b/.test(output)) return 'This file is protected (DRM), so it cannot be converted.';
  if (format === 'pdf' && /password|encrypted/i.test(output)) return 'This PDF is protected with a password, so it cannot be converted.';
  // The last thing it said that is not part of a Python traceback's listing.
  const lines = output.split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !/^(File "|Traceback|\^+$)/.test(line));
  const last = (lines.pop() || '').replace(/^[\w.]*(Error|Exception):\s*/, '').slice(0, 300);
  return last ? `Calibre could not convert this file: ${last}` : 'Calibre could not convert this file.';
}

export class Converter {
  /**
   * @param {object} o
   * @param {string} o.dataDir     calibre keeps its settings in a folder of its own in here
   * @param {string} [o.command]   the `ebook-convert` to run; empty = looked for in the usual places
   * @param {number} [o.timeoutMs] how long one conversion may take
   */
  constructor(o) {
    this.homeDir = path.join(o.dataDir, 'calibre');
    this.command = (o.command || '').trim();
    this.timeoutMs = o.timeoutMs || 60 * 60 * 1000;
    this.found = null;     // { command, version } once the program was seen to run
    this.checkedAt = 0;
    this.checking = null;
    this.running = new Set();
  }

  /** Whether conversions can be made right now. Looks again by itself now and then, so installing calibre needs no restart. */
  get available() {
    if (!this.found && Date.now() - this.checkedAt > RECHECK_MS) this.check().catch(() => {});
    return Boolean(this.found);
  }

  get version() {
    return this.found?.version || '';
  }

  #env(extra = {}) {
    return {
      ...process.env,
      // Its settings and caches go in the data folder: the app's user may have no home folder to write to.
      CALIBRE_CONFIG_DIRECTORY: path.join(this.homeDir, 'config'),
      CALIBRE_CACHE_DIRECTORY: path.join(this.homeDir, 'cache'),
      // There is no screen on a server.
      QT_QPA_PLATFORM: 'offscreen',
      ...extra,
    };
  }

  /** Look for the program. @returns {Promise<{command: string, version: string} | null>} */
  check() {
    if (this.checking) return this.checking;
    const candidates = this.command ? [this.command] : USUAL_PLACES;
    const tryOne = (command) => new Promise((resolve) => {
      execFile(command, ['--version'], { timeout: VERSION_TIMEOUT_MS, env: this.#env(), windowsHide: true }, (err, stdout) => {
        const version = /calibre\s+([\d.]+)/i.exec(String(stdout || ''))?.[1];
        resolve(!err && version ? { command, version } : null);
      });
    });
    this.checking = (async () => {
      try {
        fs.mkdirSync(this.homeDir, { recursive: true });
      } catch {
        // it will say so itself when it cannot write there
      }
      let found = null;
      for (const command of candidates) {
        found = await tryOne(command);
        if (found) break;
      }
      this.found = found;
      this.checkedAt = Date.now();
      return found;
    })().finally(() => {
      this.checking = null;
    });
    return this.checking;
  }

  /**
   * Convert one file. Resolves when `output` has been written.
   * @param {string} input   the file to read; its extension says what it is
   * @param {string} output  the .epub to write
   * @param {object} [o]
   * @param {string} [o.workDir] a folder for calibre's temporary files, emptied by the caller afterwards
   * @param {AbortSignal} [o.signal] stops the conversion; the error then has `stopped: true`
   * @param {(progress: {percent: number, stage: string}) => void} [o.onProgress] how far calibre says it is
   * Throws ConvertError with a message for the person waiting.
   */
  async convert(input, output, { workDir, signal, onProgress } = {}) {
    const found = this.found || await this.check();
    if (!found) throw new ConvertError('Calibre is not installed on the server, so files cannot be converted.');
    const format = path.extname(input).slice(1).toLowerCase();
    // Calibre's own choices, nothing added. Its extra tidying (--enable-heuristics) was tried for PDFs
    // and left out again: on a real 26 MB PDF it sat for over twenty minutes on work that takes under
    // one without it.
    const args = [input, output];

    await new Promise((resolve, reject) => {
      let child;
      try {
        child = spawn(found.command, args, {
          cwd: workDir || os.tmpdir(),
          env: this.#env(workDir ? { CALIBRE_TEMP_DIR: workDir } : {}),
          stdio: ['ignore', 'pipe', 'pipe'],
          // A group of its own, so the helpers it starts can be stopped along with it.
          detached: process.platform !== 'win32',
          windowsHide: true,
        });
      } catch (err) {
        reject(new ConvertError(`Calibre could not be started: ${err.message}`));
        return;
      }
      this.running.add(child);
      let said = '';
      let line = '';
      let at = null; // the last progress calibre reported
      const hear = (chunk) => {
        said = (said + chunk).slice(-KEPT_OUTPUT);
        const lines = (line + chunk).split(/\r?\n/);
        line = lines.pop().slice(-2000);
        for (const one of lines) {
          const progress = readProgress(one);
          if (!progress) continue;
          at = progress;
          onProgress?.(progress);
        }
      };
      child.stdout.on('data', hear);
      child.stderr.on('data', hear);
      const fail = (message, extra = {}) => reject(Object.assign(new ConvertError(message), { output: said }, extra));

      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        this.#kill(child);
      }, this.timeoutMs);
      let stopped = false;
      const stop = () => {
        stopped = true;
        this.#kill(child);
      };
      if (signal?.aborted) stop();
      else signal?.addEventListener('abort', stop, { once: true });

      child.once('spawn', () => {
        // Converting is the patient job here: downloads and the pages people have open come first,
        // and if memory runs out it is this that should go, not the app.
        try {
          os.setPriority(child.pid, 10);
        } catch {
          // not allowed: it runs at the usual priority
        }
        if (process.platform === 'linux') {
          fs.writeFile(`/proc/${child.pid}/oom_score_adj`, '800', () => {});
        }
      });
      child.once('error', (err) => {
        clearTimeout(timer);
        this.running.delete(child);
        if (err.code === 'ENOENT') {
          // It was there a moment ago and is gone: look again next time.
          this.found = null;
          this.checkedAt = 0;
          reject(new ConvertError('Calibre is not installed on the server, so files cannot be converted.'));
        } else {
          reject(new ConvertError(`Calibre could not be started: ${err.message}`));
        }
      });
      child.once('close', (code, killedBy) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', stop);
        this.running.delete(child);
        if (stopped) {
          fail('Converting was stopped.', { stopped: true });
        } else if (timedOut) {
          const where = at ? `while calibre was ${at.stage} (${at.percent}%)` : 'before calibre said how far it was';
          fail(`Converting took longer than ${Math.round(this.timeoutMs / 60000)} minutes and was stopped ${where}.`);
        } else if (killedBy) {
          fail(killedBy === 'SIGKILL'
            ? 'Converting was stopped part way. The server may have run out of memory.'
            : 'Converting was stopped part way.');
        } else if (code !== 0) {
          fail(explainFailure(said, format));
        } else {
          resolve();
        }
      });
    });

    let size = 0;
    try {
      size = fs.statSync(output).size;
    } catch {
      // nothing was written
    }
    if (!size) throw new ConvertError('Calibre finished without making an epub.');
  }

  #kill(child) {
    try {
      if (process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL');
      else child.kill('SIGKILL');
    } catch {
      try {
        child.kill('SIGKILL');
      } catch {
        // gone already
      }
    }
  }

  /** Stop whatever is being converted, such as when the app shuts down. */
  stop() {
    for (const child of this.running) this.#kill(child);
  }
}
