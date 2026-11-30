'use strict';

const districts = ['Akyurt','Altındağ','Ayaş','Bala','Beypazarı','Çamlıdere','Çankaya','Çubuk','Elmadağ','Etimesgut','Evren','Gölbaşı','Güdül','Haymana','Kahramankazan','Kalecik','Keçiören','Kızılcahamam','Mamak','Nallıhan','Polatlı','Pursaklar','Sincan','Şereflikoçhisar','Yenimahalle'];

const roles = {
  superadmin: { label: 'Süper Admin', scope: 'Kullanıcılar, görev atamaları ve sistem kayıtları', mfa: true },
  admin: { label: 'ABB Yönetici', scope: 'Ankara’nın 25 ilçesi ve Ankara bütçe dönemi', mfa: true },
  district: { label: 'İlçe Koordinatörü', scope: 'Ankara’da atandığı ilçe' },
  review: { label: 'Teknik Kurul', scope: 'Atandığı projeler' },
  citizen: { label: 'Vatandaş', scope: 'Kendi işlemleri ve kamuya açık veriler' },
  public: { label: 'Misafir', scope: 'Kamuya açık projeler ve açık bütçe' },
};

// The action map authorizes mutations. Resource-specific checks further restrict scope.
const actions = new Map([
  ['apply', ['citizen']], ['revise', ['citizen']], ['pick', ['citizen']], ['submitBallot', ['citizen']],
  ...['saveDraft', 'submitDraft', 'deleteDraft'].map(action => [action, ['citizen']]),
  ['districtNote', ['district']], ['preReview', ['admin', 'district']],
  ['requestRevision', ['admin']], ['review', ['review']],
  ['assignReview', ['superadmin', 'admin']],
  ...['configure', 'closeVoting', 'publishResults', 'rank', 'approve', 'progress'].map(action => [action, ['admin']]),
]);

const permissionMatrix = [
  ['READ', 'Görüntüleme', ['superadmin','public'], ['admin','district','review','citizen']],
  ['CREATE', 'Kayıt oluşturma', ['superadmin','citizen'], []],
  ['UPDATE', 'Kayıt güncelleme', ['superadmin'], ['admin','district','citizen']],
  ['DELETE', 'Taslak silme', [], ['citizen']],
  ['REVIEW', 'Değerlendirme', [], ['admin','district','review']],
  ['APPROVE', 'Görev kapsamındaki onay', [], ['admin','review']],
  ['REJECT', 'Gerekçeli ret', [], ['review']],
  ['VOTE', 'Oy kullanma', ['citizen'], []],
  ['REPORT', 'Raporlama', ['superadmin'], ['admin','public','citizen']],
  ['AUDIT', 'Denetleme', ['superadmin'], ['admin']],
  ['MANAGE', 'Yönetme', ['superadmin'], ['admin']],
  ['EXPORT', 'Dışa aktarma', [], ['public','citizen','superadmin','admin','district','review']],
  ['PUBLISH', 'Yayınlama', [], ['admin','review']],
  ['ASSIGN', 'Görev ve rol atama', ['superadmin'], ['admin']],
  ['ARCHIVE', 'Arşivleme', [], []],
].map(([code, label, allowed, scoped], index) => ({
  code: 'RBAC-' + String(index + 1).padStart(2, '0'), name: code, label,
  access: Object.fromEntries(Object.keys(roles).map(role => [
    role, allowed.includes(role) ? 'allowed' : scoped.includes(role) ? 'scoped' : 'denied',
  ])),
}));

const provinceFor = project => project.province || 'Ankara';
const isAnkara = project => provinceFor(project) === 'Ankara' && districts.includes(project.district);
const isAssignedDistrict = (user, project) => isAnkara(project) && project.district === user.district;

function staffScope(role, district) {
  if (role === 'district' && districts.includes(district)) return { province: 'Ankara', district };
  if (role === 'admin' && !district) return { province: 'Ankara', district: null };
  if (['superadmin', 'review'].includes(role) && !district) return { province: null, district: null };
  return null;
}

module.exports = { actions, roles, permissionMatrix, districts, provinceFor, isAnkara, isAssignedDistrict, staffScope };
