"""
Render / Profesyonel İş Yükü
============================
Render → ffmpeg ile ağır filter chain (CPU render simülasyonu)
Encoding → libx264/libx265 encode benchmark
Compression → 7z bench
AI Tensor → BLAS matrix multiply (stress-ng matrixprod yoğunlaştırılmış)
"""
import os
from .base import TestResult, run_command, UpdateCallback


async def test_render(duration: int, update: UpdateCallback) -> TestResult:
    """
    ffmpeg ile ağır filter chain: scale + denoise + sharpen + color grading.
    CPU render motoru benzeri yük.
    """
    cmd = [
        "ffmpeg", "-y", "-f", "lavfi", "-i", f"testsrc=duration={duration}:size=1920x1080:rate=60",
        "-vf", "hqdn3d,unsharp=5:5:1.0,eq=brightness=0.05:saturation=1.2,scale=3840:2160:flags=lanczos",
        "-c:v", "libx264", "-preset", "veryslow", "-crf", "18",
        "-f", "null", "-",
    ]
    return await run_command(cmd, duration + 30, "ren_render", update)


async def test_encoding(duration: int, update: UpdateCallback) -> TestResult:
    cmd = [
        "ffmpeg", "-y", "-f", "lavfi", "-i", f"testsrc=duration={duration}:size=1280x720:rate=30",
        "-c:v", "libx265", "-preset", "slow", "-crf", "23",
        "-f", "null", "-",
    ]
    return await run_command(cmd, duration + 30, "ren_encoding", update)


async def test_compression(duration: int, update: UpdateCallback) -> TestResult:
    # 7z built-in benchmark
    cmd = ["7z", "b", "-mmt" + str(os.cpu_count() or 4)]
    return await run_command(cmd, duration, "ren_compression", update)


async def test_ai_tensor(duration: int, update: UpdateCallback) -> TestResult:
    """
    Matrix multiply yoğun yük — AI/tensor benzeri.
    stress-ng matrixprod method'u dgemm benzeri.
    """
    cmd = [
        "stress-ng", "--cpu", "0", "--cpu-method", "matrixprod",
        "--cpu-load", "100", "--aggressive",
        "--vm", "1", "--vm-bytes", "25%",
        "--timeout", f"{duration}s", "--metrics-brief",
    ]
    return await run_command(cmd, duration, "ren_ai", update)
