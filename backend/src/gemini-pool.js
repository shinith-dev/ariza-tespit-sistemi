// gemini-pool.js — Gemini API çoklu-key worker havuzu + Tier-aware rate limiting
//
// Tasarım kuralları:
//   • API_TIER env değişkeni: "FREE" (default) | "PAID"
//   • Worker = bir API key. Boş slot atlanır (varlığı kontrol edilir, length>10).
//   • Her worker BAĞIMSIZ rate sayaçları tutar:
//       FREE → her worker için 5 RPM (rolling 60s) + 20 RPD (UTC takvim günü)
//       PAID → RPM/RPD limit YOK; sadece HTTP 429 backoff kalır.
//   • Limit dolduğunda istek DÜŞMEZ:
//       - RPM dolu → o worker, en eski istek 60s'yi tamamlayana kadar BEKLER, sonra gönderir.
//       - RPD dolu → o worker bugün için PASİF; istek başka workerlara devredilir.
//       - Tüm workerlar pasif/cooldown → en yakın müsaitlik anına kadar BEKLE (queue).
//   • Exponential backoff: 1s → 2s → 4s → 8s → 16s (max 60s) — 429 veya 5xx sonrası worker'a uygulanır.
//
// Mevcut entegrasyon (server.js) BOZULMAZ:
//   const pool = createGeminiPool({ ... });
//   const result = await pool.generate(prompt, { timeoutMs, model });
//   // result: { text, model, workerId } — aynı imza
//   pool.stats() / pool.isEmpty() — aynı

// Env-konfigüre edilebilir varsayılanlar. gemini-3.1-flash-lite free tier'da
// 15 RPM / 500 RPD destekler; model id'sini GEMINI_MODEL ile override edin.
// Not: 'gemini-flash-latest' geçerli bir alias olduğu için güvenli varsayılandır;
// daha agresif limitler için GEMINI_MODEL=gemini-3.1-flash-lite verin.
const DEFAULT_MODEL = (process.env.GEMINI_MODEL || 'gemini-flash-latest').trim();
const DEFAULT_TIMEOUT_MS = parseInt(process.env.GEMINI_TIMEOUT_MS || '12000', 10);
const FREE_RPM = parseInt(process.env.GEMINI_RPM || '15', 10);
const FREE_RPD = parseInt(process.env.GEMINI_RPD || '500', 10);
const MAX_RETRIES = parseInt(process.env.GEMINI_MAX_RETRIES || '2', 10);
const MIN_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 60_000;
const RATE_WINDOW_MS = 60_000;

function utcDayKey(date = new Date()) {
  return date.toISOString().slice(0, 10); // YYYY-MM-DD (UTC)
}

function createGeminiPool(opts = {}) {
  const envKeys = [
    process.env.GEMINI_API_KEY,
    process.env.GEMINI_API_KEY_2,
    process.env.GEMINI_API_KEY_3,
    process.env.GEMINI_API_KEY_4,
    process.env.GEMINI_API_KEY_5,
  ];

  // Boş slotları atla — sadece dolu key'ler worker olur
  const activeKeys = envKeys
    .map((k, i) => ({ key: (k || '').trim(), slot: i + 1 }))
    .filter(x => x.key.length > 10);

  const tier = (opts.tier || process.env.API_TIER || 'FREE').toUpperCase();
  const isPaid = tier === 'PAID';
  const defaultModel = opts.defaultModel ?? DEFAULT_MODEL;

  console.log(`[gemini-pool] tier=${tier} | ${activeKeys.length}/5 key aktif`);

  const workers = activeKeys.map(({ key, slot }) => ({
    id: slot,
    key,
    keyMasked: key.slice(0, 6) + '...' + key.slice(-4),
    busy: false,
    // RPM penceresi — son N istek zaman damgaları (ms)
    rpmTimestamps: [],
    // RPD sayacı — UTC gün bazlı
    rpdDay: utcDayKey(),
    rpdCount: 0,
    // Backoff state (429/5xx sonrası)
    backoffMs: 0,
    cooldownUntil: 0,
    callsTotal: 0,
    callsFailed: 0,
    lastError: null,
  }));

  const queue = []; // { resolve, reject, fn, attempt }
  let totalCalls = 0;
  let totalFailures = 0;

  // ── Yardımcı: worker'ın RPM/RPD durumunu güncelle ─────────────
  function refreshRateState(w, now) {
    // RPM penceresinden 60s'den eski damgaları at
    const cutoff = now - RATE_WINDOW_MS;
    w.rpmTimestamps = w.rpmTimestamps.filter(t => t > cutoff);
    // UTC gün değiştiyse RPD sıfırla
    const today = utcDayKey(new Date(now));
    if (w.rpdDay !== today) {
      w.rpdDay = today;
      w.rpdCount = 0;
    }
  }

  // ── Worker, şu an istek gönderebilir mi? ─────────────────────
  // null → uygun; sayı → bu kadar ms sonra uygun olur; Infinity → bugün artık değil
  function workerReadyIn(w, now) {
    if (w.busy) return Infinity; // başka istekle meşgul, dispatcher zaten beklemez bu worker'ı
    if (w.cooldownUntil > now) return w.cooldownUntil - now;
    if (isPaid) return 0;
    refreshRateState(w, now);
    if (w.rpdCount >= FREE_RPD) return Infinity; // bugün bitti
    if (w.rpmTimestamps.length >= FREE_RPM) {
      // En eski istek 60s'yi tamamlayınca slot açılır
      const oldest = w.rpmTimestamps[0];
      return Math.max(0, (oldest + RATE_WINDOW_MS) - now);
    }
    return 0;
  }

  // ── Sıradaki müsait worker'ı seç ──────────────────────────────
  // Önce hemen müsait olanlar (waitMs=0), aralarından en az çağırılmış olan.
  function pickWorker(now) {
    let bestImmediate = null;
    let bestSoon = null; // bekleyen ama bugün yapabilecek
    let earliestSoonMs = Infinity;

    for (const w of workers) {
      if (w.busy) continue;
      const waitMs = workerReadyIn(w, now);
      if (waitMs === 0) {
        if (!bestImmediate || w.callsTotal < bestImmediate.callsTotal) bestImmediate = w;
      } else if (waitMs !== Infinity && waitMs < earliestSoonMs) {
        earliestSoonMs = waitMs;
        bestSoon = w;
      }
    }
    return { immediate: bestImmediate, soon: bestSoon, soonMs: earliestSoonMs };
  }

  // ── Dispatcher ────────────────────────────────────────────────
  let waitTimer = null;
  function scheduleWake(ms) {
    if (waitTimer) return;
    waitTimer = setTimeout(() => {
      waitTimer = null;
      dispatch();
    }, Math.min(ms, 30_000)); // periyodik check fail-safe
  }

  function dispatch() {
    if (queue.length === 0) return;
    const now = Date.now();
    const { immediate, soon, soonMs } = pickWorker(now);

    if (!immediate) {
      // Hemen müsait yok — yakında biri açılacaksa bekle
      if (soon && Number.isFinite(soonMs)) {
        scheduleWake(soonMs + 50);
      } else {
        // Hiçbir worker bugün yapamayacak → tüm bekleyenleri reddet (üst katman fallback'a düşsün)
        while (queue.length) {
          const j = queue.shift();
          const e = new Error('Tüm Gemini worker\'ları FREE tier günlük (RPD) limitine ulaştı.');
          e.status = 429;
          e.rpdExhausted = true;
          j.reject(e);
          totalFailures++;
        }
      }
      return;
    }

    const job = queue.shift();
    immediate.busy = true;
    immediate.rpmTimestamps.push(now);
    immediate.rpdCount += 1;
    immediate.callsTotal += 1;
    totalCalls += 1;

    job.fn(immediate)
      .then(value => {
        immediate.busy = false;
        immediate.backoffMs = 0; // başarı → backoff sıfırla
        job.resolve(value);
        process.nextTick(dispatch);
      })
      .catch(err => {
        immediate.busy = false;
        immediate.callsFailed += 1;
        immediate.lastError = err.message;
        totalFailures += 1;

        const status = err.status || 0;
        const retryable = status === 429 || status === 408 || (status >= 500 && status < 600);

        if (retryable) {
          // Exponential backoff
          immediate.backoffMs = immediate.backoffMs === 0
            ? MIN_BACKOFF_MS
            : Math.min(immediate.backoffMs * 2, MAX_BACKOFF_MS);
          immediate.cooldownUntil = Date.now() + immediate.backoffMs;
          console.warn(`[gemini-pool] worker#${immediate.id} cooldown ${immediate.backoffMs}ms (${status})`);

          // İstek hâlâ retry hakkına sahipse kuyruğa baş tarafa al
          const attempt = (job.attempt || 0) + 1;
          if (attempt <= MAX_RETRIES) {
            queue.unshift({ ...job, attempt });
            process.nextTick(dispatch);
            return;
          }
        }

        job.reject(err);
        process.nextTick(dispatch);
      });
  }

  function enqueue(fn) {
    return new Promise((resolve, reject) => {
      queue.push({ fn, resolve, reject, attempt: 0 });
      dispatch();
    });
  }

  // ── Genel API ─────────────────────────────────────────────────
  async function callGemini(prompt, { timeoutMs = DEFAULT_TIMEOUT_MS, model = defaultModel, json = true } = {}) {
    if (workers.length === 0) {
      const err = new Error('Hiçbir GEMINI_API_KEY tanımlı değil — fallback gerekli');
      err.status = 0;
      err.noKeys = true;
      throw err;
    }

    return enqueue(async (worker) => {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
      const controller = new AbortController();
      const t = setTimeout(() => controller.abort(), timeoutMs);
      const generationConfig = {
        temperature: 0.2,
        maxOutputTokens: 2048,
        ...(json ? { responseMimeType: 'application/json' } : {}),
      };
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-goog-api-key': worker.key,
          },
          body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig }),
          signal: controller.signal,
        });
        if (!res.ok) {
          const body = await res.text().catch(() => '');
          const e = new Error(`Gemini HTTP ${res.status}: ${body.slice(0, 180)}`);
          e.status = res.status;
          throw e;
        }
        const data = await res.json();
        const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
        return { text: rawText, model, workerId: worker.id };
      } catch (err) {
        // Timeout (AbortError) → retry-edilebilir say (status 408)
        if (err?.name === 'AbortError') {
          const e = new Error(`Gemini timeout (${timeoutMs}ms)`);
          e.status = 408;
          throw e;
        }
        throw err;
      } finally {
        clearTimeout(t);
      }
    });
  }

  // ── Warmup: başlangıçta her worker'a küçük bir istek atıp bağlantıyı ısıt ──
  // Soğuk-başlangıç latency'sini düşürür. Hatalar yutulur (best-effort).
  async function warmup() {
    if (workers.length === 0) return;
    try {
      await callGemini('ping', { timeoutMs: 8000, json: false });
      console.log('[gemini-pool] warmup tamam — bağlantı ısıtıldı.');
    } catch (e) {
      console.warn('[gemini-pool] warmup atlandı:', e?.message || e);
    }
  }

  return {
    generate: callGemini,
    warmup,
    model: defaultModel,

    stats() {
      const now = Date.now();
      return {
        tier,
        workersConfigured: workers.length,
        workersAvailable: workers.filter(w => !w.busy && workerReadyIn(w, now) === 0).length,
        queueDepth: queue.length,
        totalCalls,
        totalFailures,
        limits: isPaid ? null : { rpm: FREE_RPM, rpd: FREE_RPD, windowMs: RATE_WINDOW_MS },
        workers: workers.map(w => {
          refreshRateState(w, now);
          const waitMs = workerReadyIn(w, now);
          return {
            id: w.id,
            keyMasked: w.keyMasked,
            busy: w.busy,
            cooldownActive: w.cooldownUntil > now,
            cooldownRemainingMs: Math.max(0, w.cooldownUntil - now),
            currentBackoffMs: w.backoffMs,
            rpmUsed: w.rpmTimestamps.length,
            rpmLimit: isPaid ? null : FREE_RPM,
            rpdUsed: w.rpdCount,
            rpdLimit: isPaid ? null : FREE_RPD,
            rpdResetsAt: isPaid ? null : `${utcDayKey(new Date(now + 24*3600*1000))}T00:00:00Z`,
            availableInMs: Number.isFinite(waitMs) ? waitMs : null,
            exhaustedForToday: waitMs === Infinity && !isPaid && w.rpdCount >= FREE_RPD,
            callsTotal: w.callsTotal,
            callsFailed: w.callsFailed,
            lastError: w.lastError,
          };
        }),
      };
    },

    isEmpty() {
      return workers.length === 0;
    },

    tier,
  };
}

module.exports = { createGeminiPool };
