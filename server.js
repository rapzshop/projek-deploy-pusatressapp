/**
 * PusatResApp Web — Backend
 * Node.js + Express. Menghubungkan frontend toko ke payment gateway BuatQris.
 *
 * Sumber kebenaran API: konfigurasi-open-api.txt (BuatQris Open API)
 *   Base URL     : https://api.buatqris.site
 *   Metode       : POST, application/x-www-form-urlencoded
 *   Endpoint     : dibedakan lewat parameter `action`
 *   Auth         : account_id + secret_token di tiap request
 *   Webhook      : HMAC-SHA256 atas body mentah, header X-BuatQris-Signature
 *
 * KREDENSIAL HANYA LEWAT ENVIRONMENT VARIABLE. Jangan pernah menulis
 * secret_token / signing secret di file ini, di repo, atau di kode frontend.
 */

'use strict';

const crypto = require('crypto');
const express = require('express');
const fs = require('fs');
const path = require('path');

const app = express();

// ---------------------------------------------------------------------------
// Konfigurasi (ENV only)
// ---------------------------------------------------------------------------
const PORT = parseInt(process.env.PORT || '3000', 10);
const BUATQRIS_ACCOUNT_ID = process.env.BUATQRIS_ACCOUNT_ID || '';
const BUATQRIS_SECRET_TOKEN = process.env.BUATQRIS_SECRET_TOKEN || '';
const BUATQRIS_SIGNING_SECRET = process.env.BUATQRIS_SIGNING_SECRET || '';
const FRONTEND_URL = (process.env.FRONTEND_URL || '').trim();
const BUATQRIS_TEST = process.env.BUATQRIS_TEST === '1';
const BUATQRIS_FEE_BY = process.env.BUATQRIS_FEE_BY || 'user';
const BUATQRIS_QRIS_METHOD = (process.env.BUATQRIS_QRIS_METHOD || '').trim();

const BUATQRIS_BASE = 'https://api.buatqris.site';

// MOCK MODE = kredensial BuatQris belum di-set. Server tetap jalan agar
// frontend bisa dikembangkan, tapi TIDAK ADA uang asli yang bergerak.
const MOCK_MODE = !BUATQRIS_ACCOUNT_ID || !BUATQRIS_SECRET_TOKEN;

const DATA_DIR = path.join(__dirname, 'data');
const ORDERS_FILE = path.join(DATA_DIR, 'orders.json');
const PUBLIC_DIR = path.join(__dirname, 'public');

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

if (MOCK_MODE) {
  console.log('');
  console.log('!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!');
  console.log('!!  PERINGATAN: MOCK MODE — KREDENSIAL BUATQRIS BELUM DI-SET   !!');
  console.log('!!  Isi BUATQRIS_ACCOUNT_ID dan BUATQRIS_SECRET_TOKEN di ENV.   !!');
  console.log('!!  QR yang dibuat HANYA CONTOH bertanda MOCK, bukan QR bayar. !!');
  console.log('!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!');
  console.log('');
} else {
  log('[buatqris] Live mode: kredensial terdeteksi (nilai tidak pernah dicetak).');
}
if (!BUATQRIS_SIGNING_SECRET) {
  log('[webhook] PERINGATAN: BUATQRIS_SIGNING_SECRET belum di-set — webhook akan ditolak (401) sampai secret diisi.');
}

// ---------------------------------------------------------------------------
// Penyimpanan order (file lokal data/orders.json)
// Struktur: { orders: [...], processedDeliveries: [...] }
// processedDeliveries dipakai untuk idempotensi webhook (event bisa terkirim
// lebih dari sekali — dokumen bagian 6).
// ---------------------------------------------------------------------------
let store = { orders: [], processedDeliveries: [] };

function loadStore() {
  try {
    if (fs.existsSync(ORDERS_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(ORDERS_FILE, 'utf8'));
      if (Array.isArray(parsed.orders)) store.orders = parsed.orders;
      if (Array.isArray(parsed.processedDeliveries)) store.processedDeliveries = parsed.processedDeliveries;
    }
  } catch (err) {
    log('[store] Gagal membaca orders.json, mulai dari kosong:', err.message);
  }
}

function saveStore() {
  // Tulis atomik: tulis file sementara lalu rename.
  const tmp = ORDERS_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2), 'utf8');
  fs.renameSync(tmp, ORDERS_FILE);
}

loadStore();

function findOrderByInvoice(invoiceId) {
  return store.orders.find((o) => o.invoiceId === invoiceId);
}

function findOrderByTransaction(transactionId) {
  return store.orders.find((o) => o.transactionId === String(transactionId));
}

// Sanitasi untuk GET /api/orders: tanpa data sensitif gateway.
function publicOrder(o) {
  return {
    invoiceId: o.invoiceId,
    transactionId: o.transactionId || null,
    amount: o.amount,
    totalAmount: o.totalAmount ?? null,
    status: o.status,
    description: o.description || null,
    mock: !!o.mock,
    createdAt: o.createdAt,
    expiredAt: o.expiredAt || null,
    paidAt: o.paidAt || null,
  };
}

// ---------------------------------------------------------------------------
// CORS — izinkan semua origin saat development.
// Produksi: set FRONTEND_URL ke domain toko (mis. https://tokomu.com)
// agar hanya origin itu yang diizinkan.
// ---------------------------------------------------------------------------
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (FRONTEND_URL) {
    if (origin === FRONTEND_URL) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
    }
  } else {
    res.setHeader('Access-Control-Allow-Origin', '*');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// ---------------------------------------------------------------------------
// Webhook BuatQris — HARUS pakai raw body (sebelum express.json()).
// Header: X-BuatQris-Event, X-BuatQris-Delivery, X-BuatQris-Signature.
// Signature: sha256=<hex HMAC-SHA256(body mentah, SIGNING_SECRET)>.
// Dokumen bagian 6: verifikasi memakai BODY MENTAH, bukan hasil parse.
// ---------------------------------------------------------------------------
app.post('/api/qris/webhook', express.raw({ type: 'application/json' }), (req, res) => {
  const rawBody = req.body; // Buffer
  const signature = req.get('X-BuatQris-Signature') || '';
  const event = req.get('X-BuatQris-Event') || '';
  const delivery = req.get('X-BuatQris-Delivery') || '';

  if (!BUATQRIS_SIGNING_SECRET) {
    log('[webhook] Ditolak: BUATQRIS_SIGNING_SECRET belum di-set.');
    return res.status(401).json({ ok: false, error: 'signing_secret_not_configured' });
  }

  const calc = 'sha256=' + crypto.createHmac('sha256', BUATQRIS_SIGNING_SECRET).update(rawBody).digest('hex');
  const calcBuf = Buffer.from(calc);
  const sigBuf = Buffer.from(signature);
  if (calcBuf.length !== sigBuf.length || !crypto.timingSafeEqual(calcBuf, sigBuf)) {
    log('[webhook] Signature tidak valid. Event:', event, 'Delivery:', delivery);
    return res.status(401).json({ ok: false, error: 'invalid_signature' });
  }

  let data;
  try {
    data = JSON.parse(rawBody.toString('utf8'));
  } catch (err) {
    return res.status(400).json({ ok: false, error: 'invalid_json' });
  }

  // Balas 200 CEPAT (dokumen: batas 6 detik, retry 1x jeda 0,3 detik),
  // lalu kerjakan penyimpanan. Penyimpanan lokal cepat, jadi dilakukan
  // sebelum membalas — tetap jauh di bawah batas.
  const deliveryId = delivery || `${data.transaction_id || data.withdrawal_id || 'unknown'}:${data.event || event}`;
  if (store.processedDeliveries.includes(deliveryId)) {
    log('[webhook] Duplikat diabaikan (idempoten):', deliveryId);
    return res.status(200).json({ ok: true, duplicate: true });
  }
  store.processedDeliveries.push(deliveryId);

  const evt = data.event || event;
  const transactionId = data.transaction_id ? String(data.transaction_id) : null;
  const order = transactionId ? findOrderByTransaction(transactionId) : null;

  // Pemetaan status BuatQris -> status internal.
  // Dokumen: payment.success | payment.expired | payment.failed
  // (status di body: success | expired | failed)
  const statusMap = { success: 'paid', expired: 'expired', failed: 'failed' };
  const newStatus = statusMap[data.status] || statusMap[evt.replace('payment.', '')] || null;

  if (order && newStatus) {
    order.status = newStatus;
    if (newStatus === 'paid') order.paidAt = data.paid_at || data.processed_at || new Date().toISOString();
    if (typeof data.total_amount === 'number') order.totalAmount = data.total_amount;
    order.updatedAt = new Date().toISOString();
    log(`[webhook] Order ${order.invoiceId} (trx ${transactionId}) -> ${newStatus} [${evt}]`);
  } else if (order) {
    log(`[webhook] Event ${evt} untuk order ${order.invoiceId} tanpa perubahan status.`);
  } else {
    log(`[webhook] Event ${evt} untuk transaction_id ${transactionId} (tidak ada order lokal yang cocok).`);
  }
  saveStore();
  return res.status(200).json({ ok: true });
});

app.use(express.json({ limit: '1mb' }));

// ---------------------------------------------------------------------------
// Helper: panggil BuatQris Open API (POST form-urlencoded, action-based)
// ---------------------------------------------------------------------------
async function callBuatQris(params) {
  const body = new URLSearchParams({
    account_id: BUATQRIS_ACCOUNT_ID,
    secret_token: BUATQRIS_SECRET_TOKEN,
    ...params,
  });
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);
  try {
    const res = await fetch(BUATQRIS_BASE, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-App-Name': 'PusatResApp Web',
        'X-App-Version': '1.0.0',
      },
      body: body.toString(),
      signal: controller.signal,
    });
    const json = await res.json().catch(() => null);
    return { httpStatus: res.status, json };
  } finally {
    clearTimeout(timeout);
  }
}

// Throttle cek status: dokumen membatasi 1 cek per 20 detik per
// (akun + transaksi), lebih cepat dijawab 429. Simpan hasil terakhir.
const statusCache = new Map(); // transactionId -> { at, result }

// ---------------------------------------------------------------------------
// GET /api/health
// ---------------------------------------------------------------------------
app.get('/api/health', async (req, res) => {
  let reachable = false;
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    try {
      const r = await fetch(BUATQRIS_BASE, { method: 'GET', signal: controller.signal });
      reachable = r.status > 0; // respons apa pun = host terjangkau
    } finally {
      clearTimeout(timeout);
    }
  } catch (err) {
    reachable = false;
  }
  res.json({ ok: true, gateway: 'buatqris', reachable, mock: MOCK_MODE });
});

// ---------------------------------------------------------------------------
// POST /api/qris/create
// Body: { amount (number, rupiah), invoiceId (string, mis. PRA-XXXX),
//         description?, test? (boolean, paksa sandbox), feeBy? }
// Dokumen: action=api_create_qris. qris_string/qris_url/direct_url SELALU
// null dari BuatQris — tampilkan QR lewat qr_url (PNG) atau qris_image
// (base64). Pencocokan nominal memakai total_amount, bukan amount.
// ---------------------------------------------------------------------------
app.post('/api/qris/create', async (req, res) => {
  const { amount, invoiceId, description, test, feeBy } = req.body || {};

  if (!invoiceId || typeof invoiceId !== 'string' || !invoiceId.trim()) {
    return res.status(400).json({ ok: false, error: 'invoiceId wajib diisi' });
  }
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) {
    return res.status(400).json({ ok: false, error: 'amount harus angka > 0 (rupiah)' });
  }
  const cleanInvoice = invoiceId.trim();
  const cleanAmount = Math.round(amount);

  if (findOrderByInvoice(cleanInvoice)) {
    return res.status(409).json({ ok: false, error: 'invoiceId sudah dipakai' });
  }

  // ---- MOCK MODE: QR contoh yang JELAS-JELAS bertanda mock ----
  if (MOCK_MODE) {
    const mockTrx = 'MOCK-' + Date.now();
    const expiredAt = new Date(Date.now() + 30 * 60 * 1000).toISOString();
    const order = {
      invoiceId: cleanInvoice,
      transactionId: mockTrx,
      amount: cleanAmount,
      totalAmount: cleanAmount,
      status: 'pending',
      description: (description || '').slice(0, 100),
      mock: true,
      createdAt: new Date().toISOString(),
      expiredAt,
    };
    store.orders.push(order);
    saveStore();
    log(`[mock] QRIS mock dibuat: ${cleanInvoice} Rp ${cleanAmount} (BUKAN pembayaran asli)`);
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="260" height="260"><rect width="260" height="260" fill="#fff"/><rect x="10" y="10" width="240" height="240" fill="none" stroke="#c00" stroke-width="6"/><text x="130" y="110" font-size="34" font-weight="bold" text-anchor="middle" fill="#c00">MOCK QRIS</text><text x="130" y="150" font-size="16" text-anchor="middle" fill="#333">BUKAN QR PEMBAYARAN ASLI</text><text x="130" y="180" font-size="14" text-anchor="middle" fill="#333">${cleanInvoice}</text></svg>`;
    return res.json({
      invoiceId: cleanInvoice,
      transactionId: mockTrx,
      qrString: `MOCK:BUATQRIS:${cleanInvoice}:${cleanAmount}`,
      qrImageUrl: 'data:image/svg+xml;utf8,' + encodeURIComponent(svg),
      amount: cleanAmount,
      totalAmount: cleanAmount,
      expiredAt,
      rawStatus: 'pending',
      mock: true,
    });
  }

  // ---- LIVE MODE ----
  const params = {
    action: 'api_create_qris',
    amount: String(cleanAmount),
    description: (description || 'Pembayaran via API').slice(0, 100),
    fee_by: feeBy === 'buyer' ? 'buyer' : BUATQRIS_FEE_BY,
    app_name: 'PusatResApp Web',
    app_version: '1.0.0',
  };
  if (BUATQRIS_QRIS_METHOD) params.qris_method = BUATQRIS_QRIS_METHOD;
  if (test === true || BUATQRIS_TEST) params.test = '1';

  let result;
  try {
    result = await callBuatQris(params);
  } catch (err) {
    log('[buatqris] create gagal (jaringan):', err.message);
    return res.status(502).json({ ok: false, error: 'buatqris_unreachable', message: err.message });
  }

  const json = result.json;
  if (!json || json.success !== true || !json.data) {
    const message = (json && json.message) || 'BuatQris menolak pembuatan QRIS';
    log('[buatqris] create ditolak:', message);
    return res.status(502).json({ ok: false, error: 'buatqris_rejected', message });
  }

  const d = json.data;
  const order = {
    invoiceId: cleanInvoice,
    transactionId: String(d.transaction_id),
    amount: d.amount ?? cleanAmount,
    totalAmount: d.total_amount ?? d.amount ?? cleanAmount,
    status: 'pending',
    description: d.description || params.description,
    mock: false,
    createdAt: new Date().toISOString(),
    expiredAt: d.expired_at || null,
    paymentUrl: d.payment_url || null,
  };
  store.orders.push(order);
  saveStore();
  log(`[buatqris] QRIS dibuat: ${cleanInvoice} -> trx ${order.transactionId}, total Rp ${order.totalAmount}`);

  res.json({
    invoiceId: cleanInvoice,
    transactionId: order.transactionId,
    // qris_string SELALU null dari BuatQris (dokumen) — frontend memakai qrImageUrl.
    qrString: d.qris_string || null,
    qrImageUrl: d.qr_url || d.qris_image || null,
    amount: order.amount,
    totalAmount: order.totalAmount,
    expiredAt: order.expiredAt,
    paymentUrl: order.paymentUrl,
    rawStatus: d.status || 'pending',
    mock: false,
  });
});

// ---------------------------------------------------------------------------
// GET /api/qris/status/:invoiceId
// Dokumen: action=api_check_status, parameter transaction_id.
// Status BuatQris: pending | success | expired | failed
// -> dipetakan ke pending | paid | expired | failed.
// ---------------------------------------------------------------------------
app.get('/api/qris/status/:invoiceId', async (req, res) => {
  const invoiceId = (req.params.invoiceId || '').trim();
  const order = findOrderByInvoice(invoiceId);
  if (!order) {
    return res.status(404).json({ ok: false, error: 'order_not_found' });
  }

  if (order.mock || MOCK_MODE || !order.transactionId || order.transactionId.startsWith('MOCK-')) {
    return res.json({
      invoiceId: order.invoiceId,
      status: order.status,
      paidAt: order.paidAt || null,
      amount: order.totalAmount ?? order.amount,
      mock: true,
    });
  }

  // Throttle: maksimal 1 cek per 20 detik per transaksi (dokumen bagian 3).
  const cached = statusCache.get(order.transactionId);
  if (cached && Date.now() - cached.at < 20000) {
    return res.json({ ...cached.result, cached: true });
  }

  let result;
  try {
    result = await callBuatQris({ action: 'api_check_status', transaction_id: order.transactionId });
  } catch (err) {
    log('[buatqris] status gagal (jaringan):', err.message);
    return res.status(502).json({ ok: false, error: 'buatqris_unreachable', message: err.message });
  }

  const json = result.json;
  if (result.httpStatus === 429) {
    return res.status(429).json({
      ok: false,
      error: 'rate_limited',
      message: (json && json.message) || 'Terlalu sering cek status.',
      retryAfter: (json && json.retry_after) || 20,
    });
  }
  if (!json || json.success !== true || !json.data) {
    const message = (json && json.message) || 'BuatQris menolak cek status';
    return res.status(502).json({ ok: false, error: 'buatqris_rejected', message });
  }

  const d = json.data;
  const map = { pending: 'pending', success: 'paid', expired: 'expired', failed: 'failed' };
  const newStatus = map[d.status] || 'pending';
  order.status = newStatus;
  if (newStatus === 'paid' && !order.paidAt) order.paidAt = d.updated_at || new Date().toISOString();
  if (typeof d.total_amount === 'number') order.totalAmount = d.total_amount;
  order.updatedAt = new Date().toISOString();
  saveStore();

  const out = {
    invoiceId: order.invoiceId,
    status: order.status,
    paidAt: order.paidAt || null,
    amount: order.totalAmount ?? order.amount,
    mock: false,
  };
  statusCache.set(order.transactionId, { at: Date.now(), result: out });
  res.json(out);
});

// ---------------------------------------------------------------------------
// GET /api/orders — daftar order tersimpan (admin), tanpa data sensitif.
// ---------------------------------------------------------------------------
app.get('/api/orders', (req, res) => {
  const orders = [...store.orders].reverse().map(publicOrder);
  res.json({ orders, count: orders.length, mock: MOCK_MODE });
});

// ---------------------------------------------------------------------------
// Frontend statis: sajikan folder public/ (hasil export web).
// Kalau public/index.html belum ada, tampilkan halaman info singkat.
// ---------------------------------------------------------------------------
const hasFrontend = fs.existsSync(path.join(PUBLIC_DIR, 'index.html'));
if (hasFrontend) {
  app.use(express.static(PUBLIC_DIR));
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api/')) return next();
    res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
  });
} else {
  app.get('/', (req, res) => {
    res.type('html').send(`<!doctype html><html lang="id"><head><meta charset="utf-8"><title>PusatResApp Web — Backend</title></head><body style="font-family:sans-serif;max-width:640px;margin:40px auto;padding:0 16px">
<h1>PusatResApp Web — Backend</h1>
<p>Backend berjalan (${MOCK_MODE ? '<b>MOCK MODE</b> — kredensial BuatQris belum di-set' : 'live mode'}).</p>
<p><b>Frontend belum diisi.</b> Salin hasil export web (index.html + aset) ke folder <code>public/</code> lalu restart server.</p>
<h2>Endpoint</h2><ul>
<li>GET /api/health</li><li>POST /api/qris/create</li><li>GET /api/qris/status/:invoiceId</li><li>POST /api/qris/webhook</li><li>GET /api/orders</li>
</ul><p>Lihat README.md untuk dokumentasi lengkap.</p></body></html>`);
  });
}

app.use((req, res) => res.status(404).json({ ok: false, error: 'not_found' }));

app.listen(PORT, () => {
  log(`[server] PusatResApp Web Backend jalan di http://localhost:${PORT} (${MOCK_MODE ? 'MOCK MODE' : 'LIVE'})`);
  log(`[server] Frontend: ${hasFrontend ? 'public/ tersaji' : 'belum diisi — buka / untuk info'}`);
});
