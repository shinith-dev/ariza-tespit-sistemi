# Cloudflare DNS

`shinithdev.xyz` domaini Cloudflare üzerinden yönetiliyor.

## A Kayıtları

| Tip | Ad | İçerik | Proxy |
|-----|-----|--------|-------|
| A | `diagnosticos` | `<VDS_IP>` | Proxied (turuncu bulut) |
| A | `diagnosticosapi` | `<VDS_IP>` | Proxied (turuncu bulut) |

> Her iki kayıt da aynı VDS IP'sine işaret eder; Nginx `server_name` ile ayrıştırır.

## SSL/TLS Modu

Cloudflare panelinde **SSL/TLS → Overview**:

- Mod: **Full (strict)** seçin.
- Bunun için sunucuda Cloudflare **Origin Certificate** kurulu olmalıdır
  (bkz. [Nginx + HTTPS](04-nginx-https.md)).

## Önerilen Ek Ayarlar

- **SSL/TLS → Edge Certificates → Always Use HTTPS:** Açık
- **Minimum TLS Version:** 1.2
- **Network → WebSockets:** Açık (telemetri ve uzak konsol için zorunlu)
- **Caching:** API domaini (`diagnosticosapi`) için cache bypass kuralı; statik panel
  için varsayılan cache uygundur.

## Origin Certificate Oluşturma

**SSL/TLS → Origin Server → Create Certificate**:

1. "Generate private key and CSR with Cloudflare" seçili bırakın.
2. Hostlar: `*.shinithdev.xyz`, `shinithdev.xyz`
3. Çıktı: `origin.pem` (sertifika) ve `origin.key` (özel anahtar) — sunucuya kaydedin
   (bkz. sonraki rehber).

> Proxy (turuncu bulut) açıkken gerçek istemci IP'si `CF-Connecting-IP` / `X-Forwarded-For`
> başlığında gelir. Backend `trust proxy` aktif olduğundan IP ban ve rate-limit doğru IP'yi görür.
