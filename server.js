// Monitoring Bali Timur: server mandiri untuk AzzuraPanel (STB/Raspberry Pi)
// dan VPS biasa. Jalan di Bun (bun:sqlite) dan Node.js 22+ (node:sqlite).
// Express + xlsx + SQLite bawaan runtime. Tanpa build step.
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const XLSX = require('xlsx');

const IS_BUN = typeof Bun !== 'undefined';
const VERSION = '1.3.1';
function openDatabase(file) {
  if (IS_BUN) {
    const { Database } = require('bun:sqlite');
    const raw = new Database(file);
    return {
      exec: (sql) => raw.exec(sql),
      prepare: (sql) => {
        const stmt = raw.query(sql);
        return {
          get: (...p) => stmt.get(...p) ?? undefined,
          all: (...p) => stmt.all(...p),
          run: (...p) => stmt.run(...p),
        };
      },
    };
  }
  const { DatabaseSync } = require('node:sqlite');
  return new DatabaseSync(file);
}

// ---------- Konfigurasi (.env sederhana, env panel didahulukan) ----------
const ROOT = __dirname;
try {
  for (const line of fs.readFileSync(path.join(ROOT, '.env'), 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
} catch (_) { /* .env tidak wajib ada */ }
const PORT = parseInt(process.env.PORT || '3000', 10);
const SESSION_SECRET = process.env.SESSION_SECRET || 'ganti-session-secret-ini-di-env';
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(ROOT, 'data');
const TZ = 'Asia/Makassar';
const KABUPATEN = ['BANGLI', 'GIANYAR', 'KARANGASEM', 'KLUNGKUNG'];
// Auto logout setelah diam. Bawaan 30 menit dengan peringatan 1 menit
// sebelumnya. Variabel milidetik hanya untuk pengujian batas pendek;
// pemakaian normal tidak perlu mengisinya.
const envMs = (name, fallback) => {
  const n = parseInt(process.env[name] || '', 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};
const SESSION_IDLE_MS = envMs('SESSION_IDLE_TIMEOUT_MS', 30 * 60 * 1000);
const SESSION_IDLE_WARN_MS = Math.min(
  envMs('SESSION_IDLE_WARN_MS', 60 * 1000),
  Math.max(1000, Math.floor(SESSION_IDLE_MS / 2)),
);
const sessionIdleConfig = () => ({ timeoutMs: SESSION_IDLE_MS, warnBeforeMs: SESSION_IDLE_WARN_MS });
const sessionIdleLabel = () => SESSION_IDLE_MS >= 60 * 1000
  ? `${Math.round(SESSION_IDLE_MS / 60000)} menit`
  : `${Math.round(SESSION_IDLE_MS / 1000)} detik`;

// ---------- Database ----------
fs.mkdirSync(DATA_DIR, { recursive: true });
const db = openDatabase(path.join(DATA_DIR, 'monitoring.db'));
db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL DEFAULT '', pass_hash TEXT NOT NULL, salt TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('superadmin','admin','sf','viewer')),
  sf_name TEXT NOT NULL DEFAULT '', email TEXT NOT NULL DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1,
  failed_attempts INTEGER NOT NULL DEFAULT 0, locked_until INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id),
  expires_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT, periode TEXT NOT NULL, label TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'upload', data TEXT NOT NULL,
  created_by TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE INDEX IF NOT EXISTS idx_snapshots_periode ON snapshots (periode, id);
CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY, value TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS otp_challenges (
  token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id),
  code_hash TEXT NOT NULL, expires_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0, resends INTEGER NOT NULL DEFAULT 0,
  last_sent_at INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL DEFAULT 0);
`);


// Migrasi database lama: role 'superadmin' (Admin Utama) belum dikenal.
{
  const schema = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='users'").get();
  if (schema && !schema.sql.includes("'superadmin'")) {
    db.exec(`
      PRAGMA foreign_keys = OFF; BEGIN;
      CREATE TABLE users_baru (
        id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL DEFAULT '', pass_hash TEXT NOT NULL, salt TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('superadmin','admin','sf','viewer')),
        sf_name TEXT NOT NULL DEFAULT '', active INTEGER NOT NULL DEFAULT 1,
        failed_attempts INTEGER NOT NULL DEFAULT 0, locked_until INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now')));
      INSERT INTO users_baru SELECT * FROM users;
      DROP TABLE users; ALTER TABLE users_baru RENAME TO users; COMMIT;
      PRAGMA foreign_keys = ON;`);
  }
  const hasSuper = db.prepare("SELECT COUNT(*) c FROM users WHERE role = 'superadmin'").get().c;
  if (!hasSuper) {
    db.prepare(`UPDATE users SET role = 'superadmin'
      WHERE id = (SELECT id FROM users WHERE role = 'admin' ORDER BY id LIMIT 1)`).run();
  }
}


// Migrasi database lama: kolom email untuk OTP Admin.
{
  const cols = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
  if (!cols.includes('email')) db.exec("ALTER TABLE users ADD COLUMN email TEXT NOT NULL DEFAULT ''");
}

// Migrasi database lama: aktivitas terakhir sesi untuk auto logout.
// Sesi lama bernilai 0 dan baru mulai dihitung dari aktivitas pertama
// setelah update, jadi tidak ada logout massal saat versi baru dipasang.
{
  const cols = db.prepare('PRAGMA table_info(sessions)').all().map((c) => c.name);
  if (!cols.includes('last_seen_at')) {
    db.exec('ALTER TABLE sessions ADD COLUMN last_seen_at INTEGER NOT NULL DEFAULT 0');
  }
}

// ---------- Helper umum ----------
const clean = (v) => String(v ?? '').trim();
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const nowMs = () => Date.now();
function todayWita() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}
function hashPassword(password, salt) {
  return crypto.pbkdf2Sync(password, salt, 120000, 32, 'sha256').toString('hex');
}
function tokenHash(token) { return crypto.createHmac('sha256', SESSION_SECRET).update(token).digest('hex'); }
function err(res, status, message, code) {
  return res.status(status).json({ ok: false, error: message, ...(code ? { code } : {}) });
}
const normKab = (v) => {
  const k = clean(v).toUpperCase().replace(/\s+/g, ' ');
  return k === 'KARANG ASEM' ? 'KARANGASEM' : k;
};
const titleKab = (k) => k === 'KARANGASEM' ? 'Karangasem' : k.charAt(0) + k.slice(1).toLowerCase();
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const emailValid = (v) => EMAIL_RE.test(clean(v));
function maskEmail(email) {
  const [nama, domain] = clean(email).split('@');
  if (!domain) return clean(email);
  return `${nama.slice(0, 1)}***@${domain}`;
}

// ---------- OTP email Brevo (khusus Admin dan Admin Utama) ----------
// Kunci API hanya tersimpan di database server. Ke browser hanya dikirim
// bentuk tersamar; kunci utuh tidak pernah masuk respons, log, atau repo.
const otpDisabledByEnv = () => /^(1|true|yes)$/i.test(clean(process.env.OTP_DISABLED));
function getSetting(key, fallback = '') {
  const row = db.prepare('SELECT value FROM app_settings WHERE key = ?').get(key);
  return row ? row.value : fallback;
}
function setSetting(key, value) {
  db.prepare('INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, String(value ?? ''));
}
function otpSettings() {
  return {
    enabled: getSetting('otp_enabled', '0') === '1',
    apiKey: getSetting('brevo_api_key', ''),
    senderEmail: getSetting('brevo_sender_email', ''),
    senderName: getSetting('brevo_sender_name', 'Monitoring Bali Timur') || 'Monitoring Bali Timur',
  };
}
const otpConfigured = (cfg) => Boolean(cfg.apiKey && emailValid(cfg.senderEmail));
function publicOtpSettings() {
  const cfg = otpSettings();
  return {
    enabled: cfg.enabled,
    hasApiKey: Boolean(cfg.apiKey),
    apiKeyMasked: cfg.apiKey ? `••••${cfg.apiKey.slice(-4)}` : '',
    senderEmail: cfg.senderEmail,
    senderName: cfg.senderName,
    configured: otpConfigured(cfg),
    disabledByEnv: otpDisabledByEnv(),
  };
}
const otpRequiredFor = (user) => {
  if (!user || !['admin', 'superadmin'].includes(user.role)) return false;
  if (otpDisabledByEnv() || !emailValid(user.email)) return false;
  const cfg = otpSettings();
  return cfg.enabled && otpConfigured(cfg);
};
async function kirimEmailBrevo({ to, toName, subject, text }) {
  const cfg = otpSettings();
  if (!otpConfigured(cfg)) {
    const e = new Error('Pengaturan Brevo belum lengkap. Isi kunci API dan email pengirim dulu.');
    e.status = 0;
    throw e;
  }
  const url = clean(process.env.BREVO_API_URL) || 'https://api.brevo.com/v3/smtp/email';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'api-key': cfg.apiKey, 'Content-Type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        sender: { name: cfg.senderName, email: cfg.senderEmail },
        to: [{ email: to, name: toName || to }],
        subject,
        textContent: text,
      }),
      signal: controller.signal,
    });
  } catch (e) {
    const errKirim = new Error(e && e.name === 'AbortError'
      ? 'Brevo terlalu lama menjawab. Periksa koneksi internet STB, lalu coba lagi.'
      : 'Tidak bisa menghubungi Brevo. Periksa koneksi internet STB, lalu coba lagi.');
    errKirim.status = 0;
    throw errKirim;
  } finally {
    clearTimeout(timer);
  }
  const raw = await res.text().catch(() => '');
  let data = {};
  try { data = JSON.parse(raw); } catch (_) { /* respons bukan JSON */ }
  if (!res.ok) {
    const detail = clean(data.message || data.code || '');
    const e = new Error(`Brevo menolak pengiriman (HTTP ${res.status})${detail ? ': ' + detail : ''}. Periksa kunci API, email pengirim yang sudah terverifikasi, dan otorisasi IP di Brevo.`);
    e.status = res.status;
    throw e;
  }
  return { status: res.status, messageId: data.messageId || '' };
}
const otpCodeHash = (userId, code) => crypto.createHmac('sha256', SESSION_SECRET).update(`otp:${userId}:${code}`).digest('hex');
async function buatTantanganOtp(user) {
  db.prepare('DELETE FROM otp_challenges WHERE expires_at < ?').run(nowMs() - 30 * 60 * 1000);
  db.prepare('DELETE FROM otp_challenges WHERE user_id = ?').run(user.id);
  const token = crypto.randomBytes(32).toString('hex');
  const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  db.prepare(`INSERT INTO otp_challenges
    (token_hash, user_id, code_hash, expires_at, attempts, resends, last_sent_at, created_at)
    VALUES (?, ?, ?, ?, 0, 0, ?, ?)`)
    .run(tokenHash(token), user.id, otpCodeHash(user.id, code), nowMs() + 5 * 60 * 1000, nowMs(), nowMs());
  let deliveryError = '';
  try {
    await kirimEmailBrevo({
      to: user.email,
      toName: user.name,
      subject: 'Kode masuk Monitoring Bali Timur',
      text: `Kode masuk kamu: ${code}\n\nKode berlaku 5 menit dan hanya bisa dipakai sekali. Bila kamu tidak sedang masuk, abaikan email ini dan ganti password akunmu.`,
    });
  } catch (e) {
    deliveryError = e.message;
    // Pengiriman gagal: kirim ulang boleh langsung, tidak menunggu jeda.
    db.prepare('UPDATE otp_challenges SET last_sent_at = 0 WHERE token_hash = ?').run(tokenHash(token));
  }
  return { token, deliveryError };
}

// ---------- Backup database harian (rotasi 14 hari) ----------
const BACKUP_DIR = path.join(DATA_DIR, 'backup');
const backupEnabled = () => !/^(1|true|yes)$/i.test(clean(process.env.BACKUP_DISABLED));
const backupRetentionDays = () => {
  const n = parseInt(process.env.BACKUP_RETENTION_DAYS || '14', 10);
  return Number.isFinite(n) && n > 0 ? n : 14;
};
const BACKUP_NAME_RE = /^monitoring-(\d{4}-\d{2}-\d{2})\.db$/;
function listBackups() {
  let names = [];
  try { names = fs.readdirSync(BACKUP_DIR); } catch (_) { return []; }
  return names.map((name) => {
    const m = name.match(BACKUP_NAME_RE);
    if (!m) return null;
    try {
      const st = fs.statSync(path.join(BACKUP_DIR, name));
      return { name, date: m[1], size: st.size, modifiedAt: st.mtime.toISOString() };
    } catch (_) { return null; }
  }).filter(Boolean).sort((a, b) => b.date.localeCompare(a.date));
}
function rotateBackups() {
  const cutoff = new Date(todayWita() + 'T00:00:00Z');
  cutoff.setUTCDate(cutoff.getUTCDate() - (backupRetentionDays() - 1));
  const cutoffText = cutoff.toISOString().slice(0, 10);
  let removed = 0;
  for (const b of listBackups()) {
    if (b.date < cutoffText) {
      try { fs.unlinkSync(path.join(BACKUP_DIR, b.name)); removed++; } catch (_) {}
    }
  }
  return removed;
}
function createBackup({ force = false } = {}) {
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const date = todayWita();
  const name = `monitoring-${date}.db`;
  const target = path.join(BACKUP_DIR, name);
  if (!force && fs.existsSync(target)) {
    rotateBackups();
    return { created: false, name, date, backups: listBackups() };
  }
  const tmp = path.join(BACKUP_DIR, `.tmp-${process.pid}-${Date.now()}.db`);
  try {
    db.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
    fs.renameSync(tmp, target);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (_) {}
    throw e;
  }
  const removed = rotateBackups();
  const info = listBackups().find((b) => b.name === name);
  return { created: true, name, date, size: info ? info.size : 0, removed, backups: listBackups() };
}
function runDailyBackup() {
  if (!backupEnabled()) return;
  try {
    const r = createBackup();
    if (r.created) console.log(`Backup harian dibuat: data/backup/${r.name}`);
  } catch (e) { console.error('Backup harian gagal:', e.message); }
}

// ---------- Mesin hitung monitoring ----------
// Semua angka dihitung dari outlet snapshot + rate/threshold pengaturan,
// bukan disalin dari sheet laporan, supaya perubahan rate langsung berlaku.
// Rate awal nol: rate sebenarnya terbaca dari sheet Manfee file master
// saat upload, lalu bisa diubah Admin di menu Manfee.
const DEFAULT_RATES = {
  perdana_high: { ge5: 0, ge11: 0, ge21: 0, ge40: 0 },
  voucher_high: { ge10: 0, ge21: 0, ge51: 0, ge100: 0 },
  outlet_aktif_high: { ge2: 0, ge5: 0, ge11: 0, ge21: 0, ge51: 0, ge101: 0, ge151: 0 },
  omzet_high: { status1: 0, status2: 0, status3: 0 },
};
const DEFAULT_THRESHOLDS = {
  perdana_sa: [0, 1, 5, 11, 21, 40],
  voucher_vf: [0, 1, 10, 21, 51, 100],
  outlet_aktif_trx: [0, 2, 5, 11, 21, 51, 101, 151],
  omzet_growth_status: { status1_min: 0.05, status2_min: 0.21, status3_min: 0.35 },
};
function settingsOf(data) {
  return {
    rates: { ...structuredClone(DEFAULT_RATES), ...(data.rates || {}) },
    thresholds: { ...structuredClone(DEFAULT_THRESHOLDS), ...(data.thresholds || {}) },
  };
}
// Indeks tier: batas bawah tiap tier dari thresholds, rate sejajar indeksnya.
function tierIndex(value, bounds) {
  let idx = 0;
  bounds.forEach((b, i) => { if (value >= b) idx = i; });
  return idx;
}
function rateLadder(rates, thresholds) {
  const t = thresholds;
  return {
    perdana: {
      bounds: t.perdana_sa,
      rates: [0, 0, rates.perdana_high.ge5, rates.perdana_high.ge11, rates.perdana_high.ge21, rates.perdana_high.ge40],
      labels: ['Tier 0', '1-4', '>=5', '>=11', '>=21', '>=40'],
    },
    voucher: {
      bounds: t.voucher_vf,
      rates: [0, 0, rates.voucher_high.ge10, rates.voucher_high.ge21, rates.voucher_high.ge51, rates.voucher_high.ge100],
      labels: ['Tier 0', '1-9', '>=10', '>=21', '>=51', '>=100'],
    },
    aktif: {
      bounds: t.outlet_aktif_trx,
      rates: [0, rates.outlet_aktif_high.ge2, rates.outlet_aktif_high.ge5, rates.outlet_aktif_high.ge11,
        rates.outlet_aktif_high.ge21, rates.outlet_aktif_high.ge51, rates.outlet_aktif_high.ge101, rates.outlet_aktif_high.ge151],
      labels: ['<2', '>=2', '>=5', '>=11', '>=21', '>=51', '>=101', '>=151'],
    },
    omzet: {
      bounds: [0, 1, 2, 3],
      rates: [0, rates.omzet_high.status1, rates.omzet_high.status2, rates.omzet_high.status3],
      labels: ['Status 0', 'Status 1', 'Status 2', 'Status 3'],
    },
  };
}
function outletManfee(o, ladder) {
  const perdana = ladder.perdana.rates[tierIndex(o.sa, ladder.perdana.bounds)] || 0;
  const voucher = ladder.voucher.rates[tierIndex(o.vf, ladder.voucher.bounds)] || 0;
  const aktif = ladder.aktif.rates[tierIndex(o.trx_total, ladder.aktif.bounds)] || 0;
  const omzet = ladder.omzet.rates[Math.min(3, Math.max(0, o.omzet_status || 0))] || 0;
  return { perdana, voucher, aktif, omzet, tanpaOmzet: perdana + voucher + aktif, total: perdana + voucher + aktif + omzet };
}
// Kurang berapa lagi ke tier berikut dan potensi tambahan manfee-nya.
function nextTier(value, spec) {
  const idx = tierIndex(value, spec.bounds);
  if (idx >= spec.bounds.length - 1) return null;
  return {
    kurang: spec.bounds[idx + 1] - value,
    target: spec.bounds[idx + 1],
    label: spec.labels[idx + 1],
    potensi: (spec.rates[idx + 1] || 0) - (spec.rates[idx] || 0),
  };
}
function summarize(outlets, ladder) {
  const s = {
    outlet: outlets.length, simpati: 0, byu: 0, sa: 0, vf: 0,
    oaSimpati: 0, oaByu: 0, oaSa: 0, oaVf: 0, oaCashless: 0,
    tier0Perdana: 0, tier0Voucher: 0, sa14: 0, aktifLt2: 0, omzetStatus0: 0,
    manfee: { perdana: 0, voucher: 0, aktif: 0, omzet: 0, tanpaOmzet: 0, total: 0 },
    tierPerdana: ladder.perdana.labels.map(() => 0),
    tierVoucher: ladder.voucher.labels.map(() => 0),
    tierAktif: ladder.aktif.labels.map(() => 0),
    tierOmzet: ladder.omzet.labels.map(() => 0),
  };
  for (const o of outlets) {
    s.simpati += o.simpati; s.byu += o.byu; s.sa += o.sa; s.vf += o.vf;
    if (o.simpati >= 1) s.oaSimpati++;
    if (o.byu >= 1) s.oaByu++;
    if (o.sa >= 1) s.oaSa++;
    if (o.vf >= 1) s.oaVf++;
    if (o.sa + o.vf >= 2) s.oaCashless++;
    if (o.sa === 0) s.tier0Perdana++;
    if (o.vf === 0) s.tier0Voucher++;
    if (o.sa >= 1 && o.sa < ladder.perdana.bounds[2]) s.sa14++;
    if (o.trx_total < ladder.aktif.bounds[1]) s.aktifLt2++;
    if (!o.omzet_status) s.omzetStatus0++;
    const m = outletManfee(o, ladder);
    for (const k of Object.keys(s.manfee)) s.manfee[k] += m[k];
    s.tierPerdana[tierIndex(o.sa, ladder.perdana.bounds)]++;
    s.tierVoucher[tierIndex(o.vf, ladder.voucher.bounds)]++;
    s.tierAktif[tierIndex(o.trx_total, ladder.aktif.bounds)]++;
    s.tierOmzet[Math.min(3, Math.max(0, o.omzet_status || 0))]++;
  }
  const pct = (a) => s.outlet ? a / s.outlet : 0;
  s.ratio = { simpati: pct(s.oaSimpati), byu: pct(s.oaByu), sa: pct(s.oaSa), vf: pct(s.oaVf), cashless: pct(s.oaCashless) };
  s.gap = {
    simpati: s.outlet - s.oaSimpati, byu: s.outlet - s.oaByu, sa: s.outlet - s.oaSa,
    vf: s.outlet - s.oaVf, cashless: s.outlet - s.oaCashless,
  };
  return s;
}
function groupSummary(outlets, ladder, keyFn) {
  const groups = new Map();
  for (const o of outlets) {
    const k = keyFn(o);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(o);
  }
  return [...groups.entries()].map(([key, list]) => ({ key, ...summarize(list, ladder) }));
}
// Outlet yang terlihat user: SF hanya miliknya, ditegakkan server.
function scopedOutlets(user, data) {
  const outlets = data.outlets || [];
  if (user.role === 'sf') return outlets.filter((o) => o.sf === user.sf_name);
  return outlets;
}
function loadSnapshot(req) {
  const id = parseInt(req.query.snapshot || req.body?.snapshot || '', 10);
  let row;
  if (Number.isFinite(id) && id > 0) row = db.prepare('SELECT * FROM snapshots WHERE id = ?').get(id);
  if (!row) row = db.prepare('SELECT * FROM snapshots ORDER BY periode DESC, id DESC LIMIT 1').get();
  if (!row) return null;
  return { id: row.id, periode: row.periode, label: row.label, source: row.source, createdAt: row.created_at, data: JSON.parse(row.data) };
}
function snapshotMeta(snap) {
  return {
    id: snap.id, periode: snap.periode, label: snap.label, source: snap.source,
    freshness: snap.data.freshness || {}, sumberFile: snap.data.sumber_file || '',
  };
}

// ---------- Aplikasi & sesi ----------
const app = express();
// Upload file master dikirim biner langsung (bukan base64 dalam JSON yang
// membengkak sepertiga dan menggandakan memori di STB). Jalur JSON lama
// tetap diterima untuk klien lama. Batas 25 MB jauh di atas file master
// yang wajar; file lebih besar ditolak dengan pesan jelas, bukan generik.
app.use('/api/upload/preview', express.raw({ type: 'application/octet-stream', limit: '25mb' }));
app.use(express.json({ limit: '40mb' }));
app.use((e, req, res, next) => {
  if (e && e.type === 'entity.too.large') {
    return err(res, 413, 'File terlalu besar untuk diupload (batas 25 MB). Periksa file master yang dipilih, lalu coba lagi.');
  }
  if (e && e.type === 'entity.parse.failed') {
    return err(res, 400, 'Permintaan tidak terbaca server. Muat ulang halaman, lalu coba lagi.');
  }
  return next(e);
});
app.use(express.static(path.join(ROOT, 'public'), {
  setHeaders(res, filePath) {
    if (filePath.endsWith('manifest.webmanifest')) res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
    if (filePath.endsWith('sw.js')) res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    // index/sw/manifest selalu revalidasi. app.js/style.css di index.html
    // memakai query versi (?v=...), jadi boleh di-cache lama dan otomatis
    // berganti alamat setiap update. Font/ikon tidak berubah, cache lama.
    const url = (res.req && res.req.url) || '';
    if (/(index\.html|sw\.js|manifest\.webmanifest)$/.test(filePath)) {
      res.setHeader('Cache-Control', 'no-cache');
    } else if (/(app\.js|style\.css)$/.test(filePath) && url.includes('?v=')) {
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    } else if (/\.(woff2|png)$/.test(filePath)) {
      res.setHeader('Cache-Control', 'public, max-age=2592000, immutable');
    } else if (/(app\.js|style\.css)$/.test(filePath)) {
      res.setHeader('Cache-Control', 'no-cache');
    }
  },
}));

function sessionToken(req) {
  const auth = req.headers.authorization || '';
  if (auth.startsWith('Bearer ')) return auth.slice(7);
  if (req.headers.cookie) {
    const m = req.headers.cookie.match(/(?:^|;\s*)sesi=([^;]+)/);
    if (m) {
      try { return decodeURIComponent(m[1]); } catch (_) { return m[1]; }
    }
  }
  return '';
}
// Periksa sesi sekaligus batas diamnya. Request API yang sah adalah
// aktivitas user, jadi last_seen_at diperbarui (ditulis paling sering
// sekali per detik). Sesi lama hasil migrasi bernilai 0: hitungan baru
// mulai dari request pertama setelah update. Lewat batas diam, sesi
// dihapus di server sehingga token lama tidak bisa dipakai lagi.
function inspectSession(req, { touch = true, forceTouch = false, activityAt = null } = {}) {
  const token = sessionToken(req);
  if (!token) return { user: null };
  const hash = tokenHash(token);
  const row = db.prepare(
    `SELECT u.*, s.expires_at AS session_expires_at, s.last_seen_at AS session_last_seen_at
     FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND u.active = 1`
  ).get(hash);
  if (!row) return { user: null };
  const now = nowMs();
  if (row.session_expires_at <= now) {
    db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hash);
    return { user: null };
  }
  const lastSeen = Number(row.session_last_seen_at || 0);
  // Klien menyinkronkan aktivitas paling sering semenit sekali dan
  // mengirim waktu aktivitas sebenarnya. Aktivitas yang terjadi sebelum
  // batas diam tetap sah walau sinkronnya tiba sesudah batas itu.
  const reported = Number(activityAt);
  const reportedValid = Number.isFinite(reported) && reported > lastSeen && reported <= now + 5000;
  const effectiveLastSeen = reportedValid ? Math.min(reported, now) : lastSeen;
  if (lastSeen > 0 && now - effectiveLastSeen >= SESSION_IDLE_MS) {
    db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hash);
    return { user: null, idleExpired: true };
  }
  if (touch && (forceTouch || lastSeen === 0 || effectiveLastSeen > lastSeen || now - lastSeen >= 1000)) {
    const newLastSeen = activityAt == null ? now : effectiveLastSeen;
    if (newLastSeen > lastSeen) {
      db.prepare('UPDATE sessions SET last_seen_at = ? WHERE token_hash = ?').run(newLastSeen, hash);
      row.session_last_seen_at = newLastSeen;
    }
  }
  return { user: row, lastSeenAt: Number(row.session_last_seen_at || now) };
}
function currentUser(req, options) {
  return inspectSession(req, options).user;
}
const idleExpiredMessage = () =>
  `Sesi berakhir karena tidak aktif selama ${sessionIdleLabel()}. Silakan masuk lagi.`;
function requireRole(...roles) {
  return (req, res, next) => {
    const { user, idleExpired } = inspectSession(req);
    if (!user) {
      return idleExpired
        ? err(res, 401, idleExpiredMessage(), 'session_idle')
        : err(res, 401, 'Silakan masuk lagi.');
    }
    const allowed = roles.includes(user.role) || (user.role === 'superadmin' && roles.includes('admin'));
    if (roles.length && !allowed) return err(res, 403, 'Akun ini tidak bisa membuka menu tersebut.');
    req.user = user;
    next();
  };
}
const publicUser = (u) => ({ id: u.id, username: u.username, name: u.name, role: u.role, sfName: u.sf_name, email: u.email || '', active: !!u.active });
function startSession(res, userId) {
  const token = crypto.randomBytes(32).toString('hex');
  const now = nowMs();
  const expires = now + 30 * 24 * 3600 * 1000;
  db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at, last_seen_at) VALUES (?, ?, ?, ?)')
    .run(tokenHash(token), userId, expires, now);
  res.setHeader('Set-Cookie', `sesi=${encodeURIComponent(token)}; HttpOnly; Path=/; Max-Age=${30 * 24 * 3600}; SameSite=Lax`);
  return token;
}

app.get('/api/bootstrap', (req, res) => {
  const userCount = db.prepare('SELECT COUNT(*) c FROM users').get().c;
  const { user, idleExpired } = inspectSession(req);
  // Snapshot ikut di bootstrap supaya boot cukup satu request API
  // (di STB tiap request terasa), bukan bootstrap lalu snapshots.
  const snapshots = user
    ? db.prepare('SELECT id, periode, label, source, created_by, created_at FROM snapshots ORDER BY periode DESC, id DESC').all()
      .map((r) => ({ id: r.id, periode: r.periode, label: r.label, source: r.source, createdBy: r.created_by, createdAt: r.created_at }))
    : [];
  res.json({
    ok: true, needsSetup: userCount === 0, user: user ? publicUser(user) : null,
    snapshots, version: VERSION, sessionIdle: sessionIdleConfig(),
    ...(idleExpired ? { sessionExpired: true, sessionExpiredMessage: idleExpiredMessage() } : {}),
  });
});
app.post('/api/setup', (req, res) => {
  const userCount = db.prepare('SELECT COUNT(*) c FROM users').get().c;
  if (userCount > 0) return err(res, 400, 'Akun Admin pertama sudah dibuat. Silakan masuk.');
  const username = clean(req.body?.username).toLowerCase();
  const name = clean(req.body?.name) || username;
  const email = clean(req.body?.email).toLowerCase();
  const password = String(req.body?.password || '');
  if (!/^[a-z0-9._-]{3,32}$/.test(username)) return err(res, 400, 'Username 3-32 karakter: huruf kecil, angka, titik, strip, atau garis bawah.');
  if (password.length < 8) return err(res, 400, 'Password minimal 8 karakter.');
  if (email && !emailValid(email)) return err(res, 400, 'Format email tidak benar.');
  const salt = crypto.randomBytes(16).toString('hex');
  const info = db.prepare('INSERT INTO users (username, name, pass_hash, salt, role, email) VALUES (?, ?, ?, ?, ?, ?)')
    .run(username, name, hashPassword(password, salt), salt, 'superadmin', email);
  startSession(res, Number(info.lastInsertRowid));
  res.json({
    ok: true, sessionIdle: sessionIdleConfig(),
    user: publicUser(db.prepare('SELECT * FROM users WHERE id = ?').get(Number(info.lastInsertRowid))),
  });
});
app.post('/api/login', async (req, res) => {
  const username = clean(req.body?.username).toLowerCase();
  const password = String(req.body?.password || '');
  const user = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
  if (!user || !user.active) return err(res, 401, 'Username atau password salah.');
  if (user.locked_until > nowMs()) return err(res, 429, 'Terlalu banyak percobaan gagal. Tunggu beberapa menit, lalu coba lagi.');
  const okPass = crypto.timingSafeEqual(Buffer.from(hashPassword(password, user.salt)), Buffer.from(user.pass_hash));
  if (!okPass) {
    const failed = user.failed_attempts + 1;
    db.prepare('UPDATE users SET failed_attempts = ?, locked_until = ? WHERE id = ?')
      .run(failed, failed >= 8 ? nowMs() + 10 * 60 * 1000 : 0, user.id);
    return err(res, 401, 'Username atau password salah.');
  }
  if (otpRequiredFor(user)) {
    const { token, deliveryError } = await buatTantanganOtp(user);
    return res.json({
      ok: true, otpRequired: true, challenge: token,
      emailMasked: maskEmail(user.email),
      resendIn: deliveryError ? 0 : 60,
      deliveryError,
    });
  }
  db.prepare('UPDATE users SET failed_attempts = 0, locked_until = 0 WHERE id = ?').run(user.id);
  startSession(res, user.id);
  res.json({ ok: true, user: publicUser(user), sessionIdle: sessionIdleConfig() });
});
app.post('/api/login/otp', (req, res) => {
  const token = clean(req.body?.challenge);
  const code = clean(req.body?.code);
  const ch = token ? db.prepare('SELECT * FROM otp_challenges WHERE token_hash = ?').get(tokenHash(token)) : null;
  if (!ch) return err(res, 400, 'Sesi kode tidak ditemukan. Masuk lagi dengan username dan password.');
  if (ch.expires_at < nowMs()) {
    return err(res, 400, 'Kode sudah kedaluwarsa. Tekan kirim ulang untuk kode baru.');
  }
  if (ch.attempts >= 5) {
    db.prepare('DELETE FROM otp_challenges WHERE token_hash = ?').run(ch.token_hash);
    return err(res, 429, 'Kode salah terlalu banyak kali. Masuk lagi dengan username dan password.');
  }
  const user = db.prepare('SELECT * FROM users WHERE id = ? AND active = 1').get(ch.user_id);
  if (!user) return err(res, 401, 'Akun tidak aktif. Hubungi Admin Utama.');
  const cocok = /^\d{6}$/.test(code)
    && crypto.timingSafeEqual(Buffer.from(otpCodeHash(user.id, code)), Buffer.from(ch.code_hash));
  if (!cocok) {
    const attempts = ch.attempts + 1;
    if (attempts >= 5) db.prepare('DELETE FROM otp_challenges WHERE token_hash = ?').run(ch.token_hash);
    else db.prepare('UPDATE otp_challenges SET attempts = ? WHERE token_hash = ?').run(attempts, ch.token_hash);
    return err(res, 401, attempts >= 5
      ? 'Kode salah terlalu banyak kali. Masuk lagi dengan username dan password.'
      : `Kode salah. Sisa percobaan ${5 - attempts} kali.`);
  }
  db.prepare('DELETE FROM otp_challenges WHERE token_hash = ?').run(ch.token_hash);
  db.prepare('UPDATE users SET failed_attempts = 0, locked_until = 0 WHERE id = ?').run(user.id);
  startSession(res, user.id);
  res.json({ ok: true, user: publicUser(user), sessionIdle: sessionIdleConfig() });
});
app.post('/api/login/otp/resend', async (req, res) => {
  const token = clean(req.body?.challenge);
  const ch = token ? db.prepare('SELECT * FROM otp_challenges WHERE token_hash = ?').get(tokenHash(token)) : null;
  if (!ch) return err(res, 400, 'Sesi kode tidak ditemukan. Masuk lagi dengan username dan password.');
  if (ch.resends >= 3) return err(res, 429, 'Kirim ulang sudah 3 kali. Masuk lagi dengan username dan password.');
  const jeda = Math.ceil((ch.last_sent_at + 60 * 1000 - nowMs()) / 1000);
  if (ch.last_sent_at && jeda > 0) return err(res, 429, `Tunggu ${jeda} detik lagi untuk kirim ulang.`);
  const user = db.prepare('SELECT * FROM users WHERE id = ? AND active = 1').get(ch.user_id);
  if (!user || !emailValid(user.email)) return err(res, 401, 'Akun tidak bisa menerima kode. Hubungi Admin Utama.');
  const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  try {
    await kirimEmailBrevo({
      to: user.email,
      toName: user.name,
      subject: 'Kode masuk Monitoring Bali Timur',
      text: `Kode masuk kamu: ${code}\n\nKode berlaku 5 menit dan hanya bisa dipakai sekali. Bila kamu tidak sedang masuk, abaikan email ini dan ganti password akunmu.`,
    });
  } catch (e) {
    return err(res, 502, e.message);
  }
  db.prepare(`UPDATE otp_challenges
    SET code_hash = ?, expires_at = ?, attempts = 0, resends = resends + 1, last_sent_at = ?
    WHERE token_hash = ?`)
    .run(otpCodeHash(user.id, code), nowMs() + 5 * 60 * 1000, nowMs(), ch.token_hash);
  res.json({ ok: true, emailMasked: maskEmail(user.email), resendIn: 60, resendsLeft: 3 - (ch.resends + 1) });
});
// Klien hanya memanggil ini bila ada aktivitas nyata (geser kursor,
// klik, sentuh, scroll, ketik) sejak sinkron terakhir, bukan polling
// latar. Jadi tab yang ditinggal tetap terhitung diam di server.
app.post('/api/session/activity', (req, res) => {
  const { user, idleExpired } = inspectSession(req, {
    forceTouch: true,
    activityAt: req.body?.activityAt,
  });
  if (!user) {
    return idleExpired
      ? err(res, 401, idleExpiredMessage(), 'session_idle')
      : err(res, 401, 'Silakan masuk lagi.');
  }
  res.json({ ok: true, sessionIdle: sessionIdleConfig() });
});
app.post('/api/logout', (req, res) => {
  const token = sessionToken(req);
  if (token) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash(token));
  res.setHeader('Set-Cookie', 'sesi=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax');
  res.json({ ok: true });
});
app.post('/api/change-password', requireRole(), (req, res) => {
  const oldPass = String(req.body?.oldPassword || '');
  const newPass = String(req.body?.newPassword || '');
  if (hashPassword(oldPass, req.user.salt) !== req.user.pass_hash) return err(res, 400, 'Password lama salah.');
  if (newPass.length < 8) return err(res, 400, 'Password baru minimal 8 karakter.');
  const salt = crypto.randomBytes(16).toString('hex');
  db.prepare('UPDATE users SET pass_hash = ?, salt = ? WHERE id = ?').run(hashPassword(newPass, salt), salt, req.user.id);
  res.json({ ok: true });
});

// ---------- Snapshot & dashboard ----------
app.get('/api/snapshots', requireRole(), (req, res) => {
  const rows = db.prepare('SELECT id, periode, label, source, created_by, created_at FROM snapshots ORDER BY periode DESC, id DESC').all();
  res.json({ ok: true, snapshots: rows.map((r) => ({ id: r.id, periode: r.periode, label: r.label, source: r.source, createdBy: r.created_by, createdAt: r.created_at })) });
});
function withSnapshot(req, res) {
  const snap = loadSnapshot(req);
  if (!snap) { err(res, 404, 'Belum ada snapshot data. Upload file master dulu.'); return null; }
  const { rates, thresholds } = settingsOf(snap.data);
  const ladder = rateLadder(rates, thresholds);
  const outlets = scopedOutlets(req.user, snap.data);
  return { snap, rates, thresholds, ladder, outlets };
}
app.get('/api/dashboard', requireRole(), (req, res) => {
  const ctx = withSnapshot(req, res); if (!ctx) return;
  const { snap, ladder, outlets } = ctx;
  const total = summarize(outlets, ladder);
  const perKab = KABUPATEN
    .map((kab) => ({ kab, label: titleKab(kab), ...summarize(outlets.filter((o) => o.kab === kab), ladder) }))
    .filter((k) => k.outlet > 0);
  const aksi = [
    { kategori: 'simpati-belum-oa', label: 'Simpati belum OA', jumlah: total.gap.simpati },
    { kategori: 'aktif-lt2', label: 'Outlet aktif di bawah 2 trx', jumlah: total.aktifLt2 },
    { kategori: 'sa-1-4', label: 'SA 1-4, belum dapat manfee', jumlah: total.sa14 },
    { kategori: 'byu-belum-oa', label: 'BYU belum OA', jumlah: total.gap.byu },
    { kategori: 'tier0-perdana', label: 'Tier 0 perdana', jumlah: total.tier0Perdana },
    { kategori: 'tier0-voucher', label: 'Tier 0 voucher', jumlah: total.tier0Voucher },
    { kategori: 'omzet-status-0', label: 'Omzet status 0', jumlah: total.omzetStatus0 },
  ].sort((a, b) => b.jumlah - a.jumlah);
  res.json({ ok: true, snapshot: snapshotMeta(snap), total, perKab, aksi });
});
app.get('/api/kabupaten-sf', requireRole(), (req, res) => {
  const ctx = withSnapshot(req, res); if (!ctx) return;
  const { snap, ladder, outlets } = ctx;
  const kabupaten = KABUPATEN.map((kab) => {
    const list = outlets.filter((o) => o.kab === kab);
    if (!list.length) return null;
    const sf = groupSummary(list, ladder, (o) => o.sf)
      .map(({ key, ...rest }) => ({ sf: key, ...rest }))
      .sort((a, b) => a.sf.localeCompare(b.sf));
    return { kab, label: titleKab(kab), ...summarize(list, ladder), sf };
  }).filter(Boolean);
  res.json({ ok: true, snapshot: snapshotMeta(snap), kabupaten });
});
app.get('/api/manfee', requireRole(), (req, res) => {
  const ctx = withSnapshot(req, res); if (!ctx) return;
  const { snap, ladder, outlets, rates, thresholds } = ctx;
  const perKab = KABUPATEN.map((kab) => {
    const list = outlets.filter((o) => o.kab === kab);
    return list.length ? { kab, label: titleKab(kab), ...summarize(list, ladder) } : null;
  }).filter(Boolean);
  const perSf = groupSummary(outlets, ladder, (o) => o.sf)
    .map(({ key, ...rest }) => {
      const contoh = outlets.find((o) => o.sf === key);
      return { sf: key, kab: contoh ? contoh.kab : '', ...rest };
    })
    .sort((a, b) => b.manfee.total - a.manfee.total);
  // Rate & threshold hanya untuk Admin/Admin Utama: SF dan Viewer menerima
  // null, hitungan manfee mereka tetap dihitung server seperti biasa.
  const canEdit = ['admin', 'superadmin'].includes(req.user.role);
  res.json({
    ok: true, snapshot: snapshotMeta(snap), total: summarize(outlets, ladder), perKab, perSf,
    rates: canEdit ? rates : null,
    thresholds: canEdit ? thresholds : null,
    tierLabels: canEdit
      ? { perdana: ladder.perdana.labels, voucher: ladder.voucher.labels, aktif: ladder.aktif.labels, omzet: ladder.omzet.labels }
      : null,
    canEdit,
  });
});
app.put('/api/settings', requireRole('admin'), (req, res) => {
  const snap = loadSnapshot(req);
  if (!snap) return err(res, 404, 'Snapshot tidak ditemukan.');
  const { rates, thresholds } = req.body || {};
  if (!rates || !thresholds) return err(res, 400, 'Rate dan threshold wajib diisi.');
  // Validasi angka: semua rate >= 0, threshold naik berurutan.
  for (const grup of Object.values(rates)) {
    for (const v of Object.values(grup)) if (!Number.isFinite(Number(v)) || Number(v) < 0) return err(res, 400, 'Rate harus angka nol atau lebih.');
  }
  for (const key of ['perdana_sa', 'voucher_vf', 'outlet_aktif_trx']) {
    const arr = thresholds[key];
    if (!Array.isArray(arr) || arr.some((v, i) => !Number.isFinite(Number(v)) || (i && Number(v) <= Number(arr[i - 1])))) {
      return err(res, 400, `Threshold ${key} harus naik berurutan.`);
    }
  }
  snap.data.rates = rates;
  snap.data.thresholds = thresholds;
  db.prepare('UPDATE snapshots SET data = ? WHERE id = ?').run(JSON.stringify(snap.data), snap.id);
  res.json({ ok: true });
});

// ---------- Kejar Gap ----------
const GAP_KATEGORI = {
  'simpati-belum-oa': { label: 'Simpati belum OA', test: (o) => o.simpati === 0, fokus: 'perdana' },
  'byu-belum-oa': { label: 'BYU belum OA', test: (o) => o.byu === 0, fokus: 'perdana' },
  'tier0-perdana': { label: 'Tier 0 perdana', test: (o) => o.sa === 0, fokus: 'perdana' },
  'tier0-voucher': { label: 'Tier 0 voucher', test: (o) => o.vf === 0, fokus: 'voucher' },
  'sa-1-4': { label: 'SA 1-4, belum dapat manfee', test: (o, l) => o.sa >= 1 && o.sa < l.perdana.bounds[2], fokus: 'perdana' },
  'kurang-1': {
    label: 'Kurang 1 naik tier',
    test: (o, l) => [nextTier(o.sa, l.perdana), nextTier(o.vf, l.voucher), nextTier(o.trx_total, l.aktif)]
      .some((n) => n && n.kurang === 1 && n.potensi > 0),
    fokus: 'campuran',
  },
  'aktif-lt2': { label: 'Outlet aktif di bawah 2 trx', test: (o, l) => o.trx_total < l.aktif.bounds[1], fokus: 'aktif' },
  'omzet-status-0': { label: 'Omzet status 0', test: (o) => !o.omzet_status, fokus: 'omzet' },
};
function gapRows(req, ctx) {
  const { ladder, outlets } = ctx;
  const kategori = GAP_KATEGORI[req.query.kategori] ? req.query.kategori : 'simpati-belum-oa';
  const kab = normKab(req.query.kab || '');
  const sf = clean(req.query.sf);
  const hari = clean(req.query.hari);
  const q = clean(req.query.q).toLowerCase();
  let rows = outlets.filter((o) => GAP_KATEGORI[kategori].test(o, ladder));
  if (KABUPATEN.includes(kab)) rows = rows.filter((o) => o.kab === kab);
  if (sf) rows = rows.filter((o) => o.sf === sf);
  if (hari) rows = rows.filter((o) => clean(o.hari).toLowerCase() === hari.toLowerCase());
  if (q) rows = rows.filter((o) => o.nama.toLowerCase().includes(q) || String(o.id).includes(q));
  const enriched = rows.map((o) => {
    const kandidat = [
      { jenis: 'Perdana', sekarang: o.sa, ...nextTier(o.sa, ladder.perdana) },
      { jenis: 'Voucher', sekarang: o.vf, ...nextTier(o.vf, ladder.voucher) },
      { jenis: 'Outlet aktif', sekarang: o.trx_total, ...nextTier(o.trx_total, ladder.aktif) },
    ].filter((n) => n.kurang !== undefined);
    // Peluang terbaik: potensi terbesar, lalu kurang paling sedikit.
    kandidat.sort((a, b) => b.potensi - a.potensi || a.kurang - b.kurang);
    const peluang = kandidat[0] || null;
    return { ...o, peluang, manfee: outletManfee(o, ladder) };
  });
  const sort = req.query.sort === 'kurang' ? 'kurang' : 'potensi';
  enriched.sort((a, b) => sort === 'kurang'
    ? (a.peluang?.kurang ?? 999) - (b.peluang?.kurang ?? 999) || (b.peluang?.potensi ?? 0) - (a.peluang?.potensi ?? 0)
    : (b.peluang?.potensi ?? 0) - (a.peluang?.potensi ?? 0) || (a.peluang?.kurang ?? 999) - (b.peluang?.kurang ?? 999));
  return { kategori, rows: enriched };
}
app.get('/api/gap', requireRole(), (req, res) => {
  const ctx = withSnapshot(req, res); if (!ctx) return;
  const { kategori, rows } = gapRows(req, ctx);
  const pageSize = Math.min(100, Math.max(10, parseInt(req.query.pageSize || '25', 10) || 25));
  const page = Math.max(1, parseInt(req.query.page || '1', 10) || 1);
  const sfList = [...new Set(ctx.outlets.map((o) => o.sf))].sort();
  // Pemetaan SF ke kabupatennya, ter-scope role lewat ctx.outlets, supaya
  // dropdown SF di Kejar Gap menyesuaikan kabupaten yang dipilih.
  const sfKab = new Map();
  for (const o of ctx.outlets) if (o.sf && !sfKab.has(o.sf)) sfKab.set(o.sf, o.kab);
  const sfPerKab = [...sfKab.entries()].map(([sf, kab]) => ({ sf, kab }))
    .sort((a, b) => a.sf.localeCompare(b.sf));
  const hariList = [...new Set(ctx.outlets.map((o) => clean(o.hari)).filter(Boolean))];
  const counts = {};
  for (const [key, def] of Object.entries(GAP_KATEGORI)) {
    counts[key] = ctx.outlets.filter((o) => def.test(o, ctx.ladder)).length;
  }
  res.json({
    ok: true, snapshot: snapshotMeta(ctx.snap), kategori,
    kategoriList: Object.entries(GAP_KATEGORI).map(([key, def]) => ({ key, label: def.label, jumlah: counts[key] })),
    sfList, sfPerKab, hariList, total: rows.length, page, pageSize,
    pages: Math.max(1, Math.ceil(rows.length / pageSize)),
    rows: rows.slice((page - 1) * pageSize, page * pageSize),
  });
});
app.get('/api/gap.csv', requireRole(), (req, res) => {
  const ctx = withSnapshot(req, res); if (!ctx) return;
  const { kategori, rows } = gapRows(req, ctx);
  const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const lines = [['Outlet ID', 'Nama Outlet', 'Kabupaten', 'Kecamatan', 'Jadwal', 'Hari Kunjungan', 'SF',
    'Simpati', 'BYU', 'SA', 'VF', 'Trx Digipos', 'Omzet Status', 'Peluang', 'Kurang', 'Target', 'Potensi Manfee'].join(';')];
  for (const o of rows) {
    lines.push([o.id, o.nama, titleKab(o.kab), o.kec, clean(o.jadwal), o.hari, o.sf, o.simpati, o.byu, o.sa, o.vf,
      o.trx_total, o.omzet_status, o.peluang ? o.peluang.jenis : '', o.peluang?.kurang ?? '', o.peluang?.label ?? '',
      o.peluang?.potensi ?? 0].map(esc).join(';'));
  }
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="kejar-gap-${kategori}-${ctx.snap.periode}.csv"`);
  res.send('\ufeff' + lines.join('\r\n'));
});

// ---------- Penjualan Harian pola Excel ----------
app.get('/api/daily', requireRole(), (req, res) => {
  const ctx = withSnapshot(req, res); if (!ctx) return;
  const { snap, outlets } = ctx;
  const dailySf = snap.data.daily_sf || {};
  const [tahun, bulan] = snap.periode.split('-').map(Number);
  const hariDalamBulan = new Date(Date.UTC(tahun, bulan, 0)).getUTCDate();
  const tanggal = Array.from({ length: hariDalamBulan }, (_, i) =>
    `${snap.periode}-${String(i + 1).padStart(2, '0')}`);
  // Pemetaan SF ke kabupaten dari outlet snapshot.
  const sfKab = new Map();
  for (const o of snap.data.outlets || []) if (!sfKab.has(o.sf)) sfKab.set(o.sf, o.kab);
  let kabDipilih = normKab(req.query.kab || '');
  if (req.user.role === 'sf') kabDipilih = sfKab.get(req.user.sf_name) || kabDipilih;
  if (!KABUPATEN.includes(kabDipilih)) kabDipilih = '';
  const metrikList = ['simpati', 'byu', 'sa', 'vf'];
  const sfTerlihat = req.user.role === 'sf'
    ? [req.user.sf_name]
    : [...sfKab.keys()].filter((sf) => !kabDipilih || sfKab.get(sf) === kabDipilih).sort();
  const barisSf = sfTerlihat.map((sf) => {
    const perHari = {};
    const total = { simpati: 0, byu: 0, sa: 0, vf: 0 };
    for (const t of tanggal) {
      const v = (dailySf[sf] || {})[t] || null;
      perHari[t] = v;
      if (v) for (const m of metrikList) total[m] += num(v[m]);
    }
    return { sf, kab: sfKab.get(sf) || '', perHari, total };
  });
  const subtotal = (list) => {
    const perHari = {};
    const total = { simpati: 0, byu: 0, sa: 0, vf: 0 };
    for (const t of tanggal) {
      let ada = false;
      const agg = { simpati: 0, byu: 0, sa: 0, vf: 0 };
      for (const r of list) {
        const v = r.perHari[t];
        if (v) { ada = true; for (const m of metrikList) agg[m] += num(v[m]); }
      }
      perHari[t] = ada ? agg : null;
      if (ada) for (const m of metrikList) total[m] += agg[m];
    }
    return { perHari, total };
  };
  const grup = (kabDipilih ? [kabDipilih] : KABUPATEN).map((kab) => {
    const list = barisSf.filter((r) => r.kab === kab);
    return list.length ? { kab, label: titleKab(kab), sf: list, subtotal: subtotal(list) } : null;
  }).filter(Boolean);
  res.json({
    ok: true, snapshot: snapshotMeta(snap), kab: kabDipilih, tanggal, grup,
    totalBaliTimur: subtotal(barisSf),
    outletTerlihat: outlets.length,
  });
});

// ---------- Upload file master ----------
const BULAN_ID = { JAN: 1, FEB: 2, MAR: 3, APR: 4, MEI: 5, MAY: 5, JUN: 6, JUL: 7, AGU: 8, AUG: 8, SEP: 9, OKT: 10, OCT: 10, NOV: 11, DES: 12, DEC: 12 };
const NAMA_BULAN = ['', 'Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];
function tanggalDariLabel(label) {
  const s = clean(label).toUpperCase();
  let m = s.match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (m) return `${m[3]}-${String(m[2]).padStart(2, '0')}-${String(m[1]).padStart(2, '0')}`;
  m = s.match(/(\d{1,2})\s+([A-Z]{3,})\.?\s+(\d{4})/);
  if (m && BULAN_ID[m[2].slice(0, 3)]) {
    return `${m[3]}-${String(BULAN_ID[m[2].slice(0, 3)]).padStart(2, '0')}-${String(m[1]).padStart(2, '0')}`;
  }
  return '';
}
function tanggalSel(v) {
  if (v instanceof Date && !Number.isNaN(v.getTime())) {
    // Komponen lokal, bukan UTC: Date dari sel Excel adalah tengah malam
    // waktu lokal server, komponen UTC menggeser tanggal di zona UTC+.
    return `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}`;
  }
  if (typeof v === 'number' && v > 20000 && v < 80000) {
    const d = XLSX.SSF.parse_date_code(v);
    if (d) return `${d.y}-${String(d.m).padStart(2, '0')}-${String(d.d).padStart(2, '0')}`;
  }
  const s = clean(v);
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? m[0] : tanggalDariLabel(s);
}
function parseMaster(buffer, namaFile) {
  // Mode dense + tanpa style/formula/html: jauh lebih hemat memori dan
  // lebih cepat di STB, nilai sel yang dipakai identik dengan mode biasa.
  // cellDates dimatikan: tanggal dibaca sebagai serial Excel lalu diurai
  // XLSX.SSF.parse_date_code, jadi tidak tergantung zona waktu server
  // (di WITA, Date tengah malam lokal terbaca hari sebelumnya di UTC).
  const wajib = ['DB OUTLET', 'DB ST', 'DB Trx Digipos', 'Omzet', 'Manfee'];
  const wb = XLSX.read(buffer, {
    type: 'buffer', cellDates: false, dense: true, sheets: wajib,
    cellStyles: false, cellFormula: false, cellHTML: false,
    cellNF: false, cellText: false, sheetStubs: false,
  });
  const hilang = wajib.filter((s) => !wb.Sheets[s]);
  if (hilang.length) throw new Error(`Sheet wajib tidak ada: ${hilang.join(', ')}. Pastikan file master format yang sama.`);
  // Sheet dense dikonversi di tempat: objek sel diganti nilainya pada
  // larik baris yang sama, jadi tidak ada salinan kedua seluruh sheet
  // seperti sheet_to_json. Di STB, DB ST puluhan ribu baris adalah
  // puncak memori parse; salinan kedua bisa membuat proses dibunuh
  // atau proxy memutus koneksi. Setelah satu sheet selesai dipakai,
  // barisnya dilepas lewat lepas() sebelum sheet berikutnya diproses.
  const jumlahBaris = {};
  const rows = (name) => {
    const ws = wb.Sheets[name];
    if (ws && !ws.__nilai) {
      let terisi = 0;
      for (let i = 0; i < ws.length; i++) {
        let r = ws[i];
        if (!r) { ws[i] = []; continue; }
        let ada = false;
        for (let j = 0; j < r.length; j++) {
          const c = r[j];
          const v = c ? c.v : null;
          r[j] = v === undefined ? null : v;
          if (v !== null && v !== undefined && clean(v) !== '') ada = true;
        }
        if (ada) terisi++;
      }
      ws.__nilai = true;
      jumlahBaris[name] = terisi;
    }
    return ws;
  };
  const lepas = (name) => { delete wb.Sheets[name]; };
  // Outlet PJP dari DB OUTLET (data mulai baris 4).
  const outlets = [];
  const outletById = new Map();
  let karangAsem = 0;
  for (const r of rows('DB OUTLET').slice(3)) {
    const id = clean(r[0]);
    if (!id || !clean(r[2])) continue;
    if (clean(r[3]).toUpperCase() === 'KARANG ASEM') karangAsem++;
    const o = {
      id, nama: clean(r[2]), kab: normKab(r[3]), kec: clean(r[4]), jadwal: clean(r[5]),
      hari: clean(r[6]), sf: clean(r[9]),
      simpati: 0, byu: 0, sa: 0, vf: 0, trx_all: 0, trx_cvm: 0, trx_total: 0,
      omzet_mtd_oct: 0, omzet_mtd_nov: 0, omzet_growth: 0, omzet_status: 0,
    };
    outlets.push(o);
    outletById.set(id, o);
  }
  lepas('DB OUTLET');
  if (!outlets.length) throw new Error('Tidak ada outlet PJP terbaca dari sheet DB OUTLET.');
  // ST dari DB ST: qty per outlet + harian + serial berulang.
  const daily = {};
  const dailySf = {};
  const serialCount = new Map();
  let stMax = '';
  let stTidakTerpetakan = 0;
  let stBaris = 0;
  for (const r of rows('DB ST').slice(2)) {
    const tgl = tanggalSel(r[0]);
    if (!tgl) continue;
    stBaris++;
    if (tgl > stMax) stMax = tgl;
    const sf = clean(r[2]);
    const produk = clean(r[3]).toUpperCase();
    const tipe = clean(r[9]);
    const oid = clean(r[6]);
    if (r[4] !== null && clean(r[4]) !== '') {
      const ser = clean(r[4]);
      serialCount.set(ser, (serialCount.get(ser) || 0) + 1);
    }
    const o = outletById.get(oid);
    if (!o) stTidakTerpetakan++;
    const bucketDaily = daily[tgl] || (daily[tgl] = { simpati: 0, byu: 0, sa: 0, vf: 0 });
    const sfMap = dailySf[sf] || (dailySf[sf] = {});
    const bucketSf = sfMap[tgl] || (sfMap[tgl] = { simpati: 0, byu: 0, sa: 0, vf: 0 });
    for (const b of [bucketDaily, bucketSf]) {
      if (produk === 'PERDANA') {
        b.sa++;
        if (/simpati/i.test(tipe)) b.simpati++;
        else if (/byu/i.test(tipe)) b.byu++;
      } else if (produk === 'VOUCHER') b.vf++;
    }
    if (o) {
      if (produk === 'PERDANA') {
        o.sa++;
        if (/simpati/i.test(tipe)) o.simpati++;
        else if (/byu/i.test(tipe)) o.byu++;
      } else if (produk === 'VOUCHER') o.vf++;
    }
  }
  lepas('DB ST');
  if (!stMax) throw new Error('Tidak ada tanggal ST terbaca dari sheet DB ST.');
  const periode = stMax.slice(0, 7);
  // Trx Digipos: hanya tanggal update terakhir, seperti rumus file master.
  const trxRows = rows('DB Trx Digipos');
  let trxMax = '';
  for (let i = 1; i < trxRows.length; i++) {
    const t = tanggalSel(trxRows[i][1]);
    if (t && t > trxMax) trxMax = t;
  }
  let trxNonFisik = 0;
  for (let i = 1; i < trxRows.length; i++) {
    const r = trxRows[i];
    if (!trxMax || tanggalSel(r[1]) !== trxMax) continue;
    if (clean(r[12]).toUpperCase() !== 'FISIK') { trxNonFisik++; continue; }
    const o = outletById.get(clean(r[5]));
    if (!o) continue;
    o.trx_all += num(r[14]);
    o.trx_cvm += num(r[15]);
    o.trx_total = o.trx_all + o.trx_cvm;
  }
  lepas('DB Trx Digipos');
  // Omzet per outlet dari sheet Omzet.
  let omzetTidakTerpetakan = 0;
  for (const r of rows('Omzet').slice(1)) {
    const id = clean(r[0]);
    if (!id) continue;
    const o = outletById.get(id);
    if (!o) { omzetTidakTerpetakan++; continue; }
    o.omzet_mtd_oct = Math.round(num(r[9]));
    o.omzet_mtd_nov = Math.round(num(r[10]));
    o.omzet_growth = num(r[12]);
    o.omzet_status = Math.min(3, Math.max(0, Math.round(num(r[13]))));
  }
  lepas('Omzet');
  // Rate + label tanggal dari sheet Manfee.
  const mf = rows('Manfee');
  const sel = (r, c) => (mf[r] ? mf[r][c] : null);
  const rates = {
    perdana_high: { ge5: num(sel(0, 13)), ge11: num(sel(0, 14)), ge21: num(sel(0, 15)), ge40: num(sel(0, 16)) },
    voucher_high: { ge10: num(sel(0, 25)), ge21: num(sel(0, 26)), ge51: num(sel(0, 27)), ge100: num(sel(0, 28)) },
    outlet_aktif_high: {
      ge2: num(sel(32, 16)), ge5: num(sel(32, 17)), ge11: num(sel(32, 18)), ge21: num(sel(32, 19)),
      ge51: num(sel(32, 20)), ge101: num(sel(32, 21)), ge151: num(sel(32, 22)),
    },
    omzet_high: { status1: num(sel(64, 12)), status2: num(sel(64, 13)), status3: num(sel(64, 14)) },
  };
  const rateKosong = Object.values(rates).some((g) => Object.values(g).some((v) => !v));
  const labelOmzet = clean(sel(64, 0));
  let omzetTanggal = tanggalDariLabel(labelOmzet);
  lepas('Manfee');
  const catatan = [
    'Kolom Cashless DB OUTLET menjumlah SA dua kali, website memakai SA+VF',
  ];
  if (karangAsem) catatan.push(`Nama kabupaten KARANG ASEM (${karangAsem} outlet) diubah jadi KARANGASEM`);
  if (rateKosong) catatan.push('Sebagian rate manfee di sheet Manfee kosong, periksa lagi di menu Manfee setelah simpan');
  const serialBerulang = [...serialCount.values()].filter((v) => v > 1);
  const data = {
    periode, sumber_file: namaFile,
    freshness: { st: stMax, trx_digipos: trxMax, omzet: omzetTanggal },
    rates, thresholds: structuredClone(DEFAULT_THRESHOLDS),
    validasi: {
      jumlah_baris_sheet: jumlahBaris,
      outlet_pjp: outlets.length,
      st_baris: stBaris,
      serial_berulang_nilai: serialBerulang.length,
      serial_baris_ekstra: serialBerulang.reduce((a, v) => a + v - 1, 0),
      st_tidak_terpetakan: stTidakTerpetakan,
      trx_non_fisik: trxNonFisik,
      omzet_tidak_terpetakan: omzetTidakTerpetakan,
      label_omzet_file: labelOmzet,
      catatan,
    },
    outlets, daily, daily_sf: dailySf,
  };
  return data;
}
const pendingUploads = new Map();
app.post('/api/upload/preview', requireRole('admin'), (req, res) => {
  try {
    const biner = Buffer.isBuffer(req.body);
    let namaHeader = '';
    try { namaHeader = decodeURIComponent(String(req.headers['x-nama-file'] || '')); } catch (_) { namaHeader = ''; }
    const namaFile = clean(biner ? namaHeader : req.body?.namaFile) || 'file-master.xlsx';
    if (!/\.xlsx$/i.test(namaFile)) return err(res, 400, 'File harus .xlsx format master monitoring.');
    const buffer = biner ? req.body : Buffer.from(String(req.body?.base64 || ''), 'base64');
    if (!buffer.length) return err(res, 400, 'File kosong atau tidak terbaca. Pilih file master .xlsx lalu coba lagi.');
    if (buffer.length > 25 * 1024 * 1024) {
      return err(res, 413, `File terlalu besar (${(buffer.length / 1048576).toFixed(1)} MB, batas 25 MB). Periksa file master yang dipilih.`);
    }
    const data = parseMaster(buffer, namaFile);
    // Rate/threshold hasil edit Admin dipertahankan saat snapshot diganti:
    // pengaturan dari snapshot aktif dibawa ke data baru sejak pratinjau,
    // supaya ringkasan pratinjau sama dengan hasil setelah disimpan.
    const aktif = loadSnapshot(req);
    if (aktif) {
      const pengaturan = settingsOf(aktif.data);
      data.rates = pengaturan.rates;
      data.thresholds = pengaturan.thresholds;
      data.validasi.catatan.push('Rate dan threshold yang sekarang tetap dipakai. Akun dan backup tidak berubah.');
    }
    const previewId = crypto.randomBytes(16).toString('hex');
    pendingUploads.set(previewId, { data, at: nowMs() });
    for (const [k, v] of pendingUploads) if (nowMs() - v.at > 30 * 60 * 1000) pendingUploads.delete(k);
    const { rates, thresholds } = settingsOf(data);
    const ringkasan = summarize(data.outlets, rateLadder(rates, thresholds));
    res.json({
      ok: true, previewId, periode: data.periode, freshness: data.freshness,
      validasi: data.validasi, ringkasan,
    });
  } catch (e) {
    return err(res, 400, 'File tidak bisa dibaca: ' + e.message);
  }
});
app.post('/api/upload/save', requireRole('admin'), (req, res) => {
  const pending = pendingUploads.get(clean(req.body?.previewId));
  if (!pending) return err(res, 400, 'Pratinjau upload sudah kedaluwarsa. Upload ulang filenya.');
  const data = pending.data;
  const omzetKoreksi = clean(req.body?.omzetTanggal);
  if (omzetKoreksi) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(omzetKoreksi)) return err(res, 400, 'Tanggal omzet harus format YYYY-MM-DD.');
    if (omzetKoreksi !== data.freshness.omzet) {
      data.validasi.catatan.push(`Tanggal omzet dikoreksi admin menjadi ${omzetKoreksi}`);
      data.freshness.omzet = omzetKoreksi;
    }
  }
  const [tahun, bulan] = data.periode.split('-').map(Number);
  const label = `${NAMA_BULAN[bulan]} ${tahun}`;
  const dataJson = JSON.stringify(data);
  let info;
  try {
    // Hanya satu snapshot tersimpan: snapshot baru masuk dan semua snapshot
    // lama dihapus dalam transaksi yang sama. Bila salah satu langkah
    // gagal, transaksi dibatalkan dan snapshot lama tetap utuh.
    db.exec('BEGIN IMMEDIATE');
    info = db.prepare('INSERT INTO snapshots (periode, label, source, data, created_by) VALUES (?, ?, ?, ?, ?)')
      .run(data.periode, label, 'upload', dataJson, req.user.username);
    db.prepare('DELETE FROM snapshots WHERE id != ?').run(Number(info.lastInsertRowid));
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch (_) { /* transaksi mungkin belum mulai */ }
    return err(res, 500, 'Snapshot gagal disimpan, snapshot lama tetap utuh. Coba lagi.');
  }
  pendingUploads.delete(clean(req.body?.previewId));
  res.json({ ok: true, snapshotId: Number(info.lastInsertRowid), periode: data.periode, label });
});

// ---------- Pengguna & backup (hanya Admin Utama) ----------
app.get('/api/users', requireRole('superadmin'), (req, res) => {
  const snap = loadSnapshot(req);
  const sfList = snap ? [...new Set((snap.data.outlets || []).map((o) => o.sf))].sort() : [];
  const users = db.prepare('SELECT * FROM users ORDER BY role, username').all().map(publicUser);
  res.json({ ok: true, users, sfList });
});
app.post('/api/users', requireRole('superadmin'), (req, res) => {
  const username = clean(req.body?.username).toLowerCase();
  const name = clean(req.body?.name) || username;
  const password = String(req.body?.password || '');
  const role = clean(req.body?.role);
  const sfName = clean(req.body?.sfName);
  const email = clean(req.body?.email).toLowerCase();
  if (!/^[a-z0-9._-]{3,32}$/.test(username)) return err(res, 400, 'Username 3-32 karakter: huruf kecil, angka, titik, strip, atau garis bawah.');
  if (password.length < 8) return err(res, 400, 'Password minimal 8 karakter.');
  if (email && !emailValid(email)) return err(res, 400, 'Format email tidak benar.');
  if (!['superadmin', 'admin', 'sf', 'viewer'].includes(role)) return err(res, 400, 'Role harus superadmin, admin, sf, atau viewer.');
  if (role === 'sf' && !sfName) return err(res, 400, 'Akun SF wajib dipilihkan nama SF-nya.');
  if (db.prepare('SELECT id FROM users WHERE username = ?').get(username)) return err(res, 400, 'Username sudah dipakai.');
  const salt = crypto.randomBytes(16).toString('hex');
  const info = db.prepare('INSERT INTO users (username, name, pass_hash, salt, role, sf_name, email) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(username, name, hashPassword(password, salt), salt, role, role === 'sf' ? sfName : '', email);
  res.json({ ok: true, user: publicUser(db.prepare('SELECT * FROM users WHERE id = ?').get(Number(info.lastInsertRowid))) });
});
app.put('/api/users/:id', requireRole('superadmin'), (req, res) => {
  const id = parseInt(req.params.id, 10);
  const target = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  if (!target) return err(res, 404, 'Pengguna tidak ditemukan.');
  const name = clean(req.body?.name) || target.name;
  const role = clean(req.body?.role) || target.role;
  const sfName = clean(req.body?.sfName);
  const email = req.body?.email === undefined ? (target.email || '') : clean(req.body.email).toLowerCase();
  if (email && !emailValid(email)) return err(res, 400, 'Format email tidak benar.');
  const active = req.body?.active === undefined ? target.active : (req.body.active ? 1 : 0);
  if (!['superadmin', 'admin', 'sf', 'viewer'].includes(role)) return err(res, 400, 'Role harus superadmin, admin, sf, atau viewer.');
  if (role === 'sf' && !sfName) return err(res, 400, 'Akun SF wajib dipilihkan nama SF-nya.');
  // Admin Utama aktif terakhir tidak boleh diturunkan/dinonaktifkan.
  const superAktif = db.prepare("SELECT COUNT(*) c FROM users WHERE role = 'superadmin' AND active = 1").get().c;
  if (target.role === 'superadmin' && target.active && superAktif <= 1 && (role !== 'superadmin' || !active)) {
    return err(res, 400, 'Admin Utama aktif terakhir tidak bisa diturunkan atau dinonaktifkan.');
  }
  db.prepare('UPDATE users SET name = ?, role = ?, sf_name = ?, email = ?, active = ? WHERE id = ?')
    .run(name, role, role === 'sf' ? sfName : '', email, active, id);
  const password = String(req.body?.password || '');
  if (password) {
    if (password.length < 8) return err(res, 400, 'Password baru minimal 8 karakter.');
    const salt = crypto.randomBytes(16).toString('hex');
    db.prepare('UPDATE users SET pass_hash = ?, salt = ?, failed_attempts = 0, locked_until = 0 WHERE id = ?')
      .run(hashPassword(password, salt), salt, id);
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
  }
  res.json({ ok: true, user: publicUser(db.prepare('SELECT * FROM users WHERE id = ?').get(id)) });
});
app.delete('/api/users/:id', requireRole('superadmin'), (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (id === req.user.id) return err(res, 400, 'Tidak bisa menghapus akun sendiri.');
  const target = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  if (!target) return err(res, 404, 'Pengguna tidak ditemukan.');
  const superAktif = db.prepare("SELECT COUNT(*) c FROM users WHERE role = 'superadmin' AND active = 1").get().c;
  if (target.role === 'superadmin' && target.active && superAktif <= 1) return err(res, 400, 'Admin Utama aktif terakhir tidak bisa dihapus.');
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
  db.prepare('DELETE FROM otp_challenges WHERE user_id = ?').run(id);
  db.prepare('DELETE FROM users WHERE id = ?').run(id);
  res.json({ ok: true });
});
// ---------- Pengaturan OTP Brevo (hanya Admin Utama) ----------
app.get('/api/otp-settings', requireRole('superadmin'), (req, res) => {
  const adminTanpaEmail = db.prepare(
    "SELECT username, name, role FROM users WHERE role IN ('admin','superadmin') AND active = 1 AND (email = '' OR email IS NULL) ORDER BY role, username"
  ).all();
  res.json({ ok: true, settings: publicOtpSettings(), adminTanpaEmail });
});
app.put('/api/otp-settings', requireRole('superadmin'), (req, res) => {
  const enabled = Boolean(req.body?.enabled);
  const apiKey = clean(req.body?.apiKey);
  const senderEmail = clean(req.body?.senderEmail).toLowerCase();
  const senderName = clean(req.body?.senderName) || 'Monitoring Bali Timur';
  if (senderEmail && !emailValid(senderEmail)) return err(res, 400, 'Format email pengirim tidak benar.');
  if (apiKey) setSetting('brevo_api_key', apiKey);
  if (req.body?.clearApiKey) setSetting('brevo_api_key', '');
  setSetting('brevo_sender_email', senderEmail);
  setSetting('brevo_sender_name', senderName);
  setSetting('otp_enabled', enabled ? '1' : '0');
  res.json({ ok: true, settings: publicOtpSettings() });
});
app.post('/api/otp-settings/test', requireRole('superadmin'), async (req, res) => {
  const tujuan = clean(req.body?.email).toLowerCase() || clean(req.user.email).toLowerCase();
  if (!emailValid(tujuan)) return err(res, 400, 'Isi alamat email tujuan tes, atau isi email akun Admin Utama dulu.');
  try {
    const hasil = await kirimEmailBrevo({
      to: tujuan,
      toName: req.user.name,
      subject: 'Email tes Monitoring Bali Timur',
      text: 'Ini email tes dari Monitoring Bali Timur. Pengaturan Brevo sudah bisa mengirim email.\n\nOTP hanya berlaku untuk akun Admin dan Admin Utama.',
    });
    res.json({ ok: true, status: hasil.status, messageId: hasil.messageId, tujuan: maskEmail(tujuan) });
  } catch (e) {
    return err(res, 502, e.message);
  }
});
app.get('/api/backups', requireRole('superadmin'), (req, res) => {
  res.json({ ok: true, enabled: backupEnabled(), retentionDays: backupRetentionDays(), today: todayWita(), backups: listBackups() });
});
app.post('/api/backups', requireRole('superadmin'), (req, res) => {
  try {
    const r = createBackup({ force: true });
    res.json({ ok: true, ...r, enabled: backupEnabled(), retentionDays: backupRetentionDays() });
  } catch (e) { return err(res, 500, 'Backup gagal dibuat: ' + e.message); }
});
app.get('/api/backups/:name/download', requireRole('superadmin'), (req, res) => {
  const name = clean(req.params.name);
  if (!BACKUP_NAME_RE.test(name)) return err(res, 404, 'File backup tidak ditemukan.');
  const file = path.join(BACKUP_DIR, name);
  if (!fs.existsSync(file)) return err(res, 404, 'File backup tidak ditemukan.');
  res.download(file, name);
});
app.get('/api/health', (req, res) => res.json({ ok: true, app: 'monitoring-bali-timur', version: VERSION, runtime: IS_BUN ? 'bun' : 'node' }));

app.listen(PORT, () => {
  console.log(`Monitoring Bali Timur jalan di port ${PORT} (${IS_BUN ? 'Bun' : 'Node'}), data di ${DATA_DIR}`);
  runDailyBackup();
  setInterval(runDailyBackup, 3600 * 1000);
});
