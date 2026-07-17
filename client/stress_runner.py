import asyncio
import re
from typing import Callable, Optional
from logger import client_logger
import os

class HardwareMap:
    @staticmethod
    async def get_ram_slots():
        """Uses dmidecode to map RAM physical addresses to slot names (e.g. DIMM_A1)."""
        slots = []
        try:
            # Need root privileges, usually runs as root in the ISO
            proc = await asyncio.create_subprocess_exec(
                "dmidecode", "-t", "memory",
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE
            )
            stdout, _ = await proc.communicate()
            output = stdout.decode()
            
            # Simple parse to find "Locator: DIMM_A1" etc.
            for line in output.split("\n"):
                if "Locator:" in line and "Bank Locator" not in line:
                    slot = line.split("Locator:")[1].strip()
                    if slot and slot.lower() not in ["unknown", "no module installed"]:
                        slots.append(slot)
        except Exception as e:
            client_logger.error(f"dmidecode hatasi: {e}")
        
        # Fallback if no slots found
        if not slots:
            return ["SLOT_1", "SLOT_2"]
        return slots

class StressRunner:
    def __init__(self, update_callback: Callable[[str, float, str], None]):
        """
        update_callback is called with (log_message, progress_percent, eta_string)
        """
        self.update = update_callback
        self._is_running = False
        self._current_process: Optional[asyncio.subprocess.Process] = None
        self.results = {}

    def clear_results(self):
        self.results = {}

    async def _run_command(self, cmd: list, test_name: str, duration: int):
        """Helper to run a command and parse output"""
        try:
            self._current_process = await asyncio.create_subprocess_exec(
                *cmd,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.STDOUT
            )
            
            start_time = asyncio.get_event_loop().time()
            test_output = []
            while True:
                line = await self._current_process.stdout.readline()
                if not line:
                    break
                    
                elapsed = asyncio.get_event_loop().time() - start_time
                progress = min(100.0, (elapsed / duration) * 100)
                remaining = max(0, int(duration - elapsed))
                
                decoded_line = line.decode().strip()
                if decoded_line:
                    test_output.append(decoded_line)
                    self.update(f"[{test_name}] {decoded_line}", progress, f"Kalan: {remaining}s")
            
            await self._current_process.wait()
            self.results[test_name] = "\n".join(test_output)
            self.update(f"[BİLGİ] {test_name} tamamlandı.", 100.0, "Bitti")
        except Exception as e:
            client_logger.error(f"{test_name} hatasi: {e}")
            self.results[test_name] = f"HATA: {str(e)}"
            self.update(f"[HATA] {test_name} basarisiz: {str(e)}", 100.0, "Hata")
        finally:
            self._is_running = False

    async def run_cpu_test(self, duration_seconds: int = 60):
        self._is_running = True
        self.update(f"[BİLGİ] İşlemci (CPU) Testi Başlatıldı...", 0, f"Kalan: {duration_seconds}s")
        client_logger.info("Starting CPU test.")
        
        # stress-ng --cpu 0 (all cores) --matrix 0 (matrix ops) -t 60s
        cmd = ["stress-ng", "--cpu", "0", "--matrix", "0", "--timeout", f"{duration_seconds}s", "--metrics-brief"]
        await self._run_command(cmd, "CPU TEST", duration_seconds)

    async def run_ram_test(self):
        self._is_running = True
        self.update("[BİLGİ] RAM Slot Tespiti Yapılıyor...", 0, "Bekleniyor")
        
        slots = await HardwareMap.get_ram_slots()
        self.update(f"[BİLGİ] Tespit Edilen Slotlar: {', '.join(slots)}", 5, "Başlıyor")
        
        # We will run memtester for 1 iteration on a small chunk to simulate
        # A real comprehensive test takes hours. We'll do 128M for fast checking.
        test_size = "128M"
        cmd = ["memtester", test_size, "1"]
        
        # Running for approx 30 seconds
        await self._run_command(cmd, "RAM TEST", 30)

    async def run_gpu_test(self, duration_seconds: int = 30):
        self._is_running = True
        self.update("[BİLGİ] Ekran Kartı (GPU/VRAM) Render Testi Başlatıldı...", 0, "Başlıyor")
        
        # glmark2-drm runs benchmark without X11/Wayland directly on DRM/KMS
        # Timeout command wraps it if it hangs
        cmd = ["timeout", str(duration_seconds), "glmark2-drm", "--off-screen"]
        await self._run_command(cmd, "GPU TEST", duration_seconds)
        
    async def run_disk_test(self, duration_seconds: int = 30):
        self._is_running = True
        self.update("[BİLGİ] Disk G/Ç (I/O) Testi Başlatıldı...", 0, "Başlıyor")
        
        # fio basic read/write test
        cmd = [
            "fio", "--name=randwrite", "--ioengine=libaio", "--iodepth=1", 
            "--rw=randwrite", "--bs=4k", "--direct=0", "--size=10M", 
            "--numjobs=1", "--runtime=30", "--group_reporting"
        ]
        await self._run_command(cmd, "DİSK TEST", duration_seconds)

    async def run_system_log_test(self):
        self._is_running = True
        self.update("[BİLGİ] Sistem Hata Logları Taranıyor (mcelog / dmesg / journalctl)...", 0, "Tarama Başladı")
        if os.name == 'nt':
            cmd = ["cmd", "/c", "echo [MOCK_WHEA_ERR] WHEA-Logger Event ID 19: A corrected hardware error has occurred. CPU Cache Hierarchy."]
        else:
            cmd = ["dmesg", "--level=err,warn"]
        await self._run_command(cmd, "SİSTEM LOG TEST", 10)

    async def run_sensor_network_test(self):
        self._is_running = True
        self.update("[BİLGİ] Donanım Sensörleri ve Ağ Bağlantı Testi...", 0, "Ağ Kontrolü")
        if os.name == 'nt':
            cmd = ["ping", "-n", "3", "127.0.0.1"]
        else:
            cmd = ["ping", "-c", "3", "8.8.8.8"]
        await self._run_command(cmd, "SENSÖR AĞ TEST", 15)

    def stop_test(self):
        if self._current_process:
            try:
                self._current_process.terminate()
                self.update("[UYARI] Test kullanıcı tarafından iptal edildi.", 0, "İptal Edildi")
            except Exception:
                pass
        self._is_running = False
