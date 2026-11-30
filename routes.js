'use strict';

const { districts } = require('./rbac');

const publicPages = [
  ['/', 'home', 'Ana Sayfa'],
  ['/baskan-mesaji', 'mayor', 'Başkanın Mesajı'],
  ['/katilimci-butce', 'participatory', 'Katılımcı Bütçe Nedir?'],
  ['/hakkimizda', 'about', 'Hakkımızda'],
  ['/surec', 'process', 'Katılım Süreci'],
  ['/basvuru-kosullari', 'requirements', 'Başvuru Koşulları'],
  ['/kategoriler', 'categories', 'Proje Kategorileri'],
  ['/basvuru', 'applicationEntry', 'Proje Başvurusu'],
  ['/projeler', 'projects', 'Projeleri Keşfet'],
  ['/ilceler', 'publicDistricts', 'Ankara’nın 25 İlçesi'],
  ['/oylama', 'publicVote', 'Halk Oylaması'],
  ['/sonuclar', 'results', 'Oylama Sonuçları'],
  ['/acik-butce', 'tracking', 'Açık Bütçe'],
  ['/yatirimlar', 'investments', 'Hayata Geçen Projeler'],
  ['/duyurular', 'announcements', 'Duyurular'],
  ['/sss', 'faq', 'Sıkça Sorulan Sorular'],
  ['/iletisim', 'contact', 'İletişim'],
  ['/kvkk/aydinlatma-metni', 'privacy', 'KVKK Aydınlatma Metni'],
  ['/kvkk/basvuru-formu', 'kvkkApplication', 'KVKK Başvuru Formu'],
  ['/gizlilik-politikasi', 'privacyPolicy', 'Gizlilik Politikası'],
  ['/cerez-politikasi', 'cookiePolicy', 'Çerez Politikası'],
  ['/kullanim-kosullari', 'termsOfUse', 'Kullanım Koşulları'],
  ['/giris', 'login', 'Giriş Yap'],
  ['/kayit', 'register', 'Kayıt Ol'],
];

const statePages = [
  ['/403', 'forbidden', 'Erişim Yetkisi Gerekli', 403],
  ['/404', 'notFound', 'Sayfa Bulunamadı', 404],
  ['/bakim', 'maintenance', 'Planlı Bakım', 503],
  ['/basvuru-kapali', 'applicationClosed', 'Başvuru Dönemi Kapalı'],
  ['/oylama-kapali', 'votingClosed', 'Oylama Dönemi Kapalı'],
  ['/sonuclar/bekleniyor', 'resultsPending', 'Sonuçlar Bekleniyor'],
];

const panels = {
  citizen: ['vatandas', [
    ['dashboard','profile','Kontrol Paneli'], ['projeler/yeni','apply','Yeni Proje Oluştur'],
    ['projeler','mine','Projelerim'], ['taslaklar','drafts','Taslaklarım'], ['basvurular','mine','Başvuru Takibi'],
    ['kesfet','projects','Projeleri Keşfet'], ['oylama','projects','Oy Kullan'], ['oy-sepeti','ballot','Oy Sepetim'],
    ['oylarim','voteHistory','Oy Geçmişim'], ['yatirimlar','investments','Yatırım Takibi'],
    ['bildirimler','profile','Bildirimler'], ['profil','profile','Profilim'], ['ayarlar','profile','Ayarlar'],
    ['destek','contact','Destek'],
  ]],
  admin: ['yonetim', [
    ['dashboard','admin','Genel Kontrol Paneli'], ['basvurular','assignments','Başvuru Yönetimi'],
    ['projeler','admin','Proje Yönetimi'], ['ilceler','districts','İlçe Yönetimi'],
    ['mahalleler','neighborhoods','Mahalle Yönetimi'], ['kurullar','assignments','Teknik Kurul Yönetimi'],
    ['paydaslar','module','Paydaş Yönetimi'], ['butce','admin','Bütçe Yönetimi'],
    ['donemler','admin','Bütçe Dönemleri'], ['oylama','admin','Oylama Yönetimi'],
    ['sonuclar','results','Oylama Sonuçları'], ['yatirimlar','manage','Yatırım Yönetimi'],
    ['duyurular','module','Duyuru Yönetimi'], ['raporlar','reports','Raporlar'],
    ['performans','reports','Performans Göstergeleri'], ['yetkiler','permissions','Yetki Matrisi'],
    ['loglar','audit','İşlem Geçmişi'],
  ]],
  superadmin: ['admin', [
    ['dashboard','staffAccounts','Sistem Dashboard'], ['kullanicilar','staffAccounts','Kullanıcılar'],
    ['roller','permissions','Roller'], ['yetkiler','permissions','Yetkilendirmeler'],
    ['gorevler','assignments','Proje Atamaları'], ['kurumlar','module','Kurumlar'],
    ['moduller','module','Modüller'], ['api','apiInfo','API Yönetimi'], ['entegrasyonlar','module','Entegrasyonlar'],
    ['loglar','audit','İşlem Kayıtları'], ['guvenlik','securityInfo','Güvenlik'],
    ['oturumlar','securityInfo','Oturum Yönetimi'], ['yedekleme','module','Yedekleme'], ['ayarlar','module','Sistem Ayarları'],
  ]],
  district: ['ilce', [
    ['dashboard','inbox','İlçe Dashboard'], ['mahalleler','neighborhoods','Mahalleler'],
    ['basvurular','inbox','İlçe Başvuruları'], ['degerlendirme','inbox','Ön Değerlendirme'],
    ['projeler','scopedProjects','İlçe Projeleri'], ['ihtiyac-haritasi','module','İhtiyaç Haritası'],
    ['butce','reports','İlçe Bütçesi'], ['muhtarlar','module','Muhtar Koordinasyonu'],
    ['yatirimlar','investments','İlçe Yatırımları'], ['raporlar','reports','İlçe Raporları'],
  ]],
  review: ['kurul', [
    ['dashboard','review','Kurul Dashboard'], ['projeler','scopedProjects','Atanan Projeler'],
    ['teknik','review','Teknik Değerlendirme'], ['mali','review','Mali Değerlendirme'],
    ['hukuki','module','Hukuki Değerlendirme'], ['fizibilite','review','Fizibilite Analizi'],
    ['puanlama','review','Proje Puanlama'], ['revizyonlar','review','Revizyon Talepleri'],
    ['kararlar','scopedProjects','Kurul Kararları'], ['raporlar','reports','Raporlar'],
  ]],
};

const slugify = name => name.toLocaleLowerCase('tr').replace(/ı/g, 'i').normalize('NFD').replace(/\p{M}/gu, '');
const districtBySlug = new Map(districts.map(name => [slugify(name), name]));
const districtPages = [
  ['', 'Genel Bakış'], ['mahalleler','Mahalleler'], ['projeler','Projeler'],
  ['oylama','Oylama'], ['butce','Bütçe'], ['yatirimlar','Yatırımlar'], ['istatistikler','İstatistikler'],
];

const routes = new Map([...publicPages, ...statePages].map(([path, view, title, status]) => [path, { path, view, title, status }]));
routes.set('/kvkk', { redirect: '/kvkk/aydinlatma-metni' });
const dashboardPaths = {};
const panelLinks = {};
for (const [role, [prefix, pages]] of Object.entries(panels)) {
  const root = '/' + prefix;
  dashboardPaths[role] = root + '/dashboard';
  routes.set(root, { role, redirect: dashboardPaths[role] });
  panelLinks[role] = pages.map(([suffix, view, title]) => {
    const path = root + '/' + suffix;
    routes.set(path, { path, view, title, role });
    return { path, view, title };
  });
}

function resolveRoute(pathname) {
  const path = pathname.replace(/\/+$/, '') || '/';
  const known = routes.get(path);
  if (known) return known;
  const match = /^\/ilceler\/([a-z]+)(?:\/([a-z]+))?$/.exec(path);
  if (!match) return null;
  const district = districtBySlug.get(match[1]);
  const section = match[2] || '';
  const group = districtPages.find(([key]) => key === section);
  return district && group ? { path, view: 'districtPage', title: district + ' · ' + group[1], district, section } : null;
}

function localNext(value, role) {
  if (typeof value !== 'string' || !/^\/(?!\/)/.test(value) || /[\\\u0000-\u0020\u007f]/u.test(value)) return null;
  const url = new URL(value, 'http://localhost');
  const target = resolveRoute(url.pathname);
  return target && target.role && (!role || target.role === role) ? url.pathname + url.search : null;
}

const publicLinks = publicPages.map(([path, view, title]) => ({ path, view, title }));
module.exports = {
  resolveRoute, localNext, dashboardPaths, panelLinks, publicLinks,
  districtBySlug, districtPages, slugify,
};
