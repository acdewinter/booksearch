// Reading a zip archive, which is what an .epub is. Node has no zip reader of
// its own, and the format is small enough to read by hand: a table of
// contents at the end of the file says where each entry starts.
//
// Stored and deflated entries, no encryption. Archives of 4 GB and up
// ("zip64") are read too, since an audiobook can be that large.

import fs from 'node:fs';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import zlib from 'node:zlib';

const EOCD = 0x06054b50;       // "end of central directory"
const CENTRAL = 0x02014b50;    // one line of the table of contents
const LOCAL = 0x04034b50;      // the header in front of an entry's bytes
const EOCD64 = 0x06064b50;     // the same end record, with room for large numbers
const LOCATOR64 = 0x07064b50;  // says where that record is
const MAX_COMMENT = 0xffff;
const MAX_ENTRIES = 20000;
const MAX_DIRECTORY = 16 * 1024 * 1024;

export class ZipError extends Error {}

export class Zip {
  /** @param {string} file @returns {Zip} Throws ZipError when the file is not a readable zip. */
  static open(file) {
    const fd = fs.openSync(file, 'r');
    try {
      return new Zip(fd, fs.fstatSync(fd).size);
    } catch (err) {
      fs.closeSync(fd);
      throw err;
    }
  }

  constructor(fd, size) {
    this.fd = fd;
    this.size = size;
    this.entries = new Map(); // name -> { name, method, compressedSize, size, offset }
    this.#readDirectory();
  }

  #read(position, length) {
    const buf = Buffer.alloc(length);
    const got = fs.readSync(this.fd, buf, 0, length, position);
    if (got !== length) throw new ZipError('The file ends too early.');
    return buf;
  }

  #readDirectory() {
    if (this.size < 22) throw new ZipError('This is not a zip file.');
    const tailSize = Math.min(this.size, 22 + MAX_COMMENT);
    const tail = this.#read(this.size - tailSize, tailSize);
    let at = -1;
    for (let i = tail.length - 22; i >= 0; i -= 1) {
      if (tail.readUInt32LE(i) === EOCD) {
        at = i;
        break;
      }
    }
    if (at < 0) throw new ZipError('This is not a zip file.');
    let count = tail.readUInt16LE(at + 10);
    let dirSize = tail.readUInt32LE(at + 12);
    let dirOffset = tail.readUInt32LE(at + 16);
    // A large archive keeps the real numbers in a second record, pointed to from just before this one.
    const tailStart = this.size - tailSize;
    if ((count === 0xffff || dirSize === 0xffffffff || dirOffset === 0xffffffff) && tailStart + at >= 20) {
      const locator = this.#read(tailStart + at - 20, 20);
      if (locator.readUInt32LE(0) === LOCATOR64) {
        const recordAt = Number(locator.readBigUInt64LE(8));
        if (recordAt + 56 > this.size) throw new ZipError('This zip file is damaged.');
        const record = this.#read(recordAt, 56);
        if (record.readUInt32LE(0) !== EOCD64) throw new ZipError('This zip file is damaged.');
        count = Number(record.readBigUInt64LE(32));
        dirSize = Number(record.readBigUInt64LE(40));
        dirOffset = Number(record.readBigUInt64LE(48));
      }
    }
    if (count > MAX_ENTRIES || dirSize > MAX_DIRECTORY || dirOffset + dirSize > this.size) {
      throw new ZipError('This zip file is too large or damaged.');
    }

    const dir = this.#read(dirOffset, dirSize);
    let p = 0;
    for (let i = 0; i < count; i += 1) {
      if (p + 46 > dir.length || dir.readUInt32LE(p) !== CENTRAL) throw new ZipError('This zip file is damaged.');
      const flags = dir.readUInt16LE(p + 8);
      const method = dir.readUInt16LE(p + 10);
      const crc = dir.readUInt32LE(p + 16);
      let compressedSize = dir.readUInt32LE(p + 20);
      let size = dir.readUInt32LE(p + 24);
      const nameLength = dir.readUInt16LE(p + 28);
      const extraLength = dir.readUInt16LE(p + 30);
      const commentLength = dir.readUInt16LE(p + 32);
      let offset = dir.readUInt32LE(p + 42);
      const name = dir.toString('utf8', p + 46, p + 46 + nameLength);
      // Numbers too large for their four bytes are in an extra field, in this order.
      if (size === 0xffffffff || compressedSize === 0xffffffff || offset === 0xffffffff) {
        let q = p + 46 + nameLength;
        const end = Math.min(q + extraLength, dir.length);
        while (q + 4 <= end) {
          const id = dir.readUInt16LE(q);
          const length = dir.readUInt16LE(q + 2);
          if (id === 1) {
            let r = q + 4;
            const next = () => {
              if (r + 8 > q + 4 + length || r + 8 > dir.length) throw new ZipError('This zip file is damaged.');
              const value = Number(dir.readBigUInt64LE(r));
              r += 8;
              return value;
            };
            if (size === 0xffffffff) size = next();
            if (compressedSize === 0xffffffff) compressedSize = next();
            if (offset === 0xffffffff) offset = next();
            break;
          }
          q += 4 + length;
        }
      }
      p += 46 + nameLength + extraLength + commentLength;
      if (name.endsWith('/')) continue;
      this.entries.set(name, { name, method, crc, compressedSize, size, offset, encrypted: Boolean(flags & 1) });
    }
  }

  has(name) {
    return this.entries.has(name);
  }

  /** The name as it is written in the archive, whatever its case. */
  find(name) {
    if (this.entries.has(name)) return name;
    const wanted = name.toLowerCase();
    for (const key of this.entries.keys()) if (key.toLowerCase() === wanted) return key;
    return null;
  }

  /** Where an entry's own bytes start, after checking that it can be read at all. */
  #locate(name) {
    const entry = this.entries.get(name);
    if (!entry) throw new ZipError(`"${name}" is not in this file.`);
    if (entry.encrypted) throw new ZipError('This file is protected (a password or DRM), so it cannot be read.');
    if (entry.method !== 0 && entry.method !== 8) throw new ZipError(`"${name}" is packed in a way this app cannot read.`);
    const head = this.#read(entry.offset, 30);
    if (head.readUInt32LE(0) !== LOCAL) throw new ZipError('This zip file is damaged.');
    const start = entry.offset + 30 + head.readUInt16LE(26) + head.readUInt16LE(28);
    if (start + entry.compressedSize > this.size) throw new ZipError('This zip file is damaged.');
    return { entry, start };
  }

  /**
   * The bytes of one entry.
   * @param {string} name
   * @param {number} [maxBytes] refuse anything that unpacks to more than this
   * @returns {Buffer}
   */
  read(name, maxBytes = 32 * 1024 * 1024) {
    const known = this.entries.get(name);
    if (known && !known.encrypted && known.size > maxBytes) throw new ZipError(`"${name}" is too large.`);
    const { entry, start } = this.#locate(name);
    const raw = entry.compressedSize ? this.#read(start, entry.compressedSize) : Buffer.alloc(0);
    if (entry.method === 0) return raw;
    try {
      return zlib.inflateRawSync(raw, { maxOutputLength: maxBytes });
    } catch {
      throw new ZipError(`"${name}" could not be unpacked.`);
    }
  }

  /**
   * Unpack one entry into a file, a piece at a time, so its size does not matter.
   * What comes out is checked against the sum the archive keeps of it.
   * @param {string} name
   * @param {string} target the file to write; it is removed again when unpacking fails
   * @param {(bytes: number) => void} [onBytes] called as bytes are written
   */
  async extract(name, target, onBytes = () => {}) {
    const { entry, start } = this.#locate(name);
    let crc = 0;
    let written = 0;
    const check = new Transform({
      transform(chunk, _encoding, done) {
        crc = zlib.crc32(chunk, crc);
        written += chunk.length;
        if (written > entry.size) return done(new ZipError(`"${name}" is larger than the archive says.`));
        onBytes(chunk.length);
        return done(null, chunk);
      },
    });
    const stages = [];
    if (entry.compressedSize > 0) {
      stages.push(fs.createReadStream(null, { fd: this.fd, autoClose: false, start, end: start + entry.compressedSize - 1, highWaterMark: 1024 * 1024 }));
      if (entry.method === 8) stages.push(zlib.createInflateRaw());
    } else {
      stages.push((async function* nothing() {})());
    }
    try {
      await pipeline(...stages, check, fs.createWriteStream(target));
      if (written !== entry.size || crc !== entry.crc) throw new ZipError(`"${name}" is damaged inside the archive.`);
    } catch (err) {
      fs.rmSync(target, { force: true });
      throw err instanceof ZipError ? err : new ZipError(`"${name}" could not be unpacked.`);
    }
  }

  close() {
    if (this.fd === null) return;
    fs.closeSync(this.fd);
    this.fd = null;
  }
}

// ----------------------------------------------------------------- writing
//
// Only used to make small archives in the tests and the practice data.

/**
 * @param {Array<{name: string, data: Buffer | string, store?: boolean}>} files
 * @param {{zip64?: boolean}} [o] write it the way an archive of 4 GB and up is written
 * @returns {Buffer}
 */
export function makeZip(files, { zip64 = false } = {}) {
  const parts = [];
  const central = [];
  let offset = 0;
  for (const file of files) {
    const data = Buffer.isBuffer(file.data) ? file.data : Buffer.from(file.data, 'utf8');
    const name = Buffer.from(file.name, 'utf8');
    const packed = file.store ? data : zlib.deflateRawSync(data);
    const method = file.store ? 0 : 8;
    const crc = zlib.crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(LOCAL, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // names are UTF-8
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    parts.push(local, name, packed);

    const line = Buffer.alloc(46);
    line.writeUInt32LE(CENTRAL, 0);
    line.writeUInt16LE(20, 4);
    line.writeUInt16LE(20, 6);
    line.writeUInt16LE(0x0800, 8);
    line.writeUInt16LE(method, 10);
    line.writeUInt32LE(crc, 16);
    line.writeUInt32LE(packed.length, 20);
    line.writeUInt32LE(data.length, 24);
    line.writeUInt16LE(name.length, 28);
    line.writeUInt32LE(offset, 42);
    if (zip64) {
      // The sizes and the place move to an extra field; where they were, a marker says so.
      const extra = Buffer.alloc(28);
      extra.writeUInt16LE(1, 0);
      extra.writeUInt16LE(24, 2);
      extra.writeBigUInt64LE(BigInt(data.length), 4);
      extra.writeBigUInt64LE(BigInt(packed.length), 12);
      extra.writeBigUInt64LE(BigInt(offset), 20);
      line.writeUInt32LE(0xffffffff, 20);
      line.writeUInt32LE(0xffffffff, 24);
      line.writeUInt32LE(0xffffffff, 42);
      line.writeUInt16LE(extra.length, 30);
      central.push(line, name, extra);
    } else {
      central.push(line, name);
    }
    offset += 30 + name.length + packed.length;
  }
  const dir = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(EOCD, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(offset, 16);
  if (zip64) {
    const record = Buffer.alloc(56);
    record.writeUInt32LE(EOCD64, 0);
    record.writeBigUInt64LE(44n, 4);
    record.writeUInt16LE(45, 12);
    record.writeUInt16LE(45, 14);
    record.writeBigUInt64LE(BigInt(files.length), 24);
    record.writeBigUInt64LE(BigInt(files.length), 32);
    record.writeBigUInt64LE(BigInt(dir.length), 40);
    record.writeBigUInt64LE(BigInt(offset), 48);
    const locator = Buffer.alloc(20);
    locator.writeUInt32LE(LOCATOR64, 0);
    locator.writeBigUInt64LE(BigInt(offset + dir.length), 8);
    locator.writeUInt32LE(1, 16);
    end.writeUInt16LE(0xffff, 8);
    end.writeUInt16LE(0xffff, 10);
    end.writeUInt32LE(0xffffffff, 12);
    end.writeUInt32LE(0xffffffff, 16);
    return Buffer.concat([...parts, dir, record, locator, end]);
  }
  return Buffer.concat([...parts, dir, end]);
}
