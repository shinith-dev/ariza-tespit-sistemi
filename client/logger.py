"""
Diagnostic OS — Crash-Safe Logger
=================================
Tüm log'lar üç noktaya **aynı anda + her satır sonrası fsync** ile yazılır:

  1. /tmp/diagnostic_logs/client.log   → hızlı runtime erişim
  2. /var/log/diagnostic/client.log     → persistent (varsa)
  3. <USB_MOUNT>/diagnostic_logs/...    → USB'de kalıcı (crash-safe ana hedef)

Her log satırı yazıldığında fsync() çağrılır → kernel buffer'a güvenmez.
Sistem aniden çökse bile son satır diske inmiş olur.
"""

import logging
import os
import sys
from datetime import datetime


class FsyncFileHandler(logging.FileHandler):
    """
    FileHandler + her emit sonrası os.fsync() — crash-safe.
    Sistem aniden donsa bile son satır diske yazılmış olur.
    """
    def emit(self, record):
        super().emit(record)
        try:
            self.stream.flush()
            os.fsync(self.stream.fileno())
        except Exception:
            # fsync'in başarısız olması logger'ı durdurmamalı
            pass


def _detect_usb_log_dir() -> str | None:
    """USB üzerinde yazılabilir bir log dizini arar. Yoksa None döner."""
    candidates = [
        "/cdrom/diagnostic_logs",
        "/run/media/diagnostic/diagnostic_logs",
        "/media/usb/diagnostic_logs",
        "/mnt/usb/diagnostic_logs",
    ]
    for path in candidates:
        try:
            os.makedirs(path, exist_ok=True)
            test_file = os.path.join(path, ".write_test")
            with open(test_file, "w") as f:
                f.write("ok")
                f.flush()
                os.fsync(f.fileno())
            os.remove(test_file)
            return path
        except Exception:
            continue
    return None


def _detect_persistent_dir() -> str | None:
    """Sistem üzerinde kalıcı bir log dizini arar (/var/log/diagnostic)."""
    target = "/var/log/diagnostic"
    try:
        os.makedirs(target, exist_ok=True)
        # writability check
        test = os.path.join(target, ".write_test")
        with open(test, "w") as f:
            f.write("ok")
        os.remove(test)
        return target
    except Exception:
        return None


def _make_handler(directory: str, filename: str, formatter: logging.Formatter) -> FsyncFileHandler | None:
    try:
        os.makedirs(directory, exist_ok=True)
        path = os.path.join(directory, filename)
        h = FsyncFileHandler(path, mode="a", encoding="utf-8")
        h.setLevel(logging.DEBUG)
        h.setFormatter(formatter)
        return h
    except Exception:
        return None


def setup_client_logger(name: str) -> logging.Logger:
    logger = logging.getLogger(name)
    if logger.handlers:
        return logger

    logger.setLevel(logging.DEBUG)
    formatter = logging.Formatter(
        "%(asctime)s.%(msecs)03d - [%(levelname)s] - %(name)s - %(message)s",
        datefmt="%Y-%m-%d %H:%M:%S",
    )

    # MAC-based filename (main.py'de daha sonra ayrı dosya zaten yazılıyor; logger genel)
    session_id = datetime.now().strftime("%Y%m%d_%H%M%S")
    log_filename = f"diagnostic_{session_id}.log"

    # 1) Local /tmp (her zaman çalışır, hızlı)
    tmp_dir = "/tmp/diagnostic_logs" if os.name != "nt" else os.path.join(
        os.environ.get("TEMP", "."), "diagnostic_logs"
    )
    h_tmp = _make_handler(tmp_dir, "client.log", formatter)
    if h_tmp:
        logger.addHandler(h_tmp)

    # 2) Persistent /var/log/diagnostic (sistem üstünde, ISO'da tmpfs olabilir)
    persistent_dir = _detect_persistent_dir()
    if persistent_dir:
        h_pers = _make_handler(persistent_dir, "client.log", formatter)
        if h_pers:
            logger.addHandler(h_pers)

    # 3) USB — KRİTİK crash-safe hedef
    usb_dir = _detect_usb_log_dir()
    if usb_dir:
        h_usb = _make_handler(usb_dir, log_filename, formatter)
        if h_usb:
            logger.addHandler(h_usb)
            logger.info(f"USB crash-safe log aktif: {usb_dir}/{log_filename}")
        else:
            logger.warning("USB dizini bulundu ama yazılamadı.")
    else:
        logger.warning("USB log dizini bulunamadı — sadece /tmp ve /var/log kullanılacak.")

    # Console (stderr) — debug için
    if os.name != "nt":
        console = logging.StreamHandler(sys.stderr)
        console.setLevel(logging.WARNING)
        console.setFormatter(formatter)
        logger.addHandler(console)

    return logger


client_logger = setup_client_logger("diagnostic_client")
