"""
Diagnostic OS — Test Base Utilities
====================================
Ortak yardımcı: subprocess runner, binary check, sonuç tipi.
"""
import asyncio
import shutil
from dataclasses import dataclass, field
from typing import Callable, Optional


UpdateCallback = Callable[[str, float, str], None]  # (log_line, progress_pct, eta_str)


@dataclass
class TestResult:
    test_id: str
    status: str = "pass"     # pass | fail | warn | skip
    summary: str = ""
    metrics: dict = field(default_factory=dict)
    log: str = ""
    duration_s: float = 0.0
    exit_code: int = 0


def has_binary(name: str) -> bool:
    return shutil.which(name) is not None


async def run_command(
    cmd: list[str],
    duration: int,
    test_id: str,
    update: UpdateCallback,
    timeout_grace: int = 30,
) -> TestResult:
    """
    Subprocess'i çalıştırır, stdout/stderr'i satır satır okur,
    her satırı update callback'e iletir ve duration'a göre progress hesaplar.
    """
    result = TestResult(test_id=test_id)
    lines: list[str] = []

    try:
        if not has_binary(cmd[0]):
            result.status = "skip"
            result.summary = f"{cmd[0]} ISO'da kurulu değil."
            return result

        proc = await asyncio.create_subprocess_exec(
            *cmd,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.STDOUT,
        )

        loop = asyncio.get_event_loop()
        start = loop.time()

        while True:
            try:
                line = await asyncio.wait_for(
                    proc.stdout.readline(),
                    timeout=duration + timeout_grace,
                )
            except asyncio.TimeoutError:
                proc.kill()
                result.status = "fail"
                result.summary = f"Test timeout ({duration + timeout_grace}s)."
                break

            if not line:
                break
            text = line.decode(errors="replace").rstrip()
            if text:
                lines.append(text)
                elapsed = loop.time() - start
                pct = min(100.0, (elapsed / duration) * 100)
                eta = max(0, int(duration - elapsed))
                update(f"[{test_id}] {text}", pct, f"Kalan: {eta}s")

        await proc.wait()
        result.exit_code = proc.returncode or 0
        result.duration_s = loop.time() - start
        result.log = "\n".join(lines)

        if result.status == "pass" and result.exit_code != 0:
            result.status = "fail"
            result.summary = f"Process exit code: {result.exit_code}"
        elif result.status == "pass":
            result.summary = f"Tamamlandı ({result.duration_s:.1f}s)."

    except FileNotFoundError:
        result.status = "skip"
        result.summary = f"{cmd[0]} bulunamadı (skip)."
    except Exception as e:
        result.status = "fail"
        result.summary = f"Hata: {e}"

    return result
