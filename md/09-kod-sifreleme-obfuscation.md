# Kod Şifreleme & Obfuscation

Amaç: USB/ISO'daki **Python istemci kodunu** ve tarayıcıya servis edilen
**frontend `app.js`** dosyasını, sistemi bozmadan, üçüncü kişilerin okuyup
anlamasını/zafiyet aramasını zorlaştıracak şekilde gizlemek.

> ⚠️ **Altın kural:** Obfuscation = caydırıcılık, mutlak güvenlik değil. Gerçek sırlar
> (DB şifresi, tam `JWT_SECRET`) **asla** client/frontend'e konmaz; backend'de kalır.
> İstemci/tarayıcı kodu en kötü ihtimalle çözülebilir; bu yüzden kritik yetki kontrolleri
> her zaman backend'de yapılır (bu projede öyle).

---

## A) Python İstemci (client/) — PyArmor

PyArmor, Python script'lerini bytecode düzeyinde şifreler; çıktı **normal `python` ile
çalışır**, kaynak okunamaz. Cihaza kilitleme ve süre sınırı da ekleyebilir.

### A.1 Kurulum (build makinesinde, Python 3.10/3.11)

```bash
pip install pyarmor
pyarmor --version    # 9.x beklenir
```

### A.2 Temel obfuscation (tüm client paketi)

`client/` klasörünü `dist/` altına şifreli üret:

```bash
# Proje kökünde
pyarmor gen -O dist -r client/
# Çıktı: dist/client/*.py (şifreli) + dist/client/pyarmor_runtime_xxx/
```

- `-O dist` : çıktı klasörü
- `-r` : alt modülleri de tara (recursive)
- Üretilen `pyarmor_runtime_*` paketi **mutlaka client ile birlikte** ISO'ya kopyalanır;
  bu paket olmadan şifreli kod çalışmaz.

### A.3 Sağlamlaştırılmış mod (önerilen — production)

```bash
pyarmor gen -O dist -r \
  --mix-str \           # string literal'leri de gizle (URL/anahtar isimleri görünmez)
  --assert-call \       # fonksiyonların kurcalanmadığını doğrula
  --private \           # modül isimlerini dışarı kapat
  client/
```

Cihaza kilitleme (USB'nin MAC adresine) + süre sınırı isterseniz:

```bash
pyarmor gen -O dist -r -b "AA:BB:CC:DD:EE:FF" -e 365 client/
# -b : Ethernet/MAC bağla   -e 365 : 365 gün sonra dolar
```

> Bu projede lisans/süre kontrolü zaten sunucu-imzalı token + HWID ile yapılıyor
> (bkz. [Şifreleme & Güvenlik](05-sifreleme-guvenlik.md)). PyArmor'un `-b/-e` opsiyonları
> **ek** bir katman; istemciye gömdüğünüz `DIAGNOSTIC_LICENSE_SECRET`'i de `--mix-str` gizler.

### A.4 ISO'ya gömme

`run.sh` (boot başlatıcı) artık şifreli kodu işaret etmeli:

```bash
# Eski:   python3 /opt/diagnostic-os/main.py
# Yeni:   python3 /opt/diagnostic-os/dist/client/main.py
```

`dist/client/` içeriğinin tamamı (`*.py` + `pyarmor_runtime_*`) ISO'ya kopyalanır.

### A.5 Bozmamak için kurallar

- **Sadece kendi kodunuzu** obfuscate edin: `textual`, `aiohttp`, `psutil` gibi pip
  paketlerini DOKUNMAYIN (zaten `dist/`'e girmezler).
- `requirements.txt` aynen ISO'ya kurulur; şifreleme bağımlılıkları etkilemez.
- Çalışacak Python sürümü, obfuscate ederken kullandığınız sürümle uyumlu olmalı
  (3.10 ile üretip 3.10/3.11'de çalıştırın).
- `--restrict` gibi agresif modlar dinamik import/`exec` kullanan kodu bozabilir; bu
  projede gerek yok, yukarıdaki set yeterli.
- Test: `python dist/client/main.py` build makinesinde bir kez çalışmalı.

### A.6 Alternatif (zayıf): bytecode

Hızlı ama kolay çözülür — sadece kaynak `.py`'yi gizler:

```bash
python -m compileall client/        # *.pyc üretir
# .py dosyalarını ISO'dan çıkarıp __pycache__/*.pyc bırakın
```

PyArmor'a göre çok daha zayıftır; ciddi koruma için PyArmor kullanın.

---

## B) Frontend `app.js` — javascript-obfuscator

`frontend/app.js` express.static ile herkese açık servis edilir; kaynağı tarayıcıdan
okunabilir. Obfuscation, endpoint adlarını/akışı gizleyerek analizi zorlaştırır.

### B.1 Kurulum

```bash
npm install --save-dev javascript-obfuscator
```

### B.2 Dengeli obfuscation (performansı bozmadan)

```bash
npx javascript-obfuscator frontend/app.js \
  --output frontend/dist/app.js \
  --compact true \
  --string-array true \
  --string-array-encoding base64 \
  --string-array-threshold 0.75 \
  --identifier-names-generator hexadecimal \
  --rename-globals false \
  --self-defending true
```

> `controlFlowFlattening` ve `debugProtection` çok güçlüdür ama dosyayı **yavaşlatır/şişirir**.
> Tarayıcı uygulaması için yukarıdaki ayar denge noktasıdır. `rename-globals false`,
> `window.API_BASE`/global fonksiyon adlarını korur (HTML'deki `onclick` handler'ları
> bozulmasın diye **önemli**).

### B.3 inline `onclick` uyumu (KRİTİK)

`index.html` içinde `onclick="loadBannedIps()"`, `onclick="switchTab('users')"` gibi
**global isimle** çağrılan fonksiyonlar var. Obfuscation bu global isimleri yeniden
adlandırırsa butonlar çalışmaz. Bu yüzden:

- `--rename-globals false` (yukarıda) zorunludur, **veya**
- bu fonksiyonları açıkça `window.loadBannedIps = ...` ile expose edip
  `--reserved-names` ile koruyun:

```bash
  --reserved-names "^(switchTab|loadBannedIps|banIp|unbanIp|loadSecurityLogs|downloadBackup|restoreBackup|deleteBackup)$"
```

Obfuscate sonrası **tüm sekmeleri ve butonları** bir kez test edin.

### B.4 Servis etme

Express, `frontend/` klasörünü statik sunuyor. İki yaklaşım:

1. **Yerinde değişim (prod):** `app.js`'in orijinalini sakla, prod imajında obfuscate
   edilmiş sürümle değiştir. `index.html` `app.js`'i çağırmaya devam eder.
2. **Ayrı dist:** `frontend/dist/app.js` üret, `index.html`'de script src'yi `dist/app.js`
   yap. (Bu durumda `config.js` de aynı şekilde gizlenebilir.)

### B.5 Örnek build script

`scripts/obfuscate-frontend.js` (Node):

```js
const fs = require('fs');
const JO = require('javascript-obfuscator');
const src = fs.readFileSync('frontend/app.js', 'utf8');
const out = JO.obfuscate(src, {
  compact: true,
  stringArray: true,
  stringArrayEncoding: ['base64'],
  stringArrayThreshold: 0.75,
  identifierNamesGenerator: 'hexadecimal',
  renameGlobals: false,
  selfDefending: true,
}).getObfuscatedCode();
fs.mkdirSync('frontend/dist', { recursive: true });
fs.writeFileSync('frontend/dist/app.js', out);
console.log('app.js obfuscate edildi → frontend/dist/app.js');
```

Çalıştır: `node scripts/obfuscate-frontend.js`

### B.6 Docker (prod) entegrasyonu — opsiyonel

Prod imajı build edilirken obfuscate adımı eklenebilir (kavramsal):

```dockerfile
# build aşamasında
RUN npm install --no-save javascript-obfuscator \
 && node scripts/obfuscate-frontend.js \
 && cp frontend/dist/app.js frontend/app.js
```

> CSS/HTML gizlemeye gerek yoktur; mantık `app.js`'tedir. `config.js` yalnızca
> `window.API_BASE` içerir, gizlemek zorunlu değildir.

---

## C) Ne Gizlenir, Ne Gizlenmez

| Katman | Obfuscate? | Neden |
|--------|-----------|-------|
| `client/*.py` | ✅ PyArmor | USB'de fiziksel erişim var; kaynak okunabilir. |
| `DIAGNOSTIC_LICENSE_SECRET` (client) | ✅ `--mix-str` | String olarak görünmesin. |
| `frontend/app.js` | ✅ js-obfuscator | Herkese açık servis ediliyor. |
| `backend/src/*.js` | ❌ gerekmez | Sunucuda, dışarı servis edilmiyor; sırlar `.env`'de. |
| `.env` sırları | ❌ asla client'a koyma | Sadece sunucuda kalır. |

## D) Doğrulama Checklist

- [ ] `python dist/client/main.py` build makinesinde sorunsuz açıldı.
- [ ] ISO'ya `dist/client/` + `pyarmor_runtime_*` birlikte kopyalandı; `run.sh` güncellendi.
- [ ] Obfuscate `app.js` ile panelde **giriş, sekme geçişi, tüm butonlar** çalışıyor.
- [ ] `window.API_BASE` ve global `onclick` fonksiyonları korunmuş.
- [ ] Orijinal `frontend/app.js` kaynağı versiyon kontrolünde saklı (obfuscate çıktısı değil).
