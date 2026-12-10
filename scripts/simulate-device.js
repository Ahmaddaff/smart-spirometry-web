#!/usr/bin/env node
'use strict';

/**
 * Simulator ESP8266 untuk uji coba lokal tanpa alat fisik.
 *
 * Pemakaian:
 *   node scripts/simulate-device.js                  # 3 tiupan, interval 7 detik
 *   node scripts/simulate-device.js --blows 3 --interval 2
 *   node scripts/simulate-device.js --pressures 420,480,510
 *   node scripts/simulate-device.js --url http://localhost:3000
 *   node scripts/simulate-device.js --spirometry --fvc 3.2 --fev1 2.5
 *
 * Script ini mengirim data ke endpoint yang sama dengan yang dipakai alat
 * (POST /api/data), jadi perilakunya identik dengan perangkat asli.
 */

const BASE_URL = getArg('--url') || process.env.BASE_URL || 'http://localhost:3000';
const BLOWS = Number(getArg('--blows') || 3);
const INTERVAL = Number(getArg('--interval') || 7);
const DEVICE_ID = getArg('--device') || 'SPIRO-01';
const CUSTOM = getArg('--pressures');
const PAKAI_SPIRO = process.argv.includes('--spirometry');
const FVC = Number(getArg('--fvc') || 3.2);
const FEV1 = Number(getArg('--fev1') || 2.5);
const FASE = getArg('--phase') || 'pre';

/** Kurva sederhana menyerupai tiupan: naik cepat lalu melambat. */
function buatSampel(fvc) {
  const titik = [];
  for (let i = 0; i <= 12; i += 1) {
    const t = i * 200;
    const p = i / 12;
    const v = fvc * (1 - Math.exp(-4 * p));
    const f = i === 0 ? 0 : Math.max(0, (v - titik[i - 1].v) / 0.2);
    titik.push({ t, f: Math.round(f * 100) / 100, v: Math.round(v * 1000) / 1000 });
  }
  return titik;
}

function getArg(flag) {
  const idx = process.argv.indexOf(flag);
  return idx !== -1 ? process.argv[idx + 1] : undefined;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  console.log(`\n🔌 Simulator Smart Spirometry -> ${BASE_URL}`);

  const health = await fetchJson(`${BASE_URL}/api/health`);
  console.log(`   DB   : ${health.db.driver}`);
  console.log(
    `   AI   : ${health.ai.enabled ? `${health.ai.label} (${health.ai.model})` : 'rule-based'}\n`
  );

  let session;
  try {
    session = await fetchJson(`${BASE_URL}/api/session/active?device_id=${DEVICE_ID}`);
  } catch {
    console.error('❌ Tidak ada sesi aktif. Buka dashboard dan isi data pasien dulu.');
    process.exit(1);
  }

  const target = session.session.targetPef || 500;
  console.log(
    `👤 Pasien : ${session.session.patient.name} · target ${target} L/min · sesi #${session.session.id}\n`
  );

  const pressures = CUSTOM
    ? CUSTOM.split(',').map(Number).filter(Number.isFinite)
    : [0.72, 0.85, 0.93].slice(0, BLOWS).map((r) => Math.round(target * r));

  for (let i = 0; i < pressures.length; i++) {
    const pressure = pressures[i];
    const res = await fetchJson(`${BASE_URL}/api/data`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        device_id: DEVICE_ID,
        pressure,
        status: pressure >= target * 0.8 ? 'Zona Hijau' : pressure >= target * 0.5 ? 'Zona Kuning' : 'Zona Merah',
        session_id: session.session.id,
        ...(PAKAI_SPIRO
          ? {
              fvc: FVC,
              fev1: FEV1,
              fev1_fvc_ratio: Math.round((FEV1 / FVC) * 1000) / 1000,
              duration_ms: 2400,
              phase: FASE,
              samples: buatSampel(FVC),
            }
          : {}),
      }),
    });

    console.log(
      `💨 Tiupan ${i + 1}: ${pressure} L/min -> tiupan ke-${res.attemptCount}/${res.attemptsRequired}, ` +
        `PEF terbaik ${res.pefBest} L/min (${res.pct}%)`
    );

    if (i < pressures.length - 1) await sleep(INTERVAL * 1000);
  }

  console.log('\n⏳ Menunggu diagnosa AI...');
  for (let attempt = 0; attempt < 30; attempt++) {
    await sleep(1000);
    const state = await fetchJson(`${BASE_URL}/api/session/${session.session.id}/state`);

    if (state.session.diagnosisStatus === 'ready' && state.diagnosis) {
      const d = state.diagnosis;
      console.log(`\n🧠 DIAGNOSA (${d.provider}/${d.model}, ${d.latencyMs} ms)`);
      console.log(`   Kategori : ${d.severity}`);
      console.log(`   Ringkas  : ${d.summary}`);
      if (d.findings.length) {
        console.log('   Temuan   :');
        d.findings.forEach((f) => console.log(`     • ${f}`));
      }
      if (d.recommendation.length) {
        console.log('   Saran    :');
        d.recommendation.forEach((r) => console.log(`     → ${r}`));
      }
      console.log('');
      return;
    }

    if (state.session.diagnosisStatus === 'error') {
      console.error(`\n❌ Diagnosa gagal: ${state.session.diagnosisError}`);
      process.exit(1);
    }
  }

  console.warn('\n⚠️  Diagnosa belum selesai dalam 30 detik.');
}

async function fetchJson(url, options) {
  const res = await fetch(url, options);
  const text = await res.text();
  let body;
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    body = { error: text };
  }
  if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
  return body;
}

main().catch((err) => {
  console.error('❌', err.message);
  process.exit(1);
});
