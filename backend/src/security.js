// security.js — Login brute-force koruması (rate-limit + geçici kilit).
// Redis varsa sayaçlar Redis'te tutulur (çok-instance uyumlu), yoksa in-memory.
// Kullanım: const guard = createLoginGuard(); await guard.check(ip, username) ...

const DEFAULTS = {
  // Aynı (ip+kullanıcı) için izinli başarısız deneme sayısı
  maxPerUser: parseInt(process.env.LOGIN_MAX_ATTEMPTS || '5', 10),
  // Aynı IP'den (tüm kullanıcılar) izinli başarısız deneme sayısı (sprey koruması)
  maxPerIp: parseInt(process.env.LOGIN_MAX_ATTEMPTS_IP || '20', 10),
  // Sayaç/kilit penceresi (ms) — bu süre boyunca başarısızlar birikir, dolunca kilit
  windowMs: parseInt(process.env.LOGIN_WINDOW_MS || String(15 * 60 * 1000), 10),
};

function createLoginGuard(opts = {}) {
  const cfg = { ...DEFAULTS, ...opts };

  // ── Opsiyonel Redis ──
  let redisClient = null;
  let redisReady = false;
  if (process.env.REDIS_URL) {
    try {
      const { createClient } = require('redis');
      redisClient = createClient({ url: process.env.REDIS_URL });
      redisClient.on('error', () => { redisReady = false; });
      redisClient.connect()
        .then(() => { redisReady = true; console.log('[security] Redis bağlı (login rate-limit).'); })
        .catch(() => { redisReady = false; console.warn('[security] Redis bağlanamadı, in-memory sayaç kullanılıyor.'); });
    } catch (e) {
      redisClient = null;
    }
  }

  // ── In-memory store (fallback) ──
  const mem = new Map(); // key -> { count, expiresAt }
  const cleanup = setInterval(() => {
    const now = Date.now();
    for (const [k, v] of mem) if (v.expiresAt <= now) mem.delete(k);
  }, 60_000);
  if (cleanup.unref) cleanup.unref();

  function memIncr(key, ttlMs) {
    const now = Date.now();
    let e = mem.get(key);
    if (!e || e.expiresAt <= now) { e = { count: 0, expiresAt: now + ttlMs }; mem.set(key, e); }
    e.count += 1;
    return { count: e.count, ttlMs: Math.max(0, e.expiresAt - now) };
  }
  function memPeek(key) {
    const now = Date.now();
    const e = mem.get(key);
    if (!e || e.expiresAt <= now) return { count: 0, ttlMs: 0 };
    return { count: e.count, ttlMs: Math.max(0, e.expiresAt - now) };
  }

  async function incr(key, ttlMs) {
    if (redisReady) {
      try {
        const count = await redisClient.incr(key);
        if (count === 1) await redisClient.pExpire(key, ttlMs);
        const pttl = await redisClient.pTTL(key);
        return { count, ttlMs: pttl > 0 ? pttl : ttlMs };
      } catch (_) { /* düş in-memory */ }
    }
    return memIncr(key, ttlMs);
  }
  async function peek(key) {
    if (redisReady) {
      try {
        const v = await redisClient.get(key);
        const count = parseInt(v, 10) || 0;
        const pttl = await redisClient.pTTL(key);
        return { count, ttlMs: pttl > 0 ? pttl : 0 };
      } catch (_) { /* düş in-memory */ }
    }
    return memPeek(key);
  }
  async function clearKeys(keys) {
    if (redisReady) {
      try { await redisClient.del(keys); } catch (_) { /* yoksay */ }
    }
    keys.forEach(k => mem.delete(k));
  }

  const userKey = (ip, username) => `login:fail:${ip}:${(username || '').toLowerCase()}`;
  const ipKey = (ip) => `login:fail:ip:${ip}`;

  // İstek öncesi: bu ip/kullanıcı için kilit var mı?
  async function check(ip, username) {
    const [u, i] = await Promise.all([peek(userKey(ip, username)), peek(ipKey(ip))]);
    const locked = u.count >= cfg.maxPerUser || i.count >= cfg.maxPerIp;
    if (!locked) return { allowed: true };
    const ttlMs = Math.max(u.ttlMs, i.ttlMs);
    return { allowed: false, retryAfter: Math.ceil(ttlMs / 1000) };
  }

  // Başarısız giriş kaydı → sayaçları artır, kilit oluşursa bildir.
  async function recordFailure(ip, username) {
    const [u, i] = await Promise.all([
      incr(userKey(ip, username), cfg.windowMs),
      incr(ipKey(ip), cfg.windowMs),
    ]);
    const lockedNow = u.count >= cfg.maxPerUser || i.count >= cfg.maxPerIp;
    return { userCount: u.count, ipCount: i.count, lockedNow };
  }

  // Başarılı giriş → ilgili sayaçları sıfırla.
  async function recordSuccess(ip, username) {
    await clearKeys([userKey(ip, username), ipKey(ip)]);
  }

  return { check, recordFailure, recordSuccess, config: cfg };
}

module.exports = { createLoginGuard };
