"""
Diagnostic OS — Windows Hata Hasatçısı (Windows Crash Harvester)
================================================================

Çift-boot edilen sistemde Windows partition'ını **read-only** mount edip
çökme/kararlılık delillerini toplar:

  • Minidump dosyaları   → C:\\Windows\\Minidump\\*.dmp (metadata + ilk 256 byte header)
  • Memory dump          → C:\\Windows\\MEMORY.DMP (sadece varlığı + boyut + tarih)
  • WER (Windows Error Reporting)
                         → C:\\ProgramData\\Microsoft\\Windows\\WER\\ReportArchive\\*\\Report.wer
                         → C:\\ProgramData\\Microsoft\\Windows\\WER\\ReportQueue\\*\\Report.wer
  • LiveKernelReports    → C:\\Windows\\LiveKernelReports\\*.dmp (metadata)
  • Setup logs           → C:\\Windows\\Logs\\CBS\\CBS.log (son 4 KB)
                         → C:\\Windows\\Logs\\DISM\\dism.log (son 4 KB)
  • Event Log dosya boyutları → System.evtx, Application.evtx (parse etmeyiz, AI'ya
                          metadata olarak yollarız — büyük dosyaları evtx-dump
                          binary'si varsa parse edebiliriz; yoksa boyut + son değişim)

Tüm veri ham olarak backend `/api/client/windows-dump` endpoint'ine yollanır
ve AI tarafında nokta-atışı analiz edilir.

Çalışma şekli:
  1. /sys/block taranır, NTFS imzalı tüm partition'lar bulunur (blkid + lsblk)
  2. ntfs-3g ile geçici dizine **read-only** mount edilir (sudo gerekir)
  3. Yukarıdaki dosyalar/dizinler taranır, içerikleri okunur (binary için sadece header)
  4. Bir dict döner: {win_root, minidumps, memory_dump, wer_reports, livekernel, cbs_tail, evtx_meta}
  5. unmount edilir

Bu modül **boot zamanı otomatik** olarak main.py içinden çağrılabilir veya TUI'den
manuel tetiklenebilir.
"""
from __future__ import annotations
import asyncio
import os
import re
import json
import shutil
import subprocess
import tempfile
from pathlib import Path
from typing import Any

WINDOWS_MARKERS = [
    "Windows/System32/config/SYSTEM",
    "Windows/System32/winload.efi",
    "Windows/explorer.exe",
]

MAX_FILE_BYTES = 8 * 1024          # binary header için
MAX_LOG_TAIL_BYTES = 4 * 1024      # text log son N byte
MAX_TOTAL_BYTES = 256 * 1024       # backend'e gönderilecek toplam payload üst sınırı


# ─────────────────────────────────────────────────────────────────────
# Yardımcılar
# ─────────────────────────────────────────────────────────────────────

async def _run(cmd: list[str], timeout: float = 10.0) -> tuple[int, str, str]:
    try:
        proc = await asyncio.create_subprocess_exec(
            *cmd,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        try:
            out, err = await asyncio.wait_for(proc.communicate(), timeout=timeout)
        except asyncio.TimeoutError:
            proc.kill()
            return 124, "", "timeout"
        return proc.returncode or 0, out.decode("utf-8", "replace"), err.decode("utf-8", "replace")
    except Exception as e:
        return -1, "", str(e)


async def _list_ntfs_partitions() -> list[str]:
    """blkid çıktısından TYPE=ntfs olan tüm device path'leri döner."""
    rc, out, _ = await _run(["blkid"])
    if rc != 0:
        return []
    devs = []
    for line in out.splitlines():
        if 'TYPE="ntfs"' in line.lower() or 'type="ntfs"' in line:
            m = re.match(r'^([^:]+):', line)
            if m:
                devs.append(m.group(1).strip())
    return devs


def _is_windows_root(mount_dir: str) -> bool:
    return any(os.path.exists(os.path.join(mount_dir, m)) for m in WINDOWS_MARKERS)


async def _mount_ro(dev: str, mount_dir: str) -> bool:
    """ntfs-3g ile RO mount."""
    rc, _, err = await _run(
        ["sudo", "mount", "-t", "ntfs-3g", "-o", "ro,noatime", dev, mount_dir],
        timeout=15.0,
    )
    if rc != 0:
        # Fallback: standart ntfs sürücüsü
        rc2, _, _ = await _run(
            ["sudo", "mount", "-t", "ntfs", "-o", "ro", dev, mount_dir],
            timeout=15.0,
        )
        return rc2 == 0
    return True


async def _umount(mount_dir: str) -> None:
    await _run(["sudo", "umount", mount_dir], timeout=10.0)


def _safe_read_bytes(path: str, max_bytes: int) -> dict[str, Any]:
    try:
        st = os.stat(path)
        with open(path, "rb") as f:
            head = f.read(max_bytes)
        return {
            "path": path,
            "size": st.st_size,
            "mtime": int(st.st_mtime),
            "head_hex": head[:512].hex(),
            "head_ascii": head[:max_bytes].decode("latin-1", "replace")[:max_bytes],
        }
    except Exception as e:
        return {"path": path, "error": str(e)}


def _safe_read_tail(path: str, max_bytes: int) -> dict[str, Any]:
    try:
        st = os.stat(path)
        with open(path, "rb") as f:
            if st.st_size > max_bytes:
                f.seek(-max_bytes, os.SEEK_END)
            tail = f.read(max_bytes)
        return {
            "path": path,
            "size": st.st_size,
            "mtime": int(st.st_mtime),
            "tail": tail.decode("utf-8", "replace"),
        }
    except Exception as e:
        return {"path": path, "error": str(e)}


# ─────────────────────────────────────────────────────────────────────
# Ana toplayıcılar
# ─────────────────────────────────────────────────────────────────────

def _collect_minidumps(win_root: str) -> list[dict]:
    out = []
    d = os.path.join(win_root, "Windows", "Minidump")
    if not os.path.isdir(d):
        return out
    try:
        files = sorted(os.listdir(d), reverse=True)[:20]  # son 20 dump
    except Exception:
        return out
    for name in files:
        if not name.lower().endswith(".dmp"):
            continue
        out.append(_safe_read_bytes(os.path.join(d, name), MAX_FILE_BYTES))
    return out


def _collect_memory_dump(win_root: str) -> dict | None:
    p = os.path.join(win_root, "Windows", "MEMORY.DMP")
    if not os.path.exists(p):
        return None
    # Tüm MEMORY.DMP gigabayt olabilir — sadece metadata + ilk 256 byte
    return _safe_read_bytes(p, MAX_FILE_BYTES)


def _collect_wer_reports(win_root: str) -> list[dict]:
    out = []
    bases = [
        os.path.join(win_root, "ProgramData", "Microsoft", "Windows", "WER", "ReportArchive"),
        os.path.join(win_root, "ProgramData", "Microsoft", "Windows", "WER", "ReportQueue"),
    ]
    for base in bases:
        if not os.path.isdir(base):
            continue
        try:
            sub = sorted(os.listdir(base), reverse=True)[:15]
        except Exception:
            continue
        for s in sub:
            wer = os.path.join(base, s, "Report.wer")
            if os.path.exists(wer):
                out.append(_safe_read_tail(wer, 8 * 1024))
    return out


def _collect_livekernel(win_root: str) -> list[dict]:
    out = []
    d = os.path.join(win_root, "Windows", "LiveKernelReports")
    if not os.path.isdir(d):
        return out
    try:
        for entry in os.listdir(d)[:10]:
            full = os.path.join(d, entry)
            if os.path.isfile(full):
                out.append(_safe_read_bytes(full, MAX_FILE_BYTES))
            elif os.path.isdir(full):
                # Alt dizinde .dmp ara
                try:
                    for sub in os.listdir(full)[:5]:
                        if sub.lower().endswith(".dmp"):
                            out.append(_safe_read_bytes(os.path.join(full, sub), MAX_FILE_BYTES))
                except Exception:
                    pass
    except Exception:
        pass
    return out


def _collect_setup_logs(win_root: str) -> dict:
    out = {}
    candidates = {
        "CBS.log":  os.path.join(win_root, "Windows", "Logs", "CBS", "CBS.log"),
        "dism.log": os.path.join(win_root, "Windows", "Logs", "DISM", "dism.log"),
        "setupact.log": os.path.join(win_root, "Windows", "Panther", "setupact.log"),
    }
    for k, p in candidates.items():
        if os.path.exists(p):
            out[k] = _safe_read_tail(p, MAX_LOG_TAIL_BYTES)
    return out


def _collect_evtx_meta(win_root: str) -> list[dict]:
    """Event Log .evtx dosyalarının metadata'sı. Parse şart değil — AI dosya boyutu/tarih ile
    eşleştirip 'son haftada 17 system event' gibi anlamlı çıkarım yapabilir."""
    out = []
    d = os.path.join(win_root, "Windows", "System32", "winevt", "Logs")
    if not os.path.isdir(d):
        return out
    important = ["System.evtx", "Application.evtx", "Microsoft-Windows-Kernel-Power%4Operational.evtx",
                 "Microsoft-Windows-WHEA-Logger%4Errors.evtx",
                 "Microsoft-Windows-StorageSpaces-Driver%4Operational.evtx"]
    for name in important:
        p = os.path.join(d, name)
        if os.path.exists(p):
            try:
                st = os.stat(p)
                out.append({"name": name, "size": st.st_size, "mtime": int(st.st_mtime)})
            except Exception:
                pass
    # evtx_dump binary'si varsa System.evtx'in son ~100 event'ini parse et
    if shutil.which("evtx_dump"):
        try:
            sys_evtx = os.path.join(d, "System.evtx")
            if os.path.exists(sys_evtx):
                proc = subprocess.run(
                    ["evtx_dump", "-o", "jsonl", sys_evtx],
                    capture_output=True, text=True, timeout=20,
                )
                # Sondan ~100 satır al
                lines = proc.stdout.strip().split("\n")[-100:]
                out.append({"name": "System.evtx_tail_jsonl", "events": lines})
        except Exception:
            pass
    return out


# ─────────────────────────────────────────────────────────────────────
# Top-level — Tüm pipeline
# ─────────────────────────────────────────────────────────────────────

async def harvest_windows() -> dict:
    """
    Tüm NTFS partition'ları tarar, Windows root'unu bulur, hata kanıtlarını toplar.

    Dönüş:
      {
        "found": bool,
        "win_root_device": "/dev/sda3",
        "win_root_label":  "Windows",
        "windows_version": "Detected from registry hint (best-effort)",
        "minidumps":   [...],
        "memory_dump": {...} | null,
        "wer_reports": [...],
        "livekernel":  [...],
        "setup_logs":  {...},
        "evtx_meta":   [...],
        "collection_ts": "...",
        "size_bytes":  N,
      }
    """
    result: dict[str, Any] = {
        "found": False,
        "win_root_device": None,
        "minidumps": [],
        "memory_dump": None,
        "wer_reports": [],
        "livekernel": [],
        "setup_logs": {},
        "evtx_meta": [],
        "errors": [],
    }

    # Linux dışında çalıştırma (Windows test ortamında) — boş dön
    if not os.path.exists("/sys/block"):
        result["errors"].append("Not a Linux host — Windows partition tarama atlandı.")
        return result

    parts = await _list_ntfs_partitions()
    if not parts:
        result["errors"].append("NTFS partition bulunamadı.")
        return result

    mount_dir = tempfile.mkdtemp(prefix="win_harvest_")
    try:
        for dev in parts:
            mounted = await _mount_ro(dev, mount_dir)
            if not mounted:
                result["errors"].append(f"{dev}: mount başarısız")
                continue

            try:
                if _is_windows_root(mount_dir):
                    result["found"] = True
                    result["win_root_device"] = dev
                    result["minidumps"]   = _collect_minidumps(mount_dir)
                    result["memory_dump"] = _collect_memory_dump(mount_dir)
                    result["wer_reports"] = _collect_wer_reports(mount_dir)
                    result["livekernel"]  = _collect_livekernel(mount_dir)
                    result["setup_logs"]  = _collect_setup_logs(mount_dir)
                    result["evtx_meta"]   = _collect_evtx_meta(mount_dir)
                    break  # ilk Windows root yeterli
            finally:
                await _umount(mount_dir)
    finally:
        try:
            os.rmdir(mount_dir)
        except Exception:
            pass

    # Payload boyut yönetimi
    payload_str = json.dumps(result, default=str)
    if len(payload_str) > MAX_TOTAL_BYTES:
        # Minidump head_ascii'lerini kıs
        for d in result.get("minidumps", []):
            if "head_ascii" in d:
                d["head_ascii"] = d["head_ascii"][:512]
        for d in result.get("livekernel", []):
            if "head_ascii" in d:
                d["head_ascii"] = d["head_ascii"][:512]

    result["size_bytes"] = len(json.dumps(result, default=str))
    return result


if __name__ == "__main__":
    # Standalone test
    out = asyncio.run(harvest_windows())
    print(json.dumps(out, indent=2, default=str)[:4000])
