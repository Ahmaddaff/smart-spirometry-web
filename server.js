'use strict';

const express = require('express');
const cors = require('cors');
const path = require('path');
const http = require('http');
const crypto = require('crypto');

const config = require('./src/config');
const db = require('./src/db');
const { diagnose, chatCompletion } = require('./src/ai');
const { predictPef, calibratePefFromSamples } = require('./src/spirometry');

const app = express();
app.use(cors());
app.use(express.json({ limit: '256kb' }));
app.use(express.static(path.join(__dirname, 'public')));

/**
 * Inisialisasi database bersifat lazy dan dijalankan SEKALI.
 *
 * Di Vercel (serverless) tidak ada fase bootstrap, jadi middleware ini harus
 * terdaftar SEBELUM route apa pun - kalau tidak, route bisa dieksekusi
 * sementara pool MySQL belum dibuat ("Cannot read properties of undefined").
 */
let dbReadyPromise = null;
function ensureDb() {
  if (!dbReadyPromise) dbReadyPromise = db.init();
  return dbReadyPromise;
}
app.use((req, res, next) => {
  ensureDb().then(() => next()).catch(next);
});

// ------------------------------------------------------------------
// Utilitas
// ------------------------------------------------------------------

function fail(res, status, message, extra) {
  return res.status(status).json({ error: message, ...(extra || {}) });
}

function normalizeGender(value) {
  const v = String(value || '').trim().toLowerCase();
  if (['p', 'wanita', 'perempuan', 'female', 'f'].includes(v)) return 'P';
  if (['l', 'pria', 'laki-laki', 'lakilaki', 'male', 'm'].includes(v)) return 'L';
  return null;
}

function validatePatient(body) {
  const name = String(body.name || '').trim();
  if (name.length < 2) return { error: 'Nama pasien wajib diisi (minimal 2 karakter).' };
  if (name.length > 120) return { error: 'Nama pasien maksimal 120 karakter.' };

  const age = Number(body.age);
  if (!Number.isFinite(age) || age < 1 || age > 120) {
    return { error: 'Usia harus berupa angka antara 1 sampai 120 tahun.' };
  }

  const heightCm = Number(body.heightCm ?? body.height_cm ?? body.tb);
  if (!Number.isFinite(heightCm) || heightCm < 80 || heightCm > 230) {
    return { error: 'Tinggi badan harus antara 80 sampai 230 cm.' };
  }

  let weightKg = body.weightKg ?? body.weight_kg ?? body.bb;
  weightKg = weightKg === '' || weightKg == null ? null : Number(weightKg);
  if (weightKg != null && (!Number.isFinite(weightKg) || weightKg < 10 || weightKg > 300)) {
    return { error: 'Berat badan harus antara 10 sampai 300 kg (boleh dikosongkan).' };
  }

  const gender = normalizeGender(body.gender);
  if (!gender) return { error: 'Jenis kelamin harus L (laki-laki) atau P (perempuan).' };

  return {
    patient: {
      name,
      age: Math.round(age),
      gender,
      heightCm: Math.round(heightCm),
      weightKg: weightKg == null ? null : Math.round(weightKg * 10) / 10,
    },
  };
}

/**
 * Data spirometri klinis bersifat opsional. Perangkat IoT hanya mengukur PEF,
 * jadi nilai FVC/FEV1/rasio/bronkodilator diisi petugas bila tersedia.
 * Semua angka divalidasi di sini supaya AI tidak pernah menerima nilai ngawur.
 */
function normalizeClinical(body) {
  const c = body && typeof body.clinical === 'object' && body.clinical
    ? body.clinical
    : body || {};

  const liter = (v, min, max) => {
    if (v === '' || v == null) return null;
    const n = Number(v);
    return Number.isFinite(n) && n >= min && n <= max ? Math.round(n * 1000) / 1000 : null;
  };
  const flag = (v) => v === true || v === 'true' || v === 1 || v === '1';

  const b = c.bronchodilator && typeof c.bronchodilator === 'object' ? c.bronchodilator : {};
  const bronchodilator = {
    performed: flag(b.performed),
    preFev1: liter(b.preFev1, 0.2, 10),
    postFev1: liter(b.postFev1, 0.2, 10),
    preFvc: liter(b.preFvc, 0.2, 10),
    postFvc: liter(b.postFvc, 0.2, 10),
  };

  const hasil = {
    fvc: liter(c.fvc, 0.2, 10),
    fev1: liter(c.fev1, 0.2, 10),
    fev1FvcRatio: liter(c.fev1FvcRatio, 0.1, 1.2),
    ethnicity: ['SEAsia', 'NEAsia', 'Caucasian', 'AfrAm', 'Other'].includes(c.ethnicity)
      ? c.ethnicity
      : 'SEAsia',
    acceptableBlows: c.acceptableBlows === '' || c.acceptableBlows == null
      ? 0
      : Math.min(50, Math.max(0, Math.round(Number(c.acceptableBlows) || 0))),
    volumeTimeCurve: flag(c.volumeTimeCurve),
    flowVolumeLoop: flag(c.flowVolumeLoop),
    curveNote: String(c.curveNote || '').trim().slice(0, 300),
    bronchodilator,
  };

  const adaNilai =
    hasil.fvc != null ||
    hasil.fev1 != null ||
    hasil.fev1FvcRatio != null ||
    bronchodilator.performed ||
    hasil.acceptableBlows > 0 ||
    hasil.volumeTimeCurve ||
    hasil.flowVolumeLoop ||
    Boolean(hasil.curveNote);

  return adaNilai ? hasil : null;
}

/**
 * Data spirometri yang dikirim langsung oleh firmware ESP8266.
 * Firmware mengirim { fvc, fev1, fev1_fvc_ratio, duration_ms,
 *   samples: [{ t, f, v }] } dengan t dalam ms, f dalam L/detik, v dalam L.
 * Kunci alternatif (camelCase / flow / volume) juga diterima supaya
 * simulator dan firmware revisi lama tetap kompatibel.
 *
 * Nilai 0 diperlakukan sebagai "tidak terukur", bukan FVC 0 liter.
 */
function normalizeSpirometry(body) {
  const b = body && typeof body === 'object' ? body : {};

  const angka = (v, min, max) => {
    if (v === '' || v == null) return null;
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0 || n < min || n > max) return null;
    return Math.round(n * 1000) / 1000;
  };

  const fvc = angka(b.fvc ?? b.fvcL, 0.2, 10);
  const fev1 = angka(b.fev1, 0.2, 10);
  let fev1FvcRatio = angka(
    b.fev1_fvc_ratio ??
      b.fev1FvcRatio ??
      (b.ratio != null && b.ratio !== '' ? Number(b.ratio) / 100 : null),
    0.1,
    1.2
  );
  if (fev1FvcRatio == null && fvc != null && fev1 != null) {
    fev1FvcRatio = Math.round((fev1 / fvc) * 1000) / 1000;
  }

  let durationMs = null;
  const rawDuration =
    b.duration_ms ??
    b.durationMs ??
    (b.duration != null && b.duration !== '' ? Number(b.duration) * 1000 : null);
  if (rawDuration !== '' && rawDuration != null) {
    const d = Number(rawDuration);
    if (Number.isFinite(d) && d >= 0 && d <= 60000) durationMs = Math.round(d);
  }

  const phaseValue = String(b.phase ?? 'pre').toLowerCase();
  const phase = phaseValue === 'post' || phaseValue === 'sesudah' ? 'post' : 'pre';

  let samples = null;
  if (Array.isArray(b.samples) && b.samples.length) {
    const maks = 120;
    const pakaiDetik = b.duration != null && b.duration_ms == null && b.durationMs == null;
    samples = b.samples.slice(0, maks).map((s) => {
      const tMentah = Number(s && (s.t ?? s.time));
      // Firmware mengirim t dalam detik; simulator lama mengirim dalam ms.
      const t = pakaiDetik ? tMentah * 1000 : tMentah;
      const f = Number(s && (s.f ?? s.flow));
      const v = Number(s && (s.v ?? s.volume));
      if (![t, f, v].every(Number.isFinite) || t < 0 || v < 0) return null;
      return {
        t: Math.round(t),
        f: Math.round(f * 100) / 100,
        v: Math.round(v * 1000) / 1000,
      };
    }).filter(Boolean);
    if (!samples.length) samples = null;
  }

  const ada = fvc != null || fev1 != null || Boolean(samples);
  return ada ? { fvc, fev1, fev1FvcRatio, durationMs, phase, samples } : null;
}

/** Bungkus tipis supaya endpoint memakai satu sumber kalibrasi dengan DB. */
function calibratedPressure(pressure, spirometry, body) {
  // Firmware mengirim PEF final dari alat. Jangan hitung ulang dari puncak
  // kurva dengan gain empiris yang berbeda dengan perhitungan di alat.
  const dariFirmware =
    body && body.duration != null && body.duration_ms == null && body.durationMs == null;
  if (dariFirmware) return Number(pressure);
  return calibratePefFromSamples(pressure, spirometry && spirometry.samples);
}

// ------------------------------------------------------------------
// Diagnosa otomatis
// ------------------------------------------------------------------

/**
 * Bangun data klinis dari tiupan yang dikirim firmware.
 *
 * Aturan ATS/ERS: FVC terbesar dan FEV1 terbesar diambil dari manuver
 * yang berbeda bila memang berbeda; rasio dihitung dari kedua nilai itu.
 * Kurva dianggap ada bila minimal 3 tiupan mengirim sampel.
 * Fase "post" hanya ada bila petugas/alat menandai tiupan sesudah
 * bronkodilator — reversibilitas tidak bisa ditebak dari urutan biasa.
 */
function deviceClinicalFromAttempts(state) {
  const attempts = (state && state.attempts) || [];
  const valid = attempts.filter(
    (a) => Number(a.fvc) > 0 && Number(a.fev1) > 0
  );
  if (!valid.length) return null;

  const terbaik = (field, arr) => arr.reduce((best, a) => (a[field] > best[field] ? a : best), arr[0]);
  const bestFvc = terbaik('fvc', valid);
  const bestFev1 = terbaik('fev1', valid);
  // Rasio WAJIB dihitung ulang dari FVC terbaik dan FEV1 terbaik.
  // Memakai fev1_fvc_ratio dari salah satu tiupan itu SALAH bila FVC dan
  // FEV1 berasal dari tiupan berbeda: tiupan pendek bisa punya rasio 1,00
  // walaupun FEV1 sesungguhnya jauh di bawah FVC terbaik pasien.
  const ratio = Math.round((bestFev1.fev1 / bestFvc.fvc) * 1000) / 1000;

  const berkurva = valid.filter((a) => Array.isArray(a.samples) && a.samples.length >= 2);
  const layak = valid.filter((a) => Number(a.durationMs) >= 1000);
  const pre = valid.filter((a) => a.phase !== 'post');
  const post = valid.filter((a) => a.phase === 'post');

  // Sensor air punya inersia: turbin baru berputar stabil setelah sekitar
  // 1-2 detik, sehingga volume pada detik pertama kecil secara artifisial.
  // Bila kurva masih naik di akhir manuver, rasio FEV1/FVC tidak valid untuk
  // klasifikasi pola. Tandai supaya AI dilarang menyimpulkan penyakit berat.
  const kurvaTerbaik = berkurva.reduce(
    (best, a) => (!best || a.samples.length > best.samples.length ? a : best),
    null
  );
  let rasioTidakValid = false;
  let keteranganKurva = '';
  if (kurvaTerbaik) {
    const s = kurvaTerbaik.samples;
    const akhir = s[s.length - 1].v;
    const sebelum = s[Math.max(0, s.length - 5)].v;
    const masihNaik = akhir > 0 && (akhir - sebelum) / akhir > 0.05;
    const durasiPanjang = Number(kurvaTerbaik.durationMs) >= 4000;
    rasioTidakValid = masihNaik || durasiPanjang;
    if (rasioTidakValid) {
      keteranganKurva =
        ' Kurva volume-waktu belum mencapai plateau (masih naik di akhir tiupan / durasi >4 detik). ' +
        'Pada sensor aliran air ini, FEV1 detik pertama tidak dapat dipakai untuk menilai pola obstruktif/restriktif.';
    }
  }

  const bronchodilator = { performed: false };
  if (post.length && pre.length) {
    bronchodilator.performed = true;
    bronchodilator.preFev1 = terbaik('fev1', pre).fev1;
    bronchodilator.postFev1 = terbaik('fev1', post).fev1;
    const preFvc = pre.filter((a) => Number(a.fvc) > 0);
    const postFvc = post.filter((a) => Number(a.fvc) > 0);
    if (preFvc.length && postFvc.length) {
      bronchodilator.preFvc = terbaik('fvc', preFvc).fvc;
      bronchodilator.postFvc = terbaik('fvc', postFvc).fvc;
    }
  }

  return {
    fvc: bestFvc.fvc,
    fev1: bestFev1.fev1,
    fev1FvcRatio: ratio,
    ethnicity: 'SEAsia',
    acceptableBlows: layak.length,
    volumeTimeCurve: berkurva.length >= 3,
    flowVolumeLoop: berkurva.length >= 3,
    curveNote: berkurva.length
      ? `${berkurva.length} tiupan alat mengirim kurva (total ${berkurva.reduce((n, a) => n + a.samples.length, 0)} titik). Angka volume bergantung kalibrasi sensor alat.${keteranganKurva}`
      : `Perangkat mengirim angka FVC/FEV1 tanpa sampel kurva.${keteranganKurva}`,
    rasioTidakValid,
    bronchodilator,
    source: 'device',
  };
}

/** Data alat mengalahkan input manual; uji bronkodilator manual dipertahankan bila alat tidak menandai fase post. */
function gabungkanKlinis(manual, device) {
  if (!device) return manual || null;
  const hasil = manual ? { ...manual } : {};
  Object.assign(hasil, {
    fvc: device.fvc,
    fev1: device.fev1,
    fev1FvcRatio: device.fev1FvcRatio,
    ethnicity: device.ethnicity || hasil.ethnicity || 'SEAsia',
    acceptableBlows: device.acceptableBlows,
    volumeTimeCurve: device.volumeTimeCurve,
    flowVolumeLoop: device.flowVolumeLoop,
    curveNote: device.curveNote,
    rasioTidakValid: device.rasioTidakValid === true,
    source: 'device',
  });
  hasil.bronchodilator = device.bronchodilator.performed
    ? device.bronchodilator
    : (hasil.bronchodilator || device.bronchodilator);
  return hasil;
}

async function runDiagnosis(sessionId) {
  const claimed = await db.claimDiagnosis(sessionId);
  if (!claimed) return null;
  const generation = claimed.generation;

  try {
    const state = await db.getSessionState(sessionId);
    if (!state) throw new Error('Sesi tidak ditemukan');

    const clinical = gabungkanKlinis(
      state.session.clinical,
      deviceClinicalFromAttempts(state)
    );
    const result = await diagnose({
      patient: state.session.patient,
      session: clinical ? { ...state.session, clinical } : state.session,
      attempts: state.attempts,
    });

    const tersimpan = await db.saveDiagnosis(sessionId, result, generation);
    if (!tersimpan) {
      console.log(`[AI] sesi #${sessionId} generation ${generation} usang; hasil dibuang.`);
      return null;
    }
    console.log(
      `[AI] sesi #${sessionId} -> ${result.severity} (${result.mode}/${result.provider}, ${result.latencyMs} ms)`
    );
    return result;
  } catch (err) {
    console.error(`[AI] sesi #${sessionId} error:`, err.message);
    await db.setDiagnosisStatus(sessionId, 'error', err.message, generation);
    return null;
  }
}

/**
 * Setelah setiap sample masuk, cek apakah jumlah tiupan sudah memenuhi ambang.
 * Diagnosa dijalankan di latar belakang supaya respons ingest tetap cepat.
 */
function maybeTriggerDiagnosis(sessionId, attemptCount) {
  if (attemptCount < config.session.attemptsRequired) return;
  setImmediate(() => {
    runDiagnosis(sessionId).catch((err) => console.error('[AI] trigger gagal:', err.message));
  });
}

/** State sesi + status perangkat untuk dipakai dashboard. */
async function stateWithDevice(sessionId) {
  const state = await db.getSessionState(sessionId);
  if (!state) return null;
  const device = await db.getDeviceStatus(
    state.session.deviceId,
    config.device.onlineWindowMs
  );
  return { ...state, device, attemptsRequired: config.session.attemptsRequired };
}

/* ───────────────── Akun pasien (username + password) ───────────────── */

const TOKEN_AGE_MS = 7 * 24 * 60 * 60 * 1000;

function hashPassword(password, salt) {
  return crypto.scryptSync(String(password), salt, 64).toString('hex');
}

function passwordCocok(password, row) {
  const tersimpan = Buffer.from(row.password_hash, 'hex');
  const dicoba = crypto.scryptSync(String(password), row.salt, tersimpan.length || 64);
  return tersimpan.length === dicoba.length && crypto.timingSafeEqual(tersimpan, dicoba);
}

function amanAkun(row) {
  if (!row) return null;
  return {
    id: row.id,
    username: row.username,
    name: row.name,
    age: row.age,
    gender: row.gender,
    heightCm: row.height_cm ?? row.heightCm,
    weightKg: row.weight_kg ?? row.weightKg ?? null,
    patientId: row.patient_id ?? row.patientId ?? null,
  };
}

function tokenDariPermintaan(req) {
  const header = String(req.headers.authorization || '');
  if (header.startsWith('Bearer ')) return header.slice(7).trim();
  return String(req.query.token || req.body?.token || '').trim();
}

async function keluarkanToken(account) {
  const token = crypto.randomBytes(32).toString('hex');
  const expired = new Date(Date.now() + TOKEN_AGE_MS);
  await db.setAccountToken(account.id, token, expired);
  return { token, expiresAt: expired.toISOString() };
}

// ------------------------------------------------------------------
// Endpoint
// ------------------------------------------------------------------

app.post('/api/accounts', async (req, res) => {
  const username = String(req.body.username || '').trim().toLowerCase();
  if (!/^[a-z0-9._-]{3,30}$/.test(username)) {
    return fail(res, 400, 'Username harus 3-30 karakter (huruf, angka, titik, underscore, strip).');
  }
  const password = String(req.body.password || '');
  if (password.length < 6 || password.length > 128) {
    return fail(res, 400, 'Password harus 6-128 karakter.');
  }
  const { patient, error } = validatePatient(req.body);
  if (error) return fail(res, 400, error);

  try {
    const salt = crypto.randomBytes(16).toString('hex');
    const account = await db.createAccount({
      username,
      passwordHash: hashPassword(password, salt),
      salt,
      name: patient.name,
      age: patient.age,
      gender: patient.gender,
      heightCm: patient.heightCm,
      weightKg: patient.weightKg,
    });
    if (!account) return fail(res, 409, 'Username sudah dipakai. Pilih username lain.');
    const auth = await keluarkanToken(account);
    res.status(201).json({ account: amanAkun(account), ...auth });
  } catch (err) {
    console.error('POST /api/accounts:', err.message);
    fail(res, 500, err.message);
  }
});

app.post('/api/accounts/login', async (req, res) => {
  const username = String(req.body.username || '').trim().toLowerCase();
  const password = String(req.body.password || '');
  if (!username || !password) return fail(res, 400, 'Username dan password wajib diisi.');

  try {
    const row = await db.findAccountByUsername(username);
    if (!row || !passwordCocok(password, row)) {
      return fail(res, 401, 'Username atau password salah.');
    }
    const auth = await keluarkanToken(row);
    res.json({ account: amanAkun(row), ...auth });
  } catch (err) {
    console.error('POST /api/accounts/login:', err.message);
    fail(res, 500, err.message);
  }
});

app.get('/api/accounts/me', async (req, res) => {
  try {
    const row = await db.findAccountByToken(tokenDariPermintaan(req));
    if (!row) return fail(res, 401, 'Sesi akun tidak valid atau sudah kedaluwarsa.');
    res.json({ account: amanAkun(row) });
  } catch (err) {
    fail(res, 500, err.message);
  }
});

app.post('/api/accounts/logout', async (req, res) => {
  try {
    await db.clearAccountToken(tokenDariPermintaan(req));
    res.json({ message: 'Berhasil keluar.' });
  } catch (err) {
    fail(res, 500, err.message);
  }
});


app.get('/api/health', async (req, res) => {
  const dbHealth = await db.health();
  res.json({
    ok: dbHealth.ok,
    db: dbHealth,
    ai: {
      enabled: config.ai.enabled,
      provider: config.ai.provider,
      label: config.ai.label,
      model: config.ai.model,
      keySource: config.ai.keyFrom,
      fallbacks: config.aiFallbacks.map((p) => ({
        provider: p.provider,
        label: p.label,
        model: p.model,
        keySource: p.keyFrom,
      })),
    },
    session: config.session,
    device: { onlineWindowMs: config.device.onlineWindowMs },
    allowSimulate: config.allowSimulate,
  });
});

/**
 * Heartbeat dari ESP8266 / perangkat keras.
 * Kirim POST ini tiap 5-10 detik saat alat menyala supaya indikator ON.
 * Setiap POST /api/data juga otomatis dihitung sebagai heartbeat.
 *
 * Untuk mematikan indikator, kirim { offline: true }. Ini menulis
 * timestamp heartbeat yang sudah kedaluwarsa sehingga getDeviceStatus()
 * langsung melaporkan OFF tanpa mengubah jendela online global.
 * Hardware lama yang tidak mengirim field ini tetap berperilaku sama.
 */
app.post('/api/device/heartbeat', async (req, res) => {
  const deviceId = String(
    req.body.deviceId || req.body.device_id || 'SPIRO-01'
  ).trim().slice(0, 50);
  if (!deviceId) return fail(res, 400, 'device_id wajib diisi.');

  const offline = req.body.offline === true || req.body.status === 'off';
  const timestamp = offline
    ? Date.now() - config.device.onlineWindowMs - 1000
    : Date.now();

  try {
    const status = await db.touchDevice(deviceId, timestamp);
    res.json({
      ok: true,
      ...status,
      online: !offline,
      onlineWindowMs: config.device.onlineWindowMs,
    });
  } catch (err) {
    console.error('POST /api/device/heartbeat:', err.message);
    fail(res, 500, err.message);
  }
});

app.get('/api/device/status', async (req, res) => {
  const deviceId = String(
    req.query.device_id || req.query.deviceId || 'SPIRO-01'
  ).trim().slice(0, 50);
  try {
    res.json({
      deviceId,
      ...(await db.getDeviceStatus(deviceId, config.device.onlineWindowMs)),
    });
  } catch (err) {
    fail(res, 500, err.message);
  }
});

// Buat pasien + sesi pengujian baru
app.post('/api/sessions', async (req, res) => {
  const { patient, error } = validatePatient(req.body);
  if (error) return fail(res, 400, error);

  try {
    const deviceId = String(req.body.deviceId || req.body.device_id || 'SPIRO-01').slice(0, 50);
    const targetPef = predictPef(patient);

    const clinical = normalizeClinical(req.body);
    const sessionId = await db.createSession({ patient, deviceId, targetPef, clinical });

    console.log(
      `[SESI] #${sessionId} dibuat untuk ${patient.name} (target ${targetPef} L/min, ${deviceId})`
    );
    res.status(201).json(await stateWithDevice(sessionId));
  } catch (err) {
    console.error('POST /api/sessions:', err);
    fail(res, 500, err.message);
  }
});

// Sesi yang masih aktif (dipakai alat & simulator).
// Tanpa device_id, dashboard bisa mengadopsi sesi perangkat lain yang lebih
// baru (mis. sesi uji) sehingga data alat tidak pernah tampil. Default ke
// perangkat utama supaya dashboard dan firmware memilih sesi yang sama.
app.get('/api/session/active', async (req, res) => {
  try {
    const deviceId = String(req.query.device_id || req.query.deviceId || 'SPIRO-01');
    const row = await db.getActiveSession(deviceId);
    if (!row) return fail(res, 404, 'Tidak ada sesi aktif.');
    res.json(await stateWithDevice(row.id));
  } catch (err) {
    fail(res, 500, err.message);
  }
});

/**
 * Apakah sesi ini masih butuh diagnosa?
 * Status 'error' sengaja tidak diulang otomatis agar tidak menembak AI
 * berulang kali; pengguna bisa memakai tombol "Analisa Ulang".
 */
function needsDiagnosis(state) {
  if (!state || !state.session) return false;
  if (state.attempts.length < config.session.attemptsRequired) return false;
  const status = state.session.diagnosisStatus;
  return status !== 'ready' && status !== 'error';
}

// Status lengkap satu sesi (dipolling dashboard)
app.get('/api/session/:id/state', async (req, res) => {
  try {
    const state = await db.getSessionState(req.params.id);
    if (!state) return fail(res, 404, 'Sesi tidak ditemukan.');

    // Di serverless, pekerjaan yang dijalankan setelah respons bisa terpotong.
    // Karena itu diagnosa juga dipastikan berjalan di request polling ini.
    if (needsDiagnosis(state)) {
      await runDiagnosis(req.params.id);
    }

    res.json(await stateWithDevice(req.params.id));
  } catch (err) {
    fail(res, 500, err.message);
  }
});

// Ingest data dari ESP8266
app.post('/api/data', async (req, res) => {
  const pressureMentah = Number(req.body.pressure);
  if (!Number.isFinite(pressureMentah) || pressureMentah < 0 || pressureMentah > 2000) {
    return fail(res, 400, 'Nilai pressure tidak valid (0-2000 L/min).');
  }

  try {
    let sessionId = Number(req.body.session_id || req.body.sessionId);
    const deviceId = String(req.body.device_id || 'SPIRO-01').slice(0, 50);
    await db.touchDevice(deviceId);

    if (!sessionId) {
      const active = await db.getActiveSession(deviceId);
      if (!active) {
        return fail(res, 409, 'Belum ada sesi aktif. Buat sesi pasien terlebih dahulu.');
      }
      sessionId = active.id;
    }

    const deviceZone = req.body.status || req.body.zone || null;
    const spirometry = normalizeSpirometry(req.body);
    const pressure = calibratedPressure(pressureMentah, spirometry, req.body);
    if (spirometry && req.body.phase == null && req.body.fase == null) {
      // Alat tidak punya tombol fase; phase diambil dari pilihan di dashboard.
      const sesi = await db.getSessionRow(sessionId);
      if (sesi) spirometry.phase = sesi.blow_phase === 'post' ? 'post' : 'pre';
    }

    const result = await db.addSample({
      sessionId,
      deviceId,
      pressure,
      deviceZone,
      spirometry,
      gapSeconds: config.session.attemptGapSeconds,
      // Firmware hanya mengirim payload lengkap (beserta status zona) satu
      // kali per tiupan yang sudah selesai. Payload seperti ini selalu
      // dihitung sebagai tiupan baru agar grafik sesuai jumlah tiupan nyata.
      forceNewAttempt: Boolean(deviceZone),
    });

    // Setiap tiupan baru (terutama yang membawa FVC/FEV1/kurva) membatalkan
    // diagnosa yang sedang berjalan. Tanpa ini, hasil lama bisa menimpa data
    // klinis yang masuk belakangan, misalnya tiupan keempat dari alat nyata.
    if (spirometry || result.attemptCount >= config.session.attemptsRequired) {
      await db.invalidateDiagnosis(sessionId);
    }

    maybeTriggerDiagnosis(sessionId, result.attemptCount);

    res.json({
      message: 'Data tersimpan.',
      sessionId,
      attemptNo: result.attemptNo,
      attemptCount: result.attemptCount,
      attemptsRequired: config.session.attemptsRequired,
      pefBest: result.pefBest,
      pct: result.pct,
      // `zone` = klasifikasi relatif terhadap target prediksi (klinis).
      zone: result.zone,
      // `deviceZone` = zona absolut sesuai LED alat (500 / 800 L/min).
      deviceZone: result.deviceZone || null,
      deviceZoneKey: result.deviceZoneKey || null,
      spirometry: spirometry
        ? {
            fvc: spirometry.fvc,
            fev1: spirometry.fev1,
            fev1FvcRatio: spirometry.fev1FvcRatio,
            durationMs: spirometry.durationMs,
            sampleCount: spirometry.samples ? spirometry.samples.length : 0,
            phase: spirometry.phase,
          }
        : null,
    });
  } catch (err) {
    console.error('POST /api/data:', err.message);
    fail(res, 500, err.message);
  }
});

/**
 * Tandai fase tiupan berikutnya: sebelum (pre) atau sesudah (post)
 * bronkodilator. Fase ini dipakai saat menghitung uji reversibilitas
 * dari data alat, sehingga tidak perlu mengisi FEV1 manual.
 */
app.post('/api/session/:id/phase', async (req, res) => {
  const phase = String(req.body.phase || req.body.fase || '').toLowerCase();
  if (!['pre', 'post', 'sebelum', 'sesudah'].includes(phase)) {
    return fail(res, 400, 'phase harus pre atau post.');
  }
  try {
    const row = await db.setBlowPhase(
      req.params.id,
      phase === 'post' || phase === 'sesudah' ? 'post' : 'pre'
    );
    if (!row) return fail(res, 404, 'Sesi tidak ditemukan.');
    res.json(await stateWithDevice(req.params.id));
  } catch (err) {
    fail(res, 500, err.message);
  }
});

// Jalankan / ulangi diagnosa manual
app.post('/api/session/:id/diagnose', async (req, res) => {
  try {
    const state = await db.getSessionState(req.params.id);
    if (!state) return fail(res, 404, 'Sesi tidak ditemukan.');
    if (!state.attempts.length) return fail(res, 400, 'Belum ada data tiupan.');

    // Analisa ulang manual harus memenangkan proses lama yang masih pending.
    await db.invalidateDiagnosis(req.params.id);
    const result = await runDiagnosis(req.params.id);
    if (!result) return fail(res, 502, 'Diagnosa gagal dijalankan.');

    res.json(await stateWithDevice(req.params.id));
  } catch (err) {
    fail(res, 500, err.message);
  }
});

app.post('/api/session/:id/complete', async (req, res) => {
  try {
    const row = await db.completeSession(req.params.id);
    if (!row) return fail(res, 404, 'Sesi tidak ditemukan.');
    res.json(await stateWithDevice(req.params.id));
  } catch (err) {
    fail(res, 500, err.message);
  }
});

app.post('/api/session/:id/reset', async (req, res) => {
  try {
    const row = await db.resetSession(req.params.id);
    if (!row) return fail(res, 404, 'Sesi tidak ditemukan.');
    res.json(await stateWithDevice(req.params.id));
  } catch (err) {
    fail(res, 500, err.message);
  }
});

app.get('/api/sessions', async (req, res) => {
  try {
    res.json(await db.listSessions(Number(req.query.limit) || 20));
  } catch (err) {
    fail(res, 500, err.message);
  }
});

/**
 * Simulasi tiupan tanpa alat fisik - untuk demo & pengujian.
 * Body: { sessionId?, blows?: [number] }
 */
app.post('/api/simulate', async (req, res) => {
  if (!config.allowSimulate) return fail(res, 403, 'Simulasi dinonaktifkan (ALLOW_SIMULATE=false).');

  try {
    let sessionId = Number(req.body.sessionId || req.body.session_id);
    if (!sessionId) {
      const active = await db.getActiveSession();
      if (!active) return fail(res, 409, 'Belum ada sesi aktif.');
      sessionId = active.id;
    }

    const state = await db.getSessionState(sessionId);
    if (!state) return fail(res, 404, 'Sesi tidak ditemukan.');

    const target = state.session.targetPef || 500;
    const defaults = [
      Math.round(target * 0.78),
      Math.round(target * 0.86),
      Math.round(target * 0.92),
    ];
    const blows =
      Array.isArray(req.body.blows) && req.body.blows.length
        ? req.body.blows.map(Number).filter((n) => Number.isFinite(n) && n >= 0)
        : defaults;

    // Simulasi bisa membawa spirometri per tiupan:
    // { blows: [..], spirometry: [{ fvc, fev1, samples }, ...] }
    const spiroList = Array.isArray(req.body.spirometry) ? req.body.spirometry : null;

    let last = null;
    for (let i = 0; i < blows.length; i += 1) {
      const spirometry = normalizeSpirometry(spiroList ? spiroList[i] || {} : req.body);
      last = await db.addSample({
        sessionId,
        deviceId: state.session.deviceId,
        pressure: calibratedPressure(blows[i], spirometry),
        deviceZone: null,
        spirometry,
        gapSeconds: config.session.attemptGapSeconds,
        forceNewAttempt: true,
      });
    }

    // Sama seperti /api/data: tiupan simulasi baru membatalkan diagnosa lama
    // atau yang masih berjalan supaya laporan memakai data terakhir.
    await db.invalidateDiagnosis(sessionId);

    maybeTriggerDiagnosis(sessionId, last ? last.attemptCount : 0);

    res.json(await stateWithDevice(sessionId));
  } catch (err) {
    console.error('POST /api/simulate:', err.message);
    fail(res, 500, err.message);
  }
});

// Tes koneksi AI - memastikan API key & model benar tanpa perlu buat sesi
app.post('/api/ai/test', async (req, res) => {
  const candidates = [config.ai, ...config.aiFallbacks].filter((p) => p && p.enabled);
  if (!candidates.length) {
    return fail(res, 400, 'API key AI belum dikonfigurasi. Isi .env lalu restart server.', {
      hint: {
        provider: config.ai.provider,
        expectedEnv: 'AI_PROVIDER=glm-intl + ZAI_API_KEY=xxxx',
      },
    });
  }

  const startedAt = Date.now();
  const results = [];

  for (const provider of candidates) {
    try {
      const { content } = await chatCompletion({
        messages: [{ role: 'user', content: 'Balas hanya dengan satu kata: OK' }],
        // Tes diagnostics sengaja memakai jatah sendiri. Jangan memakai
        // provider.timeoutMs produksi (cadangan hanya 6 detik) karena itu
        // akan selalu terlihat "aborted" walau provider sebenarnya sehat.
        timeoutMs: provider === config.ai ? Math.min(provider.timeoutMs, 45000) : 15000,
        providerConfig: provider,
      });
      results.push({
        ok: true,
        provider: provider.provider,
        label: provider.label,
        model: provider.model,
        latencyMs: Date.now() - startedAt,
        reply: String(content).trim().slice(0, 120),
      });
    } catch (err) {
      results.push({
        ok: false,
        provider: provider.provider,
        label: provider.label,
        model: provider.model,
        error: err.message,
      });
    }
  }

  const firstOk = results.find((r) => r.ok);
  if (!firstOk) {
    return fail(res, 502, 'Semua provider AI gagal.', {
      results,
      provider: config.ai.provider,
      model: config.ai.model,
      baseUrl: config.ai.baseUrl,
    });
  }

  res.json({
    ok: true,
    provider: firstOk.provider,
    model: firstOk.model,
    latencyMs: firstOk.latencyMs,
    reply: firstOk.reply,
    results,
  });
});

// Halaman uji lama sudah dihapus. Kembalikan 404 supaya URL /demo tidak
// jatuh ke SPA fallback dan menampilkan dashboard seolah-olah masih ada.
app.get('/demo', (req, res) => {
  res.status(404).type('text/plain').send('Halaman tidak ditemukan.');
});

// SPA fallback (sintaks wildcard Express 4)
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Penanganan error terpusat: selalu balas JSON, jangan HTML stack trace
app.use((err, req, res, next) => {
  console.error('[ERROR]', req.method, req.originalUrl, '->', err.message);
  if (res.headersSent) return next(err);
  res.status(500).json({
    error: err.message || 'Kesalahan pada server',
    path: req.originalUrl,
  });
});

// ------------------------------------------------------------------
// Bootstrap
// ------------------------------------------------------------------

async function bootstrap() {
  const info = await ensureDb();
  console.log(`🗄️  Database driver : ${info.driver}`);
  console.log(
    `🤖 AI              : ${
      config.ai.enabled
        ? `${config.ai.label} / ${config.ai.model}`
        : 'rule-based (API key belum diisi)'
    }`
  );
  console.log(
    `🔁 AI cadangan      : ${
      config.aiFallbacks.length
        ? config.aiFallbacks.map((p) => `${p.provider}/${p.model}`).join(' -> ')
        : 'tidak ada (langsung ke rule-based bila utama gagal)'
    }`
  );
  console.log(`🎯 Tiupan minimum   : ${config.session.attemptsRequired}`);

  if (config.isVercel) return;

  const server = http.createServer(app);
  server.listen(config.port, () => {
    console.log(`🚀 Server berjalan di http://localhost:${config.port}`);
    console.log(`   Dashboard : http://localhost:${config.port}`);
    console.log(`   Health    : http://localhost:${config.port}/api/health`);
  });

  const shutdown = () => {
    console.log('\n⏹️  Mematikan server...');
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (config.isVercel) {
  // Di Vercel, serverless function cukup mengekspor app.
  // Inisialisasi database sudah ditangani middleware ensureDb() di atas.
  module.exports = app;
} else {
  bootstrap().catch((err) => {
    console.error('❌ Gagal start server:', err.message);
    process.exit(1);
  });
}
