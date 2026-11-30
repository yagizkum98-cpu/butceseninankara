'use strict';

const { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } = require('node:crypto');
const { promisify } = require('node:util');
const { roles, staffScope } = require('./rbac');
const { newMfa, matchMfa } = require('./mfa');

const staffRoles = ['superadmin', 'admin', 'review', 'district'];
const sessionDuration = 8 * 60 * 60 * 1000;
const cookieName = 'bsa_session';
const scryptAsync = promisify(scrypt);
const fakeSalt = randomBytes(16).toString('hex');
const fakeHash = randomBytes(64);
const isUsername = username => typeof username === 'string' && /^[a-z0-9][a-z0-9._-]{2,39}$/.test(username);
const isPassword = password => typeof password === 'string' && password.length >= 14 && password.length <= 128;
const hashToken = token => createHash('sha256').update(token).digest('hex');

function passwordHash(password, salt) {
  return scryptAsync(password, salt, 64, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
}

async function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  return { salt, passwordHash: (await passwordHash(password, salt)).toString('hex') };
}

async function verifyPassword(password, account) {
  const actual = await passwordHash(isPassword(password) ? password : '', account?.salt || fakeSalt);
  const expected = account?.passwordHash ? Buffer.from(account.passwordHash, 'hex') : fakeHash;
  return expected.length === actual.length && timingSafeEqual(expected, actual) && Boolean(account);
}

function staffEvent(action, actor, id) {
  return { when: new Date().toISOString(), role: 'superadmin', action, actor, id };
}

async function buildStaffAccount({ username, password, role, district }, actor) {
  const _id = randomUUID();
  const scope = staffScope(role, district);
  if (!scope || !isUsername(username) || !isPassword(password)) return null;
  const mfa = roles[role].mfa ? newMfa(_id) : null;
  return {
    account: {
      _id, username, role, ...scope, provider: 'staff', active: true, accessVersion: 0,
      ...await hashPassword(password), ...(mfa && { mfaSeal: mfa.seal }),
      securityEvents: [staffEvent('Yetkili hesabı oluşturuldu', actor, _id)],
    },
    secret: mfa?.secret,
  };
}

function readSessionToken(request) {
  const token = request.headers.cookie?.split(/;\s*/)
    .find(value => value.startsWith(cookieName + '='))?.slice(cookieName.length + 1);
  return token && /^[\da-f]{64}$/.test(token) ? token : null;
}

function sessionCookie(value, maxAge) {
  return `${cookieName}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}`;
}

function createAuth(database) {
  const accounts = database.collection('accounts');
  const sessions = database.collection('sessions');
  let attempts = 0;
  let retryAt = 0;

  async function initialize() {
    await accounts.createIndex({ username: 1 }, { unique: true, partialFilterExpression: { username: { $type: 'string' } } });
    await accounts.createIndex({ provider: 1, subject: 1 }, {
      unique: true, partialFilterExpression: { provider: 'edevlet', subject: { $type: 'string' } },
    });
    await sessions.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
  }

  async function userFor(request) {
    const token = readSessionToken(request);
    if (!token) return null;
    const session = await sessions.findOne({ _id: hashToken(token), expiresAt: { $gt: new Date() } });
    if (!session) return null;
    const account = await accounts.findOne({ _id: session.accountId, active: true });
    if (!account) return null;
    if (account.role === 'citizen') {
      return account.provider === 'edevlet' && account.turkishCitizen === true && typeof account.subject === 'string' && account.subject.length > 0
        ? { id: account._id, role: account.role }
        : null;
    }
    const scope = staffScope(account.role, account.district);
    if (account.provider !== 'staff' || !scope || (session.accessVersion || 0) !== (account.accessVersion || 0)) return null;
    if (roles[account.role].mfa && (!session.mfa || !account.mfaSeal)) return null;
    return { id: account._id, role: account.role, ...scope };
  }

  async function staffLogin(username, password, code, request, response) {
    if (Date.now() >= retryAt) {
      attempts = 0;
      retryAt = Date.now() + 60_000;
    }
    if (attempts >= 8) {
      response.setHeader('Retry-After', Math.max(1, Math.ceil((retryAt - Date.now()) / 1000)));
      return 'limited';
    }
    attempts += 1;
    const validInput = isUsername(username) && isPassword(password);
    const account = validInput ? await accounts.findOne({ username, active: true, provider: 'staff', role: { $in: staffRoles } }) : null;
    if (!await verifyPassword(password, account) || !staffScope(account.role, account.district)) return 'invalid';
    const requiresMfa = Boolean(roles[account.role].mfa);
    if (requiresMfa) {
      const step = matchMfa(account.mfaSeal, account._id, code);
      if (step === null) return 'invalid';
      const used = await accounts.updateOne({
        _id: account._id, active: true, mfaSeal: account.mfaSeal, role: account.role,
        $or: [{ lastMfaStep: { $lt: step } }, { lastMfaStep: { $exists: false } }],
      }, { $set: { lastMfaStep: step } });
      if (!used.matchedCount) return 'invalid';
    }
    attempts = 0;
    await issueSession(account, request, response, requiresMfa);
    return { role: account.role };
  }

  async function issueSession(account, request, response, mfa = false) {
    const oldToken = readSessionToken(request);
    if (oldToken) await sessions.deleteOne({ _id: hashToken(oldToken) });
    const token = randomBytes(32).toString('hex');
    await sessions.insertOne({
      _id: hashToken(token), accountId: account._id, expiresAt: new Date(Date.now() + sessionDuration),
      accessVersion: account.accessVersion || 0, mfa,
    });
    response.appendHeader('Set-Cookie', sessionCookie(token, sessionDuration / 1000));
  }

  async function logout(request, response) {
    const token = readSessionToken(request);
    if (token) await sessions.deleteOne({ _id: hashToken(token) });
    response.setHeader('Set-Cookie', sessionCookie('', 0));
  }

  return { initialize, userFor, staffLogin, issueSession, logout };
}

module.exports = { createAuth, buildStaffAccount, isUsername, isPassword, hashPassword, verifyPassword, staffEvent, staffRoles };
