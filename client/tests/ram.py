"""
RAM Test Suite
==============
memtester → Memtest86+'a en yakın userspace eşdeğeri (hücre bazlı)
stress-ng --memrate / --cache → bandwidth + cache stresi
mbw → memory bandwidth (real numbers)
sysbench memory → latency
"""
import os
from .base import TestResult, run_command, UpdateCallback


def _free_mb() -> int:
    """Free RAM in MB (excluding cache)."""
    try:
        with open("/proc/meminfo") as f:
            data = f.read()
        # MemAvailable kernel >= 3.14, ideal
        for line in data.splitlines():
            if line.startswith("MemAvailable:"):
                kb = int(line.split()[1])
                return kb // 1024
    except Exception:
        pass
    return 1024  # safe fallback


async def test_memtest_full(duration: int, update: UpdateCallback) -> TestResult:
    """
    memtester tüm boş RAM'i hücre bazında tarar.
    Çalışma süresi RAM boyutuna bağlı; "duration" sadece üst sınır.
    """
    # Boş RAM'in %75'i (sistem soluk almalı)
    test_mb = max(256, int(_free_mb() * 0.75))
    test_size = f"{test_mb}M"
    cmd = ["memtester", test_size, "1"]
    return await run_command(cmd, duration, "ram_memtest_full", update)


async def test_memory_rw(duration: int, update: UpdateCallback) -> TestResult:
    cmd = [
        "stress-ng", "--vm", str(max(1, (os.cpu_count() or 2) // 2)),
        "--vm-bytes", "75%", "--vm-method", "all",
        "--verify",
        "--timeout", f"{duration}s", "--metrics-brief",
    ]
    return await run_command(cmd, duration, "ram_memory", update)


async def test_cache(duration: int, update: UpdateCallback) -> TestResult:
    cmd = [
        "stress-ng", "--cache", str(os.cpu_count() or 4),
        "--cache-level", "3", "--cache-prefetch", "--cache-flush",
        "--timeout", f"{duration}s", "--metrics-brief",
    ]
    return await run_command(cmd, duration, "ram_cache", update)


async def test_bandwidth(duration: int, update: UpdateCallback) -> TestResult:
    # mbw: 3 method (MEMCPY, DUMB, MCBLOCK), 256MB blok
    cmd = ["mbw", "-n", "3", "256"]
    return await run_command(cmd, duration, "ram_bandwidth", update)


async def test_latency(duration: int, update: UpdateCallback) -> TestResult:
    cmd = [
        "sysbench", "memory",
        "--memory-block-size=1K", "--memory-total-size=10G",
        "--memory-access-mode=rnd", "--memory-oper=read",
        f"--time={duration}", "run",
    ]
    return await run_command(cmd, duration, "ram_latency", update)
