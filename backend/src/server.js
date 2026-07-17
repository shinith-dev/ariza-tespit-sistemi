// server.js - Express backend for central diagnostic dashboard
const express = require('express');
const bodyParser = require('body-parser');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const http = require('http');
const { WebSocketServer } = require('ws');
const { exec, spawn } = require('child_process');
const { PrismaClient } = require('@prisma/client');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const multer = require('multer');
const zlib = require('zlib');
const helmet = require('helmet');
const { createGeminiPool } = require('./gemini-pool');
const { createLoginGuard } = require('./security');

// Initialize Gemini multi-key worker pool (env: GEMINI_API_KEY, GEMINI_API_KEY_2..5)
// Model + rate limitler GEMINI_MODEL / GEMINI_RPM / GEMINI_RPD env'leri ile ayarlanır.
const geminiPool = createGeminiPool({ cooldownMs: 60_000 });
console.log(`[gemini-pool] ${geminiPool.stats().workersConfigured} worker hazır (model=${geminiPool.model}).`);
// Bağlantıyı ısıt (soğuk-başlangıç latency'sini düşürür) — bloklamaz.
setTimeout(() => { geminiPool.warmup().catch(() => {}); }, 3000);

// Initialize Prisma Client with a graceful fallback if MySQL is not available
let prisma = null;
try {
  prisma = new PrismaClient();
} catch (e) {
  console.warn("Prisma Client initialization warning (MariaDB may not be ready):", e.message);
}

const app = express();
// Nginx/Cloudflare arkasında gerçek istemci IP'sini X-Forwarded-For'dan al.
app.set('trust proxy', true);

// helmet — güvenlik header'ları. CSP kapalı: CDN (font-awesome/chart.js) ve
// mevcut inline stiller bozulmasın diye. Diğer korumalar (noSniff, frameguard,
// HSTS, referrer-policy vb.) aktif kalır.
app.use(helmet({ contentSecurityPolicy: false, crossOriginEmbedderPolicy: false }));

// CORS — env tabanlı whitelist. ALLOWED_ORIGINS virgülle ayrılmış origin listesi;
// tanımsızsa local default (http://localhost:8000). '*' → tüm origin'lere izin.
// Origin başlığı olmayan istekler (curl, client TUI, same-origin) her zaman geçer.
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || 'http://localhost:8000')
  .split(',').map(s => s.trim()).filter(Boolean);
const corsOptions = {
  origin(origin, cb) {
    if (!origin) return cb(null, true);
    if (ALLOWED_ORIGINS.includes('*') || ALLOWED_ORIGINS.includes(origin)) return cb(null, true);
    return cb(new Error('CORS engellendi: ' + origin));
  },
  credentials: true,
};
app.use(cors(corsOptions));
console.log('[cors] İzinli origin: ' + ALLOWED_ORIGINS.join(', '));
app.use(bodyParser.json({ limit: '200mb' }));
app.use(bodyParser.urlencoded({ extended: true, limit: '200mb' }));

// Login brute-force guard (Redis varsa Redis, yoksa in-memory)
const loginGuard = createLoginGuard();

// İstemci IP'sini normalize et (IPv4-mapped IPv6 önekini at).
function clientIp(req) {
  let ip = (req.ip || req.connection?.remoteAddress || '').toString();
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  return ip || 'unknown';
}

// Güvenlik olaylarını Log tablosuna SECURITY seviyesiyle yaz (bloklamaz).
function securityLog(message, username) {
  console.warn('[SECURITY] ' + message);
  if (prisma) {
    prisma.log.create({ data: { level: 'SECURITY', message, username: username || null } }).catch(() => {});
  }
}

// ── IP Ban Sistemi ───────────────────────────────────────────────────────────
// Banlı IP'ler bellekte cache'lenir, periyodik + mutasyonlarda yenilenir.
let _bannedIpCache = new Map(); // ip -> expires_at (Date|null)
async function refreshBannedIps() {
  if (!prisma) return;
  try {
    const rows = await prisma.bannedIp.findMany();
    const now = Date.now();
    const next = new Map();
    for (const r of rows) {
      const exp = r.expires_at ? new Date(r.expires_at) : null;
      if (exp && exp.getTime() <= now) continue; // süresi dolmuş → yoksay
      next.set(r.ip, exp);
    }
    _bannedIpCache = next;
  } catch (e) {
    // bannedIp tablosu henüz yoksa sessiz geç (db push sonrası dolacak)
  }
}

function isIpBanned(ip) {
  if (!_bannedIpCache.has(ip)) return false;
  const exp = _bannedIpCache.get(ip);
  if (exp && exp.getTime() <= Date.now()) { _bannedIpCache.delete(ip); return false; }
  return true;
}

// Tüm isteklerde banlı IP kontrolü
app.use((req, res, next) => {
  const ip = clientIp(req);
  if (isIpBanned(ip)) {
    securityLog(`Banlı IP erişim denemesi: ${ip} → ${req.method} ${req.path}`);
    return res.status(403).json({ error: 'Erişiminiz engellendi.' });
  }
  next();
});

// Multer — backup upload temp storage
const backupUpload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => {
      const dir = path.join(__dirname, '../data/backups');
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      cb(null, dir);
    },
    filename: (req, file, cb) => cb(null, `upload-${Date.now()}-${file.originalname}`)
  }),
  limits: { fileSize: 500 * 1024 * 1024 } // 500MB
});

// JWT Secret (should be in environment variables in production)
const JWT_SECRET = process.env.JWT_SECRET || 'diagnostic-os-secret-key-2024';

// Data directories (must be defined before routes that use them)
const DATA_DIR = path.join(__dirname, '../data');
const ANALYSIS_DIR = path.join(DATA_DIR, 'analysis');
const ISO_OUTPUT_DIR = path.join(__dirname, '../../output');
const PROJECT_ROOT_DIR = fs.existsSync('/host-project')
  ? '/host-project'
  : path.join(__dirname, '../../');

// Ensure directories exist
[DATA_DIR, ANALYSIS_DIR, ISO_OUTPUT_DIR].forEach(dir => {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
});

// Multer — ISO upload (büyük dosya stream → ISO_OUTPUT_DIR; sadece .iso)
const isoUpload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => {
      if (!fs.existsSync(ISO_OUTPUT_DIR)) fs.mkdirSync(ISO_OUTPUT_DIR, { recursive: true });
      cb(null, ISO_OUTPUT_DIR);
    },
    filename: (req, file, cb) => {
      // Çakışmayı önlemek için orijinal isme zaman damgası ekle, güvenli karakterlere indirge
      const base = path.basename(file.originalname).replace(/[^a-zA-Z0-9._-]/g, '_');
      const safe = base.toLowerCase().endsWith('.iso') ? base : `${base}.iso`;
      cb(null, `${Date.now()}-${safe}`);
    }
  }),
  fileFilter: (req, file, cb) => {
    const ok = /\.iso$/i.test(file.originalname);
    cb(ok ? null : new Error('Sadece .iso dosyaları yüklenebilir'), ok);
  },
  limits: { fileSize: 16 * 1024 * 1024 * 1024 } // 16GB
});

/** Resolve ISO path across docker-compose mounts (/host-project, /output). */
function resolveIsoFilePath(storedPath, filename) {
  const name = filename || (storedPath ? path.basename(storedPath) : null);
  const candidates = [];
  if (storedPath) {
    candidates.push(storedPath);
    if (storedPath.startsWith('output/')) {
      candidates.push(storedPath.replace(/^output\//, '/output/'));
      candidates.push(storedPath.replace(/^output\//, '/host-project/output/'));
    }
    if (storedPath.startsWith('/host-project/output/')) {
      candidates.push(storedPath.replace('/host-project/output/', '/output/'));
    }
    if (storedPath.startsWith('/output/')) {
      candidates.push(storedPath.replace('/output/', '/host-project/output/'));
    }
  }
  if (name) {
    candidates.push(
      `/host-project/output/${name}`,
      `/output/${name}`,
      path.join(ISO_OUTPUT_DIR, name)
    );
  }
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) return candidate;
  }
  return null;
}

/** Prisma ISO rows use BigInt for file_size — safe for res.json(). */
function formatIsoForJson(iso, extra = {}) {
  if (!iso) return iso;
  return {
    ...iso,
    file_size: iso.file_size != null ? iso.file_size.toString() : '0',
    file_size_formatted: formatBytes(iso.file_size),
    ...extra
  };
}

// Authentication Middleware
const authenticateToken = (req, res, next) => {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];

  if (!token) {
    return res.status(401).json({ error: 'Token gerekli' });
  }

  jwt.verify(token, JWT_SECRET, (err, user) => {
    if (err) {
      return res.status(403).json({ error: 'Geçersiz token' });
    }
    req.user = user;
    next();
  });
};

// Admin Authorization Middleware
const requireAdmin = (req, res, next) => {
  if (!req.user) {
    return res.status(401).json({ error: 'Oturum gerekli' });
  }
  
  const allowedRoles = ['admin', 'developer'];
  if (!allowedRoles.includes(req.user.role)) {
    securityLog(`Yetkisiz erişim (admin gerekli): user=${req.user.username} role=${req.user.role} → ${req.method} ${req.path}`, req.user.username);
    return res.status(403).json({ error: 'Bu işlem için admin yetkisi gerekli' });
  }
  
  next();
};

const requireDeveloper = (req, res, next) => {
  if (!req.user) {
    return res.status(401).json({ error: 'Oturum gerekli' });
  }
  if (req.user.role !== 'developer') {
    securityLog(`Yetkisiz erişim (developer gerekli): user=${req.user.username} role=${req.user.role} → ${req.method} ${req.path}`, req.user.username);
    return res.status(403).json({ error: 'Bu işlem sadece developer rolü içindir' });
  }
  next();
};

const requireRole = (...roles) => (req, res, next) => {
  if (!req.user) {
    return res.status(401).json({ error: 'Oturum gerekli' });
  }
  if (!roles.includes(req.user.role)) {
    return res.status(403).json({
      error: `Bu işlem için yetki gerekli: ${roles.join(' veya ')}`,
    });
  }
  next();
};

function validateAssignableRole(callerRole, targetRole) {
  const allowed = ['user', 'admin'];
  if (callerRole === 'developer') allowed.push('developer');
  if (!targetRole || allowed.includes(targetRole)) return null;
  return `Geçersiz rol. İzin verilen: ${allowed.join(', ')}`;
}

// User Action Logging Middleware
const logUserAction = (action) => {
  return (req, res, next) => {
    const user = req.user?.username || 'unknown';
    const timestamp = new Date().toISOString();
    console.log(`[USER ACTION] ${timestamp} | ${user} | ${action} | ${req.method} ${req.path}`);
    // Async DB log — don't block the request
    if (prisma) {
      prisma.log.create({
        data: { level: 'INFO', message: `${action} | ${req.method} ${req.path}`, username: user }
      }).catch(() => { });
    }
    next();
  };
};

// Simple password hashing (no bcrypt dependency needed)
function hashPassword(pw) {
  return crypto.createHash('sha256').update(pw + JWT_SECRET).digest('hex');
}

// ── Lisans Token İmzalama (HMAC-SHA256) ──────────────────────────────────────
// Client offline iken token'ı aynı sır ile doğrular. Format:
//   base64url(payloadJSON) + "." + hmacHex
// Sır: LICENSE_SECRET env (yoksa JWT_SECRET). ISO build sırasında client'a aynı
// değer DIAGNOSTIC_LICENSE_SECRET olarak verilmelidir.
const LICENSE_SECRET = process.env.LICENSE_SECRET || JWT_SECRET;
function b64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function signLicenseToken(payload) {
  const body = b64url(JSON.stringify(payload));
  const sig = crypto.createHmac('sha256', LICENSE_SECRET).update(body).digest('hex');
  return `${body}.${sig}`;
}

// DB şemasını Prisma ile push et (tablolar yoksa oluşturur).
// `prisma migrate deploy` migration klasörü olmadığında patlar; ihtiyaca göre
// db push fallback ediyoruz. Backend container'ında npx + prisma mevcut.
let _schemaPushed = false;
async function ensureSchema() {
  if (_schemaPushed) return true;
  return new Promise((resolve) => {
    const { execFile } = require('child_process');
    // --skip-generate yok: schema değiştiyse Prisma Client da yeniden üretilsin.
    // Generate edilmiş client süreç tarafından require edilmiş durumda olduğu için
    // değişiklikler nodemon restart edene kadar etkili olmayabilir; bu yüzden
    // schema değişimi sonrası `docker compose restart api` çağırılmalıdır.
    const args = ['prisma', 'db', 'push', '--accept-data-loss'];
    console.log('[SCHEMA] npx ' + args.join(' '));
    execFile('npx', args, { cwd: path.join(__dirname, '..'), maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        console.warn('[SCHEMA] db push failed:', err.message);
        if (stderr) console.warn(stderr.toString().slice(0, 800));
        return resolve(false);
      }
      _schemaPushed = true;
      const out = (stdout || '').toString();
      console.log('[SCHEMA] db push ok' + (out.includes('in sync') ? ' (already in sync)' : ''));
      resolve(true);
    });
  });
}

async function seedUsers(attempt = 1) {
  if (!prisma) return;
  try {
    const count = await prisma.user.count();
    if (count === 0) {
      await prisma.user.createMany({
        data: [
          { username: 'admin', email: 'admin@diagnostic-os.local', password_hash: hashPassword('admin'), role: 'admin', status: 'active' },
          { username: 'developer', email: 'dev@diagnostic-os.local', password_hash: hashPassword('developer'), role: 'developer', status: 'active' }
        ]
      });
      console.log('[SEED] Default users created: admin/admin, developer/developer');
    } else {
      console.log('[SEED] Users already exist, skipping seed.');
    }
  } catch (e) {
    const msg = (e && e.message) || '';
    const tableMissing = /does not exist|Unknown table|P2021|P1003/i.test(msg);
    if (tableMissing && attempt <= 3) {
      console.warn('[SEED] Tablolar eksik, prisma db push deneniyor...');
      const ok = await ensureSchema();
      if (ok) return seedUsers(attempt + 1);
    }
    if (attempt <= 10) {
      console.warn(`[SEED] DB not ready yet (attempt ${attempt}/10), retrying in 3s...`);
      setTimeout(() => seedUsers(attempt + 1), 3000);
    } else {
      console.error('[SEED] Failed to seed users after 10 attempts:', e.message);
    }
  }
}

// Authentication Endpoints
app.post('/api/auth/login', async (req, res) => {
  const { username, password } = req.body;
  const ip = clientIp(req);
  if (!username || !password) return res.status(400).json({ error: 'Kullanıcı adı ve şifre gerekli' });

  // Brute-force kilidi kontrolü
  const gate = await loginGuard.check(ip, username);
  if (!gate.allowed) {
    securityLog(`Login rate-limit: ip=${ip} user=${username} retryAfter=${gate.retryAfter}s`, username);
    res.set('Retry-After', String(gate.retryAfter));
    return res.status(429).json({
      error: `Çok fazla başarısız deneme. ${gate.retryAfter} saniye sonra tekrar deneyin.`,
      retryAfter: gate.retryAfter
    });
  }

  // Başarısız girişte sayaç artır + güvenlik logu
  const onFail = async () => {
    const r = await loginGuard.recordFailure(ip, username);
    if (r.lockedNow) securityLog(`Başarısız login kilidi devreye girdi: ip=${ip} user=${username}`, username);
    else securityLog(`Başarısız login: ip=${ip} user=${username} (deneme ${r.userCount})`, username);
  };

  try {
    if (prisma) {
      try {
        const user = await prisma.user.findFirst({ where: { username, status: 'active' } });
        if (user) {
          const valid = user.password_hash
            ? user.password_hash === hashPassword(password)
            : (username === 'admin' && password === 'admin'); // legacy fallback
          if (valid) {
            await loginGuard.recordSuccess(ip, username);
            // Update lastLogin
            await prisma.user.update({ where: { id: user.id }, data: { last_login: new Date() } }).catch(() => { });
            const token = jwt.sign({ id: user.id, username: user.username, role: user.role }, JWT_SECRET, { expiresIn: '24h' });
            return res.json({ token, user: { id: user.id, username: user.username, role: user.role, email: user.email } });
          }
          await onFail();
          return res.status(401).json({ error: 'Kullanıcı adı veya şifre hatalı' });
        }
      } catch (dbErr) {
        console.warn('[AUTH] DB login warning:', dbErr.message);
      }
    }
    // Hardcoded fallback when DB not available
    if (username === 'admin' && password === 'admin') {
      await loginGuard.recordSuccess(ip, username);
      const token = jwt.sign({ username, role: 'admin' }, JWT_SECRET, { expiresIn: '24h' });
      return res.json({ token, user: { username, role: 'admin' } });
    }
    await onFail();
    res.status(401).json({ error: 'Kullanıcı adı veya şifre hatalı' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/auth/me', authenticateToken, (req, res) => {
  res.json({ user: req.user });
});

app.put('/api/auth/change-password', authenticateToken, async (req, res) => {
  const { currentPassword, newPassword } = req.body;
  if (!currentPassword || !newPassword) return res.status(400).json({ error: 'Mevcut ve yeni şifre gerekli' });
  if (newPassword.length < 4) return res.status(400).json({ error: 'Şifre en az 4 karakter olmalı' });
  try {
    if (!prisma) return res.status(500).json({ error: 'Veritabanı bağlantısı yok' });
    const user = await prisma.user.findUnique({ where: { id: req.user.id } });
    if (!user) return res.status(404).json({ error: 'Kullanıcı bulunamadı' });

    // password_hash boşsa legacy admin/developer plain şifrelerini kabul et
    // (eski sürümden yükselen kayıtlar için tek seferlik geçiş)
    const hashed = hashPassword(currentPassword);
    const legacyOk = !user.password_hash && (
      (user.username === 'admin' && currentPassword === 'admin') ||
      (user.username === 'developer' && currentPassword === 'developer')
    );
    const valid = (user.password_hash && user.password_hash === hashed) || legacyOk;
    if (!valid) {
      console.warn(`[change-password] reddedildi: user=${user.username} hashSet=${!!user.password_hash}`);
      return res.status(401).json({ error: 'Mevcut şifre hatalı' });
    }
    await prisma.user.update({
      where: { id: user.id },
      data: { password_hash: hashPassword(newPassword) }
    });
    console.log(`[change-password] ok: user=${user.username}`);
    res.json({ success: true, message: 'Şifre güncellendi' });
  } catch (err) {
    console.error('[change-password] error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// User Management Endpoints
const safeUser = (u) => ({ id: u.id, username: u.username, email: u.email, role: u.role, status: u.status, last_login: u.last_login, created_at: u.created_at });

app.get('/api/users/:id', authenticateToken, async (req, res) => {
  try {
    if (!prisma) return res.status(500).json({ error: 'Database not available' });
    const user = await prisma.user.findUnique({ where: { id: parseInt(req.params.id) } });
    if (!user) return res.status(404).json({ error: 'Kullanıcı bulunamadı' });
    res.json(safeUser(user));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Role rank helper — higher number = more privilege
const ROLE_RANK = { developer: 3, admin: 2, user: 1 };
const rank = (role) => ROLE_RANK[role] || 0;

app.get('/api/users', authenticateToken, logUserAction('LIST_USERS'), async (req, res) => {
  try {
    if (!prisma) return res.json([{ id: 0, username: 'admin', email: 'admin@diagnostic-os.local', role: 'admin', status: 'active', last_login: null }]);
    const users = await prisma.user.findMany({ orderBy: { id: 'asc' } });
    // Hide developer account from non-developer callers
    const callerRole = req.user?.role || 'user';
    const filtered = callerRole === 'developer' ? users : users.filter(u => u.username !== 'developer');
    res.json(filtered.map(safeUser));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/users', authenticateToken, requireAdmin, logUserAction('CREATE_USER'), async (req, res) => {
  try {
    if (!prisma) return res.status(500).json({ error: 'Database not available' });
    const { username, email, role, status, password } = req.body;
    if (!username || !email) return res.status(400).json({ error: 'username ve email zorunlu' });
    const roleErr = validateAssignableRole(req.user?.role, role || 'user');
    if (roleErr) return res.status(403).json({ error: roleErr });
    const exists = await prisma.user.findFirst({ where: { username } });
    if (exists) return res.status(400).json({ error: 'Bu kullanıcı adı zaten mevcut' });
    const data = { username, email, role: role || 'user', status: status || 'active' };
    if (password) data.password_hash = hashPassword(password);
    const user = await prisma.user.create({ data });
    res.json(safeUser(user));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put('/api/users/:id', authenticateToken, requireAdmin, logUserAction('UPDATE_USER'), async (req, res) => {
  try {
    if (!prisma) return res.status(500).json({ error: 'Database not available' });
    const targetId = parseInt(req.params.id);
    const callerRole = req.user?.role || 'user';
    const callerId = req.user?.id;
    const target = await prisma.user.findUnique({ where: { id: targetId } });
    if (!target) return res.status(404).json({ error: 'Kullanıcı bulunamadı' });
    // developer account: only developer themselves can edit, and cannot change their own role
    if (target.username === 'developer' && callerId !== targetId) return res.status(403).json({ error: 'Developer hesabı başkası tarafından düzenlenemez' });
    // Caller must outrank target to edit others
    if (callerId !== targetId && rank(callerRole) <= rank(target.role)) return res.status(403).json({ error: 'Yetersiz yetki: hedef kullanıcı aynı veya daha yüksek roldedir' });
    const { username, email, role, status, password } = req.body;
    const data = {};
    if (username) data.username = username;
    if (email) data.email = email;
    if (status) data.status = status;
    if (password) data.password_hash = hashPassword(password);
    // Only developer can assign developer role; caller cannot set role higher than their own
    if (role) {
      if (rank(role) >= rank(callerRole) && callerRole !== 'developer') return res.status(403).json({ error: 'Kendi rolünüzden yüksek rol atanamaz' });
      // Prevent stripping developer role from developer account
      if (target.username === 'developer' && role !== 'developer') return res.status(403).json({ error: 'Developer rolü değiştirilemez' });
      data.role = role;
    }
    const user = await prisma.user.update({ where: { id: targetId }, data });
    res.json(safeUser(user));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete('/api/users/:id', authenticateToken, requireAdmin, logUserAction('DELETE_USER'), async (req, res) => {
  try {
    if (!prisma) return res.status(500).json({ error: 'Database not available' });
    const targetId = parseInt(req.params.id);
    const callerRole = req.user?.role || 'user';
    const callerId = req.user?.id;
    if (callerId === targetId) return res.status(403).json({ error: 'Kendinizi silemezsiniz' });
    const target = await prisma.user.findUnique({ where: { id: targetId } });
    if (!target) return res.status(404).json({ error: 'Kullanıcı bulunamadı' });
    if (target.username === 'developer') return res.status(403).json({ error: 'Developer hesabı silinemez' });
    // Caller must strictly outrank target
    if (rank(callerRole) <= rank(target.role)) return res.status(403).json({ error: 'Yetersiz yetki: hedef kullanıcı aynı veya daha yüksek roldedir' });
    await prisma.user.delete({ where: { id: targetId } });
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Backup Endpoints
app.post('/api/backup/create', authenticateToken, requireAdmin, logUserAction('CREATE_BACKUP'), async (req, res) => {
  try {
    const { type } = req.body;
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backupDir = path.join(DATA_DIR, 'backups');
    if (!fs.existsSync(backupDir)) fs.mkdirSync(backupDir, { recursive: true });

    let backupFile, backupData;

    if (type === 'database') {
      backupFile = path.join(backupDir, `database-backup-${timestamp}.json.gz`);
      if (!prisma) return res.status(500).json({ error: 'Database not available' });
      try {
        // Backup ALL critical data with gzip compression to prevent bloat
        const [users, technicians, usbKeys, testSessions, inventories, logs, isos] = await Promise.all([
          prisma.user.findMany().then(rows => rows.map(safeUser)),
          prisma.technician.findMany(),
          prisma.usbKey.findMany(),
          prisma.testSession.findMany({ orderBy: { created_at: 'desc' } }),
          prisma.hardwareInventory.findMany({ orderBy: { collected_at: 'desc' } }).catch(() => []),
          prisma.log.findMany({ orderBy: { timestamp: 'desc' } }).catch(() => []),
          prisma.iso.findMany({ orderBy: { created_at: 'desc' } }).catch(() => [])
        ]);
        backupData = {
          version: '2.2',
          timestamp: new Date().toISOString(),
          users,
          technicians,
          usbKeys,
          testSessions,
          hardwareInventories: inventories,
          logs,
          isos
        };
      } catch (dbErr) {
        console.error('Backup DB dump error:', dbErr);
        return res.status(500).json({ error: 'DB dump failed: ' + dbErr.message });
      }
      
      // Write JSON and compress with gzip (handle BigInt fields like Iso.file_size)
      const jsonStr = JSON.stringify(backupData, (k, v) => typeof v === 'bigint' ? v.toString() : v, 2);
      const gzipStream = zlib.createGzip();
      const writeStream = fs.createWriteStream(backupFile);
      
      return new Promise((resolve, reject) => {
        writeStream.on('finish', () => {
          const stats = fs.statSync(backupFile);
          const checksum = writeChecksum(backupFile);
          res.json({
            success: true,
            backupFile: path.basename(backupFile),
            size: stats.size,
            checksum,
            originalSize: Buffer.byteLength(jsonStr),
            compressionRatio: ((1 - stats.size / Buffer.byteLength(jsonStr)) * 100).toFixed(1) + '%',
            counts: {
              users: backupData.users?.length || 0,
              technicians: backupData.technicians?.length || 0,
              usbKeys: backupData.usbKeys?.length || 0,
              testSessions: backupData.testSessions?.length || 0,
              hardwareInventories: backupData.hardwareInventories?.length || 0,
              logs: backupData.logs?.length || 0,
              isos: backupData.isos?.length || 0
            },
            timestamp: new Date().toISOString()
          });
          resolve();
        });
        writeStream.on('error', reject);
        gzipStream.on('error', reject);
        gzipStream.pipe(writeStream);
        gzipStream.end(jsonStr);
      });
    } else {
      return res.status(400).json({ error: 'Geçersiz yedekleme türü (database)' });
    }
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Yedek bütünlük (sha256 checksum) yardımcıları ────────────────────────────
function sha256File(filePath) {
  const buf = fs.readFileSync(filePath);
  return crypto.createHash('sha256').update(buf).digest('hex');
}
function checksumSidecar(filePath) { return filePath + '.sha256'; }
function writeChecksum(filePath) {
  try {
    const sum = sha256File(filePath);
    fs.writeFileSync(checksumSidecar(filePath), sum + '  ' + path.basename(filePath) + '\n', 'utf-8');
    return sum;
  } catch (e) { return null; }
}
function readChecksum(filePath) {
  try {
    const raw = fs.readFileSync(checksumSidecar(filePath), 'utf-8').trim();
    return raw.split(/\s+/)[0] || null;
  } catch (e) { return null; }
}
// 'ok' | 'mismatch' | 'unknown' (sidecar yoksa)
function verifyChecksum(filePath) {
  const expected = readChecksum(filePath);
  if (!expected) return { status: 'unknown', expected: null, actual: null };
  const actual = sha256File(filePath);
  return { status: actual === expected ? 'ok' : 'mismatch', expected, actual };
}

// Read backup file (transparently handles .json or .json.gz)
function readBackupFile(filePath) {
  const buf = fs.readFileSync(filePath);
  // gzip magic bytes 0x1F 0x8B OR file ends with .gz
  const isGz = filePath.endsWith('.gz') || (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b);
  const text = isGz ? zlib.gunzipSync(buf).toString('utf-8') : buf.toString('utf-8');
  return JSON.parse(text);
}

// Shared restore logic (used by both filename-based and upload-based restore)
async function performRestore(backup) {
  if (!backup.version) throw new Error('Geçersiz yedek formatı');
  const restored = {};

  if (backup.technicians?.length) {
    for (const t of backup.technicians) {
      const { id, usb_keys, ...data } = t;
      try { await prisma.technician.upsert({ where: { id: id || 0 }, update: data, create: data }); } catch { }
    }
    restored.technicians = backup.technicians.length;
  }
  if (backup.usbKeys?.length) {
    for (const k of backup.usbKeys) {
      const { id, technician, iso, test_sessions, ...data } = k;
      try { await prisma.usbKey.upsert({ where: { key: data.key }, update: data, create: data }); } catch { }
    }
    restored.usbKeys = backup.usbKeys.length;
  }
  if (backup.users?.length) {
    for (const u of backup.users) {
      if (u.username === 'developer' || u.username === 'admin') continue;
      try {
        await prisma.user.upsert({
          where: { id: u.id || 0 },
          update: { email: u.email, role: u.role, status: u.status },
          create: { username: u.username, email: u.email, role: u.role, status: u.status || 'active' }
        });
      } catch { }
    }
    restored.users = backup.users.length;
  }
  if (backup.testSessions?.length) {
    for (const s of backup.testSessions) {
      const { id, usb_key, ...data } = s;
      try { await prisma.testSession.upsert({ where: { id: id || 0 }, update: data, create: data }); } catch { }
    }
    restored.testSessions = backup.testSessions.length;
  }
  // ISO records (BigInt fields stored as string by backup, convert back)
  if (backup.isos?.length) {
    for (const iso of backup.isos) {
      // Eski yedeklerden gelen kaldırılmış alanları ayıkla (build_log/build_runs vb.)
      const { id, usb_keys, build_log, build_runs, ...rest } = iso;
      const data = { ...rest, file_size: typeof rest.file_size === 'string' ? BigInt(rest.file_size) : rest.file_size };
      try { await prisma.iso.upsert({ where: { filename: data.filename }, update: data, create: data }); } catch (e) { console.warn('[restore] iso skip:', e.message); }
    }
    restored.isos = backup.isos.length;
  }
  // Hardware Inventory
  if (backup.hardwareInventories?.length) {
    for (const inv of backup.hardwareInventories) {
      const { id, ...data } = inv;
      try { await prisma.hardwareInventory.create({ data }); } catch { }
    }
    restored.hardwareInventories = backup.hardwareInventories.length;
  }
  // Logs (audit trail) - skip if model not present
  if (backup.logs?.length && prisma.log) {
    let count = 0;
    for (const lg of backup.logs) {
      const { id, ...data } = lg;
      try { await prisma.log.create({ data }); count++; } catch { }
    }
    restored.logs = count;
  }
  return restored;
}

app.post('/api/backup/restore', authenticateToken, requireAdmin, logUserAction('RESTORE_BACKUP'), async (req, res) => {
  try {
    const { filename } = req.body;
    if (!filename) return res.status(400).json({ error: 'filename gerekli' });
    const backupFile = path.join(DATA_DIR, 'backups', path.basename(filename));
    if (!fs.existsSync(backupFile)) return res.status(404).json({ error: 'Yedek dosyası bulunamadı' });
    if (!prisma) return res.status(500).json({ error: 'Database not available' });

    // Bütünlük doğrulama — checksum uyuşmazsa geri yükleme reddedilir.
    const integrity = verifyChecksum(backupFile);
    if (integrity.status === 'mismatch') {
      securityLog(`Yedek bütünlük hatası (restore reddedildi): ${path.basename(backupFile)}`, req.user.username);
      return res.status(400).json({ error: 'Yedek bütünlük doğrulaması başarısız (sha256 uyuşmuyor). Geri yükleme iptal edildi.', integrity });
    }

    const backup = readBackupFile(backupFile);
    const restored = await performRestore(backup);
    res.json({ success: true, restored, integrity: integrity.status, message: 'Yedek geri yüklendi' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Upload a backup file from local disk and restore it
app.post('/api/backup/upload-restore', authenticateToken, requireAdmin, logUserAction('UPLOAD_RESTORE'), backupUpload.single('backup'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Dosya yüklenmedi' });
  if (!prisma) return res.status(500).json({ error: 'Database not available' });
  try {
    const backup = readBackupFile(req.file.path);
    const restored = await performRestore(backup);
    res.json({ success: true, restored, filename: req.file.filename, message: 'Yedek dosyası yüklendi ve geri yüklendi' });
  } catch (err) {
    res.status(500).json({ error: 'Yedek ayrıştırma hatası: ' + err.message });
  }
});

app.get('/api/backup/list', authenticateToken, requireAdmin, logUserAction('LIST_BACKUPS'), (req, res) => {
  try {
    const backupDir = path.join(DATA_DIR, 'backups');
    if (!fs.existsSync(backupDir)) {
      return res.json([]);
    }

    const backups = fs.readdirSync(backupDir)
      .filter(f => (f.endsWith('.json') || f.endsWith('.json.gz')) && !f.endsWith('.sha256'))
      .map(file => {
        const filePath = path.join(backupDir, file);
        const stats = fs.statSync(filePath);
        const type = file.includes('database') ? 'database' : 'logs';
        const integrity = verifyChecksum(filePath);
        return {
          name: file,
          type,
          size: stats.size,
          created: stats.mtime,
          compressed: file.endsWith('.gz'),
          checksum: integrity.expected,
          integrity: integrity.status // 'ok' | 'mismatch' | 'unknown'
        };
      })
      .sort((a, b) => b.created - a.created);

    res.json(backups);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/backup/download/:filename', (req, res) => {
  try {
    // Support both Bearer header and ?token= query param (for direct <a href> downloads)
    const token = (req.headers['authorization']?.split(' ')[1]) || req.query.token;
    if (!token) return res.status(401).json({ error: 'Token gerekli' });
    jwt.verify(token, JWT_SECRET, (err) => {
      if (err) return res.status(403).json({ error: 'Geçersiz token' });
      const safeFilename = path.basename(req.params.filename);
      const backupFile = path.join(DATA_DIR, 'backups', safeFilename);
      if (!fs.existsSync(backupFile)) return res.status(404).json({ error: 'Yedek dosyası bulunamadı' });
      res.download(backupFile, safeFilename);
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/backup/:filename', authenticateToken, requireAdmin, logUserAction('DELETE_BACKUP'), (req, res) => {
  try {
    const { filename } = req.params;
    const backupFile = path.join(DATA_DIR, 'backups', path.basename(filename));

    if (!fs.existsSync(backupFile)) {
      return res.status(404).json({ error: 'Yedek dosyası bulunamadı' });
    }

    fs.unlinkSync(backupFile);
    // checksum sidecar varsa onu da temizle
    try { fs.unlinkSync(checksumSidecar(backupFile)); } catch {}
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

const server = http.createServer(app);

// Telemetry WebSocket — `noServer: true` modda çalışır; aşağıdaki upgrade
// router'ı path'e göre yönlendirir.
const wss = new WebSocketServer({ noServer: true });

// In-Memory Data Store (Fallback & Active Monitoring)
let activeNodes = [];

// Upgrade router — sadece telemetry path'i kabul edilir.
server.on('upgrade', (req, socket, head) => {
  let pathname = '/';
  try {
    pathname = new URL(req.url, `http://${req.headers.host || 'localhost'}`).pathname;
  } catch {}

  if (pathname === '/ws/telemetry') {
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  } else {
    socket.destroy();
  }
});

// WebSocket connection for real-time log streaming
wss.on('connection', (ws) => {
  console.log('Client connected to WebSocket.');

  // Send current active nodes immediately
  ws.send(JSON.stringify({
    type: "ACTIVE_NODES_UPDATE",
    nodes: activeNodes
  }));

  // Handle incoming telemetry from USB clients
  ws.on('message', (data) => {
    try {
      const message = JSON.parse(data);

      if (message.type === "TELEMETRY") {
        // Update or add node
        const existingIndex = activeNodes.findIndex(n => n.id === message.nodeId);
        const nodeData = {
          id: message.nodeId,
          hostname: message.hostname,
          ip: message.ip,
          mac: message.mac,
          status: message.status,
          progress: message.progress,
          currentTest: message.currentTest,
          sensorData: message.sensor_data,
          lastSeen: new Date().toISOString()
        };

        if (existingIndex >= 0) {
          activeNodes[existingIndex] = nodeData;
        } else {
          activeNodes.push(nodeData);
        }

        // Broadcast to all dashboard clients
        wss.clients.forEach(client => {
          if (client.readyState === 1) {
            client.send(JSON.stringify({
              type: "ACTIVE_NODES_UPDATE",
              nodes: activeNodes
            }));
          }
        });
      }

      if (message.type === "HEARTBEAT") {
        // Update last seen timestamp
        const node = activeNodes.find(n => n.id === message.nodeId);
        if (node) {
          node.lastSeen = new Date().toISOString();
        }
      }
    } catch (e) {
      console.error("WebSocket message error:", e);
    }
  });

  ws.on('close', () => {
    console.log('WebSocket client disconnected');
  });
});

// ---------------- CENTRAL DIAGNOSTIC API ENDPOINTS ----------------

// 1. Get Live Overview Stats
app.get('/api/stats', authenticateToken, async (req, res) => {
  try {
    let completedCount = 0;
    let licenseCount = 0;
    let technicianCount = 0;
    let activeLicenses = 0;

    // Try counting from database if available
    if (prisma) {
      try {
        completedCount = await prisma.testSession.count();
        licenseCount = await prisma.usbKey.count();
        technicianCount = await prisma.technician.count();
        activeLicenses = await prisma.usbKey.count({ where: { is_active: true } });
      } catch (dbErr) {
        console.warn("DB Stats query warning:", dbErr.message);
      }
    }

    const faultyCount = activeNodes.filter(n => n.status === "Failure").length;

    res.json({
      activeNodesCount: activeNodes.length,
      completedTests: completedCount,
      faultySystems: faultyCount,
      licenseCount: licenseCount,
      technicianCount: technicianCount,
      activeLicenses: activeLicenses
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Technician Performance Data
app.get('/api/stats/technician-performance', authenticateToken, async (req, res) => {
  try {
    const { startDate, endDate, technicianId } = req.query;

    if (prisma) {
      try {
        // Set date range (default to today)
        const today = new Date();
        today.setHours(0, 0, 0, 0);

        const start = startDate ? new Date(startDate) : today;
        const end = endDate ? new Date(endDate) : new Date();
        end.setHours(23, 59, 59, 999);

        // Get technicians (filter by technicianId if provided)
        const technicianFilter = technicianId ? { id: parseInt(technicianId) } : {};
        const technicians = await prisma.technician.findMany({
          where: technicianFilter,
          include: {
            usb_keys: true
          }
        });

        // Get test sessions for date range
        const sessions = await prisma.testSession.findMany({
          where: {
            created_at: {
              gte: start,
              lte: end
            }
          },
          orderBy: { created_at: 'desc' }
        });

        // Calculate performance per technician
        const performance = technicians.map(tech => {
          const techSessions = sessions.filter(session => {
            if (session.usb_key_id) {
              return tech.usb_keys.some(key => key.id === session.usb_key_id);
            }
            return tech.usb_keys.some(key => session.node_id === key.key);
          });

          const completed = techSessions.filter(s => s.status === 'completed').length;
          const failed = techSessions.filter(s => s.status === 'failed').length;
          const running = techSessions.filter(s => s.status === 'running' || s.status === 'in_progress').length;
          const total = techSessions.length;
          const rate = total > 0 ? Math.round((completed / total) * 100) : 0;

          return {
            id: tech.id,
            name: tech.name,
            completed,
            failed,
            running,
            total,
            successRate: rate,
            systems: techSessions.map(s => ({
              systemName: s.hostname || 'Bilinmeyen',
              macAddress: s.mac_address || '',
              status: s.status,
              completedAt: s.created_at
            }))
          };
        })
          // Sort by total desc (most active first)
          .sort((a, b) => b.total - a.total);

        res.json(performance);
      } catch (dbErr) {
        res.status(500).json({ error: dbErr.message });
      }
    } else {
      res.json([]);
    }
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 2. Get List of Active Nodes
app.get('/api/nodes', authenticateToken, async (req, res) => {
  try {
    // Combine in-memory active nodes with database sessions
    let dbNodes = [];
    if (prisma) {
      try {
        const sessions = await prisma.testSession.findMany({
          where: { completed_at: null },
          include: { usb_key: { include: { technician: true } } },
          orderBy: { started_at: 'desc' },
          take: 50
        });

        dbNodes = sessions.map(session => {
          const startedAt = new Date(session.started_at);
          const now = new Date();
          const activeHours = ((now - startedAt) / (1000 * 60 * 60)).toFixed(1);

          return {
            id: session.id.toString(),
            nodeId: session.usb_key?.key || session.node_id || 'N/A',
            hostname: session.hostname || 'Bilinmeyen',
            mac: session.mac_address || null,
            ip: session.ip_address || null,
            usbKey: session.usb_key?.key || null,
            technician: session.usb_key?.technician?.name || null,
            technicianName: session.usb_key?.technician?.name || null,
            currentTest: session.current_test || session.status || '—',
            status: session.status,
            progress: session.status === 'completed' ? 100 : (session.progress || 50),
            started_at: session.started_at,
            active_hours: activeHours,
            last_seen: session.started_at
          };
        });
      } catch (dbErr) {
        console.warn("DB Nodes query warning:", dbErr.message);
      }
    }

    // Merge with in-memory active nodes (real-time)
    const allNodes = [...activeNodes];

    // Add database nodes that aren't in activeNodes
    dbNodes.forEach(dbNode => {
      if (!allNodes.find(n => n.id === dbNode.id)) {
        allNodes.push(dbNode);
      }
    });

    // Add active hours to in-memory nodes
    allNodes.forEach(node => {
      if (!node.active_hours && node.lastSeen) {
        const lastSeen = new Date(node.lastSeen);
        const now = new Date();
        node.active_hours = ((now - lastSeen) / (1000 * 60 * 60)).toFixed(1);
      }
    });

    res.json(allNodes);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 2.1 Start Test on Remote Node
app.post('/api/nodes/start-test', authenticateToken, async (req, res) => {
  const { nodeId, testType } = req.body;

  try {
    // Send test start command via WebSocket
    const command = {
      type: "START_TEST",
      nodeId: nodeId,
      testType: testType || "all",
      timestamp: new Date().toISOString()
    };

    // Broadcast to all clients (the target USB will receive it)
    wss.clients.forEach(client => {
      if (client.readyState === 1) {
        client.send(JSON.stringify(command));
      }
    });

    res.json({ success: true, message: "Test başlatma komutu gönderildi." });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 3. Upload Test Log from a Node (ISO Client submits here)
app.post('/api/jobs/upload', async (req, res) => {
  const { nodeId, hardwareInfo, testResults, aiAnalysis } = req.body;
  const jobId = `JOB-${Date.now()}`;

  const jobRecord = {
    jobId,
    nodeId: nodeId || "Bilinmeyen Cihaz",
    timestamp: new Date().toISOString(),
    hardwareInfo: hardwareInfo || {},
    testResults: testResults || {},
    aiAnalysis: aiAnalysis || { suggestions: [{ recommendation: "Ham log yüklendi. Yapay Zeka analizini tetikleyin." }] }
  };

  try {
    const filePath = path.join(ANALYSIS_DIR, `${jobId}.json`);
    fs.writeFileSync(filePath, JSON.stringify(jobRecord, null, 2), 'utf-8');

    // Save simple log to MySQL if database works
    if (prisma) {
      try {
        // Find or create default license (UsbKey)
        let license = await prisma.usbKey.findFirst({ where: { is_active: true } });
        if (!license) {
          license = await prisma.usbKey.create({
            data: { key: "FREE-TRIAL-KEY", is_active: true }
          });
        }
        await prisma.log.create({
          data: {
            usb_key_id: license?.id || null,
            level: "INFO",
            message: `Arıza Test Tamamlandı: ${jobId} (Cihaz: ${nodeId})`
          }
        });
      } catch (dbErr) {
        console.warn("DB Log save warning (skipping DB write):", dbErr.message);
      }
    }

    res.json({ success: true, jobId, message: "Test sonuçları başarıyla kaydedildi." });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 4. Get List of All Test Reports
app.get('/api/jobs', authenticateToken, (req, res) => {
  try {
    const files = fs.readdirSync(ANALYSIS_DIR);
    const jobs = files
      .filter(f => f.endsWith('.json'))
      .map(f => {
        try {
          const content = fs.readFileSync(path.join(ANALYSIS_DIR, f), 'utf-8');
          const data = JSON.parse(content);
          return {
            jobId: data.jobId,
            nodeId: data.nodeId,
            timestamp: data.timestamp,
            hasFault: JSON.stringify(data).toLowerCase().includes("hata") || JSON.stringify(data).toLowerCase().includes("fail")
          };
        } catch (e) {
          return null;
        }
      })
      .filter(Boolean);

    res.json(jobs);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 5. Get Detailed Test Report by Job ID
app.get('/api/jobs/:id', authenticateToken, (req, res) => {
  const { id } = req.params;
  const filePath = path.join(ANALYSIS_DIR, `${id}.json`);
  if (!fs.existsSync(filePath)) {
    return res.status(404).json({ error: "Rapor bulunamadı." });
  }
  try {
    const data = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 6. Run AI Analysis on Raw JSON Upload
app.post('/api/ai/analyze-raw', async (req, res) => {
  // İki formatı da destekle:
  //   Eski: { testResults: {...} }
  //   Yeni: { hwid, test_id, results: {...}, hostname?, mac_address? }
  const body = req.body || {};
  const testResults = body.testResults || body.results;
  const hwid = (body.hwid || '').trim() || null;
  const test_id = (body.test_id || '').trim() || null;
  const hostname = body.hostname || null;
  const mac_address = body.mac_address || null;
  if (!testResults) return res.status(400).json({ error: 'Analiz edilecek test sonucu eksik.' });

  // Hangi USB key'e ait? (varsa)
  let usbKeyId = null;
  if (prisma && hwid) {
    try {
      const k = await prisma.usbKey.findFirst({ where: { hwid } });
      usbKeyId = k?.id ?? null;
    } catch {}
  }

  // TestSession oluştur (test başlangıcı kaydı)
  let session = null;
  if (prisma && (hwid || test_id)) {
    try {
      session = await prisma.testSession.create({
        data: {
          usb_key_id: usbKeyId,
          node_id: hwid,
          mac_address,
          hostname: hostname || hwid || 'unknown',
          status: 'analyzing',
          progress: 100,
          log_data: typeof testResults === 'string' ? testResults.slice(0, 65000) : JSON.stringify(testResults).slice(0, 65000),
          test_results: typeof testResults === 'object' ? testResults : null,
          completed_at: new Date(),
        },
      });
    } catch (e) {
      console.warn('[ai/analyze-raw] TestSession kayıt hatası:', e.message);
    }
  }

  // --- Try Gemini API first (multi-key worker pool) ---
  if (!geminiPool.isEmpty()) {
    try {
      const prompt = `Sen, veri merkezlerinde ve son kullanıcı sistemlerinde donanım teşhisi (hardware diagnostics) ve kernel seviyesinde hata analizi yapan uzman bir yapay zekasın. Sana gönderilen karmaşık ve yüksek detaylı Linux tabanlı JSON test verilerini inceleyerek Türkçe bir NOKTA-ATIŞI rapor üretmelisin.

🎯 NOKTA-ATIŞI ZORUNLULUĞU (En Önemli Kural):
"CPU'da sorun var" gibi GENEL ifadeler ASLA kullanma. Bunun yerine:
  - RAM hatası varsa → DIMM slot adı (ör. "DIMM_A1", "ChannelB-Slot2"), bank, rank, manufacturer + part_no
  - CPU çekirdek hatası varsa → core ID (ör. "Core 4 (CPU4)"), L1/L2/L3 cache seviyesi
  - PCIe arızası varsa → PCI bus:device.function (ör. "01:00.0"), lane sayısı + speed (ör. "x16 Gen4 → x4 Gen2 düşmüş")
  - PSU dalgalanması varsa → rail adı (ör. "+12V_CPU", "+3.3V_PCH"), ölçüm değeri + ATX spec sapması (%)
  - NVMe arızası varsa → namespace ID, controller serial, smart attribute (ör. "Media_Wearout: 5%", "Reallocated_Sector: 47")
  - SATA arızası varsa → port numarası (ör. "ata2.00"), model + serial
  - Termal sorun varsa → hwmon path (ör. "/sys/class/hwmon/hwmon2/temp1"), zone adı, ölçüm + tjmax
  - Fan arızası varsa → fan no + RPM + beklenen aralık

📋 Analiz ve Güvenlik Kuralları (Hata Payı Sıfır Olmalıdır):
1. YALNIZCA net olarak donanımsal arıza flag'i taşıyan (Örn: "status": "FAILING", "mca_error_detected": true), kritik eşik değerleri aşan (Örn: CPU/GPU sıcaklığı >90°C, paket kaybı >%1, PCIe hattı sinyal kaybı) veya loglarda açıkça çökmüş/kilitlenmiş (MCE, WHEA, SIGILL, kernel panic, IPI stall) bileşenleri raporla.
2. Durumu "HEALTHY", "SUCCESS", "OPERATIONAL", "ONLINE" olan veya arıza sayacı sıfır ("0") olan kararlı bileşenleri KESİNLİKLE pas geç. Sırf veri tablosunda adı veya telemetrisi var diye sağlıklı donanımlara "uydurma" veya "önleyici" arıza uyarısı açma (Örn: Değerler normalken durup dururken macun yenile, kablo değiştir deme). İSTİSNA: Eğer bir bileşenin genel statüsü "HEALTHY" olsa bile, alt telemetrisinde "hotspot" veya "junction" sıcaklığı 100°C ve üzerindeyse, ya da voltaj değerlerinde bariz bir aşırılık varsa bu pas geçme kuralını esnet ve sadece o kritik alt parametreyi raporla.
3. SİLİKON VE DONANIM GÜVENLİĞİ: İşlemci voltaj sıçramalarında veya aşırı akım durumlarında, işlemciyi fiziksel yanmaya karşı koruyan emniyet mekanizmalarını (Intel IA_CEP, AMD PROCHOT vb.) KESİNLİKLE "kapatın / devre dışı bırakın" şeklinde tehlikeli tavsiyeler verme. Bunun yerine voltaj ofseti (undervolt), Load Line Calibration (LLC) düzenlemesi veya fabrika ayarlarına (Baseline/Default) dönme adımları sun.
4. MANTIKSAL VE FİZİKSEL LİMİTLER: Donanımların fiziksel ve mimari yapılarını çapraz kontrol et. Örneğin, Micro-ATX veya Mini-ITX gibi anakart modellerinin (H610M, B650I vb.) fiziksel olarak sadece tek bir PCIe x16 slotuna sahip olduğunu bil ve kullanıcıya "kartı başka bir yuvaya takın" gibi imkansız çözümler üretme (temizlik, tam oturma ve riser kablo kontrolü öner). 
5. SMBIOS VE VERİ ÇELİŞKİSİ: Eğer anakart model ismi (Örn: D4 takılı anakart) ile RAM mimarisi (Örn: DDR5) gibi fiziksel olarak bir araya gelemeyecek iki donanım aynı anda okunuyorsa, bunu doğrudan "fiziksel uyuşmazlık" yerine "hatalı/modlu BIOS kaynaklı SMBIOS tablosu haritalandırma bug'ı" veya "yazılımsal raporlama çelişkisi" olarak ele al ve kullanıcıya fiziksel etiket kontrolü ile temiz firmware kurulumu öner.
6. Yanıtta kesinlikle regex kalıpları, kod parçacıkları, ham script çıktıları veya teknik fonksiyon isimleri gösterme. Sistem yöneticisine veya son kullanıcıya hitap eden net, somut ve doğrudan uygulanabilir adımlar yaz.

Test Verisi:
${JSON.stringify(testResults, null, 2).substring(0, 10000)}

Yanıtta SADECE aşağıdaki JSON formatını döndür. Başka hiçbir açıklama, markdown işareti (json gibi) veya metin ekleme, direkt JSON objesini başlat:
{
  "suggestions":[
    {
      "title":"Sorun Başlığı (kısa, nokta atışı)",
      "severity":"critical | warning | info",
      "component":"RAM | CPU | GPU | DISK | NVMe | PSU | MB | FAN | NET | THERMAL | OTHER",
      "location":{
        "label":"İnsan-okur konum (ör. 'DIMM_A1 — Channel A, Slot 1')",
        "dimm_slot":null,
        "cpu_core":null,
        "pci_bdf":null,
        "pcie_lane":null,
        "psu_rail":null,
        "nvme_namespace":null,
        "sata_port":null,
        "hwmon_path":null
      },
      "evidence":["Log/metrik kanıtı 1 (ör. 'mcelog: bank=4 addr=0x1A2B...')","..."],
      "description":"Sorunun teknik nedeni (Türkçe, kısa)",
      "recommendation":"Somut, güvenli ve uygulanabilir adımlar (Türkçe)"
    }
  ]
}
Lokasyon alanı bilinmeyen alt-alanları null bırak — UYDURMA. label alanı her zaman dolu olmalı.`;

      const result = await geminiPool.generate(prompt);
      const rawText = result.text || '';
      const parsed = parseJsonLoose(rawText);
      if (parsed && Array.isArray(parsed.suggestions) && parsed.suggestions.length > 0) {
        // Audit log — Gemini analiz başarılı, hangi worker kullanıldı
        if (prisma) {
          const user = req.user?.username || 'anonymous';
          prisma.log.create({
            data: {
              level: 'INFO',
              message: `AI_ANALYZE_OK | source=gemini | model=${result.model} | worker=#${result.workerId} | suggestions=${parsed.suggestions.length}`,
              username: user,
            }
          }).catch(() => {});
        }
        if (prisma && session) {
          prisma.testSession.update({
            where: { id: session.id },
            data: { status: 'completed', test_results: { ...testResults, _ai: parsed, _source: 'gemini', _model: result.model, _worker: result.workerId } },
          }).catch(() => {});
        }
        return res.json({
          success: true,
          source: 'gemini',
          model: result.model,
          workerId: result.workerId,
          session_id: session?.id ?? null,
          analysis: parsed,
        });
      }
      // Parse başarısız veya boş öneri — fallback'e düş, logla
      if (prisma) {
        prisma.log.create({
          data: {
            level: 'WARN',
            message: `AI_ANALYZE_PARSE_FAIL | worker=#${result.workerId} | rawLen=${rawText.length}`,
            username: req.user?.username || 'anonymous',
          }
        }).catch(() => {});
      }
    } catch (geminiErr) {
      console.warn('[AI] Gemini pool failed, using JS fallback:', geminiErr.message);
      if (prisma) {
        prisma.log.create({
          data: {
            level: 'WARN',
            message: `AI_ANALYZE_POOL_FAIL | err=${(geminiErr.message || '').slice(0, 120)}${geminiErr.rpdExhausted ? ' | rpd_exhausted=true' : ''}`,
            username: req.user?.username || 'anonymous',
          }
        }).catch(() => {});
      }
    }
  } else {
    console.warn('[AI] No GEMINI_API_KEY configured — using JS fallback');
  }

  // --- JavaScript Fallback (clean human-readable output, no regex strings exposed) ---
  const blob = JSON.stringify(testResults);
  const suggestions = [];

  const RULES = [
    {
      test: () => {
        // CPU Çökme, Kararsızlık veya Donanımsal MCE Log Kontrolleri
        const hasCpuCrash = /WHEA_ERROR|machine.{0,5}check|MCE\b|HARDWARE_FAILURE|throttling_imminent|HUNG_ON_INSTRUCTION|SIGILL|SIGBUS/i.test(blob);
        const alarmTriggered = /"mca_error_detected"\s*:\s*true|"microcode_instability_flag"\s*:\s*true/i.test(blob);
        const voltageLockout = /ia_cep_status.*LOCKOUT|TRIGGERED/i.test(blob);

        // Sinsi SOC Voltaj Patlaması: AMD için 1.30V üzeri tehlikelidir, logdaki 1.42V'u avlarız
        const highSocVoltage = /"soc_voltage_v"\s*:\s*(1\.[3-9]\d+|[2-9]\.\d+)/i.test(blob);

        return hasCpuCrash || alarmTriggered || voltageLockout || highSocVoltage;
      },
      title: 'İşlemci (CPU) Donanım Hatası & Voltaj Kararsızlığı',
      severity: 'critical',
      description: 'CPU\'da Machine Check Exception (MCE), kritik veri yolu senkronizasyon kaybı, tehlikeli SOC voltaj sıçraması veya matematiksel yük altında çekirdek çökmesi (SIGILL/SIGBUS) tespit edildi.',
      recommendation: 'BIOS/UEFI sürümünü derhal güncelleyerek üreticinin yayınladığı en kararlı mikro kod yamalarını uygulayın. BIOS ayarlarından Intel için Baseline Profile, AMD için AMD Eco Mode veya varsayılan kararlı limitleri etkinleştirin. İşlemciyi kalıcı silikon hasarından koruyan koruma mekanizmalarını (IA_CEP / PROCHOT) KESİNLİKLE kapatmayın! Voltaj kararlılığı için gerekirse güvenli sınırlarda negatif voltaj ofseti (undervolt) uygulayın.'
    },
    {
      test: () => {
        // RAM Tarafındaki Gerçek Donanımsal Hücre Hataları ve Yazılımsal Çökmeler
        const hasParityError = /"parity_error"\s*:\s*true/i.test(blob);
        const hasFailures = /"failures"\s*:\s*\[\s*\{|FAILED_WITH_SIGSEGV/i.test(blob);
        const hasBitFlip = /bit_flip|data.*mismatch|expected.*got/i.test(blob);
        const uncorrectable = /"ue_count"\s*:\s*[1-9]\d*|ECC_HARDWARE_FAILURE/i.test(blob);

        return hasParityError || hasFailures || hasBitFlip || uncorrectable;
      },
      title: 'RAM Bellek Hücresi / Donanımsal ECC Arızası',
      severity: 'critical',
      description: 'Bellek teşhis testlerinde (memtester) segmentasyon hatası (SIGSEGV), veri doğrulama uyuşmazlığı veya Linux EDAC katmanında düzeltilemeyen donanımsal ECC (UE) hatası tespit edildi.',
      recommendation: 'Sistemde donanımsal RAM arızası mevcut olabilir. XMP/EXPO profillerini tamamen devre dışı bırakıp bellekleri temel JEDEC frekansına çekin. Bellek modüllerini tek tek sökerek farklı slotlarda test edin. Arıza devam ederse donanımsal hasar alan bellek modülünü doğrudan yenisiyle değiştirin.'
    },
    {
      test: () => {
        // GPU Arızaları, Sinyal Kayıpları ve Aşırı Sıcak Hotspot Noktaları
        const hasGpuError = /vram_error|gpu_failure|rendering_loss|pcie.*DEGRADED|link_state.*DEGRADED/i.test(blob);
        const uncorrectableAer = /"uncorrectable"\s*:\s*[1-9]/i.test(blob);

        // Sinsi Hotspot Termal Yakalama: Hotspot sıcaklığı 100°C ile 199°C arasındaysa yakala (Bizim logdaki 104'ü avlar)
        const extremeHotspot = /"hotspot"\s*:\s*(10[0-9]|1[1-9]\d)\b/i.test(blob);

        return hasGpuError || uncorrectableAer || extremeHotspot;
      },
      title: 'Grafik Kartı (GPU) / PCIe Sinyal ve Termal Sorunu',
      severity: 'critical',
      description: 'Ekran kartında bağlantı sinyal kaybı (PCIe link degradation), donanımsal AER veri yolu hatası veya kritik seviyede yüksek GPU Hotspot sıcaklığı (>100°C) tespit edildi.',
      recommendation: 'Kullanılan anakart mimarisine dikkat edin (Eğer Mini-ITX veya Micro-ATX gibi tek slotlu bir kart ise yuvayı değiştirmeyi denemeyin). Sistemi kapatıp güç kablosunu çekin, GPU\'yu söküp altın pinlerini temizleyin ve slota tam oturduğundan emin olun. Eğer dikey montaj (riser) kablosu kullanılıyorsa kabloyu aradan çıkarıp doğrudan bağlayın. Aşırı Hotspot sıcaklığı varsa GPU termal macununu ve termal pedlerini yenileyin.'
    },
    {
      test: () => {
        // Disk S.M.A.R.T. Sağlık Kontrolü (0x00 yani sağlıklı durumu kesinlikle pas geçer)
        return /smartctl_status.*FAILING|sector.*warning|"critical_warning"\s*:\s*"0x0[1-9A-F]|"reallocated_sectors.*[1-9]|"media_errors"\s*:\s*[1-9]/i.test(blob);
      },
      title: 'Depolama Aygıtı (S.M.A.R.T.) Arıza Alarımı',
      severity: 'critical',
      description: 'Sektör bozulması, donanımsal medya hatası veya kritik S.M.A.R.T. sağlık uyarısı tespit edildi.',
      recommendation: 'Diskinizin ömrü tükeniyor veya fiziksel yüzey hasarı var. Verilerinizi ACİLEN başka bir güvenli sürücüye yedekleyin. Sürücünün firmware sürümünü güncelleyin ve en kısa sürede diski yenisiyle değiştirin.'
    },
    {
      test: () => {
        return /"voltage_droop_detected"\s*:\s*true|vrm_failure|"over_current_protection"\s*:\s*true|"vrm_thermal_throttling"\s*:\s*true/i.test(blob);
      },
      title: 'Güç Yönetimi ve Anakart VRM Hatası',
      severity: 'critical',
      description: 'Anakart voltaj regülatör modülünde (VRM) aşırı akım koruması (OCP), termal kısıtlama veya ani voltaj düşüşü (droop) tespit edildi.',
      recommendation: 'Güç kaynağının (PSU) 12V kanalı beslemesini kontrol edin. Eğer sistemde ağır overclock varsa kararlı değerlere geri çekin. Kasa içi havalandırmayı artırarak anakart VRM soğutma bloklarının hava almasını sağlayın; yetersiz kalırsa daha yüksek watt değerine sahip sertifikalı bir PSU kullanın.'
    },
    {
      test: () => {
        // Sadece ve sadece CPU paketi TjMax değerini doğrudan aştığında veya logda açıkça throttling belirtildiğinde tetiklenir
        const thermalLog = /critical_temp|thermal.*throttl/i.test(blob);
        const extremeCpuTemp = /"package"\s*:\s*(9[0-9]|10\d)\b/i.test(blob); // 90°C ve üzeri işlemci paket sıcaklıkları

        return thermalLog || extremeCpuTemp;
      },
      title: 'Kritik Donanım Sıcaklığı (Thermal Throttling)',
      severity: 'warning',
      description: 'İşlemci paket sıcaklığı güvenli termal eşikleri (TjMax) aşarak frekans düşürme veya donanımsal kapanma sınırına ulaşmıştır.',
      recommendation: 'CPU soğutucu montajının doğru yapıldığını ve işlemci yüzeyine tam baskı uyguladığını kontrol edin. Termal macunu yüksek iletkenlikli bir macunla yenileyin. BIOS üzerinden fan devir eğrisini (Fan Curve) agresif/performans moduna alın.'
    },
    {
      test: () => {
        // Paket kaybı sıfırdan farklıysa ve gerçekten hata sayacı varsa çalışır (Yalancı pozitifleri önler)
        return /"packet_loss_ratio"\s*:\s*(?!0\.0+")(0\.[1-9]\d*|[1-9]\d*)|"rx_errors"\s*:\s*[1-9]|"tx_errors"\s*:\s*[1-9]/i.test(blob);
      },
      title: 'Ağ Bağlantısı ve Paket İletim Sorunu',
      severity: 'info',
      description: 'Ağ kartı donanım istatistiklerinde yüksek paket kaybı oranı veya fiziksel katman kaynaklı alma (RX) hataları tespit edildi.',
      recommendation: 'Fiziksel ethernet kablonuzu (Mümkünse Cat6 veya üzeri ile) değiştirin. Ağ kartı (NIC) sürücüsünü tamamen kaldırıp en güncel kararlı sürümü kurun. Linux üzerinde "igc" veya "r8169" sürücü çakışmalarını önlemek için kernel parametrelerini gözden geçirin.'
    },
    {
      test: () => {
        // 1. USB Kontrolcü ve Port Kilitlenme / Reset Hataları
        const usbControllerError = /usb_controller.*error|xhci_hcd.*error|ehci_hcd.*error|usb.*stall|usb.*timeout|port.*disabled|HCERR/i.test(blob);

        // 2. Çevre Birimi Aşırı Akım ve Bağlantı Krizleri (Mouse/Klavye Kopmalarını Avlar)
        const usbDisconnect = /usb.*disconnect|device.*descriptor.*read.*error|unable.*enumerate.*usb|OVERCURRENT|PORT_RESET_STALL/i.test(blob);

        // 3. Güney Köprüsü (PCH/Southbridge) Termal ve Hat Kısıtlama Hataları
        const pchError = /southbridge.*error|northbridge.*error|intel_pch|pch_temperature|pch_thermal_throttling/i.test(blob);

        // 4. Firmware, ACPI ve Raporlama Hataları
        const firmwareError = /bios.*corrupted|uefi.*error|cmos.*checksum|smbios.*invalid|acpi.*error|Firmware.*Bug/i.test(blob);

        // 5. Rekabetçi Fare/Klavye Takılmaları (High Polling Rate Gecikmeleri)
        const usbLatency = /USB.*interrupt.*latency|mouse.*polling.*starved|missed.*scheduling.*windows/i.test(blob);

        return usbControllerError || usbDisconnect || pchError || firmwareError || usbLatency;
      },
      title: 'Anakart / Çevre Birimleri (Motherboard/USB) Hatası',
      severity: 'critical',
      description: 'Anakart yonga setinde (PCH) aşırı ısınma, USB kontrolcüsünde (xHCI) aşırı akım koruması/kilitlenme veya yüksek raporlama hızlı (polling rate) çevre birimlerinde kesinti gecikmesi tespit edildi.',
      recommendation: '1) Portlardan aşırı akım çeken sorunlu USB cihazlarını veya harici güç beslemesi olmayan (unpowered) USB çoklayıcıları (hub) sistemden ayırın. 2) Yüksek güç tüketen reaktif oyuncu farelerini doğrudan anakartın arkasındaki (Aynalık/I-O paneli) doğrudan işlemciye bağlı portlara takın. 3) Kasa içi havalandırmayı artırarak anakart güney köprüsü (chipset) üzerindeki pasif soğutucunun hava almasını sağlayın. 4) BIOS/UEFI içerisinden "Load Optimized Defaults" seçeneği ile fabrika ayarlarına dönün; sorun devam ederse chipset sürücülerini ve BIOS firmware sürümünü resmi kaynaktan tazeleyin.'
    }];

  for (const rule of RULES) {
    try {
      if (rule.test()) {
        suggestions.push({ title: rule.title, severity: rule.severity, description: rule.description, recommendation: rule.recommendation });
      }
    } catch (e) { /* skip */ }
  }

  if (suggestions.length === 0) {
    suggestions.push({
      title: 'Sistem Stabil',
      severity: 'info',
      description: 'Test raporunda kritik donanım hatası veya kararsızlık tespit edilmedi.',
      recommendation: 'Tebrikler! Sistem stabil çalışıyor. Düzenli bakım için soğutma sistemini ve disk sağlığını periyodik olarak kontrol etmeye devam edin.'
    });
  }

  if (prisma) {
    prisma.log.create({
      data: {
        level: 'INFO',
        message: `AI_ANALYZE_FALLBACK | model=fallback-js | suggestions=${suggestions.length}`,
        username: req.user?.username || 'anonymous',
      }
    }).catch(() => {});
  }

  if (prisma && session) {
    prisma.testSession.update({
      where: { id: session.id },
      data: { status: 'completed', test_results: { ...testResults, _ai: { suggestions }, _source: 'fallback', _model: 'fallback-js' } },
    }).catch(() => {});
  }

  res.json({ success: true, source: 'fallback', model: 'fallback-js', session_id: session?.id ?? null, analysis: { suggestions } });
});

// Gemini yanıtından JSON'u sağlam şekilde çıkar: kod bloğu işaretlerini temizle,
// ilk dengeli { ... } objesini bul. responseMimeType=application/json olsa bile
// güvenli kalmak için savunmacı.
function parseJsonLoose(rawText) {
  if (!rawText || typeof rawText !== 'string') return null;
  let t = rawText.trim();
  // ```json ... ``` veya ``` ... ``` çitlerini kaldır
  t = t.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  // Doğrudan parse dene
  try { return JSON.parse(t); } catch {}
  // İlk dengeli JSON objesini tara
  const start = t.indexOf('{');
  if (start === -1) return null;
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < t.length; i++) {
    const ch = t[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        const candidate = t.slice(start, i + 1);
        try { return JSON.parse(candidate); } catch { return null; }
      }
    }
  }
  return null;
}

function getLastLines(text, maxLines = 400) {
  if (!text) return '';
  const lines = text.split('\n');
  if (lines.length <= maxLines) return text;
  return `... [Arayüz performansı için logun ilk kısmı gizlendi - Toplam ${lines.length} satır] ...\n` + lines.slice(-maxLines).join('\n');
}

// 9. License Key Validation & Registration
app.post('/api/licenses/validate', async (req, res) => {
  const { key, hwid } = req.body;
  if (!key) {
    return res.status(400).json({ success: false, error: "Lisans anahtarı gerekli." });
  }

  try {
    if (prisma) {
      try {
        const usbKey = await prisma.usbKey.findUnique({
          where: { key },
          include: { technician: true }
        });

        if (usbKey) {
          const now = Date.now();
          const expiresAtMs = usbKey.expires_at ? new Date(usbKey.expires_at).getTime() : null;

          // HWID kilidi: kayıtlı hwid varsa ve client farklı hwid gönderdiyse reddet.
          if (usbKey.hwid && hwid && usbKey.hwid !== hwid) {
            securityLog(`Lisans HWID uyuşmazlığı: key=${key} kayıtlı=${usbKey.hwid} gelen=${hwid}`);
            return res.json({ success: false, action: "DESTROY", message: "Lisans başka bir donanıma kilitli." });
          }

          // Süre kontrolü
          if (expiresAtMs && expiresAtMs <= now) {
            return res.json({ success: false, action: "DESTROY", message: "Lisans süresi dolmuş." });
          }

          if (!usbKey.is_active) {
            return res.json({ success: false, action: "DESTROY", message: "Lisans iptal edilmiş." });
          }

          // İlk kullanımda hwid'i kilitle (kayıtlı yoksa ve client gönderdiyse)
          const updateData = { last_approval: new Date(), last_seen: new Date() };
          if (!usbKey.hwid && hwid) updateData.hwid = hwid;
          await prisma.usbKey.update({ where: { id: usbKey.id }, data: updateData }).catch(() => {});

          // Sunucu-imzalı offline token
          const payload = {
            key,
            hwid: usbKey.hwid || hwid || null,
            issued_at: now,
            expires_at: expiresAtMs
          };
          const token = signLicenseToken(payload);

          return res.json({
            success: true,
            technicianName: usbKey.technician ? usbKey.technician.name : null,
            message: "Lisans doğrulandı.",
            token,
            issued_at: now,
            server_time: now,
            expires_at: expiresAtMs
          });
        }
      } catch (dbErr) {
        console.warn("DB License query warning:", dbErr.message);
      }
    }

    // No hardcoded fallback - require database
    res.status(401).json({ success: false, error: "Geçersiz veya süresi dolmuş lisans anahtarı. Veritabanı bağlantısı gerekli." });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 10. Live Log Endpoint (USB'den gelen canlı logları alır)
app.post('/api/logs/live', async (req, res) => {
  const { timestamp, nodeId, mac_address, hostname, log_message, progress, status, sensor_data } = req.body;

  try {
    const logEntry = {
      timestamp,
      nodeId,
      mac_address,
      hostname,
      log_message,
      progress,
      status,
      sensor_data
    };

    // Log dosyasına yaz (backend/data/live_logs/)
    const liveLogDir = path.join(DATA_DIR, 'live_logs');
    if (!fs.existsSync(liveLogDir)) {
      fs.mkdirSync(liveLogDir, { recursive: true });
    }

    const safeMac = (mac_address || 'unknown').replace(/:/g, '');
    const logFileName = `${safeMac}_${new Date().toISOString().split('T')[0]}.log`;
    const logFilePath = path.join(liveLogDir, logFileName);

    fs.appendFileSync(logFilePath, JSON.stringify(logEntry) + '\n', 'utf-8');

    // Veritabanına da kaydet (varsa)
    if (prisma) {
      try {
        await prisma.testSession.create({
          data: {
            node_id: nodeId || null,
            mac_address: mac_address || null,
            hostname: hostname || 'Bilinmeyen',
            status: status || 'running',
            progress: progress || 0,
            log_data: log_message || null
          }
        });
      } catch (dbErr) {
        console.warn("DB log save warning:", dbErr.message);
      }
    }

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Database logs endpoint for frontend
app.get('/api/logs/database', authenticateToken, async (req, res) => {
  try {
    if (prisma) {
      try {
        const logs = await prisma.testSession.findMany({
          orderBy: { created_at: 'desc' },
          take: 50
        });
        res.json(logs);
      } catch (dbErr) {
        res.status(500).json({ error: dbErr.message });
      }
    } else {
      // Fallback to file-based logs
      const liveLogDir = path.join(DATA_DIR, 'live_logs');
      if (fs.existsSync(liveLogDir)) {
        const files = fs.readdirSync(liveLogDir);
        const logs = [];
        files.forEach(file => {
          const filePath = path.join(liveLogDir, file);
          const content = fs.readFileSync(filePath, 'utf-8');
          const lines = content.split('\n').filter(line => line);
          lines.forEach(line => {
            try {
              logs.push(JSON.parse(line));
            } catch (e) {
              // Skip invalid JSON
            }
          });
        });
        res.json(logs.slice(-50)); // Last 50 logs
      } else {
        res.json([]);
      }
    }
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 11. Technician Management (Admin only)
app.post('/api/technicians', authenticateToken, requireAdmin, async (req, res) => {
  const { name, email, phone, user_id } = req.body;

  if (!name || !email) {
    return res.status(400).json({ success: false, error: 'İsim ve email zorunlu' });
  }
  if (!prisma) return res.status(500).json({ success: false, error: 'Database not available' });

  try {
    const data = { name: name.trim(), email: email.trim(), phone: phone || null };
    if (user_id) {
      const uid = parseInt(user_id);
      if (!Number.isInteger(uid)) return res.status(400).json({ success: false, error: 'user_id geçersiz' });
      const u = await prisma.user.findUnique({ where: { id: uid }, include: { technician: true } });
      if (!u) return res.status(404).json({ success: false, error: 'Bağlanacak kullanıcı bulunamadı' });
      if (u.technician) return res.status(409).json({ success: false, error: 'Bu kullanıcı zaten bir teknisyene bağlı' });
      data.user_id = uid;
    }
    const technician = await prisma.technician.create({ data, include: { user: true } });
    res.json({ success: true, technician });
  } catch (dbErr) {
    res.status(400).json({ success: false, error: dbErr.message });
  }
});

app.get('/api/technicians', authenticateToken, requireAdmin, async (req, res) => {
  try {
    if (!prisma) return res.json([]);
    const technicians = await prisma.technician.findMany({
      include: {
        usb_keys: { include: { iso: true } },
        user: { select: { id: true, username: true, role: true, status: true } }
      },
      orderBy: { name: 'asc' }
    });
    res.json(technicians);
  } catch (dbErr) {
    console.error('[GET /api/technicians] DB hatası:', dbErr.message);
    // Eğer Prisma client `user` relation'ını bilmiyorsa schema regenerate gerekiyor
    // demektir — fallback olarak relation olmadan dene.
    try {
      const technicians = await prisma.technician.findMany({
        include: { usb_keys: { include: { iso: true } } },
        orderBy: { name: 'asc' }
      });
      console.warn('[GET /api/technicians] fallback (user relation olmadan) kullanıldı');
      return res.json(technicians);
    } catch (fallbackErr) {
      console.error('[GET /api/technicians] fallback de başarısız:', fallbackErr.message);
      return res.status(500).json({ success: false, error: dbErr.message });
    }
  }
});

app.put('/api/technicians/:id', authenticateToken, requireAdmin, async (req, res) => {
  try {
    if (!prisma) return res.status(500).json({ success: false, error: 'Database not available' });

    const { name, email, phone, user_id } = req.body;
    const id = parseInt(req.params.id);

    const data = {};
    if (typeof name === 'string') data.name = name.trim();
    if (typeof email === 'string') data.email = email.trim();
    if (phone !== undefined) data.phone = phone || null;

    if (user_id !== undefined) {
      if (user_id === null || user_id === '') {
        data.user_id = null;
      } else {
        const uid = parseInt(user_id);
        if (!Number.isInteger(uid)) return res.status(400).json({ success: false, error: 'user_id geçersiz' });
        const taken = await prisma.technician.findFirst({ where: { user_id: uid, NOT: { id } } });
        if (taken) return res.status(409).json({ success: false, error: 'Bu kullanıcı başka bir teknisyene bağlı' });
        data.user_id = uid;
      }
    }

    const technician = await prisma.technician.update({
      where: { id },
      data,
      include: { user: true }
    });
    res.json({ success: true, technician });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.delete('/api/technicians/:id', authenticateToken, requireAdmin, async (req, res) => {
  try {
    if (!prisma) return res.status(500).json({ success: false, error: 'Database not available' });
    
    const id = parseInt(req.params.id);
    
    // Check if technician has any licenses
    const tech = await prisma.technician.findUnique({
      where: { id },
      include: { usb_keys: true }
    });
    
    if (tech && tech.usb_keys.length > 0) {
      return res.status(400).json({ 
        success: false, 
        error: 'Bu teknisyene ait lisanslar var. Önce lisansları başka teknisyene atayın.' 
      });
    }
    
    await prisma.technician.delete({ where: { id } });
    res.json({ success: true, message: 'Teknisyen silindi' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 12a. List all USB Keys (Licenses) with full details
app.get('/api/usb-keys', authenticateToken, requireAdmin, async (req, res) => {
  try {
    if (!prisma) return res.json([]);
    const keys = await prisma.usbKey.findMany({
      orderBy: { assigned_at: 'desc' },
      include: { 
        technician: true,
        iso: true
      }
    });
    
    // Add computed fields and convert BigInt to string for JSON serialization
    const enrichedKeys = keys.map(key => ({
      ...key,
      is_expired: key.expires_at ? new Date(key.expires_at) < new Date() : false,
      days_remaining: key.expires_at 
        ? Math.ceil((new Date(key.expires_at) - new Date()) / (1000 * 60 * 60 * 24))
        : null,
      // Convert BigInt file_size to string in iso relation
      iso: key.iso ? {
        ...key.iso,
        file_size: key.iso.file_size ? key.iso.file_size.toString() : '0'
      } : null
    }));
    
    res.json(enrichedKeys);
  } catch (err) { 
    console.error('Error fetching USB keys:', err);
    res.status(500).json({ error: err.message }); 
  }
});

// 12b. Create License (USB Key) with optional expiry and ISO assignment
app.post('/api/usb-keys', authenticateToken, requireAdmin, logUserAction('ADD_USB_KEY'), async (req, res) => {
  const { key, expires_days, iso_id, technician_id } = req.body;
  if (!key) return res.status(400).json({ success: false, error: 'Lisans anahtarı gerekli' });
  
  try {
    if (!prisma) return res.status(500).json({ success: false, error: 'Database not available' });
    
    const existing = await prisma.usbKey.findUnique({ where: { key } });
    if (existing) return res.status(409).json({ success: false, error: 'Bu lisans anahtarı zaten mevcut' });
    
    // Calculate expiration date
    let expires_at = null;
    if (expires_days && parseInt(expires_days) > 0) {
      expires_at = new Date(Date.now() + parseInt(expires_days) * 24 * 60 * 60 * 1000);
    }
    
    // Build data object
    const data = { 
      key, 
      is_active: true,
      expires_at
    };
    
    if (technician_id) data.technician_id = parseInt(technician_id);
    if (iso_id) data.iso_id = parseInt(iso_id);
    
    const usbKey = await prisma.usbKey.create({ 
      data,
      include: {
        technician: true,
        iso: true
      }
    });
    
    res.json({ 
      success: true, 
      usbKey,
      message: expires_at 
        ? `Lisans oluşturuldu. Son kullanma: ${expires_at.toLocaleDateString('tr-TR')}`
        : 'Sınırsız lisans oluşturuldu'
    });
  } catch (err) { 
    console.error('License creation error:', err);
    res.status(500).json({ success: false, error: err.message }); 
  }
});

// 12. USB Key Assignment (upsert — create or reassign)
// NOTE: must be declared BEFORE the /:id route to avoid conflict
app.post('/api/usb-keys/assign', authenticateToken, requireAdmin, async (req, res) => {
  const { key, technician_id } = req.body;
  if (!key || !technician_id) return res.status(400).json({ success: false, error: 'Anahtar ve teknisyen zorunlu' });

  try {
    if (!prisma) return res.status(500).json({ success: false, error: 'Database not available' });
    const existing = await prisma.usbKey.findUnique({ where: { key } });
    let usbKey;
    if (existing) {
      usbKey = await prisma.usbKey.update({
        where: { key },
        data: { technician_id: parseInt(technician_id), is_active: true }
      });
    } else {
      usbKey = await prisma.usbKey.create({
        data: { key, technician_id: parseInt(technician_id), is_active: true }
      });
    }
    res.json({ success: true, usbKey });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 12c. Delete License (USB Key) by ID
app.delete('/api/usb-keys/:id', authenticateToken, requireAdmin, logUserAction('DELETE_USB_KEY'), async (req, res) => {
  try {
    if (!prisma) return res.status(500).json({ error: 'Database not available' });
    await prisma.usbKey.delete({ where: { id: parseInt(req.params.id) } });
    res.json({ success: true, message: 'Lisans silindi' });
  } catch (err) { 
    console.error('License deletion error:', err);
    res.status(500).json({ success: false, error: err.message }); 
  }
});

// ─────────────────────────────────────────────────────────────────────────
//  12c-bis. Hardware Inventory + AI Uygunluk Analizi
// ─────────────────────────────────────────────────────────────────────────

// Donanım uygunluk analizi prompt'unu hazırla
function buildCompatibilityPrompt(inventory) {
  const cpu = inventory?.cpu?.proc_cpuinfo || {};
  const mem = inventory?.memory?.meminfo || {};
  const dimms = inventory?.memory?.dimms || [];
  const gpus = inventory?.gpu?.sysfs || [];
  const pci = (inventory?.pci?.summary || []).slice(0, 30);
  const storage = inventory?.storage?.lsblk || [];

  return `Sen kıdemli bir donanım uyumluluk uzmanısın. Aşağıdaki sistem envanterini incele.

Görevin:
1. Bileşenlerin birbiriyle UYUMLU olup olmadığını değerlendir (CPU-RAM hızı, CPU-GPU darboğazı, PCIe bant genişliği, PSU yeterliliği, soğutma vs.).
2. Tespit ettiğin DARBOĞAZLARI ve uyumsuzlukları listele.
3. İyileştirme önerileri sun.
4. 0-100 arası uyumluluk puanı ver.

Yanıtta SADECE şu JSON formatını döndür (markdown, kod bloğu yok):
{"score": 85, "summary": "Sistem genel olarak iyi dengelenmiş...", "issues":[{"severity":"warning|critical|info","component":"CPU/GPU/RAM/Storage/PSU","issue":"Sorun açıklaması","recommendation":"Çözüm önerisi"}]}

SİSTEM ENVANTERİ:
CPU:          ${cpu.model_name || 'bilinmiyor'} (${cpu.count || '?'} thread, ${cpu.cores || '?'} core)
CPU Flags:    ${(cpu.flags || []).slice(0, 30).join(' ')}
RAM Total:    ${mem.MemTotal || 'bilinmiyor'}
RAM Modules:  ${dimms.map(d => `${d.Size}@${d.Speed || '?'} ${d.Manufacturer || ''} ${d['Part Number'] || ''}`).join(' | ')}
GPU(s):       ${gpus.map(g => `${g.vendor_id}:${g.device_id} driver=${g.driver}`).join(' | ') || 'yok'}
Storage:      ${storage.map(s => `${s.name} ${s.size} ${s.model || ''} ${s.tran || ''} rota=${s.rota}`).join(' | ')}
PCI cihaz:    ${pci.map(p => p.device).join(' | ').slice(0, 800)}
Kernel:       ${inventory?.kernel?.slice(0, 120) || ''}`;
}

// JS fallback uygunluk analizi
function fallbackCompatibilityAnalysis(inv) {
  const issues = [];
  let score = 100;
  const cpu = inv?.cpu?.proc_cpuinfo || {};
  const mem = inv?.memory?.meminfo || {};
  const dimms = inv?.memory?.dimms || [];
  const gpus = inv?.gpu?.sysfs || [];
  const storage = inv?.storage?.lsblk || [];

  // RAM modül homojenliği
  if (dimms.length > 1) {
    const sizes = new Set(dimms.map(d => d.Size));
    const speeds = new Set(dimms.map(d => d.Speed));
    if (sizes.size > 1) {
      issues.push({ severity: 'warning', component: 'RAM', issue: `Farklı boyutlarda RAM modülleri (${[...sizes].join(', ')}).`, recommendation: 'Dual-channel performansı için eşit boyutlu modül kullanın.' });
      score -= 10;
    }
    if (speeds.size > 1) {
      issues.push({ severity: 'warning', component: 'RAM', issue: `Farklı hızlarda RAM modülleri (${[...speeds].join(', ')}).`, recommendation: 'Tüm modüller en yavaş olanın hızına düşer; aynı hızda kullanın.' });
      score -= 5;
    }
  }

  // CPU core sayısı vs GPU
  const cpuCores = parseInt(cpu.cores || '0', 10);
  if (cpuCores >= 8 && gpus.length === 0) {
    issues.push({ severity: 'info', component: 'GPU', issue: 'Güçlü CPU ama GPU tespit edilmedi.', recommendation: 'Render/oyun yükü için dedicated GPU önerilir.' });
    score -= 5;
  }

  // SSD vs HDD
  const hasSSD = storage.some(s => s.rota === false || s.rota === '0');
  if (!hasSSD && storage.length > 0) {
    issues.push({ severity: 'warning', component: 'Storage', issue: 'SSD tespit edilmedi.', recommendation: 'Sistem performansı için NVMe veya SATA SSD önerilir.' });
    score -= 15;
  }

  // RAM toplam
  if (mem.MemTotal) {
    const memKB = parseInt(mem.MemTotal.match(/\d+/)?.[0] || '0', 10);
    const memGB = memKB / 1024 / 1024;
    if (memGB < 8) {
      issues.push({ severity: 'critical', component: 'RAM', issue: `Sistem belleği düşük (~${memGB.toFixed(1)}GB).`, recommendation: 'Modern yükler için minimum 16GB önerilir.' });
      score -= 20;
    }
  }

  if (issues.length === 0) {
    issues.push({ severity: 'info', component: 'Sistem', issue: 'Belirgin uyumsuzluk tespit edilmedi.', recommendation: 'Sistem dengeli görünüyor.' });
  }

  return {
    score: Math.max(0, score),
    summary: `Otomatik uyumluluk analizi: ${issues.length} bulgu. Genel puan ${Math.max(0, score)}/100.`,
    issues,
  };
}

async function runCompatibilityAnalysis(inventory) {
  if (geminiPool && !geminiPool.isEmpty()) {
    try {
      const prompt = buildCompatibilityPrompt(inventory);
      const result = await geminiPool.generate(prompt);
      const parsed = parseJsonLoose(result.text || '');
      if (parsed && typeof parsed.score === 'number' && Array.isArray(parsed.issues)) {
        return { ...parsed, source: 'gemini', model: result.model, workerId: result.workerId };
      }
    } catch (e) {
      console.warn('[inventory] Gemini uyumluluk analizi başarısız:', e.message);
    }
  }
  const fallback = fallbackCompatibilityAnalysis(inventory);
  return { ...fallback, model: 'fallback-js', workerId: null };
}

// ─────────────────────────────────────────────────────────────────────────
//  12c-tris. Crash Recovery — Önceki çökmeden kalan log/sonuçları upload et
// ─────────────────────────────────────────────────────────────────────────

// Boot sırasında run.sh veya main.py, USB'de bekleyen unsent log'ları gönderir
app.post('/api/client/upload-crash-log', async (req, res) => {
  const body = req.body || {};
  const hwid = (body.hwid || '').trim();
  const test_id = (body.test_id || 'crash_recovered').trim();
  const log_text = body.log || '';
  const results = body.results || null;
  const crashed_at = body.crashed_at ? new Date(body.crashed_at) : new Date();
  if (!hwid) return res.status(400).json({ success: false, error: 'hwid zorunlu' });

  try {
    let usbKeyId = null;
    if (prisma) {
      const k = await prisma.usbKey.findFirst({ where: { hwid } });
      usbKeyId = k?.id ?? null;
    }

    let session = null;
    if (prisma) {
      session = await prisma.testSession.create({
        data: {
          usb_key_id: usbKeyId,
          node_id: hwid,
          hostname: body.hostname || hwid,
          mac_address: body.mac_address || null,
          status: 'crash_recovered',
          progress: 100,
          log_data: (typeof log_text === 'string' ? log_text : JSON.stringify(log_text)).slice(0, 65000),
          test_results: results,
          started_at: crashed_at,
          completed_at: new Date(),
        },
      });
      prisma.log.create({
        data: {
          level: 'WARN',
          message: `CRASH_LOG_RECOVERED | hwid=${hwid} | session=#${session.id} | test_id=${test_id}`,
          username: 'system',
        }
      }).catch(() => {});
    }

    res.json({ success: true, session_id: session?.id ?? null });
  } catch (err) {
    console.error('[crash-recovery] kayıt hatası:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// 12c-quad. Crash log AI analizi tetikle (site arayüzünden çağrılabilir)
app.post('/api/sessions/:id/analyze', authenticateToken, async (req, res) => {
  if (!prisma) return res.status(500).json({ error: 'Database not available' });
  try {
    const session = await prisma.testSession.findUnique({ where: { id: parseInt(req.params.id) } });
    if (!session) return res.status(404).json({ error: 'Not found' });

    const payload = session.test_results || { raw_log: session.log_data };
    if (geminiPool.isEmpty()) {
      return res.json({
        success: false,
        error: 'Gemini havuzu boş, fallback gerekli.',
        suggest_url: '/api/ai/analyze-raw',
      });
    }

    const prompt = `Aşağıdaki Diagnostic OS test/crash log'unu analiz et. Türkçe rapor üret.
Yanıtta SADECE şu JSON formatını döndür:
{"suggestions":[{"title":"...","severity":"critical|warning|info","description":"...","recommendation":"..."}]}

VERİ:
${JSON.stringify(payload).slice(0, 12000)}`;

    const result = await geminiPool.generate(prompt);
    const parsed = parseJsonLoose(result.text || '');
    if (!parsed?.suggestions) {
      return res.json({ success: false, error: 'AI cevabı parse edilemedi.' });
    }

    // Sonucu session'a ekle
    await prisma.testSession.update({
      where: { id: session.id },
      data: {
        test_results: { ...(session.test_results || {}), _ai: parsed, _model: result.model, _worker: result.workerId, _reanalyzed_at: new Date() },
      },
    });

    prisma.log.create({
      data: {
        level: 'INFO',
        message: `SESSION_AI_REANALYZE | session=#${session.id} | model=${result.model} | worker=#${result.workerId}`,
        username: req.user?.username || 'anonymous',
      }
    }).catch(() => {});

    res.json({
      success: true,
      session_id: session.id,
      model: result.model,
      workerId: result.workerId,
      analysis: parsed,
    });
  } catch (err) {
    console.error('[session/analyze] hata:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// 12c-pent. Crash recovered session'ları listele (frontend için)
app.get('/api/sessions/crash-recovered', authenticateToken, async (req, res) => {
  if (!prisma) return res.json([]);
  try {
    const rows = await prisma.testSession.findMany({
      where: { status: { in: ['crash_recovered', 'analyzing'] } },
      orderBy: { created_at: 'desc' },
      take: 100,
    });
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 12d-pre. Diagnostic OS donanım envanteri kaydı + AI uygunluk analizi
app.post('/api/client/inventory', async (req, res) => {
  const inv = req.body || {};
  const identity = inv.identity || {};
  const hwid = (identity.hwid || '').trim();
  if (!hwid) {
    return res.status(400).json({ success: false, error: 'identity.hwid zorunlu' });
  }

  try {
    let usbKeyId = null;
    if (prisma) {
      const key = await prisma.usbKey.findFirst({ where: { hwid } });
      usbKeyId = key?.id ?? null;
    }

    // Önce kaydet (AI analizi sonra)
    let record = null;
    if (prisma) {
      record = await prisma.hardwareInventory.create({
        data: {
          usb_key_id: usbKeyId,
          hwid,
          hostname: identity.hostname || null,
          mac_address: identity.mac_address || null,
          raw_data: inv,
        },
      });
    }

    // Uyumluluk analizini async tetikle (cevabı bekle, ama timeout'lu)
    const compat = await runCompatibilityAnalysis(inv);

    if (prisma && record) {
      await prisma.hardwareInventory.update({
        where: { id: record.id },
        data: {
          compat_score: compat.score,
          compat_summary: compat.summary,
          compat_issues: compat.issues,
          compat_model: compat.model,
          analyzed_at: new Date(),
        },
      });
      prisma.log.create({
        data: {
          level: 'INFO',
          message: `INVENTORY_RECEIVED | hwid=${hwid} | score=${compat.score} | worker=${compat.workerId ?? 'fallback'}`,
          username: 'system',
        }
      }).catch(() => {});
    }

    res.json({
      success: true,
      inventory_id: record?.id ?? null,
      compatibility: compat,
    });
  } catch (err) {
    console.error('[inventory] kayıt hatası:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// 12d-bis. Tüm envanterleri listele (admin)
app.get('/api/inventory', authenticateToken, async (req, res) => {
  try {
    if (!prisma) return res.json([]);
    const rows = await prisma.hardwareInventory.findMany({
      orderBy: { collected_at: 'desc' },
      take: 200,
      select: {
        id: true, hwid: true, hostname: true, mac_address: true,
        compat_score: true, compat_summary: true, compat_model: true,
        collected_at: true, analyzed_at: true, usb_key_id: true,
      },
    });
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 12d-tris. Envanter detayı + issues
app.get('/api/inventory/:id', authenticateToken, async (req, res) => {
  try {
    if (!prisma) return res.status(404).json({ error: 'Not found' });
    const row = await prisma.hardwareInventory.findUnique({ where: { id: parseInt(req.params.id) } });
    if (!row) return res.status(404).json({ error: 'Not found' });
    res.json(row);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 12d-quad. Manuel uyumluluk yeniden analizi (kullanıcı sağlamak isterse)
app.post('/api/inventory/:id/reanalyze', authenticateToken, async (req, res) => {
  try {
    if (!prisma) return res.status(500).json({ error: 'Database not available' });
    const row = await prisma.hardwareInventory.findUnique({ where: { id: parseInt(req.params.id) } });
    if (!row) return res.status(404).json({ error: 'Not found' });
    const compat = await runCompatibilityAnalysis(row.raw_data);
    const updated = await prisma.hardwareInventory.update({
      where: { id: row.id },
      data: {
        compat_score: compat.score,
        compat_summary: compat.summary,
        compat_issues: compat.issues,
        compat_model: compat.model,
        analyzed_at: new Date(),
      },
    });
    res.json({ success: true, compatibility: compat, inventory_id: updated.id });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 12d. Diagnostic OS Client Heartbeat
//      Çalışan Diagnostic OS'lar boot sırasında ve düzenli aralıklarla bu endpoint'i çağırır.
//      Lisans hwid'e kayıtlıysa is_active flag'i + lisans bilgisi döner; aksi halde 'unregistered'.
app.post('/api/client/heartbeat', async (req, res) => {
  const { hwid, hostname, mac_address } = req.body || {};
  if (!hwid) {
    return res.status(400).json({ success: false, error: 'hwid zorunlu' });
  }

  try {
    if (!prisma) {
      return res.json({ success: true, registered: false, is_active: true, offline_grace_days: 30 });
    }

    const usbKey = await prisma.usbKey.findFirst({
      where: { hwid },
      include: { technician: true, iso: true },
    });

    if (!usbKey) {
      // Henüz HWID atanmamış — sistem ilk açılışta lisans bekleyebilir
      return res.json({
        success: true,
        registered: false,
        is_active: true,
        offline_grace_days: 30,
        message: 'HWID kayıtlı değil; lisans aktivasyonu gerekiyor.',
      });
    }

    // Last seen güncelle (sessizce, hata olursa görmezden gel)
    prisma.usbKey.update({
      where: { id: usbKey.id },
      data: { last_seen: new Date() },
    }).catch(() => {});

    const expired = usbKey.expires_at && new Date(usbKey.expires_at) < new Date();

    res.json({
      success: true,
      registered: true,
      is_active: !!usbKey.is_active && !expired,
      expired,
      expires_at: usbKey.expires_at,
      technician: usbKey.technician?.name || null,
      iso: usbKey.iso?.display_name || null,
      offline_grace_days: 30,
    });
  } catch (err) {
    console.error('[heartbeat] error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─────────────────────────────────────────────────────────────────────
//  12d-bis. Windows Crash Harvester — minidump + WER + Event Log → AI
// ─────────────────────────────────────────────────────────────────────
//
// Çift-boot edilmiş Diagnostic OS, Windows partition'ından topladığı
// crash kanıtlarını buraya gönderir. Backend AI analizi ile mavi ekran
// (BSOD) bug check kodlarını çözer ve nokta-atışı arıza önerir.
//
// Beklenen payload: hw_inventory'nin döndürdüğü `windows_harvester.harvest_windows()`
// dict'inin tamamı + { hwid, hostname?, mac_address? } meta alanları.

function buildWindowsCrashPrompt(payload) {
  const summary = {
    found: payload.found,
    minidump_count: (payload.minidumps || []).length,
    has_memory_dump: !!payload.memory_dump,
    wer_count: (payload.wer_reports || []).length,
    livekernel_count: (payload.livekernel || []).length,
    evtx_meta: payload.evtx_meta || [],
    minidump_sample: (payload.minidumps || []).slice(0, 5).map(d => ({
      path: d.path, size: d.size, mtime: d.mtime, head_hex: d.head_hex?.slice(0, 64),
    })),
    wer_sample: (payload.wer_reports || []).slice(0, 5).map(r => ({
      path: r.path, size: r.size, mtime: r.mtime, tail: (r.tail || '').slice(0, 2000),
    })),
    cbs_log_tail: payload.setup_logs?.['CBS.log']?.tail?.slice(-2000) || null,
  };

  return `Sen Windows kernel teşhis ve BSOD analiz uzmanı bir yapay zekasın. Diagnostic OS'un çift-boot edilen Windows partition'ından topladığı **ham crash kanıtlarını** alıyorsun. Bunları analiz edip ARIZALI DONANIMI nokta atışı tespit etmen gerekiyor.

🎯 NOKTA-ATIŞI ZORUNLULUĞU:
- BSOD bug check kodlarını (0x0000007A, 0x0000007E, 0x00000124, 0x000000F4, 0x0000001A vb.) tanı.
- Bug check 0x124 (WHEA_UNCORRECTABLE_ERROR) → CPU MCA / IMC / PSU / RAM voltajı
- Bug check 0x1A (MEMORY_MANAGEMENT) → RAM hatası, slot belirt (DIMM_Ax/Bx)
- Bug check 0x7A (KERNEL_DATA_INPAGE_ERROR) → DİSK (SMART, kablo, denetleyici)
- Bug check 0xF4 (CRITICAL_OBJECT_TERMINATION) → genelde disk veya RAM
- Bug check 0xC1 (SPECIAL_POOL_DETECTED_MEMORY_CORRUPTION) → RAM
- WER Report.wer içindeki "BCCode:", "BucketId:", "Sig[N].Name=" alanlarını oku.
- Event Log dosya boyutu + son değişim → "son 24 saatte System.evtx 50MB büyüdü" gibi kalıp tespit.

📋 Kurallar:
1. Sadece kanıt varsa "critical" işaretle. Boş veya sıfır crash → "info" / "Sistem stabil görünüyor".
2. Genel ifadeler ASLA: "RAM" yerine "DIMM_B1 (Channel B Slot 1) — bug check 0x124'te 0x18 MCA bank işaretli".
3. Çift dump tarihi yakınsa (saatlik) → "sistem dakikalar içinde 3 kez çökmüş, instabilite kritik".
4. Çözüm öneri: memtest86 (RAM), HD Tune/CrystalDiskInfo (Disk), undervolt/LLC (CPU), DDU + güncel sürücü (GPU).
5. Eğer "found": false → tek bir info notu: "Windows partition'ı tespit edilemedi, çift-boot doğrulanamadı."

VERİ ÖZETİ:
${JSON.stringify(summary, null, 2).slice(0, 12000)}

Yanıtta SADECE şu JSON formatını döndür (analyze-raw ile aynı şema):
{
  "suggestions":[
    {
      "title":"...",
      "severity":"critical | warning | info",
      "component":"RAM | CPU | GPU | DISK | NVMe | PSU | MB | THERMAL | OTHER",
      "location":{"label":"...", "dimm_slot":null, "cpu_core":null, "pci_bdf":null, "pcie_lane":null, "psu_rail":null, "nvme_namespace":null, "sata_port":null, "hwmon_path":null},
      "evidence":["BSOD bug check 0x..., WER BucketId=...", "..."],
      "description":"...",
      "recommendation":"..."
    }
  ]
}`;
}

async function analyzeWindowsCrash(payload) {
  if (!geminiPool || geminiPool.isEmpty()) {
    return {
      suggestions: [{
        title: 'AI havuzu kullanılamıyor',
        severity: 'info',
        component: 'OTHER',
        location: { label: 'N/A' },
        evidence: [],
        description: 'Gemini havuzu boş — Windows crash analizi atlandı.',
        recommendation: 'Sunucuda en az 1 Gemini API key tanımlı olduğundan emin olun.',
      }],
      model: null, worker: null,
    };
  }
  const prompt = buildWindowsCrashPrompt(payload);
  const result = await geminiPool.generate(prompt);
  const parsed = parseJsonLoose(result.text || '');
  if (parsed && Array.isArray(parsed.suggestions)) {
    return { suggestions: parsed.suggestions, source: 'gemini', model: result.model, worker: result.workerId };
  }
  return { suggestions: [], source: 'fallback', model: result.model, worker: result.workerId, raw: (result.text || '').slice(0, 2000) };
}

// 12d-bis-endpoint. Windows Crash Harvester — payload alır, AI analizi yapar, kayıt eder
app.post('/api/client/windows-dump', async (req, res) => {
  const body = req.body || {};
  const { hwid, hostname, mac_address } = body;
  if (!hwid) return res.status(400).json({ success: false, error: 'hwid zorunlu' });

  try {
    const ai = await analyzeWindowsCrash(body);

    // Audit log
    if (prisma) {
      try {
        await prisma.log.create({
          data: {
            level: 'info',
            message: `WINDOWS_CRASH_DUMP hwid=${hwid.slice(0, 12)} found=${body.found} dumps=${(body.minidumps || []).length} wer=${(body.wer_reports || []).length} model=${ai.model || 'fallback'} worker=#${ai.worker ?? '-'}`,
            user: 'iso-client',
            source: 'windows-harvester',
          },
        });

        // TestSession olarak kaydet (status: windows_crash_analyzed)
        await prisma.testSession.create({
          data: {
            node_id: hwid,
            hostname: hostname || null,
            mac_address: mac_address || null,
            test_type: 'windows_crash_dump',
            status: 'windows_crash_analyzed',
            started_at: new Date(),
            completed_at: new Date(),
            test_results: {
              found: body.found,
              minidumps: (body.minidumps || []).length,
              wer_reports: (body.wer_reports || []).length,
              evtx_meta: body.evtx_meta || [],
              _ai: { suggestions: ai.suggestions },
              _model: ai.model,
              _worker: ai.worker,
            },
            log_data: JSON.stringify(body).slice(0, 30000),
          },
        });
      } catch (e) {
        console.warn('[windows-dump] DB log hatası:', e.message);
      }
    }

    res.json({
      success: true,
      suggestions: ai.suggestions,
      model: ai.model,
      workerId: ai.worker,
    });
  } catch (err) {
    console.error('[windows-dump] error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// 12e. Register USB with Hardware ID (First time activation)
app.post('/api/usb/register', async (req, res) => {
  const { key, hwid, hostname, mac_address } = req.body;
  
  if (!key || !hwid) {
    return res.status(400).json({ success: false, error: 'Lisans anahtarı ve Hardware ID gerekli' });
  }
  
  try {
    if (!prisma) return res.status(500).json({ error: 'Database not available' });
    
    // Find license by key
    const usbKey = await prisma.usbKey.findUnique({
      where: { key },
      include: { technician: true, iso: true }
    });
    
    if (!usbKey) {
      return res.status(404).json({ success: false, error: 'Geçersiz lisans anahtarı' });
    }
    
    // Check if license is active
    if (!usbKey.is_active) {
      return res.status(403).json({ success: false, error: 'Lisans pasif durumda' });
    }
    
    // Check expiration
    if (usbKey.expires_at && new Date(usbKey.expires_at) < new Date()) {
      return res.status(403).json({ success: false, error: 'Lisans süresi doldu' });
    }
    
    // If HWID already set, verify it matches
    if (usbKey.hwid && usbKey.hwid !== hwid) {
      return res.status(403).json({ 
        success: false, 
        error: 'Bu lisans başka bir USB cihazına kayıtlı. Bu USB kullanamaz.' 
      });
    }
    
    // If no HWID set, lock this license to this USB
    if (!usbKey.hwid) {
      await prisma.usbKey.update({
        where: { id: usbKey.id },
        data: { 
          hwid: hwid,
          last_seen: new Date()
        }
      });
    } else {
      // Just update last_seen
      await prisma.usbKey.update({
        where: { id: usbKey.id },
        data: { last_seen: new Date() }
      });
    }
    
    res.json({
      success: true,
      message: 'Lisans aktive edildi',
      license: {
        key: usbKey.key,
        hwid: hwid,
        iso: usbKey.iso,
        technician: usbKey.technician,
        expires_at: usbKey.expires_at,
        is_locked: true
      }
    });
    
  } catch (err) {
    console.error('USB registration error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// 12f. Verify License (Check HWID match)
app.post('/api/usb/verify', async (req, res) => {
  const { key, hwid } = req.body;
  
  if (!key || !hwid) {
    return res.status(400).json({ success: false, error: 'Lisans anahtarı ve Hardware ID gerekli' });
  }
  
  try {
    if (!prisma) return res.status(500).json({ error: 'Database not available' });
    
    const usbKey = await prisma.usbKey.findUnique({
      where: { key },
      include: { technician: true, iso: true }
    });
    
    if (!usbKey) {
      return res.status(404).json({ success: false, error: 'Geçersiz lisans anahtarı' });
    }
    
    // Check HWID match
    if (usbKey.hwid !== hwid) {
      return res.status(403).json({
        success: false,
        error: 'Bu lisans bu USB cihazına ait değil',
        hwid_mismatch: true
      });
    }
    
    // Check active
    if (!usbKey.is_active) {
      return res.status(403).json({ success: false, error: 'Lisans pasif' });
    }
    
    // Check expiry
    if (usbKey.expires_at && new Date(usbKey.expires_at) < new Date()) {
      return res.status(403).json({ success: false, error: 'Lisans süresi doldu' });
    }
    
    // Update last seen
    await prisma.usbKey.update({
      where: { id: usbKey.id },
      data: { last_seen: new Date() }
    });
    
    res.json({
      success: true,
      valid: true,
      license: {
        key: usbKey.key,
        iso: usbKey.iso,
        technician: usbKey.technician,
        expires_at: usbKey.expires_at,
        days_remaining: usbKey.expires_at 
          ? Math.ceil((new Date(usbKey.expires_at) - new Date()) / (1000 * 60 * 60 * 24))
          : null
      }
    });
    
  } catch (err) {
    console.error('License verification error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// 12g. Get USB HWID info (for admin)
app.get('/api/usb-keys/:id/hwid', authenticateToken, requireAdmin, async (req, res) => {
  try {
    if (!prisma) return res.status(500).json({ error: 'Database not available' });
    
    const usbKey = await prisma.usbKey.findUnique({
      where: { id: parseInt(req.params.id) },
      select: { id: true, key: true, hwid: true, last_seen: true }
    });
    
    if (!usbKey) {
      return res.status(404).json({ error: 'Lisans bulunamadı' });
    }
    
    res.json({
      id: usbKey.id,
      key: usbKey.key,
      hwid: usbKey.hwid || null,
      is_locked: !!usbKey.hwid,
      last_seen: usbKey.last_seen,
      message: usbKey.hwid 
        ? 'Bu lisans bir USB cihazına kilitli'
        : 'Bu lisans henüz bir USB cihazına atanmadı (ilk kullanımda otomatik kilitlenecek)'
    });
    
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 12h. Reset HWID (unlock license from USB - admin only)
app.post('/api/usb-keys/:id/reset-hwid', authenticateToken, requireAdmin, logUserAction('RESET_HWID'), async (req, res) => {
  try {
    if (!prisma) return res.status(500).json({ error: 'Database not available' });
    
    const usbKey = await prisma.usbKey.update({
      where: { id: parseInt(req.params.id) },
      data: { hwid: null, last_seen: null }
    });
    
    res.json({
      success: true,
      message: 'Lisans kilidi kaldırıldı. Yeni USB cihazında kullanılabilir.',
      key: usbKey.key
    });
    
  } catch (err) {
    console.error('HWID reset error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// 12d. Update License (USB Key) - Change ISO, technician, or expiry
app.put('/api/usb-keys/:id', authenticateToken, requireAdmin, logUserAction('UPDATE_USB_KEY'), async (req, res) => {
  try {
    if (!prisma) return res.status(500).json({ error: 'Database not available' });
    
    const { iso_id, technician_id, expires_days, is_active } = req.body;
    const id = parseInt(req.params.id);
    
    // Build update data
    const data = {};
    if (iso_id !== undefined) data.iso_id = iso_id ? parseInt(iso_id) : null;
    if (technician_id !== undefined) data.technician_id = technician_id ? parseInt(technician_id) : null;
    if (is_active !== undefined) data.is_active = is_active;
    
    // Handle expiry
    if (expires_days !== undefined) {
      if (expires_days && parseInt(expires_days) > 0) {
        data.expires_at = new Date(Date.now() + parseInt(expires_days) * 24 * 60 * 60 * 1000);
      } else {
        data.expires_at = null; // Perpetual license
      }
    }
    
    const usbKey = await prisma.usbKey.update({
      where: { id },
      data,
      include: {
        technician: true,
        iso: true
      }
    });
    
    res.json({ 
      success: true, 
      usbKey,
      message: 'Lisans güncellendi'
    });
  } catch (err) { 
    console.error('License update error:', err);
    res.status(500).json({ success: false, error: err.message }); 
  }
});

// 13. License Management (Dynamic License Creation) - Admin only
app.post('/api/licenses/create', authenticateToken, requireAdmin, async (req, res) => {
  const { key, technician_id, expiry_days } = req.body;

  try {
    if (prisma) {
      try {
        // Calculate expiry date
        const expires_at = expiry_days
          ? new Date(Date.now() + expiry_days * 24 * 60 * 60 * 1000)
          : null;

        const license = await prisma.usbKey.create({
          data: {
            key,
            technician_id: parseInt(technician_id),
            is_active: true,
            last_approval: new Date(),
            expires_at
          }
        });

        res.json({ success: true, license });
      } catch (dbErr) {
        res.status(400).json({ success: false, error: dbErr.message });
      }
    } else {
      res.status(500).json({ success: false, error: "Database not available" });
    }
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/licenses', authenticateToken, requireAdmin, async (req, res) => {
  try {
    if (prisma) {
      try {
        const licenses = await prisma.usbKey.findMany({
          include: { technician: true },
          orderBy: { created_at: 'desc' }
        });
        res.json(licenses);
      } catch (dbErr) {
        res.status(500).json({ success: false, error: dbErr.message });
      }
    } else {
      res.json([]);
    }
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/licenses/:id/toggle', authenticateToken, requireAdmin, async (req, res) => {
  const { id } = req.params;

  try {
    if (prisma) {
      try {
        const license = await prisma.usbKey.findUnique({
          where: { id: parseInt(id) }
        });

        if (!license) {
          return res.status(404).json({ success: false, error: "License not found" });
        }

        const updated = await prisma.usbKey.update({
          where: { id: parseInt(id) },
          data: { is_active: !license.is_active }
        });

        res.json({ success: true, license: updated });
      } catch (dbErr) {
        res.status(400).json({ success: false, error: dbErr.message });
      }
    } else {
      res.status(500).json({ success: false, error: "Database not available" });
    }
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.delete('/api/licenses/:id', authenticateToken, requireAdmin, async (req, res) => {
  const { id } = req.params;

  try {
    if (prisma) {
      try {
        await prisma.usbKey.delete({
          where: { id: parseInt(id) }
        });
        res.json({ success: true, message: "License deleted" });
      } catch (dbErr) {
        res.status(400).json({ success: false, error: dbErr.message });
      }
    } else {
      res.status(500).json({ success: false, error: "Database not available" });
    }
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 14. Performance Statistics (Daily/Monthly/Yearly)
app.get('/api/stats/performance', authenticateToken, async (req, res) => {
  try {
    const { period = 'daily' } = req.query;
    let startDate, groupBy;

    const now = new Date();
    switch (period) {
      case 'daily':
        startDate = new Date(now.setHours(0, 0, 0, 0));
        groupBy = 'DATE(timestamp)';
        break;
      case 'monthly':
        startDate = new Date(now.getFullYear(), now.getMonth(), 1);
        groupBy = 'DATE_FORMAT(timestamp, "%Y-%m")';
        break;
      case 'yearly':
        startDate = new Date(now.getFullYear(), 0, 1);
        groupBy = 'YEAR(timestamp)';
        break;
      default:
        startDate = new Date(now.setHours(0, 0, 0, 0));
        groupBy = 'DATE(timestamp)';
    }

    if (prisma) {
      try {
        const sessions = await prisma.testSession.findMany({
          where: { started_at: { gte: startDate } },
          include: { usb_key: { include: { technician: true } } }
        });

        const stats = {
          totalTests: sessions.length,
          completedTests: sessions.filter(s => s.status === 'completed').length,
          failedTests: sessions.filter(s => s.status === 'failed').length,
          byTechnician: {},
          period: period
        };

        sessions.forEach(session => {
          const techName = session.usb_key?.technician?.name || 'Bilinmeyen';
          if (!stats.byTechnician[techName]) {
            stats.byTechnician[techName] = 0;
          }
          stats.byTechnician[techName]++;
        });

        return res.json(stats);
      } catch (dbErr) {
        console.warn("DB Performance stats warning:", dbErr.message);
      }
    }

    // Fallback
    res.json({
      totalTests: 0,
      completedTests: 0,
      failedTests: 0,
      byTechnician: {},
      period: period
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 15. Completed test sessions list (for stat card drill-down + reports tab)
app.get('/api/stats/completed-tests', authenticateToken, async (req, res) => {
  try {
    if (!prisma) return res.json([]);
    const { startDate, endDate, status } = req.query;
    const where = {};
    if (status) where.status = status;
    if (startDate || endDate) {
      where.created_at = {};
      if (startDate) where.created_at.gte = new Date(startDate);
      if (endDate) {
        const end = new Date(endDate);
        end.setHours(23, 59, 59, 999);
        where.created_at.lte = end;
      }
    }
    const sessions = await prisma.testSession.findMany({
      where,
      orderBy: { created_at: 'desc' },
      take: 500,
      include: { usb_key: { include: { technician: true } } }
    });
    res.json(sessions.map(s => ({
      id: s.id,
      hostname: s.hostname || 'Bilinmeyen',
      mac_address: s.mac_address || '-',
      status: s.status,
      progress: s.progress || 0,
      technician: s.usb_key?.technician?.name || 'Bilinmeyen',
      started_at: s.started_at || s.created_at,
      completed_at: s.completed_at || null
    })));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// 16. ISO download with token support
app.get('/api/iso/download', async (req, res) => {
  const token = (req.headers['authorization']?.split(' ')[1]) || req.query.token;
  if (!token) return res.status(401).json({ error: 'Token gerekli' });
  jwt.verify(token, JWT_SECRET, async (err, user) => {
    if (err) return res.status(403).json({ error: 'Geçersiz token' });

    try {
      if (!prisma) return res.status(500).json({ error: 'Database not available' });

      // Pick latest visible ready ISO for caller role.
      const role = user?.role || 'user';
      let whereClause = { status: 'ready' };
      if (role === 'developer') {
        whereClause = { status: 'ready' };
      } else if (role === 'admin') {
        whereClause = {
          status: 'ready',
          OR: [{ visibility: 'public' }, { visibility: 'admin' }]
        };
      } else {
        whereClause = { status: 'ready', visibility: 'public' };
      }

      const latestIso = await prisma.iso.findFirst({
        where: whereClause,
        orderBy: { created_at: 'desc' }
      });

      if (!latestIso) {
        return res.status(404).json({ error: 'İndirilebilir hazır ISO bulunamadı' });
      }

      const resolvedPath = resolveIsoFilePath(latestIso.file_path, latestIso.filename);
      if (!resolvedPath || !fs.existsSync(resolvedPath)) {
        return res.status(404).json({ error: 'ISO dosyası diskte bulunamadı' });
      }

      res.download(resolvedPath, latestIso.filename || 'diagnostic-os.iso');
    } catch (e) {
      res.status(500).json({ error: e?.message || 'ISO indirme hatası' });
    }
  });
});

// 17. System Status
app.get('/api/settings/status', authenticateToken, async (req, res) => {
  const os = require('os');
  const uptime = process.uptime();
  const h = Math.floor(uptime / 3600);
  const m = Math.floor((uptime % 3600) / 60);
  const s = Math.floor(uptime % 60);

  let dbStatus = 'Bağlantı yok';
  let nodeCount = 0;
  let techCount = 0;
  if (prisma) {
    try {
      nodeCount = await prisma.testSession.count();
      techCount = await prisma.technician.count();
      dbStatus = 'Bağlı';
    } catch { dbStatus = 'Hata'; }
  }

  res.json({
    uptime: `${h}s ${m}d ${s}sn`,
    nodeEnv: process.env.NODE_ENV || 'development',
    platform: os.platform(),
    arch: os.arch(),
    cpuCount: os.cpus().length,
    totalMemMB: Math.round(os.totalmem() / 1024 / 1024),
    freeMemMB: Math.round(os.freemem() / 1024 / 1024),
    dbStatus,
    nodeCount,
    techCount,
    geminiKey: geminiPool.isEmpty() ? 'Tanımsız' : `${geminiPool.stats().workersConfigured} worker aktif`,
    geminiPool: geminiPool.stats()
  });
});

// Gemini pool durumu — admin/developer dashboard için
app.get('/api/admin/gemini-pool', authenticateToken, requireAdmin, (req, res) => {
  res.json(geminiPool.stats());
});

// ── Developer Yönetim: IP Ban CRUD ───────────────────────────────────────────
app.get('/api/admin/banned-ips', authenticateToken, requireDeveloper, async (req, res) => {
  try {
    if (!prisma) return res.json([]);
    const rows = await prisma.bannedIp.findMany({ orderBy: { created_at: 'desc' } });
    const now = Date.now();
    res.json(rows.map(r => ({
      ...r,
      expired: r.expires_at ? new Date(r.expires_at).getTime() <= now : false
    })));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/admin/banned-ips', authenticateToken, requireDeveloper, logUserAction('BAN_IP'), async (req, res) => {
  const { ip, reason, expires_at } = req.body;
  if (!ip || !/^[0-9a-fA-F:.]+$/.test(ip.trim())) return res.status(400).json({ error: 'Geçerli bir IP adresi gerekli' });
  try {
    if (!prisma) return res.status(500).json({ error: 'Veritabanı bağlantısı yok' });
    const cleanIp = ip.trim();
    const data = {
      ip: cleanIp,
      reason: (reason || '').trim() || null,
      created_by: req.user.username,
      expires_at: expires_at ? new Date(expires_at) : null
    };
    const row = await prisma.bannedIp.upsert({
      where: { ip: cleanIp },
      update: { reason: data.reason, expires_at: data.expires_at, created_by: data.created_by },
      create: data
    });
    securityLog(`IP banlandı: ${cleanIp} (by ${req.user.username})`, req.user.username);
    await refreshBannedIps();
    res.json(row);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete('/api/admin/banned-ips/:id', authenticateToken, requireDeveloper, logUserAction('UNBAN_IP'), async (req, res) => {
  try {
    if (!prisma) return res.status(500).json({ error: 'Veritabanı bağlantısı yok' });
    const id = parseInt(req.params.id, 10);
    const row = await prisma.bannedIp.findUnique({ where: { id } });
    if (!row) return res.status(404).json({ error: 'Kayıt bulunamadı' });
    await prisma.bannedIp.delete({ where: { id } });
    securityLog(`IP ban kaldırıldı: ${row.ip} (by ${req.user.username})`, req.user.username);
    await refreshBannedIps();
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── Developer Yönetim: Güvenlik logları ──────────────────────────────────────
app.get('/api/admin/security-logs', authenticateToken, requireDeveloper, async (req, res) => {
  try {
    if (!prisma) return res.json([]);
    const level = req.query.level || 'SECURITY';
    const take = Math.min(parseInt(req.query.take, 10) || 200, 500);
    const where = level === 'ALL' ? {} : { level };
    const logs = await prisma.log.findMany({ where, orderBy: { timestamp: 'desc' }, take });
    res.json(logs);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── Developer Yönetim: Lisans özeti ──────────────────────────────────────────
app.get('/api/admin/license-summary', authenticateToken, requireDeveloper, async (req, res) => {
  try {
    if (!prisma) return res.json({ total: 0, active: 0, inactive: 0, expired: 0 });
    const now = new Date();
    const [total, active, inactive, expired] = await Promise.all([
      prisma.usbKey.count(),
      prisma.usbKey.count({ where: { is_active: true } }),
      prisma.usbKey.count({ where: { is_active: false } }),
      prisma.usbKey.count({ where: { expires_at: { not: null, lt: now } } })
    ]);
    res.json({ total, active, inactive, expired });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// 18. App Logs (from DB audit log)
app.get('/api/settings/logs', authenticateToken, async (req, res) => {
  const { level } = req.query;
  try {
    if (!prisma) return res.json([]);
    const where = level ? { level } : {};
    const logs = await prisma.log.findMany({
      where,
      orderBy: { timestamp: 'desc' },
      take: 200
    });
    res.json(logs);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// 19. Docker Container Logs
app.get('/api/settings/docker-logs', authenticateToken, (req, res) => {
  const container = req.query.container || 'api';
  const allowed = ['api', 'db', 'redis'];
  if (!allowed.includes(container)) return res.status(400).json({ error: 'Geçersiz konteyner' });
  exec(`docker logs diagnostic_${container === 'api' ? 'api_dev' : container} --tail 100 2>&1`, (err, stdout, stderr) => {
    const output = (stdout || stderr || '').toString();
    // API container'ında docker CLI/soket yoktur (ISO Lab ile birlikte kaldırıldı).
    // Bu durumda ham "docker: not found" yerine açıklayıcı bir not döndür.
    if (/not found|command not found|cannot connect to the docker daemon/i.test(output) || (err && !output.trim())) {
      return res.json({
        logs: 'Docker logları bu ortamda kullanılamıyor: API konteyneri Docker soketine erişmiyor.\n' +
              'Host üzerinden görüntüleyin:\n' +
              `  docker logs diagnostic_${container === 'api' ? 'api_dev' : container} --tail 100`
      });
    }
    res.json({ logs: output });
  });
});

// 20. ISO Management Endpoints

// Upload a new ISO (developer-only). Büyük dosya multer ile diske stream edilir.
app.post('/api/isos/upload', authenticateToken, requireDeveloper, (req, res) => {
  isoUpload.single('iso')(req, res, async (err) => {
    if (err) {
      const msg = err.code === 'LIMIT_FILE_SIZE' ? 'Dosya çok büyük (maks 16GB)' : (err.message || 'Yükleme hatası');
      return res.status(400).json({ error: msg });
    }
    if (!req.file) return res.status(400).json({ error: 'ISO dosyası gerekli (field: iso)' });
    if (!prisma) {
      // DB yoksa yüklenen dosyayı temizle
      try { fs.unlinkSync(req.file.path); } catch {}
      return res.status(500).json({ error: 'Database not available' });
    }
    try {
      const displayName = (req.body.display_name || '').trim() || req.file.originalname.replace(/\.iso$/i, '');
      const visibility = ['public', 'admin', 'developer'].includes(req.body.visibility) ? req.body.visibility : 'public';
      const iso = await prisma.iso.create({
        data: {
          filename: req.file.filename,
          display_name: displayName,
          file_size: BigInt(req.file.size || 0),
          file_path: req.file.path,
          visibility,
          status: 'ready',
          created_by: req.user.username,
        },
      });
      try {
        await prisma.log.create({ data: { level: 'INFO', message: `ISO yüklendi: ${displayName} (${req.file.filename})`, username: req.user.username } });
      } catch {}
      res.json({ success: true, iso: formatIsoForJson(iso) });
    } catch (e) {
      // Hata olursa diskteki dosyayı temizle
      try { fs.unlinkSync(req.file.path); } catch {}
      const dup = e?.code === 'P2002';
      res.status(dup ? 409 : 500).json({ error: dup ? 'Aynı isimde ISO zaten var' : (e?.message || 'ISO kaydedilemedi') });
    }
  });
});

// List all ISOs (with visibility filtering)
app.get('/api/isos', authenticateToken, async (req, res) => {
  try {
    if (!prisma) return res.json([]);
    
    const userRole = req.user.role;
    let whereClause = {};
    
    // Filter by visibility based on user role
    if (userRole === 'developer') {
      // Developer sees all
      whereClause = {};
    } else if (userRole === 'admin') {
      // Admin sees public + admin + their own
      whereClause = {
        OR: [
          { visibility: 'public' },
          { visibility: 'admin' },
          { visibility: 'developer', created_by: req.user.username }
        ]
      };
    } else {
      // Regular users only see public
      whereClause = { visibility: 'public' };
    }
    
    let isos = await prisma.iso.findMany({
      where: whereClause,
      orderBy: { created_at: 'desc' }
    });
    
    // Filter out missing files and update their status
    const verifiedIsos = [];
    for (const iso of isos) {
      // Skip building/failed ISOs from file check
      if (iso.status === 'building' || iso.status === 'failed') {
        verifiedIsos.push(iso);
        continue;
      }
      
      const fullPath = resolveIsoFilePath(iso.file_path, iso.filename);
      const exists = Boolean(fullPath);
      
      if (exists) {
        // File exists - update status to ready if it's still building or missing
        if (iso.status === 'building' || iso.status === 'missing') {
          // Get actual file size
          let fileSize = iso.file_size;
          try {
            const stats = fs.statSync(fullPath);
            fileSize = stats.size;
          } catch (e) {}
          
          await prisma.iso.update({
            where: { id: iso.id },
            data: { 
              status: 'ready',
              file_size: fileSize
            }
          });
          iso.status = 'ready';
          iso.file_size = fileSize;
        }
      } else {
        // File doesn't exist
        if (iso.status === 'ready') {
          await prisma.iso.update({
            where: { id: iso.id },
            data: { status: 'missing' }
          });
          iso.status = 'missing';
        }
      }
      
      verifiedIsos.push(iso);
    }
    
    const formattedIsos = verifiedIsos.map(iso =>
      formatIsoForJson(iso, {
        can_manage: userRole === 'developer' || userRole === 'admin' || iso.created_by === req.user.username,
        file_exists: iso.status !== 'missing' && iso.status !== 'failed' && iso.status !== 'building'
      })
    );
    
    res.json(formattedIsos);
  } catch (err) {
    console.error('Error fetching ISOs:', err);
    res.status(500).json({ error: err.message });
  }
});

// Download ISO (with visibility check)
app.get('/api/isos/:id/download', authenticateToken, async (req, res) => {
  try {
    if (!prisma) return res.status(500).json({ error: 'Database not available' });
    
    const iso = await prisma.iso.findUnique({
      where: { id: parseInt(req.params.id) }
    });
    
    if (!iso) {
      return res.status(404).json({ error: 'ISO bulunamadı' });
    }
    
    // Check visibility permissions
    const userRole = req.user.role;
    const canDownload = 
      iso.visibility === 'public' ||
      (iso.visibility === 'admin' && ['admin', 'developer'].includes(userRole)) ||
      (iso.visibility === 'developer' && userRole === 'developer') ||
      iso.created_by === req.user.username;
    
    if (!canDownload) {
      return res.status(403).json({ error: 'Bu ISO dosyasına erişim izniniz yok' });
    }
    
    const filePath = resolveIsoFilePath(iso.file_path, iso.filename);
    if (!filePath) {
      return res.status(404).json({ error: 'ISO dosyası diskte bulunamadı' });
    }
    
    const fileStat = fs.statSync(filePath);
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${iso.filename}"`);
    res.setHeader('Content-Length', fileStat.size);
    
    // Stream the file
    const fileStream = fs.createReadStream(filePath);
    fileStream.pipe(res);
    
    // Log download
    console.log(`[ISO DOWNLOAD] ${req.user.username} downloaded ${iso.filename}`);
    
  } catch (err) {
    console.error('Error downloading ISO:', err);
    res.status(500).json({ error: err.message });
  }
});

// Update ISO visibility (admin, developer, or owner)
app.put('/api/isos/:id/visibility', authenticateToken, async (req, res) => {
  try {
    if (!prisma) return res.status(500).json({ error: 'Database not available' });
    
    const { visibility } = req.body;
    const allowedVisibilities = ['public', 'admin', 'developer'];
    
    console.log(`[DEBUG] Visibility update: isoId=${req.params.id}, newVisibility=${visibility}, user=${req.user?.username}, role=${req.user?.role}`);
    
    if (!allowedVisibilities.includes(visibility)) {
      return res.status(400).json({ error: 'Geçersiz visibility değeri' });
    }
    
    // Get the ISO to check ownership
    const iso = await prisma.iso.findUnique({
      where: { id: parseInt(req.params.id) }
    });
    
    if (!iso) {
      return res.status(404).json({ error: 'ISO bulunamadı' });
    }
    
    // Check permissions: admin, developer, or owner can change visibility
    const isOwner = iso.created_by === req.user.username;
    const isAdminOrDev = ['admin', 'developer'].includes(req.user.role);
    
    console.log(`[DEBUG] Permission check: iso.created_by='${iso.created_by}', req.user.username='${req.user.username}', isOwner=${isOwner}, isAdminOrDev=${isAdminOrDev}`);
    
    if (!isOwner && !isAdminOrDev) {
      return res.status(403).json({ error: 'Bu ISO\'nun görünürlüğünü değiştirme yetkiniz yok' });
    }
    
    // Only developer can set visibility to developer
    if (visibility === 'developer' && req.user.role !== 'developer') {
      return res.status(403).json({ error: 'Sadece developer gizli ISO oluşturabilir' });
    }
    
    const updatedIso = await prisma.iso.update({
      where: { id: parseInt(req.params.id) },
      data: { visibility }
    });
    
    res.json({ success: true, iso: formatIsoForJson(updatedIso) });
  } catch (err) {
    console.error('Error updating ISO visibility:', err);
    res.status(500).json({ error: err.message });
  }
});

// Delete ISO (admin, developer, or owner)
app.delete('/api/isos/:id', authenticateToken, async (req, res) => {
  try {
    if (!prisma) return res.status(500).json({ error: 'Database not available' });
    
    console.log(`[DEBUG] Delete ISO: isoId=${req.params.id}, user=${req.user?.username}, role=${req.user?.role}`);
    
    const iso = await prisma.iso.findUnique({
      where: { id: parseInt(req.params.id) }
    });
    
    if (!iso) {
      return res.status(404).json({ error: 'ISO bulunamadı' });
    }
    
    // Check permissions: admin, developer, or owner can delete
    const isOwner = iso.created_by === req.user.username;
    const isAdminOrDev = ['admin', 'developer'].includes(req.user.role);
    
    console.log(`[DEBUG] Delete permission: iso.created_by='${iso.created_by}', req.user.username='${req.user.username}', isOwner=${isOwner}, isAdminOrDev=${isAdminOrDev}`);
    
    if (!isOwner && !isAdminOrDev) {
      return res.status(403).json({ error: 'Bu ISO\'yu silme yetkiniz yok' });
    }
    
    const filePathToDelete = resolveIsoFilePath(iso.file_path, iso.filename);
    if (filePathToDelete) {
      try {
        fs.unlinkSync(filePathToDelete);
        console.log(`[OK] ISO dosyası silindi (fs.unlink): ${filePathToDelete}`);
      } catch (unlinkErr) {
        console.warn(`[UYARI] fs.unlinkSync başarısız oldu (${unlinkErr.message}), Docker container ile silme deneniyor...`);
        // Eğer fs.unlink yetki yetersizliğinden (root sahipliği gibi) patlarsa, docker run ile root yetkilerinde dosyayı siliyoruz.
        const apiContainer = process.env.API_CONTAINER_NAME || 'diagnostic_api_dev';
        try {
          const { execSync } = require('child_process');
          execSync(`docker run --rm --volumes-from ${apiContainer} alpine rm -f /output/${iso.filename}`);
          console.log(`[OK] ISO dosyası Docker (--volumes-from) ile başarıyla temizlendi.`);
        } catch (dockerErr) {
          console.error('[HATA] Dosya Docker ile de silinemedi:', dockerErr.message);
          throw unlinkErr; // İki yöntem de başarısız olursa orijinal hata mesajını fırlat
        }
      }
    }
    
    // Delete from database
    await prisma.iso.delete({
      where: { id: parseInt(req.params.id) }
    });
    
    res.json({ success: true, message: 'ISO silindi' });
  } catch (err) {
    console.error('Error deleting ISO:', err);
    res.status(500).json({ error: err.message });
  }
});

// Helper function to format bytes
function formatBytes(bytes, decimals = 2) {
  if (bytes === 0) return '0 Bytes';
  // Convert BigInt to Number if needed
  const byteValue = typeof bytes === 'bigint' ? Number(bytes) : bytes;
  if (isNaN(byteValue) || byteValue === 0) return '0 Bytes';
  const k = 1024;
  const dm = decimals < 0 ? 0 : decimals;
  const sizes = ['Bytes', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(byteValue) / Math.log(k));
  return parseFloat((byteValue / Math.pow(k, i)).toFixed(dm)) + ' ' + sizes[i];
}

// Serve Central Diagnostic Dashboard static files
app.use(express.static(path.join(__dirname, '../../frontend')));

// ── Auto-Backup Scheduler ────────────────────────────────────────────────────
const autoBackupSettings = {
  enabled: true,
  frequency: 'daily' // 'hourly' | 'daily' | 'weekly'
};

const backupHistory = []; // { timestamp, success, filename, size, error }
const MAX_HISTORY = 50;

const FREQUENCY_MS = { hourly: 3600000, daily: 86400000, weekly: 604800000 };

async function runAutoBackup() {
  if (!prisma) return;
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupDir = path.join(DATA_DIR, 'backups');
  if (!fs.existsSync(backupDir)) fs.mkdirSync(backupDir, { recursive: true });
  const backupFile = path.join(backupDir, `auto-backup-${timestamp}.json.gz`);
  try {
    const [users, technicians, usbKeys, testSessions, inventories, logs, isos] = await Promise.all([
      prisma.user.findMany().then(rows => rows.map(safeUser)),
      prisma.technician.findMany(),
      prisma.usbKey.findMany(),
      prisma.testSession.findMany({ orderBy: { created_at: 'desc' } }),
      prisma.hardwareInventory.findMany({ orderBy: { collected_at: 'desc' } }).catch(() => []),
      prisma.log.findMany({ orderBy: { timestamp: 'desc' } }).catch(() => []),
      prisma.iso.findMany({ orderBy: { created_at: 'desc' } }).catch(() => [])
    ]);
    const data = { version: '2.2', timestamp: new Date().toISOString(), auto: true, users, technicians, usbKeys, testSessions, hardwareInventories: inventories, logs, isos };
    const jsonStr = JSON.stringify(data, (k, v) => typeof v === 'bigint' ? v.toString() : v, 2);
    const buf = zlib.gzipSync(Buffer.from(jsonStr));
    fs.writeFileSync(backupFile, buf);
    const checksum = writeChecksum(backupFile);
    const size = fs.statSync(backupFile).size;
    console.log(`[AUTO-BACKUP] ✓ ${path.basename(backupFile)} (${size} bytes)`);
    backupHistory.unshift({ timestamp: new Date().toISOString(), success: true, filename: path.basename(backupFile), size, checksum });
  } catch (err) {
    console.error('[AUTO-BACKUP] ✗ Failed:', err.message);
    backupHistory.unshift({ timestamp: new Date().toISOString(), success: false, filename: null, size: 0, error: err.message });
  }
  if (backupHistory.length > MAX_HISTORY) backupHistory.length = MAX_HISTORY;
}

let _autoBackupTimer = null;
let _nextRunAt = null;

function scheduleAutoBackup() {
  if (_autoBackupTimer) clearInterval(_autoBackupTimer);
  _nextRunAt = null;
  if (!autoBackupSettings.enabled) return;
  const ms = FREQUENCY_MS[autoBackupSettings.frequency] || FREQUENCY_MS.daily;
  _nextRunAt = new Date(Date.now() + ms);
  _autoBackupTimer = setInterval(() => {
    runAutoBackup();
    _nextRunAt = new Date(Date.now() + ms);
  }, ms);
  console.log(`[AUTO-BACKUP] Scheduler aktif: ${autoBackupSettings.frequency} — ilk çalışma: ${_nextRunAt.toLocaleString('tr-TR')}`);
}

// GET /api/backup/settings — read current scheduler settings + history
app.get('/api/backup/settings', authenticateToken, requireAdmin, (req, res) => {
  res.json({ ...autoBackupSettings, nextRun: _nextRunAt ? _nextRunAt.toISOString() : null, history: backupHistory });
});

// POST /api/backup/settings — update scheduler settings
app.post('/api/backup/settings', authenticateToken, requireAdmin, logUserAction('UPDATE_BACKUP_SETTINGS'), (req, res) => {
  const { enabled, frequency } = req.body;
  if (typeof enabled === 'boolean') autoBackupSettings.enabled = enabled;
  if (['hourly', 'daily', 'weekly'].includes(frequency)) autoBackupSettings.frequency = frequency;
  scheduleAutoBackup();
  res.json({ success: true, ...autoBackupSettings });
});

const PORT = process.env.PORT || 8000;
server.listen(PORT, async () => {
  console.log(`====================================================`);
  console.log(`[ISO PIPELINE VERSION] 2026-05-25-01`);
  console.log(`🚀 CENTRAL DIAGNOSTIC BACKEND RUNNING ON PORT ${PORT}`);
  console.log(`📂 SERVING FRONTEND FROM: ${path.join(__dirname, '../../frontend')}`);
  console.log(`====================================================`);
  // DB hazır olur olmaz şemayı uygula + default kullanıcıları seed et
  setTimeout(async () => {
    await ensureSchema().catch((e) => console.warn('[SCHEMA] ensure error:', e.message));
    seedUsers();
    refreshBannedIps();
  }, 3000);
  // Start auto-backup scheduler
  setTimeout(() => scheduleAutoBackup(), 5000);
  // Banlı IP cache'ini periyodik yenile (mutasyonlarda da elle yenilenir)
  setInterval(() => refreshBannedIps(), 60_000).unref();
});
