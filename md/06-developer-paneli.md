# Developer Paneli

Sol menüde **Geliştirici → Güvenlik** sekmesi yalnız `developer` rolüne görünür.
(`admin` ve `user` erişemez.)

## Lisans Özeti

Üstteki kartlar `/api/admin/license-summary` verisini gösterir:

- **Toplam Lisans** — tüm USB anahtarları
- **Aktif** — `is_active = true`
- **Pasif** — `is_active = false`
- **Süresi Dolmuş** — `expires_at < now`

## IP Engelleme

- **Engelle:** IP, opsiyonel sebep ve opsiyonel bitiş tarihi girilir. Bitiş boşsa
  ban **kalıcıdır**. (`POST /api/admin/banned-ips`)
- **Liste:** Aktif/süresi dolmuş durum rozetiyle gösterilir. (`GET /api/admin/banned-ips`)
- **Kaldır:** Satırdaki çöp kutusu butonu. (`DELETE /api/admin/banned-ips/:id`)

Ban anında cache yenilenir; banlı IP tüm endpoint'lerde **403** alır.

## Güvenlik Logları

`/api/admin/security-logs` — seviye filtresi: **SECURITY** (varsayılan), **Tümü**, **INFO**.
Başarısız girişler, kilitlenmeler, yetkisiz erişimler, ban olayları ve HWID uyuşmazlıkları
zaman/seviye/mesaj/kullanıcı sütunlarıyla listelenir.

## İlgili Endpoint'ler

| Metot | Yol | Yetki |
|-------|-----|-------|
| GET | `/api/admin/banned-ips` | developer |
| POST | `/api/admin/banned-ips` | developer |
| DELETE | `/api/admin/banned-ips/:id` | developer |
| GET | `/api/admin/security-logs?level=` | developer |
| GET | `/api/admin/license-summary` | developer |

> Lisans (USB anahtarı) ekleme/düzenleme/silme **Lisanslar** sekmesinde (admin+developer)
> yapılır; bu sekme sadece özet ve güvenlik yönetimidir.
