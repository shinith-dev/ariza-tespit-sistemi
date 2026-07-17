# VDS Ubuntu Kurulumu

Ubuntu 22.04 LTS sunucuda production dağıtımı.

## 1) Sistem Hazırlığı

```bash
sudo apt update && sudo apt upgrade -y
sudo apt install -y git ufw
```

## 2) Docker + Compose

```bash
curl -fsSL https://get.docker.com | sh
sudo usermod -aG docker $USER   # oturumu kapatıp aç
docker compose version
```

## 3) Güvenlik Duvarı (UFW)

```bash
sudo ufw allow OpenSSH
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw enable
```

> API/DB/Redis portları (8000/3306/6379) dışarıya **kapalı** tutulur; sadece Nginx
> 80/443 dışarı açıktır. `docker-compose.prod.yml` DB ve Redis'i `127.0.0.1`'e bind eder.

## 4) Projeyi Çek ve Yapılandır

```bash
git clone <repo-url> ariza-tespit-sistemi
cd ariza-tespit-sistemi
cp .env.example .env
nano .env
```

Production için kritik `.env` alanları:

```env
MARIADB_ROOT_PASSWORD=<güçlü>
MARIADB_PASSWORD=<güçlü>
DATABASE_URL=mysql://diag_user:<güçlü>@db:3306/diagnostic_db
JWT_SECRET=<32+ rastgele karakter>
LICENSE_SECRET=<32+ rastgele karakter>
ALLOWED_ORIGINS=https://diagnosticos.shinithdev.xyz,https://diagnosticosapi.shinithdev.xyz
```

Rastgele sır üretmek için: `openssl rand -hex 32`

## 5) Çalıştır

```bash
docker compose -f docker-compose.prod.yml up -d --build
# Şemayı uygula (tablolar oluşur / kaldırılanlar düşer)
docker exec diagnostic_api_prod npx prisma db push
```

İlk açılışta varsayılan kullanıcılar seed edilir: `admin/admin`, `developer/developer`.
**Giriş yaptıktan sonra şifreleri değiştirin.**

## 6) Loglar ve Durum

```bash
docker compose -f docker-compose.prod.yml ps
docker compose -f docker-compose.prod.yml logs -f api
```

## 7) Güncelleme

```bash
git pull
docker compose -f docker-compose.prod.yml up -d --build
docker exec diagnostic_api_prod npx prisma db push
```

> Sonraki adım: [Cloudflare DNS](03-cloudflare-dns.md) ve [Nginx + HTTPS](04-nginx-https.md).
