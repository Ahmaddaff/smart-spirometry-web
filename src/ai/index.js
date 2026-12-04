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
const { severityFromPercent, bmi, analyzeAttempts } = require('../spirometry');

const DISCLAIMER =
  'Laporan ini dihasilkan otomatis oleh sistem dan BUKAN diagnosis medis. ' +
  'Alat hanya mengukur PEF, tidak mengukur FEV1/FVC maupun reversibilitas, ' +
  'sehingga pola obstruktif/restriktif di bawah bersifat dugaan. ' +
  'Pemeriksaan spirometri lengkap oleh tenaga medis tetap diperlukan.';

const SYSTEM_PROMPT = `Anda adalah asisten analisis spirometri untuk membantu tenaga kesehatan menafsirkan hasil pemeriksaan Peak Expiratory Flow (PEF) dari spirometer IoT sederhana.

BATASAN ALAT (WAJIB DIPATUHI)
1. Alat hanya mengukur PEF. Tidak ada FEV1, FVC, rasio FEV1/FVC, maupun uji bronkodilator.
2. Karena itu Anda TIDAK BOLEH menegakkan diagnosis pasti (asma, PPOK, fibrosis paru, dll). Semua kesimpulan bersifat dugaan probabilistik.
3. Jangan pernah meresepkan obat, dosis, atau tindakan invasif.
4. Jangan mengarang nilai normal yang tidak diberikan. Gunakan hanya data pada prompt.

CARA MENILAI
5. Bandingkan PEF terbaik dengan PEF prediksi (Knudson) berdasarkan usia, jenis kelamin, tinggi badan.
6. Terapkan zona asthma action plan: >=80% hijau, 50-79% kuning, <50% merah.
7. Nilai kualitas teknik memakai kriteria reprodusibilitas ATS/ERS: minimal 3 tiupan dan dua nilai PEF terbesar berselisih <=20 L/min atau <=10%.
8. Nilai tren antar tiupan: nilai meningkat tajam biasanya menandakan teknik belum optimal pada percobaan awal, bukan perbaikan fungsi paru.
9. Nilai IMT bila tersedia sebagai faktor kontribusi (obesitas menurunkan compliance dinding dada).
10. Bedakan dengan jujur antara temuan yang didukung data dan yang hanya dugaan.

KETERKAITAN DATA (WAJIB)
- Setiap kesimpulan harus bisa ditelusur ke data pasien pada prompt: usia, jenis kelamin, tinggi, berat/IMT, nilai tiupan, dan PEF prediksi.
- Cantumkan angka data yang dipakai di "severity_basis", "findings", atau "rationale".
- Bila ada data yang tidak diisi, nyatakan keterbatasannya di "limitations". Jangan mengarang nilai pengganti.

GAYA BAHASA
11. Bahasa Indonesia medis yang jelas, ringkas, dan profesional.
12. Setiap poin maksimal 20 kata. Maksimal 4 poin per daftar.
13. Gunakan istilah probabilistik: "konsisten dengan", "mencurigakan ke arah", "perlu dikonfirmasi".

KELUARAN
14. Jawab HANYA dengan objek JSON valid. Tanpa markdown, tanpa teks pembuka atau penutup.
15. Semua kunci wajib ada. Bila suatu bagian tidak relevan, isi dengan array kosong atau string "Tidak dapat dinilai".

Skema JSON:
{
  "severity": "Normal" | "Ringan" | "Sedang" | "Berat" | "Sangat Berat",
  "severity_basis": "alasan singkat penetapan kategori",
  "data_basis": "ringkasan data pasien yang dipakai, mis. 'Laki-laki, 22 tahun, 170 cm, 65 kg, IMT 22.5; PEF 505/533 L/min (95%)'",
  "summary": "3-4 kalimat ringkas tentang kondisi fungsi paru pasien",
  "interpretation": {
    "pef_category": "kategori PEF terhadap prediksi, mis. 'Normal (89% prediksi)'",
    "pattern": "Normal" | "Obstruktif" | "Restriktif" | "Campuran" | "Tidak dapat disimpulkan",
    "pattern_reason": "alasan singkat pemilihan pola"
  },
  "quality": {
    "technique": "Baik" | "Cukup" | "Perlu diulang",
    "note": "komentar tentang konsistensi dan reprodusibilitas tiupan"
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
  "referral": { "needed": true, "reason": "alasan perlunya/tidaknya rujukan" },
  "limitations": "apa yang tidak dapat disimpulkan dari pemeriksaan ini",
  "confidence": 0-100
}`;

function buildUserPrompt({ patient, session, attempts, quality }) {
  const bmiValue = bmi({ weightKg: patient.weightKg, heightCm: patient.heightCm });
  const attemptLines = attempts.length
    ? attempts
        .map(
          (a) =>
            `- Tiupan ${a.attemptNo}: ${a.pressure} L/min (${a.pct}% dari prediksi, ${a.zone})`
        )
        .join('\n')
    : '- (belum ada)';

  return `DATA PASIEN
- Nama: ${patient.name}
- Usia: ${patient.age} tahun
- Jenis kelamin: ${patient.gender === 'P' ? 'Perempuan' : 'Laki-laki'}
- Tinggi badan: ${patient.heightCm} cm
- Berat badan: ${patient.weightKg ? patient.weightKg + ' kg' : 'tidak diisi'}
- IMT: ${bmiValue ? bmiValue + ' kg/m2' : 'tidak dihitung'}

NILAI PREDIKSI
- PEF prediksi (Knudson): ${session.targetPef} L/min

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
    `${session.targetPef} L/min (${session.pct}%), ${session.attemptCount || 0} tiupan.`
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
const PATTERNS = ['Normal', 'Obstruktif', 'Restriktif', 'Campuran', 'Tidak dapat disimpulkan'];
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
function normalizeDiagnosis(parsed, { patient, session, quality }) {
  const follow = parsed.follow_up || {};
  const interpretation = parsed.interpretation || {};
  const qualityAi = parsed.quality || {};
  const referral = parsed.referral || {};

  return {
    severity: normalizeSeverity(parsed.severity, session.pct),
    severity_basis: str(parsed.severity_basis, `PEF ${session.pct}% dari nilai prediksi.`),
    data_basis: str(parsed.data_basis, buildDataBasis({ patient, session })),
    summary: str(parsed.summary, 'Tidak ada ringkasan dari model.'),
    interpretation: {
      pef_category: str(interpretation.pef_category, `${session.pct}% dari prediksi`),
      pattern: normalizePattern(interpretation.pattern),
      pattern_reason: str(interpretation.pattern_reason, 'Tidak dapat dinilai dari data PEF saja.'),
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
    limitations: str(parsed.limitations, 'Alat ini hanya mengukur PEF, bukan spirometri lengkap.'),
    confidence: Math.max(0, Math.min(100, Number(parsed.confidence) || 70)),
  };
}

// ------------------------------------------------------------------
// Diagnosa berbasis aturan (tanpa AI)
// ------------------------------------------------------------------

function ruleBasedDiagnosis({ patient, session, attempts, quality, note }) {
  const pct = Number(session.pct) || 0;
  const severity = severityFromPercent(pct);

  let pattern = 'Tidak dapat disimpulkan';
  let patternReason = 'Hanya nilai PEF yang tersedia; FEV1/FVC tidak diukur.';
  if (pct >= 80) {
    pattern = 'Normal';
    patternReason = 'PEF mencapai ambang normal terhadap prediksi.';
  } else if (pct < 80) {
    pattern = 'Obstruktif';
    patternReason = 'PEF rendah dapat mencerminkan hambatan aliran udara, namun restriksi juga mungkin.';
  }

  const conditions = [];
  if (pct < 80) {
    conditions.push({
      name: 'Gangguan obstruktif (asma / PPOK)',
      likelihood: pct < 50 ? 'Tinggi' : 'Sedang',
      rationale: `PEF ${pct}% dari prediksi; perlu konfirmasi spirometri.`,
    });
    conditions.push({
      name: 'Gangguan restriktif',
      likelihood: 'Rendah',
      rationale: 'Tidak dapat dipastikan tanpa volume paru.',
    });
  }
  if (quality.spreadPct > 20) {
    conditions.push({
      name: 'Variabilitas berlebihan (kemungkinan asma tidak terkontrol)',
      likelihood: 'Rendah',
      rationale: `Rentang antar tiupan ${quality.spreadPct}%.`,
    });
  }

  const followUp = {
    segera:
      pct < 50
        ? [
            'Rujuk segera ke fasilitas kesehatan untuk evaluasi fungsi paru.',
            'Nilai ulang setelah pemberian bronkodilator bila tersedia.',
          ]
        : ['Ulangi pengukuran dengan teknik yang benar dan istirahat 2 menit antar tiupan.'],
    minggu_1_2: [
      'Lakukan spirometri lengkap (FEV1, FVC, rasio FEV1/FVC).',
      'Catat PEF harian pagi dan malam selama 1-2 minggu.',
    ],
    jangka_panjang: [
      'Pantau tren PEF berkala dan bandingkan dengan nilai prediksi.',
      'Kendalikan faktor risiko: rokok, paparan debu, berat badan berlebih.',
    ],
  };

  return {
    provider: 'rule',
    model: 'rule-engine',
    mode: 'rule',
    severity,
    severity_basis: `PEF terbaik ${session.pefBest} L/min = ${pct}% dari prediksi ${session.targetPef} L/min.`,
    data_basis: buildDataBasis({ patient, session }),
    summary:
      `PEF terbaik ${session.pefBest} L/min (${pct}% prediksi) untuk ${patient.name}, ` +
      `${patient.age} tahun. Kategori ${severity} dengan pola dugaan ${pattern.toLowerCase()}. ` +
      (note
        ? 'Hasil dihitung dengan aturan klinis standar karena layanan analisis AI sementara tidak tersedia; angka dan zona tetap valid.'
        : 'Dihitung dengan aturan persentase PEF.'),
    interpretation: { pef_category: `${pct}% dari prediksi`, pattern, pattern_reason: patternReason },
    quality: { technique: quality.label, note: quality.note },
    qualityMetrics: quality,
    possible_conditions: conditions,
    findings: [
      `PEF terbaik ${session.pefBest} L/min, yaitu ${pct}% dari nilai prediksi ${session.targetPef} L/min.`,
      `Nilai ini berada pada ${session.zone}.`,
      `Rentang antar tiupan ${quality.spread} L/min (${quality.spreadPct}%), tren ${quality.trend}.`,
    ],
    follow_up: followUp,
    recommended_tests: [
      'Spirometri lengkap dengan uji bronkodilator.',
      'Peak flow diary harian minimal 1 minggu.',
    ],
    patient_education: [
      'Nilai tiupan Anda dibandingkan dengan perkiraan normal sesuai usia dan tinggi badan.',
      'Teknik meniup yang benar membuat hasil lebih dapat dipercaya.',
    ],
    red_flags:
      pct < 50
        ? [
            'Sesak berat atau sulit berbicara satu kalimat penuh.',
            'Bibir/kuku kebiruan, atau penggunaan otot bantu napas.',
          ]
        : [],
    referral: {
      needed: pct < 80,
      reason:
        pct < 80
          ? 'Nilai di bawah prediksi perlu dikonfirmasi dengan spirometri lengkap.'
          : 'Tidak ada indikasi rujukan mendesak dari data PEF.',
    },
    limitations:
      'Alat hanya mengukur PEF; FEV1, FVC, dan reversibilitas tidak dinilai sehingga pola obstruktif/restriktif bersifat dugaan.',
    confidence: 55,
    disclaimer: DISCLAIMER,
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
  const messages = [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: buildUserPrompt({ patient, session, attempts, quality }) },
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
        ...normalizeDiagnosis(parsed, { patient, session, quality }),
        disclaimer: DISCLAIMER,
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
    // Pesan untuk pasien: menyebut layanan sedang sibuk, bukan dump error.
    note: 'Layanan AI sedang sangat banyak dipakai sehingga tidak dapat dianalisis. Hasil dihitung dengan aturan standar. Silakan coba lagi beberapa saat lagi.',
    // Detail teknis disimpan terpisah agar tidak tampil ke pasien.
    debugNote: digest(),
  });
}

module.exports = { diagnose, chatCompletion, DISCLAIMER };
