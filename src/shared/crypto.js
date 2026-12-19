/**
 * Backup container format (version 1).
 *
 *   "MIRBACKUP1\n" + <single-line JSON header> + "\n" + <payload bytes>
 *
 * header (unencrypted): { v: 1, enc: false }
 * header (encrypted):   { v: 1, enc: true, kdf: "scrypt", N, r, p, salt, iv, tag }
 *
 * Encrypted payload = AES-256-GCM ciphertext, key derived from the passphrase with scrypt.
 * The passphrase is never stored anywhere (not in the container, not on disk).
 */

import { createCipheriv, createDecipheriv, randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const scrypt = promisify(scryptCb);

export const MAGIC = 'MIRBACKUP1\n';
export const CONTAINER_VERSION = 1;
export const KDF_DEFAULTS = Object.freeze({ N: 32768, r: 8, p: 1 });
const KEY_LEN = 32;
const IV_LEN = 12;
const SALT_LEN = 32;
const TAG_LEN = 16;
const SCRYPT_MAXMEM = 128 * 1024 * 1024;

/** Parse the container header. Returns `{ header, payload, payloadOffset }`. */
export function parseContainer(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  const magic = Buffer.from(MAGIC, 'ascii');
  if (buf.length < magic.length || !buf.subarray(0, magic.length).equals(magic)) {
    throw new Error('不是 mir-backup 备份文件（缺少文件头）');
  }
  const lineEnd = buf.indexOf(0x0a, magic.length);
  if (lineEnd === -1) throw new Error('备份文件头损坏');
  const jsonText = buf.subarray(magic.length, lineEnd).toString('utf8');
  let header;
  try {
    header = JSON.parse(jsonText);
  } catch {
    throw new Error('备份文件头无法解析');
  }
  if (!header || typeof header !== 'object') throw new Error('备份文件头无法解析');
  if (header.v !== CONTAINER_VERSION) {
    throw new Error(`不支持的备份版本：${header.v}`);
  }
  const payloadOffset = lineEnd + 1;
  return { header, payload: buf.subarray(payloadOffset), payloadOffset };
}

/** Cheap check used when listing backups. Never throws. */
export function inspectContainer(buffer) {
  try {
    const { header, payload } = parseContainer(buffer);
    return { valid: true, version: header.v, encrypted: Boolean(header.enc), payloadBytes: payload.length };
  } catch (err) {
    return { valid: false, encrypted: false, error: err?.message || String(err) };
  }
}

function buildContainer(header, payload) {
  return Buffer.concat([Buffer.from(MAGIC, 'ascii'), Buffer.from(`${JSON.stringify(header)}\n`, 'utf8'), payload]);
}

async function deriveKey(passphrase, salt, { N, r, p }) {
  return await scrypt(String(passphrase), salt, KEY_LEN, { N, r, p, maxmem: SCRYPT_MAXMEM });
}

/** Seal a payload buffer; with a passphrase it is AES-256-GCM encrypted, otherwise plaintext. */
export async function seal(payload, { passphrase, kdf = KDF_DEFAULTS } = {}) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const secret = typeof passphrase === 'string' ? passphrase : '';
  if (!secret) {
    return buildContainer({ v: CONTAINER_VERSION, enc: false }, data);
  }
  const params = { N: kdf?.N || KDF_DEFAULTS.N, r: kdf?.r || KDF_DEFAULTS.r, p: kdf?.p || KDF_DEFAULTS.p };
  const salt = randomBytes(SALT_LEN);
  const iv = randomBytes(IV_LEN);
  const key = await deriveKey(secret, salt, params);
  const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_LEN });
  const ciphertext = Buffer.concat([cipher.update(data), cipher.final()]);
  const tag = cipher.getAuthTag();
  const header = {
    v: CONTAINER_VERSION,
    enc: true,
    kdf: 'scrypt',
    N: params.N,
    r: params.r,
    p: params.p,
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    tag: tag.toString('base64')
  };
  return buildContainer(header, ciphertext);
}

/** Open a container. Throws a friendly error on a wrong passphrase. */
export async function open(buffer, { passphrase } = {}) {
  const { header, payload } = parseContainer(buffer);
  if (!header.enc) return Buffer.from(payload);

  const secret = typeof passphrase === 'string' ? passphrase : '';
  if (!secret) throw new Error('该备份已加密，需要提供口令');
  if (header.kdf !== 'scrypt') throw new Error(`不支持的密钥派生算法：${header.kdf}`);

  const salt = Buffer.from(String(header.salt || ''), 'base64');
  const iv = Buffer.from(String(header.iv || ''), 'base64');
  const tag = Buffer.from(String(header.tag || ''), 'base64');
  if (salt.length !== SALT_LEN || iv.length !== IV_LEN || tag.length !== TAG_LEN) {
    throw new Error('备份文件头损坏');
  }
  const key = await deriveKey(secret, salt, { N: header.N, r: header.r, p: header.p });
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_LEN });
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(payload), decipher.final()]);
  } catch {
    throw new Error('口令错误或备份文件已损坏');
  }
}

/** Constant-time compare helper for tests/verification. */
export function buffersEqual(a, b) {
  const ba = Buffer.isBuffer(a) ? a : Buffer.from(a);
  const bb = Buffer.isBuffer(b) ? b : Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}
