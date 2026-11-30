# Bütçe Senin Ankara — MVP v1.0

Ankara Büyükşehir Belediyesi için bağımsız öneri prototipi. Resmî belediye hizmeti değildir. Başvurular, pusula, yerel bütçe ve ilerleme kayıtları MongoDB’de saklanır. Veritabanı ilk açılışta boş gelir.

## Başlatma
Yerel MongoDB sunucusunu başlatın. Proje klasöründe `npm ci` ve `npm start` komutlarını çalıştırıp http://localhost:3000 adresini açın. Uygulama varsayılan olarak `mongodb://127.0.0.1:27017` adresindeki `butce_senin_ankara` veritabanını kullanır. Bağlantı için `MONGODB_URI`, veritabanı için `MONGODB_DATABASE` ve uygulama portu için `PORT` ortam değişkenleri tanımlanabilir.

## Vatandaş erişimi

Ana sayfada vatandaş kaydı ve girişi gösterilir. Proje kataloğu ve açık bütçe oturum açmadan okunabilir. Başvuru ve oylama için sunucu, e-Devlet kaynağına bağlı ve T.C. vatandaşlığı doğrulanmış bir hesap ister. Her hesap kendi başvurularını, oy sepetini ve pusulasını görür. 81 ilden başvuru alınabilir. Türkiye genelindeki doğrulanmış vatandaşlar Ankara bütçe programına girmeye uygun bulunan Ankara projelerine oy verebilir.

Vatandaş kaydı ve girişi, yetkili e-Devlet bağlantısı ve onaylı KVKK metni tanımlanana kadar kapalıdır. Kayıt ekranı ilk olarak kurum doğrulamasını ister. Doğrulamadan sonra vatandaş kimlik numarası, ad, soyad, e-posta, telefon ve platform şifresiyle hesabını tamamlar. KVKK aydınlatma metninin okunduğu sürüm kayda alınır. Girişte kayıtlı kimlik numarası ve platform şifresi kullanılır. e-Devlet şifresi yalnızca resmî e-Devlet Kapısı’nda girilir.

Kimlik numarasının biçim ve kontrol basamakları yerel olarak denetlenir. Vatandaşlık onayı, kurum entegrasyonunun doğrulanmış sonucundan gelir. Kimlik numarası açık metin olarak saklanmaz. Eşleştirme için HMAC, profil alanları için AES-GCM ve parola için scrypt kullanılır. Bot sorusu beş dakika geçerlidir ve bir kez kullanılır. Kimlik doğrulaması ve tekrar deneme sınırı bot sorusundan bağımsızdır.

Kurum entegrasyonu için `BSA_CITIZEN_VERIFY_URL`, onaylı aydınlatma metni için `BSA_KVKK_NOTICE_URL` ve `BSA_KVKK_NOTICE_VERSION`, eşleştirme ve profil koruması için 32 baytlık onaltılık `BSA_CITIZEN_IDENTITY_KEY` tanımlanır. Bu uygulama resmî doğrulama servisini içermez. Onaylı kurum bağlantısı tarafından işletilen adaptör, resmî doğrulama başarılı olduğunda yerel `citizenIdentityFlows` kaydını günceller. Adaptör, yönlendirmedeki `state` değerinin SHA-256 özetiyle süresi geçmemiş `pending` kaydı bulur ve doğrulanan vatandaş için `status: "verified"`, `provider: "edevlet"`, `turkishCitizen: true`, benzersiz ve opak `subject` ile `identityKey` alanlarını yazar. `identityKey`, kimlik numarasının HMAC-SHA-256 özetidir. HMAC anahtarı, yapılandırılmış ana anahtardan HKDF-SHA-256 ile `butce-senin-ankara-citizen-v1` tuzu ve `identity-match` bağlam etiketi kullanılarak türetilir. Adaptör kullanıcıyı aynı platformdaki akışın `returnPath` adresine döndürür.

## Yetkili erişimi

Ortak giriş http://localhost:3000/giris adresindedir. Yetkililer kendi panel adreslerini açarak veya http://localhost:3000/yetkili bağlantısını kullanarak aynı giriş ekranına ulaşır. İlk Süper Admin hesabını proje klasöründe tanımlayın. Komut parolayı ekrana veya komut geçmişine yazmadan ister.

```powershell
node staff.js add sistem-yonetici superadmin
node staff.js add yonetici admin
node staff.js add kurul review
node staff.js add koordinasyon district Mamak
node staff.js mfa yonetici
node staff.js revoke kurul
```

Süper Admin, yetkili ekranından ABB Yönetici, Teknik Kurul ve İlçe Koordinatörü hesaplarını oluşturabilir ve kapsamlarını güncelleyebilir. Süper Admin hesaplarını yerel operatör tanımlar. İlçe Koordinatörü için Ankara’nın 25 ilçesinden biri zorunludur. Önceki sürümde yalnızca il atanmış hesaplara Süper Admin ekranından ilçe atanmalıdır.

Süper Admin ve ABB Yönetici hesapları parola ve doğrulama uygulamasından üretilen altı haneli TOTP koduyla giriş yapar. Hesap oluşturulduğunda görüntülenen kurulum anahtarını doğrulama uygulamasına elle girin. Mevcut yönetim hesabına TOTP tanımlamak veya anahtarı yenilemek için `node staff.js mfa <kullanıcı>` çalıştırın. Şifreli TOTP kayıtları için sunucu ve komut satırı aynı 32 baytlık onaltılık `BSA_MFA_KEY` değerini kullanır. Değişken ayarlanmadığında ilk kurulumda proje klasöründe yok sayılan `.bsa-mfa-key` oluşturulur. Bu anahtarın yedeğini veritabanı yedeğinden ayrı koruyun.

Rol veya kapsam değişikliği ve hesabın kapatılması mevcut oturumları geçersiz kılar. Sunucu yalnızca yerel bağlantı dinler.

| Rol | Sunucunun uyguladığı kapsam |
|---|---|
| Süper Admin | Kullanıcılar, rol ve görev atamaları, platform işlem geçmişi |
| ABB Yönetici | Ankara’nın 25 ilçesinde ön inceleme, proje ataması, oylama dönemi, bütçe ve yatırım |
| İlçe Koordinatörü | Atandığı ilçede kayıt görüntüleme, koordinasyon ve ön değerlendirme |
| Teknik Kurul | Atandığı projelerde puan ve gerekçeli teknik karar |
| Vatandaş | Kendi başvuruları, pusulası, profil ve proje bildirimleri |
| Misafir | Proje kataloğu, toplu oy sayıları ve açık bütçe |

Yönetim ekranındaki Yetki Matrisi etkin MVP kapsamına göre 15 RBAC kodunu gösterir. ABB Yönetici ön inceleme yapabilir ve gerekçeli revizyon isteyebilir. Teknik uygunluk kararı atanan Teknik Kurul hesabına aittir. Yetkili hesabı oy kullanamaz. Ayrı bir doğrulanmış vatandaş hesabının katılım hakkı kendi pusulasına aittir.

## Tek alan adı ve yönlendirme

| Alan | Başlangıç adresi |
|---|---|
| Ana site | `/` |
| Projeler ve açık bütçe | `/projeler` · `/acik-butce` |
| Giriş ve kayıt | `/giris` · `/kayit` |
| Vatandaş | `/vatandas/dashboard` |
| ABB Yönetici | `/yonetim/dashboard` |
| İlçe Koordinatörü | `/ilce/dashboard` |
| Teknik Kurul | `/kurul/dashboard` |
| Süper Admin | `/admin/dashboard` |
| Ankara ilçeleri | `/ilceler` · `/ilceler/cankaya/projeler` |
| Merkezi API | `/api/v1` |

Sayfa envanteri `routes.js` içinde tutulur. Doğrudan panel bağlantısında sunucu oturumu ve rolü kontrol eder. `next` yalnızca tanımlı ve hesap rolüne uygun yerel panel yollarını kabul eder. Korunan API işlemleri ayrıca proje ve ilçe kapsamını denetler.

Başvuru beş adımdır ve son adımda taslak olarak saklanabilir. Vatandaş hesabı Türkiye saatiyle bir takvim yılında en fazla 5 proje gönderebilir. Taslaklar gönderildiğinde kotadan düşer. Mevcut projeye yapılan revizyon aynı başvuru sayılır. Her oylama döneminde hesap başına 5 oy kredisi vardır. Her farklı proje 1 kredi kullanır ve pusula seçim bütçesi sınırına tabidir. Dosya ekleme sonraki modüle ayrıldı. İlçe alt sayfaları aynı şablonu ve kamuya açık proje kayıtlarını kullanır. Oylama yönetim tarafından kapatıldıktan sonra sonuçları ayrıca yayımlamak gerekir. API, yayımdan önce oy toplamlarını yönetim ön izlemesi kapsamında gösterir.

API yazma istekleri geçerli oturum, aynı kaynak ve güncel kayıt sürümü gerektirir. İstek gövdesi `{ "revision": ..., "data": {...} }` biçimindedir. Sürümü öğrenmek için `GET /api/v1/state` kullanılabilir. `BSA_MAINTENANCE=1` platformu bakım sayfasına, `BSA_APPLICATIONS_CLOSED=1` başvuruları kapalı dönem sayfasına yönlendirir.

Kurum yönetimi, entegrasyon, yedekleme ve harita gibi planlanan modüllerin panel bağlantıları ayrıldı. Kurumsal roller sonraki sürümde açılır. Mevcut site tek yerel adres ve MongoDB ile çalışır.

## İş akışı

1. Kimliği doğrulanmış vatandaş hesabından il, ilçe ve mahalle belirterek proje oluşturun.
2. İlçe Koordinatörü sorumlu olduğu ilçede ön değerlendirme ve koordinasyon notu girer.
3. Süper Admin veya kapsamı dâhilinde ABB Yönetici, projeyi Teknik Kurul hesabına atar. Atanan hesap puan ve gerekçeli karar verir. Revizyon istenirse başvuru sahibi metni düzenleyebilir.
4. Yönetici bütçe tavanını ve pusula seçim sınırını kaydedip oylamayı açar.
5. Vatandaş Ankara bütçe programındaki uygun projeleri sepete ekleyip pusulasını onaylar. Dönem içinde her doğrulanmış hesap bir pusula onaylayabilir.
6. Yönetici oylamayı kapatır, bütçe önerisini oluşturur ve yerel onayı kaydeder.
7. Uygulama yönetiminde ilerleme ve harcama girin. Açık bütçe ekranından kayıtları inceleyebilir ve CSV olarak indirebilirsiniz.

## Teknik kapsam ve sınırlar
- Mobil uyumlu HTML, CSS ve JavaScript arayüzü, Node.js API’si ve yerel MongoDB.
- 81 il, Ankara için ilçe seçenekleri, 10 tema, sıralama ve yatırım kayıtlarının CSV aktarımı.
- Bütçe ve seçim sınırı kullanıcı tarafından girilir. Sıralama önce oy sayısına (azalan), eşitlikte maliyete (artan), ardından proje kimliğine bakar. Sıfır oy alan projeler dahil edilmez.
- Resmî e-Devlet ve belediye entegrasyonu beklemededir. Mevcut MongoDB veri düzeni yerel kullanım ve doğrulama içindir. Uygulama işlem kayıtlarına ekleme yapar. Veritabanı yöneticisinden bağımsız değiştirilemez saklama ve düzenli yedekleme üretim altyapısı gerektirir.

## Sonraki aşamalar — öneri
| Aşama | Dönem | Kapsam |
|---|---|---|
| MVP | 2027 ilk 3 ay | Kullanıcı araştırması, prototip ve erişilebilirlik testleri |
| Pilot | 2027 | Çankaya, Keçiören, Mamak, Polatlı, Nallıhan; 5 ilçe, kontrollü saha testi |
| V2 | 2028–2029 | 25 ilçe, mahalle atlası, mobil erişim, muhtarlık noktaları, açık veri |
| V3 | 2030–2035 | CBS, ihtiyaç endeksi, bütçe simülasyonu, yatırım yönetimi |
| V4 | 2036–2050 | Ankara dijital ikizi, senaryo ve etki analizleri, şeffaf katılım ekosistemi |

RBAC genişleme sırası: Kurumsal pilotta Muhtar, Denetçi, Kent Konseyi ve Kurumsal Paydaş panelleri. Ankara 25 aşamasında EGO, ASKİ, mali hizmetler ve yatırım birimi uzmanlıkları. Smart Budget aşamasında analist, CBS uzmanı ve araştırmacı rolleri.

Önerilen üretim mimarisi: Next.js ve TypeScript, NestJS ve REST API, PostgreSQL/PostGIS, Auth.js veya Keycloak, Leaflet, merkezi denetim kaydı ve Docker. e-Devlet ve Başkent Mobil entegrasyonları için kurumsal yetki ve iş birliği gerekir.

## İlham kaynakları
- Eskişehir Büyükşehir Belediyesi Bi'Fikirle: https://bifikirle.eskisehir.bel.tr/
- İstanbul Büyükşehir Belediyesi Bütçe Senin: https://butcesenin.istanbul/

Prototip kendi kaynak koduna sahiptir. Üst başlıkta kullanıcı tarafından sağlanan logo görseli kullanılır.
