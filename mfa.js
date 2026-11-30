'use strict';

const { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } = require('node:crypto');
const { readFileSync, writeFileSync } = require('node:fs');
const path = require('node:path');

const keyFile = path.join(__dirname, '.bsa-mfa-key');
const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function storageKey() {
  let key = process.env.BSA_MFA_KEY;
  if (!key) {
    try {
      writeFileSync(keyFile, randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    key = readFileSync(keyFile, 'utf8').trim();
  }
  if (!/^[0-9a-f]{64}$/i.test(key)) throw new Error('Geçerli bir MFA saklama anahtarı gerekli.');
  return Buffer.from(key, 'hex');
}

function newMfa(accountId) {
  const raw = randomBytes(20);
  const bits = [...raw].map(value => value.toString(2).padStart(8, '0')).join('');
  const secret = bits.match(/.{5}/g).map(group => alphabet[parseInt(group, 2)]).join('');
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', storageKey(), iv);
  cipher.setAAD(Buffer.from(accountId));
  const ciphertext = Buffer.concat([cipher.update(raw), cipher.final()]);
  return { secret, seal: [iv, cipher.getAuthTag(), ciphertext].map(part => part.toString('hex')).join('.') };
}

function matchMfa(seal, accountId, code, now = Date.now()) {
  if (typeof code !== 'string' || !/^\d{6}$/.test(code) || typeof seal !== 'string') return null;
  const [iv, tag, ciphertext] = seal.split('.').map(part => Buffer.from(part, 'hex'));
  if (iv?.length !== 12 || tag?.length !== 16 || ciphertext?.length !== 20) return null;
  const decipher = createDecipheriv('aes-256-gcm', storageKey(), iv);
  decipher.setAAD(Buffer.from(accountId));
  decipher.setAuthTag(tag);
  let secret;
  try {
    secret = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    return null;
  }
  const step = Math.floor(now / 30_000);
  const counter = Buffer.alloc(8);
  const given = Buffer.from(code);
  for (const candidate of [step, step - 1, step + 1]) {
    if (candidate < 0) continue;
    counter.writeBigUInt64BE(BigInt(candidate));
    const digest = createHmac('sha1', secret).update(counter).digest();
    const offset = digest[digest.length - 1] & 15;
    const digits = (digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000;
    if (timingSafeEqual(given, Buffer.from(String(digits).padStart(6, '0')))) return candidate;
  }
  return null;
}

module.exports = { newMfa, matchMfa };
