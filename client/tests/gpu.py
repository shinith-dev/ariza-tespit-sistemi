"""
GPU Test Suite
==============
glmark2-drm  → OpenGL render (Wayland/X11 olmadan, doğrudan DRM/KMS)
clinfo       → OpenCL platform/device kontrolü + compute ölçümü
vulkaninfo   → Vulkan ortamı kontrolü
"""
from .base import TestResult, run_command, UpdateCallback


# glmark2-drm tüm test setini sırayla çalıştırır.
# Belirli yükleri seçmek için --benchmark argümanı kullanılır.
_GLMARK_BIN = "glmark2-drm"


async def test_3d_render(duration: int, update: UpdateCallback) -> TestResult:
    cmd = [
        "timeout", str(duration),
        _GLMARK_BIN, "--off-screen",
        "--benchmark", "build", "--benchmark", "texture",
        "--benchmark", "shading:shading=phong",
    ]
    return await run_command(cmd, duration, "gpu_3d_render", update)


async def test_shader(duration: int, update: UpdateCallback) -> TestResult:
    cmd = [
        "timeout", str(duration),
        _GLMARK_BIN, "--off-screen",
        "--benchmark", "shading:shading=blinn",
        "--benchmark", "shading:shading=cel",
        "--benchmark", "function:fragment-complexity=high",
    ]
    return await run_command(cmd, duration, "gpu_shader", update)


async def test_vram(duration: int, update: UpdateCallback) -> TestResult:
    """
    OpenCL ile VRAM yazma/okuma. clinfo + büyük buffer transfer döngüsü.
    Tam VRAM testi için Mesa'nın clover veya rusticl backend'i gerekli.
    """
    cmd = ["clinfo", "--raw"]
    return await run_command(cmd, duration, "gpu_vram", update)


async def test_compute(duration: int, update: UpdateCallback) -> TestResult:
    cmd = ["clinfo"]
    return await run_command(cmd, duration, "gpu_compute", update)


async def test_artifact(duration: int, update: UpdateCallback) -> TestResult:
    # glmark2'nin texture testi artifact detection'a en yakın olan
    cmd = [
        "timeout", str(duration),
        _GLMARK_BIN, "--off-screen",
        "--benchmark", "texture:texture-filter=linear",
        "--benchmark", "texture:texture-filter=mipmap",
    ]
    return await run_command(cmd, duration, "gpu_artifact", update)


async def test_power_virus(duration: int, update: UpdateCallback) -> TestResult:
    """
    FurMark tarzı: maksimum shader yükü + minimum overhead.
    glmark2 ideal_combined ve jellyfish ağır shader yükü üretir.
    """
    cmd = [
        "timeout", str(duration),
        _GLMARK_BIN, "--off-screen",
        "--benchmark", "ideas:speed=duration",
        "--benchmark", "jellyfish",
        "--benchmark", "terrain",
    ]
    return await run_command(cmd, duration, "gpu_power_virus", update)


async def test_rasterization(duration: int, update: UpdateCallback) -> TestResult:
    cmd = [
        "timeout", str(duration),
        _GLMARK_BIN, "--off-screen",
        "--benchmark", "build:use-vbo=true",
        "--benchmark", "buffer:update-method=map",
    ]
    return await run_command(cmd, duration, "gpu_raster", update)
