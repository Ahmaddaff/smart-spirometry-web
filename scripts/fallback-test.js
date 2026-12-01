'use strict';

/**
 * Uji rantai fallback TANPA memanggil API sungguhan.
 * Primary sengaja gagal -> cadangan Tokenator harus dipakai.
 * Semua gagal -> harus jatuh ke mode rule.
 */

process.env.AI_PROVIDER = 'glm-intl';
process.env.ZAI_API_KEY = 'zai-test-key';
process.env.TOKENATOR_API_KEY = 'tokenator-test-key';
process.env.GEMINI_API_KEY = '';
process.env.AI_FALLBACKS = 'minimax-tokenator,gemini';
process.env.AI_TIMEOUT_MS = '500';
process.env.AI_FALLBACK_TIMEOUT_MS = '500';
process.env.DB_DRIVER = 'memory';

const calls = [];
let failAll = false;

global.fetch = async (url, options) => {
  const body = JSON.parse(options.body);
  calls.push({ url, model: body.model });

  const fail = failAll || url.includes('z.ai');
  if (fail) {
    return {
      ok: false,
      status: 402,
      statusText: 'Payment Required',
      text: async () => JSON.stringify({ error: { code: 1113, message: 'Insufficient balance' } }),
    };
  }

  const diagnosis = {
    severity: 'Normal',
    severity_basis: 'PEF 92% dari prediksi.',
    summary: 'Fungsi paru dalam batas normal menurut PEF.',
    interpretation: {
      pef_category: 'Normal (92% prediksi)',
      pattern: 'Normal',
      pattern_reason: 'PEF mencapai ambang normal.',
    },
    quality: { technique: 'Baik', note: 'Reprodusibilitas memenuhi.' },
    possible_conditions: [],
    findings: ['PEF terbaik 460 L/min.'],
    follow_up: { segera: [], minggu_1_2: [], jangka_panjang: [] },
    recommended_tests: [],
    patient_education: [],
    red_flags: [],
    referral: { needed: false, reason: 'Tidak ada indikasi rujukan.' },
    limitations: 'Hanya mengukur PEF.',
    confidence: 90,
  };

  return {
    ok: true,
    status: 200,
    statusText: 'OK',
    text: async () =>
      JSON.stringify({
        choices: [{ message: { content: JSON.stringify(diagnosis) } }],
        usage: { prompt_tokens: 700, completion_tokens: 400 },
      }),
  };
};

const { diagnose } = require('../src/ai');

const input = {
  patient: { name: 'Pasien Uji', age: 30, gender: 'L', heightCm: 170, weightKg: 70 },
  session: { targetPef: 500, pefBest: 460, pct: 92, zone: 'Hijau' },
  attempts: [440, 460, 455].map((pressure, i) => ({
    attemptNo: i + 1,
    pressure,
    pct: Math.round((pressure / 500) * 100),
    zone: 'Hijau',
  })),
};

function assert(condition, message) {
  if (!condition) {
    console.error('GAGAL:', message);
    process.exitCode = 1;
  } else {
    console.log('OK:', message);
  }
}

(async () => {
  const first = await diagnose(input);
  console.log(' provider akhir :', first.provider, '/', first.model, '/', first.mode);
  console.log(' urutan dipanggil:', calls.map((c) => c.model).join(' -> '));
  assert(first.mode === 'ai', 'fallback menghasilkan diagnosa AI');
  assert(first.provider === 'minimax-tokenator', 'provider cadangan Tokenator dipakai');
  assert(first.note && first.note.includes('Provider utama gagal'), 'catatan fallback tercatat');
  assert(calls.length === 2, 'hanya primary + Tokenator yang dipanggil (Gemini tanpa key dilewati)');

  calls.length = 0;
  failAll = true;
  const second = await diagnose(input);
  console.log(' provider akhir :', second.provider, '/', second.mode);
  assert(second.mode === 'rule', 'semua gagal jatuh ke mode rule');
  assert(second.note && second.note.includes('Semua provider AI gagal'), 'catatan kegagalan lengkap');
})();
