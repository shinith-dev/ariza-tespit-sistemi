"""
Diagnostic OS — Full Hardware Inventory Collector
==================================================
Sistemdeki TÜM donanım bilgisini topla:
  • CPU       → lscpu, /proc/cpuinfo
  • Memory    → dmidecode -t memory, /proc/meminfo
  • Mobo/BIOS → dmidecode -t baseboard / -t bios / -t system
  • PCI       → lspci -vvv -nn
  • USB       → lsusb -v
  • Disks     → lsblk -J, smartctl -i, nvme list
  • GPU       → glxinfo, vulkaninfo, /sys/class/drm
  • Network   → ip -j addr, ethtool
  • Sensors   → /sys/class/hwmon snapshot
  • Kernel    → uname -a, /proc/version

Çıktı: tek bir JSON objesi → backend'e POST edilir, AI uygunluk analizi tetiklenir.
"""
import asyncio
import json
import os
import re
import subprocess
from datetime import datetime, timezone


async def _cmd(args: list[str], timeout: float = 15.0) -> str:
    """Subprocess çağrısı; başarısızsa boş string döner."""
    try:
        proc = await asyncio.create_subprocess_exec(
            *args, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
        )
        out, _ = await asyncio.wait_for(proc.communicate(), timeout=timeout)
        return out.decode(errors="replace")
    except Exception:
        return ""


def _read(path: str, max_bytes: int = 65536) -> str:
    try:
        with open(path, "r", errors="replace") as f:
            return f.read(max_bytes)
    except Exception:
        return ""


def _parse_meminfo() -> dict:
    out = {}
    text = _read("/proc/meminfo", 4096)
    for line in text.splitlines():
        if ":" in line:
            k, v = line.split(":", 1)
            out[k.strip()] = v.strip()
    return out


def _parse_cpuinfo() -> dict:
    text = _read("/proc/cpuinfo", 65536)
    processors = []
    cur = {}
    for line in text.splitlines():
        if not line.strip():
            if cur:
                processors.append(cur)
                cur = {}
            continue
        if ":" in line:
            k, v = line.split(":", 1)
            cur[k.strip()] = v.strip()
    if cur:
        processors.append(cur)
    # Sade summary
    if processors:
        first = processors[0]
        return {
            "count": len(processors),
            "model_name": first.get("model name", ""),
            "vendor_id": first.get("vendor_id", ""),
            "cpu_mhz": first.get("cpu MHz", ""),
            "cache_size": first.get("cache size", ""),
            "cores": first.get("cpu cores", ""),
            "flags": first.get("flags", "").split(),
            "bugs": first.get("bugs", "").split(),
        }
    return {}


def _parse_dmidecode_memory(text: str) -> list[dict]:
    """dmidecode -t memory çıktısından sadece kurulu DIMM'leri."""
    modules = []
    current = None
    for line in text.splitlines():
        s = line.strip()
        if s.startswith("Memory Device"):
            if current and current.get("Size") and "No Module" not in current.get("Size", ""):
                modules.append(current)
            current = {}
            continue
        if current is None:
            continue
        if ":" in s:
            k, v = s.split(":", 1)
            current[k.strip()] = v.strip()
    if current and current.get("Size") and "No Module" not in current.get("Size", ""):
        modules.append(current)
    return modules


def _parse_lspci(text: str) -> list[dict]:
    """lspci -nn çıktısını parse et: her satır bir cihaz."""
    devices = []
    for line in text.splitlines():
        m = re.match(r"^([0-9a-f:.]+)\s+([^:]+):\s*(.+)$", line, re.IGNORECASE)
        if m:
            slot, cls, desc = m.groups()
            devices.append({"slot": slot, "class": cls.strip(), "device": desc.strip()})
    return devices


def _parse_lsblk(text: str) -> list[dict]:
    try:
        return json.loads(text).get("blockdevices", [])
    except Exception:
        return []


def _detect_gpus_sysfs() -> list[dict]:
    """`/sys/class/drm/cardX/device/{vendor,device,uevent}` üzerinden GPU listesi."""
    gpus = []
    try:
        for entry in os.listdir("/sys/class/drm"):
            if re.match(r"^card\d+$", entry):
                dev = f"/sys/class/drm/{entry}/device"
                vendor = _read(f"{dev}/vendor").strip()
                device = _read(f"{dev}/device").strip()
                uevent = _read(f"{dev}/uevent")
                driver = ""
                pci_id = ""
                for ln in uevent.splitlines():
                    if ln.startswith("DRIVER="):
                        driver = ln.split("=", 1)[1].strip()
                    elif ln.startswith("PCI_ID="):
                        pci_id = ln.split("=", 1)[1].strip()
                gpus.append({
                    "node": entry,
                    "vendor_id": vendor,
                    "device_id": device,
                    "pci_id": pci_id,
                    "driver": driver,
                })
    except Exception:
        pass
    return gpus


async def collect_full_inventory(hwid: str = "", hostname: str = "", mac: str = "") -> dict:
    """Tüm donanım envanterini topla — paralel async subprocess çağrıları."""

    # Paralel başlat
    lscpu_t       = asyncio.create_task(_cmd(["lscpu", "-J"]))
    dmi_mem_t     = asyncio.create_task(_cmd(["dmidecode", "-t", "memory"]))
    dmi_board_t   = asyncio.create_task(_cmd(["dmidecode", "-t", "baseboard"]))
    dmi_bios_t    = asyncio.create_task(_cmd(["dmidecode", "-t", "bios"]))
    dmi_system_t  = asyncio.create_task(_cmd(["dmidecode", "-t", "system"]))
    lspci_t       = asyncio.create_task(_cmd(["lspci", "-nn"]))
    lspci_v_t     = asyncio.create_task(_cmd(["lspci", "-vvv"], timeout=30.0))
    lsusb_t       = asyncio.create_task(_cmd(["lsusb"]))
    lsblk_t       = asyncio.create_task(_cmd(["lsblk", "-J", "-o", "NAME,SIZE,TYPE,MODEL,ROTA,TRAN,SERIAL"]))
    uname_t       = asyncio.create_task(_cmd(["uname", "-a"]))
    ip_addr_t     = asyncio.create_task(_cmd(["ip", "-j", "addr"]))

    # NVMe listesi
    nvme_list_t   = asyncio.create_task(_cmd(["nvme", "list"]))

    # GLX (yalnızca varsa)
    glx_t         = asyncio.create_task(_cmd(["glxinfo", "-B"], timeout=8.0))
    vk_t          = asyncio.create_task(_cmd(["vulkaninfo", "--summary"], timeout=8.0))

    # Beklemeler
    (lscpu_json, dmi_mem, dmi_board, dmi_bios, dmi_system,
     lspci, lspci_v, lsusb, lsblk, uname, ip_addr,
     nvme_list, glx, vk) = await asyncio.gather(
        lscpu_t, dmi_mem_t, dmi_board_t, dmi_bios_t, dmi_system_t,
        lspci_t, lspci_v_t, lsusb_t, lsblk_t, uname_t, ip_addr_t,
        nvme_list_t, glx_t, vk_t,
    )

    inventory = {
        "schema_version": 1,
        "collected_at": datetime.now(timezone.utc).isoformat(),
        "identity": {
            "hwid": hwid,
            "hostname": hostname,
            "mac_address": mac,
        },
        "kernel": uname.strip(),
        "cpu": {
            "proc_cpuinfo": _parse_cpuinfo(),
            "lscpu": _safe_json(lscpu_json),
        },
        "memory": {
            "meminfo": _parse_meminfo(),
            "dimms": _parse_dmidecode_memory(dmi_mem),
        },
        "motherboard": {
            "baseboard_raw": dmi_board.strip(),
            "bios_raw": dmi_bios.strip(),
            "system_raw": dmi_system.strip(),
        },
        "pci": {
            "summary": _parse_lspci(lspci),
            "verbose_excerpt": lspci_v[:20000],  # büyüklük sınırı
        },
        "usb": {
            "devices": [ln.strip() for ln in lsusb.splitlines() if ln.strip()],
        },
        "storage": {
            "lsblk": _parse_lsblk(lsblk),
            "nvme_list": nvme_list.strip(),
        },
        "gpu": {
            "sysfs": _detect_gpus_sysfs(),
            "glxinfo_summary": glx.strip(),
            "vulkan_summary": vk.strip(),
        },
        "network": {
            "ip_addr": _safe_json(ip_addr),
        },
    }

    # SMART bilgisi (her disk için kısa info)
    smart_data = {}
    for dev in inventory["storage"]["lsblk"]:
        name = dev.get("name", "")
        if name and dev.get("type") == "disk":
            smart_out = await _cmd(["smartctl", "-i", f"/dev/{name}"], timeout=8.0)
            if smart_out:
                smart_data[name] = smart_out.strip()
    inventory["storage"]["smart_info"] = smart_data

    return inventory


def _safe_json(text: str):
    try:
        return json.loads(text)
    except Exception:
        return text.strip() if text else None


async def save_local_inventory(inv: dict, path: str = "/var/lib/diagnostic/inventory.json") -> bool:
    """Envanteri local'e fsync ile kaydet (crash-safe)."""
    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        tmp = path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(inv, f, ensure_ascii=False, indent=2)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
        return True
    except Exception:
        return False
