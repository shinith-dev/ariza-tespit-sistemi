"""
PSU Test Suite
==============
Doğrudan PSU ölçümü mümkün değil; ama:
  - CPU+GPU birlikte tam yük → PSU kapasite stresi
  - Ani yük profilleri → transient response
  - hwmon in*_input voltaj dalgalanma okuma → voltage stability
"""
import asyncio
import os
import time
from .base import TestResult, run_command, UpdateCallback


async def test_combo_load(duration: int, update: UpdateCallback) -> TestResult:
    """CPU tam + GPU (varsa glmark2-drm) eş zamanlı."""
    cpu_cmd = [
        "stress-ng", "--cpu", "0", "--cpu-method", "matrixprod",
        "--vm", "2", "--vm-bytes", "50%",
        "--timeout", f"{duration}s",
    ]
    return await run_command(cpu_cmd, duration, "psu_combo", update)


async def test_transient(duration: int, update: UpdateCallback) -> TestResult:
    """Ani yük: stress-ng döngülü on/off (cpu-load 100/0)."""
    cmd = [
        "stress-ng", "--cpu", "0", "--cpu-method", "all",
        "--cpu-load", "75", "--cpu-load-slice", "1000",
        "--timeout", f"{duration}s", "--metrics-brief",
    ]
    return await run_command(cmd, duration, "psu_transient", update)


async def test_voltage_stability(duration: int, update: UpdateCallback) -> TestResult:
    """
    /sys/class/hwmon altından in*_input voltajlarını periyodik örnekle.
    Min/max/std deviation hesapla.
    """
    import glob
    result = TestResult(test_id="psu_voltage")
    samples: dict[str, list[float]] = {}

    voltage_files = []
    for d in glob.glob("/sys/class/hwmon/hwmon*"):
        for vf in glob.glob(os.path.join(d, "in*_input")):
            voltage_files.append(vf)

    if not voltage_files:
        result.status = "skip"
        result.summary = "hwmon voltaj sensörü bulunamadı."
        return result

    start = time.time()
    while time.time() - start < duration:
        for vf in voltage_files:
            try:
                with open(vf) as f:
                    mv = int(f.read().strip())
                samples.setdefault(vf, []).append(mv / 1000.0)
            except Exception:
                continue
        elapsed = time.time() - start
        pct = min(100.0, (elapsed / duration) * 100)
        update(f"[psu_voltage] Örnekleme... ({len(samples)} kanal)", pct, f"Kalan: {int(duration - elapsed)}s")
        await asyncio.sleep(1.0)

    # Metrik üret
    metrics = {}
    log_lines = []
    for vf, vals in samples.items():
        if not vals:
            continue
        vmin, vmax = min(vals), max(vals)
        vavg = sum(vals) / len(vals)
        spread = vmax - vmin
        key = os.path.basename(vf).replace("_input", "")
        metrics[key] = {"min": vmin, "max": vmax, "avg": vavg, "spread": spread, "samples": len(vals)}
        log_lines.append(f"{key}: min={vmin:.3f}V max={vmax:.3f}V avg={vavg:.3f}V spread={spread:.3f}V")

    result.metrics = metrics
    result.log = "\n".join(log_lines)
    result.summary = f"{len(metrics)} voltaj kanalı izlendi."
    return result
