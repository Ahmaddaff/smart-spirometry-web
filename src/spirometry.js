'use strict';

/**
 * Modul domain spirometri.
 * Semua rumus & ambang batas klinis dikumpulkan di sini supaya mudah diaudit
 * dan tidak tersebar antara server dan browser.
 */

/**
 * Prediksi PEF (Peak Expiratory Flow) normal dalam L/min.
 *
 * Basis: persamaan regresi Knudson (disesuaikan) dengan tinggi badan (cm)
 * dan usia (tahun). Koefisien di bawah sudah dikalibrasi agar keluaran
 * berada pada satuan L/min - contoh: pria 170 cm / 22 tahun -> ~551 L/min,
 * sesuai rentang prediksi PEF pria dewasa muda pada tabel referensi
 * spirometri (≈ 500-600 L/min).
 *
 * CATATAN: rumus ini adalah estimasi populasi, bukan pengganti interpretasi
 * spirometri oleh tenaga medis.
 */
function predictPef({ gender, heightCm, age }) {
  const h = Number(heightCm);
  const a = Number(age);
  if (!Number.isFinite(h) || !Number.isFinite(a) || h <= 0 || a < 0) return 0;

  const raw =
    gender === 'P'
      ? 0.052 * h - 0.022 * a - 3.87
      : 0.06 * h - 0.022 * a - 4.21;

  const value = raw * 100;
  return value > 0 ? Math.round(value * 10) / 10 : 0;
}

/** Persentase capaian terhadap nilai prediksi. */
function percentOfPredicted(pef, target) {
  if (!target || target <= 0) return 0;
  const pct = (Number(pef) / Number(target)) * 100;
  if (!Number.isFinite(pct)) return 0;
  return Math.round(pct * 10) / 10;
}

/**
 * Klasifikasi zona berbasis PEF aktual vs prediksi
 * (mengikuti konvensi asthma action plan: hijau >=80%, kuning 50-79%, merah <50%).
 *
 * Label sengaja TIDAK menyebut pola obstruktif/restriktif: penentuan pola
 * butuh FEV1/FVC dan menjadi tugas analisis AI, bukan ambang PEF.
 */
function zoneFromPercent(pct) {
  if (!pct || pct <= 0) {
    return { key: 'menunggu', label: 'Menunggu Data...', short: 'Menunggu' };
  }
  if (pct >= 80) return { key: 'hijau', label: 'ZONA HIJAU (Normal)', short: 'Zona Hijau' };
  if (pct >= 50) return { key: 'kuning', label: 'ZONA KUNING (Perlu Perhatian)', short: 'Zona Kuning' };
  return { key: 'merah', label: 'ZONA MERAH (Risiko Tinggi)', short: 'Zona Merah' };
}

/** Kategori keparahan untuk mode fallback tanpa AI. */
function severityFromPercent(pct) {
  if (pct >= 80) return 'Normal';
  if (pct >= 65) return 'Ringan';
  if (pct >= 50) return 'Sedang';
  if (pct >= 35) return 'Berat';
  return 'Sangat Berat';
}

/**
 * Normalisasi status zona yang dikirim firmware (mis. "Zona Hijau").
 * Mengembalikan key zona ('hijau' | 'kuning' | 'merah') atau null.
 *
 * Firmware Arduino hanya mengenal tiga nilai status, jadi pemetaan ini
 * dipakai untuk menampilkan indikator yang sama persis dengan LED alat.
 */
function zoneKeyFromDeviceStatus(status) {
  if (!status) return null;
  const s = String(status).toLowerCase();
  if (s.includes('hijau') || s.includes('green')) return 'hijau';
  if (s.includes('kuning') || s.includes('yellow')) return 'kuning';
  if (s.includes('merah') || s.includes('red')) return 'merah';
  return null;
}

/**
 * Ambang zona absolut L/min yang dipakai firmware Arduino.
 * Nilainya harus sama dengan konstanta di
 * hardware/esp8266_smart_spirometry.ino agar LED alat dan dashboard
 * tidak berbeda penilaian.
 */
const ZONE_ABSOLUT = { merah: 500, kuning: 800 };

/**
 * Zona dari nilai absolut (menyamakan dengan firmware) - dipakai sebagai
 * sumber nilai utama indikator perangkat, sementara zona relatif dipakai
 * untuk klasifikasi klinis terhadap target prediksi pasien.
 */
function zoneFromAbsolute(pef) {
  const v = Number(pef);
  if (!Number.isFinite(v) || v <= 0) {
    return { key: 'menunggu', label: 'Menunggu Data...', short: 'Menunggu' };
  }
  if (v < ZONE_ABSOLUT.merah) return { key: 'merah', label: 'ZONA MERAH (Risiko Tinggi)', short: 'Zona Merah' };
  if (v < ZONE_ABSOLUT.kuning) return { key: 'kuning', label: 'ZONA KUNING (Perlu Perhatian)', short: 'Zona Kuning' };
  return { key: 'hijau', label: 'ZONA HIJAU (Normal)', short: 'Zona Hijau' };
}

/** Nama singkat zona untuk dipakai sebagai badge di antarmuka. */
const ZONE_SHORT = { merah: 'Zona Merah', kuning: 'Zona Kuning', hijau: 'Zona Hijau' };

/**
 * Zona perangkat untuk sebuah tiupan.
 *
 * Prioritas utama adalah status yang dikirim firmware (menyamakan dengan
 * LED alat). Bila perangkat tidak mengirim status - misalnya firmware lama
 * atau simulator - zona dihitung sendiri dari ambang absolut yang sama
 * dengan firmware, supaya dashboard tetap konsisten dengan alat.
 *
 * @returns {{key: string, label: string|null, short: string, fromDevice: boolean}}
 */
function resolveDeviceZone(status, pef) {
  const key = zoneKeyFromDeviceStatus(status);
  if (key) {
    return { key, label: ZONE_SHORT[key], short: ZONE_SHORT[key], fromDevice: true };
  }
  const derived = zoneFromAbsolute(pef);
  return {
    key: derived.key,
    label: derived.key === 'menunggu' ? null : derived.short,
    short: derived.short,
    fromDevice: false,
  };
}

/**
 * Gain empiris untuk sensor aliran air yang dipakai mengukur udara.
 * Berasal dari tiupan referensi 2026-12-11 (pelan/sedang/maksimal):
 * puncak 0,13 / 0,49 / 0,84 L/s -> sekitar 14% / 54% / 89% capaian.
 */
const FLOW_TO_PEF_GAIN = 11;

/**
 * Firmware lama menghitung PEF dari volume kumulatif, sehingga angkanya naik
 * terus selama tiupan dan bisa menembus 200% target walaupun aliran sesaatnya
 * kecil. Bila PEF tidak konsisten dengan puncak kurva (>2x atau <0,5x), hitung
 * ulang dari sampel aliran. Dipakai saat ingest DAN saat membaca data lama.
 */
function calibratePefFromSamples(pef, samples) {
  const nilai = Number(pef);
  if (!Number.isFinite(nilai) || !Array.isArray(samples) || samples.length < 3) {
    return nilai;
  }

  let puncak = 0;
  for (const s of samples) {
    if (s && Number.isFinite(Number(s.f)) && Number(s.f) > puncak) puncak = Number(s.f);
  }
  if (!(puncak > 0)) return nilai;

  const estimasi = Math.round(puncak * 60 * FLOW_TO_PEF_GAIN * 100) / 100;
  if (!(estimasi > 0)) return nilai;

  const rasio = nilai / estimasi;
  return rasio > 2 || rasio < 0.5 ? estimasi : nilai;
}

/** Indeks Massa Tubuh (kg/m2) - opsional, hanya pelengkap konteks AI. */
function bmi({ weightKg, heightCm }) {
  const w = Number(weightKg);
  const h = Number(heightCm);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return null;
  const m = h / 100;
  return Math.round((w / (m * m)) * 10) / 10;
}

function round1(n) {
  return Math.round(Number(n) * 10) / 10;
}

/**
 * Analisis kualitas & konsistensi tiupan.
 *
 * Mengacu pada kriteria reprodusibilitas ATS/ERS: manuver dianggap dapat
 * diterima bila tersedia minimal 3 tiupan dan dua nilai PEF terbesar
 * berselisih tidak lebih dari 20 L/min (atau 10%).
 */
function analyzeAttempts(attempts = []) {
  const values = attempts
    .map((a) => Number(a.pressure))
    .filter((n) => Number.isFinite(n) && n >= 0);

  const count = values.length;
  if (count === 0) {
    return {
      count: 0,
      max: 0,
      min: 0,
      spread: 0,
      spreadPct: 0,
      bestTwoGap: 0,
      bestTwoGapPct: 0,
      trend: 'tidak ada data',
      acceptable: false,
      label: 'Tidak ada data',
      note: 'Belum ada tiupan yang tercatat.',
    };
  }

  const sorted = [...values].sort((a, b) => b - a);
  const max = sorted[0];
  const min = sorted[sorted.length - 1];
  const second = count > 1 ? sorted[1] : max;

  const spread = max - min;
  const spreadPct = max > 0 ? round1((spread / max) * 100) : 0;
  const bestTwoGap = max - second;
  const bestTwoGapPct = max > 0 ? round1((bestTwoGap / max) * 100) : 0;

  const first = values[0];
  const last = values[count - 1];
  const deltaPct = first > 0 ? ((last - first) / first) * 100 : 0;
  const trend = Math.abs(deltaPct) < 5 ? 'stabil' : deltaPct > 0 ? 'meningkat' : 'menurun';

  const reproducible = bestTwoGap <= 20 || bestTwoGapPct <= 10;
  const acceptable = count >= 3 && reproducible;

  let label;
  let note;
  if (!acceptable && count < 3) {
    label = 'Belum memenuhi syarat';
    note = `Baru ${count} tiupan; minimal 3 tiupan untuk menilai reprodusibilitas.`;
  } else if (!reproducible) {
    label = 'Perlu diulang';
    note = `Dua tiupan terbaik berselisih ${round1(bestTwoGap)} L/min (${bestTwoGapPct}%), melebihi batas 20 L/min / 10%. Kemungkinan teknik belum maksimal.`;
  } else if (spreadPct > 20) {
    label = 'Cukup';
    note = `Dua nilai terbaik sudah berdekatan, tetapi rentang keseluruhan ${spreadPct}% menandakan variasi antar percobaan masih tinggi.`;
  } else {
    label = 'Baik';
    note = `Dua tiupan terbaik berselisih ${round1(bestTwoGap)} L/min (${bestTwoGapPct}%), memenuhi kriteria reprodusibilitas.`;
  }

  return {
    count,
    max,
    min,
    spread: round1(spread),
    spreadPct,
    bestTwoGap: round1(bestTwoGap),
    bestTwoGapPct,
    trend,
    deltaPct: round1(deltaPct),
    reproducible,
    acceptable,
    label,
    note,
  };
}

// ------------------------------------------------------------------
// Interpretasi spirometri klinis (FVC / FEV1 / rasio / bronkodilator)
// ------------------------------------------------------------------

/**
 * Persamaan rujukan GLI-2012 disalin ke src/vendor karena paket npm aslinya
 * mengimpor file tanpa ekstensi .mjs sehingga gagal dimuat di Node.
 * Modul ESM dimuat sekali dan di-cache lewat promise.
 */
const gliModulePromise = import('./vendor/gli2012/index.mjs');

const ETHNISITAS_GLI = ['SEAsia', 'NEAsia', 'Caucasian', 'AfrAm', 'Other'];

function angka(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function bulat(value, digits = 1) {
  if (value == null || !Number.isFinite(value)) return null;
  const f = 10 ** digits;
  return Math.round(value * f) / f;
}

/**
 * Hitung nilai prediksi, batas normal bawah (LLN), persentase prediksi,
 * dan z-score memakai GLI-2012 (Multi-ethnic reference values, 3-95 tahun).
 */
async function gliReference({ age, gender, heightCm, ethnicity, fvc, fev1, ratio }) {
  const gli = await gliModulePromise;
  const sex = gender === 'P' ? 'Female' : 'Male';
  const eth = ETHNISITAS_GLI.includes(ethnicity) ? ethnicity : 'SEAsia';
  // GLI-2012 hanya valid untuk usia 3-95 tahun. Di luar rentang itu
  // perhitungan tetap dibuat dengan nilai clamp, lalu dicatat di limitations.
  const usia = Math.min(95, Math.max(3, Number(age) || 25));
  const args = { age: usia, sex, height: Number(heightCm), ethnicity: eth };

  const hitung = (fn, measured) =>
    measured == null
      ? null
      : fn({ ...args, measured });

  const f = hitung(gli.fvc, fvc);
  const e = hitung(gli.fev1, fev1);
  const r = hitung(gli.fev1fvc, ratio);

  return {
    ethnicity: eth,
    ageUsed: usia,
    ageClamped: usia !== Number(age),
    fvc: f && {
      predicted: bulat(f.M, 2),
      lln: bulat(f.LLN, 2),
      pct: bulat(f.percent),
      z: bulat(f.zscore, 2),
    },
    fev1: e && {
      predicted: bulat(e.M, 2),
      lln: bulat(e.LLN, 2),
      pct: bulat(e.percent),
      z: bulat(e.zscore, 2),
    },
    ratio: r && {
      predicted: bulat(r.M, 3),
      lln: bulat(r.LLN, 3),
      pct: bulat(r.percent),
      z: bulat(r.zscore, 2),
    },
  };
}

/**
 * Uji reversibilitas bronkodilator.
 * Positif bila FEV1 atau FVC naik >=12% DAN >=200 mL dari nilai sebelum obat
 * (kriteria ATS/ERS yang dipakai pada buku teks spirometri).
 */
function evaluateBronchodilator(b) {
  if (!b || b.performed !== true) {
    return { performed: false, evaluated: false, positive: null, note: 'Uji bronkodilator tidak dilakukan.' };
  }

  const preFev1 = angka(b.preFev1);
  const postFev1 = angka(b.postFev1);
  const preFvc = angka(b.preFvc);
  const postFvc = angka(b.postFvc);
  if (!preFev1 || !postFev1) {
    return {
      performed: true,
      evaluated: false,
      positive: null,
      note: 'Uji bronkodilator dilakukan, tetapi FEV1 sebelum/sesudah tidak lengkap.',
    };
  }

  const fev1DeltaMl = bulat((postFev1 - preFev1) * 1000, 0);
  const fev1DeltaPct = bulat(((postFev1 - preFev1) / preFev1) * 100);
  const fev1Positive = fev1DeltaMl >= 200 && fev1DeltaPct >= 12;

  let fvcDeltaMl = null;
  let fvcDeltaPct = null;
  let fvcPositive = false;
  if (preFvc && postFvc) {
    fvcDeltaMl = bulat((postFvc - preFvc) * 1000, 0);
    fvcDeltaPct = bulat(((postFvc - preFvc) / preFvc) * 100);
    fvcPositive = fvcDeltaMl >= 200 && fvcDeltaPct >= 12;
  }

  const positive = fev1Positive || fvcPositive;
  const bagian = [`FEV1 ${fev1DeltaMl >= 0 ? '+' : ''}${fev1DeltaMl} mL (${fev1DeltaPct >= 0 ? '+' : ''}${fev1DeltaPct}%)`];
  if (fvcDeltaMl != null) bagian.push(`FVC ${fvcDeltaMl >= 0 ? '+' : ''}${fvcDeltaMl} mL (${fvcDeltaPct >= 0 ? '+' : ''}${fvcDeltaPct}%)`);

  return {
    performed: true,
    evaluated: true,
    positive,
    fev1DeltaMl,
    fev1DeltaPct,
    fvcDeltaMl,
    fvcDeltaPct,
    note: positive
      ? `${bagian.join('; ')} — memenuhi kriteria reversibilitas (>=12% dan >=200 mL), konsisten dengan penyempitan saluran napas reversibel.`
      : `${bagian.join('; ')} — belum memenuhi kriteria reversibilitas (>=12% dan >=200 mL).`,
  };
}

/** Kualitas spirogram: minimal tiga manuver yang memenuhi syarat. */
function evaluateSpirogram(c) {
  const count = Number(c.acceptableBlows) || 0;
  const volumeTime = c.volumeTimeCurve === true;
  const flowVolume = c.flowVolumeLoop === true;
  const note = String(c.curveNote || '').trim();

  let adequacy = 'Belum memenuhi syarat';
  let ringkasan = `Baru ${count} tiupan yang memenuhi syarat; minimal 3 tiupan diperlukan.`;
  if (count >= 3) {
    adequacy = volumeTime && flowVolume ? 'Baik' : 'Cukup';
    ringkasan = volumeTime && flowVolume
      ? `${count} tiupan memenuhi syarat; kurva volume-waktu dan flow-volume tersedia untuk dinilai.`
      : `${count} tiupan memenuhi syarat, tetapi ${!volumeTime && !flowVolume ? 'kedua kurva' : !volumeTime ? 'kurva volume-waktu' : 'flow-volume loop'} belum tersedia.`;
  }

  return {
    acceptableBlows: count,
    requiredBlows: 3,
    volumeTimeCurve: volumeTime,
    flowVolumeLoop: flowVolume,
    adequacy,
    meetsMinimum: count >= 3,
    note: note ? `${ringkasan} Catatan pemeriksa: ${note}` : ringkasan,
  };
}

/** Klasifikasi pola dari angka utama + LLN. */
function classifyPattern({ fvcPct, fev1Pct, ratioValue, ratioLln }) {
  const lowFvc = fvcPct != null && fvcPct < 80;
  const lowFev1 = fev1Pct != null && fev1Pct < 80;
  const lowRatio = ratioValue != null && (ratioValue < 0.7 || (ratioLln != null && ratioValue < ratioLln));

  if (lowRatio && lowFvc) {
    return {
      pattern: 'Campuran',
      reason: `Rasio FEV1/FVC ${bulat(ratioValue * 100)}% di bawah ambang dan FVC ${fvcPct}% prediksi — komponen obstruktif dan restriktif bersamaan.`,
      lowFvc, lowFev1, lowRatio,
    };
  }
  if (lowRatio) {
    return {
      pattern: 'Obstruktif',
      reason: `Rasio FEV1/FVC ${bulat(ratioValue * 100)}% di bawah 70%/LLN${lowFev1 ? ` dengan FEV1 ${fev1Pct}% prediksi` : ''} — aliran udara terhambat.`,
      lowFvc, lowFev1, lowRatio,
    };
  }
  if (lowFvc) {
    return {
      pattern: 'Restriktif',
      reason: `FVC ${fvcPct}% prediksi dengan rasio FEV1/FVC ${ratioValue != null ? bulat(ratioValue * 100) + '%' : 'normal'} — pengembangan paru berkurang; perlu dikonfirmasi volume paru.`,
      lowFvc, lowFev1, lowRatio,
    };
  }
  return {
    pattern: 'Normal',
    reason: 'FVC, FEV1, dan rasio FEV1/FVC berada dalam rentang rujukan.',
    lowFvc, lowFev1, lowRatio,
  };
}

function clinicalSeverityFromFev1(fev1Pct) {
  if (fev1Pct == null) return null;
  if (fev1Pct >= 80) return 'Normal';
  if (fev1Pct >= 65) return 'Ringan';
  if (fev1Pct >= 50) return 'Sedang';
  if (fev1Pct >= 35) return 'Berat';
  return 'Sangat Berat';
}

/**
 * Satu titik masuk untuk semua penilaian klinis. Dipanggil oleh diagnose()
 * sebelum membangun prompt, sehingga AI menerima angka yang sudah dihitung
 * server-side dan tidak perlu mengarang nilai prediksi.
 */
async function assessClinicalSpirometry({ patient, clinical }) {
  const c = clinical || {};
  const fvc = angka(c.fvc);
  const fev1 = angka(c.fev1);
  let ratio = angka(c.fev1FvcRatio);
  if (!ratio && fvc && fev1) ratio = bulat(fev1 / fvc, 3);

  const kosong = {
    available: false,
    pattern: 'Tidak dapat dinilai',
    patternReason: 'Data FVC/FEV1 klinis tidak diisi; alat hanya mengukur PEF.',
    limitations: 'FVC, FEV1, rasio FEV1/FVC, kurva spirogram, dan uji bronkodilator tidak tersedia.',
  };
  if (!fvc && !fev1) return kosong;

  const reference = await gliReference({
    age: patient.age,
    gender: patient.gender,
    heightCm: patient.heightCm,
    ethnicity: c.ethnicity,
    fvc,
    fev1,
    ratio,
  });

  const nilai = {
    fvc,
    fev1,
    ratio,
    ratioPct: ratio != null ? bulat(ratio * 100) : null,
    fvcPct: reference.fvc ? reference.fvc.pct : null,
    fev1Pct: reference.fev1 ? reference.fev1.pct : null,
    bmi: bmi({ weightKg: patient.weightKg, heightCm: patient.heightCm }),
  };

  const spirogram = evaluateSpirogram(c);
  const bronchodilator = evaluateBronchodilator(c.bronchodilator);
  const keparahan = c.rasioTidakValid === true
    ? 'Tidak dapat dinilai'
    : clinicalSeverityFromFev1(nilai.fev1Pct);

  let klasifikasi = {
    pattern: 'Tidak dapat dinilai',
    reason: 'FVC dan FEV1 belum keduanya tersedia, sehingga pola tidak dapat ditentukan.',
    lowFvc: false, lowFev1: false, lowRatio: false,
  };
  if (fvc && fev1 && ratio && c.rasioTidakValid !== true) {
    klasifikasi = classifyPattern({
      fvcPct: nilai.fvcPct,
      fev1Pct: nilai.fev1Pct,
      ratioValue: ratio,
      ratioLln: reference.ratio ? reference.ratio.lln : null,
    });
  } else if (c.rasioTidakValid === true) {
    klasifikasi = {
      pattern: 'Tidak dapat dinilai',
      reason:
        'Kurva volume-waktu dari sensor aliran air belum plateau, sehingga FEV1 detik pertama tidak valid. ' +
        'Rasio dan pola tidak dipakai untuk menyimpulkan penyakit; ulangi dengan spirometer yang responsnya cepat.',
      lowFvc: false, lowFev1: false, lowRatio: false,
    };
  }

  const temuan = [];
  if (reference.fvc) temuan.push(`FVC ${fvc} L = ${nilai.fvcPct}% dari prediksi ${reference.fvc.predicted} L (LLN ${reference.fvc.lln} L).`);
  if (reference.fev1) temuan.push(`FEV1 ${fev1} L = ${nilai.fev1Pct}% dari prediksi ${reference.fev1.predicted} L (LLN ${reference.fev1.lln} L).`);
  if (ratio != null) temuan.push(`Rasio FEV1/FVC ${nilai.ratioPct}%${reference.ratio ? ` (prediksi ${bulat(reference.ratio.predicted * 100)}%, LLN ${bulat(reference.ratio.lln * 100)}%)` : ''}.`);
  temuan.push(spirogram.note);
  temuan.push(bronchodilator.note);

  return {
    available: true,
    source: c.source || 'petugas',
    reference,
    values: nilai,
    spirogram,
    bronchodilator,
    pattern: klasifikasi.pattern,
    patternReason: klasifikasi.reason,
    severity: keparahan,
    findings: temuan,
    limitations: [
      reference.ageClamped ? 'Usia di luar rentang rujukan GLI-2012 (3-95 tahun); prediksi dihitung dengan usia terdekat.' : null,
      nilai.bmi != null && nilai.bmi >= 30 ? 'Obesitas dapat menurunkan FVC melalui mekanika dinding dada.' : null,
      !spirogram.meetsMinimum ? 'Jumlah manuver yang memenuhi syarat <3, sehingga kualitas spirogram belum memadai.' : null,
      !bronchodilator.evaluated ? 'Reversibilitas tidak dapat dinilai tanpa FEV1 sebelum dan sesudah bronkodilator.' : null,
    ].filter(Boolean).join(' ') || 'Tidak ada keterbatasan tambahan pada data klinis yang diberikan.',
  };
}

module.exports = {
  predictPef,
  percentOfPredicted,
  zoneFromPercent,
  zoneFromAbsolute,
  zoneKeyFromDeviceStatus,
  resolveDeviceZone,
  calibratePefFromSamples,
  severityFromPercent,
  bmi,
  analyzeAttempts,
  gliReference,
  evaluateBronchodilator,
  evaluateSpirogram,
  classifyPattern,
  assessClinicalSpirometry,
};
