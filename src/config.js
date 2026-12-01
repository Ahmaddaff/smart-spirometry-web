'use strict';

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const env = process.env;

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
    keyVars: ['GLM_API_KEY', 'ZHIPU_API_KEY', 'AI_API_KEY'],
  },
  gemini: {
    label: 'Google Gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    model: 'gemini-2.5-flash',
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
  custom: {
    label: 'Custom OpenAI-compatible',
    baseUrl: '',
    model: '',
    keyVars: ['AI_API_KEY'],
  },
};

// Alias yang ramah dipakai di .env
const PROVIDER_ALIASES = { zai: 'glm-intl', 'z.ai': 'glm-intl', zhipu: 'glm' };

const AUTO_DETECT_ORDER = ['glm-intl', 'gemini', 'glm', 'groq', 'openai', 'openrouter'];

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

  if (providerName === 'rule' || providerName === 'none' || providerName === 'off') {
    return {
      enabled: false,
      provider: 'rule',
      label: 'Rule-based (offline)',
      baseUrl: '',
      model: 'rule-engine',
      apiKey: '',
      keyFrom: null,
      timeoutMs: int(env.AI_TIMEOUT_MS, 90000),
      thinking: false,
    };
  }

  const preset = PROVIDER_PRESETS[providerName];
  if (!preset) {
    throw new Error(
      `AI_PROVIDER "${providerName}" tidak dikenal. Pilihan: ${Object.keys(PROVIDER_PRESETS).join(', ')}, rule`
    );
  }

  const { key, from } = firstKey(preset.keyVars);

  return {
    enabled: Boolean(key),
    provider: providerName,
    label: preset.label,
    baseUrl: (env.AI_BASE_URL || preset.baseUrl || '').replace(/\/+$/, ''),
    model: env.AI_MODEL || preset.model,
    apiKey: key,
    keyFrom: from,
    timeoutMs: int(env.AI_TIMEOUT_MS, 90000),
    // Model Flash GLM punya mode "thinking" yang memakan 20-40 detik.
    // Untuk diagnosa terstruktur seperti ini hasilnya tidak berbeda jauh,
    // jadi default-nya dimatikan. Set AI_THINKING=on bila ingin diaktifkan.
    thinking: (env.AI_THINKING || 'off').trim().toLowerCase() === 'on',
  };
}

const dbHost = (env.DB_HOST || '').trim();
let dbDriver = (env.DB_DRIVER || '').trim().toLowerCase();
if (!dbDriver) dbDriver = dbHost ? 'mysql' : 'memory';
if (!['mysql', 'memory'].includes(dbDriver)) {
  throw new Error(`DB_DRIVER "${dbDriver}" tidak dikenal. Pilihan: mysql, memory`);
}

module.exports = {
  port: int(env.PORT, 3000),
  isVercel: Boolean(env.VERCEL),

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

  ai: resolveAI(),

  allowSimulate: (env.ALLOW_SIMULATE || 'true').toLowerCase() !== 'false',
};
