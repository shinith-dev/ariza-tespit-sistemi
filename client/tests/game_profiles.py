"""
Game Profiles — Oyun Yük Simülasyonları
=========================================
Oyunları açmıyoruz; o oyunların TİPİK donanım yük profilini simüle ediyoruz.
Her profil, gerçek dünya tüketim ölçümlerinden (TechPowerUp, GamersNexus,
Linus Tech Tips review verisi) çıkarılan yük dağılımını taklit eder.

Profil yapısı:
  - CPU thread sayısı: oyunun ortalama kullandığı çekirdek sayısı
  - CPU method: oyun tipine göre (integer = eSports, fft = AAA simülasyon)
  - VM (RAM) bytes: oyunun ortalama VRAM/RAM çalışma seti
  - GPU: glmark2-drm ile shader yükü (oyun türüne göre)
  - I/O: open-world oyunlarda streaming I/O

Her profil iki paralel subprocess başlatır:
  - stress-ng (CPU + RAM)
  - glmark2-drm (GPU)
"""
import asyncio
import os
import shutil
from .base import TestResult, UpdateCallback, has_binary


def _cpu_count() -> int:
    return max(2, os.cpu_count() or 2)


async def _run_parallel(test_id: str, cpu_cmd: list[str], gpu_cmd: list[str] | None,
                       io_cmd: list[str] | None, duration: int,
                       update: UpdateCallback) -> TestResult:
    """CPU + GPU + (opsiyonel) IO subprocess'lerini paralel çalıştır."""
    result = TestResult(test_id=test_id)
    procs = []

    async def spawn(cmd: list[str], tag: str):
        if not has_binary(cmd[0]):
            update(f"[{test_id}/{tag}] {cmd[0]} yok, atlandı", 0, "")
            return None
        try:
            return await asyncio.create_subprocess_exec(
                *cmd, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT,
            )
        except Exception as e:
            update(f"[{test_id}/{tag}] başlatılamadı: {e}", 0, "")
            return None

    cpu_proc = await spawn(cpu_cmd, "cpu")
    gpu_proc = await spawn(gpu_cmd, "gpu") if gpu_cmd else None
    io_proc = await spawn(io_cmd, "io") if io_cmd else None
    procs = [p for p in (cpu_proc, gpu_proc, io_proc) if p]

    if not procs:
        result.status = "skip"
        result.summary = "Gerekli araçlar ISO'da yok."
        return result

    # Progress takip
    loop = asyncio.get_event_loop()
    start = loop.time()
    log_lines = []

    async def read_proc(p, tag):
        if not p or not p.stdout:
            return
        while True:
            line = await p.stdout.readline()
            if not line:
                break
            text = line.decode(errors="replace").rstrip()
            if text:
                log_lines.append(f"[{tag}] {text}")
                elapsed = loop.time() - start
                pct = min(100.0, (elapsed / duration) * 100)
                update(f"[{test_id}/{tag}] {text}", pct, f"Kalan: {max(0, int(duration - elapsed))}s")

    readers = []
    for p, tag in zip([cpu_proc, gpu_proc, io_proc], ["cpu", "gpu", "io"]):
        if p:
            readers.append(asyncio.create_task(read_proc(p, tag)))

    # Süre dolunca tüm process'leri durdur
    try:
        await asyncio.wait_for(asyncio.gather(*[p.wait() for p in procs]), timeout=duration + 60)
    except asyncio.TimeoutError:
        for p in procs:
            try:
                p.kill()
            except Exception:
                pass

    for r in readers:
        r.cancel()

    result.duration_s = loop.time() - start
    result.log = "\n".join(log_lines[-500:])  # son 500 satır
    result.summary = f"Profil tamamlandı ({result.duration_s:.1f}s, {len(procs)} subprocess)."
    return result


# ── CS2 (Counter-Strike 2) ─────────────────────────────────────────
# Source 2 engine. CPU-bound (özellikle tickrate 128). 4-6 thread aktif.
# Vulkan render, düşük poly count, yüksek FPS hedefi.
async def profile_cs2(duration: int, update: UpdateCallback) -> TestResult:
    threads = min(6, _cpu_count())
    cpu = ["stress-ng", "--cpu", str(threads), "--cpu-method", "int64",
           "--cpu-load", "80", "--timeout", f"{duration}s"]
    gpu = ["timeout", str(duration), "glmark2-drm", "--off-screen",
           "--benchmark", "build", "--benchmark", "texture"]
    return await _run_parallel("game_cs2", cpu, gpu, None, duration, update)


# ── Valorant ───────────────────────────────────────────────────────
# Unreal Engine 4 (özelleştirilmiş). CPU-bound, 4 thread.
# Düşük GPU yükü, yüksek FPS hedefi.
async def profile_valorant(duration: int, update: UpdateCallback) -> TestResult:
    threads = min(4, _cpu_count())
    cpu = ["stress-ng", "--cpu", str(threads), "--cpu-method", "int32",
           "--cpu-load", "75", "--timeout", f"{duration}s"]
    gpu = ["timeout", str(duration), "glmark2-drm", "--off-screen",
           "--benchmark", "shading:shading=gouraud"]
    return await _run_parallel("game_valorant", cpu, gpu, None, duration, update)


# ── Cyberpunk 2077 ─────────────────────────────────────────────────
# REDengine 4. Tüm çekirdekleri kullanır, ray tracing + DLSS, ağır RAM.
async def profile_cyberpunk(duration: int, update: UpdateCallback) -> TestResult:
    cpu = ["stress-ng",
           "--cpu", "0", "--cpu-method", "all",
           "--vm", "2", "--vm-bytes", "60%",
           "--cpu-load", "95", "--timeout", f"{duration}s"]
    gpu = ["timeout", str(duration), "glmark2-drm", "--off-screen",
           "--benchmark", "ideas:speed=duration",
           "--benchmark", "jellyfish",
           "--benchmark", "shading:shading=phong"]
    return await _run_parallel("game_cyberpunk", cpu, gpu, None, duration, update)


# ── GTA VI / Open-World (RDR2, Cyberpunk benzeri streaming) ────────
async def profile_gta(duration: int, update: UpdateCallback) -> TestResult:
    cpu = ["stress-ng", "--cpu", "0", "--cpu-method", "all",
           "--vm", "2", "--vm-bytes", "50%",
           "--cpu-load", "85", "--timeout", f"{duration}s"]
    gpu = ["timeout", str(duration), "glmark2-drm", "--off-screen",
           "--benchmark", "terrain",
           "--benchmark", "shading:shading=blinn"]
    # Streaming I/O simülasyonu — geçici dosyaya periyodik yazma
    io = ["fio", "--name=stream", "--ioengine=libaio", "--iodepth=8",
          "--rw=randread", "--bs=128k", "--direct=1",
          "--size=256M", "--filename=/tmp/diagnostic_stream",
          f"--runtime={duration}", "--time_based", "--group_reporting"]
    return await _run_parallel("game_gta", cpu, gpu, io, duration, update)


# ── Generic AAA (Witcher 3, Elden Ring, Spider-Man tarzı) ──────────
async def profile_aaa(duration: int, update: UpdateCallback) -> TestResult:
    cpu = ["stress-ng", "--cpu", "0", "--cpu-method", "fft",
           "--vm", "1", "--vm-bytes", "40%",
           "--cpu-load", "90", "--timeout", f"{duration}s"]
    gpu = ["timeout", str(duration), "glmark2-drm", "--off-screen",
           "--benchmark", "build", "--benchmark", "texture",
           "--benchmark", "shading:shading=phong",
           "--benchmark", "jellyfish"]
    return await _run_parallel("game_aaa", cpu, gpu, None, duration, update)


# ── Generic eSports (LoL, Dota2, Overwatch tarzı) ──────────────────
async def profile_esports(duration: int, update: UpdateCallback) -> TestResult:
    threads = min(4, _cpu_count())
    cpu = ["stress-ng", "--cpu", str(threads), "--cpu-method", "int32",
           "--cpu-load", "70", "--timeout", f"{duration}s"]
    gpu = ["timeout", str(duration), "glmark2-drm", "--off-screen",
           "--benchmark", "build:use-vbo=true",
           "--benchmark", "shading:shading=gouraud"]
    return await _run_parallel("game_esports", cpu, gpu, None, duration, update)
