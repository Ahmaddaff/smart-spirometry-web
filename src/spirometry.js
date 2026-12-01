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
 * Klasifikasi zona berbasis PEF aktual vs prediksi pasien
 * (mengikuti konvensi asthma action plan: hijau >=80%, kuning 50-79%, merah <50%).
 */
function zoneFromPercent(pct) {
  if (!pct || pct <= 0) {
    return { key: 'menunggu', label: 'Menunggu Data...', short: 'Menunggu' };
  }
  if (pct >= 80) return { key: 'hijau', label: 'ZONA HIJAU (Normal)', short: 'Zona Hijau' };
  if (pct >= 50) return { key: 'kuning', label: 'ZONA KUNING (Restriksi Ringan)', short: 'Zona Kuning' };
  return { key: 'merah', label: 'ZONA MERAH (Obstruksi)', short: 'Zona Merah' };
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

module.exports = {
  predictPef,
  percentOfPredicted,
  zoneFromPercent,
  severityFromPercent,
  bmi,
};
