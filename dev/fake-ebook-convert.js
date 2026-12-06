#!/usr/bin/env node
// A stand-in for calibre's `ebook-convert`, for the tests and for trying the
// upload and convert pages without calibre installed:
//
//   EBOOK_CONVERT=dev/fake-ebook-convert.js npm start
//
// It does not read the book at all. Whatever it is given, it writes a small
// practice epub named after the file. A few words in the file's name make it
// behave like the cases that matter:
//
//   "drm"     gives up the way calibre does on a protected Kindle file
//   "scan"    makes an epub with no text in it, as a scanned PDF comes out
//   "broken"  gives up with an error of the ordinary kind
//   "slow"    takes ten seconds instead of one

import fs from 'node:fs';
import path from 'node:path';
import { makeZip } from '../server/zip.js';
import { makeEpub } from './make-epub.js';

const args = process.argv.slice(2);
if (args.includes('--version')) {
  console.log('ebook-convert (calibre 0.0.1)');
  process.exit(0);
}

const [input, output] = args;
if (!input || !output || !fs.existsSync(input)) {
  console.error('Usage: ebook-convert input_file output_file [options]');
  process.exit(1);
}

const name = path.basename(input, path.extname(input));
const wait = process.env.FAKE_CONVERT_MS ? Number(process.env.FAKE_CONVERT_MS) : /slow/i.test(name) ? 10_000 : 1000;
// Calibre says how far it is in lines like these.
console.log(`1% Converting input to HTML...\nInputFormatPlugin: ${path.extname(input).slice(1).toUpperCase()} Input running`);
setTimeout(() => console.log('34% Running transforms on e-book...'), wait / 3);
setTimeout(() => console.log('67% Running EPUB Output plugin'), (wait * 2) / 3);

setTimeout(() => {
  if (/drm/i.test(name)) {
    console.error(`Traceback (most recent call last):\n  File "runpy.py", line 198, in _run_module_as_main\ncalibre.ebooks.DRMError: ${path.basename(input)} has DRM`);
    process.exit(1);
  }
  if (/broken/i.test(name)) {
    console.error('Traceback (most recent call last):\n  File "site.py", line 83, in main\nValueError: No text found in the file');
    process.exit(1);
  }
  if (/scan/i.test(name)) {
    // Pictures of pages and nothing else.
    fs.writeFileSync(output, makeZip([
      { name: 'mimetype', data: 'application/epub+zip', store: true },
      { name: 'META-INF/container.xml', data: '<?xml version="1.0"?>\n<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>' },
      { name: 'content.opf', data: `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="2.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>${name}</dc:title></metadata><manifest><item id="p1" href="p1.html" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="p1"/></spine></package>` },
      { name: 'p1.html', data: '<html><body><img src="page1.jpg"/></body></html>' },
    ]));
  } else {
    // "Surname, First - Title" is how such files are often named.
    const named = /^(.+?)\s+-\s+(.+)$/.exec(name);
    fs.writeFileSync(output, makeEpub({ title: named ? named[2] : name, author: named ? named[1] : 'Unknown', chapters: 3, paragraphs: 12 }));
  }
  console.log(`EPUB output written to ${output}\nOutput saved to   ${output}`);
}, wait);
