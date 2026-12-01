'use strict';

/**
 * Lapisan diagnosa AI.
 *
 * Semua provider yang didukung memakai protokol OpenAI Chat Completions,
 * jadi cukup satu adapter HTTP. Kalau tidak ada API key / panggilan gagal,
 * sistem otomatis turun ke mode "rule" (berbasis aturan persentase PEF)
 * supaya dashboard tetap memberi keluaran yang bisa dipakai.
 */

const config = require('../config');
const { severityFromPercent, bmi } = require('../spirometry');

const DISCLAIMER =
  'Hasil ini dihasilkan otomatis oleh sistem dan BUKAN diagnosis medis. ' +
  'Pemeriksaan spirometri lengkap (FEV1/FVC, reversibilitas) oleh tenaga medis tetap diperlukan.';

const SYSTEM_PROMPT = `Anda adalah asisten analisis spirometri yang membantu tenaga kesehatan menafsirkan hasil pemeriksaan Peak Expiratory Flow (PEF) dari alat spirometer IoT sederhana.

ATURAN WAJIB:
1. Anda HANYA menilai dari data PEF yang diberikan. Alat ini tidak mengukur FEV1/FVC, sehingga Anda tidak boleh menyimpulkan diagnosis pasti (asma, PPOK, fibrosis, dll).
2. Gunakan bahasa probabilistik: "konsisten dengan", "mencurigakan ke arah", "perlu dikonfirmasi".
3. Bandingkan PEF terbaik pasien dengan nilai prediksi berdasarkan usia, jenis kelamin, dan tinggi badan.
4. Nilai variasi antar tiupan: selisih besar antar percobaan bisa menandakan teknik tiupan belum benar atau obstruksi yang fluktuatif.
5. Rekomendasi harus konkret dan bertahap (teknik, pengulangan, rujukan).
6. Jangan pernah memberi resep obat atau dosis.
7. Jawab HANYA dengan objek JSON valid, tanpa markdown, tanpa teks pembuka atau penutup.

Skema JSON yang harus dipenuhi:
{
  "severity": "Normal" | "Ringan" | "Sedang" | "Berat" | "Sangat Berat",
  "summary": "2-3 kalimat ringkas berbahasa Indonesia tentang kondisi fungsi paru pasien",
  "findings": ["temuan interpretatif, 2-4 poin"],
  "recommendation": ["langkah tindak lanjut, 2-4 poin, kalimat perintah"],
  "red_flags": ["gejala/tanda bahaya yang perlu segera dirujuk, 0-3 poin"],
  "confidence": 0-100
}`;

function buildUserPrompt({ patient, session, attempts }) {
  const bmiValue = bmi({ weightKg: patient.weightKg, heightCm: patient.heightCm });
  const attemptLines = attempts.length
    ? attempts
        .map(
          (a) =>
            `- Tiupan ${a.attemptNo}: ${a.pressure} L/min (${a.pct}% dari prediksi, ${a.zone})`
        )
        .join('\n')
    : '- (belum ada)';

  const spread =
    attempts.length > 1
      ? Math.max(...attempts.map((a) => a.pressure)) -
        Math.min(...attempts.map((a) => a.pressure))
      : 0;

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

RINGKASAN
- PEF terbaik: ${session.pefBest} L/min
- Persentase terhadap prediksi: ${session.pct}%
- Zona: ${session.zone}
- Selisih tiupan tertinggi-terendah: ${spread} L/min

Berikan interpretasi dalam format JSON sesuai skema.`;
}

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

async function chatCompletion({ messages, timeoutMs }) {
  const { baseUrl, model, apiKey } = config.ai;
  if (!baseUrl) throw new Error('AI_BASE_URL belum diatur untuk provider custom');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs || 90000);

  const payload = {
    model,
    messages,
    temperature: 0.2,
    // Model Flash GLM adalah "thinking model": sebagian token dipakai untuk
    // reasoning sebelum menjawab, jadi batas ini dibuat lega.
    max_tokens: 2500,
    stream: false,
  };

  // Parameter khusus GLM; provider lain menolak field yang tidak dikenal.
  if (config.ai.provider.startsWith('glm')) {
    payload.thinking = { type: config.ai.thinking ? 'enabled' : 'disabled' };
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

      const codeMsg = apiCode != null ? GLM_ERROR_CODES[String(apiCode)] : null;
      if (codeMsg) throw new Error(`${codeMsg} (HTTP ${res.status}, code ${apiCode})`);

      const friendly = FRIENDLY_ERRORS[res.status];
      if (friendly) throw new Error(`${friendly} (HTTP ${res.status})`);

      if (res.status === 429) {
        throw new Error(`Kuota atau rate limit tercapai. Coba lagi nanti. (HTTP 429)`);
      }
      throw new Error(`HTTP ${res.status} ${res.statusText}: ${text.slice(0, 300)}`);
    }

    let json;
    try {
      json = JSON.parse(text);
    } catch {
      throw new Error(`Respons bukan JSON: ${text.slice(0, 200)}`);
    }

    const content =
      json?.choices?.[0]?.message?.content ??
      json?.choices?.[0]?.text ??
      '';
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

function normalizeArray(value) {
  if (Array.isArray(value)) {
    return value.map((v) => String(v).trim()).filter(Boolean).slice(0, 6);
  }
  if (typeof value === 'string' && value.trim()) {
    return value
      .split(/\n|;/)
      .map((v) => v.replace(/^[-*\d.\s]+/, '').trim())
      .filter(Boolean)
      .slice(0, 6);
  }
  return [];
}

function normalizeSeverity(value, pct) {
  const allowed = ['Normal', 'Ringan', 'Sedang', 'Berat', 'Sangat Berat'];
  const found = allowed.find((s) => String(value || '').toLowerCase() === s.toLowerCase());
  return found || severityFromPercent(pct);
}

/** Diagnosa berbasis aturan - dipakai saat AI tidak tersedia. */
function ruleBasedDiagnosis({ patient, session, attempts, note }) {
  const pct = Number(session.pct) || 0;
  const severity = severityFromPercent(pct);
  const spread = attempts.length
    ? Math.max(...attempts.map((a) => a.pressure)) - Math.min(...attempts.map((a) => a.pressure))
    : 0;

  const findings = [
    `PEF terbaik ${session.pefBest} L/min, yaitu ${pct}% dari nilai prediksi ${session.targetPef} L/min.`,
    `Nilai ini berada pada ${session.zone}.`,
  ];
  if (spread > 0) {
    findings.push(
      `Selisih antar tiupan ${spread} L/min (${Math.round(
        (spread / (session.pefBest || 1)) * 100
      )}%). Selisih besar dapat menandakan teknik tiupan belum optimal.`
    );
  }

  const recommendation =
    pct >= 80
      ? [
          'Pertahankan teknik tiupan dan ulangi pemeriksaan secara berkala.',
          'Catat nilai harian bila pasien memantau asma di rumah.',
        ]
      : [
          'Ulangi pemeriksaan dengan teknik yang benar: tarik napas maksimal, tiup sekuat dan secepat mungkin.',
          'Lakukan minimal 3 tiupan yang dapat diterima dan ambil nilai tertinggi.',
          'Rujuk ke fasilitas kesehatan untuk spirometri lengkap (FEV1/FVC) bila hasil tetap rendah.',
        ];

  return {
    provider: 'rule',
    model: 'rule-engine',
    mode: 'rule',
    severity,
    summary:
      `PEF terbaik ${session.pefBest} L/min (${pct}% prediksi) untuk ${patient.name}, ` +
      `${patient.age} tahun. Kategori ${severity}. ` +
      (note ? `Catatan: ${note}` : 'Dihitung dengan aturan persentase PEF.'),
    findings,
    recommendation,
    red_flags:
      pct < 50
        ? [
            'Sesak berat atau sulit berbicara satu kalimat penuh.',
            'Bibir/kuku kebiruan, atau penggunaan otot bantu napas.',
          ]
        : [],
    confidence: 55,
    disclaimer: DISCLAIMER,
    note: note || null,
    latencyMs: 0,
  };
}

/**
 * Jalankan diagnosa.
 * Selalu mengembalikan objek (tidak pernah throw) supaya UI selalu punya hasil.
 */
async function diagnose({ patient, session, attempts }) {
  const startedAt = Date.now();

  if (!config.ai.enabled) {
    return ruleBasedDiagnosis({
      patient,
      session,
      attempts,
      note: 'API key AI belum dikonfigurasi, memakai mode aturan.',
    });
  }

  try {
    const { content } = await chatCompletion({
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: buildUserPrompt({ patient, session, attempts }) },
      ],
      timeoutMs: config.ai.timeoutMs,
    });

    const parsed = parseJsonLoose(content);
    if (!parsed) {
      throw new Error('Format JSON dari AI tidak dapat dibaca');
    }

    const latencyMs = Date.now() - startedAt;

    return {
      provider: config.ai.provider,
      model: config.ai.model,
      mode: 'ai',
      severity: normalizeSeverity(parsed.severity, session.pct),
      summary: String(parsed.summary || '').trim() || 'Tidak ada ringkasan dari model.',
      findings: normalizeArray(parsed.findings),
      recommendation: normalizeArray(parsed.recommendation),
      red_flags: normalizeArray(parsed.red_flags),
      confidence: Math.max(0, Math.min(100, Number(parsed.confidence) || 70)),
      disclaimer: DISCLAIMER,
      note: null,
      latencyMs,
    };
  } catch (err) {
    console.error('[AI] gagal, memakai mode aturan:', err.message);
    return ruleBasedDiagnosis({
      patient,
      session,
      attempts,
      note: `Panggilan AI gagal (${err.message}).`,
    });
  }
}

module.exports = { diagnose, chatCompletion, DISCLAIMER };
