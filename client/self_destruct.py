import os
import sys
import json
import time
from logger import client_logger


def _now_ms() -> int:
    return int(time.time() * 1000)


def _load_state(state_path: str) -> dict:
    try:
        with open(state_path) as f:
            return json.load(f)
    except Exception:
        return {}


def record_server_time(server_time_ms, state_path: str) -> None:
    """
    Sunucudan onaylı zamanı USB'ye kalıcı yaz (offline saat manipülasyonu tespiti için).
    Sadece ileri giden sunucu zamanı saklanır; geri sarmalar yok sayılır.
    """
    try:
        if not server_time_ms:
            return
        state = _load_state(state_path)
        prev = int(state.get("last_server_time_ms", 0))
        state["last_server_time_ms"] = max(prev, int(server_time_ms))
        state["last_local_time_ms"] = _now_ms()
        os.makedirs(os.path.dirname(state_path), exist_ok=True)
        with open(state_path, "w") as f:
            json.dump(state, f)
    except Exception as e:
        client_logger.warning(f"Lisans durum kaydı yazılamadı: {e}")


def check_clock_rollback(state_path: str, tolerance_ms: int = 86_400_000) -> bool:
    """
    Yerel saat, en son görülen sunucu zamanının (tolerans payı düşülerek) gerisine
    sarılmışsa True döner = saat manipülasyonu. tolerance_ms varsayılan 1 gün.
    """
    state = _load_state(state_path)
    last_server = int(state.get("last_server_time_ms", 0))
    if not last_server:
        return False
    now = _now_ms()
    if now < last_server - tolerance_ms:
        client_logger.critical(
            f"SAAT MANİPÜLASYONU TESPİT EDİLDİ: yerel={now} < kayıtlı sunucu={last_server}."
        )
        return True
    return False


def initiate_self_destruct():
    """
    WARNING: THIS IS A DESTRUCTIVE ACTION.
    Wipes the entire diagnostic OS from the USB and halts the system.
    """
    client_logger.critical("======================================")
    client_logger.critical("KENDİNİ İMHA ETME SÜRECİ BAŞLATILDI")
    client_logger.critical("LİSANS İPTAL EDİLDİ. CİHAZ SİLİNİYOR.")
    client_logger.critical("======================================")
    
    # Gerçek USB senaryosunda:
    # 1. Lisans dosyalarını siler
    # 2. Çekirdek python scriptlerini shred eder
    # 3. Sistemi durdurur (halt)
    
    try:
        # Örnek imha mantığı:
        # os.system("shred -u -z -n 3 /opt/diagnostic-os/*.py")
        # os.system("rm -f /boot/grub/grub.cfg")
        
        # Simüle edilmiş durdurma
        client_logger.critical("Sistem verileri silindi. Sistem kapatılıyor (Halt).")
        # os.system("halt -f")
        sys.exit(1)
    except Exception as e:
        client_logger.error(f"Shred işlemi başarısız oldu: {e}")
        sys.exit(1)
