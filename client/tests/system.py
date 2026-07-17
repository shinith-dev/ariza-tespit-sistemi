"""
System Test Suite
=================
Stability, burn-in, thermal, throttling, sensor monitor, benchmark.
"""
import asyncio
import os
import time
import glob
from .base import TestResult, run_command, UpdateCallback


async def test_stability(duration: int, update: UpdateCallback) -> TestResult:
    """CPU + RAM + Disk birlikte uzun süreli."""
    cmd = [
        "stress-ng",
        "--cpu", "0", "--cpu-method", "all",
        "--vm", "2", "--vm-bytes", "50%",
        "--hdd", "1", "--hdd-bytes", "256M",
        "--timeout", f"{duration}s", "--metrics-brief",
    ]
    return await run_command(cmd, duration, "sys_stability", update)


async def test_burn_in(duration: int, update: UpdateCallback) -> TestResult:
    """Default 1 saat tam yük."""
    cmd = [
        "stress-ng",
        "--cpu", "0", "--cpu-method", "all", "--aggressive",
        "--vm", "2", "--vm-bytes", "70%",
        "--io", "2",
        "--timeout", f"{duration}s", "--metrics-brief",
    ]
    return await run_command(cmd, duration, "sys_burnin", update)


async def test_thermal(duration: int, update: UpdateCallback) -> TestResult:
    """Yük altında sıcaklık eğrisi — paralel thermal log."""
    import subprocess

    # Sıcaklık örnekleme task'i
    samples: list[tuple[float, float]] = []
    stop = asyncio.Event()

    async def sampler():
        start = time.time()
        while not stop.is_set():
            try:
                with open("/sys/class/thermal/thermal_zone0/temp") as f:
                    t = int(f.read().strip()) / 1000.0
                samples.append((time.time() - start, t))
            except Exception:
                pass
            await asyncio.sleep(1.0)

    sampler_task = asyncio.create_task(sampler())

    cmd = [
        "stress-ng", "--cpu", "0", "--cpu-method", "matrixprod",
        "--timeout", f"{duration}s",
    ]
    result = await run_command(cmd, duration, "sys_thermal", update)
    stop.set()
    await sampler_task

    if samples:
        temps = [t for _, t in samples]
        result.metrics["temp_min"] = min(temps)
        result.metrics["temp_max"] = max(temps)
        result.metrics["temp_avg"] = sum(temps) / len(temps)
        result.metrics["samples"] = len(samples)
        result.log += f"\nThermal: min={min(temps):.1f}C max={max(temps):.1f}C avg={sum(temps)/len(temps):.1f}C"
    return result


async def test_throttling(duration: int, update: UpdateCallback) -> TestResult:
    """Frekans düşüşü tespit — cpufreq scaling_cur_freq örneklemesi."""
    samples: list[float] = []
    stop = asyncio.Event()

    async def freq_sampler():
        while not stop.is_set():
            try:
                files = sorted(glob.glob("/sys/devices/system/cpu/cpu*/cpufreq/scaling_cur_freq"))
                if files:
                    freqs = []
                    for f_ in files:
                        with open(f_) as fp:
                            freqs.append(int(fp.read().strip()) / 1000.0)  # kHz → MHz
                    samples.append(sum(freqs) / len(freqs))
            except Exception:
                pass
            await asyncio.sleep(0.5)

    sampler_task = asyncio.create_task(freq_sampler())
    cmd = [
        "stress-ng", "--cpu", "0", "--cpu-method", "matrixprod",
        "--timeout", f"{duration}s",
    ]
    result = await run_command(cmd, duration, "sys_throttling", update)
    stop.set()
    await sampler_task

    if samples:
        peak = max(samples)
        final_window = samples[-min(20, len(samples)):]
        sustained = sum(final_window) / len(final_window)
        drop_pct = ((peak - sustained) / peak) * 100 if peak else 0
        result.metrics = {
            "peak_mhz": peak,
            "sustained_mhz": sustained,
            "drop_percent": drop_pct,
            "samples": len(samples),
        }
        result.status = "warn" if drop_pct > 10 else "pass"
        result.log += f"\nThrottling: peak={peak:.0f}MHz sustained={sustained:.0f}MHz drop={drop_pct:.1f}%"
    return result


async def test_sensor_monitor(duration: int, update: UpdateCallback) -> TestResult:
    """`sensors` ile periyodik snapshot."""
    cmd = ["sensors", "-A"]
    result = await run_command(cmd, 5, "sys_sensors", update)
    if result.status == "skip":
        # Fallback: hwmon raw
        result.log = ""
        for d in glob.glob("/sys/class/hwmon/hwmon*"):
            try:
                with open(os.path.join(d, "name")) as f:
                    name = f.read().strip()
                result.log += f"\n[{name}] {d}\n"
                for tf in glob.glob(os.path.join(d, "temp*_input")):
                    with open(tf) as fp:
                        result.log += f"  {os.path.basename(tf)}: {int(fp.read().strip())/1000.0:.1f}C\n"
            except Exception:
                pass
        result.status = "pass"
        result.summary = "hwmon raw snapshot."
    return result


async def test_benchmark(duration: int, update: UpdateCallback) -> TestResult:
    """sysbench CPU benchmark — puan üretir."""
    cmd = ["sysbench", "cpu", "--cpu-max-prime=20000", f"--time={duration}", "--threads=" + str(os.cpu_count() or 4), "run"]
    return await run_command(cmd, duration, "sys_benchmark", update)
