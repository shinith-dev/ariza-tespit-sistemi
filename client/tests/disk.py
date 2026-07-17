"""
Disk Test Suite
===============
fio       → seq/rand R/W, IOPS, latency
smartctl  → SMART self-test (long = yüzey tarama / bad sector)
hdparm    → buffered/cached read speed
"""
import asyncio
import os
from .base import TestResult, run_command, UpdateCallback


def _pick_target_device() -> str:
    """
    Test edilecek non-rotational en büyük disk ya da ilk sata diski.
    USB rootfs üzerinden çalıştığımız için /sys/block tarayıp
    cdrom değil, kök USB değil bir disk arıyoruz.
    """
    candidates = []
    try:
        for dev in os.listdir("/sys/block"):
            if dev.startswith(("sd", "nvme", "vd", "mmcblk")):
                # Removable? Genelde USB rootfs removable=1
                rmv_path = f"/sys/block/{dev}/removable"
                try:
                    with open(rmv_path) as f:
                        removable = f.read().strip() == "1"
                except Exception:
                    removable = False
                size_path = f"/sys/block/{dev}/size"
                size_sectors = 0
                try:
                    with open(size_path) as f:
                        size_sectors = int(f.read().strip())
                except Exception:
                    pass
                candidates.append((dev, removable, size_sectors))
    except Exception:
        pass

    # Removable olmayan en büyük disk
    non_removable = [c for c in candidates if not c[1]]
    if non_removable:
        non_removable.sort(key=lambda c: c[2], reverse=True)
        return f"/dev/{non_removable[0][0]}"
    if candidates:
        return f"/dev/{candidates[0][0]}"
    return "/tmp"


def _safe_test_file() -> str:
    """fio için /tmp altında geçici test dosyası — gerçek diskin verisine dokunmaz."""
    return "/tmp/diagnostic_fio_testfile"


async def test_sequential(duration: int, update: UpdateCallback) -> TestResult:
    cmd = [
        "fio", "--name=seq_rw", "--ioengine=libaio", "--iodepth=32",
        "--rw=rw", "--rwmixread=70", "--bs=1M", "--direct=1",
        "--size=512M", f"--filename={_safe_test_file()}",
        f"--runtime={duration}", "--time_based", "--group_reporting",
    ]
    return await run_command(cmd, duration, "disk_seq", update)


async def test_random(duration: int, update: UpdateCallback) -> TestResult:
    cmd = [
        "fio", "--name=rand_rw", "--ioengine=libaio", "--iodepth=16",
        "--rw=randrw", "--rwmixread=70", "--bs=4k", "--direct=1",
        "--size=256M", f"--filename={_safe_test_file()}",
        f"--runtime={duration}", "--time_based", "--group_reporting",
    ]
    return await run_command(cmd, duration, "disk_rand", update)


async def test_iops(duration: int, update: UpdateCallback) -> TestResult:
    cmd = [
        "fio", "--name=iops", "--ioengine=libaio", "--iodepth=64",
        "--rw=randread", "--bs=4k", "--direct=1",
        "--size=256M", f"--filename={_safe_test_file()}",
        f"--runtime={duration}", "--time_based", "--group_reporting",
    ]
    return await run_command(cmd, duration, "disk_iops", update)


async def test_access_time(duration: int, update: UpdateCallback) -> TestResult:
    cmd = [
        "fio", "--name=access", "--ioengine=libaio", "--iodepth=1",
        "--rw=randread", "--bs=512", "--direct=1",
        "--size=128M", f"--filename={_safe_test_file()}",
        f"--runtime={duration}", "--time_based",
    ]
    return await run_command(cmd, duration, "disk_access", update)


async def test_bad_sectors(duration: int, update: UpdateCallback) -> TestResult:
    """
    smartctl ile non-destructive bad sector taraması.
    Long self-test başlatır, sonra sonucu poll eder.
    """
    target = _pick_target_device()
    update(f"[disk_bad_sector] Hedef: {target}", 0, "Tarama başlatılıyor")

    # Önce SMART sağlık ön kontrol
    pre = await run_command(["smartctl", "-H", target], 10, "disk_bad_sector", update)

    # Long self-test başlat
    start = await run_command(["smartctl", "-t", "long", target], 5, "disk_bad_sector", update)

    # Sonucu bekle (gerçek long test saatler sürebilir; duration üst sınır)
    poll_interval = 30
    waited = 0
    last_log = ""
    while waited < duration:
        await asyncio.sleep(poll_interval)
        waited += poll_interval
        poll = await run_command(["smartctl", "-l", "selftest", target], 10, "disk_bad_sector", update)
        last_log = poll.log
        pct = min(95.0, (waited / duration) * 100)
        update(f"[disk_bad_sector] Tarama: {waited}/{duration}s", pct, f"Kalan: {duration - waited}s")
        if "Completed without error" in last_log or "Completed: read failure" in last_log:
            break

    result = TestResult(test_id="disk_bad_sector")
    result.log = (pre.log + "\n" + start.log + "\n" + last_log)
    result.status = "pass" if "Completed without error" in last_log else "warn"
    result.summary = "Yüzey taraması tamamlandı." if result.status == "pass" else "Hata tespit edildi veya zaman aşımı."
    return result


async def test_endurance(duration: int, update: UpdateCallback) -> TestResult:
    """Uzun süreli random write → SSD wear-level + sıcaklık."""
    cmd = [
        "fio", "--name=endurance", "--ioengine=libaio", "--iodepth=32",
        "--rw=randwrite", "--bs=64k", "--direct=1",
        "--size=1G", f"--filename={_safe_test_file()}",
        f"--runtime={duration}", "--time_based", "--group_reporting",
    ]
    return await run_command(cmd, duration, "disk_endurance", update)
