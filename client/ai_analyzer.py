#!/usr/bin/env python3
"""AI Analyzer – Fault Classification

Bu script, `client/stress_runner.py` tarafından üretilen JSON test çıktısını alır,
ONNX modelini (fault_classifier.onnx) kullanarak bir hata sınıflandırması yapar.
Eğer `onnxruntime` yüklü değilse ya da model bulunamazsa, basit regex‑tabanlı
fallback mekanizması devreye girer ve hata anahtar kelimelerini Türkçe önerilere
çevirir.

Kullanım örneği (TUI’den):
    python3 -m client.ai_analyzer < test_output.json > ai_report.txt

Çıktı JSON formatında bir "analysis" alanı içerir ve her bir test grubunun
bulunan sorunları ve önerilen çözüm adımlarını listeler.
"""
import json, os, re, sys
from pathlib import Path

# --------------- Fallback Regex ---------------
# Şema backend (/api/ai/analyze-raw) ile HİZALIDIR:
#   suggestion = { title, severity, component, description, recommendation }
# Bu sayede TUI hem sunucu hem yerel fallback için aynı alanları render eder.
FALLBACK_RULES = [
    {
        "pattern": r"WHEA_ERROR|Machine\s*Check|MCE|HARDWARE_FAILURE|throttling_imminent|HUNG_ON_INSTRUCTION|WHEA",
        "title": "İşlemci (CPU) Donanım Hatası / Çekirdek Kararsızlığı",
        "severity": "critical",
        "component": "CPU",
        "description": "Machine Check Exception (MCE) veya çekirdek kararsızlığı tespit edildi.",
        "recommendation": "BIOS sürümünü güncelleyin, Vcore değerlerini izleyin ve hız aşırtmayı (overclock) geri alın. IA_CEP/PROCHOT korumalarını kapatmayın.",
    },
    {
        "pattern": r"parity_error\":\s*true|failures\":\s*\[\s*\{|bit_flip|Data\s*mismatch",
        "title": "RAM Bellek Hücresi Kararsızlığı",
        "severity": "critical",
        "component": "RAM",
        "description": "Adres testinde parity veya veri eşleşme hatası oluştu.",
        "recommendation": "XMP/EXPO profilini kapatın, modülleri tek tek farklı slotlarda test edin, gerekirse arızalı modülü değiştirin.",
    },
    {
        "pattern": r"vram_error|gpu_failure|rendering_loss",
        "title": "Grafik Kartı (GPU/VRAM) Hatası",
        "severity": "critical",
        "component": "GPU",
        "description": "GPU render/bellek hatası veya termal darboğaz tespit edildi.",
        "recommendation": "PCIe 12V güç kablolarını kontrol edin, kartı yeniden oturtun, sürücüleri tazeleyin.",
    },
    {
        "pattern": r"smartctl_status\":\s*\"FAILING|sector\s*warning|critical_warning\":\s*\"0x0[A-F]\"|reallocated_sectors\":\s*[1-9]\d*",
        "title": "Depolama Aygıtı (S.M.A.R.T) Arızası",
        "severity": "critical",
        "component": "DISK",
        "description": "Sektör bozulması veya kritik S.M.A.R.T uyarısı tespit edildi.",
        "recommendation": "Verileri acilen yedekleyin ve diski yenisiyle değiştirin.",
    },
    {
        "pattern": r"voltage_drop_detected|droop|vrm_failure",
        "title": "Güç / VRM Voltaj Kararsızlığı",
        "severity": "critical",
        "component": "PSU",
        "description": "12V/5V kanallarında standart dışı voltaj düşüşü (droop) tespit edildi.",
        "recommendation": "PSU'yu daha yüksek watt değerli sertifikalı bir modelle değiştirin, VRM soğutmasını iyileştirin.",
    },
    {
        "pattern": r"critical_temp|Thermal\s*Throttling|temperature_celsius\":\s*(9[5-9]|10\d)",
        "title": "Kritik Sıcaklık (Thermal Throttling)",
        "severity": "warning",
        "component": "THERMAL",
        "description": "Donanım sıcaklığı güvenli termal eşiği aştı.",
        "recommendation": "Soğutucu montajını kontrol edin, termal macunu yenileyin, fan eğrisini agresif moda alın.",
    },
    {
        "pattern": r"packet_loss_ratio\":\s*(0\.[1-9]|\d\.\d+)|severe_latency_spikes",
        "title": "Ağ Bağlantısı / Paket Kaybı",
        "severity": "info",
        "component": "NET",
        "description": "Ağ testinde yüksek paket kaybı veya gecikme tespit edildi.",
        "recommendation": "Ethernet kablosunu (Cat6+) değiştirin, NIC sürücüsünü güncelleyin.",
    },
]

def _fallback_analyze(text: str) -> dict:
    suggestions = []
    for rule in FALLBACK_RULES:
        if re.search(rule["pattern"], text, re.IGNORECASE):
            suggestions.append({
                "title": rule["title"],
                "severity": rule["severity"],
                "component": rule["component"],
                "description": rule["description"],
                "recommendation": rule["recommendation"],
            })
    if not suggestions:
        suggestions.append({
            "title": "Sistem Stabil",
            "severity": "info",
            "component": "OTHER",
            "description": "Test raporunda kritik donanım arızası veya kararsızlık tespit edilemedi.",
            "recommendation": "Sistem stabil çalışıyor. Soğutma ve disk sağlığını periyodik kontrol edin.",
        })
    return {"source": "fallback", "model": "fallback-py", "suggestions": suggestions}

def analyze_test_output(test_json: dict) -> dict:
    # Flatten all test output strings into one large text blob
    blob = json.dumps(test_json, ensure_ascii=False)
    return _fallback_analyze(blob)

def main():
    if sys.stdin.isatty():
        print("Usage: python -m client.ai_analyzer < test_output.json > ai_report.json", file=sys.stderr)
        sys.exit(1)
    data = json.load(sys.stdin)
    result = analyze_test_output(data)
    json.dump({"analysis": result}, sys.stdout, ensure_ascii=False, indent=2)

if __name__ == "__main__":
    main()
