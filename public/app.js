'use strict';
const $app = document.getElementById('app');
const state = {
  user: null, needsSetup: false, view: 'beranda', snapshotId: '',
  snapshots: [], gap: { kategori: 'simpati-belum-oa', kab: '', sf: '', hari: '', q: '', sort: 'potensi', page: 1 },
  daily: { kab: '', metrik: 'sa' }, kabTerbuka: '', kpiTerpilih: '', gapSfPerKab: [], manfeeKab: '',
  uploadPreview: null, pesan: '', error: '', otp: null,
  sessionIdle: { timeoutMs: 30 * 60 * 1000, warnBeforeMs: 60 * 1000 },
};
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = (n) => Number(n || 0).toLocaleString('id-ID');
const rp = (n) => 'Rp' + fmt(n);
const pct = (n) => (Number(n || 0) * 100).toLocaleString('id-ID', { maximumFractionDigits: 1 }) + '%';
const ROLE_LABEL = { superadmin: 'Admin Utama', admin: 'Admin', sf: 'SF', viewer: 'Viewer' };
const isAdmin = () => state.user && ['admin', 'superadmin'].includes(state.user.role);
const isSuper = () => state.user && state.user.role === 'superadmin';
// Animasi hanya untuk umpan balik: menu masuk, panel KPI, angka KPI naik,
// grafik tumbuh. Mati bila perangkat mengatur kurangi gerak.
const gerakDikurangi = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;
let menuTerakhirAnimasi = '';
function animasiAngkaKpi() {
  if (gerakDikurangi()) return;
  const format = { pct: (v) => pct(v), rp: (v) => rp(Math.round(v)), int: (v) => fmt(Math.round(v)) };
  document.querySelectorAll('[data-count]').forEach((el) => {
    const tujuan = Number(el.dataset.count) || 0;
    const akhir = el.dataset.final;
    const tulis = format[el.dataset.format] || format.int;
    const mulai = performance.now();
    const durasi = 800;
    const langkah = (sekarang) => {
      const p = Math.min(1, (sekarang - mulai) / durasi);
      if (p >= 1) { el.textContent = akhir; return; }
      el.textContent = tulis(tujuan * (1 - Math.pow(1 - p, 3)));
      requestAnimationFrame(langkah);
    };
    el.textContent = tulis(0);
    requestAnimationFrame(langkah);
  });
}

// Alamat aplikasi relatif terhadap lokasi halaman, supaya tetap jalan
// di root domain maupun di subpath (mis. panel/proxy /monitoring/).
const BASE = location.pathname.replace(/[^/]*$/, '');
async function api(path, opts = {}) {
  // Panggilan API karena tindakan user ikut mengulang hitungan diam.
  // Bootstrap, login, sinkron aktivitas, dan logout tidak dihitung di sini.
  if (state.user && !/^\/api\/(bootstrap|login|setup|logout|session\/activity)/.test(path)) {
    catatAktivitas({ dariApi: true });
  }
  const url = BASE + path.replace(/^\//, '');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeout || 20000);
  let res;
  try {
    res = await fetch(url, {
      method: opts.method || 'GET',
      headers: opts.rawBody
        ? { 'Content-Type': 'application/octet-stream', ...(opts.headers || {}) }
        : (opts.body ? { 'Content-Type': 'application/json' } : undefined),
      body: opts.rawBody || (opts.body ? JSON.stringify(opts.body) : undefined),
      signal: controller.signal,
    });
  } catch (e) {
    if (e && e.name === 'AbortError') {
      throw new Error('Server terlalu lama menjawab. Periksa aplikasi di panel masih jalan, lalu coba lagi.');
    }
    throw new Error('Server tidak terjangkau. Periksa koneksi dan aplikasi di panel, lalu coba lagi.');
  } finally {
    clearTimeout(timer);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) {
    if (data.code === 'session_idle' && state.user) sesiBerakhir(data.error);
    if (data.error) throw new Error(data.error);
    // Respons bukan JSON biasanya dari proxy/panel, bukan aplikasi:
    // sebutkan status HTTP-nya supaya penyebabnya bisa ditelusuri,
    // bukan pesan generik yang tidak memberi petunjuk apa pun.
    const petunjuk = res.status === 413
      ? 'File terlalu besar untuk jalur upload server/proxy.'
      : [502, 503, 504].includes(res.status)
        ? 'Server STB tidak menjawab, mungkin sedang sibuk membaca file atau aplikasinya restart. Tunggu sebentar lalu coba lagi.'
        : 'Server menjawab di luar format aplikasi.';
    throw new Error(`Permintaan gagal (HTTP ${res.status}). ${petunjuk}`);
  }
  return data;
}
// ---------- Auto logout 30 menit tidak aktif ----------
// Aktivitas nyata mengulang hitungan di klien dan disinkronkan ke server
// paling sering semenit sekali (lebih sering hanya bila batas tes pendek).
// Tidak ada polling latar: tab yang ditinggal tetap terhitung diam, dan
// server menghapus sesi yang melewati batas walau timer klien tertahan.
let aktivitasTerakhir = 0;
let sinkronTerakhir = 0;
let aktivitasBelumSinkron = false;
let sinkronBerjalan = false;
let timerPeringatanSesi = null;
let timerLogoutSesi = null;
let timerSinkronSesi = null;
let timerHitungMundurSesi = null;
let peringatanSesiTampil = false;
let sesiSedangBerakhir = false;
let aktivitasTerakhirDitangani = 0;

function aturKonfigurasiSesi(konfig) {
  const timeoutMs = Number(konfig?.timeoutMs);
  const warnBeforeMs = Number(konfig?.warnBeforeMs);
  if (timeoutMs > 0) state.sessionIdle.timeoutMs = timeoutMs;
  if (warnBeforeMs > 0) {
    state.sessionIdle.warnBeforeMs = Math.min(warnBeforeMs, Math.max(1000, state.sessionIdle.timeoutMs / 2));
  }
}
function batasSinkronSesi() {
  return Math.min(60 * 1000, Math.max(1000, Math.floor(state.sessionIdle.timeoutMs / 3)));
}
function hapusPeringatanSesi() {
  peringatanSesiTampil = false;
  if (timerHitungMundurSesi) { clearInterval(timerHitungMundurSesi); timerHitungMundurSesi = null; }
  document.getElementById('peringatan-sesi')?.remove();
}
function hentikanPantauSesi() {
  if (timerPeringatanSesi) { clearTimeout(timerPeringatanSesi); timerPeringatanSesi = null; }
  if (timerLogoutSesi) { clearTimeout(timerLogoutSesi); timerLogoutSesi = null; }
  if (timerSinkronSesi) { clearTimeout(timerSinkronSesi); timerSinkronSesi = null; }
  hapusPeringatanSesi();
  aktivitasBelumSinkron = false;
}
function jadwalkanSesi() {
  if (!state.user) return;
  if (timerPeringatanSesi) clearTimeout(timerPeringatanSesi);
  if (timerLogoutSesi) clearTimeout(timerLogoutSesi);
  const sisa = state.sessionIdle.timeoutMs - (Date.now() - aktivitasTerakhir);
  if (sisa <= 0) { sesiBerakhir(); return; }
  const sampaiPeringatan = sisa - state.sessionIdle.warnBeforeMs;
  if (sampaiPeringatan <= 0) tampilkanPeringatanSesi();
  else timerPeringatanSesi = setTimeout(tampilkanPeringatanSesi, sampaiPeringatan);
  timerLogoutSesi = setTimeout(() => {
    // Timer bisa bangun lebih awal setelah aktivitas yang di-throttle;
    // periksa ulang dari aktivitas terakhir sebelum benar-benar keluar.
    if (Date.now() - aktivitasTerakhir >= state.sessionIdle.timeoutMs) sesiBerakhir();
    else jadwalkanSesi();
  }, sisa);
}
function jadwalkanSinkronSesi() {
  if (timerSinkronSesi || !state.user) return;
  const jeda = Math.max(0, sinkronTerakhir + batasSinkronSesi() - Date.now());
  timerSinkronSesi = setTimeout(() => {
    timerSinkronSesi = null;
    sinkronAktivitasSesi();
  }, jeda);
}
async function sinkronAktivitasSesi(paksa = false) {
  if (!state.user || sinkronBerjalan) return;
  if (!paksa && !aktivitasBelumSinkron) return;
  if (!paksa && Date.now() - sinkronTerakhir < batasSinkronSesi()) {
    jadwalkanSinkronSesi();
    return;
  }
  if (timerSinkronSesi) { clearTimeout(timerSinkronSesi); timerSinkronSesi = null; }
  sinkronBerjalan = true;
  aktivitasBelumSinkron = false;
  try {
    const data = await api('/api/session/activity', {
      method: 'POST', timeout: 10000, body: { activityAt: aktivitasTerakhir },
    });
    aturKonfigurasiSesi(data.sessionIdle);
    sinkronTerakhir = Date.now();
  } catch (err) {
    if (!/tidak aktif/i.test(err.message)) aktivitasBelumSinkron = true;
  } finally {
    sinkronBerjalan = false;
  }
}
function catatAktivitas({ paksaSinkron = false, dariApi = false, event = null } = {}) {
  if (!state.user || sesiSedangBerakhir) return;
  // Gerakan menuju tombol Tetap masuk jangan menghapus peringatan sebelum
  // kliknya sampai; klik tombol itu sendiri yang mengulang hitungan.
  if (event?.target?.closest?.('#peringatan-sesi')) return;
  const sekarang = Date.now();
  const sedangPeringatan = peringatanSesiTampil;
  aktivitasTerakhir = sekarang;
  if (sedangPeringatan) hapusPeringatanSesi();
  // API itu sendiri sudah memperbarui last_seen_at di server.
  if (dariApi) {
    sinkronTerakhir = sekarang;
    aktivitasBelumSinkron = false;
  } else {
    aktivitasBelumSinkron = true;
  }
  // Geser kursor dan scroll bisa sangat sering: cukup tangani sedetik
  // sekali untuk timer, kecuali saat peringatan tampil atau dipaksa.
  if (paksaSinkron || sedangPeringatan || sekarang - aktivitasTerakhirDitangani >= 1000) {
    aktivitasTerakhirDitangani = sekarang;
    // Tab lain memakai cookie sesi yang sama, jadi aktivitas di tab ini
    // juga mengulang hitungan di tab lain.
    try { localStorage.setItem('monitoring-aktivitas-terakhir', String(sekarang)); } catch (_) {}
    jadwalkanSesi();
    if (!dariApi) sinkronAktivitasSesi(paksaSinkron || sedangPeringatan);
  }
}
function tampilkanPeringatanSesi() {
  if (!state.user || peringatanSesiTampil) return;
  const sisa = state.sessionIdle.timeoutMs - (Date.now() - aktivitasTerakhir);
  if (sisa <= 0) { sesiBerakhir(); return; }
  peringatanSesiTampil = true;
  const kotak = document.createElement('div');
  kotak.id = 'peringatan-sesi';
  kotak.className = 'session-warning';
  kotak.setAttribute('role', 'alertdialog');
  kotak.setAttribute('aria-live', 'assertive');
  kotak.setAttribute('aria-label', 'Peringatan sesi akan berakhir');
  kotak.innerHTML = `<div>
      <b>Sesi akan berakhir</b>
      <p>Tidak ada aktivitas. Kamu akan keluar dalam <span id="sesi-sisa">${Math.ceil(sisa / 1000)}</span> detik.</p>
    </div>
    <button type="button" class="btn primary" id="sesi-tetap-masuk">Tetap masuk</button>`;
  document.body.appendChild(kotak);
  document.getElementById('sesi-tetap-masuk')?.addEventListener('click', () => {
    catatAktivitas({ paksaSinkron: true });
  });
  const segarkan = () => {
    const el = document.getElementById('sesi-sisa');
    if (!el) return;
    const detik = Math.max(0, Math.ceil(
      (state.sessionIdle.timeoutMs - (Date.now() - aktivitasTerakhir)) / 1000,
    ));
    el.textContent = String(detik);
    if (detik <= 0) sesiBerakhir();
  };
  segarkan();
  timerHitungMundurSesi = setInterval(segarkan, 250);
}
function mulaiPantauSesi() {
  if (!state.user) return;
  sesiSedangBerakhir = false;
  aktivitasTerakhir = Date.now();
  sinkronTerakhir = Date.now();
  aktivitasTerakhirDitangani = Date.now();
  aktivitasBelumSinkron = false;
  try { localStorage.setItem('monitoring-aktivitas-terakhir', String(aktivitasTerakhir)); } catch (_) {}
  hapusPeringatanSesi();
  jadwalkanSesi();
}
async function sesiBerakhir(pesan) {
  if (sesiSedangBerakhir) return;
  sesiSedangBerakhir = true;
  hentikanPantauSesi();
  const batasMenit = Math.round(state.sessionIdle.timeoutMs / 60000);
  state.user = null;
  state.otp = null;
  state.pesan = '';
  state.error = pesan || `Sesi berakhir karena tidak aktif selama ${batasMenit} menit. Silakan masuk lagi.`;
  // Server sudah menghapus sesi yang kedaluwarsa; panggilan ini juga
  // membersihkan cookie bila timer klien yang lebih dulu mencapai batas.
  await api('/api/logout', { method: 'POST', timeout: 10000 }).catch(() => {});
  renderAuth();
}
// Peristiwa aktivitas didaftarkan sekali. Scroll memakai capture supaya
// guliran di dalam tabel/panel juga terhitung.
['mousemove', 'mousedown', 'click', 'keydown', 'touchstart', 'wheel', 'pointerdown']
  .forEach((nama) => window.addEventListener(nama, (event) => catatAktivitas({ event }), { passive: true }));
window.addEventListener('scroll', (event) => catatAktivitas({ event }), { passive: true, capture: true });
// Kembali ke tab bukan aktivitas yang mengulang hitungan. Cukup periksa:
// sudah lewat batas berarti langsung ke login, masuk masa peringatan
// berarti peringatan ditampilkan.
window.addEventListener('storage', (event) => {
  if (!state.user || event.key !== 'monitoring-aktivitas-terakhir') return;
  const waktu = Number(event.newValue);
  if (waktu > aktivitasTerakhir) {
    aktivitasTerakhir = waktu;
    hapusPeringatanSesi();
    jadwalkanSesi();
  }
});
function periksaSesiSaatKembali() {
  if (!state.user || document.visibilityState === 'hidden') return;
  try {
    const bersama = Number(localStorage.getItem('monitoring-aktivitas-terakhir'));
    if (bersama > aktivitasTerakhir) aktivitasTerakhir = bersama;
  } catch (_) {}
  const diam = Date.now() - aktivitasTerakhir;
  if (diam >= state.sessionIdle.timeoutMs) sesiBerakhir();
  else if (diam >= state.sessionIdle.timeoutMs - state.sessionIdle.warnBeforeMs) {
    tampilkanPeringatanSesi();
    jadwalkanSesi();
  }
}
document.addEventListener('visibilitychange', periksaSesiSaatKembali);
window.addEventListener('focus', periksaSesiSaatKembali);
window.addEventListener('pageshow', periksaSesiSaatKembali);

const snapQ = () => state.snapshotId ? `snapshot=${encodeURIComponent(state.snapshotId)}` : '';
function tanggalId(iso) {
  if (!iso) return '-';
  const [y, m, d] = iso.split('-').map(Number);
  const bulan = ['', 'Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
  return `${d} ${bulan[m]} ${y}`;
}
// Hanya satu snapshot aktif yang tersimpan (snapshot lama otomatis diganti
// saat upload), jadi periode cukup ditampilkan sebagai informasi biasa,
// bukan pemilih. Label diambil dari respons API yang sudah ada.
function periodeInfo(snap) {
  const label = snap?.label || state.snapshots[0]?.label || '';
  return label ? `<p class="periode-info">Periode: <b>${esc(label)}</b></p>` : '';
}
function freshChips(f, snap) {
  if (!f) return periodeInfo(snap);
  const label = snap === undefined ? (state.snapshots[0]?.label || '') : (snap?.label || '');
  return `<div class="fresh">
    ${label ? `<span class="chip">Periode: <b>${esc(label)}</b></span>` : ''}
    <span class="chip">ST: ${esc(tanggalId(f.st))}</span>
    <span class="chip">Trx Digipos: ${esc(tanggalId(f.trx_digipos))}</span>
    <span class="chip">Omzet: ${esc(tanggalId(f.omzet))}</span>
  </div>`;
}

const MENUS = [
  ['beranda', 'Beranda'], ['gap', 'Kejar Gap'], ['kabupaten', 'Kabupaten & SF'],
  ['harian', 'Penjualan Harian'], ['manfee', 'Manfee'], ['upload', 'Upload & Riwayat'],
  ['pengguna', 'Pengguna'],
];
function visibleMenus() {
  return MENUS.filter(([key]) => {
    if (key === 'pengguna') return isSuper();
    if (key === 'upload') return isAdmin();
    return true;
  });
}
// Tombol tema ikon saja: matahari saat tema terang, bulan saat tema gelap,
// supaya keadaan aktif terbaca dari ikonnya. Label aksesibilitas menyebut
// ganti tema dan tema yang sedang aktif.
const IKON_TEMA = `<svg class="ikon-matahari" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true" focusable="false"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg><svg class="ikon-bulan" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/></svg>`;
function tombolTema(id, kelas) {
  const gelap = document.documentElement.dataset.theme === 'dark';
  const label = `Ganti tema, sekarang ${gelap ? 'gelap' : 'terang'}`;
  return `<button type="button" class="tema-btn${kelas ? ' ' + kelas : ''}" id="${id}" aria-label="${label}" title="${label}">${IKON_TEMA}</button>`;
}
const ICON_PATH = {
  beranda:'<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>',
  gap:'<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1"/>',
  kabupaten:'<path d="M3 21h18M5 21V7l7-4 7 4v14M9 10h.01M15 10h.01M9 14h.01M15 14h.01M10 21v-4h4v4"/>',
  harian:'<path d="M3 3v18h18M7 15v-4M12 15V6M17 15V9"/>',
  manfee:'<rect x="3" y="5" width="18" height="14" rx="3"/><path d="M21 10h-6a2 2 0 0 0 0 4h6M16 12h.01"/>',
  upload:'<path d="M12 16V3m-5 5 5-5 5 5M4 15v5h16v-5"/>',
  pengguna:'<circle cx="9" cy="7" r="3"/><path d="M3 21v-3a6 6 0 0 1 12 0v3M16 4a3 3 0 0 1 0 6M21 21v-3a6 6 0 0 0-3-5"/>',
  logout:'<path d="M10 3H4v18h6M9 12h12m-4-4 4 4-4 4"/>',
  collapse:'<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16m7-11-3 3 3 3"/>',
  arrow:'<path d="m9 18 6-6-6-6"/>',
  more:'<circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/>',
  check:'<path d="m5 12 4 4L19 6"/>',
  file:'<path d="M5 3h9l5 5v13H5zM14 3v6h5M8 13h8M8 17h8"/>',
};
const ikon = (name) => `<svg class="ui-icon" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON_PATH[name] || ICON_PATH.beranda}</svg>`;
const brandMark = () => `<span class="brand-mark">${ikon('harian')}</span>`;
const clampPct = (v) => Math.max(0, Math.min(100, Number(v || 0) * 100));
const barTone = (v) => v >= 1 ? 'good' : v > 0 ? 'near' : 'accent';
const progress = (v) => `<span class="bar mini ${barTone(v)}"><i style="width:${clampPct(v)}%"></i></span>`;
let sidebarCollapsed = false;
let gapLayout = 'auto';
let userTab = 'accounts';
try { sidebarCollapsed = localStorage.getItem('monitoring-sidebar') === 'compact'; } catch (_) {}
function renderShell(inner) {
  const menus = visibleMenus();
  // Transisi masuk hanya saat pindah menu, bukan setiap filter berubah.
  const masukMenu = menuTerakhirAnimasi !== state.view;
  menuTerakhirAnimasi = state.view;
  const navBtn = ([key, label]) => `<button type="button" data-view="${key}" title="${esc(label)}" ${state.view === key ? 'aria-current="page"' : ''}>${ikon(key)}<span class="nav-label">${label}</span></button>`;
  const label = menus.find(([k]) => k === state.view)?.[1] || 'Beranda';
  const initials = esc((state.user.name || 'M').trim().slice(0, 2).toUpperCase());
  $app.innerHTML = `<div class="shell${sidebarCollapsed ? ' compact' : ''}" data-page="${esc(state.view)}">
    <aside class="sidebar">
      <div class="brand">${brandMark()}<div class="brand-text"><h1>Monitoring</h1><p>Bali Timur</p></div></div>
      <div class="nav-group"><span class="nav-caption">MONITORING</span>${menus.filter(([k]) => !['upload','pengguna'].includes(k)).map(navBtn).join('')}</div>
      ${menus.some(([k]) => ['upload','pengguna'].includes(k)) ? `<div class="nav-group"><span class="nav-caption">ADMINISTRASI</span>${menus.filter(([k]) => ['upload','pengguna'].includes(k)).map(navBtn).join('')}</div>` : ''}
      <div class="spacer"></div>
      <div class="sidebar-profile"><span class="avatar">${initials}</span><span class="brand-text"><b>${esc(state.user.name)}</b><small>${esc(ROLE_LABEL[state.user.role])}</small></span></div>
    </aside>
    <main class="main">
      <header class="topbar">
        <div class="top-title"><button class="icon-btn collapse-btn" type="button" id="sidebar-toggle" aria-label="Ringkas atau buka sidebar" aria-expanded="${!sidebarCollapsed}">${ikon('collapse')}</button>
        <div><div class="mobile-brand">Monitoring Bali Timur</div><h1>${esc(label)}</h1></div></div>
        <div class="top-actions">
          ${tombolTema('tema-btn', 'icon-btn')}
          <button type="button" class="icon-btn logout-btn" id="keluar-btn" aria-label="Keluar" title="Keluar">${ikon('logout')}<span>Keluar</span></button>
        </div>
      </header>
      <div class="content${masukMenu ? ' page-enter' : ''}">
      ${state.error ? `<div class="error" role="alert">${esc(state.error)}</div>` : ''}
      ${state.pesan ? `<div class="notice" role="status">${esc(state.pesan)}</div>` : ''}
      ${inner}
      </div>
    </main>
    <nav class="bottomnav" aria-label="Menu utama">${menus.slice(0,4).map(navBtn).join('')}<button type="button" id="mobile-more-toggle" aria-expanded="false" aria-controls="mobile-more" ${menus.slice(4).some(([key])=>key===state.view)?'aria-current="page"':''}>${ikon('more')}<span>Lainnya</span></button></nav>
    <div class="mobile-more" id="mobile-more" hidden>${menus.slice(4).map(navBtn).join('')}</div>
  </div>`;
  $app.querySelectorAll('[data-view]').forEach((b) => b.addEventListener('click', () => {
    state.view = b.dataset.view; state.error = ''; state.pesan = ''; window.scrollTo(0,0); render();
  }));
  document.getElementById('sidebar-toggle')?.addEventListener('click', (e) => {
    sidebarCollapsed = !sidebarCollapsed;
    $app.querySelector('.shell').classList.toggle('compact', sidebarCollapsed);
    e.currentTarget.setAttribute('aria-expanded', String(!sidebarCollapsed));
    try { localStorage.setItem('monitoring-sidebar', sidebarCollapsed ? 'compact' : 'full'); } catch (_) {}
  });
  document.getElementById('mobile-more-toggle')?.addEventListener('click',e=>{
    const panel=document.getElementById('mobile-more');panel.hidden=!panel.hidden;
    e.currentTarget.setAttribute('aria-expanded',String(!panel.hidden));
  });
  // Navigasi bawah HP bisa digeser; menu aktif digeser ke tengah supaya
  // selalu terlihat, termasuk menu paling kanan seperti Pengguna.
  const navBawah = $app.querySelector('.bottomnav');
  const menuAktif = navBawah?.querySelector('[aria-current="page"]');
  if (navBawah && menuAktif) {
    requestAnimationFrame(() => {
      navBawah.scrollLeft = Math.max(0, menuAktif.offsetLeft - (navBawah.clientWidth - menuAktif.offsetWidth) / 2);
    });
  }
  const tema = () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    try { localStorage.setItem('monitoring-tema', next); } catch (e) {}
    const label = `Ganti tema, sekarang ${next === 'dark' ? 'gelap' : 'terang'}`;
    ['tema-btn', 'tema-btn-2'].forEach((id) => {
      const b = document.getElementById(id);
      if (b) { b.setAttribute('aria-label', label); b.title = label; }
    });
  };
  ['tema-btn', 'tema-btn-2'].forEach((id) => document.getElementById(id)?.addEventListener('click', tema));
  const keluar = async () => {
    hentikanPantauSesi();
    await api('/api/logout', { method: 'POST' }).catch(() => {});
    state.user = null; state.otp = null; state.error = ''; state.pesan = ''; render();
  };
  ['keluar-btn', 'keluar-btn-2'].forEach((id) => document.getElementById(id)?.addEventListener('click', keluar));
}
let otpTimer = null;
function hentikanTimerOtp() {
  if (otpTimer) { clearInterval(otpTimer); otpTimer = null; }
}
function renderAuth() {
  menuTerakhirAnimasi = '';
  if (!state.user) hentikanPantauSesi();
  hentikanTimerOtp();
  const setup = state.needsSetup;
  const otp = state.otp;
  $app.innerHTML = `<div class="auth"><div class="auth-card">
    <div class="brand">
    ${brandMark()}<div><h1>Monitoring Bali Timur</h1>
    <p>${setup ? 'Buat akun Admin Utama pertama.' : otp ? 'Masukkan kode yang dikirim ke email.' : 'Masuk untuk melihat data monitoring.'}</p></div></div>
    ${state.error ? `<div class="error" role="alert">${esc(state.error)}</div>` : ''}
    ${state.pesan ? `<div class="notice" role="status">${esc(state.pesan)}</div>` : ''}
    ${otp ? `
    <p class="muted">Kode 6 digit dikirim ke <b>${esc(otp.emailMasked)}</b>. Kode berlaku 5 menit.</p>
    <form id="otp-form">
      <label class="f">Kode OTP<input name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" required placeholder="000000"></label>
      <button class="btn primary" type="submit">Verifikasi dan masuk</button>
    </form>
    <p><button type="button" class="btn" id="otp-resend">Kirim ulang kode</button>
    <button type="button" class="btn" id="otp-back">Kembali</button></p>`
    : `
    <form id="auth-form">
      ${setup ? '<label class="f">Nama<input name="name" autocomplete="name" required></label>' : ''}
      ${setup ? '<label class="f">Email (untuk OTP Admin)<input name="email" type="email" autocomplete="email"></label>' : ''}
      <label class="f">Username<input name="username" autocomplete="username" required></label>
      <label class="f">Password<input name="password" type="password" autocomplete="${setup ? 'new-password' : 'current-password'}" required minlength="8"></label>
      <button class="btn primary" type="submit">${setup ? 'Buat akun Admin Utama' : 'Masuk'}</button>
    </form>
    ${setup ? '<p class="muted">Akun pertama ini menjadi Admin Utama, satu-satunya yang bisa membuat akun lain.</p>' : ''}`}
  </div></div>`;
  if (otp) {
    const tombolUlang = document.getElementById('otp-resend');
    const segarkanTombol = () => {
      const sisa = Math.max(0, Math.ceil((otp.resendAt - Date.now()) / 1000));
      tombolUlang.disabled = sisa > 0;
      tombolUlang.textContent = sisa > 0 ? `Kirim ulang (${sisa} detik)` : 'Kirim ulang kode';
      if (sisa <= 0) hentikanTimerOtp();
    };
    segarkanTombol();
    if (otp.resendAt > Date.now()) otpTimer = setInterval(segarkanTombol, 500);
    document.getElementById('otp-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const code = new FormData(e.target).get('code');
      state.error = ''; state.pesan = '';
      try {
        const data = await api('/api/login/otp', { method: 'POST', body: { challenge: otp.challenge, code } });
        state.otp = null; state.user = data.user; state.needsSetup = false;
        aturKonfigurasiSesi(data.sessionIdle);
        await muatSnapshots();
        mulaiPantauSesi();
        render();
      } catch (err) { state.error = err.message; renderAuth(); }
    });
    tombolUlang.addEventListener('click', async () => {
      state.error = ''; state.pesan = '';
      try {
        const data = await api('/api/login/otp/resend', { method: 'POST', body: { challenge: otp.challenge } });
        state.otp = { ...otp, emailMasked: data.emailMasked || otp.emailMasked, resendAt: Date.now() + (data.resendIn || 60) * 1000 };
        state.pesan = 'Kode baru dikirim. Periksa email, termasuk folder spam.';
      } catch (err) { state.error = err.message; }
      renderAuth();
    });
    document.getElementById('otp-back').addEventListener('click', () => {
      state.otp = null; state.error = ''; state.pesan = ''; renderAuth();
    });
    document.querySelector('#otp-form input')?.focus();
    return;
  }
  document.getElementById('auth-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    state.error = ''; state.pesan = '';
    try {
      const data = await api(setup ? '/api/setup' : '/api/login', {
        method: 'POST',
        body: { username: fd.get('username'), name: fd.get('name'), email: fd.get('email'), password: fd.get('password') },
      });
      if (data.otpRequired) {
        state.otp = {
          challenge: data.challenge,
          emailMasked: data.emailMasked || 'email akun ini',
          resendAt: Date.now() + (data.resendIn || 0) * 1000,
        };
        if (data.deliveryError) state.error = data.deliveryError;
        else state.pesan = 'Kode dikirim. Periksa email, termasuk folder spam.';
        renderAuth();
        return;
      }
      state.user = data.user; state.needsSetup = false;
      aturKonfigurasiSesi(data.sessionIdle);
      await muatSnapshots();
      mulaiPantauSesi();
      render();
    } catch (err) { state.error = err.message; renderAuth(); }
  });
}
async function muatSnapshots() {
  const data = await api('/api/snapshots');
  state.snapshots = data.snapshots;
  state.snapshotId = data.snapshots.length ? String(data.snapshots[0].id) : '';
}

function kosongHtml() {
  return `<div class="card"><h2>Belum ada data monitoring</h2>
    <p class="muted">Belum ada snapshot tersimpan. ${isAdmin()
      ? 'Upload file master (.xlsx, 11 sheet) lewat menu <b>Upload &amp; Riwayat</b>, periksa pratinjaunya, lalu simpan.'
      : 'Minta Admin mengupload file master lewat menu Upload &amp; Riwayat.'}</p>
    ${isAdmin() ? '<button type="button" class="btn primary" id="ke-upload">Ke Upload &amp; Riwayat</button>' : ''}
  </div>`;
}
function bindKosong() {
  document.getElementById('ke-upload')?.addEventListener('click', () => { state.view = 'upload'; render(); });
}
const adaData = () => state.snapshots.length > 0;

async function viewBeranda() {
  if (!adaData()) { renderShell(kosongHtml()); bindKosong(); return; }
  const d = await api('/api/dashboard?' + snapQ());
  const t = d.total;
  const baris = (label, nilai, detail = '') => `<div class="summary-row"><span>${esc(label)}</span><b>${nilai}</b>${detail ? `<span class="summary-detail">${detail}</span>` : ''}</div>`;
  const tombolGap = (kategori, label) => `<button type="button" class="btn" data-kpi-gap="${esc(kategori)}">${esc(label)}</button>`;
  const panelOa = (judul, metrik, fieldOa, kategori, labelTombol) => `
    <h2>${judul}</h2>
    <p class="lead">${pct(t.ratio[metrik])} · ${fmt(t[fieldOa])} dari ${fmt(t.outlet)} outlet OA · gap ${fmt(t.gap[metrik])} outlet.</p>
    <div class="summary-rows">
      ${d.perKab.map((k) => baris(k.label, pct(k.ratio[metrik]), `${fmt(k[fieldOa])} dari ${fmt(k.outlet)} outlet OA · gap ${fmt(k.gap[metrik])}`)).join('')}
    </div>
    <p class="summary-actions">${tombolGap(kategori, labelTombol)}</p>`;
  const panel = () => {
    switch (state.kpiTerpilih) {
      case 'oa-sa': return panelOa('Ringkasan OA SA All', 'sa', 'oaSa', 'tier0-perdana', 'Lihat Tier 0 perdana di Kejar Gap');
      case 'oa-simpati': return panelOa('Ringkasan OA Simpati', 'simpati', 'oaSimpati', 'simpati-belum-oa', 'Lihat Simpati belum OA di Kejar Gap');
      case 'oa-byu': return panelOa('Ringkasan OA BYU', 'byu', 'oaByu', 'byu-belum-oa', 'Lihat BYU belum OA di Kejar Gap');
      case 'oa-vf': return panelOa('Ringkasan OA VF', 'vf', 'oaVf', 'tier0-voucher', 'Lihat Tier 0 voucher di Kejar Gap');
      case 'qty-sa': return `
        <h2>Ringkasan Qty SA MtD</h2>
        <p class="lead">Total ${fmt(t.sa)} perdana · Simpati ${fmt(t.simpati)} · BYU ${fmt(t.byu)}.</p>
        <div class="summary-rows">
          ${d.perKab.map((k) => baris(k.label, fmt(k.sa), `Simpati ${fmt(k.simpati)} · BYU ${fmt(k.byu)}`)).join('')}
        </div>`;
      case 'qty-vf': return `
        <h2>Ringkasan Qty VF MtD</h2>
        <p class="lead">Total ${fmt(t.vf)} voucher · Cashless OA ${pct(t.ratio.cashless)} (${fmt(t.oaCashless)} dari ${fmt(t.outlet)} outlet) · gap ${fmt(t.gap.cashless)} outlet.</p>
        <div class="summary-rows">
          ${d.perKab.map((k) => baris(k.label, fmt(k.vf), `Cashless OA ${pct(k.ratio.cashless)} · gap ${fmt(k.gap.cashless)} dari ${fmt(k.outlet)} outlet`)).join('')}
        </div>`;
      case 'manfee': return `
        <h2>Ringkasan Manfee total</h2>
        <div class="summary-rows">
          ${baris('ST Perdana', rp(t.manfee.perdana))}
          ${baris('ST Voucher', rp(t.manfee.voucher))}
          ${baris('Outlet Aktif', rp(t.manfee.aktif))}
          ${baris('Subtotal tanpa omzet', rp(t.manfee.tanpaOmzet))}
          ${baris('Omzet', rp(t.manfee.omzet))}
          ${baris('Total termasuk omzet', rp(t.manfee.total))}
        </div>
        <h3 class="summary-subtitle">Per kabupaten</h3>
        <div class="summary-rows">
          ${d.perKab.map((k) => baris(k.label, rp(k.manfee.total), `Perdana ${rp(k.manfee.perdana)} · Voucher ${rp(k.manfee.voucher)} · Aktif ${rp(k.manfee.aktif)} · Omzet ${rp(k.manfee.omzet)}`)).join('')}
        </div>`;
      case 'tier0': return `
        <h2>Ringkasan Tier 0</h2>
        <p class="lead">Total ${fmt(t.tier0Perdana + t.tier0Voucher)} outlet · Perdana ${fmt(t.tier0Perdana)} · Voucher ${fmt(t.tier0Voucher)}.</p>
        <div class="summary-rows">
          ${d.perKab.map((k) => baris(k.label, fmt(k.tier0Perdana + k.tier0Voucher), `Perdana ${fmt(k.tier0Perdana)} · Voucher ${fmt(k.tier0Voucher)} dari ${fmt(k.outlet)} outlet`)).join('')}
        </div>
        <p class="summary-actions">${tombolGap('tier0-perdana', 'Lihat Tier 0 perdana di Kejar Gap')} ${tombolGap('tier0-voucher', 'Lihat Tier 0 voucher di Kejar Gap')}</p>`;
      default: return '';
    }
  };
  const kpi = (key, lab, val, sub, hot, angka, formatAngka) => {
    const terpilih = state.kpiTerpilih === key;
    const metric = { 'oa-sa':'sa','oa-simpati':'simpati','oa-byu':'byu','oa-vf':'vf' }[key];
    const symbol = key === 'manfee' ? 'manfee' : key === 'tier0' ? 'gap' : metric ? 'kabupaten' : 'harian';
    return `<button type="button" class="kpi kpi-btn${hot ? ' hot' : ''}${terpilih ? ' selected' : ''}" data-kpi="${key}" aria-pressed="${terpilih}" aria-expanded="${terpilih}" aria-controls="kpi-ringkasan" aria-label="${esc(lab)}, tampilkan ringkasan"><span class="kpi-top"><span class="lab">${lab}</span><span class="metric-icon">${ikon(symbol)}</span></span><span class="val" data-count="${angka}" data-format="${formatAngka}" data-final="${esc(val)}">${val}</span>${metric ? progress(t.ratio[metric]) : ''}<span class="sub">${sub}</span></button>`;
  };
  const gambar = (hitungAngka = false) => {
    const isiPanel = panel();
    renderShell(`${freshChips(d.snapshot.freshness, d.snapshot)}
    <div class="kpis dashboard-kpis">
      ${kpi('oa-sa', 'OA SA All', pct(t.ratio.sa), `${fmt(t.oaSa)} dari ${fmt(t.outlet)} outlet · gap ${fmt(t.gap.sa)}`, true, t.ratio.sa, 'pct')}
      ${kpi('oa-simpati', 'OA Simpati', pct(t.ratio.simpati), `${fmt(t.oaSimpati)} outlet · gap ${fmt(t.gap.simpati)}`, false, t.ratio.simpati, 'pct')}
      ${kpi('oa-byu', 'OA BYU', pct(t.ratio.byu), `${fmt(t.oaByu)} outlet · gap ${fmt(t.gap.byu)}`, false, t.ratio.byu, 'pct')}
      ${kpi('oa-vf', 'OA VF', pct(t.ratio.vf), `${fmt(t.oaVf)} outlet · gap ${fmt(t.gap.vf)}`, false, t.ratio.vf, 'pct')}
      ${kpi('qty-sa', 'Qty SA MtD', fmt(t.sa), `Simpati ${fmt(t.simpati)} · BYU ${fmt(t.byu)}`, false, t.sa, 'int')}
      ${kpi('qty-vf', 'Qty VF MtD', fmt(t.vf), `Cashless OA ${pct(t.ratio.cashless)} · gap ${fmt(t.gap.cashless)}`, false, t.vf, 'int')}
      ${kpi('manfee', 'Manfee total', rp(t.manfee.total), `Tanpa omzet ${rp(t.manfee.tanpaOmzet)}`, true, t.manfee.total, 'rp')}
      ${kpi('tier0', 'Tier 0', fmt(t.tier0Perdana + t.tier0Voucher), `Perdana ${fmt(t.tier0Perdana)} · Voucher ${fmt(t.tier0Voucher)}`, false, t.tier0Perdana + t.tier0Voucher, 'int')}
    </div>
    ${isiPanel
      ? `<section class="card kpi-panel" id="kpi-ringkasan" aria-live="polite">${isiPanel}</section>`
      : '<p class="kpi-hint">Klik kartu untuk melihat ringkasannya.</p>'}
    <section class="card"><h2>Gap terbesar</h2>
      ${d.aksi.map((a) => `<button type="button" class="rowline" data-aksi="${esc(a.kategori)}"><span class="action-name">${ikon('gap')}${esc(a.label)}</span><b class="action-count">${fmt(a.jumlah)} outlet</b>${ikon('arrow')}</button>`).join('')}
    </section>`);
    if (hitungAngka) animasiAngkaKpi();
    $app.querySelectorAll('[data-kpi]').forEach((b) => b.addEventListener('click', () => {
      const tutup = state.kpiTerpilih === b.dataset.kpi;
      const selesai = () => {
        state.kpiTerpilih = tutup ? '' : b.dataset.kpi;
        gambar();
        $app.querySelector(`[data-kpi="${b.dataset.kpi}"]`)?.focus({ preventScroll: true });
      };
      const panelEl = document.getElementById('kpi-ringkasan');
      if (tutup && panelEl && !gerakDikurangi()) {
        panelEl.classList.add('panel-closing');
        setTimeout(selesai, 170);
      } else selesai();
    }));
    $app.querySelectorAll('[data-kpi-gap]').forEach((b) => b.addEventListener('click', () => {
      state.gap = { ...state.gap, kategori: b.dataset.kpiGap, page: 1 };
      state.view = 'gap'; render();
    }));
    $app.querySelectorAll('[data-aksi]').forEach((b) => b.addEventListener('click', () => {
      state.gap = { ...state.gap, kategori: b.dataset.aksi, page: 1 };
      state.view = 'gap'; render();
    }));
  };
  gambar(true);
}

async function viewGap() {
  if (!adaData()) { renderShell(kosongHtml()); bindKosong(); return; }
  const g = state.gap;
  const params = new URLSearchParams({ kategori: g.kategori, kab: g.kab, sf: g.sf, hari: g.hari, q: g.q, sort: g.sort, page: g.page, pageSize: 25 });
  if (state.snapshotId) params.set('snapshot', state.snapshotId);
  const d = await api('/api/gap?' + params);
  // Dropdown SF menyesuaikan kabupaten terpilih: hanya SF kabupaten itu.
  const sfPerKab = Array.isArray(d.sfPerKab) && d.sfPerKab.length
    ? d.sfPerKab : (d.sfList || []).map((sf) => ({ sf, kab: '' }));
  state.gapSfPerKab = sfPerKab;
  const sfPilihan = sfPerKab.filter((x) => !g.kab || x.kab === g.kab).map((x) => x.sf);
  if (g.sf && !sfPilihan.includes(g.sf)) {
    // SF terpilih bukan dari kabupaten ini: kembali ke Semua SF lalu muat ulang.
    state.gap.sf = ''; state.gap.page = 1; render(); return;
  }
  const csvParams = new URLSearchParams(params); csvParams.delete('page'); csvParams.delete('pageSize');
  const opt = (v, label, cur) => `<option value="${esc(v)}" ${String(v) === String(cur) ? 'selected' : ''}>${esc(label)}</option>`;
  renderShell(`${periodeInfo(d.snapshot)}
    <p class="lead">${fmt(d.total)} outlet pada kategori ini. Potensi adalah tambahan manfee bila naik ke tier berikut.</p>
    <div class="tabs" role="group" aria-label="Kategori gap">
      ${d.kategoriList.map((k) => `<button type="button" data-kat="${esc(k.key)}" aria-pressed="${k.key === g.kategori}">${esc(k.label)} (${fmt(k.jumlah)})</button>`).join('')}
    </div>
    <div class="filters">
      <label class="f">Kabupaten<select id="f-kab">${opt('', 'Semua kabupaten', g.kab)}${['BANGLI', 'GIANYAR', 'KARANGASEM', 'KLUNGKUNG'].map((k) => opt(k, k === 'KARANGASEM' ? 'Karangasem' : k[0] + k.slice(1).toLowerCase(), g.kab)).join('')}</select></label>
      <label class="f">SF<select id="f-sf">${opt('', 'Semua SF', g.sf)}${sfPilihan.map((s) => opt(s, s, g.sf)).join('')}</select></label>
      <label class="f">Hari kunjungan<select id="f-hari">${opt('', 'Semua hari', g.hari)}${d.hariList.map((h) => opt(h, h, g.hari)).join('')}</select></label>
      <label class="f">Urutkan<select id="f-sort">${opt('potensi', 'Potensi manfee terbesar', g.sort)}${opt('kurang', 'Kurang paling sedikit', g.sort)}</select></label>
      <label class="f full">Cari nama outlet atau ID<input id="f-q" value="${esc(g.q)}" placeholder="Ketik lalu tekan Enter"></label>
    </div>
    <div class="list-toolbar"><div class="layout-switch" role="group" aria-label="Tampilan outlet">
      ${[['auto','Otomatis'],['table','Tabel'],['cards','Kartu']].map(([key, label]) => `<button class="btn" type="button" data-gap-layout="${key}" aria-pressed="${gapLayout === key}">${label}</button>`).join('')}
      </div><a class="btn" href="${BASE}api/gap.csv?${csvParams}">${ikon('file')} Unduh CSV</a></div>
    <div class="gap-results" data-layout="${gapLayout}">
    ${d.rows.length ? `<div class="tablewrap gap-table"><table><thead><tr><th>Outlet / SF</th><th>Simpati</th><th>BYU</th><th>SA</th><th>VF</th><th>Trx</th><th>Omzet status</th><th>Peluang</th></tr></thead><tbody>
      ${d.rows.map((o) => `<tr><td><b>${esc(o.nama)}</b><small>${esc(o.id)} · ${esc(o.kab)} · ${esc(o.kec)}</small><small>${esc(o.sf)} · ${esc(o.hari)} (${esc(o.jadwal)})</small></td>${['simpati','byu','sa','vf','trx_total','omzet_status'].map(k=>`<td>${fmt(o[k])}</td>`).join('')}<td>${o.peluang ? `<b class="opportunity">${o.peluang.potensi ? rp(o.peluang.potensi) : '–'}</b><small>${esc(o.peluang.jenis)} · kurang ${fmt(o.peluang.kurang)} ke ${esc(o.peluang.label)}</small>` : '–'}</td></tr>`).join('')}
    </tbody></table></div>` : ''}
    <div class="gap-cards">
    ${d.rows.length ? d.rows.map((o) => `<article class="outlet-card">
      <div class="nama">${esc(o.nama)}</div>
      <div class="meta">${esc(o.id)} · ${esc(o.kab)} · ${esc(o.kec)} · ${esc(o.sf)} · kunjungan ${esc(o.hari)} (${esc(o.jadwal)})</div>
      <div class="nums"><span>Simpati <b>${fmt(o.simpati)}</b></span><span>BYU <b>${fmt(o.byu)}</b></span><span>SA <b>${fmt(o.sa)}</b></span><span>VF <b>${fmt(o.vf)}</b></span><span>Trx <b>${fmt(o.trx_total)}</b></span><span>Omzet status <b>${fmt(o.omzet_status)}</b></span></div>
      ${o.peluang ? `<div class="peluang">Peluang ${esc(o.peluang.jenis)}: kurang <b>${fmt(o.peluang.kurang)}</b> lagi ke ${esc(o.peluang.label)}${o.peluang.potensi ? `, potensi tambahan <b>${rp(o.peluang.potensi)}</b>` : ''}.</div>` : ''}
    </article>`).join('') : '<div class="card empty">Tidak ada outlet yang cocok dengan filter ini.</div>'}</div></div>
    <div class="pager">
      <button type="button" class="btn" id="page-prev" ${d.page <= 1 ? 'disabled' : ''}>Sebelumnya</button>
      <span class="muted">Halaman ${fmt(d.page)} dari ${fmt(d.pages)}</span>
      <button type="button" class="btn" id="page-next" ${d.page >= d.pages ? 'disabled' : ''}>Berikutnya</button>
    </div>`);
  $app.querySelectorAll('[data-gap-layout]').forEach(b=>b.addEventListener('click',()=>{
    gapLayout=b.dataset.gapLayout;
    $app.querySelector('.gap-results').dataset.layout=gapLayout;
    $app.querySelectorAll('[data-gap-layout]').forEach(x=>x.setAttribute('aria-pressed',String(x===b)));
  }));
  $app.querySelectorAll('[data-kat]').forEach((b) => b.addEventListener('click', () => {
    state.gap.kategori = b.dataset.kat; state.gap.page = 1; render();
  }));
  const bind = (id, key) => document.getElementById(id)?.addEventListener('change', (e) => {
    state.gap[key] = e.target.value; state.gap.page = 1; render();
  });
  document.getElementById('f-kab')?.addEventListener('change', (e) => {
    state.gap.kab = e.target.value; state.gap.page = 1;
    // SF terpilih yang bukan dari kabupaten baru kembali ke Semua SF.
    if (state.gap.sf && state.gap.kab
      && !state.gapSfPerKab.some((x) => x.sf === state.gap.sf && x.kab === state.gap.kab)) {
      state.gap.sf = '';
    }
    render();
  });
  bind('f-sf', 'sf'); bind('f-hari', 'hari'); bind('f-sort', 'sort');
  document.getElementById('f-q')?.addEventListener('change', (e) => { state.gap.q = e.target.value; state.gap.page = 1; render(); });
  document.getElementById('page-prev')?.addEventListener('click', () => { state.gap.page--; render(); });
  document.getElementById('page-next')?.addEventListener('click', () => { state.gap.page++; render(); });
}

async function viewKabupaten() {
  if (!adaData()) { renderShell(kosongHtml()); bindKosong(); return; }
  const d = await api('/api/kabupaten-sf?' + snapQ());
  const baris = (x, nama) => `<tr><td>${esc(nama)}</td><td>${fmt(x.outlet)}</td><td>${pct(x.ratio.simpati)}</td><td>${fmt(x.gap.simpati)}</td><td>${pct(x.ratio.byu)}</td><td>${fmt(x.gap.byu)}</td><td>${fmt(x.sa)}</td><td>${fmt(x.vf)}</td><td>${rp(x.manfee.total)}</td></tr>`;
  renderShell(`${periodeInfo(d.snapshot)}
    <p class="lead">Klik kabupaten untuk melihat SF-nya, klik nama SF untuk membuka Kejar Gap miliknya.</p>
    <div class="county-grid">${d.kabupaten.map((k) => `<section class="card county-card${state.kabTerbuka === k.kab ? ' expanded' : ''}">
      <button type="button" class="county-button" data-kab="${esc(k.kab)}" aria-expanded="${state.kabTerbuka === k.kab}"><span class="county-top"><span class="metric-icon">${ikon('kabupaten')}</span><b>${esc(k.label)}</b>${ikon('arrow')}</span><span class="county-metrics"><span><small>OA Simpati</small><strong>${pct(k.ratio.simpati)}</strong></span><span><small>Manfee</small><strong>${rp(k.manfee.total)}</strong></span></span>${progress(k.ratio.simpati)}<span class="muted">${fmt(k.outlet)} outlet · Gap ${fmt(k.gap.simpati)} outlet</span></button>
      ${state.kabTerbuka === k.kab ? `<div class="tablewrap" style="margin-top:10px"><table>
        <thead><tr><th>SF</th><th>Outlet</th><th>OA Simpati</th><th>Gap</th><th>OA BYU</th><th>Gap</th><th>Qty SA</th><th>Qty VF</th><th>Manfee</th></tr></thead>
        <tbody>${k.sf.map((s) => baris(s, s.sf)).join('')}</tbody></table></div>
        <p>${k.sf.map((s) => `<button type="button" class="btn" data-sf-gap="${esc(s.sf)}" data-kab-gap="${esc(k.kab)}" style="margin:0 6px 6px 0">Gap ${esc(s.sf)}</button>`).join('')}</p>` : ''}
    </section>`).join('') || '<div class="card empty">Tidak ada data.</div>'}</div>`);
  $app.querySelectorAll('[data-kab]').forEach((b) => b.addEventListener('click', () => {
    state.kabTerbuka = state.kabTerbuka === b.dataset.kab ? '' : b.dataset.kab; render();
  }));
  $app.querySelectorAll('[data-sf-gap]').forEach((b) => b.addEventListener('click', () => {
    state.gap = { ...state.gap, kab: b.dataset.kabGap, sf: b.dataset.sfGap, page: 1 };
    state.view = 'gap'; render();
  }));
}

const METRIK = [['simpati', 'Qty Simpati (Perdana)'], ['byu', 'Qty BYU (Perdana)'], ['sa', 'Qty SA All (Perdana)'], ['vf', 'Qty VF All (Voucher)']];
async function viewHarian() {
  if (!adaData()) { renderShell(kosongHtml()); bindKosong(); return; }
  const params = new URLSearchParams();
  if (state.snapshotId) params.set('snapshot', state.snapshotId);
  if (state.daily.kab) params.set('kab', state.daily.kab);
  const d = await api('/api/daily?' + params);
  const m = state.daily.metrik;
  const maks = Math.max(1, ...d.tanggal.map((t) => d.totalBaliTimur.perHari[t]?.[m] || 0));
  const sel = (v) => v === null || v === undefined ? '–' : fmt(v[m]);
  const barisTabel = (nama, perHari, total, kelas) => `<tr class="${kelas || ''}"><td>${esc(nama)}</td>${d.tanggal.map((t) => `<td class="${perHari[t] == null ? 'no-data' : Number(perHari[t][m]) === 0 ? 'zero-data' : 'positive-data'}">${sel(perHari[t])}</td>`).join('')}<td>${fmt(total[m])}</td></tr>`;
  renderShell(`${periodeInfo(d.snapshot)}
    <p class="lead">Pilih kabupaten untuk melihat penjualan tiap SF, sama seperti sheet Penjualan Harian di Excel. Tanda – berarti belum ada data.</p>
    <div class="filters">
      <label class="f">Kabupaten<select id="d-kab">
        <option value="" ${!d.kab ? 'selected' : ''}>Bali Timur (semua)</option>
        ${['BANGLI', 'GIANYAR', 'KARANGASEM', 'KLUNGKUNG'].map((k) => `<option value="${k}" ${d.kab === k ? 'selected' : ''}>${k === 'KARANGASEM' ? 'Karangasem' : k[0] + k.slice(1).toLowerCase()}</option>`).join('')}
      </select></label>
      <label class="f">Metrik<select id="d-metrik">
        ${METRIK.map(([key, label]) => `<option value="${key}" ${m === key ? 'selected' : ''}>${label}</option>`).join('')}
      </select></label>
    </div>
    <section class="card daily-chart"><h2>${esc(METRIK.find(([k]) => k === m)[1])}${d.kab ? ' · ' + esc(d.kab) : ' · Bali Timur'}</h2>
      <div class="chart-summary"><div><small>Total periode</small><strong>${fmt(d.totalBaliTimur.total[m])}</strong></div><div><small>Tertinggi per hari</small><strong>${fmt(Math.max(0,...d.tanggal.map(t=>d.totalBaliTimur.perHari[t]?.[m]||0)))}</strong></div></div>
      <div class="chart-scroll"><div class="chart-axis"><span>${fmt(maks)}</span><span>${fmt(Math.round(maks/2))}</span><span>0</span></div><div class="chart" role="group" aria-label="Grafik penjualan harian">
        ${d.tanggal.map((t, i) => { const raw=d.totalBaliTimur.perHari[t]; const v = raw?.[m] || 0; const text=raw == null?'Belum ada data':fmt(v); return `<div class="col ${raw == null?'missing':v===0?'zero':''}" tabindex="0" aria-label="${esc(t)}: ${text}" title="${esc(t)}: ${text}"><div class="plot"><i style="--i:${i};height:${v > 0 ? Math.max(1, v / maks * 100) : 0}%"></i></div><span>${Number(t.slice(8))}</span></div>`; }).join('')}
      </div></div><p class="chart-legend"><span class="legend-dot"></span> Qty <span class="legend-dash">–</span> Belum ada data <span class="legend-zero">0</span> Nol penjualan</p>
    </section>
    <div class="tablewrap"><table class="daily-table">
      <thead><tr><th>Nama SF</th>${d.tanggal.map((t) => `<th>${Number(t.slice(8))}</th>`).join('')}<th>TOTAL</th></tr></thead>
      <tbody>
        ${d.grup.map((g) => `
          ${g.sf.map((r) => barisTabel(r.sf, r.perHari, r.total)).join('')}
          ${barisTabel('Subtotal ' + g.label, g.subtotal.perHari, g.subtotal.total, 'subtotal')}`).join('')}
        ${!d.kab ? barisTabel('TOTAL BALI TIMUR', d.totalBaliTimur.perHari, d.totalBaliTimur.total, 'total') : ''}
      </tbody>
    </table></div>`);
  document.getElementById('d-kab')?.addEventListener('change', (e) => { state.daily.kab = e.target.value; render(); });
  document.getElementById('d-metrik')?.addEventListener('change', (e) => { state.daily.metrik = e.target.value; render(); });
}

async function viewManfee() {
  if (!adaData()) { renderShell(kosongHtml()); bindKosong(); return; }
  const d = await api('/api/manfee?' + snapQ());
  // Filter kabupaten dari tabel Per kabupaten: kosong berarti Bali Timur
  // (semua kabupaten). Pilihan yang tidak ada di snapshot aktif direset.
  if (state.manfeeKab && !d.perKab.some((k) => k.kab === state.manfeeKab)) state.manfeeKab = '';
  const kabTerpilih = d.perKab.find((k) => k.kab === state.manfeeKab) || null;
  const t = kabTerpilih || d.total;
  const sfTampil = kabTerpilih ? d.perSf.filter((s) => s.kab === kabTerpilih.kab) : d.perSf;
  const barisKab = (sumber, kode, label, terpilih, kelas) => `<tr class="kab-row${kelas ? ' ' + kelas : ''}${terpilih ? ' selected' : ''}" data-manfee-kab="${esc(kode)}" tabindex="0" role="button" aria-pressed="${terpilih}" title="${kode ? 'Tampilkan hanya ' + esc(label) : 'Tampilkan semua kabupaten'}">
      <td>${esc(label)}</td><td>${rp(sumber.manfee.perdana)}</td><td>${rp(sumber.manfee.voucher)}</td><td>${rp(sumber.manfee.aktif)}</td><td>${rp(sumber.manfee.omzet)}</td><td><b>${rp(sumber.manfee.total)}</b></td></tr>`;
  const komponen = [['ST Perdana', t.manfee.perdana], ['ST Voucher', t.manfee.voucher], ['Outlet Aktif', t.manfee.aktif], ['Omzet', t.manfee.omzet]];
  const palette = ['#dc2626','#2583d5','#15966a','#d97706'];
  const sum = komponen.reduce((a,[,v])=>a+Math.max(0,Number(v)||0),0);
  let offset=0;
  const segments=komponen.map(([,v],i)=>{const start=offset; offset+=sum?Math.max(0,Number(v)||0)/sum*100:0;return `${palette[i]} ${start}% ${offset}%`;}).join(',');
  const tierBaris = (judul, labels, counts) => `<h3>${judul}</h3><div class="tablewrap"><table>
    <thead><tr><th>Tier</th>${labels.map((l) => `<th>${esc(l)}</th>`).join('')}</tr></thead>
    <tbody><tr><td>Outlet</td>${counts.map((c) => `<td>${fmt(c)}</td>`).join('')}</tr></tbody></table></div>`;
  const rateInput = (grup, key, label) => `<label class="f">${label}<input type="number" min="0" step="500" name="rate.${grup}.${key}" value="${esc(d.rates[grup][key])}"></label>`;
  const thInput = (key, label) => `<label class="f">${label}<input name="th.${key}" value="${esc(d.thresholds[key].join(', '))}"></label>`;
  // Distribusi tier dan form rate & threshold hanya untuk Admin/Admin Utama;
  // server pun tidak mengirim rates/thresholds/tierLabels ke SF/Viewer.
  const adminSection = d.canEdit ? `
    <section class="card"><h2>Distribusi tier</h2>
      ${tierBaris('Perdana (SA)', d.tierLabels.perdana, t.tierPerdana)}
      ${tierBaris('Voucher (VF)', d.tierLabels.voucher, t.tierVoucher)}
      ${tierBaris('Outlet aktif (trx)', d.tierLabels.aktif, t.tierAktif)}
      ${tierBaris('Omzet', d.tierLabels.omzet, t.tierOmzet)}
    </section>
    <section class="card"><h2>Rate &amp; threshold periode ini</h2>
      <p class="muted">Admin bisa mengubah rate dan threshold ini. Nilainya tetap dipakai saat snapshot diganti, dan manfee langsung dihitung ulang.</p>
      <form id="settings-form">
        <h3>Rate perdana</h3><div class="rate-grid">
          ${rateInput('perdana_high', 'ge5', 'Tier >=5')}${rateInput('perdana_high', 'ge11', 'Tier >=11')}${rateInput('perdana_high', 'ge21', 'Tier >=21')}${rateInput('perdana_high', 'ge40', 'Tier >=40')}
        </div>
        <h3>Rate voucher</h3><div class="rate-grid">
          ${rateInput('voucher_high', 'ge10', 'Tier >=10')}${rateInput('voucher_high', 'ge21', 'Tier >=21')}${rateInput('voucher_high', 'ge51', 'Tier >=51')}${rateInput('voucher_high', 'ge100', 'Tier >=100')}
        </div>
        <h3>Rate outlet aktif</h3><div class="rate-grid">
          ${['ge2', 'ge5', 'ge11', 'ge21', 'ge51', 'ge101', 'ge151'].map((k) => rateInput('outlet_aktif_high', k, 'Trx ' + k.replace('ge', '>='))).join('')}
        </div>
        <h3>Rate omzet</h3><div class="rate-grid">
          ${rateInput('omzet_high', 'status1', 'Status 1')}${rateInput('omzet_high', 'status2', 'Status 2')}${rateInput('omzet_high', 'status3', 'Status 3')}
        </div>
        <h3>Threshold (pisahkan koma, naik berurutan)</h3><div class="rate-grid">
          ${thInput('perdana_sa', 'Tier perdana dari SA')}${thInput('voucher_vf', 'Tier voucher dari VF')}${thInput('outlet_aktif_trx', 'Outlet aktif dari trx')}
        </div>
        <p><button class="btn primary" type="submit">Simpan rate &amp; threshold</button></p>
      </form>
    </section>` : '';
  renderShell(`${freshChips(d.snapshot.freshness, d.snapshot)}
    
    <div class="kpis">
      <div class="kpi hot"><div class="lab">Total termasuk omzet</div><div class="val">${rp(t.manfee.total)}</div><div class="sub">${kabTerpilih ? esc(kabTerpilih.label) + ' · ' : 'Bali Timur · '}Periode ${esc(d.snapshot.label)}</div></div>
      <div class="kpi"><div class="lab">Subtotal tanpa omzet</div><div class="val">${rp(t.manfee.tanpaOmzet)}</div><div class="sub">Perdana + voucher + outlet aktif</div></div>
    </div>
    <section class="card"><h2>Rincian per komponen</h2>
      <div class="composition"><div class="donut" style="--segments:${sum ? segments : 'var(--surface2) 0% 100%'}" role="img" aria-label="Komposisi Manfee"><div><small>Total</small><b>${rp(t.manfee.total)}</b></div></div>
      <div class="composition-legend">${komponen.map(([label,v],i)=>`<div class="composition-row"><span class="swatch" style="background:${palette[i]}"></span><span>${label}</span><b>${rp(v)}</b><small>${sum ? (v/sum*100).toLocaleString('id-ID',{maximumFractionDigits:1}) : 0}%</small></div>`).join('')}</div></div>
    </section>
    <section class="card"><h2>Perbandingan manfee per kabupaten</h2><div class="county-manfee">${d.perKab.map(k=>`<div><div class="barlab"><b>${esc(k.label)}</b><b>${rp(k.manfee.total)}</b></div><div class="stack-track"><div class="stack-bar" style="width:${Math.max(0,Math.min(100,k.manfee.total/Math.max(1,...d.perKab.map(x=>x.manfee.total))*100))}%">${['perdana','voucher','aktif','omzet'].map((key,i)=>`<i title="${key}: ${rp(k.manfee[key])}" style="width:${k.manfee.total?Math.max(0,k.manfee[key]/k.manfee.total*100):0}%;background:${palette[i]}"></i>`).join('')}</div></div></div>`).join('')}</div></section>
    <section class="card"><h2>Per kabupaten</h2>
      <p class="muted">Klik kabupaten untuk menampilkan kabupaten itu saja. Klik Bali Timur untuk menampilkan semua lagi.</p>
      <div class="tablewrap"><table>
      <thead><tr><th>Kabupaten</th><th>Perdana</th><th>Voucher</th><th>Aktif</th><th>Omzet</th><th>Total</th></tr></thead>
      <tbody>${(kabTerpilih ? [kabTerpilih] : d.perKab).map((k) => barisKab(k, k.kab, k.label, !!kabTerpilih, '')).join('')}${barisKab(d.total, '', 'Bali Timur', !kabTerpilih, 'total')}</tbody>
    </table></div></section>
    <section class="card"><h2>Per SF${kabTerpilih ? ' · ' + esc(kabTerpilih.label) : ''}</h2><div class="tablewrap"><table>
      <thead><tr><th>SF</th><th>Kabupaten</th><th>Outlet</th><th>Perdana</th><th>Voucher</th><th>Aktif</th><th>Omzet</th><th>Total</th></tr></thead>
      <tbody>${sfTampil.map((s) => `<tr><td>${esc(s.sf)}</td><td>${esc(s.kab)}</td><td>${fmt(s.outlet)}</td><td>${rp(s.manfee.perdana)}</td><td>${rp(s.manfee.voucher)}</td><td>${rp(s.manfee.aktif)}</td><td>${rp(s.manfee.omzet)}</td><td><b>${rp(s.manfee.total)}</b></td></tr>`).join('')}</tbody>
    </table></div></section>${adminSection}`);
  $app.querySelectorAll('[data-manfee-kab]').forEach((row) => {
    const pilih = () => { state.manfeeKab = row.dataset.manfeeKab || ''; render(); };
    row.addEventListener('click', pilih);
    row.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pilih(); }
    });
  });
  document.getElementById('settings-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!d.canEdit) return;
    const fd = new FormData(e.target);
    const rates = JSON.parse(JSON.stringify(d.rates));
    const thresholds = JSON.parse(JSON.stringify(d.thresholds));
    for (const [name, value] of fd.entries()) {
      const parts = name.split('.');
      if (parts[0] === 'rate') rates[parts[1]][parts[2]] = Number(value) || 0;
      if (parts[0] === 'th') thresholds[parts[1]] = String(value).split(',').map((x) => Number(x.trim()));
    }
    try {
      await api('/api/settings', { method: 'PUT', body: { snapshot: state.snapshotId, rates, thresholds } });
      state.pesan = 'Rate dan threshold tersimpan.'; state.error = ''; render();
    } catch (err) { state.error = err.message; render(); }
  });
}

async function viewUpload() {
  const p = state.uploadPreview;
  renderShell(`
    <p class="lead">Upload file master .xlsx dengan format 11 sheet yang sama. Pratinjau tampil dulu dan tidak menghapus apa pun. Begitu disimpan, snapshot baru mengganti snapshot lama, jadi yang tersimpan hanya satu snapshot aktif. Akun, rate/threshold, dan backup tidak ikut terhapus.</p>
    <section class="card"><h2>Upload file master</h2>
      <form id="upload-form">
        <label class="dropzone" id="dropzone">${ikon('upload')}<strong>Pilih atau seret file Excel</strong><span>File master monitoring (.xlsx) · 11 sheet</span><input type="file" id="upload-file" accept=".xlsx" required><span id="file-name" role="status"></span></label>
        <p><button class="btn primary" type="submit">Baca &amp; pratinjau</button></p>
      </form>
      <div id="upload-status" class="muted" role="status"></div>
    </section>
    ${p ? `<section class="card"><h2>Pratinjau validasi · periode ${esc(p.periode)}</h2>
      ${freshChips(p.freshness, null)}
      <div class="tablewrap"><table><tbody>
        <tr><td>Outlet PJP</td><td>${fmt(p.validasi.outlet_pjp)}</td></tr>
        <tr><td>Baris ST</td><td>${fmt(p.validasi.st_baris)}</td></tr>
        <tr><td>Qty SA / VF</td><td>${fmt(p.ringkasan.sa)} / ${fmt(p.ringkasan.vf)}</td></tr>
        <tr><td>Manfee total</td><td>${rp(p.ringkasan.manfee.total)}</td></tr>
        <tr><td>Serial berulang</td><td>${fmt(p.validasi.serial_berulang_nilai)} nilai, ${fmt(p.validasi.serial_baris_ekstra)} baris ekstra</td></tr>
        <tr><td>ST outlet tidak terpetakan</td><td>${fmt(p.validasi.st_tidak_terpetakan)} baris</td></tr>
        <tr><td>Trx non fisik (dilewati)</td><td>${fmt(p.validasi.trx_non_fisik)} baris</td></tr>
        <tr><td>Omzet outlet tidak terpetakan</td><td>${fmt(p.validasi.omzet_tidak_terpetakan)} outlet</td></tr>
        ${Object.entries(p.validasi.jumlah_baris_sheet || {}).map(([sheet, n]) => `<tr><td>Sheet ${esc(sheet)}</td><td>${fmt(n)} baris</td></tr>`).join('')}
      </tbody></table></div>
      ${(p.validasi.catatan || []).map((c) => `<p class="muted">Catatan: ${esc(c)}</p>`).join('')}
      <form id="save-upload-form">
        <label class="f" style="max-width:280px">Tanggal data omzet (koreksi bila label file belum diganti)
          <input type="date" id="omzet-tanggal" value="${esc(p.freshness.omzet || '')}"></label>
        <p><button class="btn primary" type="submit">Simpan dan ganti snapshot lama</button>
        <button class="btn" type="button" id="batal-upload">Batal</button></p>
      </form>
    </section>` : ''}
    <section class="card"><h2>Snapshot aktif</h2>
      ${state.snapshots.length ? state.snapshots.slice(0, 1).map((s) => `<div class="rowline"><span><b>${esc(s.label)}</b> (${esc(s.periode)})<br><span class="muted">${esc(s.source)} · ${esc(s.createdAt)}</span></span>
        <span class="badge">Sedang aktif</span></div>`).join('')
        : '<p class="empty">Belum ada snapshot. Upload file master pertama di atas.</p>'}
    </section>`);
  const fileInput=document.getElementById('upload-file'), drop=document.getElementById('dropzone');
  const showFile=()=>{document.getElementById('file-name').textContent=fileInput.files[0]?.name || '';};
  fileInput?.addEventListener('change',showFile);
  drop?.addEventListener('dragover',e=>{e.preventDefault();drop.classList.add('dragover');});
  drop?.addEventListener('dragleave',()=>drop.classList.remove('dragover'));
  drop?.addEventListener('drop',e=>{e.preventDefault();drop.classList.remove('dragover');const file=e.dataTransfer.files[0];if(!file)return;if(!/\.xlsx$/i.test(file.name)){document.getElementById('upload-status').textContent='Pilih file .xlsx.';return;}const dt=new DataTransfer();dt.items.add(file);fileInput.files=dt.files;showFile();});
  document.getElementById('upload-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const file = document.getElementById('upload-file').files[0];
    const status = document.getElementById('upload-status');
    if (!file) return;
    const ukuranMb = (file.size / 1048576).toFixed(1).replace('.', ',');
    if (file.size > 25 * 1024 * 1024) {
      state.error = `File terlalu besar (${ukuranMb} MB, batas 25 MB). Periksa file master yang dipilih.`;
      render();
      return;
    }
    status.textContent = `Mengirim dan membaca file ${ukuranMb} MB… di STB bisa perlu waktu, jangan tutup halaman ini.`;
    try {
      // File dikirim biner langsung, bukan base64 dalam JSON yang
      // membengkak sepertiga dan memberatkan memori STB.
      state.uploadPreview = await api('/api/upload/preview', {
        method: 'POST', timeout: 300000, rawBody: file,
        headers: { 'X-Nama-File': encodeURIComponent(file.name) },
      });
      state.error = ''; render();
    } catch (err) {
      state.error = `Upload file ${ukuranMb} MB gagal: ${err.message}`;
      render();
    }
  });
  document.getElementById('batal-upload')?.addEventListener('click', () => { state.uploadPreview = null; render(); });
  document.getElementById('save-upload-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const hasil = await api('/api/upload/save', {
        method: 'POST',
        body: { previewId: state.uploadPreview.previewId, omzetTanggal: document.getElementById('omzet-tanggal').value },
      });
      state.uploadPreview = null;
      state.snapshotId = String(hasil.snapshotId);
      await muatSnapshots();
      state.pesan = `Snapshot ${hasil.label} tersimpan dan menggantikan snapshot lama.`; state.error = '';
      state.view = 'beranda'; render();
    } catch (err) { state.error = err.message; render(); }
  });
}

async function viewPengguna() {
  const [d, b, o] = await Promise.all([
    api('/api/users?' + snapQ()),
    api('/api/backups').catch(() => ({ backups: [], retentionDays: 14, enabled: true })),
    api('/api/otp-settings').catch(() => ({ settings: {}, adminTanpaEmail: [] })),
  ]);
  const otpCfg = o.settings || {};
  const adminTanpaEmail = o.adminTanpaEmail || [];
  renderShell(`
    <p class="lead">Menu ini hanya untuk Admin Utama. Admin biasa, SF, dan Viewer tidak bisa membuat akun.</p>
    <div class="tabs" role="group" aria-label="Pengaturan pengguna">${[['accounts','Akun pengguna'],['otp','OTP Email'],['backups','Backup database'],['security','Keamanan']].map(([id,label])=>`<button class="btn" type="button" data-user-tab="${id}" aria-pressed="${userTab === id}">${label}</button>`).join('')}</div>
    <section class="card" data-user-section="accounts" ${userTab!=='accounts'?'hidden':''}><h2>Buat akun</h2>
      <form id="user-form">
        <div class="filters">
          <label class="f">Nama<input name="name" required></label>
          <label class="f">Username<input name="username" required></label>
          <label class="f">Email (OTP Admin)<input name="email" type="email" autocomplete="off"></label>
          <label class="f">Password awal<input name="password" type="password" required minlength="8"></label>
          <label class="f">Role<select name="role" id="user-role">
            <option value="admin">Admin</option><option value="sf">SF</option>
            <option value="viewer">Viewer</option><option value="superadmin">Admin Utama</option>
          </select></label>
          <label class="f" id="user-sf-wrap" hidden>Nama SF<select name="sfName">
            <option value="">Pilih nama SF</option>
            ${d.sfList.map((s) => `<option value="${esc(s)}">${esc(s)}</option>`).join('')}
          </select></label>
        </div>
        <button class="btn primary" type="submit">Buat akun</button>
        ${d.sfList.length ? '' : '<p class="muted">Nama SF muncul setelah file master pertama diupload.</p>'}
      </form>
    </section>
    <section class="card" data-user-section="accounts" ${userTab!=='accounts'?'hidden':''}><h2>Daftar akun</h2>
      ${d.users.map((u) => `<div class="user-row">
        <span><b>${esc(u.name)}</b> <span class="badge">${esc(ROLE_LABEL[u.role])}</span>${u.active ? '' : ' <span class="badge">nonaktif</span>'}<br>
        <span class="muted">@${esc(u.username)}${u.sfName ? ' · ' + esc(u.sfName) : ''}${u.email ? ' · ' + esc(u.email) : ''}</span>
        ${['admin','superadmin'].includes(u.role) && u.active && !u.email ? '<br><span class="badge badge-warn">belum ada email, OTP tidak berlaku</span>' : ''}</span>
        <span>
          <button type="button" class="btn" data-user-aktif="${u.id}" data-aktif="${u.active ? '0' : '1'}">${u.active ? 'Nonaktifkan' : 'Aktifkan'}</button>
          <button type="button" class="btn" data-user-email="${u.id}">Email</button>
          <button type="button" class="btn" data-user-reset="${u.id}">Reset password</button>
          <button type="button" class="btn danger" data-user-hapus="${u.id}">Hapus</button>
        </span></div>`).join('')}
    </section>
    <section class="card" data-user-section="otp" ${userTab!=='otp'?'hidden':''}><h2>OTP email Brevo untuk Admin</h2>
      <p class="muted">OTP hanya berlaku untuk Admin Utama dan Admin. SF dan Viewer tetap masuk dengan password saja. Admin yang belum punya email tetap bisa masuk dengan password, jadi isi emailnya dulu sebelum mengaktifkan.</p>
      ${otpCfg.disabledByEnv ? '<div class="error" role="alert">OTP sedang dimatikan lewat OTP_DISABLED di environment panel. Hapus variabel itu lalu restart untuk mengaktifkan lagi.</div>' : ''}
      ${adminTanpaEmail.length ? `<div class="error" role="alert">Admin belum punya email: ${adminTanpaEmail.map((u) => esc(u.name) + ' (@' + esc(u.username) + ')').join(', ')}. Mereka tetap masuk password saja.</div>` : ''}
      <form id="otp-settings-form">
        <label class="check-row"><input type="checkbox" name="enabled" ${otpCfg.enabled ? 'checked' : ''}> Aktifkan OTP email untuk Admin</label>
        <div class="filters">
          <label class="f">Kunci API Brevo<input name="apiKey" type="password" autocomplete="off" placeholder="${otpCfg.hasApiKey ? 'Tersimpan ' + esc(otpCfg.apiKeyMasked) + ', kosongkan bila tidak berubah' : 'xkeysib-...'}"></label>
          <label class="f">Email pengirim<input name="senderEmail" type="email" value="${esc(otpCfg.senderEmail || '')}" placeholder="email yang terverifikasi di Brevo"></label>
          <label class="f">Nama pengirim<input name="senderName" value="${esc(otpCfg.senderName || 'Monitoring Bali Timur')}"></label>
        </div>
        <button class="btn primary" type="submit">Simpan pengaturan OTP</button>
      </form>
      <form id="otp-test-form">
        <div class="filters">
          <label class="f">Email tujuan tes<input name="email" type="email" placeholder="kosongkan untuk email akun saya"></label>
        </div>
        <button class="btn" type="submit">Kirim email tes</button>
        <span class="muted">Simpan pengaturan dulu, lalu kirim tes sebelum mengaktifkan OTP.</span>
      </form>
    </section>
    <section class="card" data-user-section="backups" ${userTab!=='backups'?'hidden':''}><h2>Backup database harian</h2>
      <p class="muted">Backup dibuat otomatis tiap hari dan disimpan ${fmt(b.retentionDays)} hari. Isinya seluruh data, jadi simpan file-nya di tempat aman.</p>
      <p><button type="button" class="btn primary" id="backup-now">Buat backup sekarang</button></p>
      ${(b.backups || []).map((x) => `<div class="rowline"><span>${esc(x.name)}<br><span class="muted">${fmt(Math.round(x.size / 1024))} KB</span></span>
        <a class="btn" href="${BASE}api/backups/${encodeURIComponent(x.name)}/download">Unduh</a></div>`).join('') || '<p class="empty">Belum ada backup.</p>'}
    </section>
    <section class="card" data-user-section="security" ${userTab!=='security'?'hidden':''}><h2>Ganti password saya</h2>
      <form id="pass-form"><div class="filters">
        <label class="f">Password lama<input name="oldPassword" type="password" required></label>
        <label class="f">Password baru<input name="newPassword" type="password" required minlength="8"></label>
      </div><button class="btn" type="submit">Ganti password</button></form>
    </section>`);
  $app.querySelectorAll('[data-user-tab]').forEach(b=>b.addEventListener('click',()=>{
    userTab=b.dataset.userTab;
    $app.querySelectorAll('[data-user-tab]').forEach(x=>x.setAttribute('aria-pressed',String(x===b)));
    $app.querySelectorAll('[data-user-section]').forEach(x=>x.hidden=x.dataset.userSection!==userTab);
  }));
  const roleSel = document.getElementById('user-role');
  roleSel?.addEventListener('change', () => {
    document.getElementById('user-sf-wrap').hidden = roleSel.value !== 'sf';
  });
  document.getElementById('user-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    try {
      await api('/api/users', { method: 'POST', body: Object.fromEntries(fd.entries()) });
      state.pesan = 'Akun dibuat.'; state.error = ''; render();
    } catch (err) { state.error = err.message; render(); }
  });
  $app.querySelectorAll('[data-user-aktif]').forEach((btn) => btn.addEventListener('click', async () => {
    const u = d.users.find((x) => String(x.id) === btn.dataset.userAktif);
    try {
      await api('/api/users/' + u.id, { method: 'PUT', body: { name: u.name, role: u.role, sfName: u.sfName, active: btn.dataset.aktif === '1' } });
      state.pesan = 'Akun diperbarui.'; state.error = ''; render();
    } catch (err) { state.error = err.message; render(); }
  }));
  $app.querySelectorAll('[data-user-reset]').forEach((btn) => btn.addEventListener('click', async () => {
    const u = d.users.find((x) => String(x.id) === btn.dataset.userReset);
    const password = prompt(`Password baru untuk @${u.username} (minimal 8 karakter):`);
    if (!password) return;
    try {
      await api('/api/users/' + u.id, { method: 'PUT', body: { name: u.name, role: u.role, sfName: u.sfName, active: u.active, password } });
      state.pesan = 'Password direset. Sesi lama akun itu dicabut.'; state.error = ''; render();
    } catch (err) { state.error = err.message; render(); }
  }));
  $app.querySelectorAll('[data-user-hapus]').forEach((btn) => btn.addEventListener('click', async () => {
    if (!confirm('Hapus akun ini?')) return;
    try {
      await api('/api/users/' + btn.dataset.userHapus, { method: 'DELETE' });
      state.pesan = 'Akun dihapus.'; state.error = ''; render();
    } catch (err) { state.error = err.message; render(); }
  }));
  $app.querySelectorAll('[data-user-email]').forEach((btn) => btn.addEventListener('click', async () => {
    const u = d.users.find((x) => String(x.id) === btn.dataset.userEmail);
    const email = prompt(`Email untuk @${u.username} (kosongkan untuk menghapus):`, u.email || '');
    if (email === null) return;
    try {
      await api('/api/users/' + u.id, { method: 'PUT', body: { name: u.name, role: u.role, sfName: u.sfName, active: u.active, email } });
      state.pesan = 'Email akun diperbarui.'; state.error = ''; render();
    } catch (err) { state.error = err.message; render(); }
  }));
  document.getElementById('otp-settings-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    try {
      const hasil = await api('/api/otp-settings', {
        method: 'PUT',
        body: {
          enabled: fd.get('enabled') === 'on',
          apiKey: fd.get('apiKey'),
          senderEmail: fd.get('senderEmail'),
          senderName: fd.get('senderName'),
        },
      });
      state.pesan = hasil.settings.enabled
        ? (hasil.settings.configured ? 'Pengaturan OTP tersimpan dan aktif untuk Admin yang punya email.' : 'Pengaturan OTP tersimpan, tetapi Brevo belum lengkap. Login Admin tetap password saja sampai kunci API dan email pengirim terisi.')
        : 'Pengaturan OTP tersimpan. OTP belum aktif.';
      state.error = ''; render();
    } catch (err) { state.error = err.message; render(); }
  });
  document.getElementById('otp-test-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    try {
      const hasil = await api('/api/otp-settings/test', { method: 'POST', body: { email: fd.get('email') }, timeout: 30000 });
      state.pesan = `Email tes terkirim ke ${hasil.tujuan} (Brevo HTTP ${hasil.status}). Periksa kotak masuk dan folder spam.`;
      state.error = ''; render();
    } catch (err) { state.error = err.message; render(); }
  });
  document.getElementById('backup-now')?.addEventListener('click', async () => {
    try {
      await api('/api/backups', { method: 'POST' });
      state.pesan = 'Backup dibuat.'; state.error = ''; render();
    } catch (err) { state.error = err.message; render(); }
  });
  document.getElementById('pass-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    try {
      await api('/api/change-password', { method: 'POST', body: Object.fromEntries(fd.entries()) });
      state.pesan = 'Password diganti.'; state.error = ''; render();
    } catch (err) { state.error = err.message; render(); }
  });
}

async function render() {
  if (!state.user) { renderAuth(); return; }
  try {
    if (state.view === 'beranda') await viewBeranda();
    else if (state.view === 'gap') await viewGap();
    else if (state.view === 'kabupaten') await viewKabupaten();
    else if (state.view === 'harian') await viewHarian();
    else if (state.view === 'manfee') await viewManfee();
    else if (state.view === 'upload') await viewUpload();
    else if (state.view === 'pengguna' && isSuper()) await viewPengguna();
    else { state.view = 'beranda'; await viewBeranda(); }
  } catch (err) {
    if (/masuk lagi/i.test(err.message)) {
      hentikanPantauSesi();
      state.user = null;
      state.error = err.message;
      renderAuth();
      return;
    }
    state.error = err.message;
    renderShell('<div class="card empty">Data tidak bisa dimuat. Coba muat ulang halaman.</div>');
  }
}
function bootGagal(pesan) {
  window.__mbtBootSelesai = true;
  const loading = document.getElementById('loading');
  loading.hidden = false;
  loading.innerHTML = `<div class="loading-box">
    <div class="loading-title">Monitoring Bali Timur</div>
    <div class="loading-sub" role="alert">${esc(pesan)}</div>
    <p><button type="button" class="btn primary" onclick="location.reload()">Muat Ulang</button></p>
  </div>`;
}
(async function boot() {
  try {
    const data = await api('/api/bootstrap', { timeout: 20000 });
    state.needsSetup = data.needsSetup;
    state.user = data.user;
    aturKonfigurasiSesi(data.sessionIdle);
    if (data.sessionExpired) state.error = data.sessionExpiredMessage || 'Sesi berakhir karena tidak aktif. Silakan masuk lagi.';
    if (state.user && Array.isArray(data.snapshots)) {
      state.snapshots = data.snapshots;
      state.snapshotId = data.snapshots.length ? String(data.snapshots[0].id) : '';
    } else if (state.user) {
      await muatSnapshots();
    }
  } catch (e) {
    bootGagal(e.message || 'Data tidak bisa dimuat. Coba muat ulang halaman.');
    return;
  }
  window.__mbtBootSelesai = true;
  document.getElementById('loading').hidden = true;
  $app.hidden = false;
  if (state.user) mulaiPantauSesi();
  render();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register(BASE + 'sw.js').catch(() => {});
})();
