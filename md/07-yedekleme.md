# Yedekleme & Geri Yükleme

Yedekler `backend/data/backups/` altında gzip'li JSON (`*.json.gz`) olarak tutulur.
Her yedeğin yanında bir `*.sha256` sidecar dosyası bütünlük kontrolü için saklanır.

## Yedek Alma

- **Manuel:** Panel → **Yedekleme** sekmesi → *Yedek Oluştur*. (`POST /api/backup/create`)
- **Otomatik:** Zamanlanmış görev (varsayılan günlük). Ayarlar **Yedekleme** sekmesinden
  yönetilir. (`/api/backup/settings`)

Yedek; kullanıcılar, teknisyenler, USB anahtarları, test oturumları, donanım envanteri,
loglar ve ISO kayıtlarını içerir.

## Bütünlük (sha256)

- Yedek oluşturulurken dosyanın sha256 özeti hesaplanır ve sidecar'a yazılır.
- **Liste** ekranında her yedeğin altında bütünlük rozeti görünür:
  - **Bütünlük OK** — sha256 eşleşti.
  - **Bozuk** — sha256 uyuşmuyor (dosya değişmiş/bozulmuş).
  - **Bilinmiyor** — checksum kaydı yok (eski yedek).
- **Geri yükleme** öncesi checksum doğrulanır; **uyuşmazsa işlem reddedilir** ve olay
  SECURITY log'una yazılır.

## Geri Yükleme

- **Mevcut yedekten:** Liste satırındaki geri-yükle butonu. (`POST /api/backup/restore`)
- **Dosya yükleyerek:** *Yedek Yükle* ile dışarıdan `.json`/`.json.gz` yükleyip geri
  yükleme. (`POST /api/backup/upload-restore`)

> Geri yükleme `upsert` ile çalışır; `admin`/`developer` çekirdek hesaplarının parolaları
> korunur (yedekten ezilmez).

## İndirme & Silme

- **İndir:** `GET /api/backup/download/:filename` (Bearer veya `?token=`).
- **Sil:** `DELETE /api/backup/:filename` — sidecar `.sha256` de birlikte silinir.

## Komut Satırından (sunucuda)

```bash
ls -lh backend/data/backups/
# bütünlük manuel doğrulama
cd backend/data/backups && sha256sum -c database-backup-XXXX.json.gz.sha256
```
