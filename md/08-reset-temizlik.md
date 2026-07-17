# Reset & Temizlik Referansı

Hangi dosya/klasörlerin **güvenle silinebileceği** (yeniden üretilir) ve hangilerinin
**kritik** (silinirse veri kaybı) olduğu. Çalıştırma komutları için
[Operasyon Rehberi §5](00-operasyon-rehberi.md#5-reset--temizlik).

## Güvenle Silinebilir (yeniden üretilir)

| Yol | Ne işe yarar | Nasıl geri gelir |
|-----|--------------|------------------|
| `backend/node_modules/` | NPM bağımlılıkları | `docker compose build` / `npm install` |
| `backend/package-lock.json` | Kilit dosyası | `npm install` yeniden üretir |
| `output/*.iso` | Yüklenen ISO dosyaları | Tekrar yüklenir (DB kaydı kalırsa `status: missing` olur) |
| `backend/data/analysis/` | Geçici AI analiz çıktıları | Çalışınca yeniden oluşur |
| `backend/data/live_logs/` | Canlı log dosyaları | Client tekrar gönderince oluşur |
| `client/.venv/` | Python sanal ortamı | `pip install -r requirements.txt` |
| `client/dist/`, `client/build/`, `*/pyarmor_runtime_*` | Obfuscation/paketleme çıktıları | Build tekrar üretir (bkz. [09](09-kod-sifreleme-obfuscation.md)) |
| `frontend/dist/` (varsa) | Obfuscate edilmiş frontend | Build tekrar üretir |
| `**/__pycache__/`, `*.pyc` | Python bytecode cache | Otomatik oluşur |
| Docker volume `db_data` | DB veri volume'u | `down -v` siler → `prisma db push` + seed yeniden kurar (VERİ GİDER) |

## Kritik — SİLME (silinirse kalıcı kayıp)

| Yol | Neden kritik |
|-----|--------------|
| `.env` | Tüm sırlar (DB şifresi, `JWT_SECRET`, `LICENSE_SECRET`). Kaybolursa parolalar/lisans token'ları geçersiz olur. |
| `backend/prisma/schema.prisma` | Veritabanı şema kaynağı. |
| `backend/data/backups/*.json.gz` + `*.sha256` | Veritabanı yedekleri ve bütünlük imzaları. |
| `backend/src/`, `frontend/`, `client/` kaynak kodu | Uygulamanın kendisi. |
| Docker volume `db_data` (aktif veri) | Canlı veritabanı; sadece bilinçli sıfırlamada `-v` ile silin. |

## `.gitignore` Önerisi

Aşağıdakiler versiyon kontrolüne **girmemeli** (yeniden üretilebilir veya gizli):

```gitignore
# Bağımlılıklar
backend/node_modules/
client/.venv/

# Sırlar
.env

# Üretilen / geçici
output/*.iso
backend/data/backups/
backend/data/analysis/
backend/data/live_logs/
frontend/dist/
client/dist/
**/__pycache__/
*.pyc

# Obfuscation çıktıları
**/pyarmor_runtime_*/
client/.pyarmor/
```

## Temizlik Senaryoları

- **Disk doldu, ISO'ları temizle:** `output/*.iso` sil (DB kaydı kalır, dosya
  bulunamazsa ISO `missing` görünür; kayıt da gereksizse panelden sil).
- **Eski yedekleri temizle:** `backend/data/backups/` içindeki eski `*.json.gz` ve
  eşlenik `*.sha256` dosyalarını birlikte silin (panelden silmek ikisini de temizler).
- **Bağımlılık bozuldu:** [Operasyon Rehberi §5.3](00-operasyon-rehberi.md#5-reset--temizlik)
  (node_modules + package-lock sil, `--no-cache` build).
- **Sıfırdan kurulum testi:** [§5.4 Nükleer reset](00-operasyon-rehberi.md#5-reset--temizlik).

> Reset öncesi mutlaka **panel → Yedekleme → Yedek Oluştur** ile DB yedeği alın.
> Bütünlük (sha256) sayesinde geri yükleme öncesi dosya doğrulanır
> (bkz. [Yedekleme](07-yedekleme.md)).
