# Nginx + HTTPS (Cloudflare Full Strict)

API ve panel tek Node.js süreci (port 8000) tarafından servis edilir. Nginx, iki
domaini TLS sonlandırma + reverse proxy ile bu sürece yönlendirir.

> Hazır konfigürasyon: [`deploy/nginx/diagnostic.conf`](../deploy/nginx/diagnostic.conf)

## 1) Nginx Kur

```bash
sudo apt install -y nginx
```

## 2) Cloudflare Origin Sertifikasını Yerleştir

[Cloudflare DNS](03-cloudflare-dns.md) rehberinde üretilen sertifikayı kaydedin:

```bash
sudo mkdir -p /etc/nginx/cloudflare
sudo nano /etc/nginx/cloudflare/origin.pem   # sertifika içeriği
sudo nano /etc/nginx/cloudflare/origin.key   # özel anahtar
sudo chmod 600 /etc/nginx/cloudflare/origin.key
```

## 3) Konfigürasyonu Kur

```bash
sudo cp deploy/nginx/diagnostic.conf /etc/nginx/sites-available/diagnostic.conf
sudo ln -s /etc/nginx/sites-available/diagnostic.conf /etc/nginx/sites-enabled/
sudo rm -f /etc/nginx/sites-enabled/default
sudo nginx -t
sudo systemctl reload nginx
```

## 4) Doğrulama

```bash
curl -I https://diagnosticos.shinithdev.xyz
curl -s https://diagnosticosapi.shinithdev.xyz/api/auth/me   # 401 beklenir (token yok)
```

## Önemli Noktalar

- **WebSocket:** `Upgrade`/`Connection` başlıkları ve `proxy_read_timeout 3600s` ile
  telemetri ve uzak konsol bağlantıları korunur. Cloudflare'da WebSockets açık olmalı.
- **Büyük yükleme:** `client_max_body_size 16G` developer ISO upload için gereklidir.
- **Gerçek IP:** `X-Forwarded-For` iletildiğinden backend `trust proxy` ile gerçek
  istemci IP'sini görür → IP ban ve login rate-limit doğru çalışır.
- **CORS:** `.env` içindeki `ALLOWED_ORIGINS` her iki `https://` domaini içermelidir.
- **Full (strict):** Cloudflare ile origin arasındaki trafik de TLS'dir; origin
  sertifikası bu yüzden zorunludur.
