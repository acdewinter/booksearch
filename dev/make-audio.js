// Makes small audio files, for the tests and for trying audiobooks without a
// real one at hand.
//
//   node dev/make-audio.js "data/downloads/The Practice Book (audiobook)"
//
// writes a folder of twelve short WAV files, "Chapter 1" to "Chapter 12",
// which go with the book that dev/make-epub.js writes. They hold a soft
// ticking, so it can be heard that they play.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * A WAV file of quiet ticks: plain sound that every player takes.
 * @param {object} [o]
 * @param {number} [o.seconds]
 * @param {number} [o.pitch] of the tick, in Hz
 * @returns {Buffer}
 */
export function makeWav({ seconds = 2, pitch = 440 } = {}) {
  const rate = 8000;
  const samples = Math.round(seconds * rate);
  const data = Buffer.alloc(samples, 128);
  for (let i = 0; i < samples; i += 1) {
    const inTick = (i % rate) / rate; // one tick a second, fading out over a fifth of it
    if (inTick < 0.2) data[i] = 128 + Math.round(40 * (1 - inTick / 0.2) * Math.sin((2 * Math.PI * pitch * i) / rate));
  }
  const head = Buffer.alloc(44);
  head.write('RIFF', 0, 'latin1');
  head.writeUInt32LE(36 + samples, 4);
  head.write('WAVEfmt ', 8, 'latin1');
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20); // plain samples
  head.writeUInt16LE(1, 22); // one channel
  head.writeUInt32LE(rate, 24);
  head.writeUInt32LE(rate, 28); // bytes a second
  head.writeUInt16LE(1, 32);
  head.writeUInt16LE(8, 34);
  head.write('data', 36, 'latin1');
  head.writeUInt32LE(samples, 40);
  return Buffer.concat([head, data]);
}

const synchsafe = (n) => Buffer.from([(n >> 21) & 0x7f, (n >> 14) & 0x7f, (n >> 7) & 0x7f, n & 0x7f]);

function id3Frame(id, body) {
  const head = Buffer.alloc(10);
  head.write(id, 0, 'latin1');
  head.writeUInt32BE(body.length, 4);
  return Buffer.concat([head, body]);
}

const id3Text = (id, value) => id3Frame(id, Buffer.concat([Buffer.from([3]), Buffer.from(String(value), 'utf8')]));

/**
 * An MP3 of silence, with the tag in front that says what it is. Each frame is
 * 26 bytes and lasts about 26 thousandths of a second, so an hour is 3.6 MB.
 *
 * @param {object} [o]
 * @param {number} [o.seconds]
 * @param {string} [o.title] @param {string} [o.album] @param {string} [o.artist] @param {number} [o.track]
 * @param {Array<{title: string, start: number}>} [o.chapters] chapter marks inside the file, in seconds
 * @param {Buffer} [o.cover] a PNG to put inside
 * @param {boolean} [o.count] say in the first frame how many frames there are, as most files do
 * @returns {Buffer}
 */
export function makeMp3(o = {}) {
  const seconds = o.seconds ?? 2;
  const frames = Math.max(2, Math.round((seconds * 22050) / 576));
  const frame = Buffer.alloc(26);
  frame.set([0xff, 0xf3, 0x10, 0xc0]); // MPEG 2, layer 3, 8 kbit/s, 22050 Hz, one channel
  const parts = [];

  const tagFrames = [];
  if (o.title) tagFrames.push(id3Text('TIT2', o.title));
  if (o.album) tagFrames.push(id3Text('TALB', o.album));
  if (o.artist) tagFrames.push(id3Text('TPE1', o.artist));
  if (o.track) tagFrames.push(id3Text('TRCK', o.track));
  (o.chapters || []).forEach((chapter, i) => {
    const times = Buffer.alloc(16, 0xff);
    times.writeUInt32BE(Math.round(chapter.start * 1000), 0);
    times.writeUInt32BE(Math.round((o.chapters[i + 1]?.start ?? seconds) * 1000), 4);
    tagFrames.push(id3Frame('CHAP', Buffer.concat([Buffer.from(`ch${i}\0`, 'latin1'), times, id3Text('TIT2', chapter.title)])));
  });
  if (o.cover) tagFrames.push(id3Frame('APIC', Buffer.concat([Buffer.from('\x03image/png\0\x03\0', 'latin1'), o.cover])));
  if (tagFrames.length) {
    const body = Buffer.concat(tagFrames);
    parts.push(Buffer.concat([Buffer.from([0x49, 0x44, 0x33, 3, 0, 0]), synchsafe(body.length)]), body);
  }

  if (o.count !== false) {
    // The first frame holds no sound, only the count of the frames that follow.
    const first = Buffer.from(frame);
    first.write('Xing', 4 + 9, 'latin1');
    first.writeUInt32BE(1, 4 + 9 + 4);
    first.writeUInt32BE(frames, 4 + 9 + 8);
    parts.push(first);
  }
  for (let i = 0; i < frames; i += 1) parts.push(frame);
  return Buffer.concat(parts);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const out = process.argv[2];
  if (!out) {
    console.error('Usage: node dev/make-audio.js <folder> [chapters] [seconds per chapter]');
    process.exit(1);
  }
  const chapters = Number.parseInt(process.argv[3] || '12', 10);
  const seconds = Number.parseInt(process.argv[4] || '60', 10);
  fs.mkdirSync(path.resolve(out), { recursive: true });
  for (let i = 1; i <= chapters; i += 1) {
    fs.writeFileSync(path.join(out, `Chapter ${String(i).padStart(2, '0')}.wav`), makeWav({ seconds: seconds + (i % 3) * 5, pitch: 330 + i * 20 }));
  }
  console.log(`Wrote ${chapters} files to ${out}`);
}
