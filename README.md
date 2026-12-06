# PusatResApp Web — Backend

Backend Node.js + Express untuk toko order App Premium. Tugasnya satu: menghubungkan
checkout web ke payment gateway **BuatQris** (QRIS) secara beneran — bukan simulasi.

Sumber kebenaran API: `konfigurasi-open-api.txt` (BuatQris Open API).
Base URL `https://api.buatqris.site`, semua endpoint memakai satu URL yang sama dan
dibedakan lewat parameter `action`, request `POST application/x-www-form-urlencoded`,
auth `account_id` + `secret_token`.

> ⚠️ **ATURAN PALING PENTING (dari dokumen BuatQris):** panggil API ini HANYA dari
> backend. JANGAN dari JavaScript browser — `secret_token` akan ikut terkirim ke
> perangkat pengguna dan bisa dibaca siapa pun. Itulah alasan backend ini ada.

## Yang disiapkan

| File | Isi |
|---|---|
| `server.js` | Server Express + semua endpoint API + penyajian frontend |
| `package.json` | Dependency: `express` saja. Node ≥ 18 |
| `.env.example` | Daftar ENV (tanpa nilai asli) — salin jadi `.env` |
| `.gitignore` | `.env`, `node_modules/`, `data/` |
| `startup.sh` | Startup Pterodactyl |
| `public/` | Diisi hasil export frontend web (`index.html` + aset) |

## Cara jalanin lokal

```bash
cd pusatresapp-web-backend
npm install
cp .env.example .env   # lalu isi kredensial BuatQris di .env
node server.js          # atau: npm start
```

Buka http://localhost:3000 — kalau `public/` masih kosong, tampil halaman info backend.

### MOCK MODE

Kalau `BUATQRIS_ACCOUNT_ID` / `BUATQRIS_SECRET_TOKEN` belum di-set, server tetap jalan
dalam **MOCK MODE**: endpoint create mengembalikan QR contoh yang jelas-jelas bertanda
"MOCK QRIS — BUKAN QR PEMBAYARAN ASLI", `/api/health` mengembalikan `mock: true`, dan
console menampilkan peringatan besar saat start. Jangan pernah memakai mock untuk
transaksi sungguhan.

## Environment variable

| Variabel | Wajib | Keterangan |
|---|---|---|
| `BUATQRIS_ACCOUNT_ID` | Ya (live) | ID akun BuatQris (dasbor → Open API → Kredensial API) |
| `BUATQRIS_SECRET_TOKEN` | Ya (live) | Kunci rahasia, diawali `sk_live_` |
| `BUATQRIS_SIGNING_SECRET` | Ya (webhook) | Signing secret webhook (dasbor → Open API → "Signing Secret") |
| `PORT` | Tidak | Default `3000` |
| `FRONTEND_URL` | Tidak | Domain toko untuk membatasi CORS saat produksi, mis. `https://tokomu.com`. Kosong = izinkan semua origin (development) |
| `BUATQRIS_TEST` | Tidak | `1` = semua transaksi sandbox (`test=1`, tanpa uang asli) |
| `BUATQRIS_FEE_BY` | Tidak | `user` (default, biaya dipotong dari saldo kamu) atau `buyer` |
| `BUATQRIS_QRIS_METHOD` | Tidak | `qris_one`–`qris_four`. Kosong = metode default admin BuatQris |

## Deploy di Pterodactyl

1. Upload **isi folder ini** ke `/home/container` (bukan foldernya).
2. Isi ENV di panel: `BUATQRIS_ACCOUNT_ID`, `BUATQRIS_SECRET_TOKEN`,
   `BUATQRIS_SIGNING_SECRET` (opsional `PORT`, `FRONTEND_URL`).
3. Startup Command: `bash startup.sh`
4. Salin hasil export frontend web ke folder `public/` lalu restart server.

## Deploy di GitHub

Repo tujuan: `rapzshop/web-projek-deploy-pusatressapp` (dibuat manual di github.com/new,
publik). File yang di-push:

```
server.js  package.json  .env.example  .gitignore  startup.sh  README.md  public/
```

**JANGAN PERNAH push `.env`** (sudah ada di `.gitignore`) dan **JANGAN PERNAH** menaruh
`secret_token` / signing secret di repo, di kode, atau di kode frontend. Secret hanya
diisi lewat ENV panel/server. Folder `data/` (order tersimpan) juga tidak ikut ke repo.

## Endpoint API

### GET /api/health

```bash
curl http://localhost:3000/api/health
```

```json
{ "ok": true, "gateway": "buatqris", "reachable": true, "mock": true }
```

`reachable` = apakah `api.buatqris.site` terjangkau dari server ini.

### POST /api/qris/create — buat QRIS

```bash
curl -X POST http://localhost:3000/api/qris/create \
  -H 'Content-Type: application/json' \
  -d '{"amount": 25000, "invoiceId": "PRA-IL58FE", "description": "Netflix Premium 1 Bulan"}'
```

Respons (live):

```json
{
  "invoiceId": "PRA-IL58FE",
  "transactionId": "100043729581",
  "qrString": null,
  "qrImageUrl": "https://app.buatqris.site/poto/qris/100043729581.png",
  "amount": 25000,
  "totalAmount": 25037,
  "expiredAt": "2026-08-29T10:15:00+07:00",
  "paymentUrl": "https://app.buatqris.site/trx/100043729581",
  "rawStatus": "pending",
  "mock": false
}
```

Catatan dari dokumen: `qris_string` / `qris_url` / `direct_url` **selalu null** dari
BuatQris — tampilkan QR lewat `qrImageUrl` (`qr_url` atau `qris_image`). Pencocokan
nominal memakai `totalAmount`, bukan `amount`. Validasi: `amount` harus angka > 0,
`invoiceId` wajib, dan `invoiceId` yang sudah dipakai ditolak (409).

### GET /api/qris/status/:invoiceId — cek status

```bash
curl http://localhost:3000/api/qris/status/PRA-IL58FE
```

```json
{ "invoiceId": "PRA-IL58FE", "status": "paid", "paidAt": "2026-08-29T10:03:11+07:00", "amount": 25037, "mock": false }
```

`status`: `pending` | `paid` | `expired` | `failed` (dipetakan dari BuatQris
`pending` | `success` | `expired` | `failed`). Dokumen membatasi 1 cek per 20 detik
per transaksi — server menahan hasil cek terakhir selama 20 detik dan mengembalikan
hasil cache (ditandai `cached: true`) supaya tidak kena 429. Disarankan mengandalkan
webhook, bukan polling.

### POST /api/qris/webhook — callback BuatQris

Atur di dasbor BuatQris → Open API → kartu "Webhook / Callback" ke URL publik backend,
mis. `https://domain-server-kamu/api/qris/webhook`. BuatQris mengirim `POST JSON` dengan
header `X-BuatQris-Event`, `X-BuatQris-Delivery`, dan `X-BuatQris-Signature`
(`sha256=<HMAC-SHA256 body mentah, SIGNING_SECRET>`). Server memverifikasi signature
dengan `timingSafeEqual` atas **body mentah**; signature tidak valid → `401`.
Event yang ditangani: `payment.success` → `paid`, `payment.expired` → `expired`,
`payment.failed` → `failed`. Status order disimpan ke `data/orders.json`. Event yang
sama yang terkirim ulang diabaikan (idempoten, berdasarkan `X-BuatQris-Delivery`).

Test manual (ganti `SECRET` dengan signing secret kamu):

```bash
BODY='{"event":"payment.success","transaction_id":"100043729581","status":"success","amount":25000,"total_amount":25037,"paid_at":"2026-08-29T10:00:00+07:00"}'
SIG="sha256=$(printf '%s' "$BODY" | openssl dgst -sha256 -hmac "SECRET" | awk '{print $2}')"
curl -X POST http://localhost:3000/api/qris/webhook \
  -H 'Content-Type: application/json' \
  -H "X-BuatQris-Signature: $SIG" \
  -H 'X-BuatQris-Event: payment.success' \
  -H 'X-BuatQris-Delivery: 100043729581' \
  -d "$BODY"
```

### GET /api/orders — daftar order (admin)

```bash
curl http://localhost:3000/api/orders
```

Mengembalikan order tersimpan (terbaru dulu) **tanpa data sensitif gateway**.
Order disimpan di `data/orders.json` (dibuat otomatis).

## Asumsi yang dibuat dari dokumen BuatQris

1. **Pemetaan invoice**: frontend mengirim `invoiceId` (mis. `PRA-XXXX`), BuatQris
   memakai `transaction_id`. Backend menyimpan pasangan keduanya di `data/orders.json`;
   cek status dan webhook dicocokkan lewat `transaction_id`.
2. **`qris_string` selalu null** (dokumen) — frontend menampilkan QR dari `qrImageUrl`.
3. **Nominal pencocokan = `total_amount`** (sudah termasuk kode unik), bukan `amount`.
4. **Batas amount** Rp 1.000–Rp 5.000.000 adalah default yang diatur admin BuatQris dan
   bisa berbeda per merchant — backend hanya memvalidasi `amount > 0` dan meneruskan
   penolakan dari BuatQris apa adanya.
5. **Metode QRIS**: kalau `BUATQRIS_QRIS_METHOD` tidak di-set, BuatQris memakai metode
   default admin; kalau metode yang diminta nonaktif, BuatQris otomatis pindah metode
   lain — baca `qris_method`/`admin_fee`/`total_amount` dari respons, bukan dari yang
   dikirim (dokumen bagian 2).
6. **Webhook tanpa signing secret**: ditolak `401` sampai `BUATQRIS_SIGNING_SECRET`
   diisi — verifikasi signature tidak bisa dilakukan tanpa secret.
7. **Callback URL**: kalau mau webhook khusus per transaksi, kirim `callback_url`
   (belum dipakai backend ini — memakai Callback URL di pengaturan akun BuatQris).
8. **Penarikan (`api_withdraw`) tidak dibuat** — di luar kebutuhan toko; butuh PIN akun
   dan rekening terdaftar lewat dasbor.
