'use strict';

const { createInterface } = require('node:readline/promises');
const { Writable } = require('node:stream');
const { MongoClient } = require('mongodb');
const { buildStaffAccount, isUsername, staffEvent } = require('./auth');
const { roles, staffScope } = require('./rbac');
const { newMfa } = require('./mfa');

async function askPassword() {
  if (!process.stdin.isTTY) throw new Error('Parolayı girmek için komutu etkileşimli bir terminalde çalıştırın.');
  const muted = new Writable({ write(_chunk, _encoding, done) { done(); } });
  const input = createInterface({ input: process.stdin, output: muted, terminal: true });
  try {
    process.stdout.write('Yetkili parolası (en az 14 karakter): ');
    const password = await input.question('');
    process.stdout.write('\nParolayı onayla: ');
    if (password !== await input.question('')) throw new Error('Parolalar eşleşmiyor.');
    return password;
  } finally {
    input.close();
    process.stdout.write('\n');
  }
}

async function main() {
  const [action, username, role, area, districtName] = process.argv.slice(2);
  const district = area === 'Ankara' ? districtName : area;
  if (!['add', 'revoke', 'mfa'].includes(action) || !isUsername(username)) {
    throw new Error('Kullanım: node staff.js add kullanici superadmin|admin|review|district [Ankara ilçesi], node staff.js revoke kullanici veya node staff.js mfa kullanici');
  }
  if (action === 'add' && !staffScope(role, district)) {
    throw new Error('Yetkiyi belirtin. İlçe koordinatörü için Ankara’daki bir ilçe adı gereklidir.');
  }
  const client = new MongoClient(process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017', { serverSelectionTimeoutMS: 3000 });
  try {
    const accounts = client.db(process.env.MONGODB_DATABASE || 'butce_senin_ankara').collection('accounts');
    if (action === 'mfa') {
      const account = await accounts.findOne({ username, provider: 'staff', active: true });
      if (!roles[account?.role]?.mfa) throw new Error('Etkin yönetim hesabı bulunamadı.');
      const mfa = newMfa(account._id);
      await accounts.updateOne({ _id: account._id }, {
        $set: { mfaSeal: mfa.seal }, $unset: { lastMfaStep: '' }, $inc: { accessVersion: 1 },
        $push: { securityEvents: staffEvent('Doğrulama anahtarı yenilendi', 'local-operator', account._id) },
      });
      console.log('Doğrulama uygulamasına elle girilecek kurulum anahtarı:', mfa.secret);
      return;
    }
    if (action === 'revoke') {
      const account = await accounts.findOne({ username, provider: 'staff', active: true });
      if (!account) throw new Error('Etkin yetkili hesabı bulunamadı.');
      const result = await accounts.updateOne({ _id: account._id, active: true }, {
        $set: { active: false }, $inc: { accessVersion: 1 },
        $push: { securityEvents: staffEvent('Yetkili hesabı devre dışı bırakıldı', 'local-operator', account._id) },
      });
      if (!result.matchedCount) throw new Error('Etkin yetkili hesabı bulunamadı.');
      console.log('Yetki kaldırıldı.');
      return;
    }
    await accounts.createIndex({ username: 1 }, { unique: true, partialFilterExpression: { username: { $type: 'string' } } });
    const created = await buildStaffAccount({ username, role, district, password: await askPassword() }, 'local-operator');
    if (!created) throw new Error('Parola 14 ile 128 karakter arasında olmalıdır.');
    await accounts.insertOne(created.account);
    console.log('Yetkili hesabı tanımlandı.');
    if (created.secret) console.log('Doğrulama uygulamasına elle girilecek kurulum anahtarı:', created.secret);
  } catch (error) {
    if (error.code === 11000) throw new Error('Bu kullanıcı adı zaten tanımlı.');
    throw error;
  } finally {
    await client.close();
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
