'use strict';

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const env = process.env;
const isVercel = Boolean(env.VERCEL);

// Vercel serverless memotong function pada 60 detik (vercel.json maxDuration).
// Beri ruang untuk primary + dua cadangan sebelum function dihentikan.
// Diagnosa penuh kadang memakan 23-25 detik pada GLM. Jatah utama
// diperlebar supaya tidak terus-menerus aborted; cadangan dipangkas agar
// total 38 + 3 x 6 = 56 detik masih di bawah batas 60 detik Vercel.
const PRIMARY_TIMEOUT_CAP = isVercel ? 38000 : 90000;
const FALLBACK_TIMEOUT_CAP = isVercel ? 6000 : 30000;

function int(value, fallback) {
  const n = parseInt(value, 10);
  return Number.isFinite(n) ? n : fallback;
}

function firstKey(names) {
  for (const name of names) {
    const v = (env[name] || '').trim();
    if (v) return { key: v, from: name };
  }
  return { key: '', from: null };
}

// Preset provider. Semuanya memakai protokol OpenAI Chat Completions,
// jadi satu adapter bisa menangani semuanya - cukup ganti baseUrl + model.
const PROVIDER_PRESETS = {
  // Endpoint internasional (Bahasa Inggris, daftar pakai Google/GitHub/Email)
  'glm-intl': {
    label: 'GLM via Z.AI (internasional)',
    baseUrl: 'https://api.z.ai/api/paas/v4',
    // Model gratis yang terverifikasi bisa dipakai tanpa saldo.
    // Setelah top up, naikkan kualitas dengan AI_MODEL=glm-5.3-flash
    model: 'glm-4.5-flash',
    keyVars: ['ZAI_API_KEY', 'ZHIPU_API_KEY', 'GLM_API_KEY', 'AI_API_KEY'],
  },
  // Endpoint Tiongkok (bigmodel.cn) - pendaftaran butuh nomor HP +86
  glm: {
    label: 'GLM via BigModel (Tiongkok)',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    model: 'glm-4.5-flash',
    keyVars: ['GLM_API_KEY', 'ZHIPU_API_KEY', 'ZAI_API_KEY', 'AI_API_KEY'],
  },
  gemini: {
    label: 'Google Gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    // gemini-2.5-flash sudah ditolak untuk akun baru (404).
    // Error resminya menyarankan gemini-3.8-flash.
    model: 'gemini-3.8-flash',
    // 3.8 Flash tidak mendukung "minimal"; "low" adalah level terendah.
    reasoningEffort: 'low',
    keyVars: ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'AI_API_KEY'],
  },
  groq: {
    label: 'Groq',
    baseUrl: 'https://api.groq.com/openai/v1',
    model: 'llama-3.3-70b-versatile',
    keyVars: ['GROQ_API_KEY', 'AI_API_KEY'],
  },
  openai: {
    label: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
    keyVars: ['OPENAI_API_KEY', 'AI_API_KEY'],
  },
  openrouter: {
    label: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    model: 'z-ai/glm-4.6',
    keyVars: ['OPENROUTER_API_KEY', 'AI_API_KEY'],
  },
  // NVIDIA NIM menyediakan MiniMax M3.1 Flash sebagai Free Endpoint.
  // API key gratis, tanpa kartu kredit; dipakai sbg cadangan MiniMax utama.
  'minimax-nim': {
    label: 'MiniMax M3.1 Flash (NVIDIA NIM, gratis)',
    baseUrl: 'https://integrate.api.nvidia.com/v1',
    model: 'minimaxai/minimax-m3.1-flash',
    keyVars: ['NVIDIA_API_KEY', 'NVIDIA_NIM_API_KEY'],
  },
  // Alternatif gateway pihak ketiga. MiniMax M3.1 Flash GRATIS:
  // 4 juta token + 50 request per hari per key, reset 00:00 UTC.
  'minimax-tokenator': {
    label: 'MiniMax M3.1 Flash (Tokenator, gratis)',
    baseUrl: 'https://api.tokenator.top/v1',
    model: 'free-minimax-m3.1-flash',
    keyVars: ['TOKENATOR_API_KEY', 'MINIMAX_TOKENATOR_API_KEY'],
  },
  // API resmi MiniMax: berbayar, tapi limitnya lebih longgar.
  minimax: {
    label: 'MiniMax M3.1 Flash (resmi, berbayar)',
    baseUrl: 'https://api.minimax.io/v1',
    model: 'MiniMax-M3.1-Flash',
    keyVars: ['MINIMAX_API_KEY'],
  },
  // Tencent TokenHub: 1 juta token trial untuk pengguna baru.
  hy4: {
    label: 'Tencent Hy4 flash (TokenHub)',
    baseUrl: 'https://tokenhub-intl.tencentcloudmaas.com/v1',
    model: 'hy4-flash',
    keyVars: ['HY_API_KEY', 'TENCENT_API_KEY', 'HUNYUAN_API_KEY'],
  },
  // Kimi/Moonshot: butuh top up minimal $1; Tier0 hanya 3 RPM.
  kimi: {
    label: 'Kimi K3.1 Pro (Moonshot)',
    baseUrl: 'https://api.moonshot.ai/v1',
    model: 'kimi-k3.1-pro',
    keyVars: ['KIMI_API_KEY', 'MOONSHOT_API_KEY'],
  },
  // DeepSeek: tidak ada free tier resmi; model lama deepseek-chat sudah mati.
  deepseek: {
    label: 'DeepSeek V4.1 Flash',
    baseUrl: 'https://api.deepseek.com',
    model: 'deepseek-flash',
    keyVars: ['DEEPSEEK_API_KEY'],
  },
  custom: {
    label: 'Custom OpenAI-compatible',
    baseUrl: '',
    model: '',
    keyVars: ['AI_API_KEY'],
  },
};

// Alias yang ramah dipakai di .env
const PROVIDER_ALIASES = {
  zai: 'glm-intl',
  'z.ai': 'glm-intl',
  zhipu: 'glm',
  tokenator: 'minimax-tokenator',
  'minimax-free': 'minimax-nim',
  nim: 'minimax-nim',
  'minimax-nvidia': 'minimax-nim',
  hunyuan: 'hy4',
  'hy-flash': 'hy4',
  moonshot: 'kimi',
};

const AUTO_DETECT_ORDER = [
  'glm-intl',
  'minimax-nim',
  'minimax-tokenator',
  'gemini',
  'glm',
  'groq',
  'openai',
  'openrouter',
];

function resolveProvider(providerName, { applyOverrides = false, applyModelOverride = false } = {}) {
  if (providerName === 'rule' || providerName === 'none' || providerName === 'off') {
    return {
      enabled: false,
      provider: 'rule',
      label: 'Rule-based (offline)',
      baseUrl: '',
      model: 'rule-engine',
      apiKey: '',
      keyFrom: null,
      reasoningEffort: null,
      timeoutMs: int(env.AI_TIMEOUT_MS, 90000),
      thinking: false,
    };
  }

  const preset = PROVIDER_PRESETS[providerName];
  if (!preset) {
    throw new Error(
      `AI provider "${providerName}" tidak dikenal. Pilihan: ${Object.keys(PROVIDER_PRESETS).join(', ')}, rule`
    );
  }

  const { key, from } = firstKey(preset.keyVars);

  return {
    enabled: Boolean(key),
    provider: providerName,
    label: preset.label,
    baseUrl: ((applyOverrides && env.AI_BASE_URL) || preset.baseUrl || '').replace(/\/+$/, ''),
    // AI_MODEL hanya mengganti model provider utama. Cadangan memakai model
    // preset masing-masing; kalau tidak, GLM dipanggil ke endpoint MiniMax
    // dan menghasilkan 404.
    model: (applyOverrides && applyModelOverride && env.AI_MODEL) || preset.model,
    apiKey: key,
    keyFrom: from,
    reasoningEffort: preset.reasoningEffort || null,
    timeoutMs: Math.min(int(env.AI_TIMEOUT_MS, 90000), PRIMARY_TIMEOUT_CAP),
    // Model Flash GLM punya mode "thinking" yang memakan 20-40 detik.
    // Untuk diagnosa terstruktur seperti ini hasilnya tidak berbeda jauh,
    // jadi default-nya dimatikan. Set AI_THINKING=on bila ingin diaktifkan.
    thinking: (env.AI_THINKING || 'off').trim().toLowerCase() === 'on',
  };
}

function resolveAI() {
  const raw = (env.AI_PROVIDER || '').trim().toLowerCase();
  let providerName = PROVIDER_ALIASES[raw] || raw;

  if (!providerName) {
    // Deteksi otomatis dari API key yang tersedia
    providerName =
      AUTO_DETECT_ORDER.find((name) =>
        firstKey(PROVIDER_PRESETS[name].keyVars).key
      ) || 'rule';
  }

  return resolveProvider(providerName, { applyOverrides: true, applyModelOverride: true });
}

/**
 * Provider cadangan dipakai berurutan bila provider utama gagal/timeout.
 * Default: MiniMax M3.1 Flash gratis via NVIDIA NIM, lalu Gemini (free tier).
 * Provider tanpa API key otomatis dilewati.
 */
function resolveFallbacks(primary) {
  const raw = (env.AI_FALLBACKS || 'minimax-nim,gemini').trim();
  if (!raw || raw.toLowerCase() === 'none' || raw.toLowerCase() === 'off') return [];

  const fallbackTimeout = Math.min(
    int(env.AI_FALLBACK_TIMEOUT_MS, 12000),
    FALLBACK_TIMEOUT_CAP
  );
  const seen = new Set([primary.provider]);
  const result = [];

  for (const part of raw.split(',')) {
    const lower = part.trim().toLowerCase();
    if (!lower) continue;
    const name = PROVIDER_ALIASES[lower] || lower;
    if (seen.has(name) || ['rule', 'none', 'off'].includes(name)) continue;
    seen.add(name);

    const provider = resolveProvider(name);
    if (!provider.enabled) continue;
    result.push({ ...provider, timeoutMs: fallbackTimeout });
  }

  return result;
}

const ai = resolveAI();
const aiFallbacks = resolveFallbacks(ai);

const dbHost = (env.DB_HOST || '').trim();
let dbDriver = (env.DB_DRIVER || '').trim().toLowerCase();
if (!dbDriver) dbDriver = dbHost ? 'mysql' : 'memory';
if (!['mysql', 'memory'].includes(dbDriver)) {
  throw new Error(`DB_DRIVER "${dbDriver}" tidak dikenal. Pilihan: mysql, memory`);
}

module.exports = {
  port: int(env.PORT, 3000),
  isVercel,

  db: {
    driver: dbDriver,
    host: dbHost || 'localhost',
    port: int(env.DB_PORT, 11614),
    user: env.DB_USER || 'root',
    password: env.DB_PASSWORD || '',
    database: env.DB_NAME || 'defaultdb',
    ssl: dbHost ? { rejectUnauthorized: false } : false,
  },

  session: {
    attemptsRequired: Math.max(1, int(env.ATTEMPTS_REQUIRED, 3)),
    attemptGapSeconds: Math.max(1, int(env.ATTEMPT_GAP_SECONDS, 6)),
  },

  // Perangkat dianggap ON bila ada heartbeat / data dalam jendela ini.
  device: {
    onlineWindowMs: Math.max(5000, int(env.DEVICE_ONLINE_WINDOW_MS, 20000)),
  },

  ai,
  aiFallbacks,

  allowSimulate: (env.ALLOW_SIMULATE || 'true').toLowerCase() !== 'false',
};
