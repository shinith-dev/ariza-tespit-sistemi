"""
Diagnostic OS — Real Hardware Monitor
=====================================
Tüm sensör verilerini /sys/class/hwmon ve /sys/class/thermal'dan okur.
Mock değer YOK. Bulunmayan sensörler için None döner.
"""
import asyncio
import glob
import os
import re
from logger import client_logger


class HardwareMonitor:
    """
    /sys/class/hwmon/hwmon*/ → temp*_input, fan*_input, in*_input, power*_input
    Birimler kernel standartı:
      temp*  millidegree C
      fan*   RPM
      in*    millivolts
      power* microwatts
    """

    def __init__(self):
        self._hwmon_dirs = self._discover_hwmon()

    def _discover_hwmon(self) -> list[str]:
        try:
            return sorted(glob.glob("/sys/class/hwmon/hwmon*"))
        except Exception:
            return []

    def _read_int(self, path: str) -> int | None:
        try:
            with open(path, "r") as f:
                return int(f.read().strip())
        except Exception:
            return None

    def _read_str(self, path: str) -> str:
        try:
            with open(path, "r") as f:
                return f.read().strip()
        except Exception:
            return ""

    async def get_cpu_temp(self) -> float | None:
        """En önemli CPU sıcaklığı — coretemp/k10temp/zenpower'dan."""
        # Önce thermal_zone (kernel'in topladığı en yüksek)
        if os.path.exists("/sys/class/thermal/thermal_zone0/temp"):
            v = self._read_int("/sys/class/thermal/thermal_zone0/temp")
            if v is not None:
                return v / 1000.0
        # Sonra hwmon coretemp
        for d in self._hwmon_dirs:
            name = self._read_str(os.path.join(d, "name"))
            if name in ("coretemp", "k10temp", "zenpower", "cpu_thermal"):
                v = self._read_int(os.path.join(d, "temp1_input"))
                if v is not None:
                    return v / 1000.0
        return None

    async def get_all_temps(self) -> dict[str, float]:
        """Tüm sıcaklık sensörleri (CPU, GPU, NVMe, motherboard)."""
        out = {}
        for d in self._hwmon_dirs:
            name = self._read_str(os.path.join(d, "name")) or os.path.basename(d)
            for tf in sorted(glob.glob(os.path.join(d, "temp*_input"))):
                v = self._read_int(tf)
                if v is None:
                    continue
                idx = re.search(r"temp(\d+)_input", tf)
                label_file = tf.replace("_input", "_label")
                label = self._read_str(label_file) if os.path.exists(label_file) else f"temp{idx.group(1) if idx else '?'}"
                out[f"{name}/{label}"] = v / 1000.0
        return out

    async def get_fans(self) -> dict[str, int]:
        out = {}
        for d in self._hwmon_dirs:
            name = self._read_str(os.path.join(d, "name")) or os.path.basename(d)
            for ff in sorted(glob.glob(os.path.join(d, "fan*_input"))):
                v = self._read_int(ff)
                if v is None or v == 0:
                    continue
                idx = re.search(r"fan(\d+)_input", ff)
                label_file = ff.replace("_input", "_label")
                label = self._read_str(label_file) if os.path.exists(label_file) else f"fan{idx.group(1) if idx else '?'}"
                out[f"{name}/{label}"] = v
        return out

    async def get_voltages(self) -> dict[str, float]:
        out = {}
        for d in self._hwmon_dirs:
            name = self._read_str(os.path.join(d, "name")) or os.path.basename(d)
            for vf in sorted(glob.glob(os.path.join(d, "in*_input"))):
                v = self._read_int(vf)
                if v is None:
                    continue
                idx = re.search(r"in(\d+)_input", vf)
                label_file = vf.replace("_input", "_label")
                label = self._read_str(label_file) if os.path.exists(label_file) else f"in{idx.group(1) if idx else '?'}"
                out[f"{name}/{label}"] = v / 1000.0  # mV → V
        return out

    async def get_power(self) -> dict[str, float]:
        """RAPL ve hwmon power* sensörleri (Watt)."""
        out = {}
        # RAPL
        for path in sorted(glob.glob("/sys/class/powercap/intel-rapl:*/energy_uj")):
            try:
                v = self._read_int(path)
                name = self._read_str(os.path.dirname(path) + "/name") or os.path.basename(os.path.dirname(path))
                if v is not None:
                    # energy_uj snapshot; gerçek Watt için iki ölçüm gerek — burada anlık enerji sayacı
                    out[f"rapl/{name}_uj"] = v
            except Exception:
                pass
        # hwmon power* (microwatts)
        for d in self._hwmon_dirs:
            name = self._read_str(os.path.join(d, "name")) or os.path.basename(d)
            for pf in sorted(glob.glob(os.path.join(d, "power*_input"))):
                v = self._read_int(pf)
                if v is None:
                    continue
                out[f"{name}/{os.path.basename(pf).replace('_input','')}"] = v / 1_000_000.0  # uW → W
        return out

    async def get_cpu_freq(self) -> dict[str, float]:
        """Her çekirdek için anlık MHz frekans."""
        out = {}
        for path in sorted(glob.glob("/sys/devices/system/cpu/cpu*/cpufreq/scaling_cur_freq")):
            m = re.search(r"cpu(\d+)/cpufreq", path)
            if not m:
                continue
            v = self._read_int(path)
            if v is not None:
                out[f"cpu{m.group(1)}"] = v / 1000.0  # kHz → MHz
        return out

    async def get_all_sensors(self) -> dict:
        """Toplu özet — main.py'nin telemetry akışı için."""
        try:
            temps = await self.get_all_temps()
            fans = await self.get_fans()
            volts = await self.get_voltages()
            power = await self.get_power()
            freq = await self.get_cpu_freq()
            cpu_temp = await self.get_cpu_temp()
            return {
                "cpu_temp": cpu_temp,
                "temps": temps,
                "fans": fans,
                "voltages": volts,
                "power": power,
                "cpu_freq_mhz": freq,
            }
        except Exception as e:
            client_logger.warning(f"Sensör okuma hatası: {e}")
            return {"cpu_temp": None, "temps": {}, "fans": {}, "voltages": {}, "power": {}, "cpu_freq_mhz": {}}
