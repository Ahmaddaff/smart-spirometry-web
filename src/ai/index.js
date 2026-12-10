'use strict';

/**
 * Lapisan diagnosa AI.
 *
 * Semua provider yang didukung memakai protokol OpenAI Chat Completions,
 * jadi cukup satu adapter HTTP. Kalau tidak ada API key / panggilan gagal,
 * sistem otomatis turun ke mode "rule" (berbasis aturan persentase PEF)
 * dengan bentuk keluaran yang sama, supaya UI tidak perlu bercabang.
 */

const config = require('../config');
const {
  severityFromPercent,
  bmi,
  analyzeAttempts,
  assessClinicalSpirometry,
} = require('../spirometry');

const DISCLAIMER =
  'Laporan ini dihasilkan otomatis oleh sistem dan BUKAN diagnosis medis. ' +
  'Alat mengukur PEF; angka FVC, FEV1, rasio FEV1/FVC dan uji bronkodilator ' +
  'hanya dianalisis bila diisi oleh petugas. Interpretasi tetap harus ' +
  'dikonfirmasi tenaga medis bersama gejala dan pemeriksaan fisik.';

function disclaimerFor(assessment) {
  if (assessment && assessment.available) return DISCLAIMER;
  return (
    'Laporan ini dihasilkan otomatis oleh sistem dan BUKAN diagnosis medis. ' +
    'Alat hanya mengukur PEF, tidak mengukur FEV1/FVC maupun reversibilitas, ' +
    'sehingga pola obstruktif/restriktif di bawah bersifat dugaan. ' +
    'Pemeriksaan spirometri lengkap oleh tenaga medis tetap diperlukan.'
  );
}

const SYSTEM_PROMPT = `Anda adalah asisten analisis spirometri untuk membantu tenaga kesehatan menafsirkan hasil pemeriksaan fungsi paru.

SUMBER DATA (WAJIB DIPATUHI)
1. Perangkat IoT hanya mengukur PEF. Nilai FVC, FEV1, rasio FEV1/FVC, kurva spirogram, dan uji bronkodilator HANYA ada bila prompt menyebut data klinis yang diisi petugas.
2. Semua angka prediksi, LLN, persentase, dan z-score sudah dihitung server memakai rujukan GLI-2012. Pakai angka itu apa adanya. Jangan menghitung ulang dan jangan menggantinya.
3. Bila suatu data tidak diberikan, tulis "Tidak dapat dinilai" atau nyatakan keterbatasannya. Jangan pernah mengarang nilai, kurva, atau gejala.
4. Anda TIDAK BOLEH menegakkan diagnosis pasti (asma, PPOK, fibrosis paru, dll). Semua kesimpulan bersifat dugaan probabilistik. Jangan meresepkan obat, dosis, atau tindakan invasif.

EMPAT DOMAIN WAJIB DALAM INTERPRETASI

A. PARAMETER ANGKA UTAMA
- FVC: total volume udara yang diembuskan sekuatnya setelah inspirasi maksimal. Normal bila >=80% dari nilai prediksi.
- FEV1: volume yang keluar dalam detik pertama. Normal bila >=80% dari nilai prediksi.
- Rasio FEV1/FVC: kecepatan aliran udara. Pada dewasa normal umumnya >=70%; bila tersedia LLN, gunakan LLN sebagai rujukan utama.
- Bandingkan dengan prediksi sesuai usia, jenis kelamin, tinggi badan, dan berat/IMT. IMT >=30 dapat menurunkan FVC lewat mekanika dinding dada.

B. GRAFIK SPIROGRAM
- Spirogram yang baik berasal dari minimal 3 manuver yang memenuhi syarat kualitas.
- Kurva volume-waktu dan flow-volume loop membantu melihat kelancaran aliran udara dan bentuk ekspirasi.
- Nilai kecukupan jumlah tiupan dan ketersediaan kedua kurva. Bila kurva tidak dikirim, nyatakan tidak dapat dinilai, jangan membayangkan bentuk kurva.

C. RESPONS BRONKODILATOR (UJI REVERSIBILITAS)
- Positif bila FEV1 dan/atau FVC naik >=12% DAN >=200 mL dari nilai sebelum obat.
- Reversibilitas positif mendukung penyempitan saluran napas yang dapat membaik, misalnya asma.
- Bila uji tidak dilakukan atau data sebelum/sesudah tidak lengkap, nyatakan tidak dapat dinilai.

D. POLA HASIL DAN KEMUNGKINAN DIAGNOSIS
- Normal: FVC dan rasio FEV1/FVC dalam rentang normal.
- Obstruktif: rasio FEV1/FVC menurun, sering disertai FEV1 turun — aliran udara terhambat; misalnya asma atau PPOK (bronkitis kronis, emfisema).
- Restriktif: FVC turun dengan rasio FEV1/FVC normal atau naik — pengembangan paru berkurang; misalnya fibrosis paru atau kelainan dinding dada/otot, perlu dikonfirmasi volume paru.
- Campuran: FVC, FEV1, dan rasio FEV1/FVC semuanya turun.
- Gabungkan angka, kualitas grafik, uji bronkodilator, serta gejala/pemeriksaan fisik bila ada. Sebutkan kemungkinan diagnosis dengan bahasa probabilistik.

KETERKAITAN DATA (WAJIB)
- Setiap kesimpulan harus ditelusur ke angka pada prompt: usia, jenis kelamin, tinggi, berat/IMT, PEF, dan angka klinis bila ada.
- Cantumkan angka yang dipakai di "severity_basis", "findings", "spirometry", atau "rationale".
- Bedakan dengan jujur temuan yang didukung data dari dugaan.

GAYA BAHASA
5. Bahasa Indonesia medis yang jelas, ringkas, profesional. Setiap poin maksimal 20 kata, maksimal 4 poin per daftar.
6. Gunakan "konsisten dengan", "mencurigakan ke arah", "perlu dikonfirmasi".

KELUARAN
7. Jawab HANYA objek JSON valid. Tanpa markdown, tanpa teks pembuka atau penutup.
8. Semua kunci wajib ada. Bagian yang tidak relevan diisi array kosong atau "Tidak dapat dinilai".

Skema JSON:
{
  "severity": "Normal" | "Ringan" | "Sedang" | "Berat" | "Sangat Berat",
  "severity_basis": "alasan singkat penetapan kategori",
  "data_basis": "ringkasan data pasien dan angka yang dipakai",
  "summary": "3-4 kalimat ringkas tentang fungsi paru pasien",
  "interpretation": {
    "pef_category": "kategori PEF terhadap prediksi",
    "pattern": "Normal" | "Obstruktif" | "Restriktif" | "Campuran" | "Tidak dapat disimpulkan",
    "pattern_reason": "alasan singkat pemilihan pola"
  },
  "spirometry": {
    "availability": "Lengkap" | "Sebagian" | "Tidak tersedia",
    "numbers": ["temuan FVC/FEV1/rasio dengan angka dan % prediksi"],
    "spirogram": "penilaian jumlah manuver dan kurva volume-waktu / flow-volume",
    "bronchodilator": "penilaian respons reversibilitas atau keterangan tidak dilakukan",
    "pattern_basis": "alasan pola berdasarkan keempat domain",
    "possible_diagnoses": ["kemungkinan kondisi dengan tingkat keyakinan"]
  },
  "quality": {
    "technique": "Baik" | "Cukup" | "Perlu diulang",
    "note": "konsistensi dan reprodusibilitas tiupan"
  },
  "possible_conditions": [
    { "name": "nama kondisi", "likelihood": "Tinggi" | "Sedang" | "Rendah", "rationale": "dasar penilaian" }
  ],
  "findings": ["temuan interpretatif berbasis angka"],
  "follow_up": {
    "segera": ["tindakan dalam 24-48 jam"],
    "minggu_1_2": ["tindakan dalam 1-2 minggu"],
    "jangka_panjang": ["pemantauan jangka panjang"]
  },
  "recommended_tests": ["pemeriksaan penunjang yang disarankan"],
  "patient_education": ["penjelasan sederhana untuk pasien awam"],
  "red_flags": ["gejala bahaya yang memerlukan rujukan segera"],
  "referral": { "needed": true, "reason": "alasan rujukan" },
  "limitations": "apa yang tidak dapat disimpulkan dari pemeriksaan ini",
  "confidence": 0-100
}`;

function buildUserPrompt({ patient, session, attempts, quality, clinical }) {
  const bmiValue = bmi({ weightKg: patient.weightKg, heightCm: patient.heightCm });
  const attemptLines = attempts.length
    ? attempts
        .map(
          (a) =>
            `- Tiupan ${a.attemptNo}: ${a.pressure} L/min (${a.pct}% dari prediksi, ${a.zone})`
        )
        .join('\n')
    : '- (belum ada)';

  const c = clinical || {};
  const ref = c.reference || {};
  const val = c.values || {};
  const sp = c.spirogram || {};
  const bd = c.bronchodilator || {};
  const klinis = c.available
    ? `DATA SPIROMETRI KLINIS (diisi petugas; sudah diverifikasi server)
- FVC: ${val.fvc != null ? val.fvc + ' L' : 'Tidak diisi'}
- FEV1: ${val.fev1 != null ? val.fev1 + ' L' : 'Tidak diisi'}
- Rasio FEV1/FVC: ${val.ratioPct != null ? val.ratioPct + '%' : 'Tidak diisi'}
- Suku/rujukan GLI-2012: ${ref.ethnicity}${ref.ageClamped ? ' (usia di-clamp ke rentang 3-95)' : ''}
- Prediksi FVC: ${ref.fvc ? ref.fvc.predicted + ' L' : '—'} (LLN ${ref.fvc ? ref.fvc.lln + ' L' : '—'}, ${ref.fvc ? ref.fvc.pct + '% prediksi' : '—'}, z ${ref.fvc ? ref.fvc.z : '—'})
- Prediksi FEV1: ${ref.fev1 ? ref.fev1.predicted + ' L' : '—'} (LLN ${ref.fev1 ? ref.fev1.lln + ' L' : '—'}, ${ref.fev1 ? ref.fev1.pct + '% prediksi' : '—'}, z ${ref.fev1 ? ref.fev1.z : '—'})
- Prediksi rasio: ${ref.ratio ? Math.round(ref.ratio.predicted * 100) + '%' : '—'} (LLN ${ref.ratio ? Math.round(ref.ratio.lln * 100) + '%' : '—'})
- IMT: ${val.bmi != null ? val.bmi : 'Tidak diisi'}
- Spirogram: ${sp.acceptableBlows || 0} manuver memenuhi syarat (minimal 3); volume-waktu ${sp.volumeTimeCurve ? 'ada' : 'tidak ada'}; flow-volume loop ${sp.flowVolumeLoop ? 'ada' : 'tidak ada'}; kecukupan ${sp.adequacy || '—'}
- Uji bronkodilator: ${bd.performed ? `${bd.evaluated ? (bd.positive ? 'POSITIF' : 'negatif') : 'data tidak lengkap'}; FEV1 ${bd.fev1DeltaMl != null ? bd.fev1DeltaMl + ' mL (' + bd.fev1DeltaPct + '%)' : '—'}; FVC ${bd.fvcDeltaMl != null ? bd.fvcDeltaMl + ' mL (' + bd.fvcDeltaPct + '%)' : '—'}` : 'tidak dilakukan'}
- Klasifikasi pola sesuai server: ${c.pattern || 'Tidak dapat dinilai'} — ${c.patternReason || ''}
- Ringkasan hitungan server: ${(c.findings || []).join(' | ')}
- Keterbatasan data klinis: ${c.limitations || '—'}

Gunakan klasifikasi pola dan angka di atas sebagai acuan. Jangan mengubah angka.` : `DATA SPIROMETRI KLINIS: TIDAK TERSEDIA. Perangkat hanya mengukur PEF. Jangan mengarang FVC, FEV1, rasio FEV1/FVC, bentuk kurva, atau hasil bronkodilator. Nyatakan tidak dapat dinilai.`;

  return `DATA PASIEN
- Nama: ${patient.name}
- Usia: ${patient.age} tahun
- Jenis kelamin: ${patient.gender === 'P' ? 'Perempuan' : 'Laki-laki'}
- Tinggi badan: ${patient.heightCm} cm
- Berat badan: ${patient.weightKg ? patient.weightKg + ' kg' : 'tidak diisi'}
- IMT: ${bmiValue ? bmiValue + ' kg/m2' : 'tidak dihitung'}

NILAI PREDIKSI
- PEF prediksi (Knudson): ${session.targetPef} L/min

${klinis}

HASIL PENGUKURAN (${attempts.length} tiupan)
${attemptLines}

RINGKASAN ANGKA
- PEF terbaik: ${session.pefBest} L/min
- Persentase terhadap prediksi: ${session.pct}%
- Zona: ${session.zone}
- Rentang antar tiupan: ${quality.spread} L/min (${quality.spreadPct}%)
- Selisih dua tiupan terbaik: ${quality.bestTwoGap} L/min (${quality.bestTwoGapPct}%)
- Tren: ${quality.trend}
- Status reprodusibilitas ATS/ERS: ${quality.acceptable ? 'memenuhi' : 'belum memenuhi'} (${quality.label})

Berikan laporan interpretasi lengkap dalam format JSON sesuai skema.`;
}

/**
 * Ringkasan data pasien yang dipakai sebagai dasar penilaian.
 * Dihitung server-side supaya teksnya selalu sesuai input pasien,
 * bukan bergantung pada ringkasan buatan model.
 */
function buildDataBasis({ patient, session }) {
  const p = patient || {};
  const klinis = session && session.clinical;
  const tambahan = [];
  if (klinis && (klinis.fvc != null || klinis.fev1 != null)) {
    if (klinis.fvc != null) tambahan.push(`FVC ${klinis.fvc} L`);
    if (klinis.fev1 != null) tambahan.push(`FEV1 ${klinis.fev1} L`);
    if (klinis.fev1FvcRatio != null) tambahan.push(`rasio ${Math.round(klinis.fev1FvcRatio * 100)}%`);
  }
  const gender = p.gender === 'P' ? 'Perempuan' : p.gender === 'L' ? 'Laki-laki' : 'Gender tidak diisi';
  const bagian = [
    gender,
    p.age != null && p.age !== '' ? `${p.age} tahun` : 'Usia tidak diisi',
    p.heightCm != null && p.heightCm !== '' ? `${p.heightCm} cm` : 'Tinggi tidak diisi',
    p.weightKg ? `${p.weightKg} kg` : 'Berat tidak diisi',
  ];
  const imt = bmi({ weightKg: p.weightKg, heightCm: p.heightCm });
  if (imt) bagian.push(`IMT ${imt}`);
  return (
    `${bagian.join(', ')}; PEF terbaik ${session.pefBest} dari prediksi ` +
    `${session.targetPef} L/min (${session.pct}%), ${session.attemptCount || 0} tiupan.` +
    (tambahan.length ? ` Data klinis: ${tambahan.join(', ')}.` : '')
  );
}

// ------------------------------------------------------------------
// HTTP ke provider
// ------------------------------------------------------------------

const FRIENDLY_ERRORS = {
  401: 'API key tidak valid atau kedaluwarsa. Periksa kembali key di .env.',
  402: 'Saldo/kredit akun habis. Isi ulang di halaman Billing.',
  403: 'Akses ditolak. Key mungkin belum punya izin untuk model ini.',
  404: 'Model atau endpoint tidak ditemukan. Cek AI_MODEL / AI_BASE_URL.',
};

// Kode error spesifik GLM/Z.AI (dikirim di dalam body JSON)
const GLM_ERROR_CODES = {
  1113: 'Saldo akun habis / tidak ada paket kuota untuk model ini. Pakai model gratis (glm-4.5-flash) atau isi ulang di halaman Billing.',
  1211: 'Nama model tidak dikenal. Cek nilai AI_MODEL.',
  1305: 'Layanan model sedang overload. Coba lagi beberapa saat.',
  1000: 'Autentikasi gagal. Periksa API key.',
  1001: 'API key tidak valid.',
};

async function chatCompletion({ messages, timeoutMs, providerConfig = config.ai }) {
  const { baseUrl, model, apiKey, provider } = providerConfig;
  if (!baseUrl) throw new Error('AI_BASE_URL belum diatur untuk provider custom');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs || 90000);

  const payload = {
    model,
    messages,
    temperature: 0.2,
    // Model Flash GLM adalah "thinking model": sebagian token dipakai untuk
    // reasoning sebelum menjawab, jadi batas ini dibuat lega.
    max_tokens: 2200,
    stream: false,
  };

  // Parameter khusus GLM; provider lain menolak field yang tidak dikenal.
  if (String(provider).startsWith('glm')) {
    payload.thinking = { type: providerConfig.thinking ? 'enabled' : 'disabled' };
  }

  // Gemini 3.x Flash punya thinking aktif secara default. "low" adalah level
  // terendah yang didukung gemini-3.8-flash (minimal tidak didukung).
  if (provider === 'gemini' && providerConfig.reasoningEffort) {
    payload.reasoning_effort = providerConfig.reasoningEffort;
  }

  try {
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
        // Diminta dokumentasi Z.AI; aman untuk provider lain
        'Accept-Language': 'en-US,en',
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    const text = await res.text();
    if (!res.ok) {
      let apiCode = null;
      try {
        apiCode = JSON.parse(text)?.error?.code ?? null;
      } catch {
        /* body bukan JSON */
      }

      // Kode numerik di atas spesifik GLM/Z.AI; jangan dipakai untuk provider lain.
      const codeMsg =
        apiCode != null && String(provider).startsWith('glm')
          ? GLM_ERROR_CODES[String(apiCode)]
          : null;
      if (codeMsg) throw new Error(`${codeMsg} (HTTP ${res.status}, code ${apiCode})`);

      const friendly = FRIENDLY_ERRORS[res.status];
      if (friendly) throw new Error(`${friendly} (HTTP ${res.status})`);

      if (res.status === 429) {
        throw new Error('Kuota atau rate limit tercapai. Coba lagi nanti. (HTTP 429)');
      }
      throw new Error(`HTTP ${res.status} ${res.statusText}: ${text.slice(0, 300)}`);
    }

    let json;
    try {
      json = JSON.parse(text);
    } catch {
      throw new Error(`Respons bukan JSON: ${text.slice(0, 200)}`);
    }

    const content = json?.choices?.[0]?.message?.content ?? json?.choices?.[0]?.text ?? '';
    if (!content) throw new Error('Respons AI kosong');

    return { content, usage: json.usage || null };
  } finally {
    clearTimeout(timer);
  }
}

/** Ambil objek JSON dari teks yang mungkin dibungkus markdown / kalimat. */
function parseJsonLoose(text) {
  if (!text) return null;
  const cleaned = text
    .replace(/^\uFEFF/, '')
    .replace(/```json/gi, '')
    .replace(/```/g, '')
    .trim();

  try {
    return JSON.parse(cleaned);
  } catch {
    /* lanjut ke ekstraksi */
  }

  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) return null;

  try {
    return JSON.parse(cleaned.slice(start, end + 1));
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------
// Normalisasi keluaran
// ------------------------------------------------------------------

function str(value, fallback = '') {
  if (value == null) return fallback;
  const s = String(value).trim();
  return s || fallback;
}

function arr(value, max = 4) {
  if (Array.isArray(value)) {
    return value.map((v) => str(v)).filter(Boolean).slice(0, max);
  }
  if (typeof value === 'string' && value.trim()) {
    return value
      .split(/\n|;/)
      .map((v) => v.replace(/^[-*\d.\s]+/, '').trim())
      .filter(Boolean)
      .slice(0, max);
  }
  return [];
}

const SEVERITIES = ['Normal', 'Ringan', 'Sedang', 'Berat', 'Sangat Berat'];
const PATTERNS = [
  'Normal',
  'Obstruktif',
  'Restriktif',
  'Campuran',
  'Tidak dapat disimpulkan',
  'Tidak dapat dinilai',
];
const LIKELIHOODS = ['Tinggi', 'Sedang', 'Rendah'];

function normalizeSeverity(value, pct) {
  const found = SEVERITIES.find((s) => String(value || '').toLowerCase() === s.toLowerCase());
  return found || severityFromPercent(pct);
}

function normalizePattern(value) {
  return PATTERNS.find((p) => String(value || '').toLowerCase() === p.toLowerCase()) ||
    'Tidak dapat disimpulkan';
}

function normalizeLikelihood(value) {
  return LIKELIHOODS.find((l) => String(value || '').toLowerCase() === l.toLowerCase()) || 'Rendah';
}

function normalizeConditions(value) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((c) => c && (c.name || c.condition))
    .slice(0, 5)
    .map((c) => ({
      name: str(c.name || c.condition, 'Kondisi tidak spesifik'),
      likelihood: normalizeLikelihood(c.likelihood || c.probability),
      rationale: str(c.rationale || c.reason, '—'),
    }));
}

/** Susun objek final dengan bentuk yang dijamin lengkap. */
function normalizeDiagnosis(parsed, { patient, session, quality, clinical }) {
  const follow = parsed.follow_up || {};
  const interpretation = parsed.interpretation || {};
  const qualityAi = parsed.quality || {};
  const referral = parsed.referral || {};
  const spiroAi = parsed.spirometry || {};

  // Pola dan keparahan klinis dihitung server-side dari aturan yang sama
  // dengan prompt. AI tidak boleh mengubahnya lewat keluaran bebas.
  const polaFinal = clinical && clinical.available
    ? normalizePattern(clinical.pattern)
    : normalizePattern(interpretation.pattern);
  const keparahanFinal = clinical && clinical.severity
    ? clinical.severity
    : normalizeSeverity(parsed.severity, session.pct);

  return {
    severity: keparahanFinal,
    severity_basis: str(
      parsed.severity_basis,
      clinical && clinical.available
        ? (clinical.findings || []).slice(0, 2).join(' ')
        : `PEF ${session.pct}% dari nilai prediksi.`
    ),
    data_basis: str(parsed.data_basis, buildDataBasis({ patient, session })),
    summary: str(parsed.summary, 'Tidak ada ringkasan dari model.'),
    interpretation: {
      pef_category: str(interpretation.pef_category, `${session.pct}% dari prediksi`),
      pattern: polaFinal,
      pattern_reason: str(
        interpretation.pattern_reason,
        clinical && clinical.available
          ? clinical.patternReason
          : 'Tidak dapat dinilai dari data PEF saja.'
      ),
    },
    spirometry: {
      availability: clinical && clinical.available
        ? (clinical.values && clinical.values.fvc != null && clinical.values.fev1 != null ? 'Lengkap' : 'Sebagian')
        : 'Tidak tersedia',
      numbers: arr(spiroAi.numbers || (clinical && clinical.available ? clinical.findings.slice(0, 3) : []), 5),
      spirogram: str(
        spiroAi.spirogram,
        clinical && clinical.spirogram ? clinical.spirogram.note : 'Kurva spirogram tidak dikirim.'
      ),
      bronchodilator: str(
        spiroAi.bronchodilator,
        clinical && clinical.bronchodilator ? clinical.bronchodilator.note : 'Uji bronkodilator tidak dilakukan.'
      ),
      pattern_basis: str(spiroAi.pattern_basis, clinical && clinical.available ? clinical.patternReason : ''),
      possible_diagnoses: arr(spiroAi.possible_diagnoses),
    },
    quality: {
      technique: str(qualityAi.technique, quality.label),
      note: str(qualityAi.note, quality.note),
    },
    qualityMetrics: quality,
    possible_conditions: normalizeConditions(parsed.possible_conditions),
    findings: arr(parsed.findings, 5),
    follow_up: {
      segera: arr(follow.segera || follow.immediate),
      minggu_1_2: arr(follow.minggu_1_2 || follow.short_term),
      jangka_panjang: arr(follow.jangka_panjang || follow.long_term),
    },
    recommended_tests: arr(parsed.recommended_tests),
    patient_education: arr(parsed.patient_education),
    red_flags: arr(parsed.red_flags),
    referral: {
      needed: Boolean(referral.needed ?? referral.perlu),
      reason: str(referral.reason || referral.alasan, '—'),
    },
    limitations: str(
      parsed.limitations,
      clinical && clinical.available
        ? clinical.limitations
        : 'Alat ini hanya mengukur PEF, bukan spirometri lengkap.'
    ),
    confidence: Math.max(0, Math.min(100, Number(parsed.confidence) || 70)),
  };
}

// ------------------------------------------------------------------
// Diagnosa berbasis aturan (tanpa AI)
// ------------------------------------------------------------------

function ruleBasedDiagnosis({ patient, session, attempts, quality, note, clinical }) {
  const pct = Number(session.pct) || 0;
  const klinis = clinical && clinical.available ? clinical : null;
  const severity = klinis && klinis.severity ? klinis.severity : severityFromPercent(pct);

  let pattern;
  let patternReason;
  if (klinis) {
    pattern = klinis.pattern;
    patternReason = klinis.patternReason;
  } else if (pct >= 80) {
    pattern = 'Normal';
    patternReason = 'PEF mencapai ambang normal terhadap prediksi; FEV1/FVC tidak diukur sehingga bersifat dugaan.';
  } else {
    pattern = 'Obstruktif';
    patternReason = 'PEF rendah dapat mencerminkan hambatan aliran udara, namun restriksi juga mungkin tanpa FEV1/FVC.';
  }

  const conditions = [];
  const tambah = (name, likelihood, rationale) => conditions.push({ name, likelihood, rationale });
  if (klinis) {
    if (pattern === 'Obstruktif') {
      tambah('Penyempitan saluran napas (asma / PPOK)', severity === 'Normal' ? 'Sedang' : 'Tinggi',
        `Rasio FEV1/FVC ${klinis.values.ratioPct}% dengan FEV1 ${klinis.values.fev1Pct}% prediksi.`);
      tambah('PPOK — bronkitis kronis / emfisema', 'Sedang', 'Perlu dikaitkan dengan riwayat merokok, usia, dan gejala kronis.');
    } else if (pattern === 'Restriktif') {
      tambah('Gangguan restriktif (fibrosis paru / dinding dada / otot)', 'Sedang',
        `FVC ${klinis.values.fvcPct}% prediksi dengan rasio FEV1/FVC ${klinis.values.ratioPct}%.`);
    } else if (pattern === 'Campuran') {
      tambah('Gangguan campuran obstruktif-restriktif', 'Tinggi',
        `FVC ${klinis.values.fvcPct}% dan rasio ${klinis.values.ratioPct}% keduanya menurun.`);
    } else {
      tambah('Fungsi paru dalam batas rujukan', 'Rendah', 'FVC, FEV1, dan rasio berada dalam rentang normal.');
    }
    if (klinis.bronchodilator.positive) {
      tambah('Penyempitan saluran napas reversibel (misalnya asma)', 'Tinggi', klinis.bronchodilator.note);
    }
  } else {
    if (pct < 80) {
      tambah('Gangguan obstruktif (asma / PPOK)', pct < 50 ? 'Tinggi' : 'Sedang',
        `PEF ${pct}% dari prediksi; perlu konfirmasi spirometri.`);
      tambah('Gangguan restriktif', 'Rendah', 'Tidak dapat dipastikan tanpa volume paru.');
    }
    if (quality.spreadPct > 20) {
      tambah('Variabilitas berlebihan (kemungkinan asma tidak terkontrol)', 'Rendah',
        `Rentang antar tiupan ${quality.spreadPct}%.`);
    }
  }

  const butuhRujukan = klinis
    ? pattern !== 'Normal' || severity !== 'Normal' || klinis.bronchodilator.positive === true
    : pct < 80;

  const followUp = {
    segera:
      (klinis && butuhRujukan) || (!klinis && pct < 50)
        ? [
            'Rujuk ke fasilitas kesehatan untuk evaluasi fungsi paru.',
            'Nilai ulang setelah pemberian bronkodilator bila tersedia.',
          ]
        : ['Ulangi pengukuran dengan teknik yang benar dan istirahat 2 menit antar tiupan.'],
    minggu_1_2: [
      klinis ? 'Konfirmasi pola dengan spirometri lengkap dan pemeriksaan fisik.' : 'Lakukan spirometri lengkap (FEV1, FVC, rasio FEV1/FVC).',
      'Catat PEF harian pagi dan malam selama 1-2 minggu.',
    ],
    jangka_panjang: [
      'Pantau tren PEF berkala dan bandingkan dengan nilai prediksi.',
      'Kendalikan faktor risiko: rokok, paparan debu, berat badan berlebih.',
    ],
  };

  const findings = [
    `PEF terbaik ${session.pefBest} L/min, yaitu ${pct}% dari nilai prediksi ${session.targetPef} L/min.`,
    ...(klinis ? klinis.findings : [
      `Nilai ini berada pada ${session.zone}.`,
      `Rentang antar tiupan ${quality.spread} L/min (${quality.spreadPct}%), tren ${quality.trend}.`,
    ]),
  ];

  return {
    provider: 'rule',
    model: 'rule-engine',
    mode: 'rule',
    severity,
    severity_basis: klinis
      ? (klinis.findings || []).slice(0, 2).join(' ')
      : `PEF terbaik ${session.pefBest} L/min = ${pct}% dari prediksi ${session.targetPef} L/min.`,
    data_basis: buildDataBasis({ patient, session }),
    summary:
      `PEF terbaik ${session.pefBest} L/min (${pct}% prediksi) untuk ${patient.name}, ` +
      `${patient.age} tahun. Kategori ${severity} dengan pola ${pattern.toLowerCase()}. ` +
      (note
        ? 'Hasil dihitung dengan aturan klinis standar karena layanan analisis AI sementara tidak tersedia; angka dan zona tetap valid.'
        : klinis
          ? 'Dihitung dengan aturan spirometri klinis standar.'
          : 'Dihitung dengan aturan persentase PEF.'),
    interpretation: { pef_category: `${pct}% dari prediksi`, pattern, pattern_reason: patternReason },
    spirometry: {
      availability: klinis ? (klinis.values.fvc != null && klinis.values.fev1 != null ? 'Lengkap' : 'Sebagian') : 'Tidak tersedia',
      numbers: klinis ? klinis.findings.slice(0, 3) : [],
      spirogram: klinis ? klinis.spirogram.note : 'Kurva spirogram tidak dikirim.',
      bronchodilator: klinis ? klinis.bronchodilator.note : 'Uji bronkodilator tidak dilakukan.',
      pattern_basis: patternReason,
      possible_diagnoses: conditions.map((c) => `${c.name} (${c.likelihood})`),
    },
    quality: { technique: quality.label, note: quality.note },
    qualityMetrics: quality,
    possible_conditions: conditions,
    findings,
    follow_up: followUp,
    recommended_tests: [
      klinis ? 'Konfirmasi dengan spirometri lengkap bila pola masih meragukan.' : 'Spirometri lengkap dengan uji bronkodilator.',
      'Peak flow diary harian minimal 1 minggu.',
    ],
    patient_education: [
      'Nilai tiupan Anda dibandingkan dengan perkiraan normal sesuai usia dan tinggi badan.',
      'Teknik meniup yang benar membuat hasil lebih dapat dipercaya.',
    ],
    red_flags:
      (klinis && severity === 'Sangat Berat') || (!klinis && pct < 50)
        ? [
            'Sesak berat atau sulit berbicara satu kalimat penuh.',
            'Bibir/kuku kebiruan, atau penggunaan otot bantu napas.',
          ]
        : [],
    referral: {
      needed: butuhRujukan,
      reason: butuhRujukan
        ? 'Temuan klinis perlu dikonfirmasi dengan spirometri lengkap oleh tenaga medis.'
        : 'Tidak ada indikasi rujukan mendesak dari data yang tersedia.',
    },
    limitations: klinis
      ? klinis.limitations
      : 'Alat hanya mengukur PEF; FEV1, FVC, dan reversibilitas tidak dinilai sehingga pola obstruktif/restriktif bersifat dugaan.',
    confidence: klinis ? 70 : 55,
    disclaimer: disclaimerFor(klinis),
    note: note || null,
    latencyMs: 0,
  };
}

// ------------------------------------------------------------------
// Entry point
// ------------------------------------------------------------------

/**
 * Jalankan diagnosa.
 * Selalu mengembalikan objek (tidak pernah throw) supaya UI selalu punya hasil.
 */
async function diagnose({ patient, session, attempts }) {
  const startedAt = Date.now();
  const quality = analyzeAttempts(attempts);
  const clinical = await assessClinicalSpirometry({
    patient,
    clinical: session && session.clinical,
  });
  const messages = [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: buildUserPrompt({ patient, session, attempts, quality, clinical }) },
  ];

  // Urutan: provider utama -> cadangan sesuai AI_FALLBACKS -> mode aturan.
  const candidates = [config.ai, ...(config.aiFallbacks || [])].filter((p) => p && p.enabled);
  const errors = [];
  const digest = () => errors.join(' | ').slice(0, 280);

  if (!candidates.length) {
    return ruleBasedDiagnosis({
      patient,
      session,
      attempts,
      quality,
      clinical,
      note: 'Layanan AI belum dikonfigurasi pada server ini, sehingga hasil dihitung dengan aturan standar.',
    });
  }

  for (const provider of candidates) {
    try {
      const { content } = await chatCompletion({
        messages,
        timeoutMs: provider.timeoutMs,
        providerConfig: provider,
      });

      const parsed = parseJsonLoose(content);
      if (!parsed) throw new Error('Format JSON dari AI tidak dapat dibaca');

      return {
        provider: provider.provider,
        model: provider.model,
        mode: 'ai',
        ...normalizeDiagnosis(parsed, { patient, session, quality, clinical }),
        disclaimer: disclaimerFor(clinical),
        // Ringkasan yang ramah pasien. Detail teknis provider hanya ditulis
        // ke log server, tidak pernah ditampilkan ke pengguna.
        note: errors.length ? 'Provider utama sedang tidak tersedia, hasil dihitung dengan model cadangan.' : null,
        latencyMs: Date.now() - startedAt,
      };
    } catch (err) {
      errors.push(`${provider.provider}: ${err.message}`);
      console.warn(
        `[AI] ${provider.provider}/${provider.model} gagal: ${err.message}. Mencoba cadangan berikutnya...`
      );
    }
  }

  console.error('[AI] semua provider gagal, memakai mode aturan:', digest());
  return ruleBasedDiagnosis({
    patient,
    session,
    attempts,
    quality,
    clinical,
    // Pesan untuk pasien: menyebut layanan sedang sibuk, bukan dump error.
    note: 'Layanan AI sedang sangat banyak dipakai sehingga tidak dapat dianalisis. Hasil dihitung dengan aturan standar. Silakan coba lagi beberapa saat lagi.',
    // Detail teknis disimpan terpisah agar tidak tampil ke pasien.
    debugNote: digest(),
  });
}

module.exports = { diagnose, chatCompletion, DISCLAIMER };
