# Dokümantasyon İndeksi

Arıza Tespit Sistemi'nin kurulum, dağıtım ve operasyon rehberleri.

| # | Doküman | Konu |
|---|---------|------|
| 00 | [Operasyon Rehberi](00-operasyon-rehberi.md) | Kurulum, dev/prod, reset, sorun giderme |
| 01 | [Client Bağımlılıkları](01-client-bagimliliklari.md) | Python sürümü ve client paketleri |
| 02 | [VDS Ubuntu Kurulumu](02-vds-ubuntu-kurulumu.md) | Sunucu hazırlığı, Docker, çalıştırma |
| 03 | [Cloudflare DNS](03-cloudflare-dns.md) | Domain ve DNS kayıtları |
| 04 | [Nginx + HTTPS](04-nginx-https.md) | Reverse proxy, TLS, Cloudflare Origin Cert |
| 05 | [Şifreleme & Güvenlik](05-sifreleme-guvenlik.md) | JWT, lisans token, brute-force, IP ban |
| 06 | [Developer Paneli](06-developer-paneli.md) | Güvenlik sekmesi, IP ban, loglar, lisans |
| 07 | [Yedekleme](07-yedekleme.md) | Yedek alma, bütünlük (sha256), geri yükleme |
| 08 | [Reset & Temizlik](08-reset-temizlik.md) | Silinebilir/kritik dosyalar, .gitignore |
| 09 | [Kod Şifreleme/Obfuscation](09-kod-sifreleme-obfuscation.md) | PyArmor (Python) + js-obfuscator (app.js) |

## Mimari Özeti

```
[ Client (USB/ISO, Python Textual TUI) ]
        │  HTTPS  → diagnosticosapi.shinithdev.xyz
        ▼
[ Nginx reverse proxy + TLS ] ──► [ Node.js/Express API :8000 ]
        ▲                                  │
        │  HTTPS → diagnosticos.shinithdev.xyz   ├─► MariaDB (Prisma)
[ Tarayıcı (Panel) ]                        └─► Redis (rate-limit, opsiyonel)
```

- **Panel domaini:** `diagnosticos.shinithdev.xyz`
- **API domaini:** `diagnosticosapi.shinithdev.xyz`
