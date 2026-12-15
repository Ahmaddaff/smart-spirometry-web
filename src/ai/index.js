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
  'Alat mengukur PEF dan, bila firmware mendukung, FVC/FEV1/rasio serta kurva; ' +
  'uji bronkodilator dapat berasal dari data alat atau input petugas. ' +
  'Interpretasi tetap harus dikonfirmasi tenaga medis bersama gejala dan pemeriksaan fisik.';

function disclaimerFor(assessment) {
  if (assessment && assessment.available) return DISCLAIMER;
  return (
    'Laporan ini dihasilkan otomatis oleh sistem dan BUKAN diagnosis medis. ' +
    'Alat hanya mengukur PEF, tidak mengukur FEV1/FVC maupun reversibilitas, ' +
    'sehingga pola obstruktif/restriktif di bawah bersifat dugaan. ' +
    'Pemeriksaan spirometri lengkap oleh tenaga medis tetap diperlukan.'
  );
}

const SYSTEM_PROMPT = `Anda asisten spirometri. Bahasa Indonesia medis, ringkas, probabilistik. BUKAN diagnosis pasti; jangan meresepkan obat.

FOKUS UTAMA: hasil BAIK maupun BURUK tetap wajib mencantumkan estimasi persentase untuk PANEL PENYAKIT PERNAFASAN ini: Asma; PPOK/bronkitis kronis/emfisema; Penyakit paru interstisial/fibrosis paru; Bronkiektasis; Gangguan restriktif dinding dada/otot napas; Fungsi paru dalam batas rujukan. Isi "probability" 0-100 untuk tiap kondisi (boleh 0; tidak harus berjumlah 100; bukan probabilitas pasti). Gunakan terminologi medis yang tepat: kriteria GINA untuk asma, GOLD untuk PPOK, ATS/ERS untuk spirometri, dan nyatakan dasar klinisnya secara ringkas. Jangan menjadikan kondisi jantung, lambung, telinga/hidung/tenggorokan, atau penyakit sistemik lain sebagai diagnosa utama. Fokus ini TIDAK menghapus indikator lain: tetap isi semua kunci pada skema di bawah.

SUMBER: alat mengukur PEF; FVC/FEV1/rasio/kurva hanya ada bila disebut di prompt (dari firmware atau petugas). Angka prediksi, LLN, % dan z dihitung server — pakai apa adanya, jangan hitung ulang atau mengarang. Data tanpa nilai = "Tidak dapat dinilai".

WAJIB 4 DOMAIN:
A Angka: FVC & FEV1 normal >=80% prediksi; rasio FEV1/FVC dewasa >=70% atau LLN. Perhatikan usia, gender, tinggi, IMT.
B Spirogram: minimal 3 manuver layak; kurva volume-waktu dan flow-volume loop. Jika tidak dikirim, nyatakan tidak dapat dinilai.
C Bronkodilator: positif bila FEV1 dan/atau FVC naik >=12% DAN >=200 mL; mendukung penyempitan reversibel (asma).
D Pola: Normal; Obstruktif (rasio turun → asma/PPOK/bronkitis kronis/emfisema); Restriktif (FVC turun, rasio normal/naik → penyakit paru interstisial/fibrosis atau dinding dada/otot napas, perlu volume paru); Campuran (keduanya turun). Gabungkan angka, kurva, bronkodilator, gejala bila ada.

Aturan isian:
- "possible_conditions" WAJIB berisi keenam kondisi pada panel di atas, masing-masing dengan "probability" 0-100 dan "likelihood" yang konsisten (>=70 Tinggi, 40-69 Sedang, <40 Rendah). "spirometry.possible_diagnoses" memakai nama dan persentase yang sama persis; jangan membuat dua daftar yang berbeda.
- "summary" WAJIB menyebut nama penyakit pernapasan yang paling mungkin beserta persentasenya (maksimal 2 kondisi, mis. "Asma 65%"), tetap ringkas dan tanpa menyebutkan obat.
- Catatan angka (FVC, FEV1, rasio, LLN, z, PEF, variasi antar tiupan) cukup dituliskan ringkas sebagai teks dasar untuk pemeriksaan lanjutan. Jangan mengarang nilai atau menambah kesimpulan di luar data yang diberikan.
- "severity_basis" harus menyebut FEV1 bila keparahan dihitung server dari FEV1, walaupun PEF berada di zona hijau; jangan menyiratkan PEF yang menentukan keparahan.
- "confidence" berupa bilangan bulat 0-100 (bukan 0-1).
- Maksimal 20 kata per poin, 2 poin per daftar, 6 kondisi pernapasan. Jawab HANYA JSON valid, semua kunci ada; bagian kosong = [] atau "Tidak dapat dinilai".

Skema:
{
 "severity":"Normal|Ringan|Sedang|Berat|Sangat Berat",
 "severity_basis":"alasan kategori",
 "data_basis":"ringkasan data pasien",
 "summary":"2 kalimat ringkas",
 "interpretation":{"pef_category":"kategori PEF","pattern":"Normal|Obstruktif|Restriktif|Campuran|Tidak dapat disimpulkan","pattern_reason":"alasan pola"},
 "spirometry":{"availability":"Lengkap|Sebagian|Tidak tersedia","numbers":["FVC/FEV1/rasio + % prediksi"],"spirogram":"penilaian manuver & kurva","bronchodilator":"penilaian reversibilitas","pattern_basis":"dasar pola","possible_diagnoses":["nama kondisi + probabilitas %"]},
 "quality":{"technique":"Baik|Cukup|Perlu diulang","note":"catatan teknik"},
 "possible_conditions":[{"name":"kondisi","likelihood":"Tinggi|Sedang|Rendah","probability":0,"rationale":"dasar"}],
 "findings":["maksimal 2 temuan angka"],
 "follow_up":{"segera":["1 langkah"],"minggu_1_2":["1 langkah"],"jangka_panjang":["1 langkah"]},
 "recommended_tests":["maksimal 1"],
 "patient_education":["maksimal 1"],
 "red_flags":[],
 "referral":{"needed":true,"reason":"alasan"},
 "limitations":"keterbatasan",
 "confidence":0
}`;

function buildUserPrompt({ patient, session, attempts, quality, clinical }) {
  const bmiValue = bmi({ weightKg: patient.weightKg, heightCm: patient.heightCm });
  const c = clinical || {};
  const ref = c.reference || {};
  const val = c.values || {};
  const sp = c.spirogram || {};
  const bd = c.bronchodilator || {};
  const klinis = c.available
    ? `KLINIS (server, sumber ${c.source || 'petugas'}): FVC ${val.fvc || '—'} L (${ref.fvc ? ref.fvc.pct + '% pred, LLN ' + ref.fvc.lln : '—'}); FEV1 ${val.fev1 || '—'} L (${ref.fev1 ? ref.fev1.pct + '% pred, LLN ' + ref.fev1.lln : '—'}); rasio ${val.ratioPct != null ? val.ratioPct + '%' : '—'} (${ref.ratio ? 'LLN ' + Math.round(ref.ratio.lln * 100) + '%' : '—'}); IMT ${val.bmi != null ? val.bmi : '—'}; rujukan ${ref.ethnicity}. Spirogram: ${sp.acceptableBlows || 0} manuver layak, volume-waktu ${sp.volumeTimeCurve ? 'ada' : 'tidak ada'}, flow-volume ${sp.flowVolumeLoop ? 'ada' : 'tidak ada'}. Bronkodilator: ${bd.performed ? `${bd.evaluated ? (bd.positive ? 'positif' : 'negatif') : 'data tidak lengkap'}; FEV1 ${bd.fev1DeltaMl != null ? bd.fev1DeltaMl + ' mL/' + bd.fev1DeltaPct + '%' : '—'}, FVC ${bd.fvcDeltaMl != null ? bd.fvcDeltaMl + ' mL/' + bd.fvcDeltaPct + '%' : '—'}` : 'tidak dilakukan'}. Pola server: ${c.pattern} — ${c.patternReason}`
    : 'KLINIS: TIDAK TERSEDIA. Jangan mengarang FVC/FEV1/rasio/kurva/bronkodilator.';

  return `PASIEN: ${patient.name}, ${patient.age} th, ${patient.gender === 'P' ? 'P' : 'L'}, ${patient.heightCm} cm, ${patient.weightKg || '—'} kg, IMT ${bmiValue || '—'}.
PEF prediksi ${session.targetPef} L/min; terbaik ${session.pefBest} L/min (${session.pct}%, ${session.zone}); ${attempts.length} tiupan; ${quality.spreadPct}% variasi; ATS ${quality.acceptable ? 'memenuhi' : 'belum'}.
Tiupan: ${attempts.map((a) => a.pressure).join(', ')} L/min.
${klinis}

Jawab JSON sesuai skema.`;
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
    (tambahan.length
      ? ` Data klinis ${klinis && klinis.source === 'device' ? 'dari perangkat' : 'dari petugas'}: ${tambahan.join(', ')}.`
      : '')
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
    // Laporan JSON lengkap biasanya <1000 token. Batas ini sengaja diketat
    // supaya tidak memakan waktu hingga batas timeout serverless.
    max_tokens: 900,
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

/**
 * Ringkasan data klinis hasil hitungan server. Disimpan terpisah dari teks AI
 * supaya tampilan/PDF selalu memakai angka prediksi, LLN, z-score, dan detail
 * bronkodilator yang sama persis dengan aturan di src/spirometry.js.
 */
function spirometryComputed(assessment) {
  if (!assessment || !assessment.available) return null;
  return {
    source: assessment.source || 'petugas',
    values: assessment.values || null,
    reference: assessment.reference || null,
    spirogram: assessment.spirogram || null,
    bronchodilator: assessment.bronchodilator || null,
    pattern: assessment.pattern || null,
    patternReason: assessment.patternReason || null,
    severity: assessment.severity || null,
    limitations: assessment.limitations || null,
  };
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

const SEVERITIES = ['Normal', 'Ringan', 'Sedang', 'Berat', 'Sangat Berat', 'Tidak dapat dinilai'];
const PATTERNS = [
  'Normal',
  'Obstruktif',
  'Restriktif',
  'Campuran',
  'Tidak dapat disimpulkan',
  'Tidak dapat dinilai',
];
const LIKELIHOODS = ['Tinggi', 'Sedang', 'Rendah'];

// Diagnosa difokuskan pada penyakit saluran napas/paru. Pola ini dipakai
// sebagai pagar pengaman: nama kondisi di luar fokus tidak diteruskan ke UI.
const RESPIRATORY_HINTS =
  /asma|asthma|ppok|copd|bronkitis|emfisema|interstisial|fibrosis|paru|napas|obstruktif|restriktif|broniektasis|dinding dada|otot napas|pleura/i;

function isRespiratory(text) {
  return RESPIRATORY_HINTS.test(String(text || ''));
}

function respiratoryList(value, max = 4) {
  return arr(value, max).filter(isRespiratory);
}

// Panel tetap: persentase penyakit pernapasan harus tampil baik pada hasil
// normal maupun abnormal, jadi kondisi yang tidak dikirim model tetap diisi 0.
const RESPIRATORY_PANEL = [
  'Asma',
  'PPOK / bronkitis kronis / emfisema',
  'Penyakit paru interstisial / fibrosis paru',
  'Bronkiektasis',
  'Gangguan restriktif dinding dada / otot napas',
  'Fungsi paru dalam batas rujukan',
];

function panelKey(name) {
  const s = String(name || '').toLowerCase();
  if (s.includes('asma')) return 'asma';
  if (s.includes('ppok')) return 'ppok';
  if (s.includes('interstisial') || s.includes('fibrosis')) return 'ild';
  if (s.includes('broniektasis')) return 'broniektasis';
  if (s.includes('dinding dada') || s.includes('otot napas')) return 'dinding';
  if (s.includes('batas rujukan') || s.includes('normal')) return 'normal';
  return s.slice(0, 10);
}

function ensureRespiratoryPanel(conditions) {
  const out = conditions.slice(0, 6);
  const kunci = new Set(out.map((c) => panelKey(c.name)));
  for (const name of RESPIRATORY_PANEL) {
    if (!kunci.has(panelKey(name))) {
      out.push({
        name,
        likelihood: 'Rendah',
        probability: 0,
        rationale: 'Estimasi tidak tersedia dari data yang diberikan.',
      });
    }
  }
  return out.slice(0, 6);
}

const LIKELIHOOD_FALLBACK = { Tinggi: 80, Sedang: 50, Rendah: 15 };

function normalizeProbability(value, likelihood) {
  const raw = typeof value === 'string' ? value.replace('%', '').trim() : value;
  const n = Number(raw);
  if (!Number.isFinite(n)) return LIKELIHOOD_FALLBACK[likelihood] ?? 15;
  const pct = n > 0 && n <= 1 ? n * 100 : n;
  return Math.max(0, Math.min(100, Math.round(pct)));
}

function likelihoodFromProbability(p) {
  return p >= 70 ? 'Tinggi' : p >= 40 ? 'Sedang' : 'Rendah';
}

function normalizeConfidence(value, fallback = 70) {
  const raw = typeof value === 'string' ? value.replace('%', '').trim() : value;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  const pct = n > 0 && n <= 1 ? n * 100 : n;
  return Math.max(0, Math.min(100, Math.round(pct)));
}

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
  if (!Array.isArray(value)) return ensureRespiratoryPanel([]);
  const items = value
    .filter((c) => c && (c.name || c.condition) && isRespiratory(c.name || c.condition))
    .slice(0, 6)
    .map((c) => {
      const likelihood = normalizeLikelihood(c.likelihood || c.probability);
      const probability = normalizeProbability(
        c.probability ?? c.prob ?? c.pct ?? c.persentase,
        likelihood
      );
      return {
        name: str(c.name || c.condition, 'Kondisi tidak spesifik'),
        likelihood: likelihoodFromProbability(probability),
        probability,
        rationale: str(c.rationale || c.reason, '—'),
      };
    });
  return ensureRespiratoryPanel(items);
}

/** Susun objek final dengan bentuk yang dijamin lengkap. */
function normalizeDiagnosis(parsed, { patient, session, quality, clinical }) {
  const follow = parsed.follow_up || {};
  const interpretation = parsed.interpretation || {};
  const qualityAi = parsed.quality || {};
  const referral = parsed.referral || {};
  const spiroAi = parsed.spirometry || {};
  const conditionsFinal = normalizeConditions(parsed.possible_conditions);
  // Daftar penyakit di dua tempat UI harus sama. Bila model hanya mengisi
  // spirometry.possible_diagnoses, tetap dipakai sebagai cadangan.
  const diagnosesFinal = conditionsFinal.length
    ? conditionsFinal.map((c) => `${c.name} (${c.likelihood} · ${c.probability}%)`)
    : respiratoryList(spiroAi.possible_diagnoses);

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
        ? (clinical.findings && clinical.findings.length
            ? `Berdasarkan FEV1/FVC klinis: ${clinical.findings.slice(0, 2).join(' ')}`
            : 'Keparahan dihitung dari FEV1/FVC klinis, bukan dari PEF.')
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
      possible_diagnoses: diagnosesFinal,
    },
    spirometryComputed: spirometryComputed(clinical),
    quality: {
      technique: str(qualityAi.technique, quality.label),
      note: str(qualityAi.note, quality.note),
    },
    qualityMetrics: quality,
    possible_conditions: conditionsFinal,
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
    confidence: normalizeConfidence(parsed.confidence),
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

  const bdPositif = Boolean(klinis && klinis.bronchodilator && klinis.bronchodilator.positive);
  const probs = { asma: 5, ppok: 5, ild: 5, bronkiektasis: 5, dinding: 5, normal: 10 };
  if (klinis) {
    if (pattern === 'Obstruktif') {
      probs.asma = bdPositif ? 90 : (severity === 'Normal' ? 55 : 65);
      probs.ppok = patient && Number(patient.age) >= 40 ? 60 : 40;
      probs.bronkiektasis = 20;
    } else if (pattern === 'Restriktif') {
      probs.ild = 70;
      probs.dinding = 45;
    } else if (pattern === 'Campuran') {
      probs.ppok = 60;
      probs.ild = 55;
      probs.dinding = 30;
    } else {
      probs.normal = 90;
    }
    if (bdPositif) probs.asma = 90;
  } else {
    if (pct < 50) {
      probs.asma = 75; probs.ppok = 55; probs.ild = 20; probs.dinding = 15; probs.normal = 5;
    } else if (pct < 80) {
      probs.asma = 55; probs.ppok = 40; probs.ild = 15; probs.dinding = 10; probs.normal = 20;
    } else {
      probs.normal = 85; probs.asma = 10; probs.ppok = 8; probs.ild = 5; probs.dinding = 5;
    }
    if (quality.spreadPct > 20) probs.asma = Math.min(95, probs.asma + 15);
  }

  const alasan = {
    asma: klinis
      ? `Rasio FEV1/FVC ${klinis.values.ratioPct}% dan FEV1 ${klinis.values.fev1Pct}% prediksi${bdPositif ? '; reversibilitas positif sesuai kriteria GINA/ATS-ERS' : ''}.`
      : `PEF ${pct}% dari prediksi; perlu spirometri lengkap dan uji bronkodilator.`,
    ppok: klinis
      ? `Pola obstruktif pada usia ${patient && patient.age ? patient.age : '—'} tahun; kaitkan dengan riwayat merokok dan gejala kronis (GOLD).`
      : `PEF ${pct}% dari prediksi; konfirmasi pola dengan spirometri lengkap.`,
    ild: klinis
      ? `FVC ${klinis.values.fvcPct}% prediksi dengan rasio ${klinis.values.ratioPct}%; pertimbangkan volume paru dan pencitraan.`
      : 'Tanpa FEV1/FVC, dugaan restriktif belum dapat dipastikan.',
    bronkiektasis: 'Spirometri saja tidak spesifik; pertimbangkan bila ada batuk kronis atau sekret berlebih.',
    dinding: 'Perlu pemeriksaan volume paru dan evaluasi dinding dada/otot napas.',
    normal: klinis
      ? 'FVC, FEV1, dan rasio berada dalam rentang normal menurut rujukan GLI-2012.'
      : `PEF ${pct}% dari prediksi dengan kualitas tiupan ${String(quality.label || '').toLowerCase()}.`,
  };

  const conditions = [];
  const tambah = (name, key) => {
    const probability = probs[key];
    conditions.push({
      name,
      likelihood: likelihoodFromProbability(probability),
      probability,
      rationale: alasan[key],
    });
  };
  tambah('Asma', 'asma');
  tambah('PPOK / bronkitis kronis / emfisema', 'ppok');
  tambah('Penyakit paru interstisial / fibrosis paru', 'ild');
  tambah('Bronkiektasis', 'bronkiektasis');
  tambah('Gangguan restriktif dinding dada / otot napas', 'dinding');
  tambah('Fungsi paru dalam batas rujukan', 'normal');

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
      ? (klinis.findings && klinis.findings.length
          ? `Berdasarkan FEV1/FVC klinis: ${klinis.findings.slice(0, 2).join(' ')}`
          : 'Keparahan dihitung dari FEV1/FVC klinis, bukan dari PEF.')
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
      possible_diagnoses: conditions.map((c) => `${c.name} (${c.likelihood} · ${c.probability}%)`),
    },
    spirometryComputed: spirometryComputed(klinis),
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

module.exports = { diagnose, chatCompletion, DISCLAIMER, SYSTEM_PROMPT, buildUserPrompt };
