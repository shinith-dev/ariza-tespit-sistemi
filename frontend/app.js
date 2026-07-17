// Central Dashboard Application Logic
let wsClient = null;

// Force re-login if app version changed (clears stale tokens/state)
const APP_VERSION = '1.3.2';
if (localStorage.getItem('app_version') !== APP_VERSION) {
  localStorage.removeItem('auth_token');
  localStorage.removeItem('user_role');
  localStorage.removeItem('user');
  localStorage.setItem('app_version', APP_VERSION);
}

// Token expiry check - logout if token is expired
function checkTokenExpiry() {
  const token = localStorage.getItem('auth_token');
  if (!token) return false;
  
  try {
    const payload = JSON.parse(atob(token.split('.')[1]));
    const now = Date.now() / 1000;
    if (payload.exp && payload.exp < now) {
      console.log('Token expired, logging out');
      localStorage.removeItem('auth_token');
      localStorage.removeItem('user_role');
      localStorage.removeItem('user');
      location.reload();
      return false;
    }
    return true;
  } catch (e) {
    console.error('Token validation error:', e);
    return false;
  }
}

// Global fetch interceptor for 401 errors (only on API calls)
// Not: login / change-password / explicit auth uçları kendi hatalarını yönetir;
// bunlarda 401 gelirse sayfayı yenilemiyoruz, aksi halde kullanıcı yanlış şifre
// girdiğinde inline hata mesajı görünmeden sayfa "patlar".
const AUTH_BYPASS_PATHS = [
  '/api/auth/login',
  '/api/auth/change-password',
  '/api/auth/register'
];
// API_BASE — prod'da panel ve API ayrı domainde ise config.js'te tanımlanır.
// Boşsa relative path (aynı origin) kullanılır. Sondaki slash temizlenir.
const API_BASE = (window.API_BASE || '').replace(/\/+$/, '');
const originalFetch = window.fetch;
window.fetch = async function(...args) {
  // Relative /api/ çağrılarını API_BASE prefix'i ile yeniden yaz (geriye dönük uyumlu)
  if (API_BASE && typeof args[0] === 'string' && args[0].startsWith('/api/')) {
    args[0] = API_BASE + args[0];
  }
  const response = await originalFetch(...args);

  const url = args[0] ? args[0].toString() : '';
  // API_BASE ile yeniden yazılmış URL'lerde path kontrolü için prefix'i soy
  const pathForCheck = (API_BASE && url.startsWith(API_BASE)) ? url.slice(API_BASE.length) : url;
  const isApi = pathForCheck.startsWith('/api/');
  const isAuthEndpoint = AUTH_BYPASS_PATHS.some(p => pathForCheck.startsWith(p));

  if (response.status === 401 && isApi && !isAuthEndpoint) {
    // Token geçersiz/expired → tek seferlik yumuşak logout
    if (!window.__auth401Handled) {
      window.__auth401Handled = true;
      console.log('Received 401 from API, logging out');
      localStorage.removeItem('auth_token');
      localStorage.removeItem('user_role');
      localStorage.removeItem('user');
      location.reload();
    }
  }

  return response;
};

// Check token expiry every minute
setInterval(checkTokenExpiry, 60000);

// ── Dynamic Tooltip Handler ──
document.addEventListener('mouseenter', (e) => {
  // Handle text nodes - get parent element
  let target = e.target;
  if (!target || !target.closest) return;
  
  const el = target.closest('[data-tooltip]');
  if (!el) return;
  
  // Clear all existing tooltips first
  document.querySelectorAll('.dynamic-tooltip').forEach(t => t.remove());
  document.querySelectorAll('[data-tooltip]').forEach(elem => {
    if (elem._tooltip) {
      elem._tooltip = null;
    }
  });
  
  const tooltip = document.createElement('div');
  tooltip.className = 'dynamic-tooltip';
  tooltip.textContent = el.getAttribute('data-tooltip');
  tooltip.style.opacity = '0';
  tooltip.style.pointerEvents = 'none';
  document.body.appendChild(tooltip);
  
  // Calculate position after render
  setTimeout(() => {
    const rect = el.getBoundingClientRect();
    const tooltipRect = tooltip.getBoundingClientRect();
    
    let top = rect.bottom + 12;
    let left = rect.left + rect.width / 2 - tooltipRect.width / 2;
    
    // Prevent bottom overflow - show above if needed
    if (top + tooltipRect.height > window.innerHeight - 16) {
      top = rect.top - tooltipRect.height - 12;
    }
    
    // Prevent right overflow
    if (left + tooltipRect.width > window.innerWidth - 16) {
      left = window.innerWidth - tooltipRect.width - 16;
    }
    // Prevent left overflow
    if (left < 16) {
      left = 16;
    }
    
    tooltip.style.top = top + 'px';
    tooltip.style.left = left + 'px';
    tooltip.style.opacity = '1';
  }, 0);
  
  el._tooltip = tooltip;
}, true);

document.addEventListener('mouseleave', (e) => {
  let target = e.target;
  if (!target || !target.closest) return;
  
  const el = target.closest('[data-tooltip]');
  if (el && el._tooltip) {
    el._tooltip.remove();
    el._tooltip = null;
  }
}, true);

// Remove all tooltips on window blur (Alt+Tab, etc.)
window.addEventListener('blur', () => {
  document.querySelectorAll('.dynamic-tooltip').forEach(t => t.remove());
  document.querySelectorAll('[data-tooltip]').forEach(el => el._tooltip = null);
});

// Tab history for back/forward button navigation
let tabHistory = ['overview'];
let currentTabIndex = 0;

// Load tab history from localStorage
function loadTabHistory() {
  const saved = localStorage.getItem('tab_history');
  const savedIndex = localStorage.getItem('tab_history_index');
  if (saved) {
    try {
      tabHistory = JSON.parse(saved);
      currentTabIndex = parseInt(savedIndex) || 0;
    } catch {
      tabHistory = ['overview'];
      currentTabIndex = 0;
    }
  }
}

// Save tab history to localStorage
function saveTabHistory() {
  localStorage.setItem('tab_history', JSON.stringify(tabHistory));
  localStorage.setItem('tab_history_index', currentTabIndex.toString());
}

loadTabHistory();

// Prevent browser back/forward navigation — keep user in app
window.history.pushState(null, null, window.location.href);
window.addEventListener('popstate', (e) => {
  e.preventDefault();
  window.history.pushState(null, null, window.location.href);
});

// Handle mouse back/forward buttons
document.addEventListener('mousedown', (e) => {
  if (e.button === 3) { // XButton1 (back button)
    e.preventDefault();
    e.stopPropagation();
    if (currentTabIndex > 0) {
      currentTabIndex--;
      const prevTab = tabHistory[currentTabIndex];
      switchTab(prevTab);
      saveTabHistory();
    }
    return false;
  } else if (e.button === 4) { // XButton2 (forward button)
    e.preventDefault();
    e.stopPropagation();
    if (currentTabIndex < tabHistory.length - 1) {
      currentTabIndex++;
      const nextTab = tabHistory[currentTabIndex];
      switchTab(nextTab);
      saveTabHistory();
    }
    return false;
  }
}, true); // Use capture phase to intercept before other handlers

// 0. Login System
function initLogin() {
  const loginScreen = document.getElementById('login-screen');
  const mainApp = document.getElementById('main-app');
  const loginForm = document.getElementById('login-form');
  const logoutBtn = document.getElementById('logout-btn');
  const loginYear = document.getElementById('login-year');
  const menuToggle = document.getElementById('menu-toggle');
  
  // Close overview info card
  const closeOverviewBtn = document.getElementById('close-overview-card');
  if (closeOverviewBtn) {
    closeOverviewBtn.addEventListener('click', () => {
      const card = document.getElementById('system-overview-card');
      if (card) {
        card.style.display = 'none';
        localStorage.setItem('overview_card_closed', 'true');
      }
    });
  }
  
  // Restore overview card state
  if (localStorage.getItem('overview_card_closed') === 'true') {
    const card = document.getElementById('system-overview-card');
    if (card) card.style.display = 'none';
  }
  const sidebar = document.querySelector('.sidebar');

  // Set dynamic year
  if (loginYear) {
    loginYear.textContent = new Date().getFullYear();
  }

  // Mobile menu toggle
  const sidebarOverlay = document.getElementById('sidebar-overlay');
  if (menuToggle && sidebar) {
    menuToggle.addEventListener('click', () => {
      sidebar.classList.toggle('active');
      if (sidebarOverlay) sidebarOverlay.classList.toggle('active');
    });
  }

  if (sidebarOverlay) {
    sidebarOverlay.addEventListener('click', () => {
      sidebar.classList.remove('active');
      sidebarOverlay.classList.remove('active');
    });
  }

  // Handle login form submission
  if (loginForm) {
    loginForm.setAttribute('novalidate', 'novalidate');
    const submitBtn = loginForm.querySelector('button[type="submit"]');
    let inlineErr = document.getElementById('login-inline-error');
    if (!inlineErr) {
      inlineErr = document.createElement('div');
      inlineErr.id = 'login-inline-error';
      inlineErr.style.cssText = 'display:none;margin:0 0 0.75rem 0;padding:0.6rem 0.85rem;border-radius:8px;background:rgba(239,68,68,0.12);border:1px solid rgba(239,68,68,0.5);color:#fca5a5;font-size:0.85rem;';
      loginForm.insertBefore(inlineErr, loginForm.firstChild);
    }
    const showLoginError = (msg) => {
      inlineErr.textContent = msg;
      inlineErr.style.display = 'block';
      const pwd = document.getElementById('login-password');
      if (pwd) { pwd.value = ''; pwd.focus(); }
    };

    const handler = async (e) => {
      if (e) { e.preventDefault(); e.stopPropagation(); }
      inlineErr.style.display = 'none';
      const username = document.getElementById('login-username').value.trim();
      const password = document.getElementById('login-password').value;
      if (!username || !password) {
        showLoginError('Kullanıcı adı ve şifre zorunlu.');
        return false;
      }
      if (submitBtn) { submitBtn.disabled = true; submitBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Giriş yapılıyor...'; }
      try {
        const res = await fetch('/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username, password })
        });
        const data = await res.json().catch(() => ({}));
        if (res.ok && data.token) {
          localStorage.setItem('auth_token', data.token);
          const role = data.user?.role || 'admin';
          localStorage.setItem('user_role', role);
          localStorage.setItem('user', JSON.stringify(data.user || {}));
          showMainApp();
          applyRoleVisibility(role);
          initPostLogin();
          showToast('Giriş başarılı', 'success');
        } else {
          showLoginError(data.error || 'Kullanıcı adı veya şifre hatalı');
        }
      } catch (err) {
        console.error('Login error:', err);
        showLoginError('Sunucuya ulaşılamadı. Bağlantınızı kontrol edin.');
      } finally {
        if (submitBtn) { submitBtn.disabled = false; submitBtn.innerHTML = '<i class="fa-solid fa-sign-in-alt"></i> Giriş Yap'; }
      }
      return false;
    };

    loginForm.addEventListener('submit', handler);
    if (submitBtn) submitBtn.addEventListener('click', (e) => { e.preventDefault(); handler(e); });
  }

  // Handle logout
  if (logoutBtn) {
    logoutBtn.addEventListener('click', () => {
      localStorage.removeItem('auth_token');
      localStorage.removeItem('user_role');
      localStorage.removeItem('user');
      location.reload();
    });
  }

  function showMainApp() {
    if (loginScreen) loginScreen.style.display = 'none';
    if (mainApp) mainApp.style.display = 'flex';
  }
}

document.addEventListener('DOMContentLoaded', () => {
  initLogin();
  initClock();
  initTabs();

  // Restore session if token exists — validate before showing app
  const savedToken = localStorage.getItem('auth_token');
  const savedRole  = localStorage.getItem('user_role');
  const savedUser  = localStorage.getItem('user');
  
  // If user not in localStorage but token exists, decode token to get user info
  if (savedToken && !savedUser) {
    try {
      const payload = JSON.parse(atob(savedToken.split('.')[1]));
      const userObj = { username: payload.username, role: payload.role || savedRole };
      localStorage.setItem('user', JSON.stringify(userObj));
    } catch (e) { /* ignore */ }
  }
  
  if (savedToken) {
    // Check token expiry before restoring session
    if (!checkTokenExpiry()) {
      return;
    }
    
    fetch('/api/users', { headers: { 'Authorization': `Bearer ${savedToken}` } })
      .then(r => {
        if (r.ok || r.status === 200) {
          const loginScreen = document.getElementById('login-screen');
          const mainApp     = document.getElementById('main-app');
          if (loginScreen) loginScreen.style.display = 'none';
          if (mainApp)     mainApp.style.display = 'flex';
          if (savedRole)   applyRoleVisibility(savedRole);
          initPostLogin();
        } else {
          localStorage.removeItem('auth_token');
          localStorage.removeItem('user_role');
          localStorage.removeItem('user');
        }
      })
      .catch(() => {
        const loginScreen = document.getElementById('login-screen');
        const mainApp     = document.getElementById('main-app');
        if (loginScreen) loginScreen.style.display = 'none';
        if (mainApp)     mainApp.style.display = 'flex';
        if (savedRole)   applyRoleVisibility(savedRole);
        initPostLogin();
      });
  }

  setupWebSocket();

  // Refresh stats button
  const refreshBtn = document.getElementById('refresh-stats-btn');
  if (refreshBtn) {
    refreshBtn.addEventListener('click', () => {
      initStats();
      initNodes();
      initDatabaseLogs();
      initTechnicianPerformance();
      showToast("Veriler güncellendi", "success");
    });
  }
});

// 1. Clock (Istanbul Local Time)
function initClock() {
  const clock = document.getElementById('server-clock');
  setInterval(() => {
    const options = { timeZone: 'Europe/Istanbul', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false };
    const formatter = new Intl.DateTimeFormat('tr-TR', options);
    if (clock) clock.textContent = formatter.format(new Date()) + " (İstanbul)";
  }, 1000);
}

// 2. Tab Navigation
const tabMeta = {
  'overview': { title: 'Sistem Özeti', subtitle: 'Bağlı cihazları, arıza kayıtlarını ve test süreçlerini gerçek zamanlı izleyin.' },
  'nodes': { title: 'Cihaz Takip & İzleme', subtitle: 'Ağdaki aktif test donanımlarını ve test ilerleme durumlarını izleyin.' },
  'ai-diagnose': { title: 'Yapay Zeka Arıza Raporu', subtitle: 'Test raporlarını yükleyin ve detaylı arıza teşhis sonuçları alın.' },
  'hw-compat': { title: 'Donanım Uygunluk Analizi', subtitle: 'Bağlanan sistemlerin tam donanım envanteri ve AI uyumluluk değerlendirmesi.' },
  'licenses': { title: 'Lisanslar & Loglar', subtitle: 'Kurumsal lisans yetkilendirmelerini ve sistem veritabanı kayıtlarını inceleyin.' },
  'users': { title: 'Kullanıcı Yönetimi', subtitle: 'Sistem kullanıcılarını ekleyin, düzenleyin veya silin.' },
  'backup': { title: 'Yedekleme', subtitle: 'Veritabanı ve log yedeklerini yönetin.' },
  'technician-performance': { title: 'Teknisyen Performansı', subtitle: 'Teknisyenlerin test istatistiklerini tarih aralığına göre filtreleyin ve görüntüleyin.' },
  'technician-systems': { title: 'Teknisyen Sistem Listesi', subtitle: 'Hangi teknisyen hangi sistemi test etti, detaylı görüntüleyin.' },
  'reports': { title: 'Raporlar', subtitle: 'Performans, Excel ve PDF raporlarını oluşturun.' },
  'remote-console': { title: 'Uzaktan Konsol', subtitle: 'Aktif sistemlere bağlanın ve uzaktan komut çalıştırın.' },
  'iso-library': { title: 'ISO Kütüphanesi', subtitle: 'Mevcut ISO dosyalarını görüntüleyin, indirin ve (yetkiniz varsa) görünürlüğünü yönetin.' },
  'security': { title: 'Güvenlik Yönetimi', subtitle: 'IP engelleme, güvenlik logları ve lisans özetini yönetin (yalnız geliştirici).' },
  'settings': { title: 'Sistem Ayarları', subtitle: 'Genel, güvenlik ve bildirim ayarlarını yapılandırın.' }
};

function initTabs() {
  const navItems = document.querySelectorAll('.nav-item');
  navItems.forEach(item => {
    item.addEventListener('click', () => {
      const tabId = item.getAttribute('data-tab');
      switchTab(tabId);
    });
  });
}

function switchTab(tabId) {
  // Permission check for admin-only tabs
  const userRole = localStorage.getItem('user_role');
  const adminOnlyTabs = ['licenses', 'users', 'backup'];
  const devOnlyTabs = ['remote-console', 'security'];
  
  if (adminOnlyTabs.includes(tabId) && !['admin', 'developer'].includes(userRole)) {
    showToast('Bu sayfaya erişim yetkiniz yok', 'error');
    return; // Prevent tab switch
  }
  if (devOnlyTabs.includes(tabId) && userRole !== 'developer') {
    showToast('Bu sayfaya erişim yetkiniz yok', 'error');
    return;
  }
  
  // Track tab history for back/forward buttons
  if (tabHistory[currentTabIndex] !== tabId) {
    tabHistory = tabHistory.slice(0, currentTabIndex + 1);
    tabHistory.push(tabId);
    currentTabIndex = tabHistory.length - 1;
    saveTabHistory();
  }
  
  // Close mobile sidebar on tab switch
  const sidebar = document.querySelector('.sidebar');
  const overlay = document.getElementById('sidebar-overlay');
  if (window.innerWidth <= 768 && sidebar) {
    sidebar.classList.remove('active');
    if (overlay) overlay.classList.remove('active');
  }

  // Update nav active state
  document.querySelectorAll('.nav-item').forEach(btn => {
    btn.classList.toggle('active', btn.getAttribute('data-tab') === tabId);
  });

  // Update tab content visibility
  document.querySelectorAll('.tab-content').forEach(tab => {
    tab.classList.toggle('active', tab.id === `tab-${tabId}`);
  });

  // Update headers
  const meta = tabMeta[tabId];
  if (meta) {
    document.getElementById('page-title').textContent = meta.title;
    document.getElementById('page-subtitle').textContent = meta.subtitle;
  }

  // Tab-specific hooks
  if (tabId === 'technician-systems') loadTechnicianSystems();
  if (tabId === 'backup') loadDbLogs();
  if (tabId === 'overview') loadOverviewTechPerf();
  if (tabId === 'hw-compat') { loadHwCompatibility(); loadCrashRecovered(); }
  if (tabId === 'iso-library') {
    loadIsos();
  }
  if (tabId === 'licenses') {
    if (typeof loadUsbKeys === 'function') loadUsbKeys();
    if (typeof loadTechnicians === 'function') loadTechnicians();
    if (typeof loadLicenseTechSelect === 'function') loadLicenseTechSelect();
    if (typeof loadLicenseIsoSelect === 'function') loadLicenseIsoSelect();
  }
  if (tabId === 'users') {
    if (typeof loadUsers === 'function') loadUsers();
  }
  if (tabId === 'reports') {
    if (typeof loadReport === 'function') loadReport();
  }
  if (tabId === 'security') {
    if (typeof loadSecurityPanel === 'function') loadSecurityPanel();
  }
}

// ── Güvenlik Yönetim Paneli (developer-only) ──
function loadSecurityPanel() {
  loadLicenseSummary();
  loadBannedIps();
  loadSecurityLogs();
}

function _authHeaders() {
  const token = localStorage.getItem('auth_token');
  return token ? { 'Authorization': `Bearer ${token}` } : {};
}

async function loadLicenseSummary() {
  try {
    const res = await fetch('/api/admin/license-summary', { headers: _authHeaders() });
    if (!res.ok) return;
    const d = await res.json();
    const set = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
    set('lic-total', d.total); set('lic-active', d.active);
    set('lic-inactive', d.inactive); set('lic-expired', d.expired);
  } catch (e) { /* sessiz */ }
}

async function loadBannedIps() {
  const tbody = document.getElementById('banned-ips-body');
  if (!tbody) return;
  try {
    const res = await fetch('/api/admin/banned-ips', { headers: _authHeaders() });
    if (!res.ok) throw new Error('API hatası: ' + res.status);
    const rows = await res.json();
    if (!rows.length) {
      tbody.innerHTML = '<tr><td colspan="6" style="text-align:center;color:var(--text-muted);">Engellenmiş IP yok</td></tr>';
      return;
    }
    tbody.innerHTML = rows.map(r => {
      const exp = r.expires_at ? new Date(r.expires_at).toLocaleString('tr-TR') : 'Kalıcı';
      const durum = r.expired
        ? '<span class="badge" style="background:#6b7280;">Süresi doldu</span>'
        : '<span class="badge" style="background:#ef4444;">Aktif</span>';
      return `<tr>
        <td><code>${escapeHtml(r.ip)}</code></td>
        <td>${escapeHtml(r.reason || '—')}</td>
        <td>${escapeHtml(r.created_by || '—')}</td>
        <td>${exp}</td>
        <td>${durum}</td>
        <td><button class="btn btn-sm btn-secondary" onclick="unbanIp(${r.id})" data-tooltip="Bu IP'nin banını kaldır"><i class="fa-solid fa-trash"></i></button></td>
      </tr>`;
    }).join('');
  } catch (e) {
    tbody.innerHTML = `<tr><td colspan="6" style="text-align:center;color:#f87171;">Yüklenemedi: ${escapeHtml(e.message)}</td></tr>`;
  }
}

async function banIp(ip, reason, expiresAt) {
  try {
    const body = { ip, reason };
    if (expiresAt) body.expires_at = new Date(expiresAt).toISOString();
    const res = await fetch('/api/admin/banned-ips', {
      method: 'POST',
      headers: { ..._authHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    const d = await res.json();
    if (!res.ok) throw new Error(d.error || 'Hata');
    showToast('IP engellendi', 'success');
    loadBannedIps();
  } catch (e) { showToast('IP engellenemedi: ' + e.message, 'error'); }
}

async function unbanIp(id) {
  if (!confirm('Bu IP banını kaldırmak istediğinize emin misiniz?')) return;
  try {
    const res = await fetch(`/api/admin/banned-ips/${id}`, { method: 'DELETE', headers: _authHeaders() });
    const d = await res.json();
    if (!res.ok) throw new Error(d.error || 'Hata');
    showToast('Ban kaldırıldı', 'success');
    loadBannedIps();
  } catch (e) { showToast('Ban kaldırılamadı: ' + e.message, 'error'); }
}

async function loadSecurityLogs() {
  const tbody = document.getElementById('security-logs-body');
  if (!tbody) return;
  const level = document.getElementById('security-log-level')?.value || 'SECURITY';
  try {
    const res = await fetch(`/api/admin/security-logs?level=${encodeURIComponent(level)}`, { headers: _authHeaders() });
    if (!res.ok) throw new Error('API hatası: ' + res.status);
    const logs = await res.json();
    if (!logs.length) {
      tbody.innerHTML = '<tr><td colspan="4" style="text-align:center;color:var(--text-muted);">Kayıt yok</td></tr>';
      return;
    }
    const levelColor = { SECURITY: '#fbbf24', ERROR: '#f87171', INFO: '#60a5fa' };
    tbody.innerHTML = logs.map(l => `<tr>
      <td style="white-space:nowrap;">${new Date(l.timestamp).toLocaleString('tr-TR')}</td>
      <td><span class="badge" style="background:${levelColor[l.level] || '#6b7280'};">${escapeHtml(l.level)}</span></td>
      <td>${escapeHtml(l.message)}</td>
      <td>${escapeHtml(l.username || '—')}</td>
    </tr>`).join('');
  } catch (e) {
    tbody.innerHTML = `<tr><td colspan="4" style="text-align:center;color:#f87171;">Yüklenemedi: ${escapeHtml(e.message)}</td></tr>`;
  }
}

// Fetch with timeout helper
async function fetchWithTimeout(url, options = {}, timeoutMs = 10000) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    clearTimeout(timeoutId);
    return res;
  } catch (err) {
    clearTimeout(timeoutId);
    if (err.name === 'AbortError') throw new Error(`Timeout: ${url}`);
    throw err;
  }
}

// Cache invalidation helper
function invalidateCache(key) {
  const cacheKey = `cache_${key}`;
  localStorage.removeItem(cacheKey);
  localStorage.removeItem(`${cacheKey}_timestamp`);
}

function getCachedData(key, maxAgeMs = 300000) {
  const cacheKey = `cache_${key}`;
  const data = localStorage.getItem(cacheKey);
  const timestamp = localStorage.getItem(`${cacheKey}_timestamp`);
  
  if (!data || !timestamp) return null;
  if (Date.now() - parseInt(timestamp) > maxAgeMs) {
    invalidateCache(key);
    return null;
  }
  
  try {
    return JSON.parse(data);
  } catch {
    invalidateCache(key);
    return null;
  }
}

function setCachedData(key, data) {
  const cacheKey = `cache_${key}`;
  localStorage.setItem(cacheKey, JSON.stringify(data));
  localStorage.setItem(`${cacheKey}_timestamp`, Date.now().toString());
}

// 3. Stats Loader
async function initStats() {
  try {
    const token = localStorage.getItem('auth_token');
    const headers = token ? { 'Authorization': `Bearer ${token}` } : {};
    const res = await fetchWithTimeout('/api/stats', { headers }, 8000);
    if (!res.ok) throw new Error('Stats request failed');
    const data = await res.json();

    document.getElementById('stat-active-nodes').textContent = data.activeNodesCount || 0;
    document.getElementById('stat-completed-tests').textContent = data.completedTests || 0;
    document.getElementById('stat-faulty-systems').textContent = data.faultySystems || 0;
    document.getElementById('stat-licenses').textContent = data.licenseCount || 0;

    const techCountEl = document.getElementById('stat-technicians');
    const activeLicEl = document.getElementById('stat-active-licenses');
    if (techCountEl) techCountEl.textContent = data.technicianCount || 0;
    if (activeLicEl) activeLicEl.textContent = data.activeLicenses || 0;

    const overviewBadge = document.getElementById('overview-badge');
    const nodesBadge = document.getElementById('nodes-badge');
    const licensesBadge = document.getElementById('licenses-badge');
    if (overviewBadge) overviewBadge.textContent = data.activeNodesCount || 0;
    if (nodesBadge) nodesBadge.textContent = data.activeNodesCount || 0;
    if (licensesBadge) licensesBadge.textContent = data.licenseCount || 0;

    // Make stat cards clickable for drill-down
    setupStatCardDrilldown();
  } catch (err) {
    console.error('Error loading stats:', err);
  }
}

function setupStatCardDrilldown() {
  const bind = (id, handler, title) => {
    const card = document.getElementById(id)?.closest('.stat-card');
    if (card && !card.dataset.drilldownBound) {
      card.dataset.drilldownBound = '1';
      card.style.cursor = 'pointer';
      if (title) card.title = title;
      card.addEventListener('click', handler);
    }
  };
  bind('stat-completed-tests', () => {
    switchTab('reports');
    // clear filters and load all
    const sf = document.getElementById('report-status-filter');
    if (sf) sf.value = 'completed';
    loadReport();
  }, 'Tamamlanan test raporlarını göster');

  bind('stat-faulty-systems', () => {
    switchTab('reports');
    const sf = document.getElementById('report-status-filter');
    if (sf) sf.value = 'failed';
    loadReport();
  }, 'Arızalı sistem raporlarını göster');

  bind('stat-active-nodes', () => switchTab('nodes'), 'Aktif cihazları göster');
  bind('stat-licenses',     () => switchTab('licenses'), 'Lisans yönetimi');
  bind('stat-technicians',  () => switchTab('technician-performance'), 'Teknisyen performansı');
}

async function showCompletedTestsModal() {
  const token = localStorage.getItem('auth_token');
  let existing = document.getElementById('completed-tests-modal');
  if (existing) { existing.remove(); }

  const modal = document.createElement('div');
  modal.id = 'completed-tests-modal';
  modal.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.7);z-index:9999;display:flex;align-items:center;justify-content:center;padding:1rem;';
  modal.innerHTML = `
    <div style="background:hsl(230,45%,8%);border:1px solid rgba(255,255,255,0.1);border-radius:16px;width:100%;max-width:900px;max-height:85vh;display:flex;flex-direction:column;overflow:hidden;">
      <div style="display:flex;align-items:center;justify-content:space-between;padding:1.25rem 1.5rem;border-bottom:1px solid rgba(255,255,255,0.08);">
        <h3 style="margin:0;color:var(--text-main);"><i class="fa-solid fa-list-check" style="color:var(--primary);margin-right:0.5rem;"></i>Tamamlanan Test Oturumları</h3>
        <button onclick="document.getElementById('completed-tests-modal').remove()" style="background:none;border:none;color:var(--text-muted);font-size:1.25rem;cursor:pointer;"><i class="fa-solid fa-xmark"></i></button>
      </div>
      <div style="overflow-y:auto;padding:1rem 1.5rem;">
        <div id="completed-tests-modal-body" style="color:var(--text-muted);text-align:center;padding:2rem;"><i class="fa-solid fa-spinner fa-spin"></i> Yükleniyor...</div>
      </div>
    </div>`;
  document.body.appendChild(modal);
  modal.addEventListener('click', e => { if (e.target === modal) modal.remove(); });

  try {
    const res = await fetch('/api/stats/completed-tests', { headers: { 'Authorization': `Bearer ${token}` } });
    const sessions = await res.json();
    const body = document.getElementById('completed-tests-modal-body');
    if (!sessions.length) {
      body.innerHTML = '<p>Henüz tamamlanmış test oturumu yok.</p>';
      return;
    }
    body.innerHTML = `<table class="table" style="font-size:0.85rem;">
      <thead><tr><th>Hostname</th><th>MAC Adresi</th><th>Teknisyen</th><th>Durum</th><th>İlerleme</th><th>Başlangıç</th></tr></thead>
      <tbody>${sessions.map(s => `
        <tr>
          <td><strong>${s.hostname}</strong></td>
          <td><code style="background:rgba(59,130,246,0.15);padding:2px 5px;border-radius:4px;">${s.mac_address}</code></td>
          <td>${s.technician}</td>
          <td><span class="badge badge-${s.status === 'completed' ? 'green' : s.status === 'failed' ? 'red' : 'blue'}">${s.status}</span></td>
          <td>%${s.progress || 0}</td>
          <td>${s.started_at ? new Date(s.started_at).toLocaleString('tr-TR') : '-'}</td>
        </tr>`).join('')}
      </tbody></table>`;
  } catch (err) {
    document.getElementById('completed-tests-modal-body').innerHTML = '<p style="color:var(--danger);">Veriler yüklenemedi.</p>';
  }
}

// 4. Nodes Fetching
async function initNodes() {
  try {
    const token = localStorage.getItem('auth_token');
    const res = await fetchWithTimeout('/api/nodes', { headers: { 'Authorization': `Bearer ${token}` } }, 8000);
    if (!res.ok) throw new Error("Nodes request failed");
    const nodes = await res.json();
    renderNodesTable(nodes);
  } catch (err) {
    console.error("Error loading nodes:", err);
  }
}

function renderNodesTable(nodes) {
  const tableBody = document.getElementById('nodes-table-body');
  const countBadge = document.getElementById('nodes-count-badge');
  if (!tableBody) return;

  if (countBadge) countBadge.textContent = `${nodes.length} Cihaz`;
  tableBody.innerHTML = '';

  nodes.forEach(node => {
    const tr = document.createElement('tr');

    let statusClass = 'badge-blue';
    let statusText = 'Bağlandı';
    if (node.status === 'Testing') {
      statusClass = 'badge-orange';
      statusText = 'Test Ediliyor';
    } else if (node.status === 'Failure') {
      statusClass = 'badge-red';
      statusText = 'Hata Tespit Edildi';
    } else if (node.status === 'Online') {
      statusClass = 'badge-green';
      statusText = 'Çevrimiçi (Boşta)';
    }

    const activeHours = node.active_hours || '0.0';
    const nodeId = node.nodeId || node.id;

    const techName = node.technicianName || node.technician || '—';
    const usbKey   = node.usbKey || node.usb_key || '—';
    const techBadge = techName !== '—'
      ? `<span class="node-tech-badge"><i class="fa-solid fa-user-tie"></i> ${techName}</span>`
      : `<span style="color:var(--text-muted);font-size:0.78rem;">—</span>`;
    const usbBadge = usbKey !== '—'
      ? `<code style="background:rgba(245,158,11,0.12);color:var(--gold);padding:2px 6px;border-radius:4px;font-size:0.78rem;">${usbKey.slice(0,12)}…</code>`
      : `<span style="color:var(--text-muted);font-size:0.78rem;">—</span>`;

    tr.innerHTML = `
      <td><strong>${node.hostname}</strong></td>
      <td><code style="background:rgba(59,130,246,0.2);padding:2px 6px;border-radius:4px;font-size:0.82rem;">${node.mac || 'Bilinmeyen'}</code></td>
      <td style="font-size:0.85rem;">${node.ip}</td>
      <td>${techBadge}</td>
      <td>${usbBadge}</td>
      <td><span style="font-size:0.85rem;">${activeHours} saat</span></td>
      <td style="width:160px;">
        <div style="font-size:0.72rem;margin-bottom:0.2rem;text-align:right;color:var(--text-muted);">%${node.progress}</div>
        <div class="progress-bar-container">
          <div class="progress-bar-fill" style="width:${node.progress}%"></div>
        </div>
      </td>
      <td><span class="badge ${statusClass}">${statusText}</span></td>
      <td>
        <button class="btn btn-sm btn-primary" onclick="startRemoteTest('${nodeId}', 'all')">
          <i class="fa-solid fa-play"></i> Test Başlat
        </button>
      </td>
    `;
    tableBody.appendChild(tr);
  });
}

// 4.1 Start Remote Test
async function startRemoteTest(nodeId, testType) {
  try {
    const res = await fetch('/api/nodes/start-test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nodeId, testType })
    });
    const data = await res.json();

    if (res.ok && data.success) {
      showToast(`Test başlatma komutu gönderildi: ${nodeId}`, "success");
    } else {
      showToast("Test başlatılamadı.", "error");
    }
  } catch (err) {
    showToast("Bağlantı hatası.", "error");
  }
}

// 5. WebSocket Integration
function setupWebSocket() {
  // API_BASE tanımlıysa WS de o host'a gider (http→ws / https→wss); değilse same-origin.
  let wsUrl;
  if (API_BASE) {
    wsUrl = API_BASE.replace(/^http/, 'ws') + '/ws/telemetry';
  } else {
    const wsProtocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    wsUrl = `${wsProtocol}//${window.location.host}/ws/telemetry`;
  }
  
  try {
    wsClient = new WebSocket(wsUrl);

    wsClient.onmessage = (event) => {
      const msg = JSON.parse(event.data);
      if (msg.type === "ACTIVE_NODES_UPDATE") {
        renderNodesTable(msg.nodes);
        updateLiveFeed(msg.nodes);
        renderRadarChart(msg.nodes);
      }
    };

    wsClient.onclose = () => {
      console.warn("WebSocket closed. Reconnecting in 5 seconds...");
      setTimeout(setupWebSocket, 5000);
    };

    wsClient.onerror = (err) => {
      console.error("WebSocket error:", err);
    };
  } catch (e) {
    console.error("WS connection skipped:", e.message);
  }
}

function updateLiveFeed(nodes) {
  const feed = document.getElementById('live-activity-feed');
  if (!feed) return;

  const node = nodes[Math.floor(Math.random() * nodes.length)];
  if (!node) return;

  const time = new Date().toLocaleTimeString('tr-TR');
  const div = document.createElement('div');
  div.className = 'feed-item';
  
  let desc = `<strong>${node.hostname}</strong>: ${node.currentTest} aşaması güncellendi.`;
  if (node.status === 'Failure') {
    div.classList.add('text-danger');
    desc = `<strong>${node.hostname}</strong>: ${node.currentTest} sırasında donanımsal kritik kararsızlık! [DİKKAT]`;
  } else if (node.progress === 100) {
    desc = `<strong>${node.hostname}</strong>: Tüm stress testleri başarıyla tamamlandı. Rapor üretiliyor.`;
  }

  div.innerHTML = `
    <div class="feed-time">${time}</div>
    <div class="feed-desc">${desc}</div>
  `;

  feed.prepend(div);
  if (feed.children.length > 10) {
    feed.removeChild(feed.lastChild);
  }
}

let healthRadarChart = null;

function renderRadarChart(nodes) {
  const ctx = document.getElementById('health-radar-chart');
  if (!ctx) return;
  
  // Calculate average health based on active nodes
  let cpu = 100, ram = 100, gpu = 100, disk = 100, network = 100;
  
  if (nodes.length > 0) {
    let failurePenalty = 0;
    nodes.forEach(node => {
      if (node.status === 'Failure') failurePenalty += 20;
    });
    // Just a fun mock calculation to make the radar dynamic based on load
    const loadPenalty = (nodes.length * 2);
    cpu = Math.max(40, 100 - loadPenalty - failurePenalty + Math.random() * 5);
    ram = Math.max(50, 100 - (loadPenalty * 1.2) - (failurePenalty/2) + Math.random() * 5);
    gpu = Math.max(30, 100 - (loadPenalty * 0.8) - failurePenalty + Math.random() * 10);
    disk = Math.max(60, 100 - (loadPenalty * 0.5) + Math.random() * 2);
    network = Math.max(80, 100 - loadPenalty + Math.random() * 5);
  }

  const data = {
    labels: ['İşlemci (CPU)', 'Bellek (RAM)', 'Grafik (GPU)', 'Depolama (I/O)', 'Ağ (Net)'],
    datasets: [{
      label: 'Filo Ortalama Sağlık %',
      data: [cpu, ram, gpu, disk, network],
      backgroundColor: 'rgba(59, 130, 246, 0.2)',
      borderColor: 'rgba(59, 130, 246, 1)',
      pointBackgroundColor: 'rgba(34, 197, 94, 1)',
      pointBorderColor: '#fff',
      pointHoverBackgroundColor: '#fff',
      pointHoverBorderColor: 'rgba(34, 197, 94, 1)',
      borderWidth: 2,
    }]
  };

  if (healthRadarChart) {
    healthRadarChart.data = data;
    healthRadarChart.update();
  } else {
    healthRadarChart = new Chart(ctx, {
      type: 'radar',
      data: data,
      options: {
        responsive: true,
        maintainAspectRatio: false,
        scales: {
          r: {
            angleLines: { color: 'rgba(255, 255, 255, 0.1)' },
            grid: { color: 'rgba(255, 255, 255, 0.1)' },
            pointLabels: { color: 'rgba(215, 222, 233, 0.8)', font: { size: 11, family: 'Outfit' } },
            ticks: { display: false, min: 0, max: 100 }
          }
        },
        plugins: {
          legend: { display: false },
          tooltip: {
            backgroundColor: 'rgba(15, 23, 42, 0.9)',
            titleFont: { family: 'Outfit', size: 13 },
            bodyFont: { family: 'Outfit', size: 12 },
            padding: 10,
            cornerRadius: 8,
            displayColors: false
          }
        }
      }
    });
  }
}

// 6. Drag and Drop JSON Upload & AI Analysis
function initDragDrop() {
  const dropZone = document.getElementById('log-drop-zone');
  const fileInput = document.getElementById('log-file-input');
  const analyzeBtn = document.getElementById('analyze-btn');

  if (dropZone && fileInput) {
    dropZone.addEventListener('click', () => fileInput.click());
    
    dropZone.addEventListener('dragover', (e) => {
      e.preventDefault();
      dropZone.classList.add('dragover');
    });

    dropZone.addEventListener('dragleave', () => {
      dropZone.classList.remove('dragover');
    });

    dropZone.addEventListener('drop', (e) => {
      e.preventDefault();
      dropZone.classList.remove('dragover');
      const file = e.dataTransfer.files[0];
      if (file && file.type === "application/json") {
        handleFileSelect(file);
      } else {
        showToast("Lütfen sadece JSON dosyası yükleyin.", "error");
      }
    });

    fileInput.addEventListener('change', (e) => {
      const file = e.target.files[0];
      if (file) handleFileSelect(file);
    });
  }

  if (analyzeBtn) {
    analyzeBtn.addEventListener('click', runAiAnalysis);
  }
}

function handleFileSelect(file) {
  const reader = new FileReader();
  reader.onload = (e) => {
    try {
      const json = JSON.parse(e.target.result);
      document.getElementById('raw-json-input').value = JSON.stringify(json, null, 2);
      showToast("Dosya yüklendi, analiz etmeye hazır.", "success");
    } catch (err) {
      showToast("Geçersiz JSON formatı.", "error");
    }
  };
  reader.readAsText(file);
}

async function runAiAnalysis() {
  const jsonInput = document.getElementById('raw-json-input').value.trim();
  if (!jsonInput) {
    showToast("Lütfen önce bir log dosyası yükleyin veya JSON yapıştırın.", "error");
    return;
  }

  try {
    let testResults;
    try {
      testResults = JSON.parse(jsonInput);
    } catch (e) {
      showToast("JSON formatı hatalı. Lütfen düzeltin.", "error");
      return;
    }

    const analyzeBtn = document.getElementById('analyze-btn');
    analyzeBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Teşhis ediliyor...';
    analyzeBtn.disabled = true;

    const res = await fetch('/api/ai/analyze-raw', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ testResults })
    });

    if (!res.ok) throw new Error('AI analysis request failed');
    const data = await res.json();
    console.log('[AI] source:', data.source, '| model:', data.model, '| titles:', (data.analysis?.suggestions||[]).map(s=>s.title));
    // Kaynağı net belirle: backend `source` döner ('gemini' | 'fallback'); eski uyumluluk için model'e de bak.
    const isFallback = data.source ? data.source !== 'gemini' : (data.model === 'fallback-js');
    const modelLabel = isFallback ? 'Offline Fallback' : `AI (${data.model || 'gemini'})`;
    renderAiReport(data.analysis.suggestions, modelLabel, isFallback);
  } catch (err) {
    showToast("AI analizi başarısız oldu: " + err.message, "error");
  } finally {
    const analyzeBtn = document.getElementById('analyze-btn');
    analyzeBtn.innerHTML = '<i class="fa-solid fa-magic"></i> AI Teşhis Raporu Üret';
    analyzeBtn.disabled = false;
  }
}

function renderAiReport(suggestions, model, isFallback) {
  document.getElementById('ai-empty-state').style.display = 'none';
  const visualReport = document.getElementById('ai-report-visual');
  visualReport.style.display = 'flex';

  const timeEl = document.getElementById('visual-report-time');
  if (timeEl) {
    const fallbackNote = isFallback
      ? ' <span style="background:rgba(245,158,11,0.18);color:var(--warning);font-size:0.7rem;padding:1px 7px;border-radius:12px;margin-left:6px;"><i class="fa-solid fa-triangle-exclamation"></i> Offline Fallback ile bulunmuştur</span>'
      : ' <span style="background:rgba(34,197,94,0.15);color:var(--success);font-size:0.7rem;padding:1px 7px;border-radius:12px;margin-left:6px;"><i class="fa-solid fa-robot"></i> ' + model + '</span>';
    timeEl.innerHTML = new Date().toLocaleString('tr-TR') + fallbackNote;
  }

  const recommendationsList = document.getElementById('visual-recommendations');
  recommendationsList.innerHTML = '';

  const hasFault = suggestions.some(s => s.severity === 'critical' || s.severity === 'warning');
  const badge = document.getElementById('visual-report-badge');
  const cpuCard = document.getElementById('health-cpu');
  const ramCard = document.getElementById('health-ram');
  const gpuCard = document.getElementById('health-gpu');
  const motherboardCard = document.getElementById('health-motherboard');
  const diskCard = document.getElementById('health-disk');

  // Reset health cards
  if (cpuCard) { cpuCard.className = 'health-item pass'; cpuCard.querySelector('span').textContent = 'CPU: Stabil'; }
  if (ramCard) { ramCard.className = 'health-item pass'; ramCard.querySelector('span').textContent = 'RAM: Stabil'; }
  if (gpuCard) { gpuCard.className = 'health-item pass'; gpuCard.querySelector('span').textContent = 'GPU: Stabil'; }
  if (motherboardCard) { motherboardCard.className = 'health-item pass'; motherboardCard.querySelector('span').textContent = 'Anakart: Stabil'; }
  if (diskCard) { diskCard.className = 'health-item pass'; diskCard.querySelector('span').textContent = 'Disk: Stabil'; }

  if (badge) {
    badge.className = hasFault ? 'report-badge badge-red' : 'report-badge badge-green';
    badge.textContent = hasFault ? 'Donanımsal Sorun Tespit Edildi' : 'Tüm Testler Başarılı';
  }

  suggestions.forEach(s => {
    const sevColor = s.severity === 'critical' ? 'var(--danger)' : s.severity === 'warning' ? 'var(--warning)' : 'var(--primary)';
    const sevIcon = s.severity === 'critical' ? 'fa-circle-exclamation' : s.severity === 'warning' ? 'fa-triangle-exclamation' : 'fa-circle-check';
    const sevLabel = s.severity === 'critical' ? 'Kritik' : s.severity === 'warning' ? 'Uyarı' : 'Bilgi';
    const title = s.title || 'Teşhis';
    const description = s.description || '';
    const recommendation = s.recommendation || '';

    const li = document.createElement('li');
    li.style.cssText = `margin-bottom:1rem;padding:1rem;background:rgba(255,255,255,0.04);border-radius:10px;border-left:3px solid ${sevColor}`;
    // Nokta-atışı alanları (yeni şema)
    const component = s.component || null;
    const locationLabel = s.location?.label || null;
    const evidence = Array.isArray(s.evidence) ? s.evidence : [];

    // Lokasyon detayları (null olmayan alanları human-readable formatla)
    const locParts = [];
    if (s.location) {
      if (s.location.dimm_slot)       locParts.push(`<b>DIMM:</b> ${s.location.dimm_slot}`);
      if (s.location.cpu_core != null) locParts.push(`<b>Core:</b> ${s.location.cpu_core}`);
      if (s.location.pci_bdf)         locParts.push(`<b>PCI:</b> ${s.location.pci_bdf}`);
      if (s.location.pcie_lane)       locParts.push(`<b>Lane:</b> ${s.location.pcie_lane}`);
      if (s.location.psu_rail)        locParts.push(`<b>Rail:</b> ${s.location.psu_rail}`);
      if (s.location.nvme_namespace)  locParts.push(`<b>NVMe NS:</b> ${s.location.nvme_namespace}`);
      if (s.location.sata_port)       locParts.push(`<b>SATA:</b> ${s.location.sata_port}`);
      if (s.location.hwmon_path)      locParts.push(`<b>HWMon:</b> ${s.location.hwmon_path}`);
    }

    li.innerHTML = `
      <div style="display:flex;align-items:center;gap:0.5rem;margin-bottom:0.4rem;flex-wrap:wrap;">
        <i class="fa-solid ${sevIcon}" style="color:${sevColor};"></i>
        <strong style="color:var(--text-main);">${title}</strong>
        ${component ? `<span style="font-size:.7rem;background:rgba(99,102,241,.2);color:var(--primary);padding:2px 8px;border-radius:6px;font-weight:600;">${component}</span>` : ''}
        <span style="font-size:0.75rem;background:${sevColor};color:#fff;padding:1px 7px;border-radius:20px;margin-left:auto;">${sevLabel}</span>
      </div>
      ${locationLabel ? `
        <div style="font-size:.8rem;background:rgba(0,0,0,.25);border-left:2px solid ${sevColor};padding:.4rem .6rem;margin:.4rem 0;border-radius:0 6px 6px 0;">
          <i class="fa-solid fa-crosshairs" style="color:${sevColor};margin-right:4px;"></i>
          <strong>Nokta Atışı:</strong> ${locationLabel}
          ${locParts.length ? `<div style="margin-top:.25rem;font-size:.75rem;color:var(--text-muted);">${locParts.join(' &middot; ')}</div>` : ''}
        </div>` : ''}
      ${description ? `<p style="font-size:0.85rem;color:var(--text-muted);margin:0.3rem 0;">${description}</p>` : ''}
      ${evidence.length ? `
        <details style="margin:.3rem 0;">
          <summary style="font-size:.75rem;color:var(--text-muted);cursor:pointer;"><i class="fa-solid fa-magnifying-glass"></i> Kanıt (${evidence.length})</summary>
          <ul style="margin:.25rem 0 .25rem 1.2rem;font-size:.75rem;font-family:monospace;color:var(--text-muted);">
            ${evidence.map(e => `<li>${String(e).slice(0, 240)}</li>`).join('')}
          </ul>
        </details>` : ''}
      ${recommendation ? `<p style="font-size:0.85rem;color:var(--text-main);margin:0;"><i class="fa-solid fa-wrench" style="color:var(--primary);margin-right:4px;"></i><strong>Çözüm:</strong> ${recommendation}</p>` : ''}`;
    recommendationsList.appendChild(li);

    const titleLow = title.toLowerCase();
    const descLow   = (description || '').toLowerCase();
    // CPU: title contains cpu/işlemci/voltaj/mce
    if ((titleLow.includes('cpu') || titleLow.includes('işlemci') || titleLow.includes('voltaj') || titleLow.includes('mce')) && cpuCard) {
      cpuCard.className = 'health-item fail';
      cpuCard.querySelector('span').textContent = 'CPU: Hata';
    }
    // RAM: only trigger when title explicitly mentions ram, memory instability, or ecc — NOT generic 'bellek nesli' (motherboard context)
    const isRamTitle = titleLow.includes('ram') ||
      (titleLow.includes('bellek') && !titleLow.includes('nesli') && !titleLow.includes('anakart'));
    if (isRamTitle && ramCard) {
      ramCard.className = 'health-item fail';
      ramCard.querySelector('span').textContent = 'RAM: Hata';
    }
    // GPU: title contains gpu/ekran kartı/pcie/grafik
    if ((titleLow.includes('gpu') || titleLow.includes('ekran kartı') || titleLow.includes('pcie') || titleLow.includes('grafik')) && gpuCard) {
      gpuCard.className = 'health-item fail';
      gpuCard.querySelector('span').textContent = 'GPU: Hata';
    }
    // Disk
    if ((titleLow.includes('disk') || titleLow.includes('s.m.a.r.t') || titleLow.includes('depolama') || titleLow.includes('nvme') || titleLow.includes('ssd')) && diskCard) {
      diskCard.className = 'health-item fail';
      diskCard.querySelector('span').textContent = 'Disk: Hata';
    }
    // Anakart / Motherboard / USB
    if ((titleLow.includes('anakart') || titleLow.includes('motherboard') || titleLow.includes('usb') || titleLow.includes('pch') || titleLow.includes('chipset')) && motherboardCard) {
      motherboardCard.className = 'health-item fail';
      motherboardCard.querySelector('span').textContent = 'Anakart: Hata';
    }
  });
}

function resetAiTab() {
  document.getElementById('ai-report-visual').style.display = 'none';
  document.getElementById('ai-empty-state').style.display = 'flex';
  document.getElementById('raw-json-input').value = '';
}

// 8. License Validator
function initLicenseValidation() {
  const validateBtn = document.getElementById('validate-license-btn');
  const keyInput = document.getElementById('license-key-input');
  const resultDiv = document.getElementById('license-validation-result');

  if (validateBtn) {
    validateBtn.addEventListener('click', async () => {
      const key = keyInput.value.trim();
      if (!key) {
        showToast("Lütfen bir lisans anahtarı girin.", "error");
        return;
      }

      resultDiv.innerHTML = '<span style="color: var(--text-muted);"><i class="fa-solid fa-spinner fa-spin"></i> Doğrulanıyor...</span>';

      try {
        const res = await fetch('/api/licenses/validate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ key })
        });
        const data = await res.json();

        if (res.ok && data.success) {
          resultDiv.innerHTML = `
            <div class="success-box" style="padding: 1rem; border-radius: 8px;">
              <span style="color: var(--success); font-weight: 600;">
                <i class="fa-solid fa-circle-check"></i> Lisans Doğrulandı: ${data.clientName}
              </span>
              <p style="font-size: 0.8rem; color: var(--text-muted); margin-top: 0.25rem;">${data.message}</p>
            </div>
          `;
          showToast("Lisans doğrulandı!", "success");
        } else {
          resultDiv.innerHTML = `
            <div style="background: rgba(239, 68, 68, 0.08); border: 1px solid rgba(239, 68, 68, 0.2); padding: 1rem; border-radius: 8px;">
              <span style="color: var(--danger); font-weight: 600;">
                <i class="fa-solid fa-triangle-exclamation"></i> Hata: Yetkisiz Anahtar
              </span>
              <p style="font-size: 0.8rem; color: var(--text-muted); margin-top: 0.25rem;">${data.error || 'Lütfen geçerli bir lisans girin.'}</p>
            </div>
          `;
          showToast("Lisans doğrulanamadı.", "error");
        }
      } catch (err) {
        resultDiv.innerHTML = `<span style="color: var(--danger);"><i class="fa-solid fa-triangle-exclamation"></i> Bağlantı Hatası</span>`;
      }
    });
  }
}

// USB Keys / Licenses List
window.loadUsbKeys = async function() {
  const token = localStorage.getItem('auth_token');
  const tbody = document.getElementById('usb-keys-table-body');
  if (!tbody) return;
  tbody.innerHTML = '<tr><td colspan="8" style="text-align:center;color:var(--text-muted);"><i class="fa-solid fa-spinner fa-spin"></i> Yükleniyor...</td></tr>';
  
  try {
    // Load all necessary data in parallel with timeout
    const [keysRes, isosRes, techsRes] = await Promise.all([
      fetchWithTimeout('/api/usb-keys', { headers: { 'Authorization': `Bearer ${token}` } }, 10000),
      fetchWithTimeout('/api/isos', { headers: { 'Authorization': `Bearer ${token}` } }, 10000),
      fetchWithTimeout('/api/technicians', { headers: { 'Authorization': `Bearer ${token}` } }, 10000)
    ]);
    
    if (!keysRes.ok || !isosRes.ok || !techsRes.ok) {
      const reasons = [];
      if (!keysRes.ok) reasons.push(`/api/usb-keys ${keysRes.status}`);
      if (!isosRes.ok) reasons.push(`/api/isos ${isosRes.status}`);
      if (!techsRes.ok) reasons.push(`/api/technicians ${techsRes.status}`);
      throw new Error('API hatası: ' + reasons.join(', '));
    }

    const keys = await keysRes.json();
    const isos = await isosRes.json();
    const techs = await techsRes.json();
    if (!Array.isArray(keys) || !Array.isArray(isos) || !Array.isArray(techs)) {
      throw new Error('API beklenmeyen veri döndürdü (array bekleniyor)');
    }
    
    if (!keys.length) {
      tbody.innerHTML = '<tr><td colspan="8" style="text-align:center;color:var(--text-muted);">Henüz lisans oluşturulmadı.</td></tr>';
      return;
    }
    
    // Load test sessions (best-effort — kritik değil, hata olsa bile lisans tablosu yüklenir)
    let allSessions = [];
    try {
      const sessionsRes = await fetchWithTimeout('/api/jobs', { headers: { 'Authorization': `Bearer ${token}` } }, 10000);
      if (sessionsRes.ok) {
        const j = await sessionsRes.json();
        if (Array.isArray(j)) allSessions = j;
      }
    } catch (sErr) {
      console.warn('Jobs API silently failed, continuing without test history:', sErr.message);
    }
    
    // Build select options for editing
    const isoOptions = isos.map(iso => 
      `<option value="${iso.id}" ${iso.status === 'ready' ? '' : 'disabled'}>${escapeHtml(iso.display_name)}</option>`
    ).join('');
    
    const techOptions = techs.map(tech => 
      `<option value="${tech.id}">${escapeHtml(tech.name)}</option>`
    ).join('');
    
    tbody.innerHTML = keys.map(k => {
      const isEditing = editingLicenseId === k.id;
      
      // ISO info
      const isoName = k.iso?.display_name || '<span style="color:var(--text-muted);">ISO Atanmamış</span>';
      
      // Technician info
      const techName = k.technician?.name || '<span style="color:var(--text-muted);">Teknisyen Atanmamış</span>';
      const techEmail = k.technician?.email || '';
      
      // Test history for this USB key
      const keyTests = allSessions.filter(s => s.usb_key_id === k.id || s.hwid === k.hwid);
      const testCount = keyTests.length;
      const lastTest = keyTests.length > 0 ? new Date(keyTests[0].completed_at || keyTests[0].created_at).toLocaleDateString('tr-TR') : '-';
      
      // System info (HWID)
      const systemInfo = k.hwid ? k.hwid.substring(0, 16) + '...' : 'Henüz kullanılmadı';
      
      // Expiry info
      let expiryBadge = '<span class="badge badge-green">Sınırsız</span>';
      if (k.expires_at) {
        const daysLeft = Math.ceil((new Date(k.expires_at) - new Date()) / (1000 * 60 * 60 * 24));
        if (daysLeft <= 0) {
          expiryBadge = '<span class="badge badge-red">Süresi Doldu</span>';
        } else if (daysLeft <= 7) {
          expiryBadge = `<span class="badge badge-orange">${daysLeft} gün kaldı</span>`;
        } else {
          expiryBadge = `<span class="badge badge-blue">${daysLeft} gün kaldı</span>`;
        }
      }
      
      // Status badge
      const statusBadge = k.is_active 
        ? '<span class="badge badge-green">Aktif</span>' 
        : '<span class="badge badge-gray">Pasif</span>';
      
      // HWID lock status
      const lockBadge = k.hwid 
        ? '<span class="badge badge-blue" title="' + escapeHtml(k.hwid.substring(0, 20)) + '..."><i class="fa-solid fa-lock"></i> Kilitli</span>'
        : '<span class="badge badge-orange"><i class="fa-solid fa-unlock"></i> Boşta</span>';
      
      if (isEditing) {
        return `<tr>
          <td><code style="background:rgba(59,130,246,0.15);padding:2px 6px;border-radius:4px;font-size:0.8rem;">${k.key}</code></td>
          <td>
            <select id="edit-license-iso-${k.id}" class="form-control" style="font-size:0.875rem;padding:0.25rem;">
              <option value="">ISO Seçin...</option>
              ${isoOptions}
            </select>
          </td>
          <td>
            <select id="edit-license-tech-${k.id}" class="form-control" style="font-size:0.875rem;padding:0.25rem;">
              <option value="">Teknisyen Seçin...</option>
              ${techOptions}
            </select>
          </td>
          <td>${expiryBadge}</td>
          <td>${lockBadge}</td>
          <td>${statusBadge}</td>
          <td style="white-space:nowrap;">
            <button class="btn btn-sm btn-green" onclick="saveLicenseEdit(${k.id})" title="Kaydet"><i class="fa-solid fa-check"></i></button>
            <button class="btn btn-sm btn-secondary" onclick="cancelEditLicense()" title="İptal"><i class="fa-solid fa-xmark"></i></button>
          </td>
        </tr>`;
      }
      
      return `<tr>
        <td><code style="background:rgba(59,130,246,0.15);padding:2px 6px;border-radius:4px;font-size:0.8rem;">${k.key}</code></td>
        <td>${isoName}</td>
        <td>
          <div style="font-weight:500;">${techName}</div>
          <div style="font-size:0.8rem;color:var(--text-muted);">${techEmail}</div>
        </td>
        <td>
          <div style="font-size:0.8rem;color:var(--text-muted);">Sistem: ${systemInfo}</div>
          <div style="font-size:0.8rem;color:var(--text-muted);">Test: <strong>${testCount}</strong></div>
          <div style="font-size:0.8rem;color:var(--text-muted);">Son: ${lastTest}</div>
        </td>
        <td>${expiryBadge}</td>
        <td>${lockBadge}</td>
        <td>${statusBadge}</td>
        <td style="white-space:nowrap;">
          <button class="btn btn-sm" onclick="editLicense(${k.id})" title="Düzenle"><i class="fa-solid fa-pen"></i></button>
          ${k.hwid ? `<button class="btn btn-sm btn-secondary" onclick="resetHwid(${k.id})" title="Kilidi Kaldır" style="margin-left:4px;"><i class="fa-solid fa-unlock"></i></button>` : ''}
          <button class="btn btn-sm btn-red" onclick="deleteUsbKey(${k.id})" title="Sil" style="margin-left:4px;"><i class="fa-solid fa-trash"></i></button>
        </td>
      </tr>`;
    }).join('');
    
    // Set selected values for editing rows
    if (editingLicenseId) {
      const editingKey = keys.find(k => k.id === editingLicenseId);
      if (editingKey) {
        const isoSelect = document.getElementById(`edit-license-iso-${editingLicenseId}`);
        const techSelect = document.getElementById(`edit-license-tech-${editingLicenseId}`);
        if (isoSelect && editingKey.iso_id) isoSelect.value = editingKey.iso_id;
        if (techSelect && editingKey.technician_id) techSelect.value = editingKey.technician_id;
      }
    }
  } catch (err) {
    console.error('Error loading licenses:', err);
    tbody.innerHTML = `<tr><td colspan="8" style="text-align:center;color:var(--danger);padding:1rem;">
      <i class="fa-solid fa-triangle-exclamation"></i> Lisanslar yüklenemedi: ${escapeHtml(err.message || 'bilinmeyen hata')}
      <br><button class="btn btn-sm btn-secondary" style="margin-top:0.5rem;" onclick="loadUsbKeys()">
        <i class="fa-solid fa-arrows-rotate"></i> Tekrar Dene
      </button>
    </td></tr>`;
  }
};

window.deleteUsbKey = async function(id) {
  if (!confirm('Bu USB anahtarını silmek istediğinizden emin misiniz?')) return;
  const token = localStorage.getItem('auth_token');
  try {
    const res = await fetch(`/api/usb-keys/${id}`, { method: 'DELETE', headers: { 'Authorization': `Bearer ${token}` } });
    const data = await res.json();
    if (res.ok) { showToast('USB anahtarı silindi', 'success'); loadUsbKeys(); }
    else showToast(data.error || 'Silinemedi', 'error');
  } catch { showToast('Bağlantı hatası', 'error'); }
};

window.resetHwid = async function(id) {
  if (!confirm('Bu lisansın USB kilidini kaldırmak istediğinize emin misiniz? Bu lisans başka bir USB cihazında kullanılabilir hale gelecek.')) return;
  const token = localStorage.getItem('auth_token');
  try {
    const res = await fetch(`/api/usb-keys/${id}/reset-hwid`, { 
      method: 'POST', 
      headers: { 'Authorization': `Bearer ${token}` } 
    });
    const data = await res.json();
    if (data.success) { 
      showToast('Lisans kilidi kaldırıldı', 'success'); 
      loadUsbKeys(); 
    }
    else showToast(data.error || 'İşlem başarısız', 'error');
  } catch { showToast('Bağlantı hatası', 'error'); }
};

window.reassignUsbKey = async function(key, id) {
  const techId = prompt('Yeni Teknisyen ID\'si girin (boş bırakırsan zimmet kaldırılır):');
  if (techId === null) return;
  const token = localStorage.getItem('auth_token');
  try {
    const res = await fetch('/api/usb-keys/assign', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
      body: JSON.stringify({ key, technician_id: techId || null })
    });
    const data = await res.json();
    if (res.ok) { showToast('Zimmet güncellendi', 'success'); loadUsbKeys(); }
    else showToast(data.error || 'Güncellenemedi', 'error');
  } catch { showToast('Bağlantı hatası', 'error'); }
};

// 9. Technician Management
function initTechnicianManagement() {
  const addTechBtn = document.getElementById('add-technician-btn');
  const assignUsbBtn = document.getElementById('assign-usb-btn');
  const addUsbOnlyBtn = document.getElementById('add-usb-only-btn');
  const techSelect = document.getElementById('tech-select');

  // Load technicians and USB keys on init
  loadTechnicians();
  loadUsbKeys();

  // Add technician
  if (addTechBtn) {
    addTechBtn.addEventListener('click', async () => {
      const name = document.getElementById('tech-name-input').value.trim();
      const email = document.getElementById('tech-email-input').value.trim();
      const phone = document.getElementById('tech-phone-input').value.trim();
      const resultDiv = document.getElementById('technician-result');

      if (!name || !email) {
        showToast("İsim ve e-posta zorunlu.", "error");
        return;
      }

      try {
        const res = await fetch('/api/technicians', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name, email, phone })
        });
        const data = await res.json();

        if (res.ok && data.success) {
          resultDiv.innerHTML = `<span style="color: var(--success);"><i class="fa-solid fa-circle-check"></i> Teknisyen eklendi: ${data.technician.name}</span>`;
          showToast("Teknisyen eklendi!", "success");
          loadTechnicians(); // Refresh list
          // Clear inputs
          document.getElementById('tech-name-input').value = '';
          document.getElementById('tech-email-input').value = '';
          document.getElementById('tech-phone-input').value = '';
        } else {
          resultDiv.innerHTML = `<span style="color: var(--danger);"><i class="fa-solid fa-triangle-exclamation"></i> Hata: ${data.error}</span>`;
          showToast("Teknisyen eklenemedi.", "error");
        }
      } catch (err) {
        resultDiv.innerHTML = `<span style="color: var(--danger);"><i class="fa-solid fa-triangle-exclamation"></i> Bağlantı Hatası</span>`;
      }
    });
  }

  // Assign USB key
  if (assignUsbBtn) {
    assignUsbBtn.addEventListener('click', async () => {
      const key = document.getElementById('usb-key-input').value.trim();
      const technician_id = techSelect.value;
      const resultDiv = document.getElementById('usb-assignment-result');

      if (!key || !technician_id) {
        showToast("Lisans anahtarı ve teknisyen seçimi zorunlu.", "error");
        return;
      }

      try {
        const res = await fetch('/api/usb-keys/assign', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ key, technician_id })
        });
        const data = await res.json();

        if (res.ok && data.success) {
          resultDiv.innerHTML = `<span style="color: var(--success);"><i class="fa-solid fa-circle-check"></i> Zimmetlendi: ${data.usbKey.key}</span>`;
          showToast('Lisans zimmetlendi!', 'success');
          document.getElementById('usb-key-input').value = '';
          techSelect.value = '';
          loadUsbKeys();
        } else {
          resultDiv.innerHTML = `<span style="color: var(--danger);"><i class="fa-solid fa-triangle-exclamation"></i> Hata: ${data.error}</span>`;
          showToast('Lisans atanamadı.', 'error');
        }
      } catch (err) {
        resultDiv.innerHTML = `<span style="color: var(--danger);"><i class="fa-solid fa-triangle-exclamation"></i> Bağlantı Hatası</span>`;
      }
    });
  }

  // Add USB key without assigning a technician
  if (addUsbOnlyBtn) {
    addUsbOnlyBtn.addEventListener('click', async () => {
      const key = document.getElementById('usb-key-input').value.trim();
      const resultDiv = document.getElementById('usb-assignment-result');
      if (!key) { showToast('Lisans anahtarı girin', 'error'); return; }
      const token = localStorage.getItem('auth_token');
      try {
        const res = await fetch('/api/usb-keys', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
          body: JSON.stringify({ key })
        });
        const data = await res.json();
        if (res.ok && data.success) {
          resultDiv.innerHTML = `<span style="color:var(--success);"><i class="fa-solid fa-circle-check"></i> Anahtar eklendi: ${data.usbKey?.key || key}</span>`;
          showToast('USB anahtarı eklendi', 'success');
          document.getElementById('usb-key-input').value = '';
          loadUsbKeys();
        } else {
          resultDiv.innerHTML = `<span style="color:var(--danger);"><i class="fa-solid fa-triangle-exclamation"></i> ${data.error || 'Hata'}</span>`;
          showToast(data.error || 'Eklenemedi', 'error');
        }
      } catch { showToast('Bağlantı hatası', 'error'); }
    });
  }
}

// (eski) sadece dropdown dolduran loadTechnicians yardımcı — yeni sürüm hem dropdown
// hem teknisyen tablosunu birlikte yönetiyor (aşağıda tanımlı). Bu fonksiyon
// geriye uyumluluk için bırakıldı, sadece dropdown güncelleyen helper'a indirgendi.
async function refreshTechSelectOptions() {
  const techSelect = document.getElementById('tech-select');
  if (!techSelect) return;
  try {
    const token = localStorage.getItem('auth_token');
    const res = await fetch('/api/technicians', { headers: { 'Authorization': `Bearer ${token}` } });
    const technicians = await res.json();
    if (!Array.isArray(technicians)) return;
    techSelect.innerHTML = '<option value="">Teknisyen Seçin...</option>' +
      technicians.map(t => `<option value="${t.id}">${escapeHtml(t.name)} (${escapeHtml(t.email)})</option>`).join('');
  } catch (err) {
    console.error('Error loading tech-select options:', err);
  }
}

// 10. Database Logs
function initDatabaseLogs() {
  const logsTableBody = document.getElementById('db-logs-table-body');
  if (!logsTableBody) return;

  // Load logs periodically
  async function loadLogs() {
    try {
      const token = localStorage.getItem('auth_token');
      const res = await fetch('/api/logs/database', { headers: { 'Authorization': `Bearer ${token}` } });
      const logs = await res.json();

      logsTableBody.innerHTML = '';
      logs.forEach(log => {
        const row = document.createElement('tr');
        row.innerHTML = `
          <td>${log.id || '-'}</td>
          <td><span class="badge badge-blue">${log.status || 'INFO'}</span></td>
          <td>${log.log_data || log.message || '-'}</td>
          <td>${log.created_at ? new Date(log.created_at).toLocaleString('tr-TR') : '-'}</td>
        `;
        logsTableBody.appendChild(row);
      });
    } catch (err) {
      console.error("Error loading database logs:", err);
    }
  }

  // Load logs on tab switch
  loadLogs();
}

// 11. Technician Performance
function initTechnicianPerformance() {
  const chartCanvas      = document.getElementById('technician-chart');
  const startDateInput   = document.getElementById('perf-start-date');
  const endDateInput     = document.getElementById('perf-end-date');
  const technicianFilter = document.getElementById('perf-technician-filter');
  const applyFilterBtn   = document.getElementById('apply-perf-filter');
  const detailTbody      = document.getElementById('perf-detail-table-body');

  let technicianChart = null;
  const token = () => localStorage.getItem('auth_token');

  // Set default dates: last 30 days
  if (startDateInput && !startDateInput.value) {
    const d = new Date(); d.setDate(d.getDate() - 30);
    startDateInput.value = d.toISOString().slice(0, 10);
  }
  if (endDateInput && !endDateInput.value) {
    endDateInput.value = new Date().toISOString().slice(0, 10);
  }

  async function loadTechnicians() {
    try {
      const res = await fetch('/api/technicians', { headers: { 'Authorization': `Bearer ${token()}` } });
      const technicians = await res.json();
      if (!technicianFilter) return;
      technicianFilter.innerHTML = '<option value="">Tüm Teknisyenler</option>';
      technicians.forEach(tech => {
        const opt = document.createElement('option');
        opt.value = tech.id; opt.textContent = tech.name;
        technicianFilter.appendChild(opt);
      });
    } catch {}
  }

  async function loadPerformance() {
    if (detailTbody) detailTbody.innerHTML = `<tr><td colspan="6" style="text-align:center;color:var(--text-muted);padding:1.5rem;"><i class="fa-solid fa-spinner fa-spin"></i> Yükleniyor...</td></tr>`;

    const startDate    = startDateInput?.value || '';
    const endDate      = endDateInput?.value   || '';
    const technicianId = technicianFilter?.value || '';
    const params = new URLSearchParams();
    if (startDate)    params.append('startDate', startDate);
    if (endDate)      params.append('endDate', endDate);
    if (technicianId) params.append('technicianId', technicianId);
    const url = '/api/stats/technician-performance' + (params.toString() ? '?' + params : '');

    try {
      const res  = await fetch(url, { headers: { 'Authorization': `Bearer ${token()}` } });
      const data = await res.json();

      // ── Horizontal Stacked Bar Chart ──
      if (chartCanvas && typeof Chart !== 'undefined') {
        if (technicianChart) { technicianChart.destroy(); technicianChart = null; }

        if (!data.length) {
          const ctx = chartCanvas.getContext('2d');
          ctx.clearRect(0, 0, chartCanvas.width, chartCanvas.height);
        } else {
          // Sort by total desc for chart
          const sorted = [...data].sort((a, b) => b.total - a.total).slice(0, 12);
          const labels = sorted.map(p => p.name);

          chartCanvas.style.maxHeight = Math.max(200, sorted.length * 48) + 'px';

          const ctx = chartCanvas.getContext('2d');
          technicianChart = new Chart(ctx, {
            type: 'bar',
            data: {
              labels,
              datasets: [
                {
                  label: 'Tamamlanan',
                  data: sorted.map(p => p.completed || 0),
                  backgroundColor: 'rgba(34,197,94,0.75)',
                  borderColor: 'rgba(34,197,94,1)',
                  borderWidth: 0,
                  borderRadius: 4,
                },
                {
                  label: 'Arızalı',
                  data: sorted.map(p => p.failed || 0),
                  backgroundColor: 'rgba(239,68,68,0.75)',
                  borderColor: 'rgba(239,68,68,1)',
                  borderWidth: 0,
                  borderRadius: 4,
                },
                {
                  label: 'Devam Eden',
                  data: sorted.map(p => p.running || 0),
                  backgroundColor: 'rgba(59,130,246,0.75)',
                  borderColor: 'rgba(59,130,246,1)',
                  borderWidth: 0,
                  borderRadius: 4,
                }
              ]
            },
            options: {
              indexAxis: 'y',
              responsive: true,
              maintainAspectRatio: false,
              plugins: {
                legend: {
                  position: 'top',
                  labels: {
                    color: '#9ca3af',
                    font: { size: 12 },
                    usePointStyle: true,
                    pointStyle: 'rectRounded',
                    padding: 20
                  }
                },
                tooltip: {
                  backgroundColor: 'rgba(15,23,42,0.95)',
                  borderColor: 'rgba(255,255,255,0.1)',
                  borderWidth: 1,
                  titleColor: '#f1f5f9',
                  bodyColor: '#94a3b8',
                  padding: 12,
                  callbacks: {
                    afterBody: (items) => {
                      const tech = sorted[items[0].dataIndex];
                      const rate = tech.successRate || 0;
                      return [`Başarı Oranı: ${rate}%`, `Toplam: ${tech.total}`];
                    }
                  }
                }
              },
              scales: {
                x: {
                  stacked: true,
                  beginAtZero: true,
                  ticks: { color: '#9ca3af', font: { size: 11 }, stepSize: 1 },
                  grid: { color: 'rgba(255,255,255,0.06)' }
                },
                y: {
                  stacked: true,
                  ticks: { color: '#e2e8f0', font: { size: 12, weight: '500' } },
                  grid: { display: false }
                }
              }
            }
          });
        }
      }

      // ── Detail Table ──
      if (detailTbody) {
        if (!data.length) {
          detailTbody.innerHTML = `<tr><td colspan="6" style="text-align:center;color:var(--text-muted);padding:2rem;">Bu tarih aralığında kayıt bulunamadı.</td></tr>`;
          return;
        }
        detailTbody.innerHTML = data.map((tech, idx) => {
          const completed = tech.completed || 0;
          const failed    = tech.failed    || 0;
          const running   = tech.running   || 0;
          const total     = tech.total     || 0;
          const rate      = tech.successRate || 0;
          const initials  = tech.name.split(' ').map(w=>w[0]).join('').slice(0,2).toUpperCase();
          const rateColor = rate >= 80 ? 'var(--success)' : rate >= 50 ? 'var(--warning)' : 'var(--danger)';
          const rankBadge = idx === 0 ? `<span style="font-size:0.7rem;margin-left:0.4rem;">🥇</span>`
                          : idx === 1 ? `<span style="font-size:0.7rem;margin-left:0.4rem;">🥈</span>`
                          : idx === 2 ? `<span style="font-size:0.7rem;margin-left:0.4rem;">🥉</span>` : '';
          return `<tr>
            <td>
              <div style="display:flex;align-items:center;gap:0.6rem;">
                <div class="tech-perf-avatar" style="width:34px;height:34px;font-size:0.8rem;flex-shrink:0;">${initials}</div>
                <div>
                  <div style="font-weight:600;">${tech.name}${rankBadge}</div>
                  <div style="font-size:0.72rem;color:var(--text-muted);">${total} toplam test</div>
                </div>
              </div>
            </td>
            <td>
              <span style="color:var(--success);font-weight:700;font-size:1.05rem;">${completed}</span>
            </td>
            <td>
              <span style="color:var(--danger);font-weight:700;font-size:1.05rem;">${failed}</span>
            </td>
            <td>
              <span style="color:var(--primary);font-weight:700;font-size:1.05rem;">${running}</span>
            </td>
            <td style="min-width:120px;">
              <div style="display:flex;align-items:center;gap:0.5rem;">
                <div style="flex:1;background:rgba(255,255,255,0.07);border-radius:6px;height:8px;overflow:hidden;">
                  <div style="width:${rate}%;height:100%;background:${rateColor};border-radius:6px;transition:width 0.6s ease;"></div>
                </div>
                <span style="font-size:0.85rem;font-weight:700;color:${rateColor};min-width:38px;text-align:right;">${rate}%</span>
              </div>
            </td>
            <td>
              <button class="btn btn-sm btn-secondary" onclick="switchTab('technician-systems')" title="Sistem listesine git">
                <i class="fa-solid fa-eye"></i>
              </button>
            </td>
          </tr>`;
        }).join('');
      }
    } catch (err) {
      console.error('Perf load error:', err);
      if (detailTbody) detailTbody.innerHTML = `<tr><td colspan="6" style="text-align:center;color:var(--danger);padding:1.5rem;">Veriler yüklenemedi.</td></tr>`;
    }
  }

  loadTechnicians();
  loadPerformance();
  if (applyFilterBtn) applyFilterBtn.addEventListener('click', loadPerformance);
}

// ── Technician Systems — Card View ──
window.loadTechnicianSystems = async function() {
  const grid  = document.getElementById('technician-systems-grid');
  if (!grid) return;
  const token = localStorage.getItem('auth_token');
  grid.innerHTML = `<div style="color:var(--text-muted);text-align:center;padding:2rem;grid-column:1/-1;"><i class="fa-solid fa-spinner fa-spin"></i> Yükleniyor...</div>`;
  try {
    const res  = await fetch('/api/stats/technician-performance', { headers: { 'Authorization': `Bearer ${token}` } });
    const data = await res.json();
    if (!data.length) {
      grid.innerHTML = `<div style="color:var(--text-muted);text-align:center;padding:2rem;grid-column:1/-1;">Kayıt bulunamadı.</div>`;
      return;
    }
    grid.innerHTML = data.map(tech => {
      const initials = tech.name.split(' ').map(w=>w[0]).join('').slice(0,2).toUpperCase();
      const systems  = tech.systems || [];
      const systemRows = systems.length
        ? systems.map(s => {
            const statusMap = { completed: ['badge-green','Tamamlandı'], failed: ['badge-red','Arızalı'], running: ['badge-blue','Devam Ediyor'], in_progress: ['badge-blue','Devam Ediyor'] };
            const [cls, lbl] = statusMap[s.status] || ['badge-gold', s.status];
            return `<div style="display:flex;align-items:center;justify-content:space-between;padding:0.45rem 0.5rem;border-radius:6px;background:rgba(255,255,255,0.03);margin-bottom:0.3rem;">
              <div style="font-size:0.82rem;">${s.systemName || s.hostname || '—'}</div>
              <span class="badge ${cls}" style="font-size:0.65rem;">${lbl}</span>
            </div>`;
          }).join('')
        : `<div style="color:var(--text-muted);font-size:0.82rem;padding:0.5rem 0;">Henüz test yok.</div>`;
      return `
        <div class="tech-perf-card">
          <div class="tech-perf-header">
            <div class="tech-perf-avatar">${initials}</div>
            <div>
              <div class="tech-perf-name">${tech.name}</div>
              <div class="tech-perf-meta">${systems.length} sistem kaydı</div>
            </div>
          </div>
          <div style="max-height:220px;overflow-y:auto;">${systemRows}</div>
        </div>`;
    }).join('');
  } catch {
    grid.innerHTML = `<div style="color:var(--danger);text-align:center;padding:1rem;grid-column:1/-1;">Yüklenemedi.</div>`;
  }
};

// 13. Header Features
function initHeaderFeatures() {
  // Menu toggle handled in initLogin for mobile


  // Global search — navigate to matching tab
  const searchInput = document.getElementById('global-search');
  if (searchInput) {
    searchInput.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      const query = e.target.value.toLowerCase().trim();
      if (!query) return;
      const map = [
        { keys: ['cihaz', 'node', 'takip'], tab: 'nodes' },
        { keys: ['ai', 'yapay', 'arıza', 'analiz'], tab: 'ai-diagnose' },
        { keys: ['iso', 'usb'], tab: 'iso-library' },
        { keys: ['lisans', 'license', 'log'], tab: 'licenses' },
        { keys: ['kullanıcı', 'user'], tab: 'users' },
        { keys: ['yedek', 'backup'], tab: 'backup' },
        { keys: ['performans', 'teknisyen'], tab: 'technician-performance' },
        { keys: ['sistem list'], tab: 'technician-systems' },
        { keys: ['rapor', 'report'], tab: 'reports' },
        { keys: ['uzaktan', 'remote konsol'], tab: 'remote-console' },
        { keys: ['ayar', 'setting'], tab: 'settings' },
      ];
      const match = map.find(m => m.keys.some(k => query.includes(k)));
      if (match) {
        switchTab(match.tab);
        searchInput.value = '';
      } else {
        showToast('Eşleşen sekme bulunamadı', 'info');
      }
    });
  }

  // Notification button
  const notificationBtn = document.getElementById('notification-btn');
  if (notificationBtn) {
    notificationBtn.addEventListener('click', () => {
      showToast('Bildirimler özelliği yakında eklenecek', 'info');
    });
  }

  // User profile
  const userProfile = document.querySelector('.user-profile');
  if (userProfile) {
    userProfile.addEventListener('click', () => {
      switchTab('settings');
    });
  }
}

// Reports Tab Functions
let _reportData = [];

function initReports() {
  // Auto-load when tab is clicked
  const navItem = document.querySelector('[data-tab="reports"]');
  if (navItem) navItem.addEventListener('click', loadReport);

  // Auto-load when filters change
  const startDate = document.getElementById('report-start-date');
  const endDate = document.getElementById('report-end-date');
  const statusFilter = document.getElementById('report-status-filter');
  if (startDate) startDate.addEventListener('change', loadReport);
  if (endDate) endDate.addEventListener('change', loadReport);
  if (statusFilter) statusFilter.addEventListener('change', loadReport);

  // Export button
  const exportBtn = document.getElementById('report-export-btn');
  if (exportBtn) {
    exportBtn.addEventListener('click', () => {
      if (!_reportData.length) { showToast('Önce raporu yükleyin', 'warning'); return; }
      const blob = new Blob([JSON.stringify(_reportData, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `diagnostic-rapor-${new Date().toISOString().split('T')[0]}.json`;
      a.click();
      URL.revokeObjectURL(url);
      showToast('Rapor indirildi', 'success');
    });
  }
}

window.loadReport = async function() {
  const token = localStorage.getItem('auth_token');
  const tbody = document.getElementById('report-table-body');
  if (!tbody) return;

  const startDate = document.getElementById('report-start-date')?.value || '';
  const endDate   = document.getElementById('report-end-date')?.value   || '';
  const status    = document.getElementById('report-status-filter')?.value || '';

  tbody.innerHTML = `<tr><td colspan="8" style="text-align:center;color:var(--text-muted);"><i class="fa-solid fa-spinner fa-spin"></i> Yükleniyor...</td></tr>`;

  try {
    // Fetch all sessions with timeout
    const params = new URLSearchParams();
    if (startDate) params.append('startDate', startDate);
    if (endDate)   params.append('endDate', endDate);
    if (status)    params.append('status', status);

    const url = '/api/stats/completed-tests' + (params.toString() ? '?' + params.toString() : '');
    const res = await fetchWithTimeout(url, { headers: { 'Authorization': `Bearer ${token}` } }, 15000);
    if (!res.ok) throw new Error('Raporlar yüklenemedi');
    const data = await res.json();

    // data may be array directly or { sessions: [] }
    const sessions = Array.isArray(data) ? data : (data.sessions || []);
    _reportData = sessions;

    // Summary counts
    const total     = sessions.length;
    const completed = sessions.filter(s => s.status === 'completed').length;
    const failed    = sessions.filter(s => s.status === 'failed').length;
    const running   = sessions.filter(s => s.status === 'running' || s.status === 'in_progress').length;

    const el = id => document.getElementById(id);
    if (el('rpt-total'))     el('rpt-total').textContent     = total;
    if (el('rpt-completed')) el('rpt-completed').textContent = completed;
    if (el('rpt-failed'))    el('rpt-failed').textContent    = failed;
    if (el('rpt-running'))   el('rpt-running').textContent   = running;

    if (!sessions.length) {
      tbody.innerHTML = `<tr><td colspan="8" style="text-align:center;color:var(--text-muted);">Kayıt bulunamadı.</td></tr>`;
      return;
    }

    const statusBadge = s => {
      if (s === 'completed')  return '<span class="badge badge-green">Tamamlandı</span>';
      if (s === 'failed')     return '<span class="badge badge-red">Başarısız</span>';
      if (s === 'running' || s === 'in_progress') return '<span class="badge badge-blue">Devam Ediyor</span>';
      return `<span class="badge badge-gray">${s}</span>`;
    };

    tbody.innerHTML = sessions.map((s, i) => `
      <tr>
        <td style="color:var(--text-muted);font-size:0.8rem;">${i + 1}</td>
        <td><strong>${s.hostname || 'Bilinmeyen'}</strong></td>
        <td><code style="background:rgba(59,130,246,0.12);padding:2px 5px;border-radius:4px;font-size:0.8rem;">${s.mac_address || s.macAddress || '-'}</code></td>
        <td>${s.technician || s.technicianName || '-'}</td>
        <td>${statusBadge(s.status)}</td>
        <td>
          <div style="display:flex;align-items:center;gap:0.5rem;">
            <div style="flex:1;background:rgba(255,255,255,0.07);border-radius:4px;height:6px;">
              <div style="width:${s.progress || 0}%;height:6px;border-radius:4px;background:${s.status === 'completed' ? 'var(--success)' : 'var(--primary)'};"></div>
            </div>
            <span style="font-size:0.75rem;color:var(--text-muted);min-width:30px;">${s.progress || 0}%</span>
          </div>
        </td>
        <td style="font-size:0.82rem;">${s.started_at || s.startedAt ? new Date(s.started_at || s.startedAt).toLocaleString('tr-TR') : '-'}</td>
        <td style="font-size:0.82rem;">${s.completed_at || s.completedAt ? new Date(s.completed_at || s.completedAt).toLocaleString('tr-TR') : '-'}</td>
      </tr>`).join('');

  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="8" style="text-align:center;color:var(--danger);">Rapor yüklenemedi: ${err.message}</td></tr>`;
  }
};

// 14. User Management
function initUserManagement() {
  loadUsers();
}

window.showUserForm = async function(user = null) {
  const card = document.getElementById('user-form-card');
  const title = document.getElementById('user-form-title');
  const idInput = document.getElementById('edit-user-id');
  const unameInput = document.getElementById('user-form-username');
  const emailInput = document.getElementById('user-form-email');
  const roleSelect = document.getElementById('user-form-role');
  const devRoleOpt = document.getElementById('user-form-role-developer');
  const statusSelect = document.getElementById('user-form-status');
  const pwInput = document.getElementById('user-form-password');
  const techSelect = document.getElementById('user-form-technician');
  const myRole = localStorage.getItem('user_role') || 'user';
  if (devRoleOpt) {
    devRoleOpt.style.display = myRole === 'developer' ? '' : 'none';
  }

  if (user) {
    title.innerHTML = '<i class="fa-solid fa-user-pen"></i> Kullanıcı Düzenle';
    idInput.value = user.id || '';
    unameInput.value = user.username || '';
    emailInput.value = user.email || '';
    roleSelect.value = user.role || 'user';
    statusSelect.value = user.status || 'active';
    pwInput.value = '';
  } else {
    title.innerHTML = '<i class="fa-solid fa-user-plus"></i> Kullanıcı Ekle';
    idInput.value = '';
    unameInput.value = '';
    emailInput.value = '';
    roleSelect.value = 'user';
    statusSelect.value = 'active';
    pwInput.value = '';
  }

  if (techSelect) {
    techSelect.innerHTML = '<option value="">— Teknisyene bağlama —</option><option disabled>Yükleniyor...</option>';
    try {
      const token = localStorage.getItem('auth_token');
      const res = await fetch('/api/technicians', { headers: { 'Authorization': `Bearer ${token}` } });
      const techs = await res.json();
      const editingUserId = user?.id || null;
      const available = (Array.isArray(techs) ? techs : []).filter(t => !t.user_id || t.user_id === editingUserId);
      techSelect.innerHTML = '<option value="">— Teknisyene bağlama —</option>' + available.map(t =>
        `<option value="${t.id}" ${t.user_id === editingUserId ? 'selected' : ''}>${escapeHtml(t.name)} (${escapeHtml(t.email)})</option>`
      ).join('');
    } catch (e) {
      techSelect.innerHTML = '<option value="">— Teknisyen listesi yüklenemedi —</option>';
    }
  }

  if (card) card.style.display = 'block';
  if (unameInput) unameInput.focus();
};

window.hideUserForm = function() {
  const card = document.getElementById('user-form-card');
  if (card) card.style.display = 'none';
};

window.submitUserForm = async function() {
  const id = document.getElementById('edit-user-id').value;
  const username = document.getElementById('user-form-username').value.trim();
  const email = document.getElementById('user-form-email').value.trim();
  const role = document.getElementById('user-form-role').value;
  const status = document.getElementById('user-form-status').value;
  const password = document.getElementById('user-form-password').value;

  if (!username || !email) {
    showToast('Kullanıcı adı ve email zorunludur', 'error');
    return;
  }

  const token = localStorage.getItem('auth_token');
  const payload = { username, email, role, status };
  if (password) payload.password = password;

  const submitBtn = document.getElementById('user-form-submit-btn');
  submitBtn.disabled = true;
  submitBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Kaydediliyor...';

  try {
    const method = id ? 'PUT' : 'POST';
    const url = id ? `/api/users/${id}` : '/api/users';
    const res = await fetch(url, {
      method,
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
      body: JSON.stringify(payload)
    });
    const data = await res.json();
    if (res.ok) {
      // Teknisyen bağlantısını ayarla (opsiyonel)
      const techSel = document.getElementById('user-form-technician');
      const newUserId = (data.user?.id) || data.id || parseInt(id) || null;
      if (techSel && newUserId) {
        const targetTechId = techSel.value ? parseInt(techSel.value) : null;
        try {
          // Önce bu kullanıcıya bağlı mevcut teknisyeni bul ve gerekirse koparmayı/atamayı yap
          const tRes = await fetch('/api/technicians', { headers: { 'Authorization': `Bearer ${token}` } });
          const techList = await tRes.json();
          const currentTech = (Array.isArray(techList) ? techList : []).find(t => t.user_id === newUserId);
          if (currentTech && currentTech.id !== targetTechId) {
            await fetch(`/api/technicians/${currentTech.id}`, {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
              body: JSON.stringify({ user_id: null })
            });
          }
          if (targetTechId && (!currentTech || currentTech.id !== targetTechId)) {
            await fetch(`/api/technicians/${targetTechId}`, {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
              body: JSON.stringify({ user_id: newUserId })
            });
          }
        } catch (linkErr) {
          console.warn('Teknisyen bağlantısı güncellenemedi:', linkErr);
        }
      }
      showToast(id ? 'Kullanıcı güncellendi' : 'Kullanıcı eklendi', 'success');
      hideUserForm();
      loadUsers();
      if (typeof loadTechnicians === 'function') loadTechnicians();
    } else {
      showToast(data.error || 'Hata oluştu', 'error');
    }
  } catch (err) {
    showToast('Bağlantı hatası', 'error');
  } finally {
    submitBtn.disabled = false;
    submitBtn.innerHTML = '<i class="fa-solid fa-floppy-disk"></i> Kaydet';
  }
};

const ROLE_RANK_FE = { developer: 3, admin: 2, user: 1 };
const rankFE = r => ROLE_RANK_FE[r] || 0;

function loadUsers() {
  const token      = localStorage.getItem('auth_token');
  const myRole     = localStorage.getItem('user_role') || 'user';
  const myUsername = (() => { try { return JSON.parse(atob(token.split('.')[1])).username; } catch { return ''; } })();

  fetch('/api/users', { headers: { 'Authorization': `Bearer ${token}` } })
  .then(res => res.json())
  .then(users => {
    const tbody = document.getElementById('users-table-body');
    if (!tbody) return;
    const roleColors = { developer: 'badge-gold', admin: 'badge-red', user: 'badge-blue' };
    tbody.innerHTML = users.map(user => {
      const isSelf      = user.username === myUsername;
      const canEdit     = isSelf || rankFE(myRole) > rankFE(user.role);
      const canDelete   = !isSelf && rankFE(myRole) > rankFE(user.role) && user.username !== 'developer';
      const editBtn     = canEdit   ? `<button class="btn btn-sm btn-secondary" onclick="editUser(${user.id})" title="Düzenle"><i class="fa-solid fa-pen"></i></button>` : '';
      const deleteBtn   = canDelete ? `<button class="btn btn-sm btn-danger" style="margin-left:4px;" onclick="deleteUser(${user.id})" title="Sil"><i class="fa-solid fa-trash"></i></button>` : '';
      const selfBadge   = isSelf    ? `<span class="badge badge-blue" style="margin-left:4px;font-size:0.65rem;">Sen</span>` : '';
      return `<tr>
        <td><strong>${user.username}</strong>${selfBadge}</td>
        <td style="color:var(--text-muted);font-size:0.85rem;">${user.email}</td>
        <td><span class="badge ${roleColors[user.role] || 'badge-blue'}">${user.role}</span></td>
        <td><span class="badge badge-${user.status === 'active' ? 'green' : 'gray'}">${user.status === 'active' ? 'Aktif' : 'Pasif'}</span></td>
        <td style="font-size:0.82rem;">${user.last_login ? new Date(user.last_login).toLocaleString('tr-TR') : '-'}</td>
        <td style="white-space:nowrap;">${editBtn}${deleteBtn}</td>
      </tr>`;
    }).join('');
  })
  .catch(err => console.error('Error loading users:', err));
}

function editUser(userId) {
  const token = localStorage.getItem('auth_token');
  fetch(`/api/users/${userId}`, { headers: { 'Authorization': `Bearer ${token}` } })
    .then(res => res.json())
    .then(user => showUserForm({ ...user, id: userId }))
    .catch(() => showToast('Kullanıcı bilgileri alınamadı', 'error'));
}

function deleteUser(userId) {
  if (confirm('Bu kullanıcıyı silmek istediğinizden emin misiniz?')) {
    const token = localStorage.getItem('auth_token');
    fetch(`/api/users/${userId}`, {
      method: 'DELETE',
      headers: { 'Authorization': `Bearer ${token}` }
    })
    .then(res => res.json())
    .then(data => {
      if (data.success) { showToast('Kullanıcı silindi', 'success'); loadUsers(); }
      else showToast(data.error || 'Kullanıcı silinemedi', 'error');
    })
    .catch(() => showToast('Bağlantı hatası', 'error'));
  }
}

function addUser() {
  showUserForm();
}

// 15. Backup Management
function initBackupManagement() {
  const createBackupBtn = document.getElementById('create-backup-btn');
  const backupsTableBody = document.getElementById('backups-table-body');
  const lastDbBackup = document.getElementById('last-db-backup');
  const totalBackupSize = document.getElementById('total-backup-size');
  const totalBackups = document.getElementById('total-backups');

  async function loadBackups() {
    try {
      const token = localStorage.getItem('auth_token');
      const res = await fetch('/api/backup/list', {
        headers: { 'Authorization': `Bearer ${token}` }
      });
      const backups = await res.json();

      backupsTableBody.innerHTML = '';
      let dbCount = 0;
      let logCount = 0;

      backups.forEach(backup => {
        const integrityBadge = {
          ok: '<span class="badge badge-green" title="sha256 doğrulandı"><i class="fa-solid fa-circle-check"></i> Bütünlük OK</span>',
          mismatch: '<span class="badge badge-red" title="sha256 uyuşmuyor — dosya bozulmuş olabilir"><i class="fa-solid fa-triangle-exclamation"></i> Bozuk</span>',
          unknown: '<span class="badge badge-gray" title="Checksum kaydı yok (eski yedek)"><i class="fa-solid fa-question"></i> Bilinmiyor</span>'
        }[backup.integrity] || '';
        const row = document.createElement('tr');
        row.innerHTML = `
          <td><strong>${backup.name}</strong><div style="margin-top:4px;">${integrityBadge}</div></td>
          <td><span class="badge ${backup.type === 'database' ? 'badge-blue' : 'badge-green'}">${backup.type === 'database' ? 'Veritabanı' : 'Loglar'}</span></td>
          <td>${formatBytes(backup.size)}</td>
          <td>${new Date(backup.created).toLocaleString('tr-TR')}</td>
          <td style="white-space:nowrap;">
            <button class="btn btn-sm btn-secondary" onclick="downloadBackup('${backup.name}')" title="İndir">
              <i class="fa-solid fa-download"></i>
            </button>
            ${backup.type === 'database' ? `<button class="btn btn-sm btn-primary" onclick="restoreBackup('${backup.name}')" title="Geri Yükle" style="margin-left:4px;"><i class="fa-solid fa-rotate-left"></i></button>` : ''}
            <button class="btn btn-sm btn-danger" onclick="deleteBackup('${backup.name}')" title="Sil" style="margin-left:4px;">
              <i class="fa-solid fa-trash"></i>
            </button>
          </td>
        `;
        backupsTableBody.appendChild(row);

        if (backup.type === 'database') dbCount++;
        else logCount++;
      });

      if (backups.length === 0) {
        backupsTableBody.innerHTML = '<tr><td colspan="5" style="text-align: center; color: var(--text-muted);">Henüz yedek yok.</td></tr>';
      }

      if (lastDbBackup) {
        const dbBackup = backups.find(b => b.type === 'database');
        lastDbBackup.textContent = dbBackup ? new Date(dbBackup.created).toLocaleString('tr-TR') : 'Yok';
      }
      if (totalBackupSize) {
        const sizeSum = backups.reduce((acc, b) => acc + (b.size || 0), 0);
        totalBackupSize.textContent = formatBytes(sizeSum);
      }
      if (totalBackups) totalBackups.textContent = backups.length;
    } catch (err) {
      console.error("Error loading backups:", err);
    }
  }

  if (createBackupBtn) {
    createBackupBtn.addEventListener('click', async () => {
      try {
        const token = localStorage.getItem('auth_token');
        const res = await fetch('/api/backup/create', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${token}`
          },
          body: JSON.stringify({ type: 'database' })
        });
        const result = await res.json();

        if (result.success) {
          const sizeStr = formatBytes(result.size || 0);
          const c = result.counts || {};
          const total = Object.values(c).reduce((a, b) => a + b, 0);
          const breakdown = Object.entries(c).filter(([, v]) => v > 0).map(([k, v]) => `${k}:${v}`).join(' • ');
          showToast(`Yedek oluşturuldu: ${result.backupFile} (${sizeStr}, ${total} kayıt)${breakdown ? ' — ' + breakdown : ''}`, 'success');
          loadBackups();
        } else {
          showToast(result.error || 'Yedek oluşturma hatası', 'error');
        }
      } catch (err) {
        console.error("Error creating backup:", err);
        showToast('Yedek oluşturma hatası', 'error');
      }
    });
  }

  window._loadBackups = loadBackups;
  loadBackups();
}

// Remote Console Init
function initRemoteConsole() {
  refreshRemoteConsole();
}

let selectedRemoteNode = null;
let selectedRemoteNodeData = null;

window.selectRemoteNode = function(nodeId, nodeData) {
  selectedRemoteNode = nodeId;
  selectedRemoteNodeData = nodeData || {};

  document.querySelectorAll('.console-node-item').forEach(el => el.classList.remove('selected'));
  const clicked = [...document.querySelectorAll('.console-node-item')].find(el => el.dataset.nodeId === nodeId);
  if (clicked) clicked.classList.add('selected');

  const nameEl = document.getElementById('terminal-node-name');
  const statusEl = document.querySelector('.terminal-status');
  const cmdInput = document.getElementById('terminal-command');
  const output = document.getElementById('terminal-output');

  if (nameEl) nameEl.textContent = nodeData?.hostname || nodeId;
  if (statusEl) { statusEl.textContent = 'Bağlandı'; statusEl.classList.add('connected'); }
  if (cmdInput) cmdInput.disabled = false;

  if (output) {
    const ts = new Date().toLocaleTimeString('tr-TR');
    const tech = nodeData?.technician ? `Teknisyen: ${nodeData.technician}` : '';
    const mac = nodeData?.mac ? `MAC: ${nodeData.mac}` : '';
    const ip = nodeData?.ip ? `IP: ${nodeData.ip}` : '';
    const status = nodeData?.status ? `Durum: ${nodeData.status}` : '';
    output.innerHTML = [
      `<div class="terminal-line info">[${ts}] ${nodeData?.hostname || nodeId} sistemine bağlanıldı.</div>`,
      mac ? `<div class="terminal-line">${mac}</div>` : '',
      ip ? `<div class="terminal-line">${ip}</div>` : '',
      tech ? `<div class="terminal-line">${tech}</div>` : '',
      status ? `<div class="terminal-line">${status}</div>` : '',
      `<div class="terminal-line" style="color:var(--text-muted);margin-top:0.5rem;">Not: Uzaktan komut yürütme WebSocket üzerinden gerçek zamanlı çalışır.</div>`
    ].join('');
  }

  if (cmdInput) {
    cmdInput.onkeydown = (e) => {
      if (e.key !== 'Enter') return;
      const cmd = cmdInput.value.trim();
      if (!cmd) return;
      const line = document.createElement('div');
      line.className = 'terminal-line';
      line.textContent = `$ ${cmd}`;
      output.appendChild(line);
      cmdInput.value = '';

      // Send command via WebSocket if connected
      if (wsClient && wsClient.readyState === WebSocket.OPEN) {
        wsClient.send(JSON.stringify({ type: 'REMOTE_CMD', nodeId: selectedRemoteNode, command: cmd }));
        const resp = document.createElement('div');
        resp.className = 'terminal-line';
        resp.style.color = 'var(--text-muted)';
        resp.textContent = `[Komut gönderildi → ${selectedRemoteNode}]`;
        output.appendChild(resp);
      } else {
        const resp = document.createElement('div');
        resp.className = 'terminal-line';
        resp.style.color = 'var(--warning)';
        resp.textContent = `[WebSocket bağlı değil — cihaz çevrimdışı]`;
        output.appendChild(resp);
      }
      output.scrollTop = output.scrollHeight;
    };
  }
};

window.refreshRemoteConsole = function() {
  const output = document.getElementById('terminal-output');
  if (output && selectedRemoteNode) {
    const line = document.createElement('div');
    line.className = 'terminal-line info';
    line.textContent = `[${new Date().toLocaleTimeString('tr-TR')}] Bağlantı yenilendi.`;
    output.appendChild(line);
    output.scrollTop = output.scrollHeight;
  } else {
    // Refresh node list from API
    const token = localStorage.getItem('auth_token');
    fetch('/api/nodes', { headers: { 'Authorization': `Bearer ${token}` } })
      .then(r => r.json())
      .then(nodes => {
        const list = document.getElementById('remote-nodes-list');
        if (!list) return;
        if (nodes.length === 0) {
          list.innerHTML = '<div style="color:var(--text-muted);padding:1rem;font-size:0.85rem;"><i class="fa-solid fa-circle-info"></i> Aktif cihaz yok.</div>';
          return;
        }
        list.innerHTML = nodes.map(n => {
          const nodeId = n.id || n.nodeId || n.hostname;
          const hostname = n.hostname || n.id || 'Bilinmeyen';
          const ip = n.ip || '-';
          const tech = n.technician || '';
          const isOnline = n.status && !['offline', 'disconnected'].includes(n.status.toLowerCase());
          const nodeDataStr = JSON.stringify({ hostname, ip, mac: n.mac || '', status: n.status || '', technician: tech }).replace(/"/g, '&quot;');
          return `
            <div class="console-node-item" data-node-id="${nodeId}" onclick="selectRemoteNode('${nodeId}', JSON.parse(this.dataset.nodedata))" data-nodedata="${nodeDataStr}">
              <div class="node-status ${isOnline ? 'online' : 'offline'}"></div>
              <div class="node-info">
                <strong>${hostname}</strong>
                <span>${ip}</span>
                ${tech ? `<span style="font-size:0.75rem;color:var(--text-muted);">${tech}</span>` : ''}
              </div>
            </div>`;
        }).join('');
      })
      .catch(() => {
        const list = document.getElementById('remote-nodes-list');
        if (list) list.innerHTML = '<div style="color:var(--danger);padding:1rem;font-size:0.85rem;">Cihaz listesi yüklenemedi.</div>';
      });
  }
};

window.downloadBackup = (filename) => {
  const token = localStorage.getItem('auth_token');
  const a = document.createElement('a');
  a.href = `/api/backup/download/${encodeURIComponent(filename)}?token=${token}`;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
};

window.restoreBackup = async (filename) => {
  if (!confirm(`"${filename}" yedeğini geri yüklemek istediğinizden emin misiniz?\nBu işlem mevcut verilerin üzerine yazar.`)) return;
  const token = localStorage.getItem('auth_token');
  try {
    const res = await fetch('/api/backup/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
      body: JSON.stringify({ filename })
    });
    const data = await res.json();
    if (data.success) {
      const r = data.restored || {};
      const summary = Object.entries(r).map(([k, v]) => `${k}: ${v}`).join(' • ');
      showToast(`Yedek geri yüklendi${summary ? ' — ' + summary : ''}`, 'success');
      if (typeof window._loadBackups === 'function') window._loadBackups();
    } else {
      showToast(data.error || 'Geri yükleme hatası', 'error');
    }
  } catch (err) {
    showToast('Geri yükleme hatası: ' + err.message, 'error');
  }
};

window.deleteBackup = async (filename) => {
  if (!confirm('Bu yedeği silmek istediğinizden emin misiniz?')) return;
  
  try {
    const token = localStorage.getItem('auth_token');
    const res = await fetch(`/api/backup/${filename}`, {
      method: 'DELETE',
      headers: { 'Authorization': `Bearer ${token}` }
    });
    
    if (res.ok) {
      showToast('Yedek silindi', 'success');
      // Re-fetch backup list without reinitializing (avoid duplicate listeners)
      const listRes = await fetch('/api/backup/list', { headers: { 'Authorization': `Bearer ${token}` } });
      const backups = await listRes.json();
      const tbody = document.getElementById('backups-table-body');
      if (tbody) {
        if (backups.length === 0) {
          tbody.innerHTML = '<tr><td colspan="5" style="text-align:center;color:var(--text-muted);">Henüz yedek yok.</td></tr>';
        } else {
          tbody.innerHTML = backups.map(b => `
            <tr>
              <td><strong>${b.name}</strong></td>
              <td><span class="badge ${b.type === 'database' ? 'badge-blue' : 'badge-green'}">${b.type}</span></td>
              <td>${formatBytes(b.size)}</td>
              <td>${new Date(b.created).toLocaleString('tr-TR')}</td>
              <td>
                <button class="btn btn-sm btn-secondary" onclick="downloadBackup('${b.name}')"><i class="fa-solid fa-download"></i></button>
                <button class="btn btn-sm btn-danger" onclick="deleteBackup('${b.name}')"><i class="fa-solid fa-trash"></i></button>
              </td>
            </tr>
          `).join('');
        }
      }
    } else {
      showToast('Silme hatası', 'error');
    }
  } catch (err) {
    console.error("Error deleting backup:", err);
    showToast('Silme hatası', 'error');
  }
};

function formatBytes(bytes) {
  if (bytes === 0) return '0 Bytes';
  const k = 1024;
  const sizes = ['Bytes', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return Math.round(bytes / Math.pow(k, i) * 100) / 100 + ' ' + sizes[i];
}

// 16. Performance Stats
function initPerformanceStats() {
  const loadPerfBtn = document.getElementById('load-performance-btn');
  const periodSelect = document.getElementById('performance-period');

  if (loadPerfBtn) {
    loadPerfBtn.addEventListener('click', async () => {
      const period = periodSelect.value;
      await loadPerformanceStats(period);
    });
  }
}

async function loadPerformanceStats(period) {
  try {
    const res = await fetch(`/api/stats/performance?period=${period}`);
    const data = await res.json();

    document.getElementById('perf-total-tests').textContent = data.totalTests;
    document.getElementById('perf-completed').textContent = data.completedTests;
    document.getElementById('perf-failed').textContent = data.failedTests;

    const techList = document.getElementById('perf-tech-list');
    techList.innerHTML = '';
    for (const [techName, count] of Object.entries(data.byTechnician)) {
      const li = document.createElement('li');
      li.style.padding = '0.5rem 0';
      li.style.borderBottom = '1px solid rgba(255,255,255,0.1)';
      li.innerHTML = `<span style="color: var(--text-muted);">${techName}:</span> <strong>${count} test</strong>`;
      techList.appendChild(li);
    }

    showToast("Performans istatistikleri yüklendi.", "success");
  } catch (err) {
    showToast("İstatistikler yüklenemedi.", "error");
  }
}

// 17. Settings — Tab Menu + Change Password + Developer Visibility
function initSettings() {
  // ── Inner settings tab switching ──
  document.querySelectorAll('.settings-tab-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.settings-tab-btn').forEach(b => b.classList.remove('active'));
      document.querySelectorAll('.settings-tab-pane').forEach(p => p.classList.remove('active'));
      btn.classList.add('active');
      const pane = document.getElementById('stab-' + btn.dataset.stab);
      if (pane) {
        pane.classList.add('active');
        if (btn.dataset.stab === 'sistem') loadSystemStatus();
        if (btn.dataset.stab === 'loglar') { loadAppLogs(); loadDockerLogs(); }
      }
    });
  });

  // ── Change Password ──
  const changePasswordBtn = document.getElementById('change-password-btn');
  if (changePasswordBtn) {
    changePasswordBtn.addEventListener('click', async () => {
      const currentPassword = document.getElementById('current-password').value;
      const newPassword     = document.getElementById('new-password').value;
      const confirmPassword = document.getElementById('confirm-password').value;
      if (!currentPassword || !newPassword || !confirmPassword) { showToast('Tüm şifre alanlarını doldurun', 'error'); return; }
      if (newPassword !== confirmPassword) { showToast('Yeni şifreler eşleşmiyor', 'error'); return; }
      if (newPassword.length < 4) { showToast('Yeni şifre en az 4 karakter olmalı', 'error'); return; }
      const token = localStorage.getItem('auth_token');
      changePasswordBtn.disabled = true;
      changePasswordBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Güncelleniyor...';
      try {
        const res = await fetch('/api/auth/change-password', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
          body: JSON.stringify({ currentPassword, newPassword })
        });
        const data = await res.json();
        if (res.ok && data.success) {
          showToast('Şifre başarıyla güncellendi', 'success');
          ['current-password','new-password','confirm-password'].forEach(id => { const el = document.getElementById(id); if(el) el.value=''; });
        } else { showToast(data.error || 'Şifre güncellenemedi', 'error'); }
      } catch { showToast('Bağlantı hatası', 'error'); }
      finally {
        changePasswordBtn.disabled = false;
        changePasswordBtn.innerHTML = '<i class="fa-solid fa-key"></i> Şifreyi Güncelle';
      }
    });
  }

  // Load current backup settings and history
  async function loadBackupSettings() {
    try {
      const token = localStorage.getItem('auth_token');
      const res = await fetch('/api/backup/settings', { headers: { 'Authorization': `Bearer ${token}` } });
      if (!res.ok) return;
      const data = await res.json();
      const enabledChk = document.getElementById('auto-backup-enabled');
      const freqSel = document.getElementById('backup-frequency');
      if (enabledChk) enabledChk.checked = data.enabled;
      if (freqSel && data.frequency) freqSel.value = data.frequency;

      // Update schedule status line
      const schedStatus = document.getElementById('backup-schedule-status');
      if (schedStatus) {
        const nextLabel = data.nextRun ? `Sonraki: ${new Date(data.nextRun).toLocaleString('tr-TR')}` : 'Pasif';
        const ok = data.history.filter(h => h.success).length;
        const fail = data.history.filter(h => !h.success).length;
        schedStatus.innerHTML = `<i class="fa-solid fa-clock"></i> ${nextLabel} &nbsp;|&nbsp; ✅ ${ok} başarılı &nbsp; ❌ ${fail} başarısız`;
      }

      // Render history in backup section (if element exists)
      const histEl = document.getElementById('auto-backup-history');
      if (histEl && data.history.length > 0) {
        histEl.innerHTML = data.history.slice(0, 10).map(h => `
          <tr>
            <td>${new Date(h.timestamp).toLocaleString('tr-TR')}</td>
            <td>${h.success
              ? '<span style="color:var(--success,#22c55e)"><i class="fa-solid fa-circle-check"></i> Başarılı</span>'
              : '<span style="color:var(--danger,#ef4444)"><i class="fa-solid fa-circle-xmark"></i> Başarısız</span>'}</td>
            <td>${h.filename ? `<code style="font-size:0.75rem">${h.filename}</code>` : '-'}</td>
            <td>${h.size ? formatBytes(h.size) : (h.error || '-')}</td>
          </tr>`).join('');
        const histWrap = document.getElementById('auto-backup-history-wrap');
        if (histWrap) histWrap.style.display = 'block';
      }
    } catch (e) { console.warn('[backup-settings]', e.message); }
  }

  const saveSettingsBtn = document.getElementById('save-settings-btn');
  if (saveSettingsBtn) {
    saveSettingsBtn.addEventListener('click', async () => {
      const token = localStorage.getItem('auth_token');
      const enabled = document.getElementById('auto-backup-enabled')?.checked ?? true;
      const frequency = document.getElementById('backup-frequency')?.value || 'daily';
      try {
        const res = await fetch('/api/backup/settings', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
          body: JSON.stringify({ enabled, frequency })
        });
        const data = await res.json();
        if (data.success) {
          showToast(`Ayarlar kaydedildi — Otomatik yedek: ${enabled ? 'Aktif' : 'Pasif'}, Sıklık: ${frequency}`, 'success');
          loadBackupSettings();
        } else {
          showToast(data.error || 'Kaydetme hatası', 'error');
        }
      } catch (e) {
        showToast('Ayar kaydetme hatası', 'error');
      }
    });
  }

  // Load settings on init
  window._loadBackupSettings = loadBackupSettings;
  loadBackupSettings();

  // Log / docker filter listeners
  const logLevelSelect = document.getElementById('app-log-level');
  if (logLevelSelect) logLevelSelect.addEventListener('change', loadAppLogs);
  const dockerSelect = document.getElementById('docker-container-select');
  if (dockerSelect) dockerSelect.addEventListener('change', loadDockerLogs);
}

// ── Post-login initializer (runs after successful login or on reload with valid token) ──
async function initPostLogin() {
  try {
    // Initialize UI components immediately (non-blocking)
    initDragDrop();
    initLicenseValidation();
    initTechnicianManagement();
    initDatabaseLogs();
    initBackupUpload();
    initPerformanceStats();
    initTechnicianPerformance();
    initHeaderFeatures();
    initUserManagement();
    initBackupManagement();
    initRemoteConsole();
    initReports();
    initSettings();

    
    // Switch to last active tab or overview
    const lastTab = tabHistory[currentTabIndex] || 'overview';
    switchTab(lastTab);
    
    // Load critical data in background (don't block UI)
    Promise.all([
      initStats().catch(err => console.warn('Stats load failed:', err)),
      initNodes().catch(err => console.warn('Nodes load failed:', err))
    ]).catch(() => {});
    
    // Load fault statistics
    initFaultStats();
    
    // Auto-refresh every 30 seconds
    setInterval(() => {
      initStats().catch(() => {});
      initNodes().catch(() => {});
    }, 30000);
  } catch (err) {
    console.error('Error during post-login initialization:', err);
    showToast('Veriler yüklenirken hata oluştu, sayfayı yenileyin', 'error');
  }
}

// Fault Statistics Loader
async function initFaultStats() {
  const token = localStorage.getItem('auth_token');
  const container = document.getElementById('fault-stats-container');
  if (!container) return;
  
  // Period button handlers
  document.querySelectorAll('[id^="fault-period-"]').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('[id^="fault-period-"]').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      loadFaultStats(btn.getAttribute('data-period'), token);
    });
  });
  
  // Load default (7 days)
  document.getElementById('fault-period-7d').classList.add('active');
  loadFaultStats('7d', token);
}

async function loadFaultStats(period, token) {
  const container = document.getElementById('fault-stats-container');
  if (!container) return;
  
  try {
    const res = await fetchWithTimeout('/api/jobs', { headers: { 'Authorization': `Bearer ${token}` } }, 8000);
    if (!res.ok) throw new Error('Failed to load jobs');
    const jobs = await res.json();
    
    // Filter by period
    const now = new Date();
    let startDate = new Date();
    
    switch(period) {
      case '7d': startDate.setDate(now.getDate() - 7); break;
      case '30d': startDate.setMonth(now.getMonth() - 1); break;
      case '90d': startDate.setMonth(now.getMonth() - 3); break;
      case '1y': startDate.setFullYear(now.getFullYear() - 1); break;
      case 'all': startDate = new Date(0); break;
    }
    
    const filtered = jobs.filter(j => new Date(j.created_at || j.timestamp) >= startDate);
    
    // Extract fault data from suggestions
    const faultMap = {};
    filtered.forEach(job => {
      if (job.analysis?.suggestions) {
        job.analysis.suggestions.forEach(s => {
          const component = s.component || 'Bilinmeyen';
          faultMap[component] = (faultMap[component] || 0) + 1;
        });
      }
    });
    
    // Sort by count
    const sorted = Object.entries(faultMap)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 6);
    
    if (sorted.length === 0) {
      container.innerHTML = '<div style="grid-column: 1/-1; text-align: center; color: var(--text-muted); padding: 2rem;">Bu dönemde arıza kaydı yok.</div>';
      return;
    }
    
    // Render fault cards
    container.innerHTML = sorted.map(([component, count]) => `
      <div class="stat-card glass" style="padding: 1rem;">
        <div style="font-weight: 600; color: var(--danger); font-size: 1.5rem;">${count}</div>
        <div style="font-size: 0.85rem; color: var(--text-muted); margin-top: 0.5rem;">${component}</div>
        <div style="font-size: 0.75rem; color: var(--text-muted); margin-top: 0.25rem;">
          ${((count / filtered.length) * 100).toFixed(1)}% oranında
        </div>
      </div>
    `).join('');
  } catch (err) {
    console.error('Fault stats error:', err);
    container.innerHTML = '<div style="grid-column: 1/-1; color: var(--danger);">Veriler yüklenemedi.</div>';
  }
}

// ── Apply role-based UI visibility ──
// Rol-bazlı gizleme tamamen CSS ile yapılır: body'ye is-developer / is-admin
// sınıfları ekleriz, gerisini style.css halleder. Bu sayede .tab-content +
// .dev-only çakışması olmaz; tab sadece .active iken görünür.
function applyRoleVisibility(role) {
  const isDev = (role === 'developer');
  const isAdmin = (role === 'admin');

  const body = document.body;
  const app = document.getElementById('main-app');
  body.classList.toggle('is-developer', isDev);
  body.classList.toggle('is-admin', isAdmin);
  if (app) {
    app.classList.toggle('is-developer', isDev);
    app.classList.toggle('is-admin', isAdmin);
  }

  // Eski JS'in inline style.display ataması bırakmış olabilir; temizleyelim
  // ki CSS kuralları geçerli olabilsin.
  document.querySelectorAll('.dev-only, .admin-only').forEach(el => {
    if (el.style.display === 'none' || el.style.display === '') {
      el.style.removeProperty('display');
    }
  });

  // Sidebar'da görünür nav-item kalmamış section'ı tamamen sakla
  document.querySelectorAll('.sidebar-section').forEach(section => {
    if (section.classList.contains('dev-only') || section.classList.contains('admin-only')) {
      return; // bunlar zaten CSS ile yönetiliyor
    }
    const children = section.querySelectorAll('.nav-item, .system-status-item');
    if (children.length === 0) return;
    const anyVisible = Array.from(children).some(el => {
      const cs = window.getComputedStyle(el);
      return cs.display !== 'none';
    });
    section.style.display = anyVisible ? '' : 'none';
  });

  // Aktif settings stab kullanıcıya gizliyse → Genel'e dön
  const activeStab = document.querySelector('.settings-tab-btn.active');
  if (activeStab && window.getComputedStyle(activeStab).display === 'none') {
    document.querySelectorAll('.settings-tab-btn').forEach(b => b.classList.remove('active'));
    document.querySelectorAll('.settings-tab-pane').forEach(p => p.classList.remove('active'));
    const genelBtn = document.querySelector('.settings-tab-btn[data-stab="genel"]');
    const genelPane = document.getElementById('stab-genel');
    if (genelBtn) genelBtn.classList.add('active');
    if (genelPane) genelPane.classList.add('active');
  }
}

window.loadSystemStatus = async function() {
  const body = document.getElementById('system-status-body');
  if (!body) return;
  const token = localStorage.getItem('auth_token');
  try {
    const res = await fetch('/api/settings/status', { headers: { 'Authorization': `Bearer ${token}` } });
    const d = await res.json();
    const memUsedPct = Math.round(((d.totalMemMB - d.freeMemMB) / d.totalMemMB) * 100);
    const dbColor = d.dbStatus === 'Bağlı' ? 'var(--success)' : 'var(--danger)';
    const geminiColor = (d.geminiKey && d.geminiKey !== 'Tanımsız') ? 'var(--success)' : 'var(--warning)';
    body.innerHTML = `
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:1rem;">
        <div class="system-status-item"><div class="status-info"><div class="status-label">Sunucu Uptime</div><div class="status-value">${d.uptime}</div></div></div>
        <div class="system-status-item"><div class="status-info"><div class="status-label">Ortam</div><div class="status-value">${d.nodeEnv}</div></div></div>
        <div class="system-status-item"><div class="status-info"><div class="status-label">Platform / Arch</div><div class="status-value">${d.platform} / ${d.arch}</div></div></div>
        <div class="system-status-item"><div class="status-info"><div class="status-label">CPU</div><div class="status-value">${d.cpuCount} çekirdek</div></div></div>
        <div class="system-status-item"><div class="status-info"><div class="status-label">Bellek Kullanımı</div><div class="status-value">${d.totalMemMB - d.freeMemMB} MB / ${d.totalMemMB} MB (${memUsedPct}%)</div></div></div>
        <div class="system-status-item"><div class="status-info"><div class="status-label">Veritabanı</div><div class="status-value" style="color:${dbColor};">${d.dbStatus}</div></div></div>
        <div class="system-status-item"><div class="status-info"><div class="status-label">Test Oturumları</div><div class="status-value">${d.nodeCount}</div></div></div>
        <div class="system-status-item"><div class="status-info"><div class="status-label">Teknisyen Sayısı</div><div class="status-value">${d.techCount}</div></div></div>
        <div class="system-status-item"><div class="status-info"><div class="status-label">Gemini API</div><div class="status-value" style="color:${geminiColor};">${d.geminiKey}</div></div></div>
      </div>
      ${renderGeminiPoolCard(d.geminiPool)}`;

    // Auto-refresh while panel açıkken (her 5 sn)
    if (window.__geminiPoolTimer) clearTimeout(window.__geminiPoolTimer);
    if (document.getElementById('system-status-body')) {
      window.__geminiPoolTimer = setTimeout(() => window.loadSystemStatus(), 5000);
    }
  } catch (err) {
    body.innerHTML = '<span style="color:var(--danger);">Sistem durumu alınamadı.</span>';
  }
};

// Gemini Pool widget — RPM/RPD bar'ları + cooldown göstergesi
function renderGeminiPoolCard(pool) {
  if (!pool || !pool.workersConfigured) {
    return `<div style="margin-top:1.25rem;padding:1rem;border:1px solid var(--border);border-radius:10px;background:var(--surface);">
      <div style="font-weight:600;margin-bottom:.5rem;">🤖 Gemini Worker Havuzu</div>
      <div style="color:var(--text-muted);">Hiç API key tanımlı değil — JS fallback motoru aktif.</div>
    </div>`;
  }

  const tierBadgeColor = pool.tier === 'PAID' ? 'var(--success)' : 'var(--warning)';
  const tierLabel = pool.tier === 'PAID' ? 'PAID (limitsiz)' : 'FREE (5 RPM / 20 RPD)';

  const workerRows = pool.workers.map(w => {
    const rpmPct = w.rpmLimit ? Math.round((w.rpmUsed / w.rpmLimit) * 100) : 0;
    const rpdPct = w.rpdLimit ? Math.round((w.rpdUsed / w.rpdLimit) * 100) : 0;
    const rpmColor = rpmPct >= 80 ? 'var(--danger)' : rpmPct >= 50 ? 'var(--warning)' : 'var(--success)';
    const rpdColor = rpdPct >= 80 ? 'var(--danger)' : rpdPct >= 50 ? 'var(--warning)' : 'var(--success)';

    let statusBadge = '<span style="color:var(--success);">●</span> Hazır';
    if (w.busy) statusBadge = '<span style="color:var(--info);">●</span> Çalışıyor';
    else if (w.cooldownActive) statusBadge = `<span style="color:var(--warning);">●</span> Cooldown (${Math.ceil(w.cooldownRemainingMs/1000)}sn)`;
    else if (w.exhaustedForToday) statusBadge = '<span style="color:var(--danger);">●</span> Günlük limit doldu';
    else if (w.availableInMs > 0) statusBadge = `<span style="color:var(--warning);">●</span> ${Math.ceil(w.availableInMs/1000)}sn sonra hazır`;

    const rpmText = pool.tier === 'PAID' ? '∞' : `${w.rpmUsed} / ${w.rpmLimit}`;
    const rpdText = pool.tier === 'PAID' ? '∞' : `${w.rpdUsed} / ${w.rpdLimit}`;

    return `
      <div style="display:grid;grid-template-columns:80px 1fr 1fr 180px;gap:.75rem;align-items:center;padding:.5rem .75rem;border-top:1px solid var(--border);font-size:.85rem;">
        <div style="font-family:monospace;font-weight:600;">#${w.id}</div>
        <div title="RPM (60sn)">
          <div style="display:flex;justify-content:space-between;font-size:.75rem;color:var(--text-muted);margin-bottom:2px;">
            <span>RPM</span><span>${rpmText}</span>
          </div>
          ${pool.tier === 'PAID' ? '<div style="height:6px;background:var(--success);border-radius:3px;opacity:.4;"></div>' : `
          <div style="height:6px;background:var(--border);border-radius:3px;overflow:hidden;">
            <div style="width:${Math.min(rpmPct,100)}%;height:100%;background:${rpmColor};transition:width .3s;"></div>
          </div>`}
        </div>
        <div title="RPD (UTC günü)">
          <div style="display:flex;justify-content:space-between;font-size:.75rem;color:var(--text-muted);margin-bottom:2px;">
            <span>RPD</span><span>${rpdText}</span>
          </div>
          ${pool.tier === 'PAID' ? '<div style="height:6px;background:var(--success);border-radius:3px;opacity:.4;"></div>' : `
          <div style="height:6px;background:var(--border);border-radius:3px;overflow:hidden;">
            <div style="width:${Math.min(rpdPct,100)}%;height:100%;background:${rpdColor};transition:width .3s;"></div>
          </div>`}
        </div>
        <div style="font-size:.8rem;">${statusBadge}</div>
      </div>`;
  }).join('');

  return `
    <div style="margin-top:1.25rem;padding:1rem;border:1px solid var(--border);border-radius:10px;background:var(--surface);">
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:.75rem;flex-wrap:wrap;gap:.5rem;">
        <div style="font-weight:600;">🤖 Gemini Worker Havuzu</div>
        <div style="display:flex;gap:.75rem;font-size:.8rem;color:var(--text-muted);align-items:center;">
          <span>Tier: <strong style="color:${tierBadgeColor};">${tierLabel}</strong></span>
          <span>Aktif: <strong>${pool.workersAvailable}/${pool.workersConfigured}</strong></span>
          <span>Kuyruk: <strong>${pool.queueDepth}</strong></span>
          <span>Toplam: <strong>${pool.totalCalls}</strong> (${pool.totalFailures} hata)</span>
        </div>
      </div>
      <div style="display:grid;grid-template-columns:80px 1fr 1fr 180px;gap:.75rem;padding:.25rem .75rem;font-size:.7rem;color:var(--text-muted);text-transform:uppercase;letter-spacing:.5px;">
        <div>Worker</div><div>Dakika Limiti</div><div>Günlük Limit</div><div>Durum</div>
      </div>
      ${workerRows}
    </div>`;
}

window.loadAppLogs = async function() {
  const pre = document.getElementById('app-logs-output');
  if (!pre) return;
  const token = localStorage.getItem('auth_token');
  const level = document.getElementById('app-log-level')?.value || '';
  pre.textContent = 'Yükleniyor...';
  try {
    const url = '/api/settings/logs' + (level ? `?level=${level}` : '');
    const res = await fetchWithTimeout(url, { headers: { 'Authorization': `Bearer ${token}` } }, 10000);
    if (!res.ok) throw new Error('Loglar yüklenemedi');
    const logs = await res.json();
    if (!logs.length) { pre.textContent = 'Kayıt bulunamadı.'; return; }
    pre.textContent = logs.map(l =>
      `[${new Date(l.timestamp).toLocaleString('tr-TR')}] [${l.level}] ${l.message}`
    ).join('\n');
    pre.scrollTop = pre.scrollHeight;
  } catch (err) { 
    pre.textContent = `Loglar alınamadı: ${err.message}`; 
  }
};

window.loadDockerLogs = async function() {
  const pre = document.getElementById('docker-logs-output');
  if (!pre) return;
  const token = localStorage.getItem('auth_token');
  const container = document.getElementById('docker-container-select')?.value || 'api';
  pre.textContent = 'Yükleniyor...';
  try {
    const res = await fetchWithTimeout(`/api/settings/docker-logs?container=${container}`, {
      headers: { 'Authorization': `Bearer ${token}` }
    }, 10000);
    if (!res.ok) throw new Error('Docker logları yüklenemedi');
    const data = await res.json();
    pre.textContent = data.logs || 'Log yok.';
    pre.scrollTop = pre.scrollHeight;
  } catch (err) { 
    pre.textContent = `Docker logları alınamadı: ${err.message}`; 
  }
};

// ── Overview Technician Performance Panel ──
window.loadOverviewTechPerf = async function() {
  const grid = document.getElementById('overview-tech-perf-grid');
  if (!grid) return;
  const token = localStorage.getItem('auth_token');
  
  // Show skeleton loaders
  grid.innerHTML = `
    <div style="grid-column:1/-1;display:grid;grid-template-columns:repeat(auto-fit,minmax(250px,1fr));gap:1rem;">
      ${Array(3).fill(0).map(() => `
        <div class="skeleton-loader" style="height:140px;"></div>
      `).join('')}
    </div>
  `;
  
  try {
    const res = await fetchWithTimeout('/api/stats/technician-performance', { headers: { 'Authorization': `Bearer ${token}` } }, 10000);
    if (!res.ok) throw new Error('Teknisyen performans yüklenemedi');
    const data = await res.json();
    if (!data.length) {
      grid.innerHTML = `<div style="color:var(--text-muted);font-size:0.875rem;grid-column:1/-1;text-align:center;padding:2rem 0;"><i class="fa-solid fa-users-slash"></i> Henüz teknisyen kaydı yok.</div>`;
      return;
    }
    const maxCompleted = Math.max(...data.map(t => t.completed), 1);
    grid.innerHTML = data.map(tech => {
      const initials = tech.name.split(' ').map(w => w[0]).join('').slice(0,2).toUpperCase();
      const completed = tech.completed || 0;
      const failed    = tech.systems?.filter(s => s.status === 'failed').length || 0;
      const running   = tech.systems?.filter(s => s.status === 'running' || s.status === 'in_progress').length || 0;
      const pct       = Math.round((completed / maxCompleted) * 100);
      return `
        <div class="tech-perf-card" onclick="switchTab('technician-performance')" style="cursor:pointer;" title="${tech.name} detayı için tıkla">
          <div class="tech-perf-header">
            <div class="tech-perf-avatar">${initials}</div>
            <div>
              <div class="tech-perf-name">${tech.name}</div>
              <div class="tech-perf-meta">${completed} işlem tamamlandı</div>
            </div>
          </div>
          <div class="tech-perf-stats">
            <div class="tech-perf-stat completed">
              <div class="tech-perf-stat-val">${completed}</div>
              <div class="tech-perf-stat-lbl">Tamamlanan</div>
            </div>
            <div class="tech-perf-stat failed">
              <div class="tech-perf-stat-val">${failed}</div>
              <div class="tech-perf-stat-lbl">Arızalı</div>
            </div>
            <div class="tech-perf-stat running">
              <div class="tech-perf-stat-val">${running}</div>
              <div class="tech-perf-stat-lbl">Devam Eden</div>
            </div>
          </div>
          <div class="tech-perf-bar">
            <div class="tech-perf-bar-fill" style="width:${pct}%"></div>
          </div>
        </div>`;
    }).join('');
  } catch { grid.innerHTML = `<div style="color:var(--danger);grid-column:1/-1;text-align:center;padding:1rem;">Yüklenemedi</div>`; }
};

// ── Backup Upload Zone ──
function initBackupUpload() {
  const zone  = document.getElementById('backup-upload-zone');
  const input = document.getElementById('backup-upload-input');
  const status = document.getElementById('backup-upload-status');
  const msg    = document.getElementById('backup-upload-msg');
  if (!zone || !input) return;

  zone.addEventListener('click', () => input.click());
  zone.addEventListener('dragover', e => { e.preventDefault(); zone.classList.add('drag-over'); });
  zone.addEventListener('dragleave', () => zone.classList.remove('drag-over'));
  zone.addEventListener('drop', e => {
    e.preventDefault();
    zone.classList.remove('drag-over');
    const file = e.dataTransfer.files[0];
    if (file) uploadBackupFile(file);
  });
  input.addEventListener('change', () => { if (input.files[0]) uploadBackupFile(input.files[0]); });

  async function uploadBackupFile(file) {
    if (!file.name.endsWith('.json') && !file.name.endsWith('.json.gz')) {
      showToast('Sadece .json veya .json.gz dosyaları desteklenir', 'error');
      return;
    }
    const token = localStorage.getItem('auth_token');
    status.style.display = 'block';
    if (msg) msg.textContent = `${file.name} yükleniyor (${(file.size / 1024 / 1024).toFixed(1)} MB)...`;
    const fd = new FormData();
    fd.append('backup', file);
    try {
      const res = await fetch('/api/backup/upload-restore', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${token}` },
        body: fd
      });
      const data = await res.json();
      if (res.ok && data.success) {
        const r = data.restored || {};
        const summary = Object.entries(r).filter(([,v]) => v > 0).map(([k,v]) => `${k}: ${v}`).join(' • ');
        // Replace spinner with checkmark
        const spinnerEl = status.querySelector('.fa-spinner');
        if (spinnerEl) { spinnerEl.className = 'fa-solid fa-circle-check'; spinnerEl.style.color = 'var(--success, #22c55e)'; }
        if (msg) msg.textContent = `Geri yüklendi${summary ? ' — ' + summary : ''}`;
        showToast('Yedek başarıyla içe aktarıldı', 'success');
        input.value = '';
        // Auto-hide after 3s and reset spinner icon
        setTimeout(() => {
          if (status) status.style.display = 'none';
          if (spinnerEl) { spinnerEl.className = 'fa-solid fa-spinner fa-spin'; spinnerEl.style.color = ''; }
          if (msg) msg.textContent = 'Yükleniyor...';
        }, 3000);
        if (typeof window._loadBackups === 'function') window._loadBackups();
      } else {
        const spinnerEl = status.querySelector('.fa-spinner');
        if (spinnerEl) { spinnerEl.className = 'fa-solid fa-circle-xmark'; spinnerEl.style.color = 'var(--danger, #ef4444)'; }
        if (msg) msg.textContent = `Hata: ${data.error || 'Yükleme başarısız'}`;
        showToast(data.error || 'Yükleme başarısız', 'error');
        setTimeout(() => {
          if (status) status.style.display = 'none';
          if (spinnerEl) { spinnerEl.className = 'fa-solid fa-spinner fa-spin'; spinnerEl.style.color = ''; }
          if (msg) msg.textContent = 'Yükleniyor...';
        }, 4000);
      }
    } catch (err) {
      const spinnerEl = status?.querySelector('.fa-spinner');
      if (spinnerEl) { spinnerEl.className = 'fa-solid fa-circle-xmark'; spinnerEl.style.color = 'var(--danger, #ef4444)'; }
      if (msg) msg.textContent = 'Bağlantı hatası';
      showToast('Bağlantı hatası: ' + err.message, 'error');
      setTimeout(() => {
        if (status) status.style.display = 'none';
        if (spinnerEl) { spinnerEl.className = 'fa-solid fa-spinner fa-spin'; spinnerEl.style.color = ''; }
        if (msg) msg.textContent = 'Yükleniyor...';
      }, 4000);
    }
  }
}

// ── DB Logs (for Backup tab) ──
window.loadDbLogs = async function() {
  const tbody = document.getElementById('db-logs-table-body');
  if (!tbody) return;
  const token = localStorage.getItem('auth_token');
  const level = document.getElementById('db-log-level-filter')?.value || '';
  tbody.innerHTML = `<tr><td colspan="4" style="text-align:center;color:var(--text-muted);"><i class="fa-solid fa-spinner fa-spin"></i> Yükleniyor...</td></tr>`;
  try {
    const url = '/api/settings/logs' + (level ? `?level=${level}` : '');
    const res = await fetch(url, { headers: { 'Authorization': `Bearer ${token}` } });
    const logs = await res.json();
    if (!logs.length) { tbody.innerHTML = `<tr><td colspan="4" style="text-align:center;color:var(--text-muted);">Kayıt bulunamadı.</td></tr>`; return; }
    tbody.innerHTML = logs.map(l => {
      const lvl = l.level || 'INFO';
      return `<tr>
        <td style="font-size:0.78rem;white-space:nowrap;">${new Date(l.timestamp).toLocaleString('tr-TR')}</td>
        <td><span class="log-level-badge ${lvl}">${lvl}</span></td>
        <td style="font-size:0.82rem;">${l.message || '-'}</td>
        <td style="font-size:0.78rem;color:var(--text-muted);">${l.username || '-'}</td>
      </tr>`;
    }).join('');
  } catch { tbody.innerHTML = `<tr><td colspan="4" style="text-align:center;color:var(--danger);">Loglar alınamadı.</td></tr>`; }
};

// ── Backup tab nav auto-load DB logs ──
(function() {
  const navBackup = document.querySelector('[data-tab="backup"]');
  if (navBackup) {
    navBackup.addEventListener('click', () => {
      loadDbLogs();
      if (typeof window._loadBackups === 'function') window._loadBackups();
      if (typeof window._loadBackupSettings === 'function') window._loadBackupSettings();
    });
  }
  const logFilter = document.getElementById('db-log-level-filter');
  if (logFilter) logFilter.addEventListener('change', loadDbLogs);
})();

// 11. Toast Notifications
function showToast(message, type = 'success') {
  const toast = document.createElement('div');
  toast.style.position = 'fixed';
  toast.style.bottom = '2rem';
  toast.style.right = '2rem';
  toast.style.zIndex = '9999';
  toast.style.padding = '0.75rem 1.5rem';
  toast.style.borderRadius = '8px';
  toast.style.color = '#fff';
  toast.style.fontWeight = '600';
  toast.style.fontSize = '0.9rem';
  toast.style.boxShadow = '0 10px 25px rgba(0,0,0,0.5)';
  toast.style.backdropFilter = 'blur(10px)';
  toast.style.border = '1px solid rgba(255,255,255,0.1)';
  toast.style.animation = 'fadeIn 0.3s ease-out';

  const toastConfig = {
    success: { bg: 'rgba(34, 197, 94, 0.88)', icon: 'fa-circle-check' },
    error:   { bg: 'rgba(239, 68, 68, 0.88)', icon: 'fa-triangle-exclamation' },
    info:    { bg: 'rgba(59, 130, 246, 0.88)', icon: 'fa-circle-info' },
    warning: { bg: 'rgba(245, 158, 11, 0.88)', icon: 'fa-triangle-exclamation' },
  };
  const cfg = toastConfig[type] || toastConfig.info;
  toast.style.background = cfg.bg;
  toast.innerHTML = `<i class="fa-solid ${cfg.icon}"></i> ${message}`;
  document.body.appendChild(toast);

  setTimeout(() => {
    toast.style.animation = 'fadeOut 0.3s ease-in';
    setTimeout(() => toast.remove(), 300);
  }, 3000);
}

// Cache management removed

// Initialize cache management on page load
document.addEventListener('DOMContentLoaded', () => {
  // Initialize ISO library
  initIsoLibrary();

  // Güvenlik paneli: IP ban formu
  const banForm = document.getElementById('ban-ip-form');
  if (banForm && !banForm._bound) {
    banForm._bound = true;
    banForm.addEventListener('submit', (e) => {
      e.preventDefault();
      const ip = document.getElementById('ban-ip-input').value.trim();
      const reason = document.getElementById('ban-reason-input').value.trim();
      const expires = document.getElementById('ban-expires-input').value;
      if (!ip) return;
      banIp(ip, reason, expires);
      banForm.reset();
    });
  }
});

// ISO Management Functions
let currentUserRole = null;

function initIsoLibrary() {
  // Load ISOs when page loads
  loadIsos();
  
  // Auto-refresh ISO list every 30 seconds
  setInterval(loadIsos, 30000);
  
  // Setup ISO library visibility cleanup button by role
  updateVisibilitySelector();

  // ISO upload (developer-only)
  initIsoUpload();
}

function initIsoUpload() {
  const btn = document.getElementById('iso-upload-btn');
  if (!btn || btn._bound) return;
  btn._bound = true;
  btn.addEventListener('click', () => {
    const fileInput = document.getElementById('iso-upload-file');
    const nameInput = document.getElementById('iso-upload-name');
    const visInput = document.getElementById('iso-upload-visibility');
    const wrap = document.getElementById('iso-upload-progress-wrap');
    const bar = document.getElementById('iso-upload-progress-bar');
    const txt = document.getElementById('iso-upload-progress-text');
    const file = fileInput?.files?.[0];
    if (!file) { showToast('Lütfen bir .iso dosyası seçin', 'error'); return; }
    if (!/\.iso$/i.test(file.name)) { showToast('Sadece .iso dosyaları yüklenebilir', 'error'); return; }

    const token = localStorage.getItem('auth_token');
    const form = new FormData();
    form.append('iso', file);
    if (nameInput?.value.trim()) form.append('display_name', nameInput.value.trim());
    if (visInput?.value) form.append('visibility', visInput.value);

    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/isos/upload');
    xhr.setRequestHeader('Authorization', `Bearer ${token}`);

    if (wrap) wrap.style.display = 'block';
    btn.disabled = true;
    xhr.upload.onprogress = (e) => {
      if (!e.lengthComputable) return;
      const pct = Math.round((e.loaded / e.total) * 100);
      if (bar) bar.style.width = pct + '%';
      if (txt) txt.textContent = `${pct}% (${formatBytes(e.loaded)} / ${formatBytes(e.total)})`;
    };
    xhr.onload = () => {
      btn.disabled = false;
      let data = {};
      try { data = JSON.parse(xhr.responseText); } catch {}
      if (xhr.status >= 200 && xhr.status < 300 && data.success) {
        showToast('ISO başarıyla yüklendi', 'success');
        if (fileInput) fileInput.value = '';
        if (nameInput) nameInput.value = '';
        if (wrap) wrap.style.display = 'none';
        if (bar) bar.style.width = '0%';
        loadIsos();
      } else {
        showToast(data.error || 'Yükleme başarısız', 'error');
        if (wrap) wrap.style.display = 'none';
      }
    };
    xhr.onerror = () => {
      btn.disabled = false;
      if (wrap) wrap.style.display = 'none';
      showToast('Yükleme sırasında bağlantı hatası', 'error');
    };
    xhr.send(form);
  });
}

function updateVisibilitySelector() {
  const user = JSON.parse(localStorage.getItem('user') || '{}');
  currentUserRole = user.role;
}

window.loadIsos = async function() {
  const token = localStorage.getItem('auth_token');
  const tableBody = document.getElementById('iso-table-body');
  const emptyState = document.getElementById('iso-empty-state');
  const container = document.getElementById('iso-library-container');
  const countBadge = document.getElementById('iso-count-badge');
  
  if (!tableBody) return;
  
  // Eğer oturum belirteci (token) henüz yüklenmemişse (sayfaya ilk girişte login ekranı veya ilk yükleme aşaması),
  // sunucuya istek atıp gereksiz yere hata mesajı göstermemek için sessizce dönüyoruz.
  if (!token) {
    if (emptyState) emptyState.style.display = 'block';
    return;
  }
  
  try {
    const res = await fetchWithTimeout('/api/isos', {
      headers: { 'Authorization': `Bearer ${token}` }
    }, 10000);
    
    if (!res.ok) throw new Error('ISO listesi yüklenemedi');
    const isos = await res.json();
    
    // Handle non-array response or empty array
    const isoList = Array.isArray(isos) ? isos : [];
    
    if (countBadge) {
      countBadge.textContent = `${isoList.length} ISO`;
    }
    const sidebarBadge = document.getElementById('iso-library-badge');
    if (sidebarBadge) sidebarBadge.textContent = isoList.length;
    
    if (isoList.length === 0) {
      container.style.display = 'none';
      emptyState.style.display = 'block';
      return;
    }
    
    container.style.display = 'block';
    emptyState.style.display = 'none';
    
    // Get user info for permission checking
    const user = JSON.parse(localStorage.getItem('user') || '{}');
    const userRole = user.role;
    
    tableBody.innerHTML = isoList.map(iso => {
      const visibilityBadge = getVisibilityBadge(iso.visibility);
      const statusBadge = getStatusBadge(iso.status);
      const date = new Date(iso.created_at).toLocaleString('tr-TR');
      
      // DEBUG: Log permission checking
      const isOwner = iso.created_by === user.username;
      const isAdminOrDev = ['admin', 'developer'].includes(userRole);
      console.log(`ISO ${iso.id}: created_by='${iso.created_by}', user.username='${user.username}', user.role='${userRole}', isOwner=${isOwner}, isAdminOrDev=${isAdminOrDev}`);
      
      // Build actions based on permissions
      let actions = '';
      // Only show download for ready ISOs that physically exist
      if (iso.status === 'ready' && iso.file_exists !== false) {
        actions += `<button class="btn btn-sm btn-green" onclick="downloadIso(${iso.id})" title="İndir">
          <i class="fa-solid fa-download"></i>
        </button>`;
      }
      
      // Show visibility toggle for admin/developer OR ISO owner
      if (isAdminOrDev || isOwner) {
        actions += ` <button class="btn btn-sm" onclick="toggleIsoVisibility(${iso.id}, '${iso.visibility}')" title="Görünürlük: ${iso.visibility}">
          <i class="fa-solid fa-eye"></i>
        </button>`;
      }
      
      // Show delete for admin/developer OR ISO owner  
      if (isAdminOrDev || isOwner) {
        actions += ` <button class="btn btn-sm btn-red" onclick="deleteIso(${iso.id})" title="Sil">
          <i class="fa-solid fa-trash"></i>
        </button>`;
      }
      
      return `
        <tr>
          <td>${escapeHtml(iso.display_name || iso.filename)}</td>
          <td>${iso.file_size_formatted || formatBytes(iso.file_size)}</td>
          <td>${statusBadge}</td>
          <td>${visibilityBadge}</td>
          <td>${date}</td>
          <td>${escapeHtml(iso.created_by)}</td>
          <td>${actions}</td>
        </tr>
      `;
    }).join('');
    
  } catch (err) {
    console.error('Error loading ISOs:', err);
    tableBody.innerHTML = `
      <tr>
        <td colspan="7" style="text-align: center; padding: 2rem; color: var(--danger);">
          <i class="fa-solid fa-triangle-exclamation"></i> ISO'lar yüklenirken hata oluştu
        </td>
      </tr>
    `;
  }
}

function getVisibilityBadge(visibility) {
  const badges = {
    'public': '<span class="badge badge-green"><i class="fa-solid fa-globe"></i> Herkes</span>',
    'admin': '<span class="badge badge-blue"><i class="fa-solid fa-shield"></i> Admin</span>',
    'developer': '<span class="badge badge-purple"><i class="fa-solid fa-lock"></i> Gizli</span>'
  };
  return badges[visibility] || visibility;
}

function getStatusBadge(status) {
  const badges = {
    'ready': '<span class="badge badge-green">Hazır</span>',
    'building': '<span class="badge badge-orange"><i class="fa-solid fa-spinner fa-spin"></i> Derleniyor</span>',
    'failed': '<span class="badge badge-red">Hata</span>',
    'missing': '<span class="badge badge-gray" title="Dosya silinmiş"><i class="fa-solid fa-circle-question"></i> Eksik</span>'
  };
  return badges[status] || status;
}

window.downloadIso = async function(id) {
  const token = localStorage.getItem('auth_token');
  
  try {
    showToast('İndirme başlatılıyor...', 'info');
    
    // Create download link with auth token
    const response = await fetch(`/api/isos/${id}/download`, {
      headers: { 'Authorization': `Bearer ${token}` }
    });
    
    if (!response.ok) {
      const error = await response.json();
      throw new Error(error.error || 'İndirme başarısız');
    }
    
    // Get filename from Content-Disposition header
    const disposition = response.headers.get('Content-Disposition');
    let filename = 'diagnostic-os.iso';
    if (disposition && disposition.includes('filename="')) {
      filename = disposition.split('filename="')[1].split('"')[0];
    }
    
    // Create blob and download
    const blob = await response.blob();
    const url = window.URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    window.URL.revokeObjectURL(url);
    
    showToast('İndirme tamamlandı', 'success');
  } catch (err) {
    console.error('Download error:', err);
    showToast(err.message || 'İndirme hatası', 'error');
  }
}

window.toggleIsoVisibility = async function(id, currentVisibility) {
  const token = localStorage.getItem('auth_token');
  
  const options = ['public', 'admin', 'developer'];
  const currentIndex = options.indexOf(currentVisibility);
  const nextVisibility = options[(currentIndex + 1) % options.length];
  
  // Check permissions
  const user = JSON.parse(localStorage.getItem('user') || '{}');
  if (nextVisibility === 'developer' && user.role !== 'developer') {
    showToast('Sadece developer gizli ISO oluşturabilir', 'error');
    return;
  }
  
  try {
    const res = await fetch(`/api/isos/${id}/visibility`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${token}`
      },
      body: JSON.stringify({ visibility: nextVisibility })
    });
    
    const data = await res.json();
    
    if (data.success) {
      showToast(`Görünürlük değiştirildi: ${nextVisibility}`, 'success');
      loadIsos(); // Refresh list
    } else {
      showToast(data.error || 'Görünürlük değiştirilemedi', 'error');
    }
  } catch (err) {
    console.error('Visibility toggle error:', err);
    showToast('Bağlantı hatası', 'error');
  }
}

window.deleteIso = async function(id) {
  if (!confirm('Bu ISO dosyasını silmek istediğinize emin misiniz? Bu işlem geri alınamaz.')) {
    return;
  }
  
  const token = localStorage.getItem('auth_token');
  
  try {
    const res = await fetch(`/api/isos/${id}`, {
      method: 'DELETE',
      headers: { 'Authorization': `Bearer ${token}` }
    });
    
    const data = await res.json();
    
    if (data.success) {
      showToast('ISO silindi', 'success');
      loadIsos(); // Refresh list
    } else {
      showToast(data.error || 'Silme başarısız', 'error');
    }
  } catch (err) {
    console.error('Delete error:', err);
    showToast('Bağlantı hatası', 'error');
  }
}

function formatBytes(bytes, decimals = 2) {
  if (bytes === 0) return '0 Bytes';
  const k = 1024;
  const dm = decimals < 0 ? 0 : decimals;
  const sizes = ['Bytes', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(dm)) + ' ' + sizes[i];
}

function escapeHtml(text) {
  if (!text) return '';
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

// ── LICENSE MANAGEMENT ──

function generateLicenseKey() {
  const prefix = 'DIAG';
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let key = prefix;
  for (let i = 0; i < 3; i++) {
    key += '-';
    for (let j = 0; j < 6; j++) {
      key += chars.charAt(Math.floor(Math.random() * chars.length));
    }
  }
  document.getElementById('license-key-input').value = key;
}

function toggleLicenseExpiry() {
  const type = document.querySelector('input[name="license-type"]:checked').value;
  const daysGroup = document.getElementById('license-days-group');
  daysGroup.style.display = type === 'timed' ? 'block' : 'none';
}

async function loadLicenseIsoSelect() {
  const token = localStorage.getItem('auth_token');
  const select = document.getElementById('license-iso-select');
  if (!select || !token) return;
  
  try {
    const res = await fetch('/api/isos', { headers: { 'Authorization': `Bearer ${token}` } });
    const isos = await res.json();
    
    select.innerHTML = '<option value="">ISO Seçin...</option>';
    isos.forEach(iso => {
      if (iso.status === 'ready') {
        select.innerHTML += `<option value="${iso.id}">${escapeHtml(iso.display_name)}</option>`;
      }
    });
  } catch (err) {
    console.error('Error loading ISOs:', err);
  }
}

async function loadLicenseTechSelect() {
  const token = localStorage.getItem('auth_token');
  const select = document.getElementById('license-tech-select');
  if (!select || !token) return;
  
  try {
    const res = await fetch('/api/technicians', { headers: { 'Authorization': `Bearer ${token}` } });
    const techs = await res.json();
    
    select.innerHTML = '<option value="">Teknisyen Seçin...</option>';
    techs.forEach(tech => {
      select.innerHTML += `<option value="${tech.id}">${escapeHtml(tech.name)}</option>`;
    });
  } catch (err) {
    console.error('Error loading technicians:', err);
  }
}

async function createLicense() {
  const token = localStorage.getItem('auth_token');
  if (!token) {
    showToast('Oturum gerekli', 'error');
    return;
  }
  
  const key = document.getElementById('license-key-input').value.trim();
  const isoId = document.getElementById('license-iso-select').value;
  const techId = document.getElementById('license-tech-select').value;
  const type = document.querySelector('input[name="license-type"]:checked').value;
  const daysInput = document.getElementById('license-days-input');
  const days = daysInput.value ? parseInt(daysInput.value) : (type === 'timed' ? 30 : null);
  
  if (!key) {
    showToast('Lisans anahtarı gerekli', 'error');
    return;
  }
  
  if (type === 'timed' && (!days || days < 1)) {
    showToast('Geçerli bir süre (gün) girin', 'error');
    return;
  }
  
  const payload = {
    key,
    iso_id: isoId || null,
    technician_id: techId || null,
    expires_days: type === 'timed' ? days : null
  };
  
  try {
    const res = await fetch('/api/usb-keys', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${token}`
      },
      body: JSON.stringify(payload)
    });
    
    const data = await res.json();
    const resultDiv = document.getElementById('license-result');
    
    if (data.success) {
      showToast(data.message || 'Lisans oluşturuldu', 'success');
      resultDiv.innerHTML = `<span style="color:var(--success)"><i class="fa-solid fa-check"></i> ${data.message}</span>`;
      document.getElementById('license-key-input').value = '';
      loadUsbKeys(); // Refresh license list
    } else {
      showToast(data.error || 'Lisans oluşturulamadı', 'error');
      resultDiv.innerHTML = `<span style="color:var(--danger)"><i class="fa-solid fa-triangle-exclamation"></i> ${data.error}</span>`;
    }
  } catch (err) {
    showToast('Bağlantı hatası', 'error');
  }
}

// ── TECHNICIAN MANAGEMENT ──

async function loadTechnicians() {
  const token = localStorage.getItem('auth_token');
  const tbody = document.getElementById('technician-table-body');
  if (!tbody || !token) return;

  try {
    const res = await fetch('/api/technicians', { headers: { 'Authorization': `Bearer ${token}` } });
    const techs = await res.json();

    if (!Array.isArray(techs) || techs.length === 0) {
      tbody.innerHTML = '<tr><td colspan="5" style="text-align:center;color:var(--text-muted);padding:1rem;">Henüz teknisyen yok. <em>Yeni</em> butonuyla ekleyin.</td></tr>';
      return;
    }

    // Eski tech-select dropdown'ını da güncel tut (Lisans formu için)
    refreshTechSelectOptions();

    tbody.innerHTML = techs.map(tech => {
      const licenseCount = tech.usb_keys?.length || 0;
      const userBadge = tech.user
        ? `<span class="badge badge-blue" data-tooltip="Bağlı panel kullanıcısı"><i class="fa-solid fa-user-check"></i> ${escapeHtml(tech.user.username)}</span>`
        : '<span style="color:var(--text-muted);font-size:0.78rem;">— bağlı kullanıcı yok</span>';
      return `
        <tr>
          <td><strong>${escapeHtml(tech.name)}</strong></td>
          <td>${escapeHtml(tech.email)}</td>
          <td>${tech.phone ? escapeHtml(tech.phone) : '<span style="color:var(--text-muted)">-</span>'}</td>
          <td>${userBadge}</td>
          <td>
            <button class="btn btn-sm" onclick='openTechnicianModal(${JSON.stringify(tech).replace(/'/g, "&#39;")})' data-tooltip="Teknisyeni düzenle ve kullanıcı bağlantısını yönet">
              <i class="fa-solid fa-pen"></i>
            </button>
            <button class="btn btn-sm btn-red" onclick="deleteTechnician(${tech.id})" data-tooltip="${licenseCount > 0 ? 'Lisansı olduğu için silinemiyor' : 'Teknisyeni sil'}" ${licenseCount > 0 ? 'disabled' : ''}>
              <i class="fa-solid fa-trash"></i>
            </button>
          </td>
        </tr>
      `;
    }).join('');
  } catch (err) {
    tbody.innerHTML = '<tr><td colspan="5" style="text-align:center;color:var(--danger)">Yüklenirken hata</td></tr>';
  }
}

// ── Teknisyen Modal: ekleme + düzenleme + user link ──
async function fetchUnlinkedUsers(includeId) {
  const token = localStorage.getItem('auth_token');
  try {
    const [usersRes, techRes] = await Promise.all([
      fetch('/api/users', { headers: { 'Authorization': `Bearer ${token}` } }),
      fetch('/api/technicians', { headers: { 'Authorization': `Bearer ${token}` } })
    ]);
    const users = await usersRes.json();
    const techs = await techRes.json();
    const linked = new Set(techs.filter(t => t.user_id && t.id !== includeId).map(t => t.user_id));
    return (Array.isArray(users) ? users : []).filter(u => !linked.has(u.id));
  } catch (e) {
    return [];
  }
}

function buildTechnicianModal() {
  let modal = document.getElementById('technician-modal');
  if (modal) return modal;
  modal = document.createElement('div');
  modal.id = 'technician-modal';
  modal.className = 'modal-backdrop';
  modal.style.cssText = 'display:none;position:fixed;inset:0;background:rgba(0,0,0,0.65);z-index:9999;align-items:center;justify-content:center;padding:1rem;';
  modal.innerHTML = `
    <div class="dashboard-card glass" style="width:100%;max-width:520px;max-height:90vh;overflow:auto;">
      <div class="card-header" style="display:flex;justify-content:space-between;align-items:center;">
        <h3 id="tech-modal-title"><i class="fa-solid fa-users-gear"></i> Teknisyen</h3>
        <button class="btn btn-sm btn-secondary" onclick="closeTechnicianModal()" data-tooltip="Modalı kapat"><i class="fa-solid fa-xmark"></i></button>
      </div>
      <div class="card-body">
        <input type="hidden" id="tech-modal-id" value="">
        <div class="form-group">
          <label>Ad Soyad <span style="color:var(--danger)">*</span></label>
          <input type="text" id="tech-modal-name" class="form-control" placeholder="örn: Ahmet Yılmaz" autocomplete="off">
        </div>
        <div class="form-group">
          <label>E-posta <span style="color:var(--danger)">*</span></label>
          <input type="email" id="tech-modal-email" class="form-control" placeholder="ahmet@firma.com" autocomplete="off">
        </div>
        <div class="form-group">
          <label>Telefon</label>
          <input type="text" id="tech-modal-phone" class="form-control" placeholder="+90 5xx ... (opsiyonel)" autocomplete="off">
        </div>
        <div class="form-group">
          <label><i class="fa-solid fa-link"></i> Bağlı Panel Kullanıcısı</label>
          <select id="tech-modal-user" class="form-control">
            <option value="">— Bağlanmasın —</option>
          </select>
          <small class="form-text" style="color:var(--text-muted);font-size:0.78rem;">
            Bir panel kullanıcısını teknisyene bağlarsanız, o kullanıcı kendi test geçmişini ve atanmış lisanslarını paneldede görebilir.
          </small>
        </div>
        <div style="display:flex;gap:0.5rem;justify-content:flex-end;margin-top:1rem;">
          <button class="btn btn-secondary" onclick="closeTechnicianModal()" data-tooltip="Değişiklikleri kaydetmeden çık"><i class="fa-solid fa-xmark"></i> İptal</button>
          <button class="btn btn-primary" id="tech-modal-save-btn" onclick="submitTechnicianModal()" data-tooltip="Teknisyeni veritabanına kaydet"><i class="fa-solid fa-check"></i> Kaydet</button>
        </div>
      </div>
    </div>`;
  document.body.appendChild(modal);
  modal.addEventListener('click', (e) => { if (e.target === modal) closeTechnicianModal(); });
  return modal;
}

window.openTechnicianModal = async function(tech) {
  const modal = buildTechnicianModal();
  const isEdit = tech && tech.id;
  document.getElementById('tech-modal-title').innerHTML = isEdit
    ? '<i class="fa-solid fa-user-pen"></i> Teknisyen Düzenle'
    : '<i class="fa-solid fa-user-plus"></i> Yeni Teknisyen';
  document.getElementById('tech-modal-id').value = isEdit ? tech.id : '';
  document.getElementById('tech-modal-name').value = isEdit ? tech.name : '';
  document.getElementById('tech-modal-email').value = isEdit ? tech.email : '';
  document.getElementById('tech-modal-phone').value = isEdit ? (tech.phone || '') : '';

  const select = document.getElementById('tech-modal-user');
  select.innerHTML = '<option value="">— Bağlanmasın —</option><option disabled>Yükleniyor...</option>';
  const candidates = await fetchUnlinkedUsers(isEdit ? tech.id : null);
  const currentUserId = isEdit && tech.user_id ? tech.user_id : (isEdit && tech.user ? tech.user.id : null);
  select.innerHTML = '<option value="">— Bağlanmasın —</option>' + candidates.map(u =>
    `<option value="${u.id}" ${u.id === currentUserId ? 'selected' : ''}>${escapeHtml(u.username)} (${escapeHtml(u.role)})</option>`
  ).join('');
  if (currentUserId && !candidates.find(u => u.id === currentUserId) && tech.user) {
    const opt = document.createElement('option');
    opt.value = tech.user.id; opt.textContent = `${tech.user.username} (mevcut bağlantı)`; opt.selected = true;
    select.appendChild(opt);
  }

  modal.style.display = 'flex';
  setTimeout(() => document.getElementById('tech-modal-name').focus(), 50);
};

window.closeTechnicianModal = function() {
  const m = document.getElementById('technician-modal');
  if (m) m.style.display = 'none';
};

window.submitTechnicianModal = async function() {
  const id = document.getElementById('tech-modal-id').value;
  const name = document.getElementById('tech-modal-name').value.trim();
  const email = document.getElementById('tech-modal-email').value.trim();
  const phone = document.getElementById('tech-modal-phone').value.trim();
  const userIdVal = document.getElementById('tech-modal-user').value;
  if (!name || !email) { showToast('Ad ve e-posta zorunlu', 'error'); return; }

  const btn = document.getElementById('tech-modal-save-btn');
  btn.disabled = true; const original = btn.innerHTML;
  btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Kaydediliyor...';

  const token = localStorage.getItem('auth_token');
  const body = { name, email, phone, user_id: userIdVal ? parseInt(userIdVal) : null };
  const url = id ? `/api/technicians/${id}` : '/api/technicians';
  const method = id ? 'PUT' : 'POST';

  try {
    const res = await fetch(url, {
      method,
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
      body: JSON.stringify(body)
    });
    const data = await res.json();
    if (res.ok && data.success) {
      showToast(id ? 'Teknisyen güncellendi' : 'Teknisyen eklendi', 'success');
      closeTechnicianModal();
      loadTechnicians();
      if (typeof loadLicenseTechSelect === 'function') loadLicenseTechSelect();
    } else {
      showToast(data.error || 'Kaydedilemedi', 'error');
    }
  } catch (e) {
    showToast('Bağlantı hatası', 'error');
  } finally {
    btn.disabled = false; btn.innerHTML = original;
  }
};

window.showTechnicianForm = function() { openTechnicianModal(null); };

async function createTechnician(name, email, phone) {
  const token = localStorage.getItem('auth_token');
  if (!token) return;
  
  try {
    const res = await fetch('/api/technicians', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${token}`
      },
      body: JSON.stringify({ name, email, phone })
    });
    
    const data = await res.json();
    if (data.success) {
      showToast('Teknisyen eklendi', 'success');
      loadTechnicians();
      loadLicenseTechSelect(); // Refresh dropdown
    } else {
      showToast(data.error || 'Hata oluştu', 'error');
    }
  } catch (err) {
    showToast('Bağlantı hatası', 'error');
  }
}

let editingTechId = null;

function startEditTechnician(id, name, email, phone) {
  editingTechId = id;
  loadTechnicians(); // Reload with edit mode
}

function cancelEditTechnician() {
  editingTechId = null;
  loadTechnicians();
}

async function saveTechnicianEdit(id) {
  const name = document.getElementById(`edit-tech-name-${id}`).value.trim();
  const email = document.getElementById(`edit-tech-email-${id}`).value.trim();
  const phone = document.getElementById(`edit-tech-phone-${id}`).value.trim();
  
  if (!name || !email) {
    showToast('İsim ve email zorunlu', 'error');
    return;
  }
  
  const token = localStorage.getItem('auth_token');
  if (!token) return;
  
  try {
    const res = await fetch(`/api/technicians/${id}`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${token}`
      },
      body: JSON.stringify({ name, email, phone })
    });
    
    const data = await res.json();
    if (data.success) {
      showToast('Teknisyen güncellendi', 'success');
      editingTechId = null;
      loadTechnicians();
      loadLicenseTechSelect();
    } else {
      showToast(data.error || 'Hata oluştu', 'error');
    }
  } catch (err) {
    showToast('Bağlantı hatası', 'error');
  }
}

async function deleteTechnician(id) {
  if (!confirm('Bu teknisyeni silmek istediğinize emin misiniz?')) return;
  
  const token = localStorage.getItem('auth_token');
  if (!token) return;
  
  try {
    const res = await fetch(`/api/technicians/${id}`, {
      method: 'DELETE',
      headers: { 'Authorization': `Bearer ${token}` }
    });
    
    const data = await res.json();
    if (data.success) {
      showToast('Teknisyen silindi', 'success');
      loadTechnicians();
      loadLicenseTechSelect();
    } else {
      showToast(data.error || 'Silinemedi', 'error');
    }
  } catch (err) {
    showToast('Bağlantı hatası', 'error');
  }
}

// ── LICENSE INLINE EDITING ──

let editingLicenseId = null;

function editLicense(id) {
  editingLicenseId = id;
  loadUsbKeys(); // Reload with edit mode
}

function cancelEditLicense() {
  editingLicenseId = null;
  loadUsbKeys();
}

async function saveLicenseEdit(id) {
  const token = localStorage.getItem('auth_token');
  if (!token) return;
  
  const isoId = document.getElementById(`edit-license-iso-${id}`).value;
  const techId = document.getElementById(`edit-license-tech-${id}`).value;
  
  const payload = {
    iso_id: isoId || null,
    technician_id: techId || null
  };
  
  try {
    const res = await fetch(`/api/usb-keys/${id}`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${token}`
      },
      body: JSON.stringify(payload)
    });
    
    const data = await res.json();
    if (data.success) {
      showToast('Lisans güncellendi', 'success');
      editingLicenseId = null;
      loadUsbKeys(); // Refresh list
    } else {
      showToast(data.error || 'Hata oluştu', 'error');
    }
  } catch (err) {
    showToast('Bağlantı hatası', 'error');
  }
}

// Initialize license management when tab is opened
document.addEventListener('DOMContentLoaded', () => {
  // Load data when license tab is opened
  const licenseTabBtn = document.querySelector('[data-tab="licenses"]');
  if (licenseTabBtn) {
    licenseTabBtn.addEventListener('click', () => {
      loadLicenseIsoSelect();
      loadLicenseTechSelect();
      loadTechnicians();
    });
  }
});

// ─────────────────────────────────────────────────────────────────
// Hardware Compatibility Panel
// ─────────────────────────────────────────────────────────────────
window.loadHwCompatibility = async function() {
  const host = document.getElementById('hw-compat-list');
  if (!host) return;
  const badge = document.getElementById('hw-compat-badge');
  host.innerHTML = 'Yükleniyor...';
  const token = localStorage.getItem('auth_token');
  try {
    const res = await fetch('/api/inventory', { headers: { 'Authorization': `Bearer ${token}` } });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const rows = await res.json();
    if (badge) badge.textContent = rows.length;

    if (!rows.length) {
      host.innerHTML = '<div style="padding:1rem;color:var(--text-muted);">Henüz envanter kaydı yok. Bir sistem Diagnostic OS ile açıldığında otomatik olarak burada görünecek.</div>';
      return;
    }

    host.innerHTML = `
      <div style="overflow-x:auto;">
        <table class="data-table" style="width:100%;">
          <thead>
            <tr>
              <th>HWID</th>
              <th>Hostname</th>
              <th>Toplandı</th>
              <th>Puan</th>
              <th>Özet</th>
              <th>Motor</th>
              <th>Aksiyon</th>
            </tr>
          </thead>
          <tbody>
            ${rows.map(r => renderCompatRow(r)).join('')}
          </tbody>
        </table>
      </div>`;
  } catch (err) {
    host.innerHTML = `<span style="color:var(--danger);">Envanter listesi alınamadı: ${err.message}</span>`;
  }
};

function renderCompatRow(r) {
  const score = r.compat_score ?? '?';
  const color = score === '?' ? 'var(--text-muted)'
              : score >= 80 ? 'var(--success)'
              : score >= 60 ? 'var(--warning)'
              : 'var(--danger)';
  const collected = r.collected_at ? new Date(r.collected_at).toLocaleString('tr-TR') : '-';
  const summary = (r.compat_summary || '').slice(0, 120);
  return `
    <tr>
      <td style="font-family:monospace;font-size:.8rem;">${(r.hwid||'').slice(0,20)}</td>
      <td>${r.hostname || '-'}</td>
      <td>${collected}</td>
      <td><span style="font-weight:700;color:${color};font-size:1.1rem;">${score}/100</span></td>
      <td style="max-width:380px;">${summary}${summary.length >= 120 ? '...' : ''}</td>
      <td style="font-size:.75rem;color:var(--text-muted);">${r.compat_model || '-'}</td>
      <td>
        <button class="btn btn-sm btn-secondary" onclick="showHwCompatDetail(${r.id})">
          <i class="fa-solid fa-eye"></i>
        </button>
        <button class="btn btn-sm btn-primary" onclick="reanalyzeHwCompat(${r.id})" title="AI'a yeniden gönder">
          <i class="fa-solid fa-brain"></i>
        </button>
      </td>
    </tr>`;
}

window.showHwCompatDetail = async function(id) {
  const token = localStorage.getItem('auth_token');
  try {
    const res = await fetch(`/api/inventory/${id}`, { headers: { 'Authorization': `Bearer ${token}` } });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    const issues = Array.isArray(data.compat_issues) ? data.compat_issues : [];

    const modal = document.createElement('div');
    modal.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.7);z-index:9999;display:flex;align-items:center;justify-content:center;padding:2rem;';
    modal.onclick = (e) => { if (e.target === modal) modal.remove(); };

    const cpu = data.raw_data?.cpu?.proc_cpuinfo || {};
    const mem = data.raw_data?.memory?.meminfo || {};
    const dimms = data.raw_data?.memory?.dimms || [];
    const gpus = data.raw_data?.gpu?.sysfs || [];
    const storage = data.raw_data?.storage?.lsblk || [];

    modal.innerHTML = `
      <div style="background:var(--surface);border:1px solid var(--border);border-radius:14px;max-width:1100px;width:100%;max-height:90vh;overflow:auto;padding:1.5rem;">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:1rem;">
          <h2 style="margin:0;">Envanter #${data.id} — ${data.hostname || data.hwid}</h2>
          <button class="btn btn-sm btn-secondary" onclick="this.closest('div[style*=fixed]').remove()">
            <i class="fa-solid fa-times"></i>
          </button>
        </div>

        <div style="display:grid;grid-template-columns:1fr 2fr;gap:1.5rem;">
          <div>
            <h3 style="font-size:1rem;">📦 Donanım Özeti</h3>
            <table style="width:100%;font-size:.85rem;">
              <tr><td style="padding:.25rem 0;color:var(--text-muted);">CPU</td><td>${cpu.model_name || '-'}</td></tr>
              <tr><td style="color:var(--text-muted);">Cores/Threads</td><td>${cpu.cores || '?'} / ${cpu.count || '?'}</td></tr>
              <tr><td style="color:var(--text-muted);">RAM Total</td><td>${mem.MemTotal || '-'}</td></tr>
              <tr><td style="color:var(--text-muted);">DIMM Sayısı</td><td>${dimms.length}</td></tr>
              <tr><td style="color:var(--text-muted);">GPU Sayısı</td><td>${gpus.length}</td></tr>
              <tr><td style="color:var(--text-muted);">Disk Sayısı</td><td>${storage.length}</td></tr>
              <tr><td style="color:var(--text-muted);">HWID</td><td style="font-family:monospace;font-size:.75rem;">${data.hwid}</td></tr>
            </table>

            <h3 style="font-size:1rem;margin-top:1rem;">RAM Modülleri</h3>
            <ul style="font-size:.8rem;padding-left:1rem;">
              ${dimms.map(d => `<li>${d.Size} @ ${d.Speed || '?'} ${d.Manufacturer || ''} ${d['Part Number'] || ''}</li>`).join('') || '<li>-</li>'}
            </ul>

            <h3 style="font-size:1rem;margin-top:1rem;">Diskler</h3>
            <ul style="font-size:.8rem;padding-left:1rem;">
              ${storage.map(s => `<li>${s.name} — ${s.size} ${s.model || ''} (${s.tran || '?'}) ${s.rota ? 'HDD' : 'SSD'}</li>`).join('') || '<li>-</li>'}
            </ul>
          </div>

          <div>
            <h3 style="font-size:1rem;">🤖 AI Uygunluk Analizi</h3>
            <div style="display:flex;gap:1rem;align-items:center;margin-bottom:1rem;">
              <div style="font-size:3rem;font-weight:700;color:${data.compat_score >= 80 ? 'var(--success)' : data.compat_score >= 60 ? 'var(--warning)' : 'var(--danger)'};">
                ${data.compat_score ?? '?'}<span style="font-size:1.2rem;color:var(--text-muted);">/100</span>
              </div>
              <div style="flex:1;">
                <div style="color:var(--text-muted);font-size:.8rem;">Motor: ${data.compat_model || '-'}</div>
                <div style="font-size:.95rem;">${data.compat_summary || 'Özet yok.'}</div>
              </div>
            </div>

            <h4 style="font-size:.95rem;">Bulgular (${issues.length})</h4>
            <div style="max-height:400px;overflow-y:auto;">
              ${issues.map(i => `
                <div style="border-left:3px solid ${i.severity === 'critical' ? 'var(--danger)' : i.severity === 'warning' ? 'var(--warning)' : 'var(--info)'};padding:.5rem .75rem;margin-bottom:.5rem;background:var(--surface-alt);border-radius:0 6px 6px 0;">
                  <div style="display:flex;justify-content:space-between;font-size:.75rem;text-transform:uppercase;color:var(--text-muted);">
                    <span><strong>${i.component}</strong></span>
                    <span>${i.severity}</span>
                  </div>
                  <div style="margin-top:.25rem;">${i.issue}</div>
                  <div style="margin-top:.25rem;font-size:.85rem;color:var(--success);">→ ${i.recommendation}</div>
                </div>
              `).join('') || '<div style="color:var(--text-muted);">Bulgu yok.</div>'}
            </div>

            <div style="margin-top:1rem;display:flex;gap:.5rem;">
              <button class="btn btn-primary" onclick="reanalyzeHwCompat(${data.id}); this.closest('div[style*=fixed]').remove();">
                <i class="fa-solid fa-arrows-rotate"></i> Yeniden Analiz Et
              </button>
            </div>
          </div>
        </div>
      </div>`;
    document.body.appendChild(modal);
  } catch (err) {
    showToast('Detay alınamadı: ' + err.message, 'error');
  }
};

window.reanalyzeHwCompat = async function(id) {
  const token = localStorage.getItem('auth_token');
  showToast('Yeniden analiz başlatıldı...', 'info');
  try {
    const res = await fetch(`/api/inventory/${id}/reanalyze`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${token}` },
    });
    const data = await res.json();
    if (data.success) {
      showToast(`Yeni puan: ${data.compatibility.score}/100`, 'success');
      loadHwCompatibility();
    } else {
      showToast('Yeniden analiz başarısız: ' + (data.error || ''), 'error');
    }
  } catch (err) {
    showToast('Hata: ' + err.message, 'error');
  }
};

// ─────────────────────────────────────────────────────────────────
// Crash Recovery Panel
// ─────────────────────────────────────────────────────────────────
window.loadCrashRecovered = async function() {
  const host = document.getElementById('crash-recovered-list');
  if (!host) return;
  host.innerHTML = 'Yükleniyor...';
  const token = localStorage.getItem('auth_token');
  try {
    const res = await fetch('/api/sessions/crash-recovered', { headers: { 'Authorization': `Bearer ${token}` } });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const rows = await res.json();
    if (!rows.length) {
      host.innerHTML = '<div style="padding:1rem;color:var(--text-muted);">Kurtarılmış crash log yok. Sistemler stabil çalışıyor 👌</div>';
      return;
    }
    host.innerHTML = `
      <div style="overflow-x:auto;">
        <table class="data-table" style="width:100%;">
          <thead>
            <tr>
              <th>Session</th>
              <th>HWID / Node</th>
              <th>Hostname</th>
              <th>Çöküş</th>
              <th>Durum</th>
              <th>AI Analizi</th>
              <th>Aksiyon</th>
            </tr>
          </thead>
          <tbody>${rows.map(r => renderCrashRow(r)).join('')}</tbody>
        </table>
      </div>`;
  } catch (err) {
    host.innerHTML = `<span style="color:var(--danger);">Crash log listesi alınamadı: ${err.message}</span>`;
  }
};

function renderCrashRow(r) {
  const hasAi = r.test_results && r.test_results._ai;
  const aiBadge = hasAi
    ? `<span style="color:var(--success);"><i class="fa-solid fa-check"></i> ${r.test_results._model || 'AI'}</span>`
    : `<span style="color:var(--text-muted);">—</span>`;
  const started = r.started_at ? new Date(r.started_at).toLocaleString('tr-TR') : '-';
  const statusColor = r.status === 'crash_recovered' ? 'var(--warning)' : 'var(--info)';
  return `
    <tr>
      <td><strong>#${r.id}</strong></td>
      <td style="font-family:monospace;font-size:.8rem;">${(r.node_id||'').slice(0,20)}</td>
      <td>${r.hostname || '-'}</td>
      <td style="font-size:.85rem;">${started}</td>
      <td><span style="color:${statusColor};font-weight:600;">${r.status}</span></td>
      <td>${aiBadge}</td>
      <td>
        <button class="btn btn-sm btn-primary" onclick="analyzeCrashSession(${r.id})" title="AI ile yeniden analiz">
          <i class="fa-solid fa-brain"></i> Analiz Et
        </button>
        <button class="btn btn-sm btn-secondary" onclick="showCrashSessionDetail(${r.id})">
          <i class="fa-solid fa-eye"></i>
        </button>
      </td>
    </tr>`;
}

window.analyzeCrashSession = async function(id) {
  const token = localStorage.getItem('auth_token');
  showToast('AI analizi tetiklendi...', 'info');
  try {
    const res = await fetch(`/api/sessions/${id}/analyze`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${token}` },
    });
    const data = await res.json();
    if (!data.success) {
      showToast('Analiz başarısız: ' + (data.error || ''), 'error');
      return;
    }
    showToast(`AI tamamlandı (model=${data.model}, worker=#${data.workerId})`, 'success');
    loadCrashRecovered();
    showCrashSessionDetail(id);
  } catch (err) {
    showToast('Hata: ' + err.message, 'error');
  }
};

window.showCrashSessionDetail = async function(id) {
  const token = localStorage.getItem('auth_token');
  try {
    // Session detayı için crash list'i kullan (mevcut endpoint yeterli)
    const listRes = await fetch('/api/sessions/crash-recovered', { headers: { 'Authorization': `Bearer ${token}` } });
    const rows = await listRes.json();
    const row = rows.find(r => r.id === id);
    if (!row) { showToast('Session bulunamadı', 'error'); return; }

    const ai = row.test_results?._ai;
    const suggestions = ai?.suggestions || [];

    const modal = document.createElement('div');
    modal.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.7);z-index:9999;display:flex;align-items:center;justify-content:center;padding:2rem;';
    modal.onclick = (e) => { if (e.target === modal) modal.remove(); };

    modal.innerHTML = `
      <div style="background:var(--surface);border:1px solid var(--border);border-radius:14px;max-width:900px;width:100%;max-height:90vh;overflow:auto;padding:1.5rem;">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:1rem;">
          <h2 style="margin:0;">Crash Session #${row.id} — ${row.hostname || row.node_id}</h2>
          <button class="btn btn-sm btn-secondary" onclick="this.closest('div[style*=fixed]').remove()">
            <i class="fa-solid fa-times"></i>
          </button>
        </div>

        <div style="display:grid;grid-template-columns:1fr 2fr;gap:1.25rem;">
          <div>
            <h3 style="font-size:1rem;">Bilgiler</h3>
            <table style="width:100%;font-size:.85rem;">
              <tr><td style="color:var(--text-muted);">HWID</td><td style="font-family:monospace;font-size:.75rem;">${(row.node_id||'').slice(0,32)}</td></tr>
              <tr><td style="color:var(--text-muted);">Hostname</td><td>${row.hostname || '-'}</td></tr>
              <tr><td style="color:var(--text-muted);">MAC</td><td>${row.mac_address || '-'}</td></tr>
              <tr><td style="color:var(--text-muted);">Çöküş</td><td>${row.started_at ? new Date(row.started_at).toLocaleString('tr-TR') : '-'}</td></tr>
              <tr><td style="color:var(--text-muted);">Yüklendi</td><td>${row.completed_at ? new Date(row.completed_at).toLocaleString('tr-TR') : '-'}</td></tr>
              <tr><td style="color:var(--text-muted);">Durum</td><td><strong>${row.status}</strong></td></tr>
              <tr><td style="color:var(--text-muted);">AI Modeli</td><td>${row.test_results?._model || '-'}</td></tr>
              <tr><td style="color:var(--text-muted);">Worker</td><td>${row.test_results?._worker != null ? '#' + row.test_results._worker : '-'}</td></tr>
            </table>
          </div>

          <div>
            <h3 style="font-size:1rem;">🤖 AI Analizi</h3>
            ${suggestions.length === 0 ? `
              <div style="color:var(--text-muted);padding:.75rem;background:var(--surface-alt);border-radius:8px;">
                Henüz AI analizi yapılmadı. "Analiz Et" butonuyla başlat.
              </div>` : `
              <div style="max-height:400px;overflow-y:auto;">
                ${suggestions.map(s => `
                  <div style="border-left:3px solid ${s.severity === 'critical' ? 'var(--danger)' : s.severity === 'warning' ? 'var(--warning)' : 'var(--info)'};padding:.5rem .75rem;margin-bottom:.5rem;background:var(--surface-alt);border-radius:0 6px 6px 0;">
                    <div style="display:flex;justify-content:space-between;font-size:.75rem;text-transform:uppercase;color:var(--text-muted);">
                      <strong>${s.title || s.pattern || 'Bulgu'}</strong>
                      <span>${s.severity || 'info'}</span>
                    </div>
                    ${s.description ? `<div style="margin-top:.25rem;">${s.description}</div>` : ''}
                    ${s.recommendation ? `<div style="margin-top:.25rem;font-size:.85rem;color:var(--success);">→ ${s.recommendation}</div>` : ''}
                  </div>
                `).join('')}
              </div>`}

            <div style="margin-top:1rem;">
              <button class="btn btn-primary" onclick="analyzeCrashSession(${row.id}); this.closest('div[style*=fixed]').remove();">
                <i class="fa-solid fa-arrows-rotate"></i> AI ile (Yeniden) Analiz Et
              </button>
            </div>
          </div>
        </div>

        <details style="margin-top:1.25rem;">
          <summary style="cursor:pointer;color:var(--text-muted);">Ham Log (raw)</summary>
          <pre style="max-height:300px;overflow:auto;background:var(--surface-alt);padding:.75rem;border-radius:8px;font-size:.75rem;white-space:pre-wrap;">${(row.log_data || JSON.stringify(row.test_results, null, 2) || '').slice(0, 8000)}</pre>
        </details>
      </div>`;
    document.body.appendChild(modal);
  } catch (err) {
    showToast('Detay alınamadı: ' + err.message, 'error');
  }
};
