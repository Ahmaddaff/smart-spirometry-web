'use strict';

/**
 * Driver database IN-MEMORY.
 * Dipakai untuk uji coba lokal tanpa perlu setup MySQL/Aiven.
 * Data hilang saat proses server berhenti.
 *
 * Antarmuka (interface) driver sengaja dibuat sama persis dengan driver MySQL
 * supaya server.js tidak peduli driver mana yang aktif.
 */

const {
  percentOfPredicted,
  zoneFromPercent,
  resolveDeviceZone,
  calibratePefFromSamples,
} = require('../spirometry');

// Ambang heuristik untuk memisahkan satu tiupan dari tiupan berikutnya
const BLOW_BASELINE = 100; // L/min - di bawah ini dianggap sudah berhenti meniup
const BLOW_MIN_PEAK = 150; // L/min - puncak minimal agar tiupan dianggap valid

const store = {
  patients: [],
  sessions: [],
  logs: [],
  diagnoses: [],
  accounts: [],
  heartbeats: new Map(),
  seq: { patient: 0, session: 0, log: 0, diagnosis: 0, account: 0 },
};

function nextId(kind) {
  store.seq[kind] += 1;
  return store.seq[kind];
}

function clone(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

async function init() {
  return { driver: 'memory' };
}

async function health() {
  return { ok: true, driver: 'memory' };
}

async function touchDevice(deviceId, at = Date.now()) {
  const id = String(deviceId || '').trim().slice(0, 50);
  if (!id) return null;
  store.heartbeats.set(id, at);
  return { deviceId: id, lastSeenAt: at };
}

async function getDeviceStatus(deviceId, maxAgeMs = 20000) {
  const id = String(deviceId || '').trim().slice(0, 50);
  if (!id) return { online: false, lastSeenAt: null };
  const lastSeenAt = store.heartbeats.get(id) || null;
  return {
    online: lastSeenAt != null && Date.now() - lastSeenAt <= maxAgeMs,
    lastSeenAt,
  };
}

function publicAccount(row) {
  if (!row) return null;
  return {
    id: row.id,
    username: row.username,
    name: row.name,
    age: row.age,
    gender: row.gender,
    heightCm: row.height_cm,
    weightKg: row.weight_kg ?? null,
    patientId: row.patient_id ?? null,
  };
}

async function findAccountByUsername(username) {
  return store.accounts.find((a) => a.username === username) || null;
}

async function findAccountByToken(token) {
  if (!token) return null;
  return store.accounts.find(
    (a) => a.session_token === token && a.token_expires_at > Date.now()
  ) || null;
}

async function createAccount({ username, passwordHash, salt, name, age, gender, heightCm, weightKg }) {
  if (store.accounts.some((a) => a.username === username)) return null;

  const patientRow = {
    id: nextId('patient'),
    name, age, gender,
    height_cm: heightCm,
    weight_kg: weightKg || null,
    created_at: new Date(),
  };
  store.patients.push(patientRow);

  const row = {
    id: nextId('account'),
    username,
    password_hash: passwordHash,
    salt,
    name, age, gender,
    height_cm: heightCm,
    weight_kg: weightKg || null,
    patient_id: patientRow.id,
    session_token: null,
    token_expires_at: 0,
    created_at: new Date(),
  };
  store.accounts.push(row);
  return publicAccount(row);
}

async function setAccountToken(id, token, expiresAt) {
  const row = store.accounts.find((a) => a.id === id);
  if (!row) return false;
  row.session_token = token;
  row.token_expires_at = expiresAt instanceof Date ? expiresAt.getTime() : Number(expiresAt);
  return true;
}

async function clearAccountToken(token) {
  const row = store.accounts.find((a) => a.session_token === token);
  if (!row) return false;
  row.session_token = null;
  row.token_expires_at = 0;
  return true;
}

async function createSession({ patient, deviceId, targetPef, clinical }) {
  const now = new Date();
  const patientRow = {
    id: nextId('patient'),
    name: patient.name,
    age: patient.age,
    gender: patient.gender,
    height_cm: patient.heightCm,
    weight_kg: patient.weightKg,
    created_at: now,
  };
  store.patients.push(patientRow);

  const sessionRow = {
    id: nextId('session'),
    patient_id: patientRow.id,
    device_id: deviceId,
    target_pef: targetPef,
    pef_best: 0,
    pct_predicted: 0,
    zone: 'Menunggu',
    attempt_count: 0,
    status: 'active',
    diagnosis_status: 'idle',
    diagnosis_error: null,
    diagnosis_started_at: null,
    diagnosis_generation: 0,
    blow_phase: 'pre',
    // Spirometri klinis opsional (diisi petugas; alat hanya mengukur PEF).
    clinical: clinical ? clone(clinical) : null,
    created_at: now,
    completed_at: null,
  };
  store.sessions.push(sessionRow);

  return sessionRow.id;
}

function findSession(id) {
  return store.sessions.find((s) => s.id === Number(id)) || null;
}

async function getSessionRow(id) {
  return clone(findSession(id));
}

async function getActiveSession(deviceId) {
  const active = store.sessions.filter((s) => s.status === 'active');
  if (!active.length) return null;
  const byDevice = deviceId
    ? active.filter((s) => s.device_id === deviceId).sort((a, b) => b.id - a.id)[0]
    : null;
  return clone(byDevice || active.sort((a, b) => b.id - a.id)[0]);
}

async function addSample({ sessionId, deviceId, pressure, deviceZone, gapSeconds, forceNewAttempt, spirometry }) {
  const session = findSession(sessionId);
  if (!session) throw new Error(`Sesi ${sessionId} tidak ditemukan`);
  if (session.status !== 'active') throw new Error('Sesi sudah diakhiri');

  const now = new Date();
  const last = store.logs
    .filter((l) => l.session_id === session.id)
    .sort((a, b) => b.id - a.id)[0];

  const gapMs = (gapSeconds || 6) * 1000;
  const gapExceeded = last && now.getTime() - new Date(last.created_at).getTime() > gapMs;

  // Peak pada tiupan terakhir - dipakai mendeteksi "napas balik" (baseline)
  const lastAttemptPeak = last
    ? store.logs
        .filter((l) => l.session_id === session.id && l.attempt_no === last.attempt_no)
        .reduce((max, l) => Math.max(max, l.pressure), 0)
    : 0;

  // Tiupan baru dimulai bila: dipaksa, jeda terlalu lama, atau tekanan
  // sudah turun kembali ke baseline setelah sempat mencapai puncak.
  const returnedToBaseline =
    Boolean(last) && lastAttemptPeak >= BLOW_MIN_PEAK && Number(pressure) < BLOW_BASELINE;

  const startNew = !last || forceNewAttempt || gapExceeded || returnedToBaseline;
  const attemptNo = startNew ? (last ? last.attempt_no + 1 : 1) : last.attempt_no;

  const spiro = spirometry || {};
  const logRow = {
    id: nextId('log'),
    session_id: session.id,
    patient_id: session.patient_id,
    device_id: deviceId || session.device_id,
    pressure: Number(pressure) || 0,
    device_zone: deviceZone || null,
    attempt_no: attemptNo,
    fvc: spiro.fvc ?? null,
    fev1: spiro.fev1 ?? null,
    fev1_fvc_ratio: spiro.fev1FvcRatio ?? null,
    duration_ms: spiro.durationMs ?? null,
    curve_json: spiro.samples && spiro.samples.length ? clone(spiro.samples) : null,
    phase: spiro.phase || 'pre',
    created_at: now,
  };
  store.logs.push(logRow);

  // Recompute agregat sesi
  const logs = store.logs.filter((l) => l.session_id === session.id);
  session.pef_best = logs.reduce((max, l) => Math.max(max, l.pressure), 0);
  session.attempt_count = logs.reduce((max, l) => Math.max(max, l.attempt_no), 0);
  session.pct_predicted = percentOfPredicted(session.pef_best, session.target_pef);
  session.zone = zoneFromPercent(session.pct_predicted).short;

  const devZone = resolveDeviceZone(deviceZone, pressure);

  return {
    sample: clone(logRow),
    attemptNo,
    attemptCount: session.attempt_count,
    pefBest: session.pef_best,
    pct: session.pct_predicted,
    zone: session.zone,
    // Zona yang dikirim perangkat (LED alat) dikembalikan kembali agar
    // endpoint /api/data bisa melaporkan penilaian yang sama dengan alat.
    // Bila status tidak dikirim, zona diturunkan dari ambang absolut
    // firmware agar hasilnya tetap konsisten dengan LED alat.
    deviceZone: devZone.label,
    deviceZoneKey: devZone.key,
  };
}

function syncPefSummary(sessionId, pefBest, pct, zone) {
  const s = store.sessions.find((row) => row.id === sessionId);
  if (!s) return false;
  s.pef_best = pefBest;
  s.pct_predicted = pct;
  s.zone = zone;
  return true;
}

async function getSessionState(id) {
  const session = findSession(id);
  if (!session) return null;

  const patient = store.patients.find((p) => p.id === session.patient_id) || null;
  const logs = store.logs
    .filter((l) => l.session_id === session.id)
    .sort((a, b) => a.id - b.id);

  // Satu baris per tiupan, memakai nilai tertinggi dalam tiupan tersebut
  const byAttempt = new Map();
  for (const log of logs) {
    const current = byAttempt.get(log.attempt_no);
    if (!current || log.pressure > current.pressure) {
      byAttempt.set(log.attempt_no, log);
    }
  }

  const attempts = [...byAttempt.values()]
    .sort((a, b) => a.attempt_no - b.attempt_no)
    .map((log) => {
      // Sama seperti driver MySQL: PEF lama turunan volume dikalibrasi ulang
      // dari puncak kurva supaya capaian tidak menggelembung.
      const pressure = calibratePefFromSamples(log.pressure, log.curve_json);
      const pct = percentOfPredicted(pressure, session.target_pef);
      const zone = zoneFromPercent(pct);
      // Zona yang dikirim perangkat (LED alat) disimpan terpisah supaya
      // dashboard dan indikator hardware bisa dibandingkan. Bila perangkat
      // tidak mengirim status, zona diturunkan dari ambang absolut yang sama
      // dengan firmware.
      const dev = resolveDeviceZone(log.device_zone, pressure);
      return {
        attemptNo: log.attempt_no,
        pressure,
        pct,
        zone: zone.short,
        zoneKey: zone.key,
        deviceZone: dev.label,
        deviceZoneKey: dev.key,
        deviceZoneFromDevice: dev.fromDevice,
        at: log.created_at,
        fvc: log.fvc ?? null,
        fev1: log.fev1 ?? null,
        fev1FvcRatio: log.fev1_fvc_ratio ?? null,
        durationMs: log.duration_ms ?? null,
        phase: log.phase || 'pre',
        samples: log.curve_json ? clone(log.curve_json) : null,
      };
    });

  const diagnosis = store.diagnoses
    .filter((d) => d.session_id === session.id)
    .sort((a, b) => b.id - a.id)[0];

  // Zona yang dilaporkan perangkat pada tiupan terbaik (LED alat).
  const bestAttempt = attempts.reduce(
    (best, a) => (best === null || a.pressure > best.pressure ? a : best),
    null
  );
  const deviceZoneKey = bestAttempt ? bestAttempt.deviceZoneKey : null;
  const pefBestEfektif = bestAttempt ? bestAttempt.pressure : session.pef_best;
  const pctEfektif = bestAttempt
    ? percentOfPredicted(pefBestEfektif, session.target_pef)
    : session.pct_predicted;
  const zoneEfektif = zoneFromPercent(pctEfektif);

  // Samakan dengan driver MySQL: ringkasan sesi ikut nilai terkalibrasi.
  if (bestAttempt && Math.abs(session.pef_best - pefBestEfektif) > 0.01) {
    syncPefSummary(session.id, pefBestEfektif, pctEfektif, zoneEfektif.label);
  }

  return {
    session: {
      id: session.id,
      deviceId: session.device_id,
      targetPef: session.target_pef,
      pefBest: pefBestEfektif,
      pct: pctEfektif,
      zone: bestAttempt ? zoneEfektif.label : session.zone,
      zoneKey: zoneEfektif.key,
      zoneLabel: zoneEfektif.label,
      deviceZone: bestAttempt ? bestAttempt.deviceZone : null,
      deviceZoneKey,
      deviceZoneFromDevice: bestAttempt ? bestAttempt.deviceZoneFromDevice : false,
      attemptCount: session.attempt_count,
      blowPhase: session.blow_phase === 'post' ? 'post' : 'pre',
      clinical: session.clinical ? clone(session.clinical) : null,
      status: session.status,
      diagnosisStatus: session.diagnosis_status,
      diagnosisError: session.diagnosis_error,
      diagnosisGeneration: session.diagnosis_generation || 0,

      createdAt: session.created_at,
      completedAt: session.completed_at,
      patient: patient
        ? {
            id: patient.id,
            name: patient.name,
            age: patient.age,
            gender: patient.gender,
            heightCm: patient.height_cm,
            weightKg: patient.weight_kg,
          }
        : null,
    },
    attempts,
    diagnosis: diagnosis ? clone(diagnosis.payload) : null,
  };
}

/**
 * Klaim hak menjalankan diagnosa supaya tidak dobel saat beberapa request
 * datang bersamaan. Return true hanya untuk satu pemanggil.
 *
 * Status "pending" yang menggantung lebih dari 60 detik dianggap proses mati
 * (umum pada serverless) sehingga boleh diklaim ulang.
 */
async function claimDiagnosis(sessionId) {
  const session = findSession(sessionId);
  if (!session) return false;

  const stalePending =
    session.diagnosis_status === 'pending' &&
    (!session.diagnosis_started_at ||
      Date.now() - new Date(session.diagnosis_started_at).getTime() > 60000);

  const claimable =
    session.diagnosis_status === 'idle' ||
    session.diagnosis_status === 'error' ||
    stalePending;

  if (!claimable) return false;

  session.diagnosis_status = 'pending';
  session.diagnosis_started_at = new Date();
  session.diagnosis_error = null;
  return { generation: session.diagnosis_generation || 0 };
}

/** Tandai data baru: batalkan klaim lama dan naikkan generation diagnosa. */
async function invalidateDiagnosis(sessionId) {
  const session = findSession(sessionId);
  if (!session) return false;
  session.diagnosis_status = 'idle';
  session.diagnosis_error = null;
  session.diagnosis_started_at = null;
  session.diagnosis_generation = (session.diagnosis_generation || 0) + 1;
  return true;
}

async function setDiagnosisStatus(sessionId, status, error, generation = null) {
  const session = findSession(sessionId);
  if (!session) return false;
  if (generation != null && (session.diagnosis_generation || 0) !== Number(generation)) {
    return false;
  }
  session.diagnosis_status = status;
  session.diagnosis_error = error || null;
  session.diagnosis_started_at = null;
  return true;
}

async function saveDiagnosis(sessionId, diagnosis, generation = null) {
  const session = findSession(sessionId);
  if (!session) return false;
  if (generation != null && (session.diagnosis_generation || 0) !== Number(generation)) {
    console.log(
      `[DB] sesi #${sessionId} melewati diagnosa usang (generation ${generation} != ${session.diagnosis_generation || 0})`
    );
    return false;
  }

  store.diagnoses.push({
    id: nextId('diagnosis'),
    session_id: session.id,
    patient_id: session.patient_id,
    provider: diagnosis.provider,
    model: diagnosis.model,
    payload: clone(diagnosis),
    created_at: new Date(),
  });

  session.diagnosis_status = 'ready';
  session.diagnosis_error = null;
  session.diagnosis_started_at = null;
  return true;
}

async function setBlowPhase(sessionId, phase) {
  const session = findSession(sessionId);
  if (!session) return null;
  session.blow_phase = phase === 'post' ? 'post' : 'pre';
  return clone(session);
}

async function completeSession(sessionId) {
  const session = findSession(sessionId);
  if (!session) return null;
  session.status = 'completed';
  session.completed_at = new Date();
  return clone(session);
}

async function resetSession(sessionId) {
  const session = findSession(sessionId);
  if (!session) return null;
  store.logs = store.logs.filter((l) => l.session_id !== session.id);
  store.diagnoses = store.diagnoses.filter((d) => d.session_id !== session.id);
  session.pef_best = 0;
  session.pct_predicted = 0;
  session.zone = 'Menunggu';
  session.attempt_count = 0;
  session.diagnosis_status = 'idle';
  session.diagnosis_error = null;
  session.diagnosis_started_at = null;
  return clone(session);
}

async function listSessions(limit = 20) {
  return clone(
    store.sessions
      .slice()
      .sort((a, b) => b.id - a.id)
      .slice(0, limit)
      .map((s) => {
        const patient = store.patients.find((p) => p.id === s.patient_id);
        return {
          ...s,
          patient_name: patient ? patient.name : null,
        };
      })
  );
}

module.exports = {
  init,
  health,
  touchDevice,
  getDeviceStatus,
  createSession,
  getSessionState,
  getSessionRow,
  getActiveSession,
  addSample,
  claimDiagnosis,
  invalidateDiagnosis,
  setDiagnosisStatus,
  saveDiagnosis,
  syncPefSummary,
  findAccountByUsername,
  findAccountByToken,
  createAccount,
  setAccountToken,
  clearAccountToken,

  setBlowPhase,
  completeSession,
  resetSession,
  listSessions,
};
