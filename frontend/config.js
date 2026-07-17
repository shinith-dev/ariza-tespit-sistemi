// Frontend runtime config.
// Panel ve API aynı origin'de ise API_BASE boş bırakılır (relative /api/... kullanılır).
// Prod'da API ayrı domainde ise (örn. https://diagnosticosapi.shinithdev.xyz) burayı doldurun.
// Sondaki slash gerekmez; app.js otomatik temizler.
window.API_BASE = window.API_BASE || '';
