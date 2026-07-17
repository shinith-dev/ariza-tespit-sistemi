"""
CPU Test Suite
==============
Tüm testler stress-ng tabanlı (Linux'ta en güvenilir, lisans uyumlu motor).
Her test deterministik exit code + metrik üretir.

Method seçimleri OCCT/Prime95 davranışına göre seçildi:
  - AVX/AVX2  → matrixprod + fft (compiler AVX intrinsics kullanır)
  - SSE       → int128 + float (SSE2 fallback)
  - Small FFT → fft method, küçük boyut
  - Large FFT → fft method, büyük boyut + memory bus
  - Blend     → cpu+memory karışık
  - Linpack   → matrixprod (dgemm benzeri)
"""
import os
from .base import TestResult, run_command, UpdateCallback


def _cpu_count() -> int:
    return max(1, os.cpu_count() or 1)


async def test_avx(duration: int, update: UpdateCallback) -> TestResult:
    cmd = [
        "stress-ng", "--cpu", "0",
        "--cpu-method", "matrixprod",
        "--cpu-ops", "0",
        "--aggressive", "--verify",
        "--timeout", f"{duration}s", "--metrics-brief",
    ]
    return await run_command(cmd, duration, "cpu_avx", update)


async def test_sse(duration: int, update: UpdateCallback) -> TestResult:
    cmd = [
        "stress-ng", "--cpu", "0",
        "--cpu-method", "int128float",
        "--timeout", f"{duration}s", "--metrics-brief",
    ]
    return await run_command(cmd, duration, "cpu_sse", update)


async def test_small_fft(duration: int, update: UpdateCallback) -> TestResult:
    # Prime95 Small FFT — küçük çalışma seti, cache + ALU torture
    cmd = [
        "stress-ng", "--cpu", "0",
        "--cpu-method", "fft",
        "--cache", str(_cpu_count()),
        "--timeout", f"{duration}s", "--metrics-brief",
    ]
    return await run_command(cmd, duration, "cpu_small_fft", update)


async def test_large_fft(duration: int, update: UpdateCallback) -> TestResult:
    # Large FFT — bellek denetleyici de yüklenir
    cmd = [
        "stress-ng", "--cpu", "0", "--cpu-method", "fft",
        "--vm", "2", "--vm-bytes", "75%", "--vm-method", "all",
        "--timeout", f"{duration}s", "--metrics-brief",
    ]
    return await run_command(cmd, duration, "cpu_large_fft", update)


async def test_blend(duration: int, update: UpdateCallback) -> TestResult:
    # Prime95 Blend — CPU + RAM birlikte
    cmd = [
        "stress-ng",
        "--cpu", "0", "--cpu-method", "all",
        "--vm", "2", "--vm-bytes", "50%",
        "--timeout", f"{duration}s", "--metrics-brief",
    ]
    return await run_command(cmd, duration, "cpu_blend", update)


async def test_linpack(duration: int, update: UpdateCallback) -> TestResult:
    # Linpack-tarzı: matrix multiply ağır yük
    cmd = [
        "stress-ng", "--cpu", "0",
        "--cpu-method", "matrixprod",
        "--cpu-load", "100",
        "--aggressive",
        "--timeout", f"{duration}s", "--metrics-brief",
    ]
    return await run_command(cmd, duration, "cpu_linpack", update)


async def test_integer(duration: int, update: UpdateCallback) -> TestResult:
    cmd = [
        "stress-ng", "--cpu", "0", "--cpu-method", "int64",
        "--timeout", f"{duration}s", "--metrics-brief",
    ]
    return await run_command(cmd, duration, "cpu_int", update)


async def test_fpu(duration: int, update: UpdateCallback) -> TestResult:
    cmd = [
        "stress-ng", "--cpu", "0", "--cpu-method", "float",
        "--timeout", f"{duration}s", "--metrics-brief",
    ]
    return await run_command(cmd, duration, "cpu_fpu", update)


async def test_threading(duration: int, update: UpdateCallback) -> TestResult:
    # SMT/HT ölçeklenmesi: 2x core count thread çalıştır
    threads = _cpu_count() * 2
    cmd = [
        "stress-ng", "--cpu", str(threads),
        "--cpu-method", "all",
        "--timeout", f"{duration}s", "--metrics-brief",
    ]
    return await run_command(cmd, duration, "cpu_thread", update)


async def test_single_core(duration: int, update: UpdateCallback) -> TestResult:
    cmd = [
        "stress-ng", "--cpu", "1",
        "--cpu-method", "all",
        "--timeout", f"{duration}s", "--metrics-brief",
    ]
    return await run_command(cmd, duration, "cpu_single", update)


async def test_multi_core(duration: int, update: UpdateCallback) -> TestResult:
    cmd = [
        "stress-ng", "--cpu", "0",
        "--cpu-method", "all",
        "--timeout", f"{duration}s", "--metrics-brief",
    ]
    return await run_command(cmd, duration, "cpu_multi", update)


async def test_scheduler(duration: int, update: UpdateCallback) -> TestResult:
    # Scheduler / context switch yükü
    cmd = [
        "stress-ng", "--switch", str(_cpu_count() * 4),
        "--timeout", f"{duration}s", "--metrics-brief",
    ]
    return await run_command(cmd, duration, "cpu_scheduler", update)
