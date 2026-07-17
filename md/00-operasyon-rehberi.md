# Operasyon Rehberi

Bu doküman; kurulum, development/production çalıştırma, reset/temizlik ve sorun giderme adımlarını içerir.

## 1) Gereksinimler

- Docker Desktop 24+
- Docker Compose v2
- En az 15 GB boş disk
- En az 8 GB RAM (önerilen)

Windows için Docker Desktop'ta WSL2 integration ve File sharing açık olmalıdır.

## 2) Development Kurulumu

### 2.1 .env oluştur

```powershell
copy .env.example .env
notepad .env
```

Minimum kritik alanlar:

```env
MARIADB_ROOT_PASSWORD=CHANGE_THIS_ROOT_PASSWORD
MARIADB_DATABASE=diagnostic_db
MARIADB_USER=diag_user
MARIADB_PASSWORD=CHANGE_THIS_USER_PASSWORD
DATABASE_URL=mysql://diag_user:CHANGE_THIS_USER_PASSWORD@db:3306/diagnostic_db
REDIS_URL=redis://redis:6379/0
PORT=8000
JWT_SECRET=change-this-to-a-long-random-string
```

### 2.2 Servisleri kaldır

```powershell
docker compose up -d --build
docker exec diagnostic_api_dev npx prisma db push
```

Not: Bu projede migration klasoru baseline olarak tutulmadigi icin
`prisma migrate deploy` komutu `P3005` verebilir. Dogru komut `prisma db push`.

### 2.3 Erişim

- UI: [http://localhost:8000](http://localhost:8000)
- Varsayılan giriş:
  - `developer` / `developer`
  - `admin` / `admin`

## 3) Production Kurulumu

```powershell
docker compose down
docker compose -f docker-compose.prod.yml up -d --build
docker exec diagnostic_api_prod npx prisma db push
```

Production'da ilk girişten sonra admin/developer şifrelerini değiştirin.

## 4) Dev ↔ Prod Geçiş

### Dev -> Prod

```powershell
docker compose down
docker compose -f docker-compose.prod.yml up -d --build
```

### Prod -> Dev

```powershell
docker compose -f docker-compose.prod.yml down
docker compose up -d --build
```

## 5) Reset / Temizlik

> Hangi dosya/klasörlerin güvenle silinebileceği ve neden ayrıntısı için:
> [Reset & Temizlik Referansı](08-reset-temizlik.md).

### 5.1 Yumuşak reset (veri korunur)

```powershell
docker compose restart
```

### 5.2 Orta reset (DB + volume sifirlanir)

```powershell
docker compose down -v
Remove-Item -Recurse -Force .\output\* -ErrorAction SilentlyContinue
docker compose up -d --build
docker exec diagnostic_api_dev npx prisma db push
```

### 5.3 Tam reset (npm bagimliliklari dahil)

```powershell
docker compose down
Remove-Item -Recurse -Force .\backend\node_modules -ErrorAction SilentlyContinue
Remove-Item .\backend\package-lock.json -ErrorAction SilentlyContinue
docker compose build --no-cache api
docker compose up -d
```

### 5.4 Nukleer reset (her sey sifir)

```powershell
docker compose down -v
docker compose -f docker-compose.prod.yml down -v 2>$null
Remove-Item -Recurse -Force .\backend\node_modules -ErrorAction SilentlyContinue
Remove-Item .\backend\package-lock.json -ErrorAction SilentlyContinue
Remove-Item -Recurse -Force .\output\* -ErrorAction SilentlyContinue
docker compose build --no-cache
docker compose up -d
docker exec diagnostic_api_dev npx prisma db push
```

## 6) ISO Kütüphanesi Operasyonu

- Yüklenen ISO'lar `output/` dizininde saklanır ve `output:/output` volume ile container'a bağlanır.
- ISO yükleme yalnızca **developer** rolüyle yapılır; görünürlük (`public`/`admin`/`developer`) ISO sahibi veya developer tarafından değiştirilebilir.

- Durum kontrol:

```powershell
docker logs -f diagnostic_api_dev
```

## 7) Sorun Giderme

### `P3005` hatasi

Sebep: DB dolu ama migration baseline yok.  
Cozum:

```powershell
docker exec diagnostic_api_dev npx prisma db push
```

### Prisma semasi guncel degil

```powershell
docker exec diagnostic_api_dev npx prisma db push
docker compose restart api
```

### CORS / origin hatasi

`.env` icindeki `ALLOWED_ORIGINS` panel ve API domainlerini icermelidir
(virgulle ayrilmis). Local icin varsayilan `http://localhost:8000`.
