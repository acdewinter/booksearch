// What an audio file says about itself: how long it is, its chapters, its
// title and author, and whether it carries a cover.
//
// Node has no audio reader, and only the outside of each format is needed
// here, never the sound itself: the tag in front of an MP3 and its first
// frame, the table of contents ("moov") of an M4B, the first block of a
// FLAC, the first and last page of an Ogg file, the header of a WAV.
//
// Nothing here reads a whole file, except an MP3 whose bitrate varies and
// which does not say how many frames it has.

import fs from 'node:fs';
import path from 'node:path';

const MAX_TAG = 48 * 1024 * 1024;
const MAX_MOOV = 96 * 1024 * 1024;
const MAX_ART = 12 * 1024 * 1024;
const MAX_CHAPTERS = 2000;

export class AudioError extends Error {}

/** The formats whose length can be told, and which the reader app can play. */
export const PLAYABLE = new Set(['mp3', 'm4b', 'm4a', 'mp4', 'flac', 'ogg', 'oga', 'opus', 'wav']);

const IMAGE_EXT = { 'image/jpeg': '.jpg', 'image/jpg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif' };

const clean = (value, max = 300) => String(value ?? '').replace(/\0+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

/** A file that is read a piece at a time. */
class Source {
  constructor(file) {
    this.fd = fs.openSync(file, 'r');
    this.size = fs.fstatSync(this.fd).size;
  }

  /** Up to `length` bytes from `position`; shorter at the end of the file. */
  read(position, length) {
    const want = Math.max(0, Math.min(length, this.size - position));
    const buf = Buffer.alloc(want);
    let got = 0;
    while (got < want) {
      const n = fs.readSync(this.fd, buf, got, want - got, position + got);
      if (n <= 0) break;
      got += n;
    }
    return got === want ? buf : buf.subarray(0, got);
  }

  close() {
    fs.closeSync(this.fd);
  }
}

/** What kind of picture these bytes are, going by how they begin. */
function imageType(data, declared = '') {
  if (data.length > 3 && data[0] === 0xff && data[1] === 0xd8) return 'image/jpeg';
  if (data.length > 8 && data.readUInt32BE(0) === 0x89504e47) return 'image/png';
  if (data.length > 12 && data.toString('latin1', 0, 4) === 'RIFF' && data.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  if (data.length > 4 && data.toString('latin1', 0, 3) === 'GIF') return 'image/gif';
  const type = declared.toLowerCase();
  return IMAGE_EXT[type] ? type : '';
}

function art(data, declared) {
  const type = imageType(data, declared);
  if (!type || data.length > MAX_ART || data.length < 64) return null;
  return { data, type: type === 'image/jpg' ? 'image/jpeg' : type, ext: IMAGE_EXT[type] };
}

// --------------------------------------------------------------------- MP3

const synchsafe = (buf, at) => ((buf[at] & 0x7f) << 21) | ((buf[at + 1] & 0x7f) << 14) | ((buf[at + 2] & 0x7f) << 7) | (buf[at + 3] & 0x7f);

function decodeText(buf, encoding) {
  if (!buf.length) return '';
  if (encoding === 1) {
    // UTF-16 with a mark in front that says which byte comes first.
    if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) return Buffer.from(buf.subarray(2)).swap16().toString('utf16le');
    return buf.toString('utf16le', buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe ? 2 : 0);
  }
  if (encoding === 2) return Buffer.from(buf.subarray(0, buf.length & ~1)).swap16().toString('utf16le');
  if (encoding === 3) return buf.toString('utf8');
  return buf.toString('latin1');
}

/** Where a piece of text ends: at a zero byte, or at two of them for the two-byte encodings. */
function textEnd(buf, from, encoding) {
  if (encoding === 1 || encoding === 2) {
    for (let i = from; i + 1 < buf.length; i += 2) if (buf[i] === 0 && buf[i + 1] === 0) return [i, i + 2];
    return [buf.length, buf.length];
  }
  const at = buf.indexOf(0, from);
  return at < 0 ? [buf.length, buf.length] : [at, at + 1];
}

const ID3_NAMES = {
  TIT2: 'title', TT2: 'title', TALB: 'album', TAL: 'album', TPE1: 'artist', TP1: 'artist', TPE2: 'albumArtist', TP2: 'albumArtist',
  TCOM: 'composer', TCM: 'composer', TRCK: 'track', TRK: 'track', TPOS: 'disc', TPA: 'disc', TDRC: 'year', TYER: 'year', TYE: 'year',
};

/** The frames of an ID3v2 tag: the facts they give, the chapters, and the picture if asked for. */
function readId3Frames(body, major, out, { wantArt, depth = 0 }) {
  const idLength = major === 2 ? 3 : 4;
  const headLength = major === 2 ? 6 : 10;
  let p = 0;
  while (p + headLength <= body.length) {
    const id = body.toString('latin1', p, p + idLength);
    if (!/^[A-Z0-9]+$/.test(id)) break;
    let size;
    if (major === 2) size = body.readUIntBE(p + 3, 3);
    else if (major === 4) size = synchsafe(body, p + 4);
    else size = body.readUInt32BE(p + 4);
    const start = p + headLength;
    if (size <= 0 || start + size > body.length) break;
    const data = body.subarray(start, start + size);
    p = start + size;

    const name = ID3_NAMES[id];
    if (name && !out[name]) {
      out[name] = clean(decodeText(data.subarray(1), data[0]));
    } else if ((id === 'APIC' || id === 'PIC') && depth === 0) {
      out.hasCover = true;
      if (wantArt && !out.art) {
        const encoding = data[0];
        let at = 1;
        let mime = '';
        if (id === 'PIC') {
          mime = `image/${data.toString('latin1', 1, 4).toLowerCase().replace('jpg', 'jpeg')}`;
          at = 4;
        } else {
          const end = data.indexOf(0, 1);
          if (end < 0) continue;
          mime = data.toString('latin1', 1, end);
          at = end + 1;
        }
        at += 1; // what the picture is of
        const [, after] = textEnd(data, at, encoding);
        out.art = art(Buffer.from(data.subarray(after)), mime);
      }
    } else if (id === 'CHAP' && depth === 0 && out.chapters.length < MAX_CHAPTERS) {
      const end = data.indexOf(0);
      if (end < 0 || end + 17 > data.length) continue;
      const startMs = data.readUInt32BE(end + 1);
      const inner = { chapters: [] };
      readId3Frames(data.subarray(end + 17), major, inner, { wantArt: false, depth: 1 });
      out.chapters.push({ title: inner.title || '', start: startMs / 1000 });
    }
  }
}

const MP3_BITRATES = {
  // version 1: layer 1, 2, 3; version 2 and 2.5: layer 1, then 2 and 3
  11: [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448],
  12: [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384],
  13: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
  21: [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256],
  22: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
};
const MP3_RATES = { 1: [44100, 48000, 32000], 2: [22050, 24000, 16000], 25: [11025, 12000, 8000] };

/** One frame header: how long the frame is in bytes and in samples. Null when these four bytes are not one. */
function mp3Frame(b0, b1, b2, b3) {
  if (b0 !== 0xff || (b1 & 0xe0) !== 0xe0) return null;
  const versionBits = (b1 >> 3) & 3;
  const layerBits = (b1 >> 1) & 3;
  const bitrateIndex = b2 >> 4;
  const rateIndex = (b2 >> 2) & 3;
  if (versionBits === 1 || layerBits === 0 || bitrateIndex === 0 || bitrateIndex === 15 || rateIndex === 3) return null;
  const version = versionBits === 3 ? 1 : versionBits === 2 ? 2 : 25;
  const layer = 4 - layerBits;
  const table = version === 1 ? MP3_BITRATES[10 + layer] : MP3_BITRATES[layer === 1 ? 21 : 22];
  const bitrate = table[bitrateIndex] * 1000;
  const sampleRate = MP3_RATES[version][rateIndex];
  const padding = (b2 >> 1) & 1;
  const mono = (b3 >> 6) === 3;
  let samples;
  let size;
  if (layer === 1) {
    samples = 384;
    size = (Math.floor((12 * bitrate) / sampleRate) + padding) * 4;
  } else if (layer === 2 || version === 1) {
    samples = 1152;
    size = Math.floor((144 * bitrate) / sampleRate) + padding;
  } else {
    samples = 576;
    size = Math.floor((72 * bitrate) / sampleRate) + padding;
  }
  if (size < 24) return null;
  return { version, layer, bitrate, sampleRate, samples, size, mono };
}

function readMp3(src, { wantArt }) {
  const out = { chapters: [], hasCover: false };
  let audioStart = 0;
  // There can be more than one tag in front, and each says how long it is.
  for (let i = 0; i < 4; i += 1) {
    const head = src.read(audioStart, 10);
    if (head.length < 10 || head.toString('latin1', 0, 3) !== 'ID3') break;
    const major = head[3];
    const flags = head[5];
    const size = synchsafe(head, 6);
    const whole = 10 + size + (flags & 0x10 ? 10 : 0);
    if (major >= 2 && major <= 4 && size <= MAX_TAG) {
      let body = src.read(audioStart + 10, size);
      // "Unsynchronised": a zero was put after every 0xFF so that players would not take the tag for sound.
      if (flags & 0x80) {
        const undone = Buffer.alloc(body.length);
        let n = 0;
        for (let k = 0; k < body.length; k += 1) {
          undone[n] = body[k];
          n += 1;
          if (body[k] === 0xff && body[k + 1] === 0) k += 1;
        }
        body = undone.subarray(0, n);
      }
      // An extended header sits before the frames in some tags.
      if (flags & 0x40 && major >= 3 && body.length > 4) {
        const extended = major === 4 ? synchsafe(body, 0) : body.readUInt32BE(0) + 4;
        if (extended < body.length) body = body.subarray(extended);
      }
      try {
        readId3Frames(body, major, out, { wantArt });
      } catch {
        // a damaged tag: the sound after it can still be measured
      }
    }
    audioStart += whole;
  }

  // The first frame: the next place that looks like one and is followed by another.
  const window = src.read(audioStart, 256 * 1024);
  let first = null;
  let firstAt = -1;
  for (let i = 0; i + 4 <= window.length; i += 1) {
    if (window[i] !== 0xff) continue;
    const frame = mp3Frame(window[i], window[i + 1], window[i + 2], window[i + 3]);
    if (!frame) continue;
    const next = i + frame.size;
    const follower = next + 4 <= window.length
      ? mp3Frame(window[next], window[next + 1], window[next + 2], window[next + 3])
      : (audioStart + next >= src.size - 4 ? frame : null);
    if (follower && follower.sampleRate === frame.sampleRate && follower.layer === frame.layer) {
      first = frame;
      firstAt = i;
      break;
    }
  }
  if (!first) throw new AudioError('This file has no MP3 sound in it.');

  const sideInfo = first.version === 1 ? (first.mono ? 17 : 32) : (first.mono ? 9 : 17);
  const mark = firstAt + 4 + sideInfo;
  const word = window.toString('latin1', mark, mark + 4);
  let frames = 0;
  if ((word === 'Xing' || word === 'Info') && mark + 12 <= window.length) {
    if (window.readUInt32BE(mark + 4) & 1) frames = window.readUInt32BE(mark + 8);
  } else if (window.toString('latin1', firstAt + 36, firstAt + 40) === 'VBRI' && firstAt + 54 <= window.length) {
    frames = window.readUInt32BE(firstAt + 50);
  }

  let end = src.size;
  if (src.size > 128 && src.read(src.size - 128, 3).toString('latin1') === 'TAG') end -= 128;
  const start = audioStart + firstAt;

  if (frames > 0) {
    out.duration = (frames * first.samples) / first.sampleRate;
  } else {
    // No count: fine when every frame has the same bitrate, which the first few tell.
    let steady = true;
    let p = firstAt;
    for (let i = 0; i < 40 && p + 4 <= window.length; i += 1) {
      const frame = mp3Frame(window[p], window[p + 1], window[p + 2], window[p + 3]);
      if (!frame) break;
      if (frame.bitrate !== first.bitrate) {
        steady = false;
        break;
      }
      p += frame.size;
    }
    out.duration = steady ? ((end - start) * 8) / first.bitrate : countMp3Frames(src, start, end, first);
  }
  return out;
}

/** Walk every frame of a file whose bitrate varies and that does not say how long it is. */
function countMp3Frames(src, start, end, first) {
  const CHUNK = 4 * 1024 * 1024;
  let samples = 0;
  let at = start;
  let misses = 0;
  while (at + 4 <= end) {
    const buf = src.read(at, Math.min(CHUNK, end - at));
    if (buf.length < 4) break;
    let p = 0;
    while (p + 4 <= buf.length) {
      const frame = mp3Frame(buf[p], buf[p + 1], buf[p + 2], buf[p + 3]);
      if (!frame || frame.sampleRate !== first.sampleRate) {
        // Something that is not sound sits between two frames: look on from the next byte.
        misses += 1;
        if (misses > 1024 * 1024) return samples / first.sampleRate;
        p += 1;
        continue;
      }
      samples += frame.samples;
      p += frame.size;
    }
    at += p;
  }
  return samples / first.sampleRate;
}

// ---------------------------------------------------------------- MP4, M4B

/** The boxes directly inside buf[from, to): each { type, start, end } with the box's own contents. */
function boxes(buf, from = 0, to = buf.length) {
  const out = [];
  let p = from;
  while (p + 8 <= to) {
    let size = buf.readUInt32BE(p);
    const type = buf.toString('latin1', p + 4, p + 8);
    let head = 8;
    if (size === 1) {
      if (p + 16 > to) break;
      size = Number(buf.readBigUInt64BE(p + 8));
      head = 16;
    } else if (size === 0) {
      size = to - p;
    }
    if (size < head || p + size > to) break;
    out.push({ type, start: p + head, end: p + size });
    p += size;
  }
  return out;
}

const child = (buf, parent, type) => boxes(buf, parent.start, parent.end).find((b) => b.type === type);

/** Follow a path of box names down from a box. */
function descend(buf, parent, ...types) {
  let at = parent;
  for (const type of types) {
    // "meta" has four bytes of its own before its children.
    const inner = at.type === 'meta' ? { start: at.start + 4, end: at.end } : at;
    at = child(buf, inner, type);
    if (!at) return null;
  }
  return at;
}

function readMp4(src, { wantArt }) {
  const out = { chapters: [], hasCover: false };
  // The boxes at the top of the file: "moov" is the one that describes it, before or after the sound.
  let moov = null;
  let p = 0;
  for (let i = 0; i < 4096 && p + 8 <= src.size; i += 1) {
    const head = src.read(p, 16);
    if (head.length < 8) break;
    let size = head.readUInt32BE(0);
    const type = head.toString('latin1', 4, 8);
    let headLength = 8;
    if (size === 1 && head.length >= 16) {
      size = Number(head.readBigUInt64BE(8));
      headLength = 16;
    } else if (size === 0) {
      size = src.size - p;
    }
    if (size < headLength) break;
    if (type === 'moov') {
      if (size > MAX_MOOV) throw new AudioError('This file describes itself at greater length than this app reads.');
      moov = src.read(p + headLength, size - headLength);
      break;
    }
    p += size;
  }
  if (!moov) throw new AudioError('This file does not say how long it is.');
  const top = { type: 'moov', start: 0, end: moov.length };

  const mvhd = child(moov, top, 'mvhd');
  if (mvhd) {
    const v1 = moov[mvhd.start] === 1;
    const scale = moov.readUInt32BE(mvhd.start + (v1 ? 20 : 12));
    const length = v1 ? Number(moov.readBigUInt64BE(mvhd.start + 24)) : moov.readUInt32BE(mvhd.start + 16);
    if (scale > 0) out.duration = length / scale;
  }

  // The tracks: one of sound, and perhaps one of text whose lines are the chapter titles.
  const tracks = [];
  for (const trak of boxes(moov, 0, moov.length).filter((b) => b.type === 'trak')) {
    const tkhd = child(moov, trak, 'tkhd');
    const mdhd = descend(moov, trak, 'mdia', 'mdhd');
    const hdlr = descend(moov, trak, 'mdia', 'hdlr');
    if (!tkhd || !mdhd || !hdlr) continue;
    const v1 = moov[mdhd.start] === 1;
    const chap = descend(moov, trak, 'tref', 'chap');
    const refs = [];
    if (chap) for (let q = chap.start; q + 4 <= chap.end; q += 4) refs.push(moov.readUInt32BE(q));
    tracks.push({
      id: moov.readUInt32BE(tkhd.start + (moov[tkhd.start] === 1 ? 20 : 12)),
      kind: moov.toString('latin1', hdlr.start + 8, hdlr.start + 12),
      scale: moov.readUInt32BE(mdhd.start + (v1 ? 20 : 12)),
      length: v1 ? Number(moov.readBigUInt64BE(mdhd.start + 24)) : moov.readUInt32BE(mdhd.start + 16),
      refs,
      stbl: descend(moov, trak, 'mdia', 'minf', 'stbl'),
    });
  }
  const sound = tracks.find((t) => t.kind === 'soun');
  // The sound's own length is the one that counts: the whole file can run longer, to the end of a last chapter mark.
  if (sound && sound.scale > 0 && sound.length > 0) out.duration = sound.length / sound.scale;
  if (!sound && !tracks.length && !(out.duration > 0)) throw new AudioError('This file has no sound in it.');

  const wanted = new Set(sound?.refs || []);
  const chapterTrack = tracks.find((t) => wanted.has(t.id) && t.stbl) || null;
  if (chapterTrack) {
    try {
      out.chapters = mp4ChapterTrack(src, moov, chapterTrack);
    } catch {
      out.chapters = [];
    }
  }
  if (!out.chapters.length) {
    // The other way chapters are written: one list, with times in ten-millionths of a second.
    const chpl = descend(moov, top, 'udta', 'chpl');
    if (chpl) {
      let q = chpl.start + 4 + (moov[chpl.start] ? 4 : 0);
      const count = moov[q];
      q += 1;
      for (let i = 0; i < count && q + 9 <= chpl.end; i += 1) {
        const start = Number(moov.readBigUInt64BE(q)) / 1e7;
        const length = moov[q + 8];
        out.chapters.push({ title: clean(moov.toString('utf8', q + 9, q + 9 + length)), start });
        q += 9 + length;
      }
    }
  }

  const ilst = descend(moov, top, 'udta', 'meta', 'ilst');
  if (ilst) {
    const names = { '©nam': 'title', '©alb': 'album', '©ART': 'artist', aART: 'albumArtist', '©wrt': 'composer', '©day': 'year', '©nrt': 'narrator' };
    for (const item of boxes(moov, ilst.start, ilst.end)) {
      const data = child(moov, item, 'data');
      if (!data || data.end - data.start < 8) continue;
      const payload = moov.subarray(data.start + 8, data.end);
      if (names[item.type]) {
        if (!out[names[item.type]]) out[names[item.type]] = clean(payload.toString('utf8'));
      } else if (item.type === 'trkn' && payload.length >= 4) {
        out.track = String(payload.readUInt16BE(2));
      } else if (item.type === 'disk' && payload.length >= 4) {
        out.disc = String(payload.readUInt16BE(2));
      } else if (item.type === 'covr') {
        out.hasCover = true;
        if (wantArt && !out.art) out.art = art(Buffer.from(payload), '');
      }
    }
  }
  return out;
}

/** The chapters of a QuickTime chapter track: each sample is a title, and its time is when the chapter starts. */
function mp4ChapterTrack(src, moov, track) {
  const { stbl } = track;
  const table = (type) => child(moov, stbl, type);
  const stts = table('stts');
  const stsc = table('stsc');
  const stsz = table('stsz');
  const stco = table('stco');
  const co64 = table('co64');
  if (!stts || !stsc || !stsz || (!stco && !co64) || !(track.scale > 0)) return [];

  const count = Math.min(moov.readUInt32BE(stsz.start + 8), MAX_CHAPTERS);
  const fixed = moov.readUInt32BE(stsz.start + 4);
  const sizes = Array.from({ length: count }, (_, i) => fixed || moov.readUInt32BE(stsz.start + 12 + i * 4));

  const chunkCount = moov.readUInt32BE((stco || co64).start + 4);
  const chunkAt = (i) => (stco ? moov.readUInt32BE(stco.start + 8 + i * 4) : Number(moov.readBigUInt64BE(co64.start + 8 + i * 8)));

  // Which chunk each sample is in, and how far into it.
  const runs = [];
  const runCount = moov.readUInt32BE(stsc.start + 4);
  for (let i = 0; i < runCount; i += 1) {
    runs.push({ first: moov.readUInt32BE(stsc.start + 8 + i * 12), per: moov.readUInt32BE(stsc.start + 12 + i * 12) });
  }
  const offsets = [];
  let sample = 0;
  for (let c = 0; c < chunkCount && sample < count; c += 1) {
    let per = 1;
    for (const run of runs) if (run.first <= c + 1) per = run.per;
    let at = chunkAt(c);
    for (let k = 0; k < per && sample < count; k += 1) {
      offsets.push(at);
      at += sizes[sample];
      sample += 1;
    }
  }

  const starts = [];
  let time = 0;
  const entries = moov.readUInt32BE(stts.start + 4);
  for (let i = 0; i < entries && starts.length < count; i += 1) {
    const n = moov.readUInt32BE(stts.start + 8 + i * 8);
    const delta = moov.readUInt32BE(stts.start + 12 + i * 8);
    for (let k = 0; k < n && starts.length < count; k += 1) {
      starts.push(time / track.scale);
      time += delta;
    }
  }

  const chapters = [];
  for (let i = 0; i < offsets.length && i < starts.length; i += 1) {
    const raw = src.read(offsets[i], Math.min(sizes[i], 1024));
    if (raw.length < 2) continue;
    const length = Math.min(raw.readUInt16BE(0), raw.length - 2);
    const text = raw.subarray(2, 2 + length);
    const title = text.length >= 2 && ((text[0] === 0xfe && text[1] === 0xff) || (text[0] === 0xff && text[1] === 0xfe))
      ? decodeText(text, 1)
      : text.toString('utf8');
    chapters.push({ title: clean(title), start: starts[i] });
  }
  return chapters;
}

// ------------------------------------------------------------ FLAC and Ogg

function vorbisComments(buf, out) {
  try {
    let p = 4 + buf.readUInt32LE(0);
    const count = buf.readUInt32LE(p);
    p += 4;
    const names = { title: 'title', album: 'album', artist: 'artist', albumartist: 'albumArtist', composer: 'composer', tracknumber: 'track', discnumber: 'disc', date: 'year' };
    for (let i = 0; i < count && p + 4 <= buf.length; i += 1) {
      const length = buf.readUInt32LE(p);
      const line = buf.toString('utf8', p + 4, p + 4 + Math.min(length, 2000));
      p += 4 + length;
      const eq = line.indexOf('=');
      const name = names[line.slice(0, eq).toLowerCase()];
      if (eq > 0 && name && !out[name]) out[name] = clean(line.slice(eq + 1));
    }
  } catch {
    // comments that end early: what was read so far is kept
  }
}

function readFlac(src, { wantArt }) {
  const out = { chapters: [], hasCover: false };
  let p = 0;
  const head = src.read(0, 10);
  if (head.toString('latin1', 0, 3) === 'ID3') p = 10 + synchsafe(head, 6);
  if (src.read(p, 4).toString('latin1') !== 'fLaC') throw new AudioError('This file is not FLAC sound.');
  p += 4;
  for (let i = 0; i < 64; i += 1) {
    const block = src.read(p, 4);
    if (block.length < 4) break;
    const type = block[0] & 0x7f;
    const length = block.readUIntBE(1, 3);
    if (type === 0) {
      const info = src.read(p + 4, 34);
      const rate = (info[10] << 12) | (info[11] << 4) | (info[12] >> 4);
      const total = (info[13] & 0x0f) * 2 ** 32 + info.readUInt32BE(14);
      if (rate > 0) out.duration = total / rate;
    } else if (type === 4 && length <= 1024 * 1024) {
      vorbisComments(src.read(p + 4, length), out);
    } else if (type === 6) {
      out.hasCover = true;
      if (wantArt && !out.art && length <= MAX_ART + 4096) {
        const pic = src.read(p + 4, length);
        let q = 4;
        const mimeLength = pic.readUInt32BE(q);
        const mime = pic.toString('latin1', q + 4, q + 4 + mimeLength);
        q += 4 + mimeLength;
        q += 4 + pic.readUInt32BE(q) + 16;
        const dataLength = pic.readUInt32BE(q);
        out.art = art(Buffer.from(pic.subarray(q + 4, q + 4 + dataLength)), mime);
      }
    }
    p += 4 + length;
    if (block[0] & 0x80) break;
  }
  if (!(out.duration > 0)) throw new AudioError('This file does not say how long it is.');
  return out;
}

function readOgg(src) {
  const out = { chapters: [], hasCover: false };
  const first = src.read(0, 512);
  if (first.toString('latin1', 0, 4) !== 'OggS') throw new AudioError('This file is not Ogg sound.');
  const packet = 27 + first[26];
  let rate = 0;
  let skip = 0;
  if (first.toString('latin1', packet + 1, packet + 7) === 'vorbis') {
    rate = first.readUInt32LE(packet + 12);
  } else if (first.toString('latin1', packet, packet + 8) === 'OpusHead') {
    rate = 48000;
    skip = first.readUInt16LE(packet + 10);
  } else if (first.toString('latin1', packet + 1, packet + 5) === 'FLAC') {
    const info = first.subarray(packet + 17);
    rate = (info[10] << 12) | (info[11] << 4) | (info[12] >> 4);
  }
  if (!(rate > 0)) throw new AudioError('This Ogg file holds a kind of sound this app does not know.');
  // The last page says how many samples came before its end.
  const tailSize = Math.min(src.size, 256 * 1024);
  const tail = src.read(src.size - tailSize, tailSize);
  const at = tail.lastIndexOf('OggS', tail.length - 27, 'latin1');
  if (at < 0 || at + 14 > tail.length) throw new AudioError('This file does not say how long it is.');
  const samples = Number(tail.readBigUInt64LE(at + 6));
  out.duration = Math.max(0, samples - skip) / rate;
  return out;
}

function readWav(src) {
  const head = src.read(0, 12);
  if (head.toString('latin1', 0, 4) !== 'RIFF' || head.toString('latin1', 8, 12) !== 'WAVE') throw new AudioError('This file is not WAV sound.');
  let p = 12;
  let byteRate = 0;
  for (let i = 0; i < 64 && p + 8 <= src.size; i += 1) {
    const chunk = src.read(p, 8);
    const id = chunk.toString('latin1', 0, 4);
    const size = chunk.readUInt32LE(4);
    if (id === 'fmt ') {
      byteRate = src.read(p + 8, 16).readUInt32LE(8);
    } else if (id === 'data') {
      if (!(byteRate > 0)) break;
      const bytes = size === 0 || size === 0xffffffff ? src.size - p - 8 : Math.min(size, src.size - p - 8);
      return { chapters: [], hasCover: false, duration: bytes / byteRate };
    }
    p += 8 + size + (size & 1);
  }
  throw new AudioError('This file does not say how long it is.');
}

// -------------------------------------------------------------------- both

const READERS = { mp3: readMp3, m4b: readMp4, m4a: readMp4, mp4: readMp4, flac: readFlac, ogg: readOgg, oga: readOgg, opus: readOgg, wav: readWav };

/**
 * What an audio file says about itself.
 *
 * @param {string} file
 * @param {{art?: boolean}} [o] also return the picture inside it
 * @returns {{format: string, duration: number, title: string, album: string, artist: string, albumArtist: string,
 *   composer: string, narrator: string, track: number|null, disc: number|null, year: number|null,
 *   chapters: Array<{title: string, start: number}>, hasCover: boolean,
 *   art?: {data: Buffer, type: string, ext: string} | null}}
 *   Throws AudioError when the file is not sound whose length can be told.
 */
export function readAudio(file, { art: wantArt = false } = {}) {
  const format = path.extname(file).slice(1).toLowerCase();
  const reader = READERS[format];
  if (!reader) throw new AudioError(`${format ? format.toUpperCase() : 'This kind of'} files cannot be played in the reader app.`);
  let src;
  try {
    src = new Source(file);
  } catch {
    throw new AudioError('This file could not be opened.');
  }
  try {
    const found = reader(src, { wantArt });
    if (!(found.duration > 0) || !Number.isFinite(found.duration)) throw new AudioError('This file does not say how long it is.');
    const whole = (value) => {
      const n = Number.parseInt(value, 10);
      return Number.isFinite(n) && n > 0 ? n : null;
    };
    const duration = Math.round(found.duration * 1000) / 1000;
    const chapters = (found.chapters || [])
      .filter((c) => Number.isFinite(c.start) && c.start >= 0 && c.start < duration)
      .sort((a, b) => a.start - b.start)
      .map((c) => ({ title: clean(c.title, 200), start: Math.round(c.start * 1000) / 1000 }));
    const out = {
      format,
      duration,
      title: clean(found.title),
      album: clean(found.album),
      artist: clean(found.artist),
      albumArtist: clean(found.albumArtist),
      composer: clean(found.composer),
      narrator: clean(found.narrator),
      track: whole(found.track),
      disc: whole(found.disc),
      year: whole(/\d{4}/.exec(found.year || '')?.[0]),
      // One chapter that is the whole file says nothing.
      chapters: chapters.length > 1 ? chapters : [],
      hasCover: Boolean(found.hasCover),
    };
    if (wantArt) out.art = found.art || null;
    return out;
  } catch (err) {
    if (err instanceof AudioError) throw err;
    throw new AudioError('This file could not be read as sound.');
  } finally {
    src.close();
  }
}
