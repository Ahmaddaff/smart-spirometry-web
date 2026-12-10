'use strict';

/**
 * Driver database MySQL / MariaDB (Aiven, XAMPP, dsb).
 * Skema dibuat otomatis saat server start, termasuk migrasi kolom baru
 * pada tabel lama supaya data yang sudah ada tidak hilang.
 */

const mysql = require('mysql2/promise');
const config = require('../config');
const {
  percentOfPredicted,
  zoneFromPercent,
  resolveDeviceZone,
  calibratePefFromSamples,
} = require('../spirometry');

// Ambang heuristik untuk memisahkan satu tiupan dari tiupan berikutnya
const BLOW_BASELINE = 100; // L/min - di bawah ini dianggap sudah berhenti meniup
const BLOW_MIN_PEAK = 150; // L/min - puncak minimal agar tiupan dianggap valid

let pool;

async function ensureColumn(table, column, ddl) {
  const [rows] = await pool.query(
    `SELECT COUNT(*) AS total
       FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
    [table, column]
  );
  if (Number(rows[0].total) === 0) {
    await pool.query(`ALTER TABLE \`${table}\` ADD COLUMN ${ddl}`);
    console.log(`   + migrasi: ${table}.${column}`);
  }
}

async function init() {
  pool = mysql.createPool({
    host: config.db.host,
    port: config.db.port,
    user: config.db.user,
    password: config.db.password,
    database: config.db.database,
    ssl: config.db.ssl,
    waitForConnections: true,
    connectionLimit: 10,
    queueLimit: 0,
    timezone: 'local',
  });

  await pool.query(`
    CREATE TABLE IF NOT EXISTS patients (
      id INT AUTO_INCREMENT PRIMARY KEY,
      name VARCHAR(120) NOT NULL,
      age INT NOT NULL,
      gender ENUM('L','P') NOT NULL,
      height_cm INT NOT NULL,
      weight_kg FLOAT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS accounts (
      id INT AUTO_INCREMENT PRIMARY KEY,
      username VARCHAR(50) NOT NULL UNIQUE,
      password_hash VARCHAR(255) NOT NULL,
      salt VARCHAR(64) NOT NULL,
      name VARCHAR(120) NOT NULL,
      age INT NOT NULL,
      gender ENUM('L','P') NOT NULL,
      height_cm INT NOT NULL,
      weight_kg FLOAT NULL,
      patient_id INT NULL,
      session_token VARCHAR(128) NULL,
      token_expires_at DATETIME NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_token (session_token)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS sessions (
      id INT AUTO_INCREMENT PRIMARY KEY,
      patient_id INT NOT NULL,
      device_id VARCHAR(50) DEFAULT 'SPIRO-01',
      target_pef FLOAT NOT NULL DEFAULT 0,
      pef_best FLOAT NOT NULL DEFAULT 0,
      pct_predicted FLOAT NOT NULL DEFAULT 0,
      zone VARCHAR(20) DEFAULT 'Menunggu',
      attempt_count INT NOT NULL DEFAULT 0,
      status ENUM('active','completed') NOT NULL DEFAULT 'active',
      diagnosis_status VARCHAR(20) NOT NULL DEFAULT 'idle',
      diagnosis_error TEXT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      completed_at TIMESTAMP NULL,
      INDEX idx_status (status),
      INDEX idx_patient (patient_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS test_logs (
      id INT AUTO_INCREMENT PRIMARY KEY,
      session_id INT NULL,
      patient_id INT NULL,
      device_id VARCHAR(50) DEFAULT 'SPIRO-01',
      pressure FLOAT NOT NULL,
      zone_status VARCHAR(20) NULL,
      attempt_no INT NOT NULL DEFAULT 1,
      fvc FLOAT NULL,
      fev1 FLOAT NULL,
      fev1_fvc_ratio FLOAT NULL,
      duration_ms INT NULL,
      curve_json LONGTEXT NULL,
      phase VARCHAR(10) DEFAULT 'pre',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_session (session_id),
      INDEX idx_created (created_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS diagnoses (
      id INT AUTO_INCREMENT PRIMARY KEY,
      session_id INT NOT NULL,
      patient_id INT NULL,
      provider VARCHAR(40) NULL,
      model VARCHAR(80) NULL,
      severity VARCHAR(30) NULL,
      summary TEXT NULL,
      payload LONGTEXT NULL,
      latency_ms INT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_session (session_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
  `);

  // Heartbeat perangkat: dipakai indikator ON/OFF di dashboard.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS device_heartbeats (
      device_id VARCHAR(50) PRIMARY KEY,
      last_seen_at_ms BIGINT NOT NULL,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
  `);

  // Migrasi untuk database lama (v1) yang belum punya kolom-kolom ini
  await ensureColumn('patients', 'weight_kg', 'weight_kg FLOAT NULL AFTER height_cm');
  await ensureColumn('test_logs', 'session_id', 'session_id INT NULL AFTER id');
  await ensureColumn('test_logs', 'attempt_no', 'attempt_no INT NOT NULL DEFAULT 1');
  // Kolom zona yang dikirim perangkat (LED alat). ensured juga untuk
  // database lama yang belum punya kolom ini sama sekali.
  await ensureColumn('test_logs', 'zone_status', 'zone_status VARCHAR(20) NULL');
  // Penanda kapan diagnosa mulai dikerjakan - dipakai mendeteksi proses
  // yang mati di tengah jalan (umum pada serverless).
  await ensureColumn('sessions', 'diagnosis_started_at', 'diagnosis_started_at TIMESTAMP NULL');
  // Data spirometri klinis opsional (FVC/FEV1/bronkodilator/kurva).
  await ensureColumn('sessions', 'clinical_json', 'clinical_json TEXT NULL');
  // Data spirometri yang diukur firmware (FVC/FEV1/rasio/kurva).
  // Database lama otomatis mendapat kolom ini tanpa kehilangan data.
  await ensureColumn('test_logs', 'fvc', 'fvc FLOAT NULL');
  await ensureColumn('test_logs', 'fev1', 'fev1 FLOAT NULL');
  await ensureColumn('test_logs', 'fev1_fvc_ratio', 'fev1_fvc_ratio FLOAT NULL');
  await ensureColumn('test_logs', 'duration_ms', 'duration_ms INT NULL');
  await ensureColumn('test_logs', 'curve_json', 'curve_json LONGTEXT NULL');
  await ensureColumn('test_logs', 'phase', "phase VARCHAR(10) DEFAULT 'pre'");
  await ensureColumn('sessions', 'blow_phase', "blow_phase VARCHAR(10) DEFAULT 'pre'");
  // Token diagnosa naik setiap kali ada data tiupan baru. Dipakai supaya
  // hasil AI lama yang masih berjalan tidak menimpa analisis data terbaru.
  await ensureColumn('sessions', 'diagnosis_generation', 'diagnosis_generation INT NOT NULL DEFAULT 0');

  return { driver: 'mysql' };

}

async function health() {
  try {
    const [rows] = await pool.query('SELECT 1 AS ok');
    return { ok: rows.length > 0, driver: 'mysql', database: config.db.database };
  } catch (err) {
    return { ok: false, driver: 'mysql', error: err.message };
  }
}

async function touchDevice(deviceId, at = Date.now()) {
  const id = String(deviceId || '').trim().slice(0, 50);
  if (!id) return null;
  const now = Number(at);
  await pool.query(
    `INSERT INTO device_heartbeats (device_id, last_seen_at_ms) VALUES (?, ?)
     ON DUPLICATE KEY UPDATE last_seen_at_ms = VALUES(last_seen_at_ms)`,
    [id, now]
  );
  return { deviceId: id, lastSeenAt: now };
}

async function getDeviceStatus(deviceId, maxAgeMs = 20000) {
  const id = String(deviceId || '').trim().slice(0, 50);
  if (!id) return { online: false, lastSeenAt: null };
  const [rows] = await pool.query(
    'SELECT last_seen_at_ms FROM device_heartbeats WHERE device_id = ? LIMIT 1',
    [id]
  );
  const lastSeenAt = rows[0] ? Number(rows[0].last_seen_at_ms) : null;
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
    weightKg: row.weight_kg == null ? null : Number(row.weight_kg),
    patientId: row.patient_id == null ? null : Number(row.patient_id),
  };
}

async function findAccountByUsername(username) {
  const [rows] = await pool.query('SELECT * FROM accounts WHERE username = ? LIMIT 1', [username]);
  return rows[0] || null;
}

async function findAccountByToken(token) {
  if (!token) return null;
  const [rows] = await pool.query(
    'SELECT * FROM accounts WHERE session_token = ? AND token_expires_at > NOW() LIMIT 1',
    [token]
  );
  return rows[0] || null;
}

async function createAccount({ username, passwordHash, salt, name, age, gender, heightCm, weightKg }) {
  const [sudah] = await pool.query('SELECT id FROM accounts WHERE username = ? LIMIT 1', [username]);
  if (sudah.length) return null;

  const [pat] = await pool.query(
    'INSERT INTO patients (name, age, gender, height_cm, weight_kg) VALUES (?, ?, ?, ?, ?)',
    [name, age, gender, heightCm, weightKg || null]
  );
  try {
    const [acc] = await pool.query(
      `INSERT INTO accounts
         (username, password_hash, salt, name, age, gender, height_cm, weight_kg, patient_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [username, passwordHash, salt, name, age, gender, heightCm, weightKg || null, pat.insertId]
    );
    return publicAccount({
      id: acc.insertId,
      username, name, age, gender,
      height_cm: heightCm,
      weight_kg: weightKg,
      patient_id: pat.insertId,
    });
  } catch (err) {
    if (err && err.code === 'ER_DUP_ENTRY') return null;
    throw err;
  }
}

async function setAccountToken(id, token, expiresAt) {
  await pool.query(
    'UPDATE accounts SET session_token = ?, token_expires_at = ? WHERE id = ?',
    [token, expiresAt, id]
  );
}

async function clearAccountToken(token) {
  if (!token) return false;
  const [res] = await pool.query(
    'UPDATE accounts SET session_token = NULL, token_expires_at = NULL WHERE session_token = ?',
    [token]
  );
  return res.affectedRows > 0;
}

async function createSession({ patient, deviceId, targetPef, clinical }) {
  const [res] = await pool.query(
    'INSERT INTO patients (name, age, gender, height_cm, weight_kg) VALUES (?, ?, ?, ?, ?)',
    [patient.name, patient.age, patient.gender, patient.heightCm, patient.weightKg || null]
  );
  const patientId = res.insertId;

  const [sess] = await pool.query(
    `INSERT INTO sessions
       (patient_id, device_id, target_pef, status, diagnosis_status, clinical_json, blow_phase)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      patientId,
      deviceId,
      targetPef,
      'active',
      'idle',
      clinical ? JSON.stringify(clinical) : null,
      'pre',
    ]
  );

  return sess.insertId;
}

async function getSessionRow(id) {
  const [rows] = await pool.query(
    `SELECT s.*, p.name, p.age, p.gender, p.height_cm, p.weight_kg
       FROM sessions s LEFT JOIN patients p ON p.id = s.patient_id
      WHERE s.id = ? LIMIT 1`,
    [id]
  );
  return rows[0] || null;
}

async function getActiveSession(deviceId) {
  const [rows] = deviceId
    ? await pool.query(
        `SELECT * FROM sessions WHERE status = 'active' AND device_id = ?
          ORDER BY id DESC LIMIT 1`,
        [deviceId]
      )
    : [[]];

  if (rows[0]) return rows[0];

  const [fallback] = await pool.query(
    `SELECT * FROM sessions WHERE status = 'active' ORDER BY id DESC LIMIT 1`
  );
  return fallback[0] || null;
}

async function addSample({ sessionId, deviceId, pressure, deviceZone, gapSeconds, forceNewAttempt, spirometry }) {
  const [sessionRows] = await pool.query(
    'SELECT id, status, device_id, patient_id FROM sessions WHERE id = ? LIMIT 1',
    [sessionId]
  );
  const session = sessionRows[0];
  if (!session) throw new Error(`Sesi ${sessionId} tidak ditemukan`);
  if (session.status !== 'active') throw new Error('Sesi sudah diakhiri');

  // Hitung jarak ke sample terakhir memakai jam database (hindari beda timezone)
  const [lastRows] = await pool.query(
    `SELECT attempt_no, TIMESTAMPDIFF(SECOND, created_at, NOW()) AS age_seconds
       FROM test_logs WHERE session_id = ? ORDER BY id DESC LIMIT 1`,
    [sessionId]
  );

  const gap = gapSeconds || 6;
  const last = lastRows[0];

  let lastAttemptPeak = 0;
  if (last) {
    const [peakRows] = await pool.query(
      'SELECT COALESCE(MAX(pressure),0) AS peak FROM test_logs WHERE session_id = ? AND attempt_no = ?',
      [sessionId, last.attempt_no]
    );
    lastAttemptPeak = Number(peakRows[0].peak) || 0;
  }

  const gapExceeded = last && Number(last.age_seconds) > gap;
  const returnedToBaseline =
    Boolean(last) && lastAttemptPeak >= BLOW_MIN_PEAK && Number(pressure) < BLOW_BASELINE;

  const startNew = !last || forceNewAttempt || gapExceeded || returnedToBaseline;
  const attemptNo = startNew ? (last ? last.attempt_no + 1 : 1) : last.attempt_no;

  const spiro = spirometry || {};
  await pool.query(
    `INSERT INTO test_logs
       (session_id, patient_id, device_id, pressure, zone_status, attempt_no,
        fvc, fev1, fev1_fvc_ratio, duration_ms, curve_json, phase)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      sessionId,
      session.patient_id,
      deviceId || session.device_id,
      Number(pressure) || 0,
      // Tabel lama v1 memakai NOT NULL pada zone_status -> pakai string kosong
      deviceZone || '',
      attemptNo,
      spiro.fvc ?? null,
      spiro.fev1 ?? null,
      spiro.fev1FvcRatio ?? null,
      spiro.durationMs ?? null,
      spiro.samples && spiro.samples.length ? JSON.stringify(spiro.samples) : null,
      spiro.phase || 'pre',
    ]
  );

  await pool.query(
    `UPDATE sessions s
        SET pef_best = (SELECT COALESCE(MAX(pressure),0) FROM test_logs WHERE session_id = s.id),
            attempt_count = (SELECT COALESCE(MAX(attempt_no),0) FROM test_logs WHERE session_id = s.id)
      WHERE s.id = ?`,
    [sessionId]
  );

  const [aggRows] = await pool.query(
    'SELECT pef_best, target_pef, attempt_count FROM sessions WHERE id = ? LIMIT 1',
    [sessionId]
  );
  const agg = aggRows[0];
  const pct = percentOfPredicted(agg.pef_best, agg.target_pef);
  const zone = zoneFromPercent(pct).short;

  await pool.query('UPDATE sessions SET pct_predicted = ?, zone = ? WHERE id = ?', [
    pct,
    zone,
    sessionId,
  ]);

  const devZone = resolveDeviceZone(deviceZone, pressure);

  return {
    attemptCount: Number(agg.attempt_count),
    pefBest: Number(agg.pef_best),
    pct,
    zone,
    attemptNo,
    // Zona yang dikirim perangkat (LED alat) agar endpoint /api/data
    // melaporkan penilaian yang sama dengan yang tampil di alat.
    // Bila status tidak dikirim, zona diturunkan dari ambang absolut
    // firmware agar tetap konsisten dengan LED alat.
    deviceZone: devZone.label,
    deviceZoneKey: devZone.key,
  };
}

async function getSessionState(id) {
  const session = await getSessionRow(id);
  if (!session) return null;

  const [logs] = await pool.query(
    `SELECT attempt_no, pressure, zone_status, created_at,
            fvc, fev1, fev1_fvc_ratio, duration_ms, curve_json, phase
       FROM test_logs WHERE session_id = ?
      ORDER BY attempt_no ASC, pressure DESC`,
    [id]
  );

  const byAttempt = new Map();
  for (const log of logs) {
    if (!byAttempt.has(log.attempt_no)) byAttempt.set(log.attempt_no, log);
  }

  const attempts = [...byAttempt.values()].map((log) => {
    let samples = null;
    if (log.curve_json) {
      try { samples = JSON.parse(log.curve_json); } catch { samples = null; }
    }
    // Data firmware lama memakai PEF turunan volume yang bisa jauh di atas
    // aliran puncak. Kalibrasi saat dibaca supaya capaian tidak >200%.
    const pressure = calibratePefFromSamples(log.pressure, samples);
    const pct = percentOfPredicted(pressure, session.target_pef);
    const zone = zoneFromPercent(pct);
    // Zona yang dikirim perangkat (LED alat) disimpan terpisah supaya
    // dashboard dan indikator hardware bisa dibandingkan. Bila perangkat
    // tidak mengirim status, zona diturunkan dari ambang absolut yang sama
    // dengan firmware.
    const dev = resolveDeviceZone(log.zone_status, pressure);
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
      // Spirometri dari firmware (bisa null pada firmware lama).
      fvc: log.fvc == null ? null : Number(log.fvc),
      fev1: log.fev1 == null ? null : Number(log.fev1),
      fev1FvcRatio: log.fev1_fvc_ratio == null ? null : Number(log.fev1_fvc_ratio),
      durationMs: log.duration_ms == null ? null : Number(log.duration_ms),
      phase: log.phase || 'pre',
      samples,
    };
  });

  const [diagRows] = await pool.query(
    'SELECT payload FROM diagnoses WHERE session_id = ? ORDER BY id DESC LIMIT 1',
    [id]
  );

  let diagnosis = null;
  if (diagRows[0] && diagRows[0].payload) {
    try {
      diagnosis = JSON.parse(diagRows[0].payload);
    } catch {
      diagnosis = null;
    }
  }

  const pctTersimpan = Number(session.pct_predicted) || 0;

  // Zona yang dilaporkan perangkat pada tiupan terbaik (LED alat).
  const bestAttempt = attempts.reduce(
    (best, a) => (best === null || a.pressure > best.pressure ? a : best),
    null
  );
  const pefBestEfektif = bestAttempt
    ? bestAttempt.pressure
    : Number(session.pef_best);
  const pct = bestAttempt
    ? percentOfPredicted(pefBestEfektif, session.target_pef)
    : pctTersimpan;
  const zone = zoneFromPercent(pct);
  const deviceZoneKey = bestAttempt ? bestAttempt.deviceZoneKey : null;

  // Data lama firmware menyimpan PEF turunan volume yang membengkak.
  // Tulis ulang ringkasan sekali saja agar tabel sessions dan /api/sessions
  // sejalan dengan angka yang tampil di dashboard.
  if (bestAttempt && Math.abs(Number(session.pef_best) - pefBestEfektif) > 0.01) {
    try {
      await syncPefSummary(id, pefBestEfektif, pct, zone.label);
    } catch (err) {
      console.error('[PEF] gagal menyelaraskan ringkasan sesi:', err.message);
    }
  }

  return {
    session: {
      id: session.id,
      deviceId: session.device_id,
      targetPef: Number(session.target_pef),
      pefBest: pefBestEfektif,
      pct,
      zone: bestAttempt ? zone.label : session.zone,
      zoneKey: zone.key,
      zoneLabel: zone.label,
      deviceZone: bestAttempt ? bestAttempt.deviceZone : null,
      deviceZoneKey,
      deviceZoneFromDevice: bestAttempt ? bestAttempt.deviceZoneFromDevice : false,
      attemptCount: Number(session.attempt_count),
      blowPhase: session.blow_phase === 'post' ? 'post' : 'pre',
      clinical: session.clinical_json
        ? (() => { try { return JSON.parse(session.clinical_json); } catch { return null; } })()
        : null,
      status: session.status,
      diagnosisStatus: session.diagnosis_status,
      diagnosisGeneration: Number(session.diagnosis_generation) || 0,
      diagnosisError: session.diagnosis_error,
      createdAt: session.created_at,

      completedAt: session.completed_at,
      patient: {
        id: session.patient_id,
        name: session.name,
        age: session.age,
        gender: session.gender,
        heightCm: session.height_cm,
        weightKg: session.weight_kg,
      },
    },
    attempts,
    diagnosis,
  };
}

/**
 * Tulis balik ringkasan PEF yang sudah dikalibrasi ke baris sesi.
 * Hanya dipanggil bila nilai tersimpan masih angka lama, supaya daftar sesi
 * (/api/sessions) dan database tidak menampilkan capaian 200%+ lagi.
 */
async function syncPefSummary(sessionId, pefBest, pct, zone) {
  await pool.query(
    `UPDATE sessions SET pef_best = ?, pct_predicted = ?, zone = ? WHERE id = ?`,
    [pefBest, pct, zone, sessionId]
  );
}

async function claimDiagnosis(sessionId) {
  // Boleh diklaim bila belum pernah jalan, gagal sebelumnya, atau status
  // "pending" sudah menggantung lebih dari 60 detik (proses mati di tengah).
  // generation dikembalikan agar pemanggil bisa menolak hasil usang.
  const [res] = await pool.query(
    `UPDATE sessions
        SET diagnosis_status = 'pending',
            diagnosis_started_at = NOW(),
            diagnosis_error = NULL
      WHERE id = ?
        AND ( diagnosis_status IN ('idle','error')
              OR (diagnosis_status = 'pending'
                  AND (diagnosis_started_at IS NULL
                       OR diagnosis_started_at < NOW() - INTERVAL 60 SECOND)) )`,
    [sessionId]
  );
  if (!res.affectedRows) return null;

  const [rows] = await pool.query(
    'SELECT diagnosis_generation FROM sessions WHERE id = ? LIMIT 1',
    [sessionId]
  );
  return { generation: Number(rows[0]?.diagnosis_generation) || 0 };
}

/** Tandai data baru: batalkan klaim lama dan naikkan generation diagnosa. */
async function invalidateDiagnosis(sessionId) {
  const [res] = await pool.query(
    `UPDATE sessions
        SET diagnosis_status = 'idle',
            diagnosis_error = NULL,
            diagnosis_started_at = NULL,
            diagnosis_generation = diagnosis_generation + 1
      WHERE id = ?`,
    [sessionId]
  );
  return res.affectedRows > 0;
}

async function setDiagnosisStatus(sessionId, status, error, generation = null) {
  const [rows] = await pool.query(
    'SELECT diagnosis_generation FROM sessions WHERE id = ? LIMIT 1',
    [sessionId]
  );
  if (!rows.length) return false;

  const currentGeneration = Number(rows[0].diagnosis_generation) || 0;
  if (generation != null && Number(generation) !== currentGeneration) return false;

  await pool.query(
    'UPDATE sessions SET diagnosis_status = ?, diagnosis_error = ?, diagnosis_started_at = NULL WHERE id = ?',
    [status, error ? String(error).slice(0, 1000) : null, sessionId]
  );
  return true;
}

async function saveDiagnosis(sessionId, diagnosis, generation = null) {
  const [rows] = await pool.query(
    'SELECT patient_id, diagnosis_generation FROM sessions WHERE id = ? LIMIT 1',
    [sessionId]
  );
  if (!rows.length) return false;

  // Jika tiupan baru masuk saat AI masih berjalan, generation berubah dan
  // hasil lama ini sengaja dibuang supaya tidak menimpa data terbaru.
  const currentGeneration = Number(rows[0].diagnosis_generation) || 0;
  if (generation != null && Number(generation) !== currentGeneration) {
    console.log(
      `[DB] sesi #${sessionId} melewati diagnosa usang (generation ${generation} != ${currentGeneration})`
    );
    return false;
  }

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    await connection.query(
    `INSERT INTO diagnoses (session_id, patient_id, provider, model, severity, summary, payload, latency_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        sessionId,
        rows[0].patient_id || null,
        diagnosis.provider,
        diagnosis.model,
        diagnosis.severity,
        diagnosis.summary,
        JSON.stringify(diagnosis),
        diagnosis.latencyMs || null,
      ]
    );

    // Update status hanya jika generation masih sama. Ini menutup celah
    // antara pengecekan awal dan INSERT ketika tiupan baru masuk bersamaan.
    const [updated] = await connection.query(
      `UPDATE sessions
          SET diagnosis_status = 'ready',
              diagnosis_error = NULL,
              diagnosis_started_at = NULL
        WHERE id = ? AND diagnosis_generation = ?`,
      [sessionId, currentGeneration]
    );
    if (!updated.affectedRows) {
      await connection.rollback();
      console.log(
        `[DB] sesi #${sessionId} generation berubah saat menyimpan; hasil dibuang.`
      );
      return false;
    }

    await connection.commit();
    return true;
  } catch (err) {
    await connection.rollback();
    throw err;
  } finally {
    connection.release();
  }
}

async function setBlowPhase(sessionId, phase) {
  await pool.query('UPDATE sessions SET blow_phase = ? WHERE id = ?', [
    phase === 'post' ? 'post' : 'pre',
    sessionId,
  ]);
  return getSessionRow(sessionId);
}

async function completeSession(sessionId) {
  await pool.query(
    `UPDATE sessions SET status = 'completed', completed_at = NOW() WHERE id = ? AND status = 'active'`,
    [sessionId]
  );
  return getSessionRow(sessionId);
}

async function resetSession(sessionId) {
  await pool.query('DELETE FROM test_logs WHERE session_id = ?', [sessionId]);
  await pool.query('DELETE FROM diagnoses WHERE session_id = ?', [sessionId]);
  await pool.query(
    `UPDATE sessions
        SET pef_best = 0, pct_predicted = 0, zone = 'Menunggu',
            attempt_count = 0, diagnosis_status = 'idle', diagnosis_error = NULL,
            diagnosis_started_at = NULL
      WHERE id = ?`,
    [sessionId]
  );
  return getSessionRow(sessionId);
}

async function listSessions(limit = 20) {
  const [rows] = await pool.query(
    `SELECT s.*, p.name AS patient_name
       FROM sessions s LEFT JOIN patients p ON p.id = s.patient_id
      ORDER BY s.id DESC LIMIT ?`,
    [Number(limit) || 20]
  );
  return rows;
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
  setBlowPhase,
  syncPefSummary,
  findAccountByUsername,
  findAccountByToken,
  createAccount,
  setAccountToken,
  clearAccountToken,

  completeSession,
  resetSession,
  listSessions,
};
