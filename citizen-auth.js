'use strict';

const { createHash, createHmac, createCipheriv, hkdfSync, randomBytes, randomInt, randomUUID } = require('node:crypto');
const { hashPassword, isPassword, verifyPassword } = require('./auth');

const challengeAge = 5 * 60;
const flowAge = 10 * 60;
const flowCookie = 'bsa_kimlik';
const salt = Buffer.from('butce-senin-ankara-citizen-v1');

class CitizenError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function httpsUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password) return url;
  } catch {}
  return null;
}

function isIdentityNumber(value) {
  if (typeof value !== 'string' || !/^[1-9]\d{10}$/.test(value)) return false;
  const d = [...value].map(Number);
  const odd = d[0] + d[2] + d[4] + d[6] + d[8];
  const even = d[1] + d[3] + d[5] + d[7];
  return ((7 * odd - even) % 10 + 10) % 10 === d[9] && (odd + even + d[9]) % 10 === d[10];
}

const tokenHash = token => createHash('sha256').update(token).digest('hex');
const newToken = () => randomBytes(32).toString('hex');

function readCookieHash(request, name) {
  const value = request.headers.cookie?.split(/;\s*/).find(part => part.startsWith(name + '='))?.slice(name.length + 1);
  return value && /^[0-9a-f]{64}$/.test(value) ? tokenHash(value) : null;
}

function cookie(response, name, token, seconds, sameSite = 'Strict') {
  response.appendHeader('Set-Cookie', `${name}=${token}; Path=/; Max-Age=${seconds}; HttpOnly; SameSite=${sameSite}`);
}

function question() {
  const a = randomInt(2, 16);
  const b = randomInt(1, 10);
  switch (randomInt(3)) {
    case 0: return { prompt: `${a} + ${b} kaç eder?`, answer: a + b };
    case 1: return { prompt: `${a + b} − ${b} kaç eder?`, answer: a };
    default: return { prompt: `${a % 6 + 2} × ${b} kaç eder?`, answer: (a % 6 + 2) * b };
  }
}

function limiter(max) {
  let count = 0;
  let resetsAt = 0;
  return response => {
    const now = Date.now();
    if (now >= resetsAt) {
      count = 0;
      resetsAt = now + 60_000;
    }
    if (count >= max) {
      response.setHeader('Retry-After', Math.ceil((resetsAt - now) / 1000));
      throw new CitizenError(429, 'Çok sayıda deneme yapıldı. Bir dakika sonra tekrar deneyin.');
    }
    count += 1;
  };
}

function normalizeName(value) {
  return typeof value === 'string' ? value.normalize('NFC').trim().replace(/\s+/gu, ' ') : '';
}

function normalizePhone(value) {
  let phone = typeof value === 'string' ? value.trim().replace(/[\s()-]/g, '') : '';
  if (/^0[1-9]\d{9}$/.test(phone)) phone = '+90' + phone.slice(1);
  if (/^[1-9]\d{9}$/.test(phone)) phone = '+90' + phone;
  return /^\+[1-9]\d{6,14}$/.test(phone) ? phone : '';
}

function createCitizenAuth(database, auth) {
  const accounts = database.collection('accounts');
  const challenges = database.collection('citizenChallenges');
  const flows = database.collection('citizenIdentityFlows');
  const verifyUrl = httpsUrl(process.env.BSA_CITIZEN_VERIFY_URL);
  const noticeUrl = httpsUrl(process.env.BSA_KVKK_NOTICE_URL);
  const noticeVersion = process.env.BSA_KVKK_NOTICE_VERSION || '';
  const master = process.env.BSA_CITIZEN_IDENTITY_KEY || '';
  const enabled = Boolean(verifyUrl && noticeUrl && /^[\w.-]{1,60}$/.test(noticeVersion) && /^[0-9a-f]{64}$/i.test(master));
  const deriveKey = label => Buffer.from(hkdfSync('sha256', Buffer.from(master, 'hex'), salt, Buffer.from(label), 32));
  const identityKey = enabled ? deriveKey('identity-match') : null;
  const profileKey = enabled ? deriveKey('profile-seal') : null;
  const limitChallenges = limiter(60);
  const limitFlows = limiter(12);
  const limitLogin = limiter(12);
  const limitRegister = limiter(12);

  async function initialize() {
    await accounts.createIndex({ identityKey: 1 }, { unique: true, partialFilterExpression: { identityKey: { $type: 'string' } } });
    await challenges.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
    await flows.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
    await flows.createIndex({ stateHash: 1 }, { unique: true });
  }

  function assertEnabled() {
    if (!enabled) throw new CitizenError(503, 'Vatandaş işlemleri resmî e-Devlet bağlantısı ve onaylı KVKK metni hazır olduğunda açılacak.');
  }

  async function newChallenge(purpose, request, response) {
    if (!['login', 'register'].includes(purpose)) throw new CitizenError(400, 'Bot kontrolü türü geçersiz.');
    limitChallenges(response);
    const name = 'bsa_challenge_' + purpose;
    const previous = readCookieHash(request, name);
    const old = previous && await challenges.findOneAndDelete({ _id: previous, purpose });
    let next;
    do { next = question(); } while (old?.prompt === next.prompt);
    const token = newToken();
    await challenges.insertOne({ _id: tokenHash(token), purpose, ...next, expiresAt: new Date(Date.now() + challengeAge * 1000) });
    cookie(response, name, token, challengeAge);
    return { question: next.prompt, expiresIn: challengeAge };
  }

  async function checkChallenge(purpose, answer, request) {
    const token = readCookieHash(request, 'bsa_challenge_' + purpose);
    const record = token && await challenges.findOneAndDelete({ _id: token, purpose, expiresAt: { $gt: new Date() } });
    if (!record || typeof answer !== 'string' || !/^\d{1,3}$/.test(answer) || Number(answer) !== record.answer) {
      throw new CitizenError(422, 'Bot kontrolü yanlıştı veya süresi doldu. Yeni soruyu yanıtlayın.');
    }
  }

  async function readyFlow(request) {
    if (!enabled) return null;
    const token = readCookieHash(request, flowCookie);
    if (!token) return null;
    return flows.findOne({
      _id: token, expiresAt: { $gt: new Date() }, status: 'verified', provider: 'edevlet', turkishCitizen: true,
      subject: { $type: 'string', $ne: '' }, identityKey: { $regex: /^[0-9a-f]{64}$/ },
    });
  }

  async function status(request) {
    return {
      enabled, verified: Boolean(await readyFlow(request)),
      notice: enabled ? { url: noticeUrl.href, version: noticeVersion } : null,
    };
  }

  async function startVerification(next, request, response) {
    assertEnabled();
    limitFlows(response);
    const previous = readCookieHash(request, flowCookie);
    if (previous) await flows.deleteOne({ _id: previous });
    const token = newToken();
    const state = newToken();
    const returnPath = '/kayit' + (next ? '?next=' + encodeURIComponent(next) : '');
    await flows.insertOne({
      _id: tokenHash(token), stateHash: tokenHash(state), status: 'pending', returnPath,
      expiresAt: new Date(Date.now() + flowAge * 1000),
    });
    const destination = new URL(verifyUrl);
    destination.searchParams.set('state', state);
    cookie(response, flowCookie, token, flowAge, 'Lax');
    return { verificationUrl: destination.href };
  }

  const matchIdentity = value => createHmac('sha256', identityKey).update(value).digest('hex');

  async function login(input, request, response) {
    assertEnabled();
    limitLogin(response);
    await checkChallenge('login', input.botAnswer, request);
    const valid = isIdentityNumber(input.identityNumber) && isPassword(input.password);
    const account = valid ? await accounts.findOne({
      identityKey: matchIdentity(input.identityNumber), active: true, role: 'citizen',
      provider: 'edevlet', turkishCitizen: true, subject: { $type: 'string', $ne: '' },
    }) : null;
    if (!await verifyPassword(input.password, account)) {
      throw new CitizenError(401, 'T.C. kimlik numarası veya platform şifresi geçersiz.');
    }
    await auth.issueSession(account, request, response);
  }

  async function register(input, request, response) {
    assertEnabled();
    limitRegister(response);
    const flow = await readyFlow(request);
    if (!flow) throw new CitizenError(403, 'Kayıt için önce e-Devlet üzerinden kimliğinizi doğrulayın.');
    await checkChallenge('register', input.botAnswer, request);
    if (!isIdentityNumber(input.identityNumber) || flow.identityKey !== matchIdentity(input.identityNumber)) {
      throw new CitizenError(422, 'T.C. kimlik numarası resmî doğrulamayla eşleşmiyor.');
    }
    const firstName = normalizeName(input.firstName);
    const lastName = normalizeName(input.lastName);
    const namePattern = /^[\p{L}][\p{L}\p{M} .’'-]{0,79}$/u;
    const email = typeof input.email === 'string' ? input.email.trim().toLowerCase() : '';
    const phone = normalizePhone(input.phone);
    if (!namePattern.test(firstName) || !namePattern.test(lastName) || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !phone) {
      throw new CitizenError(422, 'Ad, soyad, e-posta ve telefon bilgilerini kontrol edin.');
    }
    if (!isPassword(input.password) || input.password !== input.passwordRepeat) {
      throw new CitizenError(422, 'Şifre 14–128 karakter olmalı ve tekrar alanıyla eşleşmelidir.');
    }
    if (input.noticeRead !== 'on' || input.noticeVersion !== noticeVersion) {
      throw new CitizenError(422, 'Güncel KVKK aydınlatma metnini okuyup işaretleyin.');
    }
    const id = randomUUID();
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', profileKey, iv);
    cipher.setAAD(Buffer.from(id));
    const profile = Buffer.concat([cipher.update(JSON.stringify({ firstName, lastName, email, phone }), 'utf8'), cipher.final()]);
    const now = new Date();
    const account = {
      _id: id, provider: 'edevlet', role: 'citizen', active: true, turkishCitizen: true,
      subject: flow.subject, identityKey: flow.identityKey,
      profileSeal: [iv, cipher.getAuthTag(), profile].map(part => part.toString('hex')).join('.'),
      kvkkNotice: { version: noticeVersion, readAt: now }, createdAt: now, ...await hashPassword(input.password),
    };
    try {
      await accounts.insertOne(account);
    } catch (error) {
      if (error.code === 11000) throw new CitizenError(409, 'Bu doğrulama ile kayıt tamamlanamadı. Hesabınız varsa Giriş Yap’ı kullanın.');
      throw error;
    }
    await flows.deleteOne({ _id: flow._id });
    cookie(response, flowCookie, '', 0, 'Lax');
    await auth.issueSession(account, request, response);
  }

  return { initialize, assertEnabled, newChallenge, status, startVerification, login, register };
}

module.exports = { createCitizenAuth, CitizenError };
