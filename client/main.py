import asyncio
import aiohttp
import os
import json
from datetime import datetime, timedelta
from textual.app import App, ComposeResult
from textual.containers import Container, Horizontal, Vertical
from textual.widgets import Header, Footer, Static, Button, Log, ProgressBar
from logger import client_logger
from stress_runner import StressRunner
from hw_monitor import HardwareMonitor
from network import NetworkManager
from self_destruct import initiate_self_destruct, record_server_time, check_clock_rollback
from ai_analyzer import analyze_test_output
from hw_inventory import collect_full_inventory, save_local_inventory
try:
    from windows_harvester import harvest_windows
except Exception:
    async def harvest_windows():
        return {"found": False, "errors": ["windows_harvester import edilemedi"]}
try:
    from tests import (
        CATALOG as TEST_CATALOG, get_categories, is_available,
        PRESETS, preset_total_seconds, preset_format_duration, preset_resolve,
    )
except Exception as _e:
    TEST_CATALOG = []
    PRESETS = {}
    def get_categories(): return {}
    def is_available(_t): return True
    def preset_total_seconds(_k): return 0
    def preset_format_duration(_s): return "?"
    def preset_resolve(_k): return []
    client_logger_init_err = _e

def _render_suggestions(log_widget, suggestions) -> None:
    """Backend ile aynı şemadaki önerileri TUI log'una yazar
    (title / severity / description / recommendation)."""
    for sug in suggestions or []:
        title = sug.get("title") or sug.get("pattern") or "Bulgu"
        severity = (sug.get("severity") or "info").upper()
        description = sug.get("description") or ""
        recommendation = sug.get("recommendation") or ""
        log_widget.write_line(f"🔹 [{severity}] {title}")
        if description:
            log_widget.write_line(f"   {description}")
        if recommendation:
            log_widget.write_line(f"   👉 {recommendation}")


class DiagnosticOS(App):
    """The main TUI App for Diagnostic OS."""

    CSS = """
    Screen {
        background: $surface-darken-1;
    }
    #sidebar {
        width: 28;
        dock: left;
        height: 100%;
        background: $panel;
        border-right: solid $primary;
        overflow-y: auto;
    }
    #main-content {
        height: 100%;
        width: 100%;
    }
    #tests-panel {
        height: auto;
        max-height: 18;
        border: solid $primary;
        background: $surface;
        overflow-y: auto;
        padding: 1;
    }
    #test-log {
        height: 1fr;
        border: solid $success;
        background: $surface;
    }
    #status-panel {
        height: 10;
        border: solid $warning;
        background: $surface;
    }
    Button {
        width: 100%;
        margin-bottom: 1;
    }
    .cat-btn {
        background: $primary-darken-2;
    }
    .test-btn {
        background: $boost;
    }
    .intensity-extreme { color: $error; }
    .intensity-heavy { color: $warning; }
    .intensity-medium { color: $accent; }
    .intensity-light { color: $success; }
    """

    # Aktif kategori (sidebar'da seçilen)
    current_category: str | None = None

    def compose(self) -> ComposeResult:
        yield Header(show_clock=True)
        with Horizontal():
            with Vertical(id="sidebar"):
                # ── TEST PAKETLERİ ─────────────────────────────────
                yield Static("� TEST PAKETLERİ", classes="p-1 font-bold text-center")
                for key in ("quick", "normal", "hammer", "hardcore"):
                    p = PRESETS.get(key)
                    if not p:
                        continue
                    dur = preset_format_duration(preset_total_seconds(key))
                    variant = {"quick": "success", "normal": "primary",
                               "hammer": "warning", "hardcore": "error"}.get(key, "default")
                    yield Button(f"{p['label']}\n  {dur}",
                                 id=f"preset_{key}",
                                 variant=variant,
                                 classes="cat-btn")

                yield Static("─" * 26, classes="p-1 text-center")
                yield Static("💻 KATEGORİLER", classes="p-1 font-bold text-center")

                cats = get_categories()
                # Önerilen sıra
                order = ["CPU", "RAM", "GPU", "DISK", "PSU", "SİSTEM", "RENDER", "OYUN"]
                for c in order:
                    if c in cats:
                        yield Button(f"{self._icon(c)} {c} ({len(cats[c])})",
                                     id=f"cat_{self._slug(c)}",
                                     variant="primary",
                                     classes="cat-btn")

                yield Static("─" * 26, classes="p-1 text-center")
                yield Button("📋 Hızlı Donanım Dump", id="btn_quick_dump", variant="default")

            with Vertical(id="main-content"):
                with Container(id="status-panel"):
                    yield Static("Sensör: --", id="live_sensors")
                    yield ProgressBar(total=100, show_eta=True, id="test_progress")
                    yield Static("ETA: --:-- | Durum: Bekliyor", id="test_eta")

                # Test seçim paneli (dinamik) — kategori seçildikçe doldurulur
                yield Vertical(id="tests-panel")

                yield Log(id="test-log", highlight=True)

        yield Footer()

    @staticmethod
    def _icon(cat: str) -> str:
        return {"CPU": "🧠", "RAM": "💾", "GPU": "🎮", "DISK": "💿",
                "PSU": "⚡", "SİSTEM": "🛠️", "RENDER": "🎬", "OYUN": "🕹️"}.get(cat, "•")

    @staticmethod
    def _slug(cat: str) -> str:
        return cat.lower().replace("i̇", "i").replace("ı", "i").replace("ş", "s").replace("İ", "i")

    def get_persistent_log_dir(self) -> str:
        if os.name == 'nt':
            return os.path.join(os.environ.get("TEMP", "."), "diagnostic_logs")
        
        target_dir = "/tmp/diagnostic_logs"
        try:
            import subprocess
            # Try to remount the USB boot media as read-write
            res = subprocess.run(["sudo", "mount", "-o", "remount,rw", "/cdrom"], capture_output=True)
            if os.path.exists("/cdrom"):
                # Test write permission
                test_file = "/cdrom/.test_write"
                try:
                    with open(test_file, 'w') as f:
                        f.write("test")
                    os.remove(test_file)
                    target_dir = "/cdrom/diagnostic_logs"
                except Exception:
                    pass
        except Exception as e:
            client_logger.error(f"Kalıcı log dizini oluşturulamadı: {e}")
            
        os.makedirs(target_dir, exist_ok=True)
        return target_dir

    def on_mount(self) -> None:
        client_logger.info("Diagnostic OS TUI Arayüzü Yüklendi.")
        self.title = "Diagnostic OS - Donanım Teşhis ve Analiz Sistemi"

        # Kimlik bilgileri sub_title'dan ÖNCE okunmalı (aksi halde AttributeError).
        self.mac_address = self.get_mac_address()  # Gerçek MAC adresi sistemden al
        self.usb_serial = self.get_usb_serial()  # Gerçek USB seri numarası sistemden al
        self.sub_title = f"USB Kimliği: {self.usb_serial} | Lisans Durumu: Kontrol Ediliyor..."

        self.runner = StressRunner(self.update_test_ui)
        self.hw_monitor = HardwareMonitor()
        # Sunucu adresi DIAGNOSTIC_API_URL env değişkeninden okunur.
        # ISO hazırlarken: export DIAGNOSTIC_API_URL=https://diagnosticosapi.shinithdev.xyz
        # Tanımsızsa local default (http://localhost:8000) kullanılır.
        server_url = os.environ.get("DIAGNOSTIC_API_URL")

        self.network = NetworkManager(server_url)
        self.is_offline = True
        self.last_server_approval = datetime.now()

        # Log dosyası MAC adresine göre ayrı ve KALICI USB belleğe yazılır
        log_dir = self.get_persistent_log_dir()
        self.offline_log_file = os.path.join(log_dir, f"diagnostic_{self.mac_address.replace(':', '')}.log")
        # Saat manipülasyonu tespiti için kalıcı lisans durum dosyası (USB'de)
        self.license_state_path = os.path.join(log_dir, ".license_state.json")

        # Lisans anahtarı: her USB'ye özel license.key dosyasından (veya env'den) okunur.
        # Panelde oluşturduğun anahtarın AYNISI bu dosyaya yazılmalı.
        self.license_key = self._read_license_key(log_dir) or self.usb_serial
        # HWID: USB'ye bağlı kalıcı kimlik — USB hangi PC'ye takılırsa takılsın sabit kalır.
        self.hwid = self._read_or_create_usb_hwid(log_dir)
        client_logger.info(f"Lisans anahtarı: {self.license_key} | HWID: {self.hwid}")

        # Start background task to update sensors
        self.set_interval(1.0, self.update_sensors)

        # Start license check in background
        self.run_worker(self.check_license_startup())

        # Periyodik heartbeat — run.sh boot'ta bir kere atıyor; runtime'da biz tekrarlarız
        self.run_worker(self.heartbeat_loop())

        # Tam donanım envanteri (boot'ta bir kere) — backend AI uygunluk analizine gönderir
        self.run_worker(self.collect_and_submit_inventory())

        # Windows partition'dan crash kanıtı topla (çift-boot edilmiş sistemlerde)
        self.run_worker(self.collect_and_submit_windows_dump())

    def get_mac_address(self) -> str:
        """Sistemden gerçek MAC adresini oku"""
        try:
            import uuid
            mac = uuid.getnode()
            mac_str = ':'.join(['{:02x}'.format((mac >> elements) & 0xff) for elements in range(5, -1, -1)])
            client_logger.info(f"MAC adresi okundu: {mac_str}")
            return mac_str
        except Exception as e:
            client_logger.error(f"MAC adresi okuma hatası: {e}")
            return "00:00:00:00:00:00"  # Fallback

    def get_usb_serial(self) -> str:
        """USB cihazından seri numarasını oku"""
        try:
            # Linux sistemde USB seri numarasını oku
            if os.name != 'nt':
                # dmidecode veya /sys/class/dmi/id/product_uuid kullan
                try:
                    with open('/sys/class/dmi/id/product_uuid', 'r') as f:
                        uuid = f.read().strip().upper()
                        # UUID'yi DIAG- formatına çevir
                        serial = f"DIAG-{uuid[:12]}"
                        client_logger.info(f"USB seri numarası okundu: {serial}")
                        return serial
                except FileNotFoundError:
                    # Alternatif: dmidecode
                    import subprocess
                    result = subprocess.run(['dmidecode', '-s', 'system-serial-number'], 
                                          capture_output=True, text=True, timeout=5)
                    if result.returncode == 0:
                        serial = result.stdout.strip().upper()
                        if not serial.startswith('DIAG-'):
                            serial = f"DIAG-{serial[:12]}"
                        client_logger.info(f"USB seri numarası okundu (dmidecode): {serial}")
                        return serial
            else:
                # Windows için fallback
                import subprocess
                result = subprocess.run(['wmic', 'csproduct', 'get', 'uuid'], 
                                      capture_output=True, text=True, timeout=5)
                if result.returncode == 0:
                    uuid = result.stdout.split('\n')[1].strip().upper()
                    serial = f"DIAG-{uuid[:12]}"
                    client_logger.info(f"USB seri numarası okundu (Windows): {serial}")
                    return serial
        except Exception as e:
            client_logger.error(f"USB seri numarası okuma hatası: {e}")
        
        # Son fallback: rastgele oluştur (sadece test için)
        import random
        serial = f"DIAG-{random.randint(100000000000, 999999999999)}"
        client_logger.warning(f"USB seri numarası oluşturuldu (fallback): {serial}")
        return serial

    def update_test_ui(self, log_msg: str, progress: float, eta: str) -> None:
        log_widget = self.query_one("#test-log", Log)
        prog_widget = self.query_one("#test_progress", ProgressBar)
        eta_widget = self.query_one("#test_eta", Static)

        log_widget.write_line(log_msg)
        prog_widget.update(progress=progress)
        eta_widget.update(eta)

        # Canlı loglama - her test anında logla
        self.write_live_log(log_msg, progress)

    async def update_sensors(self) -> None:
        try:
            sensors_widget = self.query_one("#live_sensors", Static)
            sensors = await self.hw_monitor.get_all_sensors()
            sensors_widget.update(
                f"Sensör Verileri: CPU: {sensors.get('cpu_temp', 0.0)}°C | FAN: {sensors.get('fan_rpm', 0)} RPM | "
                f"12V: {sensors.get('voltage_12v', 0.0)}V | 5V: {sensors.get('voltage_5v', 0.0)}V"
            )
        except Exception as e:
            client_logger.error(f"Sensör güncelleme hatası: {e}")

    def write_live_log(self, log_msg: str, progress: float) -> None:
        """Her test anında canlı loglama - USB'ye ve web'e gönder"""
        try:
            log_content = {
                "timestamp": datetime.now().isoformat(),
                "nodeId": self.usb_serial,
                "mac_address": self.mac_address,
                "hostname": "USB-TEST-RIG",
                "log_message": log_msg,
                "progress": progress,
                "status": "Testing" if self.runner._is_running else "Online",
                "sensor_data": None  # Sensör verileri ayrı loglanabilir
            }

            # USB'ye yaz (her durumda)
            with open(self.offline_log_file, 'a') as f:
                f.write(json.dumps(log_content) + '\n')

            # Web'e gönder (online ise)
            if not self.is_offline:
                # Background task olarak web'e gönder
                self.run_worker(self.send_log_to_web(log_content))
        except Exception as e:
            client_logger.error(f"Canlı log yazma hatası: {e}")

    async def send_log_to_web(self, log_content: dict) -> None:
        """Logları web sitesine gönder"""
        try:
            async with aiohttp.ClientSession() as session:
                url = f"{self.network.api_base_url}/api/logs/live"
                async with session.post(url, json=log_content, timeout=3) as resp:
                    if resp.status != 200:
                        client_logger.warning(f"Log web'e gönderilemedi: {resp.status}")
        except Exception as e:
            client_logger.error(f"Log web'e gönderme hatası: {e}")

    async def check_self_destruct_warning(self) -> None:
        """Her gün bir kez kontrol eder - uyarı ver, interneti zorla"""
        time_since_approval = datetime.now() - self.last_server_approval
        days_remaining = 30 - time_since_approval.days

        log_widget = self.query_one("#test-log", Log)

        if days_remaining <= 0:
            log_widget.write_line("[KRİTİK] 30 gün geçti! İnternet bağlantısı zorunlu. Bağlanılmazsa sistem silinecek.")
            # İnternet bağlamasını zorla
            await self.force_internet_connection()
        elif days_remaining <= 7:
            log_widget.write_line(f"[UYARI] {days_remaining} gün kaldı! İnternet bağlantısı zorunlu.")
            # İnternet bağlamasını zorla
            await self.force_internet_connection()
        elif days_remaining <= 15:
            log_widget.write_line(f"[BİLGİ] {days_remaining} gün kaldı. Düzenli internet bağlantısı önerilir.")

    async def force_internet_connection(self) -> None:
        """İnternet bağlamasını zorla - lisans kontrolü yap"""
        log_widget = self.query_one("#test-log", Log)
        log_widget.write_line("[BİLGİ] İnternet bağlantısı kontrol ediliyor...")

        license_status = await self.network.verify_license(self.license_key, hwid=self.hwid)

        if license_status is True:
            self.last_server_approval = datetime.now()
            self.is_offline = False
            record_server_time(self.network.last_server_time_ms, self.license_state_path)
            log_widget.write_line("[BAŞARILI] Sunucuya bağlanıldı, lisans onaylandı.")
        elif license_status is False:
            log_widget.write_line("[KRİTİK] Lisans iptal edilmiş! Self-destruct tetikleniyor...")
            await asyncio.sleep(3.0)
            initiate_self_destruct()
        else:
            log_widget.write_line("[UYARI] Sunucuya ulaşılamadı. İnternet bağlantısı zorunlu!")
            # Kullanıcıya internet bağlaması için uyarı göster
            # Testleri durdurabilir veya sadece loglama moduna geçebilir

    async def heartbeat_loop(self) -> None:
        """
        Çalışma anında her 5 dakikada bir /api/client/heartbeat çağırır.
        - Başarılı yanıt: is_offline=False + last_server_approval güncellenir.
        - registered=true + is_active=false (lisans iptal/süresi dolmuş) → self-destruct.
        - Çevrimdışı (None): is_offline=True; 30 günlük grace kontrolü self-destruct mantığı
          tarafından (mevcut) ayrıca yönetilir.
        Bu, run.sh'in boot anında attığı tek heartbeat'i runtime'da sürekli yenileyerek
        merkezi sunucudaki last_seen verisinin doğru kalmasını sağlar.
        """
        hwid = self.hwid
        hostname = os.uname().nodename if hasattr(os, "uname") else "diagnostic"
        interval = 300  # 5 dakika

        while True:
            try:
                data = await self.network.send_heartbeat(hwid, hostname=hostname, mac_address=self.mac_address)
                if data is None:
                    # Çevrimdışı — sessizce devam; canlı offset sayacı zaten var
                    self.is_offline = True
                else:
                    self.is_offline = False
                    self.last_server_approval = datetime.now()

                    # Lisans kayıtlı ama aktif değilse → self-destruct
                    if data.get("registered") and not data.get("is_active", True):
                        try:
                            log_widget = self.query_one("#test-log", Log)
                            reason = "süresi dolmuş" if data.get("expired") else "iptal edilmiş"
                            log_widget.write_line(f"[KRİTİK] Lisans {reason}! Sistem kendini imha ediyor...")
                        except Exception:
                            pass
                        await asyncio.sleep(3.0)
                        initiate_self_destruct()
                        return
            except Exception as e:
                client_logger.warning(f"Heartbeat loop hatası: {e}")

            await asyncio.sleep(interval)

    async def collect_and_submit_inventory(self) -> None:
        """
        Boot sırasında bir kere: tüm donanım envanterini topla,
        local'e fsync ile yaz, sunucuya gönder (AI uygunluk analizini tetikler).
        """
        try:
            client_logger.info("Donanım envanteri toplanıyor...")
            hwid = self.hwid
            hostname = os.uname().nodename if hasattr(os, "uname") else "diagnostic"
            inv = await collect_full_inventory(hwid=hwid, hostname=hostname, mac=self.mac_address)
            await save_local_inventory(inv)
            client_logger.info(f"Envanter local'e yazıldı ({len(str(inv))} byte). Sunucuya gönderiliyor...")

            resp = await self.network.submit_inventory(inv)
            if resp and resp.get("success"):
                compat = resp.get("compatibility", {})
                score = compat.get("score", "?")
                issues_count = len(compat.get("issues", []))
                client_logger.info(f"Uyumluluk puanı: {score}/100 ({issues_count} bulgu)")
                try:
                    log_widget = self.query_one("#test-log", Log)
                    log_widget.write_line(f"[BİLGİ] Donanım uyumluluk puanı: {score}/100 ({issues_count} bulgu)")
                    for issue in (compat.get("issues") or [])[:3]:
                        sev = issue.get("severity", "info").upper()
                        log_widget.write_line(f"  [{sev}] {issue.get('component')}: {issue.get('issue')}")
                except Exception:
                    pass
            else:
                client_logger.warning("Envanter sunucuya gönderilemedi (çevrimdışı mod).")
        except Exception as e:
            client_logger.error(f"Envanter toplama/gönderim hatası: {e}")

    async def collect_and_submit_windows_dump(self) -> None:
        """Boot sırasında bir kere: Windows partition'dan crash kanıtlarını topla, sunucuya gönder + AI nokta-atışı analizi."""
        try:
            client_logger.info("Windows partition crash kanıtı taranıyor...")
            dump = await harvest_windows()
            if not dump.get("found"):
                client_logger.info("Windows partition bulunamadı (çift-boot değil).")
                return

            client_logger.info(f"Windows crash kanıtı toplandı: {dump.get('size_bytes', 0)} byte, "
                               f"minidumps={len(dump.get('minidumps', []))}, "
                               f"WER={len(dump.get('wer_reports', []))}")

            hwid = self.hwid
            hostname = os.uname().nodename if hasattr(os, "uname") else "diagnostic"
            resp = await self.network.submit_windows_dump(hwid, dump, hostname=hostname, mac_address=self.mac_address)
            if resp and resp.get("success"):
                suggestions = resp.get("suggestions", [])
                client_logger.info(f"Windows crash AI analizi tamamlandı: {len(suggestions)} bulgu")
                try:
                    log_widget = self.query_one("#test-log", Log)
                    log_widget.write_line(f"[BİLGİ] Windows crash analizi: {len(suggestions)} bulgu")
                    for s in suggestions[:3]:
                        sev = s.get("severity", "info").upper()
                        comp = s.get("component", "?")
                        loc = s.get("location", {}).get("label", "")
                        log_widget.write_line(f"  [{sev}] {comp} @ {loc}: {s.get('title', '')}")
                except Exception:
                    pass
            else:
                client_logger.warning("Windows crash sunucuya gönderilemedi (çevrimdışı mod).")
        except Exception as e:
            client_logger.error(f"Windows crash toplama/gönderim hatası: {e}")

    def _read_license_key(self, log_dir: str) -> str:
        """
        Lisans anahtarını okur. Öncelik sırası:
          1. DIAGNOSTIC_LICENSE_KEY ortam değişkeni
          2. USB üzerindeki license.key dosyası (her USB'ye özel — panelde oluşturulan anahtar)
        Bulunamazsa boş string döner (çağıran usb_serial'e fallback yapar).
        """
        env_key = os.environ.get("DIAGNOSTIC_LICENSE_KEY")
        if env_key and env_key.strip():
            return env_key.strip()
        candidates = [
            os.path.join(log_dir, "..", "license.key"),
            os.path.join(log_dir, "license.key"),
            "/cdrom/license.key",
            "/run/media/diagnostic/license.key",
            "/media/usb/license.key",
            "/mnt/usb/license.key",
            "/var/lib/diagnostic/license.key",
        ]
        for p in candidates:
            try:
                with open(p, "r") as f:
                    k = f.read().strip()
                    if k:
                        client_logger.info(f"Lisans anahtarı okundu: {p}")
                        return k
            except Exception:
                continue
        client_logger.warning("license.key bulunamadı — usb_serial anahtar olarak kullanılacak.")
        return ""

    def _read_or_create_usb_hwid(self, log_dir: str) -> str:
        """
        USB'ye bağlı kalıcı donanım kimliği. USB'nin yazılabilir alanında saklanır;
        böylece USB hangi bilgisayara takılırsa takılsın HWID aynı kalır (taşınabilir lisans).
        Dosya yoksa bir kez üretilir ve fsync ile kalıcı yazılır.
        """
        path = os.path.join(log_dir, ".device_id")
        try:
            with open(path, "r") as f:
                v = f.read().strip()
                if v:
                    return v
        except Exception:
            pass
        import uuid as _uuid
        new_id = f"USB-{_uuid.uuid4().hex[:16].upper()}"
        try:
            with open(path, "w") as f:
                f.write(new_id)
                f.flush()
                os.fsync(f.fileno())
            client_logger.info(f"Yeni USB HWID üretildi: {new_id}")
        except Exception as e:
            client_logger.warning(f"USB HWID kalıcı yazılamadı: {e}")
        return new_id

    async def check_license_startup(self) -> None:
        log_widget = self.query_one("#test-log", Log)
        log_widget.write_line("[BİLGİ] Sistem başlatılıyor... Çevrimdışı/Çevrimiçi kontrolü yapılıyor...")

        # Saat manipülasyonu kontrolü: yerel saat sunucu zamanının gerisine sarılmışsa
        # offline grace istismarına karşı çevrimiçi doğrulama zorunlu kılınır.
        clock_tampered = check_clock_rollback(self.license_state_path)
        if clock_tampered:
            log_widget.write_line("[KRİTİK] Saat manipülasyonu tespit edildi! Çevrimiçi doğrulama zorunlu.")

        license_status = await self.network.verify_license(self.license_key, hwid=self.hwid)

        if license_status is True:
            self.is_offline = False
            self.last_server_approval = datetime.now()  # Sunucudan onay alındı
            record_server_time(self.network.last_server_time_ms, self.license_state_path)
            self.sub_title = f"USB Kimliği: {self.usb_serial} | Durum: ÇEVRİMİÇİ (Lisans Aktif)"
            log_widget.write_line("[BAŞARILI] Lisans Sunucuda Doğrulandı! Premium Lisans Aktif.")
            self.run_worker(self.start_telemetry_streaming())
        elif license_status is False:
            self.sub_title = f"USB Kimliği: {self.usb_serial} | Durum: İPTAL EDİLDİ"
            log_widget.write_line("[KRİTİK] LİSANS İPTAL EDİLMİŞ! SİSTEM KENDİNİ İMHA EDİYOR...")
            await asyncio.sleep(3.0)
            initiate_self_destruct()
        else:
            # None (Offline / Sunucuya Erişilemedi)
            self.is_offline = True
            if clock_tampered:
                # Saat geri sarılmış + çevrimiçi doğrulama yapılamadı → grace istismarı şüphesi.
                # Çevrimdışı grace lisansı VERİLMEZ.
                self.sub_title = f"USB Kimliği: {self.usb_serial} | Durum: REDDEDİLDİ (Saat Manipülasyonu)"
                log_widget.write_line("[KRİTİK] Saat geri sarılmış ve sunucuya erişilemiyor. Çevrimdışı grace REDDEDİLDİ.")
                log_widget.write_line("[BİLGİ] Devam etmek için sistemi internete bağlayın ve saati düzeltin.")
                return
            self.sub_title = f"USB Kimliği: {self.usb_serial} | Durum: ÇEVRİMDİŞİ MOD (Grace Lisans)"
            log_widget.write_line("[UYARI] Lisans sunucusuna erişilemedi! Çevrimdışı Mod (Geçici Grace Lisans) aktif edildi.")
            log_widget.write_line("[BİLGİ] Tüm donanım testleri ve Yerel Yapay Zeka Teşhis Motoru çevrimdışı kullanılabilir.")

    async def start_telemetry_streaming(self) -> None:
        async def sensor_callback():
            sensors = await self.hw_monitor.get_all_sensors()
            return {
                "type": "TELEMETRY",
                "nodeId": self.usb_serial,
                "hostname": "USB-TEST-RIG",
                "ip": "127.0.0.1",
                "mac": self.mac_address,
                "status": "Testing" if self.runner._is_running else "Online",
                "progress": 50 if self.runner._is_running else 100,
                "currentTest": "Aktif Donanım Testi" if self.runner._is_running else "Boşta",
                "sensor_data": sensors
            }

        async def handle_remote_command(test_type):
            if not self.runner._is_running:
                self.sub_title = f"USB Kimliği: {self.usb_serial} | Uzaktan Test Başlatıldı: {test_type}"
                self.run_worker(self.run_all_tests_workflow())

        await self.network.stream_telemetry(sensor_callback, handle_remote_command)

    def _persist_result_to_usb(self, test_id: str, payload: dict) -> str:
        """Test sonucunu USB log dizinine fsync ile yedekle (crash-safe recovery için)."""
        import json as _json
        # logger.py'nin tespit ettiği USB dizinini kullan
        candidates = [
            "/cdrom/diagnostic_logs",
            "/run/media/diagnostic/diagnostic_logs",
            "/media/usb/diagnostic_logs",
            "/mnt/usb/diagnostic_logs",
            "/var/lib/diagnostic",
        ]
        for d in candidates:
            try:
                os.makedirs(d, exist_ok=True)
                fn = os.path.join(d, f"result_{test_id}_{datetime.now().strftime('%Y%m%d_%H%M%S')}.json")
                with open(fn, "w", encoding="utf-8") as f:
                    _json.dump(payload, f, ensure_ascii=False, indent=2)
                    f.flush()
                    os.fsync(f.fileno())
                return fn
            except Exception:
                continue
        return ""

    async def run_ai_analysis(self, test_id: str = "manual") -> None:
        log_widget = self.query_one("#test-log", Log)
        log_widget.write_line("\n" + "="*55)
        log_widget.write_line("🤖 YAPAY ZEKA DONANIM ARIZA TEŞHİSİ BAŞLATILIYOR...")
        log_widget.write_line("="*55)

        test_results = self.runner.results
        if not test_results:
            log_widget.write_line("[HATA] Analiz edilecek herhangi bir test verisi bulunamadı! Lütfen önce bir test çalıştırın.")
            return

        # USB'ye sonucu fsync ile yedekle (crash sonrası recovery)
        hwid = self.hwid
        local_path = self._persist_result_to_usb(test_id, {
            "test_id": test_id,
            "hwid": hwid,
            "mac_address": self.mac_address,
            "results": test_results,
            "timestamp": datetime.now().isoformat(),
        })
        if local_path:
            log_widget.write_line(f"[BİLGİ] Sonuç USB'ye yedeklendi: {local_path}")

        analysis_success = False
        if not self.is_offline:
            try:
                log_widget.write_line("[BİLGİ] Teşhis raporu merkezi sunucu AI'a gönderiliyor...")
                payload = {
                    "hwid": hwid,
                    "test_id": test_id,
                    "results": test_results,
                    "hostname": os.uname().nodename if hasattr(os, "uname") else "diagnostic",
                    "mac_address": self.mac_address,
                }
                async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=30)) as session:
                    url = f"{self.network.api_base_url}/api/ai/analyze-raw"
                    async with session.post(url, json=payload) as resp:
                        if resp.status == 200:
                            data = await resp.json()
                            source = data.get("source", "gemini")
                            model = data.get("model", "?")
                            worker_id = data.get("workerId")
                            session_id = data.get("session_id")
                            # Sunucu fallback'e düşmüş olabilir → kaynağı net göster
                            if source == "gemini":
                                log_widget.write_line(f"\n🤖 [SUNUCU AI (GEMINI) — model={model} worker=#{worker_id} session=#{session_id}]")
                            else:
                                log_widget.write_line(f"\n🟡 [SUNUCU AI (OFFLINE FALLBACK) — model={model} session=#{session_id}]")
                            _render_suggestions(log_widget, data.get("analysis", {}).get("suggestions", []))
                            analysis_success = True
                        else:
                            log_widget.write_line(f"[UYARI] Sunucu HTTP {resp.status} döndü.")
            except Exception as e:
                client_logger.error(f"Sunucu AI analizi hatası: {e}")
                log_widget.write_line(f"[UYARI] Sunucu tabanlı AI analizi başarısız oldu: {e}")

        if not analysis_success:
            log_widget.write_line("\n⚠️ [SUNUCUYA ULAŞILAMADI — YEREL REGEX FALLBACK DEVREDE]")
            local_report = analyze_test_output(test_results)
            _render_suggestions(log_widget, local_report.get("suggestions", []))

        log_widget.write_line("="*55 + "\n")

    async def run_test_and_analyze(self, test_name: str, test_coro, test_id: str = "manual") -> None:
        log_widget = self.query_one("#test-log", Log)
        log_widget.write_line(f"\n[BİLGİ] {test_name} başlatılıyor...")
        self.runner.clear_results()
        await test_coro
        await self.run_ai_analysis(test_id=test_id)

    async def run_all_tests_workflow(self) -> None:
        log_widget = self.query_one("#test-log", Log)
        log_widget.write_line("\n" + "="*55)
        log_widget.write_line("[UYARI] TAM SİSTEM OTOMATİK TEŞHİS SÜRECİ BAŞLATILDI!")
        log_widget.write_line("[BİLGİ] Her kategoriden bir representative test çalıştırılacak.")
        log_widget.write_line("="*55)

        self.runner.clear_results()

        # Catalog varsa: her kategoriden tek representative test (intensity=heavy tercih edilir)
        if TEST_CATALOG:
            # Kategori → tercih edilen test id'leri (mevcut değilse atlanır)
            preferred = {
                "CPU":    ["cpu_multi", "cpu_blend"],
                "RAM":    ["ram_memory", "ram_memtest_full"],
                "GPU":    ["gpu_3d_render", "gpu_shader"],
                "DISK":   ["disk_rand", "disk_seq"],
                "PSU":    ["psu_voltage"],
                "SİSTEM": ["sys_thermal", "sys_throttling"],
                "RENDER": ["ren_encoding"],
                "OYUN":   ["game_aaa"],
            }
            cats = get_categories()
            idx = 0
            total = sum(1 for c in preferred if c in cats)
            for cat, ids in preferred.items():
                if cat not in cats:
                    continue
                idx += 1
                # İlk available test'i seç
                pick = None
                for tid in ids:
                    t = next((x for x in cats[cat] if x["id"] == tid), None)
                    if t and is_available(t):
                        pick = t
                        break
                if not pick:
                    # Available olan ilk test'i seç
                    pick = next((x for x in cats[cat] if is_available(x)), None)
                if not pick:
                    log_widget.write_line(f"--- [{idx}/{total}] {cat}: uygun test bulunamadı, atlanıyor.")
                    continue
                log_widget.write_line(f"\n--- [{idx}/{total}] {cat}: {pick['label']} ---")
                try:
                    result = await pick["fn"](pick.get("default_duration", 60), self.update_test_ui)
                    log_text = getattr(result, "log", "") or ""
                    summary = getattr(result, "summary", "") or ""
                    status = getattr(result, "status", "pass")
                    metrics = getattr(result, "metrics", {}) or {}
                    self.runner.results[pick["id"]] = f"STATUS: {status}\nSUMMARY: {summary}\nMETRICS: {metrics}\n\n{log_text}"[:60000]
                    log_widget.write_line(f"  → {status}: {summary}")
                except Exception as e:
                    self.runner.results[pick["id"]] = f"HATA: {e}"
                    log_widget.write_line(f"  → HATA: {e}")
        else:
            # Catalog yok ise legacy stress_runner fallback
            log_widget.write_line("\n[FALLBACK] Catalog yüklenemedi, eski stress_runner kullanılıyor.")
            await self.runner.run_cpu_test(duration_seconds=15)
            await self.runner.run_ram_test()
            await self.runner.run_gpu_test(duration_seconds=15)
            await self.runner.run_disk_test(duration_seconds=15)
            await self.runner.run_system_log_test()
            await self.runner.run_sensor_network_test()

        log_widget.write_line("\n" + "="*55)
        log_widget.write_line("🚀 TÜM TESTLER TAMAMLANDI. MASTER ARİZA TEŞHİS RAPORU HAZIRLANIYOR...")
        log_widget.write_line("="*55)
        await self.run_ai_analysis(test_id="all")

    # ── Yeni: Kategori bazlı dinamik test paneli ─────────────────────
    async def populate_test_panel(self, category: str) -> None:
        """Sidebar'da bir kategori seçildiğinde sağ panelde o kategorinin testlerini göster."""
        panel = self.query_one("#tests-panel", Vertical)
        # Önce mevcut test butonlarını temizle
        for child in list(panel.children):
            await child.remove()

        cats = get_categories()
        tests = cats.get(category, [])
        if not tests:
            await panel.mount(Static(f"[{category}] kategorisinde test yok."))
            return

        await panel.mount(Static(f"📂 {category} — {len(tests)} test (yoğunluğa göre renk: 🔴 extreme, 🟡 heavy, 🔵 medium, 🟢 light)"))
        for t in tests:
            avail = is_available(t)
            label = f"{'⚠️ ' if not avail else ''}{t['label']}  ({t.get('default_duration', '?')}s)"
            btn = Button(label, id=f"run_{t['id']}", variant="primary", classes=f"test-btn intensity-{t.get('intensity','medium')}")
            if not avail:
                btn.disabled = True
            await panel.mount(btn)
            # Açıklama
            await panel.mount(Static(f"  ↳ {t['description']}", classes="text-muted"))

    async def run_catalog_test(self, test_def: dict) -> None:
        """Yeni catalog test'i çalıştır + sonucu runner.results'e koy + AI'a gönder."""
        log_widget = self.query_one("#test-log", Log)
        log_widget.write_line(f"\n[BİLGİ] {test_def['label']} başlatılıyor (yoğunluk: {test_def.get('intensity','?')}, süre: {test_def.get('default_duration','?')}s)...")
        self.runner.clear_results()

        # Test fn imzası: async fn(duration: int, update_callback) -> TestResult
        try:
            result = await test_def["fn"](test_def.get("default_duration", 60), self.update_test_ui)
            # TestResult.log + metrics → runner.results'e yaz (string)
            log_text = getattr(result, "log", "") or ""
            metrics = getattr(result, "metrics", {}) or {}
            summary = getattr(result, "summary", "") or ""
            status = getattr(result, "status", "pass")
            combined = f"STATUS: {status}\nSUMMARY: {summary}\nMETRICS: {metrics}\n\n{log_text}"
            self.runner.results[test_def["id"]] = combined[:60000]
            log_widget.write_line(f"[BİLGİ] {test_def['label']} tamamlandı: {status} — {summary}")
        except Exception as e:
            self.runner.results[test_def["id"]] = f"HATA: {e}"
            log_widget.write_line(f"[HATA] {test_def['label']}: {e}")

        # Otomatik AI analizi
        await self.run_ai_analysis(test_id=test_def["id"])

    async def run_preset(self, preset_key: str) -> None:
        """Bir test paketini sırayla çalıştır, her testin sonucunu runner.results'e koy + AI'a yolla."""
        log_widget = self.query_one("#test-log", Log)
        p = PRESETS.get(preset_key)
        if not p:
            log_widget.write_line(f"[HATA] Preset bulunamadı: {preset_key}")
            return

        items = preset_resolve(preset_key)
        total_sec = sum(d for _, d in items)
        log_widget.write_line("\n" + "═" * 55)
        log_widget.write_line(f"📦 PAKET BAŞLATILIYOR: {p['label']}")
        log_widget.write_line(f"   {p['description']}")
        log_widget.write_line(f"   Toplam süre: ~{preset_format_duration(total_sec)}  |  Test sayısı: {len(items)}")
        log_widget.write_line("═" * 55)

        self.runner.clear_results()
        for idx, (t, dur) in enumerate(items, 1):
            log_widget.write_line(f"\n[{idx}/{len(items)}] {t['label']}  ({dur}s, {t.get('intensity','?')})")
            try:
                result = await t["fn"](dur, self.update_test_ui)
                log_text = getattr(result, "log", "") or ""
                summary = getattr(result, "summary", "") or ""
                status = getattr(result, "status", "pass")
                metrics = getattr(result, "metrics", {}) or {}
                self.runner.results[t["id"]] = f"STATUS: {status}\nSUMMARY: {summary}\nMETRICS: {metrics}\n\n{log_text}"[:60000]
                log_widget.write_line(f"  → {status}: {summary}")
            except Exception as e:
                self.runner.results[t["id"]] = f"HATA: {e}"
                log_widget.write_line(f"  → HATA: {e}")

        log_widget.write_line("\n" + "═" * 55)
        log_widget.write_line(f"✅ {p['label']} TAMAMLANDI — AI ile nokta atışı arıza analizi...")
        log_widget.write_line("═" * 55)
        await self.run_ai_analysis(test_id=f"preset_{preset_key}")

    def on_button_pressed(self, event: Button.Pressed) -> None:
        button_id = event.button.id or ""

        # ── Test Paketleri (preset_quick / preset_normal / preset_hammer / preset_hardcore) ──
        if button_id.startswith("preset_"):
            preset_key = button_id[7:]
            if preset_key in PRESETS:
                self.run_worker(self.run_preset(preset_key), exclusive=True)
            return

        # ── Eski btn_run_all uyumluluğu (kullanılmıyor ama korunsun) ───
        if button_id == "btn_run_all":
            self.run_worker(self.run_all_tests_workflow(), exclusive=True)
            return

        # ── Hızlı donanım dump (boot sırasında zaten yapılır, manuel re-trigger) ─
        if button_id == "btn_quick_dump":
            self.run_worker(self.collect_and_submit_inventory(), exclusive=False)
            return

        # ── Kategori seçimi: cat_<slug> ────────────────────────────────
        if button_id.startswith("cat_"):
            slug = button_id[4:]
            # Slug → kategori adı (ters mapping)
            cats = get_categories()
            for cat_name in cats.keys():
                if self._slug(cat_name) == slug:
                    self.current_category = cat_name
                    self.run_worker(self.populate_test_panel(cat_name), exclusive=False)
                    return
            return

        # ── Test çalıştır: run_<test_id> ───────────────────────────────
        if button_id.startswith("run_"):
            test_id = button_id[4:]
            test_def = next((t for t in TEST_CATALOG if t["id"] == test_id), None)
            if test_def:
                self.run_worker(self.run_catalog_test(test_def), exclusive=True)
            return

if __name__ == "__main__":
    app = DiagnosticOS()
    app.run()
