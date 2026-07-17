"""
Diagnostic OS — Test Suite Registry
====================================
Tüm testler buradan kategori ağacı şeklinde dışarı verilir.
TUI menüsü ve uzak komut handler'ı bu kataloğu kullanır.

Her test bir dict ile tanımlanır:
  {
    "id":          "cpu_avx",
    "label":       "AVX / AVX2 Stres",
    "category":    "CPU",
    "description": "Kısa açıklama (TUI'de gösterilir)",
    "fn":          async callable(duration:int, update_callback) -> TestResult,
    "default_duration": 60,
    "intensity":   "extreme" | "heavy" | "medium" | "light",
    "requires":    ["stress-ng", "lscpu"],   # ISO'da bulunması gereken binary'ler
  }

TestResult:
  {"status": "pass"|"fail"|"warn"|"skip", "metrics": {...}, "log": "...", "summary": "..."}
"""
from typing import Callable, Any
import asyncio
import shutil

from .base import TestResult, run_command, has_binary
from . import cpu as _cpu
from . import ram as _ram
from . import gpu as _gpu
from . import disk as _disk
from . import psu as _psu
from . import system as _system
from . import render as _render
from . import game_profiles as _games


CATALOG: list[dict] = [
    # ── CPU ────────────────────────────────────────────────────────
    {"id": "cpu_avx",         "label": "AVX / AVX2 / AVX-512 Stres",  "category": "CPU", "intensity": "extreme",
     "description": "İşlemcinin AVX komut setlerini maksimum yükler; ısı + güç pikleri.",
     "fn": _cpu.test_avx, "default_duration": 120, "requires": ["stress-ng"]},

    {"id": "cpu_sse",         "label": "SSE Stres",                  "category": "CPU", "intensity": "heavy",
     "description": "AVX yerine eski SSE komut setleri — orta ısı.",
     "fn": _cpu.test_sse, "default_duration": 120, "requires": ["stress-ng"]},

    {"id": "cpu_small_fft",   "label": "Small FFT (Prime95 tarzı)",  "category": "CPU", "intensity": "extreme",
     "description": "Cache + ALU/FPU torture, RAM minimum.",
     "fn": _cpu.test_small_fft, "default_duration": 120, "requires": ["stress-ng"]},

    {"id": "cpu_large_fft",   "label": "Large FFT",                  "category": "CPU", "intensity": "heavy",
     "description": "CPU + cache + bellek denetleyici yükü.",
     "fn": _cpu.test_large_fft, "default_duration": 120, "requires": ["stress-ng"]},

    {"id": "cpu_blend",       "label": "Blend Test (CPU+RAM)",       "category": "CPU", "intensity": "heavy",
     "description": "CPU ve RAM birlikte yüklenir — genel stabilite.",
     "fn": _cpu.test_blend, "default_duration": 180, "requires": ["stress-ng"]},

    {"id": "cpu_linpack",     "label": "Linpack (LINPACK-Xtreme tarzı)", "category": "CPU", "intensity": "extreme",
     "description": "Matrix çözümü + AVX → maksimum sıcaklık üretir.",
     "fn": _cpu.test_linpack, "default_duration": 120, "requires": ["stress-ng"]},

    {"id": "cpu_int",         "label": "Integer (Tam Sayı)",         "category": "CPU", "intensity": "medium",
     "description": "Tam sayı ALU yükü — oyun benzeri profil.",
     "fn": _cpu.test_integer, "default_duration": 90, "requires": ["stress-ng"]},

    {"id": "cpu_fpu",         "label": "Floating Point (FPU)",       "category": "CPU", "intensity": "heavy",
     "description": "Ondalıklı matematik — bilimsel hesaplama.",
     "fn": _cpu.test_fpu, "default_duration": 90, "requires": ["stress-ng"]},

    {"id": "cpu_thread",      "label": "Thread Test (SMT/HT)",       "category": "CPU", "intensity": "heavy",
     "description": "Çok çekirdek ölçeklenme + HyperThreading stabilitesi.",
     "fn": _cpu.test_threading, "default_duration": 60, "requires": ["stress-ng"]},

    {"id": "cpu_single",      "label": "Single Core",                "category": "CPU", "intensity": "medium",
     "description": "Tek çekirdek peak performans + IPC.",
     "fn": _cpu.test_single_core, "default_duration": 60, "requires": ["stress-ng"]},

    {"id": "cpu_multi",       "label": "Multi Core",                 "category": "CPU", "intensity": "extreme",
     "description": "Tüm çekirdekler tam yük.",
     "fn": _cpu.test_multi_core, "default_duration": 120, "requires": ["stress-ng"]},

    {"id": "cpu_scheduler",   "label": "Scheduler Test",             "category": "CPU", "intensity": "medium",
     "description": "Kernel thread dağıtımı / context switch.",
     "fn": _cpu.test_scheduler, "default_duration": 60, "requires": ["stress-ng"]},

    # ── RAM ────────────────────────────────────────────────────────
    {"id": "ram_memtest_full","label": "MemTest (Tam RAM)",          "category": "RAM", "intensity": "extreme",
     "description": "memtester ile tüm boş RAM'i hücre bazında tarar.",
     "fn": _ram.test_memtest_full, "default_duration": 600, "requires": ["memtester"]},

    {"id": "ram_memory",      "label": "Memory Yazma/Okuma",         "category": "RAM", "intensity": "heavy",
     "description": "RAM yazma/okuma doğrulama — hızlı genel kontrol.",
     "fn": _ram.test_memory_rw, "default_duration": 120, "requires": ["stress-ng"]},

    {"id": "ram_cache",       "label": "Cache Stresi (L1/L2/L3)",    "category": "RAM", "intensity": "heavy",
     "description": "Cache hierarchy stabilitesi + gecikme.",
     "fn": _ram.test_cache, "default_duration": 90, "requires": ["stress-ng"]},

    {"id": "ram_bandwidth",   "label": "Bandwidth (Bant Genişliği)", "category": "RAM", "intensity": "medium",
     "description": "Streaming read/write bant genişliği ölçümü.",
     "fn": _ram.test_bandwidth, "default_duration": 30, "requires": ["mbw"]},

    {"id": "ram_latency",     "label": "Latency (Gecikme)",          "category": "RAM", "intensity": "light",
     "description": "Rastgele erişim gecikmesi ölçümü.",
     "fn": _ram.test_latency, "default_duration": 30, "requires": ["sysbench"]},

    # ── GPU ────────────────────────────────────────────────────────
    {"id": "gpu_3d_render",   "label": "3D Render (OpenGL)",         "category": "GPU", "intensity": "heavy",
     "description": "glmark2-drm — oyun benzeri shader/raster yükü.",
     "fn": _gpu.test_3d_render, "default_duration": 120, "requires": ["glmark2-drm"]},

    {"id": "gpu_shader",      "label": "Shader Pipeline",            "category": "GPU", "intensity": "heavy",
     "description": "Shader compile + execute stabilite.",
     "fn": _gpu.test_shader, "default_duration": 90, "requires": ["glmark2-drm"]},

    {"id": "gpu_vram",        "label": "VRAM Hata Testi",            "category": "GPU", "intensity": "extreme",
     "description": "GPU belleği yazma/okuma doğrulama (OpenCL/Vulkan).",
     "fn": _gpu.test_vram, "default_duration": 180, "requires": ["clinfo"]},

    {"id": "gpu_compute",     "label": "CUDA/OpenCL Compute",        "category": "GPU", "intensity": "heavy",
     "description": "GPGPU performans + compute pipeline.",
     "fn": _gpu.test_compute, "default_duration": 60, "requires": ["clinfo"]},

    {"id": "gpu_artifact",    "label": "Artifact Testi",             "category": "GPU", "intensity": "medium",
     "description": "Render edilen çerçevelerde görsel bozulma kontrolü.",
     "fn": _gpu.test_artifact, "default_duration": 90, "requires": ["glmark2-drm"]},

    {"id": "gpu_power_virus", "label": "Power Virus (FurMark tarzı)","category": "GPU", "intensity": "extreme",
     "description": "GPU'yu maksimum güç tüketimine zorlar — DİKKAT: termal risk.",
     "fn": _gpu.test_power_virus, "default_duration": 120, "requires": ["glmark2-drm"]},

    {"id": "gpu_raster",      "label": "Rasterization",              "category": "GPU", "intensity": "medium",
     "description": "Klasik grafik işleme yükü.",
     "fn": _gpu.test_rasterization, "default_duration": 60, "requires": ["glmark2-drm"]},

    # ── PSU ────────────────────────────────────────────────────────
    {"id": "psu_combo",       "label": "PSU Kombo Yük (CPU+GPU)",    "category": "PSU", "intensity": "extreme",
     "description": "CPU ve GPU eş zamanlı maksimum → PSU kapasite testi.",
     "fn": _psu.test_combo_load, "default_duration": 180, "requires": ["stress-ng"]},

    {"id": "psu_transient",   "label": "Transient Load (Ani Yük)",   "category": "PSU", "intensity": "heavy",
     "description": "Ani yük değişimlerine PSU tepkisi.",
     "fn": _psu.test_transient, "default_duration": 120, "requires": ["stress-ng"]},

    {"id": "psu_voltage",     "label": "Voltage Stability",          "category": "PSU", "intensity": "medium",
     "description": "12V/5V/3.3V dalgalanma ölçümü (hwmon).",
     "fn": _psu.test_voltage_stability, "default_duration": 60, "requires": []},

    # ── DISK ───────────────────────────────────────────────────────
    {"id": "disk_seq",        "label": "Sequential Read/Write",      "category": "DISK", "intensity": "heavy",
     "description": "Büyük blok sıralı I/O — hız üst sınırı.",
     "fn": _disk.test_sequential, "default_duration": 60, "requires": ["fio"]},

    {"id": "disk_rand",       "label": "Random Read/Write (4K)",     "category": "DISK", "intensity": "heavy",
     "description": "Küçük blok rastgele I/O — gerçek kullanım.",
     "fn": _disk.test_random, "default_duration": 60, "requires": ["fio"]},

    {"id": "disk_iops",       "label": "IOPS Test",                  "category": "DISK", "intensity": "heavy",
     "description": "Saniyedeki işlem sayısı.",
     "fn": _disk.test_iops, "default_duration": 60, "requires": ["fio"]},

    {"id": "disk_access",     "label": "Access Time (Gecikme)",      "category": "DISK", "intensity": "light",
     "description": "Disk erişim gecikmesi.",
     "fn": _disk.test_access_time, "default_duration": 30, "requires": ["fio"]},

    {"id": "disk_bad_sector", "label": "Bad Sector Tarama (SMART)",  "category": "DISK", "intensity": "medium",
     "description": "SMART long self-test + reallocated sector kontrolü.",
     "fn": _disk.test_bad_sectors, "default_duration": 900, "requires": ["smartctl"]},

    {"id": "disk_endurance",  "label": "SSD Endurance (Stres)",      "category": "DISK", "intensity": "heavy",
     "description": "Uzun süreli yazma yükü + SMART wear-level takibi.",
     "fn": _disk.test_endurance, "default_duration": 300, "requires": ["fio", "smartctl"]},

    # ── SYSTEM ─────────────────────────────────────────────────────
    {"id": "sys_stability",   "label": "Genel Stabilite",            "category": "SİSTEM", "intensity": "extreme",
     "description": "CPU+RAM+Disk birlikte uzun süreli stabilite.",
     "fn": _system.test_stability, "default_duration": 600, "requires": ["stress-ng", "fio"]},

    {"id": "sys_burnin",      "label": "Burn-In (Saatler)",          "category": "SİSTEM", "intensity": "extreme",
     "description": "Yeni sistem burn-in — uzun süreli tam yük.",
     "fn": _system.test_burn_in, "default_duration": 3600, "requires": ["stress-ng"]},

    {"id": "sys_thermal",     "label": "Thermal Davranış",           "category": "SİSTEM", "intensity": "heavy",
     "description": "Yük altında sıcaklık eğrisi çıkarır.",
     "fn": _system.test_thermal, "default_duration": 180, "requires": ["stress-ng"]},

    {"id": "sys_throttling",  "label": "Throttling Kontrolü",        "category": "SİSTEM", "intensity": "heavy",
     "description": "Sıcaklık nedeniyle frekans düşüşü tespiti.",
     "fn": _system.test_throttling, "default_duration": 240, "requires": ["stress-ng"]},

    {"id": "sys_sensors",     "label": "Sensor Monitoring",          "category": "SİSTEM", "intensity": "light",
     "description": "Tüm sensörlerin canlı izlenmesi (rapor üretir).",
     "fn": _system.test_sensor_monitor, "default_duration": 60, "requires": []},

    {"id": "sys_benchmark",   "label": "Benchmark Puanı",            "category": "SİSTEM", "intensity": "heavy",
     "description": "CPU+RAM+Disk birleşik puan üretir.",
     "fn": _system.test_benchmark, "default_duration": 180, "requires": ["sysbench"]},

    # ── RENDER / Profesyonel ───────────────────────────────────────
    {"id": "ren_render",      "label": "CPU Render (Blender tarzı)", "category": "RENDER", "intensity": "extreme",
     "description": "ffmpeg veya ray tracing simülasyonu ile CPU render.",
     "fn": _render.test_render, "default_duration": 180, "requires": ["ffmpeg"]},

    {"id": "ren_encoding",    "label": "Video Encoding (x264/x265)", "category": "RENDER", "intensity": "heavy",
     "description": "ffmpeg ile encode benchmark.",
     "fn": _render.test_encoding, "default_duration": 120, "requires": ["ffmpeg"]},

    {"id": "ren_compression", "label": "Sıkıştırma (7z/zstd)",       "category": "RENDER", "intensity": "medium",
     "description": "7z bench — entropi/algoritma yükü.",
     "fn": _render.test_compression, "default_duration": 60, "requires": ["7z"]},

    {"id": "ren_ai",          "label": "AI / Tensor Yükü",           "category": "RENDER", "intensity": "heavy",
     "description": "BLAS matrix multiply ile AI tensor benzeri yük.",
     "fn": _render.test_ai_tensor, "default_duration": 90, "requires": ["stress-ng"]},

    # ── GAME PROFİLLERİ ────────────────────────────────────────────
    {"id": "game_cs2",        "label": "CS2 Profili (eSports)",      "category": "OYUN", "intensity": "heavy",
     "description": "Düşük çekirdek + yüksek FPS hedefi — eSports tarzı yük.",
     "fn": _games.profile_cs2, "default_duration": 180, "requires": ["stress-ng", "glmark2-drm"]},

    {"id": "game_valorant",   "label": "Valorant Profili (CPU-bound)","category": "OYUN", "intensity": "medium",
     "description": "CPU integer ağırlıklı, küçük thread.",
     "fn": _games.profile_valorant, "default_duration": 180, "requires": ["stress-ng", "glmark2-drm"]},

    {"id": "game_cyberpunk",  "label": "Cyberpunk 2077 Profili (AAA RT)", "category": "OYUN", "intensity": "extreme",
     "description": "Ray tracing benzeri + tüm çekirdek + GPU peak + RAM ağırlıklı.",
     "fn": _games.profile_cyberpunk, "default_duration": 240, "requires": ["stress-ng", "glmark2-drm"]},

    {"id": "game_gta",        "label": "GTA VI / Open-World Profili","category": "OYUN", "intensity": "heavy",
     "description": "Streaming I/O + CPU multi + GPU + ağır RAM.",
     "fn": _games.profile_gta, "default_duration": 240, "requires": ["stress-ng", "glmark2-drm", "fio"]},

    {"id": "game_aaa",        "label": "Genel AAA Profili",          "category": "OYUN", "intensity": "extreme",
     "description": "Tüm modern AAA başlıkların karışık yük profili.",
     "fn": _games.profile_aaa, "default_duration": 300, "requires": ["stress-ng", "glmark2-drm"]},

    {"id": "game_esports",    "label": "Genel eSports Profili",      "category": "OYUN", "intensity": "medium",
     "description": "Yüksek FPS hedefi, düşük çözünürlük yükü.",
     "fn": _games.profile_esports, "default_duration": 180, "requires": ["stress-ng", "glmark2-drm"]},
]


def get_categories() -> dict[str, list[dict]]:
    """Kategoriye göre gruplandırılmış test listesi (TUI menüsü için)."""
    cats: dict[str, list[dict]] = {}
    for t in CATALOG:
        cats.setdefault(t["category"], []).append(t)
    return cats


def get_test(test_id: str) -> dict | None:
    return next((t for t in CATALOG if t["id"] == test_id), None)


def is_available(test_def: dict) -> bool:
    """Testin gerektirdiği tüm binary'ler PATH'te mevcut mu?"""
    return all(has_binary(b) for b in test_def.get("requires", []))


# ═════════════════════════════════════════════════════════════════════
# TEST PAKETLERİ (Presets) — Tek tıkla hazır test setleri
# ═════════════════════════════════════════════════════════════════════
#
# Her preset, CATALOG'dan seçilen test_id'leri ve her testin süre çarpanını
# içerir. Çarpan 1.0 = default süre, 2.0 = 2 kat uzun, 0.3 = hızlı.
#
# AI doğruluğu için:
#   - Hızlı:   ~3-5 dk     (smoke test)
#   - Normal:  ~15-25 dk   (günlük kontrol)
#   - Hammer:  ~45-60 dk   (gerçek arıza ayıklama)
#   - Hardcore:~2-4 saat   (donanım sertifikasyonu / RMA delili)
#
# Süreler her testin default_duration * multiplier toplamıdır.

PRESETS: dict[str, dict] = {
    "quick": {
        "label": "⚡ Hızlı Tarama",
        "icon": "⚡",
        "description": "Smoke test — her kategoriden 1 hafif test, hızlı sağlık kontrolü.",
        "intensity": "light",
        "tests": [
            ("cpu_multi",      0.3),
            ("ram_memory",     0.3),
            ("gpu_3d_render",  0.3),
            ("disk_seq",       0.3),
            ("sys_sensor_mon", 0.5),
        ],
    },
    "normal": {
        "label": "🔍 Normal Test",
        "icon": "🔍",
        "description": "Günlük kontrol — her kategoriden representative orta yük testleri.",
        "intensity": "medium",
        "tests": [
            ("cpu_blend",      1.0),
            ("cpu_multi",      1.0),
            ("ram_memory",     1.0),
            ("ram_bandwidth",  1.0),
            ("gpu_3d_render",  1.0),
            ("gpu_shader",     1.0),
            ("disk_seq",       1.0),
            ("disk_rand",      1.0),
            ("psu_combo",      1.0),
            ("sys_thermal",    1.0),
            ("sys_throttling", 1.0),
        ],
    },
    "hammer": {
        "label": "🔨 Hammer Test",
        "icon": "🔨",
        "description": "Yoğun stres — her kategorinin extreme testleri 2x süre. RMA delili için.",
        "intensity": "heavy",
        "tests": [
            ("cpu_avx",          2.0),
            ("cpu_small_fft",    2.0),
            ("cpu_linpack",      2.0),
            ("cpu_blend",        2.0),
            ("ram_memtest_full", 1.0),
            ("ram_memory",       2.0),
            ("ram_bandwidth",    2.0),
            ("gpu_3d_render",    2.0),
            ("gpu_compute",      2.0),
            ("gpu_powervirus",   1.5),
            ("disk_rand",        2.0),
            ("disk_iops",        2.0),
            ("disk_badblock",    1.0),
            ("psu_combo",        2.0),
            ("psu_transient",    2.0),
            ("psu_voltage",      2.0),
            ("sys_thermal",      2.0),
            ("sys_throttling",   2.0),
            ("sys_burnin",       1.0),
            ("ren_encoding",     1.5),
            ("game_aaa",         1.5),
        ],
    },
    "hardcore": {
        "label": "💀 Hardcore (Sertifikasyon)",
        "icon": "💀",
        "description": "Maraton — TÜM testler maksimum sürede. Sistem 2-4 saat full yük altında. Sertifikasyon / kanıt seviyesi.",
        "intensity": "extreme",
        "tests": [(t["id"], 3.0) for t in CATALOG],  # tüm catalog 3x süre
    },
}


def preset_total_seconds(preset_key: str) -> int:
    """Bir preset'in toplam tahmini süresi (saniye)."""
    p = PRESETS.get(preset_key)
    if not p:
        return 0
    total = 0
    for tid, mult in p["tests"]:
        t = get_test(tid)
        if t:
            total += int(t.get("default_duration", 60) * mult)
    return total


def preset_format_duration(seconds: int) -> str:
    """Saniyeyi insan-okur formata çevir."""
    if seconds < 60:
        return f"{seconds}s"
    if seconds < 3600:
        return f"~{seconds // 60} dk"
    h = seconds // 3600
    m = (seconds % 3600) // 60
    return f"~{h}sa {m}dk" if m else f"~{h}sa"


def preset_resolve(preset_key: str) -> list[tuple[dict, int]]:
    """Preset'i (test_def, effective_duration) listesine çevir."""
    p = PRESETS.get(preset_key)
    if not p:
        return []
    out = []
    for tid, mult in p["tests"]:
        t = get_test(tid)
        if t and is_available(t):
            dur = max(5, int(t.get("default_duration", 60) * mult))
            out.append((t, dur))
    return out


__all__ = [
    "CATALOG", "get_categories", "get_test", "is_available",
    "TestResult", "run_command", "has_binary",
    "PRESETS", "preset_total_seconds", "preset_format_duration", "preset_resolve",
]
