import asyncio
import os
import hmac
import hashlib
import base64
import json
import aiohttp
import websockets
from logger import client_logger

# Sunucu adresi öncelik sırası: açık parametre > DIAGNOSTIC_API_URL env > local default.
DEFAULT_API_URL = os.environ.get("DIAGNOSTIC_API_URL", "http://localhost:8000")
# Lisans token doğrulama sırrı — backend LICENSE_SECRET/JWT_SECRET ile aynı olmalı.
# ISO build sırasında DIAGNOSTIC_LICENSE_SECRET olarak gömülür.
LICENSE_SECRET = os.environ.get("DIAGNOSTIC_LICENSE_SECRET", "diagnostic-os-secret-key-2024")


def verify_license_token(token: str):
    """
    Sunucu-imzalı HMAC token'ı doğrular. Geçerliyse payload dict, değilse None döner.
    Format: base64url(payloadJSON) + "." + hmac_sha256_hex
    """
    try:
        body, sig = token.split(".", 1)
        expected = hmac.new(LICENSE_SECRET.encode(), body.encode(), hashlib.sha256).hexdigest()
        if not hmac.compare_digest(expected, sig):
            return None
        padded = body + "=" * (-len(body) % 4)
        raw = base64.urlsafe_b64decode(padded.encode())
        return json.loads(raw)
    except Exception:
        return None


class NetworkManager:
    def __init__(self, api_base_url: str = None):
        self.api_base_url = (api_base_url or DEFAULT_API_URL).rstrip("/")

        # HTTP olan kısımları WebSocket (ws:// veya wss://) protokolüne çevirir.
        self.ws_url = self.api_base_url.replace("http", "ws") + "/ws/telemetry"
        self.jwt_token = None
        # Son başarılı doğrulamadan sunucu zamanı (saat manipülasyonu tespiti için)
        self.last_server_time_ms = None

    async def send_heartbeat(self, hwid: str, hostname: str = "", mac_address: str = "", timeout: float = 10.0):
        """
        Diagnostic OS → Merkezi sunucu periyodik heartbeat.
        Boot sırasında run.sh bir kez çağırır, main.py loop ile düzenli tekrarlar.
        Döner: dict (registered, is_active, expired, technician, iso, offline_grace_days) veya None (çevrimdışı).
        """
        try:
            async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=timeout)) as session:
                url = f"{self.api_base_url}/api/client/heartbeat"
                payload = {"hwid": hwid, "hostname": hostname, "mac_address": mac_address}
                async with session.post(url, json=payload) as resp:
                    if resp.status >= 500:
                        client_logger.warning(f"Heartbeat sunucu hatası HTTP {resp.status}")
                        return None
                    data = await resp.json()
                    if not data.get("success"):
                        client_logger.warning(f"Heartbeat reddedildi: {data.get('error')}")
                        return data
                    return data
        except asyncio.TimeoutError:
            client_logger.warning("Heartbeat zaman aşımı (sunucuya erişilemiyor).")
            return None
        except Exception as e:
            client_logger.warning(f"Heartbeat hatası (çevrimdışı?): {e}")
            return None

    async def submit_inventory(self, inventory: dict, timeout: float = 30.0) -> dict | None:
        """Tam donanım envanterini sunucuya gönder + AI uygunluk analizini tetikle."""
        try:
            async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=timeout)) as session:
                url = f"{self.api_base_url}/api/client/inventory"
                async with session.post(url, json=inventory) as resp:
                    if resp.status >= 400:
                        client_logger.warning(f"Inventory submit HTTP {resp.status}")
                        return None
                    return await resp.json()
        except Exception as e:
            client_logger.warning(f"Inventory gönderim hatası: {e}")
            return None

    async def submit_test_result(self, hwid: str, test_id: str, payload: dict, timeout: float = 30.0) -> dict | None:
        """Test sonucunu sunucuya gönder + AI analizini al."""
        try:
            async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=timeout)) as session:
                url = f"{self.api_base_url}/api/ai/analyze-raw"
                body = {"hwid": hwid, "test_id": test_id, "results": payload}
                async with session.post(url, json=body) as resp:
                    if resp.status >= 400:
                        return None
                    return await resp.json()
        except Exception as e:
            client_logger.warning(f"Test sonucu gönderim hatası: {e}")
            return None

    async def submit_windows_dump(self, hwid: str, dump: dict, hostname: str = "", mac_address: str = "", timeout: float = 60.0) -> dict | None:
        """Windows partition'dan toplanan crash kanıtlarını sunucuya gönder + AI nokta-atışı analizi al."""
        try:
            async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=timeout)) as session:
                url = f"{self.api_base_url}/api/client/windows-dump"
                body = {**dump, "hwid": hwid, "hostname": hostname, "mac_address": mac_address}
                async with session.post(url, json=body) as resp:
                    if resp.status >= 400:
                        client_logger.warning(f"Windows dump submit HTTP {resp.status}")
                        return None
                    return await resp.json()
        except Exception as e:
            client_logger.warning(f"Windows dump gönderim hatası: {e}")
            return None

    async def verify_license(self, usb_serial: str, hwid: str = None):
        """
        Lisansı sunucuda doğrular. Döner:
          True  → geçerli (sunucu-imzalı token doğrulandı, server_time saklandı)
          False → iptal/süre dolmuş/HWID uyuşmaz (DESTROY)
          None  → çevrimdışı / erişilemedi
        """
        try:
            timeout = aiohttp.ClientTimeout(total=10.0)
            async with aiohttp.ClientSession(timeout=timeout) as session:
                url = f"{self.api_base_url}/api/licenses/validate"
                payload = {"key": usb_serial}
                if hwid:
                    payload["hwid"] = hwid

                async with session.post(url, json=payload) as resp:
                    data = await resp.json()

                    if data.get("action") == "DESTROY":
                        client_logger.critical(f"Lisans doğrulama başarısız oldu: {data.get('message')}. KENDİNİ İMHA ETME SÜRECİ BAŞLATILIYOR.")
                        return False

                    if not data.get("success"):
                        # Geçersiz anahtar / DB yok → çevrimdışı gibi davran (imha etme)
                        client_logger.warning(f"Lisans doğrulanamadı: {data.get('error') or data.get('message')}")
                        return None

                    # Sunucu-imzalı token doğrula
                    token = data.get("token")
                    verified = verify_license_token(token) if token else None
                    if token and not verified:
                        # İmza geçersiz → MITM/sahte yanıt şüphesi; güvenmeyip çevrimdışı kal.
                        client_logger.critical("Lisans token imzası GEÇERSİZ! Yanıta güvenilmiyor.")
                        return None

                    self.jwt_token = token
                    server_time = data.get("server_time") or (verified or {}).get("issued_at")
                    if server_time:
                        self.last_server_time_ms = int(server_time)
                    client_logger.info("Lisans başarıyla doğrulandı (token imzası geçerli).")
                    return True
        except Exception as e:
            client_logger.error(f"Lisans doğrulama hatası (Çevrimdışı Mod?): {e}")
            return None # Offline mode or connection error
 
    async def stream_telemetry(self, sensor_data_callback, command_callback=None):
        """Telemetry verilerini WebSocket aracılığıyla VDS'e akıtır."""
        while True:
            command_task = None
            try:
                async with websockets.connect(self.ws_url) as websocket:
                    client_logger.info("WebSocket telemetri akışı bağlandı.")

                    # Start background task to listen for server commands
                    command_task = asyncio.create_task(self.listen_for_commands(websocket, command_callback))

                    while True:
                        data = await sensor_data_callback()
                        data["token"] = self.jwt_token
                        await websocket.send(json.dumps(data))
                        await asyncio.sleep(1.0)
            except Exception as e:
                client_logger.error(f"WebSocket telemetri koptu, 5 saniye sonra tekrar denenecek: {e}")
                await asyncio.sleep(5.0)
            finally:
                # Yeniden bağlanmadan önce eski komut dinleyici task'ı iptal et (sızıntı önleme)
                if command_task and not command_task.done():
                    command_task.cancel()
                    try:
                        await command_task
                    except (asyncio.CancelledError, Exception):
                        pass

    async def listen_for_commands(self, websocket, command_callback):
        """Sunucudan gelen komutları dinler (test başlatma vb.)"""
        try:
            async for message in websocket:
                try:
                    data = json.loads(message)
                    if data.get("type") == "START_TEST":
                        client_logger.info(f"Sunucudan test başlatma komutu alındı: {data.get('testType')}")
                        if command_callback:
                            # Komut geldiğinde TUI'deki test başlatıcıyı tetikler
                            asyncio.create_task(command_callback(data.get('testType', 'all')))
                except Exception as e:
                    client_logger.error(f"Komut işleme hatası: {e}")
        except Exception as e:
            client_logger.error(f"Komut dinleme hatası: {e}")
