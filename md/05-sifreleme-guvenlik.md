# Şifreleme & Güvenlik

## Parola Saklama

Kullanıcı parolaları `sha256(parola + JWT_SECRET)` ile hash'lenir (`hashPassword`).
Düz parola saklanmaz. `JWT_SECRET` değişirse mevcut hash'ler geçersiz olur.

## Oturum Token'ları (JWT)

- Panel girişinde `jwt.sign({ id, username, role }, JWT_SECRET, { expiresIn: '24h' })`.
- `authenticateToken` middleware her korumalı endpoint'te doğrular.
- Roller: `developer` > `admin` > `user` (`requireDeveloper`, `requireAdmin`).

## Lisans Token (Offline, HMAC)

`/api/licenses/validate` başarılı yanıtta sunucu-imzalı token döner:

```
token = base64url(payloadJSON) + "." + HMAC_SHA256(body, LICENSE_SECRET)
payload = { key, hwid, issued_at, expires_at }
```

- **HWID kilidi:** USB'ye kayıtlı `hwid` varsa farklı donanımdan gelen istek reddedilir
  (`action: DESTROY`). İlk doğrulamada hwid kilitlenir.
- **Süre:** `expires_at` geçmişse `DESTROY`.
- **İmza:** Client `DIAGNOSTIC_LICENSE_SECRET` ile imzayı doğrular; geçersizse yanıta
  güvenmez (çevrimdışı kalır).

## Saat Manipülasyonu Koruması

Client, son onaylı sunucu zamanını USB'ye yazar (`.license_state.json`). Açılışta yerel
saat, kayıtlı sunucu zamanının (1 gün tolerans) gerisindeyse manipülasyon kabul edilir;
çevrimiçi doğrulama zorunlu olur, sunucuya erişilemezse offline grace **reddedilir**.
İlgili kod: `client/self_destruct.py`, `client/network.py`, `client/main.py`.

## Login Brute-Force Koruması

`backend/src/security.js` — `createLoginGuard`:

| Env | Açıklama | Varsayılan |
|-----|----------|------------|
| `LOGIN_MAX_ATTEMPTS` | (ip+kullanıcı) için izinli başarısız deneme | 5 |
| `LOGIN_MAX_ATTEMPTS_IP` | IP başına izinli başarısız deneme | 20 |
| `LOGIN_WINDOW_MS` | Kilit/sayaç penceresi (ms) | 900000 (15 dk) |

Eşik aşılınca HTTP **429** + `Retry-After`. Sayaçlar **Redis varsa Redis'te**
(`REDIS_URL`), yoksa in-memory tutulur. Başarılı girişte sayaç sıfırlanır.

## IP Ban Sistemi

- Prisma `BannedIp` modeli: `ip` (unique), `reason`, `created_by`, `created_at`, `expires_at?`.
- Tüm isteklerde middleware banlı IP'yi **403** ile reddeder. Banlar bellekte cache'lenir,
  periyodik (60 sn) + mutasyonlarda yenilenir.
- Yönetim: developer panel **Güvenlik** sekmesi (bkz. [06](06-developer-paneli.md)).

## HTTP Güvenlik Header'ları

`helmet` aktif (CSP, CDN/inline stilleri bozmamak için kapalı). `X-Content-Type-Options`,
`X-Frame-Options`, `Referrer-Policy`, HSTS vb. devrede.

## CORS

`ALLOWED_ORIGINS` (virgülle ayrılmış) whitelist. Origin başlığı olmayan istekler
(client TUI, curl) geçer; tarayıcı origin'leri listede olmalıdır.

## Güvenlik Loglama

Başarısız login, login kilidi, yetkisiz erişim (403), banlı IP denemesi, HWID uyuşmazlığı
ve yedek bütünlük hatası `Log` tablosuna **SECURITY** seviyesiyle yazılır.

## Üretim Kontrol Listesi

- [ ] `JWT_SECRET` ve `LICENSE_SECRET` 32+ rastgele karakter, birbirinden farklı.
- [ ] Varsayılan `admin/admin`, `developer/developer` parolaları değiştirildi.
- [ ] `ALLOWED_ORIGINS` sadece gerçek domainleri içeriyor.
- [ ] DB/Redis portları dışarı kapalı (UFW + compose localhost bind).
- [ ] Cloudflare SSL **Full (strict)**.
