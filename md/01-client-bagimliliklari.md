# Client Bağımlılıkları

ISO/USB üzerinde çalışan Python tabanlı tanılama istemcisi (Textual TUI).
Bu dosyadaki listeler **koddaki gerçek kullanımdan** çıkarılmıştır.

İki tür bağımlılık var:
1. **Pip paketleri** — `pip install` ile kurulur.
2. **Sistem paketleri (apt)** — Linux'a doğrudan kurulan komut satırı araçları.
   İstemci bu araçları `subprocess` ile çağırır; eksikse ilgili test/envanter çalışmaz.

---

## 1) Python Sürümü

- **Python 3.10+** (önerilen 3.10 / 3.11).
  Kod `dict | None`, `list[dict]` gibi 3.10+ tip sözdizimi kullanıyor.

---

## 2) Pip Paketleri

Kurulum:

```bash
pip install -r client/requirements.txt
```

### Gerçekten kullanılanlar (zorunlu)

| Paket | Nerede kullanılıyor |
|-------|---------------------|
| `textual==0.60.1` | TUI arayüzün tamamı (`main.py`) |
| `aiohttp==3.9.5` | Sunucuya HTTP (heartbeat, envanter, lisans, log) |
| `websockets==12.0` | Telemetri WebSocket akışı (`network.py`) |

### Kaldırılan (eski) bağımlılıklar

> Bunlar kodda hiç `import` edilmiyordu (refactor sonrası gereksiz kalmıştı) ve
> `requirements.txt`'ten **temizlendi**. Bilgi amaçlı not:

- `psutil` — donanım metrikleri artık doğrudan `/sys`'ten okunuyor.
- `PyJWT` — lisans token doğrulaması stdlib `hmac` ile yapılıyor, jwt'ye gerek yok.
- `python-dotenv` — ortam değişkenleri `os.environ` ile okunuyor.

### Standart kütüphane (kurulum gerekmez)

`asyncio`, `os`, `sys`, `json`, `re`, `time`, `glob`, `hmac`, `hashlib`, `base64`,
`subprocess`, `shutil`, `logging`, `datetime`, `pathlib`, `typing`, `dataclasses`.

---

## 3) Sistem Paketleri (apt)

İstemci aşağıdaki komut satırı araçlarını çalıştırır. ISO'ya bunların kurulu olması gerekir.

### Tek komutla hepsi (Debian/Ubuntu tabanlı ISO)

```bash
sudo apt-get update && sudo apt-get install -y \
  python3 python3-pip python3-venv sudo \
  util-linux pciutils usbutils dmidecode smartmontools nvme-cli \
  iproute2 ethtool mesa-utils vulkan-tools lm-sensors \
  stress-ng memtester mbw sysbench fio glmark2-drm clinfo mesa-opencl-icd \
  ffmpeg p7zip-full ntfs-3g
```

### Ne, ne işe yarıyor

**Donanım envanteri (`hw_inventory.py`)**

| Araç | apt paketi | Amaç |
|------|-----------|------|
| `lscpu`, `lsblk`, `mount`, `umount` | `util-linux` | CPU/disk bilgisi, bölüm bağlama |
| `dmidecode` | `dmidecode` | RAM/anakart/BIOS/seri no (USB kimliği de buradan) |
| `lspci` | `pciutils` | PCI cihaz listesi |
| `lsusb` | `usbutils` | USB cihaz listesi |
| `smartctl` | `smartmontools` | Disk SMART sağlığı |
| `nvme` | `nvme-cli` | NVMe disk listesi |
| `ip` | `iproute2` | Ağ arayüzleri |
| `ethtool` | `ethtool` | NIC detayları |
| `glxinfo` | `mesa-utils` | OpenGL/GPU bilgisi |
| `vulkaninfo` | `vulkan-tools` | Vulkan/GPU bilgisi |

> Sensörler (sıcaklık/fan/voltaj) doğrudan `/sys/class/hwmon`'dan okunur; `lm-sensors`
> şart değildir ama `sensors-detect` ile kalibrasyon için önerilir.

**Stres/performans testleri (`tests/`)**

| Araç | apt paketi | Hangi testler |
|------|-----------|---------------|
| `stress-ng` | `stress-ng` | CPU, RAM (rw/cache), PSU, sistem, oyun profilleri |
| `memtester` | `memtester` | RAM hücre taraması |
| `mbw` | `mbw` | RAM bant genişliği |
| `sysbench` | `sysbench` | RAM gecikme, sistem benchmark |
| `fio` | `fio` | Disk sıralı/rastgele/IOPS/dayanıklılık |
| `smartctl` | `smartmontools` | Disk bad-sector / endurance |
| `glmark2-drm` | `glmark2-drm` | GPU 3D/shader/raster (X11'siz, doğrudan DRM/KMS) |
| `clinfo` | `clinfo` + `mesa-opencl-icd` | GPU VRAM/compute (OpenCL) |
| `ffmpeg` | `ffmpeg` | Render/encode testi |
| `7z` | `p7zip-full` | Sıkıştırma testi |

**Windows kanıt toplama (`windows_harvester.py`)**

| Araç | apt paketi | Amaç |
|------|-----------|------|
| `mount -t ntfs-3g` | `ntfs-3g` | Windows bölümünü salt-okunur bağlama |
| `sudo` | `sudo` | mount/remount yetkisi |
| `evtx_dump` | (opsiyonel, apt'te yok) | Windows olay loglarını parse — kuruluysa kullanılır, yoksa atlanır |

> `evtx_dump` bir Rust aracıdır (`cargo install evtx` veya hazır binary). Olmazsa
> sistem çalışır, sadece Windows event-log analizi devre dışı kalır.

---

## 4) Yapılandırma — Ortam Değişkenleri

İstemci iki ayarı **ortam değişkeninden** okur. Bunları, ISO'yu **hazırlarken**
(imaja paketleri kurup ayarları girerken) tanımlarsınız — kod derlemek gerekmez,
sadece bu değerleri sisteme yazmanız yeterli.

| Değişken | Ne işe yarar | Varsayılan |
|----------|--------------|------------|
| `DIAGNOSTIC_API_URL` | İstemcinin bağlanacağı sunucu adresi | `http://localhost:8000` |
| `DIAGNOSTIC_LICENSE_SECRET` | Lisans doğrulama için sunucuyla **ortak gizli anahtar** | `diagnostic-os-secret-key-2024` |

### `DIAGNOSTIC_API_URL` nedir?

İstemcinin heartbeat/lisans/envanter isteklerini göndereceği adres. Production'da
API domaininiz:

```
DIAGNOSTIC_API_URL=https://diagnosticosapi.shinithdev.xyz
```

### `DIAGNOSTIC_LICENSE_SECRET` nedir? (kafa karışıklığını giderelim)

Lisans doğrulandığında sunucu, **imzalı bir bilet (token)** döndürür. İstemci, internet
gidip gelse bile bu biletin gerçekten sizin sunucunuzdan geldiğini anlamak için onu
**doğrular**. Bu doğrulama, sunucu ile istemcinin **aynı gizli parolayı** bilmesiyle olur.

- Bu parola sunucuda `.env` içindeki **`LICENSE_SECRET`** değeridir.
- İstemcide ise **`DIAGNOSTIC_LICENSE_SECRET`** olarak verilir.
- **İkisi birebir aynı olmalı.** Aynı değilse istemci bileti "sahte" sayar ve
  çevrimdışı moda düşer (sistem bozulmaz, sadece online doğrulama geçmez).
- Gizli kalmalı; uzun ve rastgele olsun (örn. `openssl rand -hex 32`).

> Kısacası: `LICENSE_SECRET` (sunucu) = `DIAGNOSTIC_LICENSE_SECRET` (istemci).
> İkisi bir parolanın iki ucu gibidir.

### ISO hazırlarken (örnek)

İmaj içinde, istemci açılmadan önce bu iki satır ortama yazılmalı (örn. `run.sh`
başında veya `/etc/environment`):

```bash
export DIAGNOSTIC_API_URL=https://diagnosticosapi.shinithdev.xyz
export DIAGNOSTIC_LICENSE_SECRET=<sunucudaki LICENSE_SECRET ile AYNI değer>
```

> Not: Bu değerleri koda gömmek istersen, [Kod Şifreleme/Obfuscation](09-kod-sifreleme-obfuscation.md)
> rehberindeki PyArmor `--mix-str` ile string olarak görünmemelerini sağlayabilirsin.

> `DIAGNOSTIC_API_URL` ve `DIAGNOSTIC_LICENSE_SECRET` **tüm USB'lerde aynıdır** (ISO'ya
> bir kez gömülür). Lisans anahtarı ise **her USB'de farklıdır** → aşağıya bakın.

---

## 5) Lisans Sistemi — Anahtar & HWID (her USB farklı)

İstemci açılışta **kimse bir şey girmeden** lisansı otomatik doğrular. Akış:

1. İstemci, **lisans anahtarını** okur (öncelik sırası):
   - `DIAGNOSTIC_LICENSE_KEY` ortam değişkeni, **veya**
   - USB üzerindeki **`license.key`** dosyası (önerilen — her USB'ye özel)
   - hiçbiri yoksa donanım UUID'sine düşer (önerilmez).
2. **HWID**: USB'nin yazılabilir alanında saklanan kalıcı `.device_id` dosyasıdır.
   USB hangi bilgisayara takılırsa takılsın **sabit kalır** (taşınabilir lisans).
3. İstemci `{ key, hwid }` ile sunucuya gider (`/api/licenses/validate`):
   - Anahtar geçerli → ilk kullanımda HWID o USB'ye **otomatik kilitlenir**, lisans aktif olur.
   - Anahtar başka HWID'ye kilitliyse → reddedilir.
   - Süre dolmuş / iptal → kendini imha.
   - Sunucuya ulaşılamazsa → çevrimdışı grace modu.

### Birden fazla USB nasıl yönetilir?

- **ISO imajı tektir** (içinde anahtar yoktur, herkes için aynı).
- **Her USB için ayrı:** panelden bir lisans oluştur → çıkan anahtarı o USB'deki
  `license.key` dosyasına yaz. 100 USB = 100 farklı `license.key` = 100 farklı lisans.

### Adım adım (bir USB hazırlama)

```bash
# 1) ISO'yu USB'ye yaz (genel imaj — tüm USB'ler için aynı)
# 2) Panelde Lisanslar → Lisans Ekle → anahtar al (örn. DIAG-2026-001)
# 3) O anahtarı USB'nin kalıcı log dizinine license.key olarak yaz:
echo "DIAG-2026-001" > /cdrom/license.key      # veya tespit edilen USB yazılabilir dizini
```

İlk açılışta HWID otomatik üretilip o USB'ye kilitlenir. Başka bilgisayara takılınca
aynı `license.key` + aynı `.device_id` ile tekrar doğrulanır. USB'yi başka bir lisansa
taşımak istersen panelden **HWID Reset** yapıp `license.key`'i değiştirmen yeterli.
