'use strict';

const { randomUUID } = require('node:crypto');
const { createReadStream } = require('node:fs');
const { readFile, stat } = require('node:fs/promises');
const { pipeline } = require('node:stream/promises');
const { createServer } = require('node:http');
const pathModule = require('node:path');
const { MongoClient } = require('mongodb');
const { buildStaffAccount, createAuth, staffEvent } = require('./auth');
const { createCitizenAuth, CitizenError } = require('./citizen-auth');
const { actions, roles, permissionMatrix, districts, provinceFor, isAnkara, isAssignedDistrict, staffScope } = require('./rbac');
const { newMfa } = require('./mfa');
const { resolveRoute, localNext, dashboardPaths, panelLinks, publicLinks, districtBySlug, districtPages, slugify } = require('./routes');
const provinces = require('./provinces');
const neighborhoodCatalog = require('./ankara-neighborhoods.json');

const themes = ['Ulaşım','Çevre ve iklim','Afet yönetimi','Gençlik ve spor','Sosyal hizmetler','Kültürel miras','Kırsal kalkınma','Dijital dönüşüm','Erişilebilirlik','Kent yaşamı'];
const fundedStatuses = ['selected', 'approved', 'active', 'done'];
const publicStatuses = ['eligible', ...fundedStatuses];
const port = Number(process.env.PORT || 3000);
const localHosts = new Set([`localhost:${port}`, `127.0.0.1:${port}`]);
const client = new MongoClient(process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017', { serverSelectionTimeoutMS: 3000 });
const database = client.db(process.env.MONGODB_DATABASE || 'butce_senin_ankara');
const workspace = database.collection('workspace');
const accounts = database.collection('accounts');
const auth = createAuth(database);
const citizenAuth = createCitizenAuth(database, auth);
const maintenance = process.env.BSA_MAINTENANCE === '1';
const applicationsClosed = process.env.BSA_APPLICATIONS_CLOSED === '1';
const workspaceId = 'participatory-budget';
const initialState = {
  revision: 0, projects: [], ballots: [],
  limit: null, budget: null, phase: 'setup', logs: [],
};

class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function requireInput(condition, message = 'Alanları kontrol edin.') {
  if (!condition) throw new RequestError(422, message);
}

function requireScope(condition) {
  if (!condition) throw new RequestError(403, 'Bu kayıtta işlem yapma yetkiniz yok.');
}

function readText(value, min, max) {
  const result = typeof value === 'string' ? value.trim() : '';
  requireInput(result.length >= min && result.length <= max);
  return result;
}

function readInteger(value, min, max = Number.MAX_SAFE_INTEGER) {
  const result = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  requireInput(Number.isSafeInteger(result) && result >= min && result <= max);
  return result;
}

function countVotes(ballots) {
  const counts = new Map();
  for (const ballot of ballots) {
    if (!ballot.submitted) continue;
    for (const id of ballot.projectIds) counts.set(id, (counts.get(id) || 0) + 1);
  }
  return counts;
}

function votingPhase(state, now = Date.now()) {
  if (state.phase !== 'open' || !state.schedule) return state.phase;
  if (state.schedule.endsAt && now >= Date.parse(state.schedule.endsAt)) return 'closed';
  if (state.schedule.startsAt && now < Date.parse(state.schedule.startsAt)) return 'scheduled';
  return 'open';
}

function readVotingDate(value) {
  if (value == null || value === '') return null;
  requireInput(typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value), 'Oylama takvimini kontrol edin.');
  const date = new Date(value + ':00+03:00');
  requireInput(Number.isFinite(date.valueOf())
    && new Date(date.valueOf() + 3 * 60 * 60 * 1000).toISOString().slice(0, 16) === value, 'Oylama takvimini kontrol edin.');
  return date.toISOString();
}

const yearlyProjectLimit = 5;
const ballotCreditLimit = 5;
const localYear = new Intl.DateTimeFormat('en', { timeZone: 'Europe/Istanbul', year: 'numeric' });
const submissionActions = new Set(['Başvuru alındı', 'Taslak başvuruya dönüştürüldü']);

function annualProjects(state, accountId, now = new Date()) {
  const year = Number(localYear.format(now));
  const previousSubmissions = new Map((state.logs || []).filter(log => submissionActions.has(log.action)).map(log => [log.id, log.when]));
  const used = state.projects.reduce((count, project) => {
    if (project.accountId !== accountId || project.status === 'draft') return count;
    const timestamp = project.submittedAt ?? previousSubmissions.get(project.id) ?? project.createdAt;
    if (timestamp == null) return count;
    const date = new Date(timestamp);
    return Number.isFinite(date.valueOf()) && Number(localYear.format(date)) === year ? count + 1 : count;
  }, 0);
  return { year, limit: yearlyProjectLimit, used, remaining: Math.max(0, yearlyProjectLimit - used) };
}

function requireProjectCredit(state, accountId, now) {
  const quota = annualProjects(state, accountId, now);
  if (!quota.remaining) {
    throw new RequestError(422, `${quota.year} yılı için ${quota.limit} proje başvurusu hakkını kullandınız.`);
  }
}

function visibleState(state, user) {
  const ballots = state.ballots || [];
  const votes = countVotes(ballots);
  const resultsPublished = state.resultsPublished === true;
  const canSeeResults = resultsPublished || ['admin', 'superadmin'].includes(user?.role);
  const currentBallot = user?.role === 'citizen' && ballots.find(ballot => ballot.accountId === user.id);
  const selectedCredits = currentBallot?.projectIds?.length || 0;
  const projects = state.projects.flatMap(project => {
    const province = provinceFor(project);
    const ownsProject = user?.role === 'citizen' && project.accountId === user.id;
    if (project.status === 'draft' && !ownsProject) return [];
    const staffAccess = user?.role === 'superadmin'
      || (user?.role === 'admin' && isAnkara(project))
      || (user?.role === 'district' && isAssignedDistrict(user, project))
      || (user?.role === 'review' && project.reviewerId === user.id);
    if (user && user.role !== 'citizen' && !staffAccess) return [];
    if (!staffAccess && !ownsProject && !publicStatuses.includes(project.status)) return [];
    const { id, title, district, theme, neighborhood, cost, desc, status, progress, spent } = project;
    return [{
      id, title, province, district, theme, neighborhood, cost, desc, status, progress, spent,
      votes: canSeeResults ? votes.get(id) || 0 : null, own: ownsProject, votable: isAnkara(project),
      ...(staffAccess || ownsProject ? { note: project.note } : {}),
      ...(staffAccess ? { coordination: project.coordination, preliminaryNote: project.preliminaryNote, reviewerId: project.reviewerId, score: project.score } : {}),
    }];
  });
  const { revision, budget, limit, schedule } = state;
  const ankaraIds = new Set(state.projects.filter(isAnkara).map(project => project.id));
  const logs = user?.role === 'superadmin' ? state.logs
    : user?.role === 'admin' ? state.logs.filter(log => ankaraIds.has(log.id) || (!log.id && log.role === 'admin')) : [];
  return {
    revision, budget, limit, phase: votingPhase(state), schedule, projects, resultsPublished,
    ballot: currentBallot?.projectIds || [], submitted: currentBallot?.submitted || false,
    ballotsSubmitted: ballots.filter(ballot => ballot.submitted).length,
    ...(user?.role === 'citizen' && {
      annualProjects: annualProjects(state, user.id),
      voteCredits: {
        limit: ballotCreditLimit, selected: selectedCredits,
        remaining: currentBallot?.submitted ? 0 : Math.max(0, ballotCreditLimit - selectedCredits),
      },
    }),
    logs: logs.map(({ when, role, action, id }) => ({ when, role, action, id })),
  };
}

function applyAction(state, { action, data }, user) {
  requireInput(data && typeof data === 'object' && !Array.isArray(data));
  const { role, id: accountId } = user;
  const phase = votingPhase(state);
  const project = state.projects.find(p => p.id === data.id);
  const now = new Date();
  const timestamp = now.toISOString();
  const log = (action, id = '') => state.logs.unshift({ when: timestamp, role, action, id, actor: accountId });
  const ballots = state.ballots ||= [];
  const currentBallot = role === 'citizen' && ballots.find(ballot => ballot.accountId === accountId);
  const selected = () => state.projects.filter(p => currentBallot?.projectIds.includes(p.id));
  const sumCosts = projects => projects.reduce((sum, p) => sum + p.cost, 0);

  switch (action) {
    case 'apply':
    case 'saveDraft': {
      requireInput(role === 'citizen');
      if (applicationsClosed) throw new RequestError(409, 'Başvuru dönemi kapalı.');
      if (data.id !== undefined) requireScope(project?.status === 'draft' && project.accountId === accountId);
      if (action === 'apply') requireProjectCredit(state, accountId, now);
      const { province, theme } = data;
      const district = readText(data.district, 1, 80);
      requireInput(provinces.includes(province) && themes.includes(theme));
      requireInput(province !== 'Ankara' || districts.includes(district), 'Ankara için listedeki bir ilçeyi seçin.');
      const id = project?.id || randomUUID();
      const fields = {
        id, accountId, province, district, theme, title: readText(data.title, 1, 100),
        neighborhood: readText(data.neighborhood, 1, 80), desc: readText(data.desc, 10, 1500),
        cost: readInteger(data.cost, 1), status: action === 'saveDraft' ? 'draft' : 'pending', note: '', progress: 0, spent: 0,
      };
      if (action === 'apply') fields.submittedAt = timestamp;
      if (project) Object.assign(project, fields);
      else state.projects.push(fields);
      if (action === 'saveDraft') return 'Taslak kaydedildi.';
      log('Başvuru alındı', id);
      return 'Başvuru kaydedildi.';
    }
    case 'submitDraft':
      if (applicationsClosed) throw new RequestError(409, 'Başvuru dönemi kapalı.');
      requireScope(project?.status === 'draft' && project.accountId === accountId);
      requireProjectCredit(state, accountId, now);
      project.status = 'pending';
      project.submittedAt = timestamp;
      log('Taslak başvuruya dönüştürüldü', project.id);
      return 'Başvuru kaydedildi.';
    case 'deleteDraft':
      requireScope(project?.status === 'draft' && project.accountId === accountId);
      state.projects = state.projects.filter(record => record.id !== project.id);
      return 'Taslak silindi.';
    case 'revise':
      requireInput(role === 'citizen' && project?.status === 'revision' && project.accountId === accountId);
      project.desc = readText(data.desc, 10, 1500);
      project.status = 'pending';
      log('Revizyon gönderildi', project.id);
      return 'Revizyon kaydedildi.';
    case 'districtNote':
      requireScope(project && isAssignedDistrict(user, project));
      project.coordination = readText(data.note, 1, 300);
      log('İlçe koordinasyon notu', project.id);
      return 'Koordinasyon notu kaydedildi.';
    case 'preReview':
      requireScope(project && (role === 'admin' ? isAnkara(project) : isAssignedDistrict(user, project)));
      requireInput(['pending', 'revision'].includes(project.status));
      project.preliminaryNote = readText(data.note, 1, 500);
      log('Ön değerlendirme kaydedildi', project.id);
      return 'Ön değerlendirme kaydedildi.';
    case 'requestRevision':
      requireScope(project && isAnkara(project));
      requireInput(project.status === 'pending');
      project.note = readText(data.note, 1, 500);
      project.status = 'revision';
      log('Revizyon istendi', project.id);
      return 'Revizyon istendi.';
    case 'assignReview':
      requireScope(project && (role === 'superadmin' || isAnkara(project)));
      requireInput(['pending', 'revision'].includes(project.status));
      project.reviewerId = data.reviewerId;
      log('Teknik kurul görevi atandı', project.id);
      return 'Teknik kurul görevi atandı.';
    case 'review':
      requireScope(project && project.reviewerId === accountId);
      requireInput(['pending', 'revision'].includes(project.status));
      requireInput(['eligible', 'revision', 'rejected'].includes(data.decision));
      requireInput(!isAnkara(project) || phase !== 'closed' || data.decision !== 'eligible', 'Oylama kapalı.');
      if (data.score !== undefined && data.score !== '') project.score = readInteger(data.score, 0, 100);
      project.note = readText(data.note, 1, 500);
      project.status = data.decision;
      log('Teknik karar kaydedildi', project.id);
      return 'Değerlendirme kaydedildi.';
    case 'configure': {
      requireInput(role === 'admin' && state.phase === 'setup');
      state.budget = readInteger(data.budget, 1);
      state.limit = readInteger(data.limit, 1, state.budget);
      const startsAt = readVotingDate(data.startsAt);
      const endsAt = readVotingDate(data.endsAt);
      requireInput(!endsAt || Date.parse(endsAt) > Math.max(Date.now(), startsAt ? Date.parse(startsAt) : 0),
        'Bitiş zamanı, mevcut zamandan ve başlangıçtan sonra olmalıdır.');
      state.schedule = { startsAt, endsAt };
      state.phase = 'open';
      log('Bütçe ve oylama takvimi kaydedildi');
      return 'Bütçe ve oylama takvimi kaydedildi.';
    }
    case 'pick': {
      requireInput(role === 'citizen' && phase === 'open' && !currentBallot?.submitted && project);
      requireInput(typeof data.selected === 'boolean');
      if (data.selected && !currentBallot?.projectIds.includes(project.id)) {
        requireScope(isAnkara(project));
        requireInput(project.status === 'eligible', 'Bu proje oylamaya açık değil.');
        requireInput((currentBallot?.projectIds.length || 0) < ballotCreditLimit, `En fazla ${ballotCreditLimit} projeye oy verebilirsiniz.`);
        requireInput(sumCosts(selected()) + project.cost <= state.limit, 'Seçim bütçesi sınırı aşılıyor.');
        if (currentBallot) currentBallot.projectIds.push(project.id);
        else ballots.push({ accountId, projectIds: [project.id], submitted: false });
      }
      if (!data.selected && currentBallot) currentBallot.projectIds = currentBallot.projectIds.filter(id => id !== project.id);
      return 'Oy sepeti güncellendi.';
    }
    case 'submitBallot': {
      const ballot = selected();
      requireInput(role === 'citizen' && phase === 'open' && currentBallot && !currentBallot.submitted && ballot.length > 0);
      requireInput(currentBallot.projectIds.length <= ballotCreditLimit, `En fazla ${ballotCreditLimit} projeye oy verebilirsiniz.`);
      requireInput(ballot.length === currentBallot.projectIds.length && ballot.every(p => isAnkara(p) && p.status === 'eligible') && sumCosts(ballot) <= state.limit, 'Oy sepetindeki projeleri ve bütçe sınırını kontrol edin.');
      currentBallot.submitted = true;
      log('Pusula kaydedildi');
      return 'Oyun kaydedildi.';
    }
    case 'closeVoting':
      requireInput(role === 'admin' && ['open', 'scheduled'].includes(phase));
      state.phase = 'closed';
      log('Oylama kapatıldı');
      return 'Oylama kapatıldı.';
    case 'publishResults':
      requireInput(phase === 'closed' && !state.resultsPublished, 'Sonuçlar kapalı dönemde bir kez yayımlanabilir.');
      state.resultsPublished = true;
      log('Oylama sonuçları yayımlandı');
      return 'Oylama sonuçları yayımlandı.';
    case 'rank': {
      requireInput(role === 'admin' && phase === 'closed');
      let remaining = state.budget - sumCosts(state.projects.filter(p => isAnkara(p) && fundedStatuses.includes(p.status)));
      const votes = countVotes(ballots);
      const ranked = state.projects.filter(p => isAnkara(p) && p.status === 'eligible' && votes.has(p.id))
        .sort((a, b) => votes.get(b.id) - votes.get(a.id) || a.cost - b.cost || a.id.localeCompare(b.id));
      for (const p of ranked) {
        if (p.cost > remaining) continue;
        p.status = 'selected';
        remaining -= p.cost;
        log('Bütçeye önerildi', p.id);
      }
      return 'Bütçe önerisi hesaplandı.';
    }
    case 'approve':
      requireScope(project && isAnkara(project));
      requireInput(project.status === 'selected');
      project.status = 'approved';
      log('Yerel bütçe onayı', project.id);
      return 'Onay kaydedildi.';
    case 'progress':
      requireScope(project && isAnkara(project));
      requireInput(['approved', 'active', 'done'].includes(project.status));
      project.progress = readInteger(data.progress, 0, 100);
      project.spent = readInteger(data.spent, 0, project.cost);
      project.status = project.progress === 100 ? 'done' : 'active';
      log('İlerleme güncellendi', project.id);
      return 'İlerleme kaydedildi.';
    default:
      throw new RequestError(400, 'Geçersiz işlem.');
  }
}

function sendJson(response, status, payload) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(payload));
}

async function readBody(request) {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] || '')) {
    throw new RequestError(415, 'JSON bekleniyor.');
  }
  let body = '';
  request.setEncoding('utf8');
  for await (const chunk of request) {
    body += chunk;
    if (Buffer.byteLength(body) > 16_384) throw new RequestError(413, 'İstek çok büyük.');
  }
  try {
    const input = JSON.parse(body);
    if (input && typeof input === 'object' && !Array.isArray(input)) return input;
  } catch {
    // Return a readable client error for invalid JSON.
  }
  throw new RequestError(400, 'Geçersiz istek.');
}

async function rbacView(user) {
  if (!['admin', 'superadmin'].includes(user?.role)) return null;
  const query = user.role === 'superadmin' ? { provider: 'staff' }
    : { provider: 'staff', role: 'review', active: true };
  const roster = await accounts.find(query, {
    projection: { username: 1, role: 1, district: 1, active: 1, accessVersion: 1,
      ...(user.role === 'superadmin' && { securityEvents: 1 }) },
  }).sort({ username: 1 }).toArray();
  const reviewers = roster.filter(account => account.role === 'review' && account.active)
    .map(({ _id, username }) => ({ id: _id, username }));
  return {
    roles, matrix: permissionMatrix, reviewers,
    ...(user.role === 'superadmin' && {
      accounts: roster.map(({ _id, username, role, district, active, accessVersion }) => ({
        id: _id, username, role, district, active, version: accessVersion || 0,
      })),
      securityEvents: roster.flatMap(account => (account.securityEvents || [])
        .map(({ when, role, action }) => ({ when, role, action, id: account.username }))),
    }),
  };
}

async function changeStaff(input, user) {
  requireScope(user?.role === 'superadmin');
  requireInput(['admin', 'review', 'district'].includes(input.role));
  const scope = staffScope(input.role, input.district);
  requireInput(scope, 'İlçe Koordinatörü için Ankara’daki ilçeyi seçin.');
  if (input.operation === 'create') {
    const created = await buildStaffAccount(input, user.id);
    requireInput(created, 'Geçerli bir kullanıcı adı ve 14–128 karakterli parola girin.');
    try {
      await accounts.insertOne(created.account);
    } catch (error) {
      if (error.code === 11000) throw new RequestError(409, 'Bu kullanıcı adı zaten tanımlı.');
      throw error;
    }
    return { message: 'Yetkili hesabı oluşturuldu.', secret: created.secret };
  }
  requireInput(input.operation === 'update' && typeof input.id === 'string' && typeof input.active === 'boolean');
  const account = await accounts.findOne({ _id: input.id, provider: 'staff' });
  requireScope(account && account.role !== 'superadmin');
  if (input.version !== (account.accessVersion || 0)) throw new RequestError(409, 'Hesap değişti. Güncel kaydı yeniden açın.');
  const mfa = roles[input.role].mfa && !account.mfaSeal ? newMfa(account._id) : null;
  const filter = { _id: account._id, role: account.role, accessVersion: account.accessVersion ?? { $exists: false } };
  const update = {
    $set: { role: input.role, active: input.active, ...scope, ...(mfa && { mfaSeal: mfa.seal }) },
    $inc: { accessVersion: 1 },
    $push: { securityEvents: staffEvent('Rol, kapsam veya erişim durumu güncellendi', user.id, account._id) },
  };
  if (!roles[input.role].mfa) update.$unset = { mfaSeal: '', lastMfaStep: '' };
  else if (mfa) update.$unset = { lastMfaStep: '' };
  const result = await accounts.updateOne(filter, update);
  if (!result.matchedCount) throw new RequestError(409, 'Hesap değişti. Güncel kaydı yeniden açın.');
  return { message: 'Yetkili hesabı güncellendi.', secret: mfa?.secret };
}

async function readApi(response, url, user) {
  const path = url.pathname;
  if (path === '/api/v1/auth/me') return sendJson(response, 200, { viewer: user });
  if (path === '/api/v1/districts') {
    return sendJson(response, 200, { districts: [...districtBySlug].map(([slug, name]) => ({ name, slug })) });
  }
  const state = await workspace.findOne({ _id: workspaceId }, { projection: { _id: 0 } });
  const publicView = url.searchParams.get('gorunum') === 'kamu';
  const view = visibleState(state, publicView ? null : user);
  if (path === '/api/state' || path === '/api/v1/state') {
    return sendJson(response, 200, {
      state: view, provinces, districts, themes,
      viewer: user, rbac: publicView ? null : await rbacView(user),
    });
  }
  const slug = url.searchParams.get('ilce');
  const district = slug && districtBySlug.get(slug);
  if (slug && !district) throw new RequestError(404, 'İlçe bulunamadı.');
  const projects = district ? view.projects.filter(project => project.province === 'Ankara' && project.district === district) : view.projects;
  const investments = projects.filter(project => ['approved','active','done'].includes(project.status));
  switch (path) {
    case '/api/v1/projects': return sendJson(response, 200, { projects });
    case '/api/v1/neighborhoods': {
      const rows = new Map(projects.filter(project => project.status !== 'draft').map(({ province, district, neighborhood }) =>
        [JSON.stringify([province, district, neighborhood]), { province, district, name: neighborhood }]));
      return sendJson(response, 200, { neighborhoods: [...rows.values()] });
    }
    case '/api/v1/budgets':
      return sendJson(response, 200, { budget: district ? null : view.budget, committed: investments.reduce((sum, project) => sum + project.cost, 0), spent: investments.reduce((sum, project) => sum + project.spent, 0) });
    case '/api/v1/voting-periods':
      return sendJson(response, 200, { phase: view.phase, limit: view.limit, schedule: view.schedule || null });
    case '/api/v1/results':
      if (!view.resultsPublished && !['admin','superadmin'].includes(user?.role)) {
        throw new RequestError(409, 'Sonuçlar henüz yayımlanmadı.');
      }
      return sendJson(response, 200, { published: view.resultsPublished, results: projects.filter(project => project.votable && publicStatuses.includes(project.status)).map(({ id, title, district, votes, status }) => ({ id, title, district, votes, status })) });
    case '/api/v1/investments': return sendJson(response, 200, { investments });
    case '/api/v1/reports':
      requireScope(user && ['admin','superadmin','district','review'].includes(user.role));
      return sendJson(response, 200, { projects: projects.length, investments: investments.length, committed: investments.reduce((sum, project) => sum + project.cost, 0), spent: investments.reduce((sum, project) => sum + project.spent, 0) });
    case '/api/v1/audit-logs':
      requireScope(user && ['admin','superadmin'].includes(user.role));
      return sendJson(response, 200, { logs: [...view.logs, ...((await rbacView(user))?.securityEvents || [])] });
    default: throw new RequestError(404, 'Adres bulunamadı.');
  }
}

async function handleApi(request, response, url) {
  const path = url.pathname;
  if (maintenance) throw new RequestError(503, 'Platform planlı bakımda.');
  if (request.method === 'GET') return readApi(response, url, await auth.userFor(request));
  if (!['POST','PATCH','DELETE'].includes(request.method)) throw new RequestError(404, 'Adres bulunamadı.');
  if (request.headers.origin !== `http://${request.headers.host}`) {
    throw new RequestError(403, 'İstek aynı yerel adresten gelmelidir.');
  }
  if (request.method === 'POST' && path === '/api/v1/auth/challenge') {
    const { purpose } = await readBody(request);
    return sendJson(response, 200, await citizenAuth.newChallenge(purpose, request, response));
  }
  if (request.method === 'POST' && path === '/api/v1/auth/citizen/verify') {
    citizenAuth.assertEnabled();
    const { next } = await readBody(request);
    return sendJson(response, 200, await citizenAuth.startVerification(localNext(next, 'citizen'), request, response));
  }
  if (request.method === 'POST' && path === '/api/v1/auth/citizen/login') {
    citizenAuth.assertEnabled();
    const input = await readBody(request);
    await citizenAuth.login(input, request, response);
    return sendJson(response, 200, { redirect: localNext(input.next, 'citizen') || dashboardPaths.citizen });
  }
  if (request.method === 'POST' && ['/api/auth/staff','/api/v1/auth/login'].includes(path)) {
    const { username, password, code, next } = await readBody(request);
    const result = await auth.staffLogin(username, password, code, request, response);
    if (result === 'limited') throw new RequestError(429, 'Çok sayıda giriş denemesi yapıldı. Bir dakika sonra tekrar deneyin.');
    if (result === 'invalid') throw new RequestError(401, 'Kullanıcı adı, parola veya doğrulama kodu geçersiz.');
    return sendJson(response, 200, { message: 'Yetkili oturumu açıldı.', redirect: localNext(next, result.role) || dashboardPaths[result.role] });
  }
  if (request.method === 'POST' && path === '/api/v1/auth/register') {
    citizenAuth.assertEnabled();
    if (!(await citizenAuth.status(request)).verified) throw new RequestError(403, 'Kayıt için önce e-Devlet üzerinden kimliğinizi doğrulayın.');
    const input = await readBody(request);
    await citizenAuth.register(input, request, response);
    return sendJson(response, 201, { redirect: localNext(input.next, 'citizen') || dashboardPaths.citizen });
  }
  if (request.method === 'POST' && ['/api/auth/logout','/api/v1/auth/logout'].includes(path)) {
    await auth.logout(request, response);
    return sendJson(response, 200, { message: 'Oturum kapatıldı.' });
  }

  const projectRoute = /^\/api\/v1\/projects\/([\da-f-]{36})(?:\/(submit|review))?$/i.exec(path);
  const legacyAction = request.method === 'POST' && ['/api/actions','/api/v1/actions'].includes(path);
  const staffAccounts = request.method === 'POST' && ['/api/staff/accounts','/api/v1/staff/accounts'].includes(path);
  const newProject = request.method === 'POST' && path === '/api/v1/projects';
  const newBallot = request.method === 'POST' && path === '/api/v1/ballots';
  if (!(projectRoute || legacyAction || staffAccounts || newProject || newBallot)) throw new RequestError(404, 'Adres bulunamadı.');
  const user = await auth.userFor(request);
  if (!user) throw new RequestError(401, 'Bu işlem için giriş yapın.');
  if (staffAccounts) {
    requireScope(user.role === 'superadmin');
    return sendJson(response, 200, await changeStaff(await readBody(request), user));
  }

  const input = await readBody(request);
  const state = await workspace.findOne({ _id: workspaceId }, { projection: { _id: 0 } });
  let { action, data, revision } = input;
  if (newProject) action = input.draft === true ? 'saveDraft' : 'apply';
  if (newBallot) action = 'submitBallot';
  if (projectRoute) {
    const [, id, suffix] = projectRoute;
    if (suffix && request.method === 'POST') action = suffix === 'review' ? 'review' : 'submitDraft';
    else if (!suffix && request.method === 'PATCH') action = state.projects.find(project => project.id === id)?.status === 'draft' ? 'saveDraft' : 'revise';
    else if (!suffix && request.method === 'DELETE') action = 'deleteDraft';
    else throw new RequestError(404, 'Adres bulunamadı.');
    data = { ...data, id };
  }
  if (!actions.get(action)?.includes(user.role)) throw new RequestError(403, 'Bu işlem için yetkiniz yok.');
  if (action === 'assignReview') {
    requireInput(typeof data?.reviewerId === 'string');
    const reviewer = await accounts.findOne({ _id: data.reviewerId, role: 'review', provider: 'staff', active: true });
    requireInput(reviewer, 'Etkin bir Teknik Kurul hesabı seçin.');
  }
  if (revision !== state.revision) throw new RequestError(409, 'Kayıtlar değişti. Güncel veriler yüklendi, işlemi tekrar deneyin.');
  const message = applyAction(state, { action, data: data ?? {} }, user);
  state.revision += 1;
  const result = await workspace.replaceOne({ _id: workspaceId, revision }, state);
  if (!result.matchedCount) throw new RequestError(409, 'Kayıtlar değişti. Güncel veriler yüklendi, işlemi tekrar deneyin.');
  sendJson(response, 200, { state: visibleState(state, user), message });
}

function redirect(response, location) {
  response.writeHead(302, { Location: location, 'Cache-Control': 'no-store' }).end();
}

async function renderSite(request, response, url) {
  const path = url.pathname;
  const role = await auth.userFor(request);
  if (maintenance && path !== '/bakim') return redirect(response, '/bakim');
  if (path === '/yetkili' || path === '/yetkili/') {
    return redirect(response, dashboardPaths[role?.role] || '/giris?yetkili=1');
  }
  if (path === '/index.html') return redirect(response, '/');
  const route = resolveRoute(path) || resolveRoute('/404');
  if (route.role) {
    if (!role) return redirect(response, '/giris?next=' + encodeURIComponent(path + url.search));
    if (route.role !== role.role) return redirect(response, '/403');
  }
  if (route.redirect) return redirect(response, route.redirect);
  if (route.view === 'login' && role) return redirect(response, localNext(url.searchParams.get('next'), role.role) || dashboardPaths[role.role] || '/');
  if (route.view === 'register' && role?.role === 'citizen') return redirect(response, localNext(url.searchParams.get('next'), 'citizen') || dashboardPaths.citizen);
  if (applicationsClosed && ['applicationEntry','apply'].includes(route.view)) return redirect(response, '/basvuru-kapali');

  if (['results','publicVote'].includes(route.view) || route.path === '/vatandas/oylama') {
    const voting = await workspace.findOne({ _id: workspaceId }, { projection: { phase: 1, schedule: 1, resultsPublished: 1 } });
    if (route.view === 'results' && !route.role && !voting.resultsPublished) return redirect(response, '/sonuclar/bekleniyor');
    if ((route.view === 'publicVote' || route.path === '/vatandas/oylama') && votingPhase(voting) === 'closed') return redirect(response, '/oylama-kapali');
  }
  const next = localNext(url.searchParams.get('next'));
  const staffLogin = route.view === 'login' && (
    url.searchParams.get('yetkili') === '1' || Boolean(next && resolveRoute(new URL(next, 'http://localhost').pathname).role !== 'citizen')
  );
  const data = {
    ...route, next, staffLogin,
    ...(route.view === 'neighborhoods' && { neighborhoodCatalog: {
      source: neighborhoodCatalog.source,
      districts: role.role === 'district'
        ? { [role.district]: neighborhoodCatalog.districts[role.district] }
        : neighborhoodCatalog.districts,
    } }),
    ...(!staffLogin && ['login','register','privacy'].includes(route.view) && { citizen: await citizenAuth.status(request) }),
    districtLinks: [...districtBySlug].map(([slug, name]) => ({ slug, name })), districtPages,
    publicLinks, panel: panelLinks[role?.role] || [], dashboard: dashboardPaths[role?.role] || null,
  };
  const html = await readFile(pathModule.join(__dirname, 'index.html'), 'utf8');
  const serialized = JSON.stringify(data).replace(/</g, '\\u003c');
  const payload = Buffer.from(html.replace('<!--SITE_ROUTE-->', () => serialized));
  if (route.role || ['login','register'].includes(route.view)) response.setHeader('X-Robots-Tag', 'noindex, nofollow');
  response.writeHead(route.status || 200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': payload.length, 'Cache-Control': 'no-store' });
  response.end(request.method === 'HEAD' ? undefined : payload);
}

async function serveGuideVideo(request, response) {
  const file = pathModule.join(__dirname, 'katilim-rehberi.mp4');
  const { size } = await stat(file);
  const headers = { 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-cache' };
  let start = 0;
  let end = size - 1;
  const range = request.headers.range;
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (match?.[1]) {
      start = Number(match[1]);
      if (match[2]) end = Math.min(end, Number(match[2]));
    } else if (match?.[2]) {
      start = Math.max(0, size - Number(match[2]));
    }
    if (!match || (!match[1] && !match[2]) || start > end) {
      response.writeHead(416, { ...headers, 'Content-Range': `bytes */${size}` });
      return response.end();
    }
    headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
  }
  response.writeHead(range ? 206 : 200, { ...headers, 'Content-Length': end - start + 1 });
  if (request.method === 'HEAD') return response.end();
  await pipeline(createReadStream(file, { start, end }), response);
}

async function serve(request, response) {
  try {
    if (!localHosts.has(request.headers.host)) throw new RequestError(403, 'Yerel adres gerekli.');
    if (!request.url.startsWith('/') || request.url.startsWith('//')) throw new RequestError(400, 'Geçersiz adres.');
    const url = new URL(request.url, 'http://' + request.headers.host);
    if (url.pathname.startsWith('/api/')) {
      await handleApi(request, response, url);
      return;
    }
    if (!['GET', 'HEAD'].includes(request.method)) throw new RequestError(405, 'Yöntem desteklenmiyor.');
    const filename = url.pathname.slice(1);
    if (filename === 'katilim-rehberi.mp4') return await serveGuideVideo(request, response);
    const type = /^[a-z0-9-]+\.png$/.test(filename) ? 'image/png'
      : /^[a-z0-9-]+\.jpg$/.test(filename) ? 'image/jpeg'
      : filename === 'mansur-yavas-portre.webp' ? 'image/webp' : null;
    if (!type) return await renderSite(request, response, url);
    const payload = await readFile(pathModule.join(__dirname, filename));
    response.writeHead(200, { 'Content-Type': type, 'Content-Length': payload.length, 'Cache-Control': 'no-cache' });
    response.end(request.method === 'HEAD' ? undefined : payload);
  } catch (error) {
    if (response.destroyed) return;
    if (error instanceof RequestError || error instanceof CitizenError) return sendJson(response, error.status, { error: error.message });
    if (error.code === 'ENOENT') return sendJson(response, 404, { error: 'Dosya bulunamadı.' });
    console.error(error);
    if (!request.url.startsWith('/api/') && !response.headersSent) {
      response.writeHead(503, { 'Content-Type': 'text/html; charset=utf-8' });
      return response.end('<!doctype html><html lang="tr"><meta charset="utf-8"><title>Sistem hatası</title><h1>Sistem hatası</h1><p>Platform şu anda yanıt veremiyor. Lütfen tekrar deneyin.</p><a href="/">Ana sayfa</a></html>');
    }
    sendJson(response, 503, { error: 'Veritabanına erişilemiyor. Lütfen tekrar deneyin.' });
  }
}

async function start() {
  await workspace.updateOne({ _id: workspaceId }, { $setOnInsert: initialState }, { upsert: true });
  await auth.initialize();
  await citizenAuth.initialize();
  const server = createServer(serve);
  server.on('error', async error => {
    console.error(error);
    await client.close();
    process.exitCode = 1;
  });
  server.listen(port, '127.0.0.1', () => console.log(`Bütçe Senin Ankara: http://localhost:${port}/`));
}

start().catch(async error => {
  console.error(error);
  await client.close();
  process.exitCode = 1;
});
