# Smart Spirometry Web v2

Dashboard web untuk sistem IoT spirometer (ESP8266) dengan **diagnosa otomatis berbasis AI** setelah sejumlah tiupan terpenuhi.

---

## Fitur Utama

| Fitur | Keterangan |
|---|---|
| **Multi-pasien** | Setiap sesi terikat ke satu pasien (nama, usia, gender, tinggi, berat). Tidak lagi memakai `patient_id = 1` global. |
| **Akun pasien** | Tombol **Buat akun** / **Masuk** di header. Form akun meminta username, password, dan data pasien; semuanya langsung tersimpan ke database. Password di-hash memakai `scrypt` + salt acak, bukan disimpan plaintext. Setelah masuk, data pasien otomatis mengisi form "Pasien Baru". |
| **Diagnosa AI otomatis** | Setelah `ATTEMPTS_REQUIRED` tiupan (default **3**), diagnosa langsung dijalankan dan tampil di dashboard tanpa klik apa pun. |
| **Indikator zona klinis** | Badge utama, tabel, dan warna titik grafik memakai % PEF terhadap target prediksi pasien — hijau ≥80%, kuning 50–79%, merah <50%. Panduan "Cara Membaca Hasil" menyorot zona aktif beserta artinya. |
| **Pemisahan tiupan otomatis** | Satu tiupan dipisahkan dari tiupan berikutnya berdasarkan jeda waktu **atau** saat tekanan turun kembali ke baseline. Aman untuk alat yang mengirim 1 nilai per tiupan maupun yang streaming. Payload berstatus `status` (dari firmware ESP8266) selalu dihitung sebagai tiupan baru. |
| **Dua driver database** | `memory` (langsung jalan, tanpa setup) dan `mysql` (Aiven/XAMPP) dengan migrasi otomatis. |
| **Spirometri klinis opsional** | Form pasien bisa diisi FVC, FEV1, rasio, data spirogram, dan uji bronkodilator. Server menghitung prediksi/LLN GLI-2012 dan pola; AI menafsirkan keempat domain sesuai buku teks spirometri. Tanpa data ini AI menyatakan "tidak dapat dinilai", bukan mengarang angka. |
| **Fallback tanpa API key** | Jika AI tidak tersedia, sistem tetap memberi diagnosa berbasis aturan klinis yang sama (PEF saja atau PEF + data klinis). |
| **Uji tanpa alat (di luar repo ini)** | Dashboard tidak menyediakan mode uji. Pengujian tanpa hardware dilakukan di situs terpisah `https://breathesync-uji-tiup.vercel.app/`, yang memanggil API sungguhan. Tautannya tersedia di footer dashboard. |
| **Mode simulasi lokal** | Tombol "Simulasi 3 Tiupan" hanya muncul bila `ALLOW_SIMULATE=true`; di produksi dinonaktifkan. |
| **Laporan PDF ber-template** | Unduh hasil diagnosa memakai template "DIAGNOSA" (Cream Simple Modern Business Studio) — kop berisi judul, logo, kotak nama pasien, dan kaki berisi ketentuan + kontak. |
| **Tema gelap / terang** | Toggle di header. Pilihan tersimpan di `localStorage` dan otomatis mengikuti setelan sistem bila belum pernah dipilih. |
| **Aksesibilitas WCAG 2.1 AA** | Semua teks terverifikasi kontrasnya ≥ 4.5:1 pada kedua tema (154 elemen diperiksa otomatis). Font *Plus Jakarta Sans*, angka vital ekstra tebal + tabular. |

---

## Akun Pasien

Tombol **Buat akun** dan **Masuk** berada di header dashboard (juga tersedia di
menu ponsel). Saat membuat akun, form meminta:

- `username` — 3–30 karakter, huruf/angka/titik/underscore/strip, otomatis huruf kecil
- `password` — minimal 6 karakter, disimpan sebagai hash `scrypt` + salt acak 16 byte
- data pasien — nama, usia, jenis kelamin, tinggi, berat (opsional)

Data tersebut dibuatkan **baris `patients`** dan **baris `accounts`** sekaligus,
jadi tidak perlu input ulang di form "Pasien Baru". Token login disimpan di
`localStorage` dan berlaku 7 hari.

Endpoint yang dipakai UI:

| Method | Path | Fungsi |
|---|---|---|
| `POST` | `/api/accounts` | Buat akun + pasien, langsung mengembalikan token |
| `POST` | `/api/accounts/login` | Masuk dengan username + password |
| `GET` | `/api/accounts/me` | Cek token dan ambil profil akun |
| `POST` | `/api/accounts/logout` | Cabut token aktif |

Catatan: fitur ini adalah identitas lokal untuk mengisi data pasien, bukan
pembatas akses klinis. Jangan memakai password yang sama dengan layanan lain.

---

## Tema & Aksesibilitas

Dashboard memakai **satu set markup** untuk kedua tema. Semua warna struktural
diambil dari CSS variable, jadi berganti tema tidak menyentuh HTML.

| Token | Gelap | Terang |
|---|---|---|
| `--c-app` (latar aplikasi) | `#0E131F` Deep Navy | `#F5FAFA` Clinical Tinted White |
| `--c-card` (kontainer) | `#1E2640` Slate Navy | `#FFFFFF` + bayangan tipis |
| `--c-ink` (teks utama) | `#F8FAFC` | `#14313A` Deep Dark Teal |
| `--c-sub` (label) | `#94A3B8` | `#5A7184` |
| `--c-accent` (aksen) | `#00D4B2` Medical Teal | `#0E7C86` Solid Trust Teal |
| `--c-line` (border/grid) | `#2A3554` | `#E2E8F0` |

**Hierarki tipografi**

- Angka vital (PEF) → `text-6xl font-black` + `font-variant-numeric: tabular-nums`
  agar tidak bergeser tiap kali angka diperbarui.
- Nama pasien & judul komponen → `font-bold` / `font-extrabold`.
- Label pendukung → 12 px, `font-normal`; badge status → 12 px `font-bold`.

**Toggle tema**

```js
// public/index.html
terapkanTema(temaAwal());  // dipanggil sebelum chart dibuat
```

- Disimpan di `localStorage` kunci `spirometry-tema` (`light` / `dark`).
- Bila belum pernah dipilih, mengikuti `prefers-color-scheme` sistem.
- Tombol memakai `role="switch"` + `aria-checked` agar terbaca screen reader.
- Tema diterapkan **sebelum paint pertama** (script inline di `<head>`), jadi
  halaman tidak berkedip saat dimuat.

**Verifikasi kontras**

Skrip audit membaca DOM sungguhan (bukan asumsi) dan menghitung rasio
WCAG 2.1 untuk setiap elemen teks terhadap latar komposit:

```
node _tmp/audit.js http://localhost:3000
```

Hasil saat ini: **154 elemen teks, 0 gagal** di kedua tema.

---

## Struktur Folder

```
smart-spirometry-web/
├─ server.js                 # Express app + seluruh endpoint
├─ public/index.html         # Dashboard (single file, Tailwind + Chart.js)
├─ public/logo-spirometry.png # Logo mark (latar transparan) + favicon
├─ src/
│  ├─ config.js              # Pembacaan .env & preset provider AI
│  ├─ spirometry.js          # PEF prediksi, zona, IMT, GLI-2012, pola & bronkodilator
│  ├─ vendor/gli2012/        # Salinan GLI-2012 (MIT, sumber: Automate-Medical/gli2012)
│  ├─ ai/index.js            # Adapter AI (OpenAI-compatible) + fallback rule
│  └─ db/
│     ├─ index.js            # Pemilih driver
│     ├─ memory.js           # Driver in-memory
│     └─ mysql.js            # Driver MySQL + auto-migrasi skema
├─ scripts/simulate-device.js # Simulator ESP8266 untuk CLI
├─ .env.example
└─ vercel.json
```

---

## Menjalankan di Lokal

```bash
npm install
cp .env.example .env     # Windows: copy .env.example .env
npm start
```

Buka **http://localhost:3000**.

Default `.env` memakai `DB_DRIVER=memory`, jadi langsung jalan tanpa MySQL.
Data hilang saat server dimatikan — cukup untuk uji alur & tampilan.

### Memakai MySQL / Aiven

```env
DB_DRIVER=mysql
DB_HOST=xxxx.aivencloud.com
DB_PORT=11614
DB_USER=avnadmin
DB_PASSWORD=********
DB_NAME=defaultdb
```

Tabel `patients`, `sessions`, `test_logs`, `diagnoses`, dan `device_heartbeats` dibuat otomatis saat start.
Database lama (v1) ikut dimigrasi: kolom `weight_kg`, `session_id`, `attempt_no` ditambahkan tanpa menghapus data.

### Indikator perangkat ON/OFF

Chip `Device: ON/OFF` di header mengikuti heartbeat terakhir. Setiap `POST /api/data`
otomatis dihitung sebagai heartbeat. Agar alat menyala tetapi belum meniup tetap terbaca
**ON**, kirim heartbeat berkala dari ESP8266:

```bash
curl -X POST https://<domain>/api/device/heartbeat \
  -H "Content-Type: application/json" \
  -d '{"device_id":"SPIRO-01"}'
```

Kirim setiap 5–10 detik. Ambang default 20 detik bisa diubah lewat
`DEVICE_ONLINE_WINDOW_MS` (minimum 5000 ms). Cek status dengan
`GET /api/device/status?device_id=SPIRO-01`.

Untuk ESP8266, tambahkan kode berikut ke sketch yang sudah ada (di dekat `serverUrl`):

```cpp
const char* heartbeatUrl =
  "https://smart-spirometry-web.vercel.app/api/device/heartbeat";
const unsigned long HEARTBEAT_INTERVAL = 7000;
unsigned long lastHeartbeat = 0;

void sendHeartbeat() {
  if (WiFi.status() != WL_CONNECTED) return;

  WiFiClientSecure client;
  client.setInsecure();

  HTTPClient http;
  if (!http.begin(client, heartbeatUrl)) return;
  http.addHeader("Content-Type", "application/json");
  http.POST("{\"device_id\":\"SPIRO-01\"}");
  http.end();
}
```

Di akhir `setup()`, setelah WiFi tersambung:

```cpp
sendHeartbeat();
lastHeartbeat = millis();
```

Di dalam `loop()`:

```cpp
if (millis() - lastHeartbeat >= HEARTBEAT_INTERVAL) {
  lastHeartbeat = millis();
  sendHeartbeat();
}
```

Kode LED zona pada alat tidak perlu diubah; heartbeat hanya memberi tahu website
bahwa perangkat sedang menyala.

### Menyamakan indikator website dengan firmware ESP8266

Firmware `hardware/esp8266_smart_spirometry.ino` mengirim **satu `POST /api/data` per
tiupan yang sudah selesai**, dengan payload:

```json
{
  "device_id": "SPIRO-01",
  "pressure": 610,
  "status": "Zona Kuning",
  "fvc": 3.2,
  "fev1": 2.5,
  "fev1_fvc_ratio": 0.781,
  "duration_ms": 2400,
  "samples": [{ "t": 0, "f": 0, "v": 0 }, { "t": 200, "f": 1.4, "v": 0.28 }]
}
```

Field `pressure` dan `status` tetap wajib untuk kompatibilitas firmware lama;
field spirometri di atas ditambahkan oleh firmware yang sudah diperbarui.

Server dan dashboard mengikuti kontrak tersebut:

| Aspek | Perilaku |
|---|---|
| Pengelompokan tiupan | Payload yang membawa `status` **selalu** dihitung sebagai tiupan baru, jadi grafik berisi tepat sejumlah tiupan nyata (tidak digabung). |
| Zona klinis (utama) | Badge "Zona Klinis Anda", tabel, dan warna titik grafik selalu memakai persentase terhadap target prediksi pasien. Ini bahasa standar spirometri / rencana tindakan asma. |
| Status `status` dari alat | Tetap disimpan di database sebagai `deviceZoneKey` dan dipakai API, tetapi **tidak ditampilkan lagi di dashboard** supaya tidak mengaburkan penilaian klinis. |
| Threshold absolut | `500` L/min (Zona Merah) dan `800` L/min (Zona Kuning) di `src/spirometry.js` **harus sama** dengan konstanta di sketch Arduino. |

Bila perangkat tidak mengirim `status` (simulator atau firmware lama), tetap tidak
ada perubahan pada tampilan: dashboard selalu memakai zona klinis berbasis persentase.

Toleransi timestamp: firmware mengirim tiupan sesaat setelah selesai meniup; server
menghitung jeda antar tiupan memakai `ATTEMPT_GAP_SECONDS` (default 6 detik) sebagai
cadangan untuk perangkat yang mengirim data secara bertahap.

### Unduh hasil diagnosa sebagai PDF

Tombol **Simpan hasil untuk dokter** (dulu bernama *Unduh PDF*) selalu terlihat di header kartu Diagnosa AI, tetapi dalam keadaan
`disabled` sampai analisa selesai. Tombol ini membuka dialog cetak browser dengan kop
laporan khusus; pilih **Save as PDF** untuk mendapatkan berkas PDF. Semua accordion
rincian otomatis terbuka saat dicetak.

#### Template laporan "DIAGNOSA"

Kop dan kaki laporan memakai template *Cream Simple Modern Business Studio*:

| Bagian | Isi |
|---|---|
| Judul | `DIAGNOSA` besar, warna aksen `#6C9285` |
| Subjudul | Smart Spirometry — platform pemantauan fungsi paru & peak flow berbasis IoT |
| Kanan atas | Logo BreatheSync + kotak nama pasien (latar aksen, teks putih) |
| Baris info | No. Sesi, Waktu Pemeriksaan, Perangkat, Jumlah Tiupan |
| Isi | Hasil diagnosa AI lengkap (chip, inti hasil, seksi accordion) |
| Kaki | *Terms and Conditions* di kiri, kontak di kanan |

Palet warna: aksen `#6C9285`, latar krem `#FEFDF8`, teks `#24352F`, muted `#7C9189`.

Identitas resmi BreatheSync yang dipakai di laporan:

| Field | Nilai |
|---|---|
| Tim / institusi | BreatheSync |
| Produk | Smart Spirometry |
| Telepon | +62895421169504 |
| Email | breathesync@gmail.com |
| Website | profilesmartspirometry.vercel.app |
| Afiliasi | Universitas Amikom Purwokerto |
| Logo | `breathesync-logo-wide.png` |

Nilai tersebut tersimpan di objek `IDENTITAS_LAPORAN` dalam `public/index.html`.
Footer website menampilkan logo BreatheSync, nama produk, afiliasi, dan disclaimer medis.

#### Catatan teknis

- `@page` disetel ke **A4** dengan margin 14 mm; kop tampil di halaman pertama, kaki
  laporan di halaman terakhir.
- Palet tema dipaksa ke versi ramah printer (`#6C9285` / krem) saat `@media print`,
  sehingga hasil cetak tidak gelap walau dashboard sedang dalam mode gelap.
- Kop dan kaki laporan disembunyikan di layar (`display: none`) dan hanya muncul saat
  mencetak — dashboard utama tetap bersih.

### Uji tanpa alat fisik

Dashboard utama **tidak** menyediakan halaman `/demo` lagi (URL tersebut kini mengembalikan 404). Pengujian tanpa
hardware dilakukan di situs terpisah:

**https://breathesync-uji-tiup.vercel.app/**

Situs itu hanya berisi panel tombol (ON/OFF perangkat, tahan-to-tiup, dan angka
PEF). Ia memanggil API produksi yang sama dengan dashboard:
`POST /api/device/heartbeat`, `POST /api/session/active`, dan `POST /api/data`.
Jadi alur ingest, sesi, diagnosa, dan sinkronisasi dashboard tetap diuji
sungguhan tanpa perlu ESP8266. Tautan ke situs ini tersedia di footer dashboard.

### Uji tanpa alat fisik (lainnya)

- **Lewat UI dashboard**: tombol *Simulasi 3 Tiupan + Spirogram*. Tombol ini
  mengirim FVC/FEV1/rasio beserta 13 titik kurva per tiupan, sehingga grafik
  Volume–Waktu, Flow–Volume, dan seluruh seksi data terukur langsung tampil.
- **Lewat CLI**:
  ```bash
  node scripts/simulate-device.js --blows 3 --interval 7
  node scripts/simulate-device.js --pressures 380,420,455
  node scripts/simulate-device.js --spirometry --fvc 3.2 --fev1 2.5
  ```
  Script ini memakai endpoint yang sama dengan ESP8266 (`POST /api/data`).

---

## Konfigurasi AI

Sistem memakai protokol **OpenAI Chat Completions**, jadi provider apa pun yang kompatibel bisa dipakai hanya dengan mengganti base URL + model.

---

## Cara Mendapatkan API Key GLM (Langkah demi Langkah)

> **Penting:** `bigmodel.cn` adalah situs **Tiongkok**. Seluruh menunya Mandarin dan pendaftaran mewajibkan **nomor HP +86** + verifikasi identitas. Untuk pengguna di Indonesia, pakai platform internasional **Z.AI** — isinya model GLM yang sama, tapi situsnya berbahasa Inggris dan bisa daftar pakai Google/GitHub/Email.

### Jalur A — Z.AI (rekomendasi, Bahasa Inggris)

| Langkah | Yang dilakukan |
|---|---|
| 1 | Buka <https://z.ai/model-api> |
| 2 | Klik **Login** di kanan atas → diarahkan ke halaman *Welcome to Z.ai* |
| 3 | Pilih **Continue with Google** (paling cepat) — atau **Continue with Email** / **Continue with Github** |
| 4 | Setujui *Terms of Service*, tunggu sampai kembali ke halaman platform |
| 5 | Buka <https://z.ai/manage-apikey/apikey-list> |
| 6 | Klik tombol buat key (biasanya **Create API Key** / **+ New Key**) → beri nama, mis. `spirometry` → konfirmasi |
| 7 | **Copy** key-nya. Formatnya seperti `xxxxxxxxxxxxxxxx.yyyyyyyyyyyyyyyy` — hanya ditampilkan sekali |
| 8 | Kalau perlu saldo, isi di <https://z.ai/manage-apikey/billing> |

Lalu isi `.env`:

```env
AI_PROVIDER=glm-intl
ZAI_API_KEY=xxxxxxxxxxxxxxxx.yyyyyyyyyyyyyyyy
AI_MODEL=glm-4.5-flash
```

Restart server, lalu klik tombol **Tes AI** — ada di dalam form pasien, dan juga
di kartu Diagnosa AI. Kalau benar, muncul tulisan hijau `OK · glm-4.5-flash · 7xx ms`.
Bisa juga lewat terminal:

```bash
curl -X POST http://localhost:3000/api/ai/test
```

### Soal model & biaya

| Model | Status | Biaya | Catatan |
|---|---|---|---|
| `glm-4.5-flash` | **default, gratis** | $0 (tanpa saldo) | Terverifikasi jalan dengan key baru. Mode thinking dimatikan → ~7 s per panggilan pendek. |
| `glm-5.3-flash` | perlu saldo | $0.15 / $0.5 per 1 jt token | Lebih pintar & multimodal. Balas `code 1113 Insufficient balance` bila saldo kosong. |
| `glm-5.3` | perlu saldo | $1.4 / $4.4 per 1 jt token | Flagship. |
| `glm-4.7-flash` | tidak stabil | — | Sering balas `code 1305 service overloaded`. |

Satu diagnosa di aplikasi ini ±700 token input + 600 output. Dengan `glm-5.3-flash`
itu sekitar **$0.0004 (≈ Rp 6) per pasien** — praktis gratis setelah top up minimum.

Ganti model tanpa ubah kode:

```env
AI_MODEL=glm-5.3-flash
```

**Latensi:** model Flash GLM punya mode *thinking* yang memakan 20-40 detik.
Aplikasi mematikannya secara default (`thinking: disabled`) karena hasil diagnosa
terstruktur tidak berbeda jauh. Kalau ingin diaktifkan:

```env
AI_THINKING=on
AI_TIMEOUT_MS=120000
```

Diagnosa berjalan di latar belakang, jadi dashboard tetap responsif — kartu
diagnosa menampilkan skeleton sampai hasil siap (±10-30 detik).

### Jalur B — BigModel Tiongkok (`bigmodel.cn`)

Hanya kalau Anda punya nomor HP +86. Alur di situs Mandarin:

| Tulisan di situs | Artinya |
|---|---|
| 登录 / 注册 | Masuk / Daftar |
| 立即注册 | Daftar sekarang |
| 请输入手机号 | Masukkan nomor HP |
| 获取验证码 | Kirim kode verifikasi (SMS) |
| 请输入验证码 | Masukkan kode dari SMS |
| 请输入用户名/邮箱/手机号 | Username / email / nomor HP |
| 请输入密码 | Kata sandi |
| 实名认证 | Verifikasi identitas (KTP/nomor HP) |
| 密钥管理 / API Keys | Manajemen API key |
| 创建密钥 | Buat API key |
| 复制 | Salin |
| 余额 / 充值 | Saldo / isi ulang |
| 用户协议 | Perjanjian pengguna |

Kalau berhasil, isi `.env` dengan `AI_PROVIDER=glm` + `GLM_API_KEY=...`.

**Tips membaca situs Mandarin:** di Chrome, klik kanan → *Translate to English* / *Terjemahkan ke bahasa Indonesia*. Terjemahannya kasar tapi cukup untuk navigasi.

---

### Rencana final: GLM utama → MiniMax cadangan 1 → Gemini cadangan 2

Sejak 1 Desember 2026, API resmi MiniMax/HY/Kimi/DeepSeek **tidak punya free tier permanen**. Variant `:free` di OpenRouter juga sudah dihapus (diverifikasi dari katalog live). Dua jalur gratis yang masih layak:

| Cadangan | Jalur gratis | Detail | Keputusan |
|---|---|---|---|
| **MiniMax M3.1 Flash** | **NVIDIA NIM** → `minimaxai/minimax-m3.1-flash` | Halaman model berlabel **“Free Endpoint”**; key gratis di <https://build.nvidia.com>, tanpa kartu. Base URL `https://integrate.api.nvidia.com/v1`. | ✅ **Cadangan 1 (default)** |
| MiniMax M3.1 Flash | Tokenator → `free-minimax-m3.1-flash` | 4 jt token + 50 request/hari, reset 00:00 UTC. Gateway pihak ketiga. | ⚠️ Alternatif |
| Google Gemini Flash | AI Studio free tier | Tanpa kartu; limit dinamis per project. Model `gemini-3.8-flash`. | ✅ **Cadangan 2 (default)** |

Hy4 flash hanya dapat 1 jt token trial (sekali pakai). Kimi butuh top up min. $1 dan Tier0 cuma 3 RPM. DeepSeek berbayar sejak token pertama.

Konfigurasi yang dipakai:

```env
AI_PROVIDER=glm-intl
ZAI_API_KEY=xxxxxxxxxxxxxxxx.yyyyyyyyyyyyyyyy

# Cadangan 1: MiniMax M3.1 Flash gratis via NVIDIA NIM
NVIDIA_API_KEY=nvapi-xxxx

# Cadangan 2: Gemini free tier
GEMINI_API_KEY=AIzaXXXX

AI_FALLBACKS=minimax-nim,gemini
AI_FALLBACK_TIMEOUT_MS=30000
```

#### Cara dapat API key NVIDIA (cadangan 1)

| Langkah | Yang dilakukan |
|---|---|
| 1 | Buka <https://build.nvidia.com> |
| 2 | Klik **Sign In** / **Create Account** → daftar pakai akun NVIDIA yang ada, atau buat akun baru |
| 3 | Setelah masuk, buka halaman model <https://build.nvidia.com/minimaxai/minimax-m3.1-flash> — terlihat tulisan **“Start building with a free API endpoint”** |
| 4 | Klik **Get API Key** / **Generate API Key** (juga tersedia di **Settings → API Keys**) |
| 5 | Copy key-nya, biasanya diawali `nvapi-`. Key hanya ditampilkan sekali |
| 6 | Tempel ke `NVIDIA_API_KEY` di `.env` dan di Environment Variables Vercel |

Model ID yang dipakai aplikasi sudah tepat: `minimaxai/minimax-m3.1-flash`. Jangan ganti ke `MiniMax-M3.1-Flash` — itu nama untuk API resmi MiniMax yang berbayar.

#### Cara dapat API key Gemini (cadangan 2)

| Langkah | Yang dilakukan |
|---|---|
| 1 | Buka <https://aistudio.google.com/app/apikey> dan login dengan akun Google |
| 2 | Klik **Create API key** → pilih **Create API key in new project** (atau project yang sudah ada) |
| 3 | Copy key-nya (diawali `AIza`) |
| 4 | Tempel ke `GEMINI_API_KEY` di `.env` dan di Environment Variables Vercel |

Tidak perlu kartu kredit untuk free tier. Perlu diingat: pada free tier, Google dapat memakai data request untuk meningkatkan produk — itu alasan Gemini jadi cadangan kedua, bukan pertama.

Aplikasi memakai `gemini-3.8-flash` dengan `reasoning_effort: low`. Model lama `gemini-2.5-flash` kini ditolak untuk akun baru dengan pesan 404 *“no longer available to new users”* — jangan dipakai. Bila `gemini-3.8-flash` sedang 503 karena high demand, sistem otomatis lanjut ke mode aturan sampai permintaan berikutnya.

Urutan fallback bisa diubah lewat `AI_FALLBACKS`. Saat ini produksi memakai `glm`: bila endpoint Z.AI (utama) lambat/timeout, sistem mencoba endpoint BigModel dengan kunci `ZAI_API_KEY` yang sama dan waktu hingga 25 detik. MiniMax NIM dan Gemini sempat sering timeout/503 *high demand* sehingga dikeluarkan dari rantai aktif, tetapi keduanya tetap bisa dipakai lagi lewat `AI_FALLBACKS=glm,minimax-nim,gemini` bila stabil. Total waktu utama + cadangan sengaja dijaga di bawah batas 60 detik Vercel. Bila semua gagal, sistem jatuh ke `mode: rule` dengan catatan error di laporan.

Pantau status koneksi lewat:

```bash
curl http://localhost:3000/api/health      # lihat ai.fallbacks[]
curl -X POST http://localhost:3000/api/ai/test  # uji utama + semua cadangan
node scripts/fallback-test.js                   # uji rantai fallback tanpa API
```

Tanpa API key sama sekali, sistem otomatis memakai `mode: rule` dan dashboard menampilkan badge **"Mode aturan (tanpa AI)"**. Mode ini menghasilkan laporan dengan struktur yang sama, hanya isinya lebih generik.

---

## Struktur Laporan Diagnosa

Setiap diagnosa menghasilkan satu objek JSON lengkap (disimpan di kolom
`diagnoses.payload`) dan dirender menjadi kartu laporan di dashboard.

| Bagian | Isi |
|---|---|
| `severity` + `severity_basis` | Kategori keparahan dan alasan penetapannya |
| `summary` | Ringkasan klinis 3-4 kalimat |
| `interpretation` | `pef_category`, `pattern` (Normal / Obstruktif / Restriktif / Campuran / Tidak dapat disimpulkan), `pattern_reason` |
| `spirometry` | `availability`, `numbers`, `spirogram`, `bronchodilator`, `pattern_basis`, `possible_diagnoses` — empat domain interpretasi klinis |
| `spirometryComputed` | Data hitungan server (bukan teks AI): `source`, `values`, `reference` (prediksi/LLN/z GLI-2012), `spirogram`, `bronchodilator`, `pattern`, `patternReason`, `severity`, `limitations` |
| `quality` | Penilaian teknik meniup + catatan |
| `qualityMetrics` | Dihitung server, bukan AI: variabilitas %, selisih dua tiupan terbaik %, tren, status ATS/ERS |
| `possible_conditions` | Daftar `{name, likelihood: Tinggi/Sedang/Rendah, rationale}` |
| `findings` | Temuan interpretatif berbasis angka |
| `follow_up` | Tindakan `segera`, `minggu_1_2`, `jangka_panjang` |
| `recommended_tests` | Pemeriksaan penunjang yang disarankan |
| `patient_education` | Penjelasan bahasa awam untuk pasien |
| `red_flags` | Gejala bahaya yang memerlukan rujukan segera |

### Penyajian di dashboard

Laporan lengkap tetap tersimpan, tapi disajikan bertingkat supaya tidak
mengharuskan pembaca menelusuri seluruh teks:

1. **Inti Hasil** (selalu terlihat) — satu ringkasan, tiga angka kunci
   (PEF / capaian / zona), dan satu langkah prioritas.
2. **Tanda Bahaya** (selalu terlihat, bila ada) — tidak pernah disembunyikan
   di dalam accordion. Bila ada tanda bahaya, "Langkah pertama" otomatis
   diganti pesan keselamatan, apa pun saran yang diberikan model.
3. **Rincian Laporan** — enam seksi dapat dibuka-tutup: *Penjelasan Hasil*,
   *Spirometri Klinis*, **Data Terukur Perangkat**, *Rencana Tindak Lanjut*,
   *Kualitas Pengukuran*, *Catatan Teknis & Batasan*. Seksi "Data Terukur
   Perangkat" menampilkan FVC/FEV1/rasio lengkap dengan prediksi, LLN,
   z-score, profil pasien, kualitas kurva, detail bronkodilator, tabel per
   tiupan (durasi & jumlah titik), dan data mentah JSON.
   Status buka/tutup bertahan walaupun dashboard melakukan polling tiap 1,5 detik.
   Tombol **Buka semua / Tutup semua** tersedia di kanan atas.

Kartu PEF juga menampilkan kalimat awam yang berubah menurut zona
("Artinya: …"), supaya angka tidak perlu diterjemahkan sendiri. Di bawahnya,
kartu **Cara Membaca Hasil** menyorot zona yang sedang aktif dan memberi arti
singkat untuk hijau / kuning / merah. Ikon **i** di samping *Target Prediksi*, *Capaian*, *Progres Tiupan*, *Diagnosa AI*, dan *Langkah pertama* menampilkan bubble penjelasan saat diarahkan maupun diklik/ditekan — termasuk checklist teknik meniup dan panduan tindak lanjut sesuai zona, tanpa mengubah tata letak hasil. Ikon **i** sengaja diberi warna aksen supaya lebih mudah ditemukan. Form pasien juga memuat catatan privasi singkat. Tombol di header kini punya keterangan
singkat saat diarahkan (tooltip), dan "Reset Data" dibedakan jelas dari
"Akhiri Sesi". Bila layanan AI gagal, ringkasan memakai kalimat ramah pengguna;
detail teknis provider tetap tersimpan di seksi *Catatan Teknis & Batasan*.

Tombol **Simpan hasil untuk dokter** memanggil `window.print()` dan membuka dialog
cetak. Dari dialog itu pengguna bisa memilih printer fisik atau **Save as PDF** —
jadi tidak ada tombol "Cetak Laporan" terpisah yang fungsinya sama. Sebelum dialog
dibuka, semua seksi dibuka otomatis dan palet dipaksa ke warna ramah printer;
setelah selesai, status lipat dikembalikan seperti semula. Seksi *Data Spirometri
Terukur* dan dua gambar kurva (Volume–Waktu serta Flow–Volume) juga disisipkan
ke ringkasan cetak bila perangkat mengirim sampel.

| `referral` | `{needed, reason}` |
| `limitations` | Apa yang tidak dapat disimpulkan dari data yang tersedia (PEF saja, atau PEF + klinis) |
| `confidence` | 0-100, keyakinan model |

### Kualitas teknik (kriteria ATS/ERS)

Dihitung di `src/spirometry.js` → `analyzeAttempts()`, bukan oleh AI:

- **Reprodusibel** bila dua nilai PEF terbesar berselisih ≤ 20 L/min atau ≤ 10%.
- **Dapat diterima** bila jumlah tiupan ≥ 3 *dan* reprodusibel.
- **Variabilitas** = (tertinggi − terendah) / tertinggi × 100%.
- **Tren** dibandingkan tiupan pertama vs terakhir (ambang 5%).

Contoh keluaran: `variabilitas 20,7% · 2 terbaik 8,6% · tren meningkat · ATS memenuhi`.

### Spirometri langsung dari firmware

Firmware `hardware/esp8266_smart_spirometry.ino` kini merekam sampel aliran
dan volume tiap 200 ms, menangkap volume pada detik ke-1 sebagai FEV1
(interpolasi linear antar sampel, bukan dibulatkan ke grid 200 ms), lalu
mengirim FVC, FEV1, rasio FEV1/FVC, durasi, dan kurva dalam satu payload
per tiupan. Dashboard menampilkan kurva **Volume–Waktu** dan **Flow–Volume**
dari sampel tersebut, dan AI memakai angkanya untuk keempat domain diagnosa.

| Field firmware | Satuan | Keterangan |
|---|---|---|
| `fvc` | liter | Volume kumulatif maksimum selama tiupan |
| `fev1` | liter | Volume kumulatif tepat pada 1 detik pertama |
| `fev1_fvc_ratio` | 0–1 | Dihitung firmware; server menghitung ulang bila kosong |
| `duration_ms` | ms | Lama manuver |
| `samples[].t` | ms | Waktu sejak awal tiupan |
| `samples[].f` | L/detik | Aliran sesaat |
| `samples[].v` | liter | Volume kumulatif sesaat |

#### Kalibrasi sensor aliran air (tanpa kompilasi ulang)

Sensor ini dirancang untuk **air**, bukan udara. Udara jauh lebih ringan
sehingga turbin berputar lebih lambat — kalibrasi pabrik air (450 pulsa/L)
hampir selalu membuat hasil napas terbaca **terlalu rendah**. Karena itu
nilai awal firmware diset untuk udara: `PPL = 260` pulsa/L dan
`PEF gain = 11,0`.

**PEF sekarang dihitung dari aliran puncak sampel**, bukan dari volume
kumulatif: `PEF = max(samples[].f) × 60 × gain`. Firmware lama memakai
`volumeML × 0,325 × 1,55`; karena volume terus bertambah selama tiupan,
angka itu bisa menembus **200% lebih** dari target walaupun aliran
sesaatnya kecil. Gain 11,0 berasal dari tiupan referensi 2026-12-11
(pelan / sedang / maksimal → puncak 0,13 / 0,49 / 0,84 L/detik, atau
kurang lebih 14% / 54% / 89% capaian untuk target 594,8 L/menit).

Server melakukan kalibrasi yang sama saat data diterima **dan** saat data
lama dibaca, jadi tiupan yang tersimpan dengan firmware lama tetap
menampilkan capaian yang wajar tanpa mengubah baris database.

Kalibrasi bisa diubah langsung lewat **Serial Monitor 115200 baud** dan
tersimpan permanen di EEPROM (tetap ada setelah board dimatikan):

| Perintah | Fungsi |
|---|---|
| `PPL=260` | Set pulsa per liter. **Kecilkan** bila FVC terbaca kecil; **besarkan** bila terlalu besar. Rentang 50–3000. |
| `PEF=11.00` | Set gain aliran puncak. **Naikkan** bila tiupan kuat masih merah; **turunkan** bila capaian jauh di atas 100%. Rentang 1–30. |
| `CAL?` | Tampilkan kalibrasi + statistik tiupan terakhir (pulsa, volume, puncak, PEF, durasi). |
| `CALRESET` | Kembalikan ke nilai awal udara (260 / 11,0). Magic EEPROM dinaikkan ke `0xA8`, jadi nilai lama `1,55` otomatis diganti setelah flash. |

Setiap selesai tiupan, firmware otomatis mencetak baris seperti:

```
[TIUP] pulsa=726 volume=2.792 L puncak=0.84 L/s PEF=554.4 L/m dur=7420 ms
```

**Alur kalibrasi yang disarankan:**

1. Tiup sekuat tenaga, lalu kirim `CAL?` di Serial Monitor.
2. Baca `puncak` dan `PEF`. Untuk pasien dewasa muda sehat, capaian
   tiupan maksimal biasanya berkisar 80–110% dari target prediksi.
3. Bila capaian masih < 50% padahal tiupan sudah maksimal, naikkan gain
   sedikit, misalnya `PEF=12`, lalu tiup lagi.
4. Bila capaian > 130%, turunkan gain, misalnya `PEF=10`.
5. Bila volume FVC jauh lebih kecil dari perkiraan (misalnya < 1 L pada
   orang dewasa), turunkan `PPL`, misalnya `PPL=200`.

Catatan: PEF tetap merupakan **estimasi empiris** dari sensor air yang
dipakai untuk udara, bukan pengukuran tekanan diferensial sejati. Untuk
diagnosis klinis, server memakai FVC/FEV1/rasio dan kurva; bila kurva tidak
mencapai plateau, hasil sengaja ditandai **Tidak dapat dinilai**.
FVC/FEV1/rasio dikirim dalam liter dan memakai kalibrasi pulsa `PPL`.
Sampel maksimal 80 titik (~16 detik), melebihi batas 15 detik ATS/ERS
untuk dewasa. Firmware lama yang hanya mengirim PEF tetap diterima.

#### Kompilasi firmware lewat Arduino CLI

Firmware sudah diverifikasi dengan Arduino CLI 1.6.0 + core `esp8266:esp8266@3.1.2`
untuk board `nodemcuv2` (NodeMCU ESP-12E). Library yang dipakai:
`LiquidCrystal I2C@1.1.2`, `Wire`, `ESP8266WiFi`, `ESP8266HTTPClient`,
`ESP8266WebServer`.

```bash
arduino-cli core update-index --additional-urls https://arduino.esp8266.com/stable/package_esp8266com_index.json
arduino-cli core install esp8266:esp8266@3.1.2
arduino-cli lib install "LiquidCrystal I2C@1.1.2"

# Arduino CLI mensyaratkan nama folder = nama file .ino
mkdir -p sketch/esp8266_smart_spirometry
cp hardware/esp8266_smart_spirometry.ino sketch/esp8266_smart_spirometry/
arduino-cli compile --fqbn esp8266:esp8266:nodemcuv2 sketch/esp8266_smart_spirometry
```

Catatan Windows: letakkan direktori data Arduino CLI di path **tanpa spasi**
(mis. `C:/wb-arduino/data`). Path mengandung spasi bisa membuat toolchain
GCC gagal menemukan `bits/c++config.h` walaupun board sudah ter-install.

Tampilan LCD I2C juga diperbarui dengan animasi yang lebih hidup dan jeda
baca yang lebih lama:

- **Splash:** judul “BreatheSync” diketik satu per satu, lalu bar penuh
  terisi sebelum menampilkan “Smart Spirometry”.
- **WiFi:** ikon petir/jantung bergantian dengan bar progres saat
  menghubungkan.
- **Standby:** animasi napas — bar naik-turun, jantung berdenyut pelan,
  panah berjalan (diganti tiap ~450 ms).
- **Saat meniup:** bar level + angka PEF dan Volume bergantian tiap
  ~2 detik (lebih lama dari sebelumnya).
- **Hasil:** tiga halaman masing-masing **~3,2 detik** — (1) zona + PEF,
  (2) FVC + FEV1, (3) rasio + pesan (“Aliran udara OK”, “Perlu perhatian”,
  “Segera ke dokter”) — lengkap dengan penanda halaman dan garis progres.
  Total hasil tampil ~9,6 detik sebelum kembali ke standby.

Enam custom character dipakai untuk bar, plus ikon jantung dan petir, jadi
tidak menambah library.

Untuk uji bronkodilator dari alat: tiup 3 kali pada fase **Sebelum obat**,
pilih **Sesudah obat** di panel "Progres Tiupan" (`POST /api/session/:id/phase`),
lalu tiup 3 kali lagi. Server memakai FEV1/FVC terbaik pada masing-masing
fase dan menerapkan kriteria ≥12% **dan** ≥200 mL.

### Interpretasi spirometri klinis (opsional)

Input manual tetap tersedia sebagai pelengkap atau cadangan bila firmware
belum diperbarui. Petugas mengisi **Data Spirometri Klinis** pada form pasien
(boleh kosong seluruhnya). Bila data alat tersedia, nilai alat yang dipakai
untuk FVC/FEV1/rasio/kurva, sedangkan uji bronkodilator manual tetap dipakai
bila fase `post` tidak dikirim alat:

| Input | Keterangan |
|---|---|
| `fvc`, `fev1`, `fev1FvcRatio` | Liter, dan rasio dalam % (UI membagi 100 sebelum dikirim) |
| `ethnicity` | Rujukan GLI-2012; default `SEAsia` untuk populasi Indonesia |
| `acceptableBlows`, `volumeTimeCurve`, `flowVolumeLoop`, `curveNote` | Kualitas spirogram; minimal 3 manuver yang memenuhi syarat |
| `bronchodilator.{performed,preFev1,postFev1,preFvc,postFvc}` | Uji reversibilitas sebelum/sesudah obat |

Semua perhitungan dilakukan di server (`src/spirometry.js`), bukan oleh AI:

- **Angka utama:** FVC dan FEV1 dibandingkan dengan prediksi GLI-2012
  (berdasar usia, jenis kelamin, tinggi, dan suku). Normal ≥80% prediksi;
  rasio FEV1/FVC dewasa umumnya ≥70%. LLN dan z-score juga disertakan.
  Berat badan dipakai sebagai IMT — obesitas dapat menurunkan FVC.
- **Spirogram:** minimal 3 tiupan yang memenuhi syarat, dengan kurva
  volume-waktu dan flow-volume loop.
- **Bronkodilator:** positif bila FEV1 dan/atau FVC naik ≥12% **dan**
  ≥200 mL dari nilai sebelum obat.
- **Pola:** Normal, Obstruktif (rasio turun), Restriktif (FVC turun, rasio
  normal/naik), atau Campuran (keduanya turun). Pola ini memaksa
  `interpretation.pattern` agar AI tidak memberi kesimpulan yang bertentangan.

Bila data klinis tidak diisi, `spirometry.availability = "Tidak tersedia"`
dan AI dilarang mengarang FVC/FEV1/kurva/reversibilitas. Data lama di
database tetap terbaca (kolom baru `sessions.clinical_json` ditambahkan lewat
migrasi otomatis).

Implementasi GLI-2012 disalin ke `src/vendor/gli2012/` dari paket MIT
`Automate-Medical/gli2012` karena rilis npm-nya gagal dimuat di CommonJS.

### Catatan klinis penting

- Dashboard hanya menampilkan **zona klinis** (hijau ≥80%, kuning 50–79%, merah <50% dari target prediksi) sebagai badge utama, warna tabel, dan warna titik grafik. Ambang absolut firmware tetap tersimpan di API tetapi tidak ditampilkan, agar tidak tertukar dengan penilaian klinis. Zona ini **tidak** menyebut pola obstruktif/restriktif — penentuan pola ada di `interpretation.pattern`. Tanpa data klinis pola hanya dugaan dari PEF; dengan data klinis pola dihitung dari FVC, FEV1, dan rasio FEV1/FVC memakai aturan di atas.
- Ambang zona absolut (500/800 L/min) berasal dari firmware dan bersifat **umum**; ia tidak memperhitungkan tinggi badan, usia, atau jenis kelamin. Untuk penilaian per-pasien, selalu pakai zona klinis terhadap target prediksi.
- Prompt secara eksplisit melarang AI menegakkan diagnosis pasti dan meresepkan obat.

---

## Alur Kerja

```
Isi data pasien  ->  sesi aktif + PEF prediksi dihitung
        |
Alat kirim tiupan (POST /api/data)
        |
Server mengelompokkan jadi "tiupan ke-N" + update PEF terbaik & zona
(payload berstatus `status` = satu tiupan utuh, selalu tiupan baru)
        |
Firmware mengirim FVC/FEV1/rasio + sampel kurva -> disimpan per tiupan
dan dipakai AI untuk 4 domain diagnosa
        |
Tiupan ke-3 tercapai  ->  diagnosa AI jalan di background
        |
Dashboard polling 1,5 s  ->  kartu diagnosa terisi otomatis
```

---

## Kontrak API untuk ESP8266

Firmware lama **tidak perlu diubah**. Endpoint tetap sama:

```http
POST /api/data
Content-Type: application/json

{ "device_id": "SPIRO-01", "pressure": 480, "status": "Zona Hijau" }
```

`session_id` opsional. Bila tidak dikirim, server memakai sesi aktif terakhir untuk device tersebut.

Respons `POST /api/data`:

```json
{
  "message": "Data tersimpan.",
  "sessionId": 1,
  "attemptNo": 3,
  "attemptCount": 3,
  "attemptsRequired": 3,
  "pefBest": 840,
  "pct": 226.9,
  "zone": "Zona Hijau",
  "deviceZone": "Zona Hijau",
  "deviceZoneKey": "hijau"
}
```

`zone` adalah klasifikasi relatif terhadap target (klinis), sedangkan `deviceZone` /
`deviceZoneKey` adalah zona dari `status` yang dikirim alat (menyamakan dengan LED).

| Method | Endpoint | Fungsi |
|---|---|---|
| GET | `/api/health` | Status DB, AI, konfigurasi sesi |
| POST | `/api/sessions` | Buat pasien + sesi baru; body opsional `clinical: {...}` (lihat bagian spirometri klinis) |
| GET | `/api/session/active` | Sesi aktif (untuk alat/simulator) |
| GET | `/api/session/:id/state` | State lengkap (dipolling dashboard) |
| POST | `/api/data` | Ingest data dari ESP8266 |
| POST | `/api/ai/test` | Tes koneksi API key AI |
| POST | `/api/session/:id/phase` | Set fase tiupan `pre`/`post` untuk uji bronkodilator alat |
| POST | `/api/session/:id/diagnose` | Jalankan ulang diagnosa |
| POST | `/api/session/:id/reset` | Hapus tiupan & diagnosa sesi |
| POST | `/api/session/:id/complete` | Tutup sesi |
| GET | `/api/sessions` | Daftar sesi terakhir |
| POST | `/api/simulate` | Simulasi tiupan (matikan di produksi) |

---

## Skema Database

```sql
patients  (id, name, age, gender ENUM('L','P'), height_cm, weight_kg, created_at)
sessions  (id, patient_id, device_id, target_pef, pef_best, pct_predicted, zone,
           attempt_count, status, diagnosis_status, diagnosis_error, clinical_json JSON,
           blow_phase, created_at, completed_at)
test_logs (id, session_id, patient_id, device_id, pressure, zone_status, attempt_no,
           fvc, fev1, fev1_fvc_ratio, duration_ms, curve_json LONGTEXT, phase, created_at)
diagnoses (id, session_id, patient_id, provider, model, severity, summary, payload JSON, latency_ms, created_at)
accounts  (id, username UNIQUE, password_hash, salt, name, age, gender, height_cm,
           weight_kg, patient_id, session_token, token_expires_at, created_at)
```

`diagnosis_status`: `idle` → `pending` → `ready` | `error`.

Kolom `blow_phase`, `fvc`, `fev1`, `fev1_fvc_ratio`, `duration_ms`, `curve_json`,
dan `phase` ditambahkan otomatis lewat migrasi saat server start, sehingga
database produksi lama tetap terbaca.

---

## Deploy ke Vercel

Repo sudah terhubung ke Vercel, jadi setiap `git push` ke `main` otomatis deploy.
**Tapi environment variable wajib diisi dulu** di
*Project → Settings → Environment Variables*, lalu **Redeploy**.

| Variable | Wajib | Nilai |
|---|---|---|
| `DB_DRIVER` | ya | `mysql` — jangan `memory`, karena serverless tidak menyimpan state antar request |
| `DB_HOST` | ya | host Aiven, mis. `xxx.aivencloud.com` |
| `DB_PORT` | ya | `11614` |
| `DB_USER` | ya | `avnadmin` |
| `DB_PASSWORD` | ya | password Aiven |
| `DB_NAME` | ya | `defaultdb` |
| `AI_PROVIDER` | ya | `glm-intl` |
| `ZAI_API_KEY` | ya | API key dari <https://z.ai/manage-apikey/apikey-list> |
| `AI_MODEL` | tidak | `glm-4.5-flash` (default) |
| `AI_FALLBACKS` | tidak | `minimax-nim,gemini` (default) — urutan cadangan |
| `NVIDIA_API_KEY` | tidak | key gratis `nvapi-...` dari <https://build.nvidia.com> untuk MiniMax M3.1 Flash |
| `GEMINI_API_KEY` | tidak | key free tier dari <https://aistudio.google.com/apikey> |
| `TOKENATOR_API_KEY` | tidak | alternatif MiniMax gratis dari <https://tokenator.top> |
| `AI_FALLBACK_TIMEOUT_MS` | tidak | `30000` lokal; otomatis `15000` di Vercel (primary `25000`) |
| `ATTEMPTS_REQUIRED` | tidak | `3` |
| `ALLOW_SIMULATE` | tidak | `false` untuk publik |

Jangan pernah menaruh `.env` di repo — Vercel membaca dari Environment Variables.

**Catatan arsitektur serverless:**
- `server.js` mengekspor `app` tanpa `listen` saat `VERCEL=1`.
- Inisialisasi database memakai middleware `ensureDb()` yang didaftarkan
  **sebelum** route, karena di serverless tidak ada fase bootstrap.
  (Versi sebelumnya mendaftarkannya setelah route sehingga muncul
  `Cannot read properties of undefined (reading 'query')`.)
- Socket.io sudah dihapus; dashboard memakai polling 1,5 detik.

---

## Catatan Penting

- **Bukan alat diagnosis medis.** Firmware terbaru mengukur PEF, FVC, FEV1,
  rasio, dan kurva sekaligus; namun akurasi absolut FVC/FEV1 sangat bergantung
  pada kalibrasi sensor aliran air. Prompt AI dibatasi agar tidak menyimpulkan
  penyakit pasti dan tidak memberi resep.
- **Race condition diagnosa:** setiap tiupan baru (khususnya yang membawa
  FVC/FEV1/kurva) menaikkan `diagnosis_generation` dan membatalkan proses
  diagnosa yang masih `pending`. Hasil lama dengan generation berbeda dibuang,
  jadi laporan selalu memakai data terakhir dari alat.
- `POST /api/data` **belum punya autentikasi**. Untuk produksi, tambahkan API key per device (mis. header `X-Device-Key`) agar data tidak bisa disuntik pihak lain.
- Matikan `ALLOW_SIMULATE=false` saat deploy publik.
- Diagnosa berjalan di background, jadi pada serverless proses bisa terhenti
  setelah respons dikirim. Untuk produksi jangka panjang, pertimbangkan
  menjalankan diagnosa secara sinkron atau memakai worker/queue.
