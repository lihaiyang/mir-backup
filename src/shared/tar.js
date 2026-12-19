/**
 * Minimal USTAR tar writer/reader + gzip, built only on Node's `node:zlib`.
 *
 * We avoid shelling out to the `tar` CLI: no argument-injection surface, no platform
 * differences, and the whole archive format is unit-testable.
 */

import { gunzipSync, gzipSync } from 'node:zlib';

const BLOCK = 512;
const NAME_MAX = 100;
const PREFIX_MAX = 155;

function writeOctal(value, length) {
  const raw = Math.max(0, Math.floor(Number(value) || 0)).toString(8);
  if (raw.length > length - 1) throw new Error(`tar: 数值超出字段长度 (${value})`);
  return Buffer.from(raw.padStart(length - 1, '0') + '\0', 'ascii');
}

function writeString(buf, offset, length, text) {
  const bytes = Buffer.from(String(text ?? ''), 'utf8');
  if (bytes.length > length) throw new Error(`tar: 字段超长 (${text})`);
  bytes.copy(buf, offset);
}

function splitName(name) {
  const bytes = Buffer.byteLength(name, 'utf8');
  if (bytes <= NAME_MAX) return { name, prefix: '' };
  // find a '/' split so that prefix <= 155 bytes and name <= 100 bytes
  const parts = name.split('/');
  for (let i = parts.length - 1; i > 0; i--) {
    const prefix = parts.slice(0, i).join('/');
    const rest = parts.slice(i).join('/');
    if (Buffer.byteLength(prefix, 'utf8') <= PREFIX_MAX && Buffer.byteLength(rest, 'utf8') <= NAME_MAX) {
      return { name: rest, prefix };
    }
  }
  return null;
}

function buildHeader({ name, prefix = '', size, mtimeMs, typeflag = '0' }) {
  const buf = Buffer.alloc(BLOCK, 0);
  writeString(buf, 0, 100, name);
  writeOctal(0o644, 8).copy(buf, 100); // mode
  writeOctal(0, 8).copy(buf, 108); // uid
  writeOctal(0, 8).copy(buf, 116); // gid
  writeOctal(size, 12).copy(buf, 124);
  const mtimeSec = Math.floor((Number(mtimeMs) || Date.now()) / 1000);
  writeOctal(mtimeSec, 12).copy(buf, 136);
  buf.fill(0x20, 148, 156); // checksum placeholder = spaces
  buf.write(typeflag, 156, 1, 'ascii');
  writeString(buf, 257, 6, 'ustar\0');
  writeString(buf, 263, 2, '00');
  writeString(buf, 345, 155, prefix);
  let checksum = 0;
  for (const byte of buf) checksum += byte;
  const ck = checksum.toString(8).padStart(6, '0');
  buf.write(`${ck}\0 `, 148, 8, 'ascii');
  return buf;
}

function paddedEntry(header, data) {
  const chunks = [header, data];
  const pad = data.length % BLOCK;
  if (pad) chunks.push(Buffer.alloc(BLOCK - pad, 0));
  return chunks;
}

/** GNU `././@LongLink` entry so arbitrarily long paths survive a round-trip. */
function longLinkChunks(name, mtimeMs) {
  const data = Buffer.from(`${name}\0`, 'utf8');
  const header = buildHeader({ name: '././@LongLink', size: data.length, mtimeMs, typeflag: 'L' });
  return paddedEntry(header, data);
}

function fallbackName(name) {
  const parts = name.split('/');
  const tail = parts[parts.length - 1].slice(-60) || 'entry';
  return tail;
}

/** Pack `[{ name, data, mtimeMs? }]` into a tar buffer. */
export function packTar(files, { mtimeMs } = {}) {
  const chunks = [];
  for (const file of files) {
    const data = Buffer.isBuffer(file.data) ? file.data : Buffer.from(String(file.data ?? ''), 'utf8');
    const name = String(file.name ?? '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (!name) throw new Error('tar: 条目缺少 name');
    const entryMtime = file.mtimeMs ?? mtimeMs;
    const split = splitName(name);
    if (!split) {
      chunks.push(...longLinkChunks(name, entryMtime));
      chunks.push(...paddedEntry(buildHeader({ name: fallbackName(name), size: data.length, mtimeMs: entryMtime }), data));
      continue;
    }
    chunks.push(...paddedEntry(buildHeader({ name: split.name, prefix: split.prefix, size: data.length, mtimeMs: entryMtime }), data));
  }
  chunks.push(Buffer.alloc(BLOCK * 2, 0));
  return Buffer.concat(chunks);
}

function readString(buf, offset, length) {
  const slice = buf.subarray(offset, offset + length);
  const end = slice.indexOf(0);
  return slice.subarray(0, end === -1 ? slice.length : end).toString('utf8');
}

function readOctal(buf, offset, length) {
  const text = readString(buf, offset, length).trim();
  if (!text) return 0;
  const parsed = parseInt(text, 8);
  return Number.isFinite(parsed) ? parsed : 0;
}

/** Unpack a tar buffer into `[{ name, data, size }]` (regular files only). */
export function unpackTar(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  const files = [];
  let offset = 0;
  let pendingLongName = '';
  while (offset + BLOCK <= buf.length) {
    const header = buf.subarray(offset, offset + BLOCK);
    let allZero = true;
    for (const byte of header) {
      if (byte !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) break;

    const storedChecksum = readOctal(header, 148, 8);
    let sum = 0;
    for (let i = 0; i < BLOCK; i++) {
      sum += i >= 148 && i < 156 ? 0x20 : header[i];
    }
    if (storedChecksum !== sum) throw new Error('tar: 头部校验和不匹配，归档可能已损坏');

    const name = readString(header, 0, 100);
    const prefix = readString(header, 345, 155);
    const fullName = prefix ? `${prefix}/${name}` : name;
    const size = readOctal(header, 124, 12);
    const typeflag = String.fromCharCode(header[156] || 0x30);
    const dataStart = offset + BLOCK;
    const dataEnd = dataStart + size;
    if (dataEnd > buf.length) throw new Error('tar: 归档被截断');
    if (typeflag === 'L') {
      // GNU long name: the next header's name is this payload (NUL-terminated)
      pendingLongName = readString(buf, dataStart, size);
    } else if (typeflag === '0' || typeflag === '\0') {
      const finalName = pendingLongName || fullName;
      pendingLongName = '';
      files.push({ name: finalName, data: Buffer.from(buf.subarray(dataStart, dataEnd)), size });
    } else {
      pendingLongName = '';
    }
    offset = dataStart + Math.ceil(size / BLOCK) * BLOCK;
  }
  return files;
}

export function gzip(buffer) {
  return gzipSync(buffer, { level: 9 });
}

export function gunzip(buffer) {
  return gunzipSync(buffer);
}

export function packTarGz(files, options) {
  return gzip(packTar(files, options));
}

export function unpackTarGz(buffer) {
  return unpackTar(gunzip(buffer));
}
