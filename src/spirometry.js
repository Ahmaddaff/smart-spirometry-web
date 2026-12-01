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

module.exports = {
  predictPef,
  percentOfPredicted,
  zoneFromPercent,
  severityFromPercent,
  bmi,
  analyzeAttempts,
};
