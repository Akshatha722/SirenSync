import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  detectAmbulanceInImageBuffer,
  loadAmbulanceModel,
} from "../src/vision/detector.ts";
import { getLaneFromNormalizedCenter } from "../src/vision/features.ts";
import {
  SirenDetectorEngine,
  computeSpectrumDbFromPcm,
} from "../src/audio/sirenDetector.ts";
import { EmergencyManager, LANES } from "../src/emergency/emergencyManager.ts";
import {
  checkDatabaseHealth,
  checkYoloServiceHealth,
  checkSirenServiceHealth,
} from "../src/health/healthMonitor.ts";
import { AuthStore } from "../src/auth/authStore.ts";
import os from "node:os";

function generateWailSirenPcm(
  durationSec: number,
  sampleRate: number,
  fMin: number,
  fMax: number,
  cycleHz: number,
  amp = 0.45
): Float32Array {
  const totalSamples = Math.floor(durationSec * sampleRate);
  const out = new Float32Array(totalSamples);
  let phase = 0;
  for (let i = 0; i < totalSamples; i++) {
    const t = i / sampleRate;
    const freq =
      (fMin + fMax) / 2 + ((fMax - fMin) / 2) * Math.sin(2 * Math.PI * cycleHz * t);
    phase += (2 * Math.PI * freq) / sampleRate;
    out[i] = amp * (Math.sin(phase) + 0.25 * Math.sin(2 * phase));
  }
  return out;
}

function generateHiLoSirenPcm(
  durationSec: number,
  sampleRate: number,
  fLow: number,
  fHigh: number,
  switchHz: number,
  amp = 0.45
): Float32Array {
  const totalSamples = Math.floor(durationSec * sampleRate);
  const out = new Float32Array(totalSamples);
  let phase = 0;
  for (let i = 0; i < totalSamples; i++) {
    const t = i / sampleRate;
    const freq = Math.floor(t * switchHz) % 2 === 0 ? fLow : fHigh;
    phase += (2 * Math.PI * freq) / sampleRate;
    out[i] = amp * Math.sin(phase);
  }
  return out;
}

function generateTrafficNoisePcm(
  durationSec: number,
  sampleRate: number,
  amp = 0.25
): Float32Array {
  const totalSamples = Math.floor(durationSec * sampleRate);
  const out = new Float32Array(totalSamples);
  let lp = 0;
  let seed = 1337;
  const nextRand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return (seed / 0xffffffff) * 2 - 1;
  };
  for (let i = 0; i < totalSamples; i++) {
    const t = i / sampleRate;
    const white = nextRand();
    lp = 0.92 * lp + 0.08 * white; // heavy low-pass road rumble
    const engine = 0.35 * Math.sin(2 * Math.PI * 95 * t) + 0.2 * Math.sin(2 * Math.PI * 145 * t);
    out[i] = amp * (lp * 1.4 + engine + 0.15 * white);
  }
  return out;
}

function generateSteadyTonePcm(
  durationSec: number,
  sampleRate: number,
  freqHz: number,
  amp = 0.4
): Float32Array {
  const totalSamples = Math.floor(durationSec * sampleRate);
  const out = new Float32Array(totalSamples);
  for (let i = 0; i < totalSamples; i++) {
    out[i] = amp * Math.sin((2 * Math.PI * freqHz * i) / sampleRate);
  }
  return out;
}

function analyzePcmStream(pcm: Float32Array, sampleRate = 44100, fftSize = 4096) {
  const engine = new SirenDetectorEngine();
  const hop = Math.floor(sampleRate * 0.05); // 50ms hop (20 Hz)
  let lastResult = null;
  let anyDetected = false;
  let tMs = 1000;

  for (let offset = 0; offset + fftSize <= pcm.length; offset += hop) {
    const frame = pcm.subarray(offset, offset + fftSize);
    const specDb = computeSpectrumDbFromPcm(frame, fftSize);
    const res = engine.processSpectrumDb(specDb, sampleRate, fftSize, tMs);
    lastResult = res;
    if (res.sirenDetected) anyDetected = true;
    tMs += 50;
  }

  return { anyDetected, lastResult };
}

async function testVisionIndependent() {
  console.log("\n[1/4] Testing Camera Vision Ambulance Detection independently...");
  const model = loadAmbulanceModel();

  // Verify lane sector mapping
  assert.equal(getLaneFromNormalizedCenter(0.5, 0.15), "North");
  assert.equal(getLaneFromNormalizedCenter(0.5, 0.85), "South");
  assert.equal(getLaneFromNormalizedCenter(0.85, 0.5), "East");
  assert.equal(getLaneFromNormalizedCenter(0.15, 0.5), "West");

  const valDir = path.resolve("datasets", "ambulance_dataset", "images", "val");
  const files = fs.readdirSync(valDir).sort();

  let ambuTotal = 0;
  let ambuDetectedCount = 0;
  let nonAmbuTotal = 0;
  let nonAmbuFalsePositives = 0;

  for (const file of files) {
    const buf = fs.readFileSync(path.join(valDir, file));
    const report = await detectAmbulanceInImageBuffer(buf, model);
    const isAmbulance = file.startsWith("ambu");

    if (isAmbulance) {
      ambuTotal++;
      if (report.ambulanceDetected) ambuDetectedCount++;
    } else {
      nonAmbuTotal++;
      if (report.ambulanceDetected) nonAmbuFalsePositives++;
    }
    console.log(
      `  Vision ${file}: ambulanceDetected=${report.ambulanceDetected}, lane=${report.lane}, conf=${(report.confidence * 100).toFixed(1)}%, boxes=${report.detections.length}`
    );
  }

  const negDir = path.resolve("datasets", "ambulance_dataset", "images", "negative");
  for (const file of fs.readdirSync(negDir).slice(0, 4)) {
    const buf = fs.readFileSync(path.join(negDir, file));
    const report = await detectAmbulanceInImageBuffer(buf, model);
    nonAmbuTotal++;
    if (report.ambulanceDetected) nonAmbuFalsePositives++;
    console.log(
      `  Vision negative/${file}: ambulanceDetected=${report.ambulanceDetected}, boxes=${report.detections.length}`
    );
  }

  console.log(
    `  Summary: ${ambuDetectedCount}/${ambuTotal} validation ambulances detected, ${nonAmbuFalsePositives}/${nonAmbuTotal} non-ambulance false positives`
  );
  assert.ok(ambuDetectedCount >= 8, `Expected >=8/10 ambulances detected, got ${ambuDetectedCount}`);
  assert.equal(nonAmbuFalsePositives, 0, "Expected 0 false positives on non-ambulance/negative images");
}

function testAudioIndependent() {
  console.log("\n[2/4] Testing Microphone Siren DSP Detection independently...");
  const sr = 44100;

  // 1. Wail siren
  const wail = generateWailSirenPcm(3.2, sr, 650, 1350, 0.32, 0.45);
  const wailRes = analyzePcmStream(wail, sr);
  console.log("  Wail Siren:", wailRes.lastResult);
  assert.ok(wailRes.anyDetected, "Wail siren must be detected");

  // 2. Yelp siren
  const yelp = generateWailSirenPcm(3.0, sr, 680, 1420, 1.8, 0.45);
  const yelpRes = analyzePcmStream(yelp, sr);
  console.log("  Yelp Siren:", yelpRes.lastResult);
  assert.ok(yelpRes.anyDetected, "Yelp siren must be detected");

  // 3. Hi-Lo siren
  const hilo = generateHiLoSirenPcm(3.0, sr, 670, 960, 2.0, 0.45);
  const hiloRes = analyzePcmStream(hilo, sr);
  console.log("  Hi-Lo Siren:", hiloRes.lastResult);
  assert.ok(hiloRes.anyDetected, "Hi-Lo siren must be detected");

  // 4. Siren + heavy traffic noise mix
  const noiseForMix = generateTrafficNoisePcm(3.2, sr, 0.25);
  const mixed = new Float32Array(wail.length);
  for (let i = 0; i < wail.length; i++) {
    mixed[i] = wail[i] + noiseForMix[i];
  }
  const mixedRes = analyzePcmStream(mixed, sr);
  console.log("  Wail + Traffic Noise:", mixedRes.lastResult);
  assert.ok(mixedRes.anyDetected, "Siren mixed with traffic noise must be detected");

  // 5. Pure traffic noise
  const traffic = generateTrafficNoisePcm(3.2, sr, 0.35);
  const trafficRes = analyzePcmStream(traffic, sr);
  console.log("  Pure Traffic Noise:", trafficRes.lastResult);
  assert.equal(trafficRes.anyDetected, false, "Ordinary traffic noise must NOT trigger siren");

  // 6. Steady 1000 Hz tone (not a siren)
  const steady = generateSteadyTonePcm(3.0, sr, 1000, 0.4);
  const steadyRes = analyzePcmStream(steady, sr);
  console.log("  Steady 1kHz Tone:", steadyRes.lastResult);
  assert.equal(steadyRes.anyDetected, false, "Constant steady tone must NOT trigger siren");

  // 7. Silence
  const silence = new Float32Array(sr * 2.5);
  const silenceRes = analyzePcmStream(silence, sr);
  console.log("  Silence:", silenceRes.lastResult);
  assert.equal(silenceRes.anyDetected, false, "Silence must NOT trigger siren");
}

function testDualDetectionAndClearance() {
  console.log("\n[3/4] Testing OR Detection Logic (All 4 Combinations), Lane Resolution & 5s Clearance...");

  // Combination 0: Neither ambulance nor siren detected -> Normal adaptive traffic mode
  const mgrNormal = new EmergencyManager(null);
  let t = 100_000;
  let p = 1_000;
  mgrNormal.ingestVisionDetection(
    {
      cameraConnected: true,
      ambulanceDetected: false,
      lane: null,
      confidence: 0.08,
      vehicleCountsByLane: { North: 1, South: 6, East: 3, West: 2 },
      timestamp: t,
    },
    t,
    p
  );
  mgrNormal.ingestAudioDetection(
    {
      microphoneConnected: true,
      sirenDetected: false,
      confidence: 0.12,
      pattern: "TRAFFIC_NOISE",
      timestamp: t,
    },
    t,
    p
  );
  let status = mgrNormal.getStatus(t, p);
  assert.equal(status.emergency_detected, false);
  assert.equal(status.emergency_active, false);
  assert.equal(status.emergency_verification_status, "IDLE");
  assert.equal(status.lane_durations.South, 45);
  assert.equal(Object.values(status.lane_signals).filter((v) => v === "GREEN").length, 1);

  // Combination 1: Ambulance detected, siren NOT detected -> Activate emergency (camera lane)
  const mgrVisionOnly = new EmergencyManager(null);
  mgrVisionOnly.updateConfig({ clearanceDurationMs: 5000 });
  mgrVisionOnly.ingestVisionDetection(
    {
      cameraConnected: true,
      ambulanceDetected: true,
      lane: "West",
      confidence: 0.91,
      timestamp: t,
    },
    t,
    p
  );
  mgrVisionOnly.ingestAudioDetection(
    {
      microphoneConnected: true,
      sirenDetected: false,
      confidence: 0.1,
      pattern: "TRAFFIC_NOISE",
      timestamp: t,
    },
    t,
    p
  );
  status = mgrVisionOnly.getStatus(t, p);
  assert.equal(status.emergency_detected, true);
  assert.equal(status.emergency_active, true);
  assert.equal(status.emergency_verification_status, "VISION_ONLY_ACTIVE");
  assert.equal(status.emergency_source, "VISION_ONLY");
  assert.equal(status.current_lane, "West");
  assert.equal(status.lane_signals.West, "GREEN");
  assert.equal(status.lane_signals.North, "RED");
  assert.equal(status.lane_signals.South, "RED");
  assert.equal(status.lane_signals.East, "RED");

  // Combination 2a: Siren detected with directional localization, ambulance NOT detected -> Activate on localized lane
  const mgrSirenLocalized = new EmergencyManager(null);
  mgrSirenLocalized.ingestAudioDetection(
    {
      microphoneConnected: true,
      sirenDetected: true,
      confidence: 0.89,
      pattern: "WAIL",
      dominantFreqHz: 960,
      localizedLane: "East",
      timestamp: t,
    },
    t,
    p
  );
  status = mgrSirenLocalized.getStatus(t, p);
  assert.equal(status.emergency_detected, true);
  assert.equal(status.emergency_active, true);
  assert.equal(status.awaiting_operator_lane, false);
  assert.equal(status.emergency_verification_status, "SIREN_ONLY_LOCALIZED");
  assert.equal(status.emergency_source, "SIREN_ONLY");
  assert.equal(status.current_lane, "East");
  assert.equal(status.lane_signals.East, "GREEN");
  assert.equal(status.lane_signals.North, "RED");

  // Camera lane overrides audio-localized lane when ambulance appears later (Combination 3 transition)
  t += 400;
  p += 400;
  mgrSirenLocalized.ingestVisionDetection(
    {
      cameraConnected: true,
      ambulanceDetected: true,
      lane: "South",
      confidence: 0.94,
      timestamp: t,
    },
    t,
    p
  );
  status = mgrSirenLocalized.getStatus(t, p);
  assert.equal(status.emergency_active, true);
  assert.equal(status.emergency_verification_status, "DUAL_CONFIRMED_ACTIVE");
  assert.equal(status.emergency_source, "DUAL_AI_DETECTION");
  assert.equal(status.current_lane, "South", "Camera-identified lane must override audio localization");
  assert.equal(status.lane_signals.South, "GREEN");
  assert.equal(status.lane_signals.East, "RED");

  // Combination 2b: Siren detected WITHOUT audio localization -> Activate emergency + request operator lane
  const mgrSirenUnlocalized = new EmergencyManager(null);
  mgrSirenUnlocalized.ingestAudioDetection(
    {
      microphoneConnected: true,
      sirenDetected: true,
      confidence: 0.87,
      pattern: "YELP",
      dominantFreqHz: 1120,
      localizedLane: null,
      timestamp: t,
    },
    t,
    p
  );
  status = mgrSirenUnlocalized.getStatus(t, p);
  assert.equal(status.emergency_detected, true);
  assert.equal(status.emergency_active, true);
  assert.equal(status.awaiting_operator_lane, true);
  assert.equal(status.emergency_verification_status, "SIREN_AWAITING_LANE");
  assert.equal(status.detected_ambulance_lane, null);

  const assignRes = mgrSirenUnlocalized.selectEmergencyLaneByOperator("South", t + 100, p + 100);
  assert.equal(assignRes.updated, true);
  status = mgrSirenUnlocalized.getStatus(t + 100, p + 100);
  assert.equal(status.awaiting_operator_lane, false);
  assert.equal(status.current_lane, "South");
  assert.equal(status.lane_signals.South, "GREEN");
  assert.equal(status.lane_signals.North, "RED");

  // Combination 3 + Clearance Rules: Both active -> One clears -> Both clear -> Re-trigger cancels -> Full 5s clear restores normal
  const mgr = new EmergencyManager(null);
  mgr.updateConfig({ clearanceDurationMs: 5000 });
  let tc = 300_000;
  let pc = 3_000;

  mgr.ingestAudioDetection(
    {
      microphoneConnected: true,
      sirenDetected: true,
      confidence: 0.9,
      pattern: "WAIL",
      localizedLane: "West",
      timestamp: tc,
    },
    tc,
    pc
  );
  mgr.ingestVisionDetection(
    {
      cameraConnected: true,
      ambulanceDetected: true,
      lane: "East",
      confidence: 0.95,
      vehicleCountsByLane: { East: 4, North: 2, South: 6 },
      timestamp: tc,
    },
    tc,
    pc
  );
  status = mgr.getStatus(tc, pc);
  assert.equal(status.emergency_active, true);
  assert.equal(status.emergency_verification_status, "DUAL_CONFIRMED_ACTIVE");
  assert.equal(status.current_lane, "East", "Both active must always use camera lane");
  assert.equal(status.lane_signals.East, "GREEN");
  assert.equal(status.lane_signals.West, "RED");

  // Camera drops out while siren remains active -> maintain emergency priority, NO clearance countdown yet
  tc += 500;
  pc += 500;
  mgr.ingestVisionDetection(
    { cameraConnected: true, ambulanceDetected: false, lane: null, confidence: 0, timestamp: tc },
    tc,
    pc
  );
  mgr.ingestAudioDetection(
    { microphoneConnected: true, sirenDetected: true, confidence: 0.88, pattern: "WAIL", timestamp: tc },
    tc,
    pc
  );
  status = mgr.getStatus(tc, pc);
  assert.equal(status.emergency_active, true);
  assert.equal(status.clearance_active, false, "Clearance must NOT start while siren is still active");
  assert.equal(status.current_lane, "East");

  // Siren also clears -> NOW BOTH sources are inactive -> start 5-second clearance countdown
  tc += 300;
  pc += 300;
  mgr.ingestAudioDetection(
    { microphoneConnected: true, sirenDetected: false, confidence: 0.1, timestamp: tc },
    tc,
    pc
  );
  status = mgr.getStatus(tc, pc);
  assert.equal(status.emergency_active, true);
  assert.equal(status.clearance_active, true);
  assert.equal(status.clearance_remaining_sec, 5);
  assert.equal(status.emergency_verification_status, "CLEARING");

  // Still inactive at 3.5s -> keep emergency active
  tc += 3500;
  pc += 3500;
  status = mgr.getStatus(tc, pc);
  assert.equal(status.emergency_active, true);
  assert.equal(status.clearance_remaining_sec, 2);

  // Siren triggers again during clearance -> cancel countdown immediately!
  tc += 500;
  pc += 500;
  mgr.ingestAudioDetection(
    { microphoneConnected: true, sirenDetected: true, confidence: 0.86, pattern: "YELP", timestamp: tc },
    tc,
    pc
  );
  status = mgr.getStatus(tc, pc);
  assert.equal(status.emergency_active, true);
  assert.equal(status.clearance_active, false, "Siren re-detection during clearance must cancel countdown");
  assert.equal(status.current_lane, "East");

  // Now clear BOTH sources and wait full 5 seconds -> restore normal adaptive traffic
  tc += 300;
  pc += 300;
  mgr.ingestAudioDetection(
    { microphoneConnected: true, sirenDetected: false, confidence: 0.05, timestamp: tc },
    tc,
    pc
  );
  assert.equal(mgr.getStatus(tc, pc).clearance_active, true);

  tc += 5100;
  pc += 5100;
  status = mgr.getStatus(tc, pc);
  assert.equal(status.emergency_active, false);
  assert.equal(status.detected_ambulance_lane, null);
  assert.equal(status.normal_traffic_restored, true);
  assert.notEqual(status.current_lane, "East", "Cleared emergency lane must turn RED");
  assert.equal(status.lane_signals.East, "RED");
  assert.equal(Object.values(status.lane_signals).filter((v) => v === "GREEN").length, 1);
  assert.equal(status.lane_durations.South, 45);
  assert.equal(mgr.getRawEvents().length, 2);
  assert.equal(mgr.getRawEvents()[1].event, "EMERGENCY_STOPPED");

  console.log("  All 4 OR combinations, localization, operator lane prompt, and 5s clearance rules: PASS");
}

async function testLiveServerIntegration() {
  console.log("\n[4/4] Testing Live Server Endpoints, OR Detection & Auth Integration...");
  const baseUrl = "http://127.0.0.1:3000";
  const testEmail = `test_op_${Date.now()}@sirensync.org`;
  const testPass = "SirenSyncTest!2026";

  const regRes = await fetch(`${baseUrl}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name: "Test Operator",
      badgeId: "OP-999",
      email: testEmail,
      password: testPass,
    }),
  });
  assert.equal(regRes.status, 201, "Operator registration failed");

  const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: testEmail, password: testPass }),
  });
  assert.equal(loginRes.status, 200, "Operator login failed");
  const setCookie = loginRes.headers.get("set-cookie");
  assert.ok(setCookie, "Expected session cookie on login");
  const cookieHeader = setCookie.split(";")[0];

  // Test server-side dataset sample vision detection endpoint
  const detectRes = await fetch(`${baseUrl}/api/vision/detect-image`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Cookie: cookieHeader,
    },
    body: JSON.stringify({ sampleName: "ambu34.jpeg" }),
  });
  assert.equal(detectRes.status, 200);
  const detectJson = await detectRes.json();
  assert.equal(detectJson.ambulanceDetected, true, "ambu34.jpeg should detect ambulance via HTTP");

  const carRes = await fetch(`${baseUrl}/api/vision/detect-image`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Cookie: cookieHeader,
    },
    body: JSON.stringify({ sampleName: "car1.jpeg" }),
  });
  assert.equal(carRes.status, 200);
  const carJson = await carRes.json();
  assert.equal(carJson.ambulanceDetected, false, "car1.jpeg should NOT detect ambulance via HTTP");

  // 1. Siren-only unlocalized activates emergency and prompts operator lane selection
  const now = Date.now();
  const sirenRes = await fetch(`${baseUrl}/api/detection/audio`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookieHeader },
    body: JSON.stringify({
      microphoneConnected: true,
      sirenDetected: true,
      confidence: 0.9,
      pattern: "WAIL",
      dominantFreqHz: 980,
      localizedLane: null,
      timestamp: now,
    }),
  });
  assert.equal(sirenRes.status, 200);
  const sirenJson = await sirenRes.json();
  assert.equal(sirenJson.emergency_active, true, "Siren-only via HTTP must activate emergency");
  assert.equal(sirenJson.awaiting_operator_lane, true);

  // 2. Operator selects lane via POST /api/emergency/select-lane
  const selectRes = await fetch(`${baseUrl}/api/emergency/select-lane`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookieHeader },
    body: JSON.stringify({ lane: "West" }),
  });
  assert.equal(selectRes.status, 200);
  const selectJson = await selectRes.json();
  assert.equal(selectJson.updated, true);
  assert.equal(selectJson.status.current_lane, "West");
  assert.equal(selectJson.status.lane_signals.West, "GREEN");

  // 3. Dual vision overrides lane to camera lane (North)
  const dualRes = await fetch(`${baseUrl}/api/detection/vision`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookieHeader },
    body: JSON.stringify({
      cameraConnected: true,
      ambulanceDetected: true,
      lane: "North",
      confidence: 0.94,
      vehicleCountsByLane: { North: 3 },
      timestamp: now + 200,
    }),
  });
  assert.equal(dualRes.status, 200);
  const dualJson = await dualRes.json();
  assert.equal(dualJson.emergency_active, true);
  assert.equal(dualJson.current_lane, "North");
  assert.equal(dualJson.lane_signals.North, "GREEN");
  assert.equal(dualJson.lane_signals.South, "RED");

  // Verify history and CSV download
  const histRes = await fetch(`${baseUrl}/api/emergency/history`, {
    headers: { Cookie: cookieHeader },
  });
  assert.equal(histRes.status, 200);
  const histJson = await histRes.json();
  assert.ok(histJson.events.length >= 1);

  const csvRes = await fetch(`${baseUrl}/api/emergency/download`, {
    headers: { Cookie: cookieHeader },
  });
  assert.equal(csvRes.status, 200);
  const csvText = await csvRes.text();
  assert.ok(csvText.includes("EMERGENCY_STARTED"), "CSV should contain EMERGENCY_STARTED");

  // Clean up test emergency and disconnect sensors
  await fetch(`${baseUrl}/api/emergency/stop`, {
    method: "POST",
    headers: { Cookie: cookieHeader },
  });
  await fetch(`${baseUrl}/api/detection/sensors`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookieHeader },
    body: JSON.stringify({ cameraConnected: false, microphoneConnected: false }),
  });
  console.log("  Live HTTP API, OR Detection, Operator Lane Selection, History & Auth integration: PASS");
  return { cookieHeader, testEmail, testPass };
}

async function testSystemHealthMonitor(cookieHeader: string) {
  console.log("\n[5/5] Testing System Health Monitor (All 10 Scenarios)...");
  const baseUrl = "http://127.0.0.1:3000";

  // Verify auth protection on System Health page and API
  const unauthApi = await fetch(`${baseUrl}/api/health`);
  assert.equal(unauthApi.status, 401, "/api/health must require authentication");
  const unauthPage = await fetch(`${baseUrl}/dashboard/system-health`, {
    redirect: "manual",
  });
  assert.equal(unauthPage.status, 302, "/dashboard/system-health must redirect to /login when unauthenticated");

  const authPage = await fetch(`${baseUrl}/dashboard/system-health`, {
    headers: { Cookie: cookieHeader },
  });
  assert.equal(authPage.status, 200, "Authenticated operator should load System Health page");

  // 1. Backend running + 7. YOLO running + 8. Siren running + 9. Database connected (live HTTP /api/health)
  const healthRes = await fetch(`${baseUrl}/api/health`, {
    headers: { Cookie: cookieHeader },
  });
  assert.equal(healthRes.status, 200, "GET /api/health must succeed when backend is running");
  const healthJson = await healthRes.json();
  assert.equal(healthJson.server.status, "Online");
  assert.equal(healthJson.server.level, "healthy");
  assert.equal(healthJson.database.status, "Connected");
  assert.equal(healthJson.database.level, "healthy");
  assert.equal(healthJson.yolo.status, "Running");
  assert.equal(healthJson.yolo.ready, true);
  assert.equal(healthJson.siren.status, "Running");
  assert.equal(healthJson.siren.ready, true);
  assert.ok(healthJson.checked_at, "Health response must include timestamp");

  // 2. Backend stopped (unreachable port / connection refused)
  let backendStoppedDetected = false;
  try {
    await fetch("http://127.0.0.1:3999/api/health", {
      signal: AbortSignal.timeout(1000),
    });
  } catch {
    backendStoppedDetected = true;
  }
  assert.equal(backendStoppedDetected, true, "Stopped/unreachable backend must be detected as offline");

  // 3. Camera connected & 5. Microphone connected telemetry reporting via backend
  const sensorConnectedRes = await fetch(`${baseUrl}/api/detection/sensors`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookieHeader },
    body: JSON.stringify({
      cameraConnected: true,
      cameraError: null,
      microphoneConnected: true,
      microphoneError: null,
    }),
  });
  assert.equal(sensorConnectedRes.status, 200);
  const connectedHealth = await (
    await fetch(`${baseUrl}/api/health`, { headers: { Cookie: cookieHeader } })
  ).json();
  assert.equal(connectedHealth.sensor_telemetry.camera_connected, true);
  assert.equal(connectedHealth.sensor_telemetry.microphone_connected, true);
  assert.equal(connectedHealth.yolo.status, "Running");
  assert.equal(connectedHealth.siren.status, "Running");

  // 4. Camera unavailable & 6. Microphone unavailable telemetry reporting
  await fetch(`${baseUrl}/api/detection/sensors`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookieHeader },
    body: JSON.stringify({
      cameraConnected: false,
      cameraError: "No camera hardware found.",
      microphoneConnected: false,
      microphoneError: "No microphone hardware found.",
    }),
  });
  const unavailableHealth = await (
    await fetch(`${baseUrl}/api/health`, { headers: { Cookie: cookieHeader } })
  ).json();
  assert.equal(unavailableHealth.sensor_telemetry.camera_connected, false);
  assert.equal(unavailableHealth.sensor_telemetry.camera_error, "No camera hardware found.");
  assert.equal(unavailableHealth.sensor_telemetry.microphone_connected, false);
  assert.equal(unavailableHealth.sensor_telemetry.microphone_error, "No microphone hardware found.");

  // Clear test sensor error state
  await fetch(`${baseUrl}/api/detection/sensors`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookieHeader },
    body: JSON.stringify({
      cameraConnected: false,
      cameraError: null,
      microphoneConnected: false,
      microphoneError: null,
    }),
  });

  // 7 (edge). YOLO service model error & stopped states
  const model = loadAmbulanceModel();
  const yoloRunning = checkYoloServiceHealth(model, null, { serviceEnabled: true });
  assert.equal(yoloRunning.status, "Running");
  assert.equal(yoloRunning.ready, true);
  assert.equal(yoloRunning.level, "healthy");

  const yoloStopped = checkYoloServiceHealth(model, null, { serviceEnabled: false });
  assert.equal(yoloStopped.status, "Stopped");
  assert.equal(yoloStopped.ready, false);
  assert.equal(yoloStopped.level, "warning");

  const yoloError = checkYoloServiceHealth(null, "Missing models/ambulance_classifier.json");
  assert.equal(yoloError.status, "Error");
  assert.equal(yoloError.ready, false);
  assert.equal(yoloError.level, "failed");
  assert.ok(yoloError.error?.includes("Missing models/ambulance_classifier.json"));

  // 8 (edge). Siren detection service running, stopped & error states
  const sirenRunning = checkSirenServiceHealth({ serviceEnabled: true });
  assert.equal(sirenRunning.status, "Running");
  assert.equal(sirenRunning.ready, true);
  assert.equal(sirenRunning.level, "healthy");

  const sirenStopped = checkSirenServiceHealth({ serviceEnabled: false });
  assert.equal(sirenStopped.status, "Stopped");
  assert.equal(sirenStopped.ready, false);
  assert.equal(sirenStopped.level, "warning");

  const sirenError = checkSirenServiceHealth({ serviceError: "Audio FFT initialization failed" });
  assert.equal(sirenError.status, "Error");
  assert.equal(sirenError.level, "failed");

  // 9. Database connected & 10. Database disconnected (missing config + corrupted JSON store)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sirensync-db-health-"));
  const validDbPath = path.join(tmpDir, "events.json");
  fs.writeFileSync(validDbPath, "[]", "utf8");
  const dbConnected = checkDatabaseHealth(validDbPath);
  assert.equal(dbConnected.status, "Connected");
  assert.equal(dbConnected.level, "healthy");
  assert.equal(dbConnected.error, null);

  const dbUnconfigured = checkDatabaseHealth(null);
  assert.equal(dbUnconfigured.status, "Disconnected");
  assert.equal(dbUnconfigured.level, "failed");
  assert.ok(dbUnconfigured.error);

  const corruptDbPath = path.join(tmpDir, "corrupt.json");
  fs.writeFileSync(corruptDbPath, "{not-valid-json", "utf8");
  const dbCorrupt = checkDatabaseHealth(corruptDbPath);
  assert.equal(dbCorrupt.status, "Disconnected");
  assert.equal(dbCorrupt.level, "failed");
  assert.ok(dbCorrupt.error);

  fs.rmSync(tmpDir, { recursive: true, force: true });

  console.log("  All 10 System Health Monitor scenarios verified: PASS");
}

async function testAuthPersistenceProfileAndLogout(
  initialCookieHeader: string,
  testEmail: string,
  testPass: string
) {
  console.log("\n[6/6] Testing Persistent Auth, Profile, Logout, Restart Survival & Scroll Structure...");
  const baseUrl = "http://127.0.0.1:3000";

  // 1. Simulated server restart persistence check via isolated SQLite AuthStore
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sirensync-auth-test-"));
  const tmpAuthDbPath = path.join(tmpDir, "auth-restart-test.db");
  const store1 = new AuthStore(tmpAuthDbPath);
  const created = store1.createOperator({
    name: "Restart Test Operator",
    email: "restart@sirensync.org",
    badgeId: "OP-777",
    password: "StrongPassword!1",
    role: "Traffic Operator",
  });
  assert.equal(created.ok, true, "First-time operator creation must succeed");
  if (!created.ok) throw new Error("unreachable");

  const dup = store1.createOperator({
    name: "Duplicate User",
    email: "RESTART@sirensync.org",
    badgeId: "OP-778",
    password: "StrongPassword!2",
  });
  assert.equal(dup.ok, false);
  if (!dup.ok) assert.equal(dup.reason, "DUPLICATE_EMAIL");

  const sessionCreated = store1.createSession(created.operator.id, 60 * 60 * 1000);
  store1.close();

  // Reopen DB (simulating process restart)
  const store2 = new AuthStore(tmpAuthDbPath);
  const restoredSession = store2.getSessionByToken(sessionCreated.rawToken);
  assert.ok(restoredSession, "Session must survive DB close & reopen (server restart)");
  assert.equal(restoredSession.email, "restart@sirensync.org");
  assert.equal(restoredSession.role, "Traffic Operator");

  const validCreds = store2.verifyCredentials("restart@sirensync.org", "StrongPassword!1");
  assert.equal(validCreds.ok, true, "Registered user must authenticate after server restart");

  const wrongCreds = store2.verifyCredentials("restart@sirensync.org", "WrongPassword");
  assert.equal(wrongCreds.ok, false);
  if (!wrongCreds.ok) assert.equal(wrongCreds.reason, "INVALID_PASSWORD");

  const unknownCreds = store2.verifyCredentials("nobody@sirensync.org", "StrongPassword!1");
  assert.equal(unknownCreds.ok, false);
  if (!unknownCreds.ok) assert.equal(unknownCreds.reason, "UNREGISTERED_EMAIL");

  store2.deleteSessionByToken(sessionCreated.rawToken);
  assert.equal(store2.getSessionByToken(sessionCreated.rawToken), null, "Deleted session must not resolve");
  store2.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });

  // 2. Live HTTP duplicate email, wrong password & unregistered email responses
  const dupHttp = await fetch(`${baseUrl}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name: "Duplicate HTTP",
      email: testEmail,
      badgeId: "OP-999",
      password: testPass,
    }),
  });
  assert.equal(dupHttp.status, 409, "Duplicate registration must return 409 Conflict");
  const dupHttpJson = await dupHttp.json();
  assert.ok(dupHttpJson.error.toLowerCase().includes("already exists"));

  const wrongPassHttp = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: testEmail, password: "WrongPassword123!" }),
  });
  assert.equal(wrongPassHttp.status, 401);
  const wrongPassJson = await wrongPassHttp.json();
  assert.ok(wrongPassJson.error.toLowerCase().includes("password"));

  const unregisteredHttp = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: `missing_${Date.now()}@sirensync.org`, password: testPass }),
  });
  assert.equal(unregisteredHttp.status, 401);
  const unregisteredJson = await unregisteredHttp.json();
  assert.ok(unregisteredJson.error.toLowerCase().includes("no account found"));

  // 3. Authenticated /api/auth/me & profile fields
  const meRes = await fetch(`${baseUrl}/api/auth/me`, {
    headers: { Cookie: initialCookieHeader },
  });
  assert.equal(meRes.status, 200);
  const meJson = await meRes.json();
  assert.equal(meJson.name, "Test Operator");
  assert.equal(meJson.email, testEmail.toLowerCase());
  assert.equal(meJson.badgeId, "OP-999");
  assert.equal(meJson.role, "Traffic Operator");
  assert.ok(meJson.id);
  assert.ok(meJson.createdAt);

  // 4. Dashboard navigation, no-cache headers, profile dropdown & sidebar-menu-scroll markup
  const dashboardRoutes = [
    "/dashboard",
    "/dashboard/live-traffic",
    "/dashboard/emergency-control",
    "/dashboard/traffic-analytics",
    "/dashboard/emergency-history",
    "/dashboard/system-health",
    "/dashboard/profile",
  ];

  for (const route of dashboardRoutes) {
    const pageRes = await fetch(`${baseUrl}${route}`, {
      headers: { Cookie: initialCookieHeader },
    });
    assert.equal(pageRes.status, 200, `Authenticated route ${route} must return 200`);
    const cacheCtrl = pageRes.headers.get("cache-control") || "";
    assert.ok(
      cacheCtrl.includes("no-store"),
      `Protected route ${route} must send Cache-Control: no-store`
    );
    const html = await pageRes.text();
    assert.ok(html.includes('class="sidebar-menu-scroll"'), `${route} must include .sidebar-menu-scroll`);
    assert.ok(html.includes('id="profileMenu"'), `${route} must include #profileMenu`);
    assert.ok(html.includes('id="profileDropdown"'), `${route} must include #profileDropdown`);
    assert.ok(html.includes("My Profile"), `${route} dropdown must include My Profile`);
    assert.ok(html.includes("Account Information"), `${route} dropdown must include Account Information`);
    assert.ok(html.includes("Logout"), `${route} dropdown must include Logout`);
  }

  // 5. Logout destroys session & blocks subsequent dashboard/API access
  const logoutRes = await fetch(`${baseUrl}/api/auth/logout`, {
    method: "POST",
    headers: { Cookie: initialCookieHeader },
  });
  assert.equal(logoutRes.status, 200);

  const postLogoutMe = await fetch(`${baseUrl}/api/auth/me`, {
    headers: { Cookie: initialCookieHeader },
  });
  assert.equal(postLogoutMe.status, 401, "Old session cookie must fail after logout");

  const postLogoutProfile = await fetch(`${baseUrl}/dashboard/profile`, {
    headers: { Cookie: initialCookieHeader },
    redirect: "manual",
  });
  assert.equal(postLogoutProfile.status, 302, "Protected profile page must redirect after logout");

  // 6. Re-login with same registered account succeeds without re-registering
  const reloginRes = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: testEmail, password: testPass }),
  });
  assert.equal(reloginRes.status, 200, "Previously registered user must be able to log in again");
  const reloginCookie = reloginRes.headers.get("set-cookie")?.split(";")[0];
  assert.ok(reloginCookie);

  const reloginProfile = await fetch(`${baseUrl}/dashboard/profile`, {
    headers: { Cookie: reloginCookie },
  });
  assert.equal(reloginProfile.status, 200);

  // Clean up test session & operator from live SQLite DB
  await fetch(`${baseUrl}/api/auth/logout`, {
    method: "POST",
    headers: { Cookie: reloginCookie },
  });
  const liveAuthStore = new AuthStore();
  liveAuthStore.deleteOperatorByEmail(testEmail);
  liveAuthStore.close();

  console.log("  All Auth persistence, Profile, Logout, Cache-Control & Scroll tests: PASS");
}

async function testMultipleEmergencies(cookieHeader: string) {
  console.log("\n[6/7] Testing Multiple Emergency Priority Handling (ETA, Tie-Breakers, Queue, 4-Way Handoff & Safe Hold)...");

  const assertSingleOrNoGreen = (status: ReturnType<EmergencyManager["getStatus"]>, context: string) => {
    const greenCount = LANES.filter((l) => status.lane_signals[l] === "GREEN").length;
    assert.ok(greenCount <= 1, `${context}: at most 1 GREEN signal allowed, got ${greenCount}`);
  };

  // 1. Simultaneous North & East (different ETAs from bounding boxes)
  const mgr1 = new EmergencyManager(null);
  let t = 5_000_000;
  let perf = 10_000;
  mgr1.ingestVisionDetection(
    {
      cameraConnected: true,
      ambulanceDetected: true,
      lane: "East",
      confidence: 0.91,
      detectedAmbulances: [
        // Smaller box -> further away -> larger ETA
        { lane: "North", confidence: 0.93, normalizedBbox: [0.46, 0.45, 0.08, 0.1] },
        // Larger box -> closer -> earliest ETA
        { lane: "East", confidence: 0.89, normalizedBbox: [0.7, 0.35, 0.28, 0.38] },
      ],
      timestamp: t,
    },
    t,
    perf
  );
  let s1 = mgr1.getStatus(t, perf);
  assertSingleOrNoGreen(s1, "Simultaneous North+East");
  assert.equal(s1.emergency_active, true);
  assert.equal(s1.active_emergency_count, 2, "Must track 2 separate emergency records");
  assert.equal(s1.current_lane, "East", "Closer ETA ambulance (East) must get GREEN priority");
  assert.equal(s1.lane_signals.East, "GREEN");
  assert.equal(s1.lane_signals.North, "RED");
  assert.equal(s1.emergency_queue[0].lane, "East");
  assert.equal(s1.emergency_queue[0].state, "ACTIVE_PRIORITY");
  assert.equal(s1.emergency_queue[1].lane, "North");
  assert.equal(s1.emergency_queue[1].state, "QUEUED");
  assert.ok(
    typeof s1.emergency_queue[0].estimatedArrivalSec === "number" &&
      typeof s1.emergency_queue[1].estimatedArrivalSec === "number" &&
      s1.emergency_queue[0].estimatedArrivalSec < s1.emergency_queue[1].estimatedArrivalSec,
    "East ETA must be earlier than North ETA"
  );

  // 2. Consistent configurable tie-breaking rules when ETAs are equal/unavailable
  // 2a. DETECTION_ORDER
  const mgrDet = new EmergencyManager(null);
  mgrDet.updateConfig({ tieBreakerRule: "DETECTION_ORDER" });
  mgrDet.ingestVisionDetection({ cameraConnected: true, ambulanceDetected: true, lane: "West", confidence: 0.8, timestamp: t }, t, perf);
  mgrDet.ingestVisionDetection({ cameraConnected: true, ambulanceDetected: true, lane: "North", confidence: 0.96, timestamp: t + 200 }, t + 200, perf + 200);
  const sDet = mgrDet.getStatus(t + 200, perf + 200);
  assert.equal(sDet.current_lane, "West", "DETECTION_ORDER tie-breaker must prioritize earlier detected West");

  // 2b. DIRECTION_ORDER
  const mgrDir = new EmergencyManager(null);
  mgrDir.updateConfig({
    tieBreakerRule: "DIRECTION_ORDER",
    directionPriorityOrder: ["South", "West", "East", "North"],
  });
  mgrDir.ingestVisionDetection(
    {
      cameraConnected: true,
      ambulanceDetected: true,
      lane: "North",
      confidence: 0.95,
      detectedAmbulances: [
        { lane: "North", confidence: 0.95 },
        { lane: "South", confidence: 0.82 },
      ],
      timestamp: t,
    },
    t,
    perf
  );
  const sDir = mgrDir.getStatus(t, perf);
  assert.equal(sDir.current_lane, "South", "DIRECTION_ORDER must pick configured first direction (South)");

  // 2c. HIGHEST_CONFIDENCE
  const mgrConf = new EmergencyManager(null);
  mgrConf.updateConfig({ tieBreakerRule: "HIGHEST_CONFIDENCE" });
  mgrConf.ingestVisionDetection(
    {
      cameraConnected: true,
      ambulanceDetected: true,
      lane: "North",
      confidence: 0.94,
      detectedAmbulances: [
        { lane: "North", confidence: 0.75 },
        { lane: "East", confidence: 0.94 },
      ],
      timestamp: t,
    },
    t,
    perf
  );
  const sConf = mgrConf.getStatus(t, perf);
  assert.equal(sConf.current_lane, "East", "HIGHEST_CONFIDENCE must pick East (0.94 > 0.75)");

  // 2d. LANE_DENSITY
  const mgrDens = new EmergencyManager(null);
  mgrDens.updateConfig({ tieBreakerRule: "LANE_DENSITY" });
  mgrDens.updateVehicleCount("West", 9);
  mgrDens.updateVehicleCount("South", 1);
  mgrDens.ingestVisionDetection(
    {
      cameraConnected: true,
      ambulanceDetected: true,
      lane: "South",
      confidence: 0.9,
      detectedAmbulances: [
        { lane: "South", confidence: 0.95 },
        { lane: "West", confidence: 0.85 },
      ],
      timestamp: t,
    },
    t,
    perf
  );
  const sDens = mgrDens.getStatus(t, perf);
  assert.equal(sDens.current_lane, "West", "LANE_DENSITY must pick denser West lane (9 vs 1)");

  // 3. Simultaneous South & West + independent 5s clearance + ALL-RED safe transition + restoration
  const mgrSW = new EmergencyManager(null);
  mgrSW.updateConfig({ clearanceDurationMs: 5000, transitionAllRedMs: 1500 });
  t = 6_000_000;
  perf = 20_000;
  mgrSW.ingestVisionDetection(
    {
      cameraConnected: true,
      ambulanceDetected: true,
      lane: "South",
      confidence: 0.9,
      detectedAmbulances: [
        { lane: "South", confidence: 0.9, estimatedArrivalSec: 2.0 },
        { lane: "West", confidence: 0.88, estimatedArrivalSec: 7.0 },
      ],
      timestamp: t,
    },
    t,
    perf
  );
  let swStatus = mgrSW.getStatus(t, perf);
  assert.equal(swStatus.current_lane, "South");
  assert.equal(swStatus.lane_signals.South, "GREEN");
  assert.equal(swStatus.lane_signals.West, "RED");

  // South passes; West remains approaching -> West keeps heartbeat fresh, South starts 5s clearance
  t += 1000;
  perf += 1000;
  mgrSW.ingestVisionDetection(
    {
      cameraConnected: true,
      ambulanceDetected: true,
      lane: "West",
      confidence: 0.9,
      detectedAmbulances: [{ lane: "West", confidence: 0.9, estimatedArrivalSec: 6.0 }],
      timestamp: t,
    },
    t,
    perf
  );
  swStatus = mgrSW.getStatus(t, perf);
  assertSingleOrNoGreen(swStatus, "South clearing while West waiting");
  assert.equal(swStatus.current_lane, "South", "South remains GREEN during its 5s clearance");
  assert.equal(swStatus.clearance_active, true);
  assert.equal(swStatus.lane_signals.West, "RED");
  assert.equal(swStatus.active_emergency_count, 2);

  // Advance 5.1s keeping West alive -> South finishes clearing -> ALL-RED safe transition to West
  for (let step = 1; step <= 4; step++) {
    t += 1200;
    perf += 1200;
    mgrSW.ingestVisionDetection(
      {
        cameraConnected: true,
        ambulanceDetected: true,
        lane: "West",
        confidence: 0.9,
        detectedAmbulances: [{ lane: "West", confidence: 0.9, estimatedArrivalSec: 5.0 - step }],
        timestamp: t,
      },
      t,
      perf
    );
  }
  t += 400;
  perf += 400;
  swStatus = mgrSW.getStatus(t, perf);
  assertSingleOrNoGreen(swStatus, "ALL-RED transition between South and West");
  assert.equal(swStatus.emergency_active, true, "Emergency must remain active while West waits");
  assert.equal(swStatus.signal_transition_active, true, "Must execute safe ALL-RED intergreen transition");
  assert.equal(swStatus.traffic_signal, "ALL_RED");
  assert.equal(swStatus.current_lane, null);
  for (const lane of LANES) {
    assert.equal(swStatus.lane_signals[lane], "RED", `All lanes must be RED during safe transition (${lane})`);
  }

  // After 1.5s all-red transition -> West promotes to GREEN
  t += 1600;
  perf += 1600;
  mgrSW.ingestVisionDetection(
    {
      cameraConnected: true,
      ambulanceDetected: true,
      lane: "West",
      confidence: 0.91,
      detectedAmbulances: [{ lane: "West", confidence: 0.91, estimatedArrivalSec: 1.5 }],
      timestamp: t,
    },
    t,
    perf
  );
  swStatus = mgrSW.getStatus(t, perf);
  assertSingleOrNoGreen(swStatus, "West promoted after ALL-RED transition");
  assert.equal(swStatus.signal_transition_active, false);
  assert.equal(swStatus.current_lane, "West");
  assert.equal(swStatus.lane_signals.West, "GREEN");
  assert.equal(swStatus.lane_signals.South, "RED");

  // West also passes and 5s clearance elapses -> normal adaptive scheduling resumes
  t += 500;
  perf += 500;
  mgrSW.ingestVisionDetection(
    { cameraConnected: true, ambulanceDetected: false, lane: null, confidence: 0, detectedAmbulances: [], timestamp: t },
    t,
    perf
  );
  t += 2000;
  perf += 2000;
  assert.equal(mgrSW.getStatus(t, perf).emergency_active, true, "West must stay in 5s clearance before normal restore");
  t += 3200;
  perf += 3200;
  const restoredSw = mgrSW.getStatus(t, perf);
  assert.equal(restoredSw.emergency_active, false, "Normal traffic must resume after ALL emergencies clear");
  assert.equal(restoredSw.active_emergency_count, 0);
  assert.equal(restoredSw.normal_traffic_restored, true);

  // 4. All 4 Directions Simultaneously (North, South, East, West)
  const mgrAll4 = new EmergencyManager(null);
  mgrAll4.updateConfig({ clearanceDurationMs: 5000, transitionAllRedMs: 1500 });
  t = 7_000_000;
  perf = 30_000;
  const allFourInput = [
    { lane: "South" as const, confidence: 0.85, estimatedArrivalSec: 11.0 },
    { lane: "East" as const, confidence: 0.92, estimatedArrivalSec: 2.0 },
    { lane: "North" as const, confidence: 0.88, estimatedArrivalSec: 8.0 },
    { lane: "West" as const, confidence: 0.90, estimatedArrivalSec: 5.0 },
  ];
  mgrAll4.ingestVisionDetection(
    {
      cameraConnected: true,
      ambulanceDetected: true,
      lane: "East",
      confidence: 0.92,
      detectedAmbulances: allFourInput,
      timestamp: t,
    },
    t,
    perf
  );
  const sAll4 = mgrAll4.getStatus(t, perf);
  assertSingleOrNoGreen(sAll4, "All 4 directions initial");
  assert.equal(sAll4.active_emergency_count, 4);
  assert.deepEqual(
    sAll4.emergency_queue.map((q) => q.lane),
    ["East", "West", "North", "South"],
    "Queue must sort all 4 ambulances by earliest ETA"
  );
  assert.equal(sAll4.current_lane, "East");

  // Sequentially pass East -> West -> North -> South and verify handoff + non-premature restoration
  const remainingOrder: Array<"West" | "North" | "South"> = ["West", "North", "South"];
  for (let i = 0; i < remainingOrder.length; i++) {
    const activeSet = remainingOrder.slice(i);
    for (let step = 0; step < 5; step++) {
      t += 1300;
      perf += 1300;
      mgrAll4.ingestVisionDetection(
        {
          cameraConnected: true,
          ambulanceDetected: true,
          lane: activeSet[0],
          confidence: 0.9,
          detectedAmbulances: activeSet.map((ln, idx) => ({
            lane: ln,
            confidence: 0.9,
            estimatedArrivalSec: 2 + idx * 3,
          })),
          timestamp: t,
        },
        t,
        perf
      );
      assertSingleOrNoGreen(mgrAll4.getStatus(t, perf), `4-way clearance step ${step}`);
    }
    const midTrans = mgrAll4.getStatus(t, perf);
    assert.equal(midTrans.signal_transition_active, true, `Expected ALL-RED transition before ${activeSet[0]}`);
    assert.equal(midTrans.traffic_signal, "ALL_RED");
    t += 1600;
    perf += 1600;
    mgrAll4.ingestVisionDetection(
      {
        cameraConnected: true,
        ambulanceDetected: true,
        lane: activeSet[0],
        confidence: 0.9,
        detectedAmbulances: activeSet.map((ln, idx) => ({
          lane: ln,
          confidence: 0.9,
          estimatedArrivalSec: 2 + idx * 3,
        })),
        timestamp: t,
      },
      t,
      perf
    );
    const handoffStatus = mgrAll4.getStatus(t, perf);
    assertSingleOrNoGreen(handoffStatus, `4-way promoted ${activeSet[0]}`);
    assert.equal(handoffStatus.emergency_active, true);
    assert.equal(handoffStatus.current_lane, activeSet[0], `${activeSet[0]} must take GREEN next`);
  }

  // Clear final South ambulance
  t += 500;
  perf += 500;
  mgrAll4.ingestVisionDetection(
    { cameraConnected: true, ambulanceDetected: false, lane: null, confidence: 0, detectedAmbulances: [], timestamp: t },
    t,
    perf
  );
  t += 5200;
  perf += 5200;
  const all4Done = mgrAll4.getStatus(t, perf);
  assert.equal(all4Done.emergency_active, false, "Normal traffic restores only after all 4 ambulances clear");
  assert.equal(all4Done.active_emergency_count, 0);

  // 5. Uncertain / unidentified direction -> safe ALL-RED hold + operator alert & recovery
  const mgrSafe = new EmergencyManager(null);
  t = 8_000_000;
  perf = 40_000;
  mgrSafe.ingestVisionDetection(
    {
      cameraConnected: true,
      ambulanceDetected: true,
      lane: null,
      directionUncertain: true,
      confidence: 0.86,
      timestamp: t,
    },
    t,
    perf
  );
  const safeStatus = mgrSafe.getStatus(t, perf);
  assertSingleOrNoGreen(safeStatus, "Uncertain direction safe hold");
  assert.equal(safeStatus.emergency_active, true);
  assert.equal(safeStatus.safe_hold_active, true);
  assert.equal(safeStatus.traffic_signal, "ALL_RED");
  assert.equal(safeStatus.current_lane, null);
  assert.ok(safeStatus.safety_alert && safeStatus.safety_alert.length > 0, "Safety alert must be populated");
  for (const lane of LANES) {
    assert.equal(safeStatus.lane_signals[lane], "RED", `${lane} must be RED in safe hold`);
  }
  const resolvedOp = mgrSafe.selectEmergencyLaneByOperator("North", t + 200, perf + 200);
  assert.equal(resolvedOp.updated, true);
  const afterOpStatus = mgrSafe.getStatus(t + 200, perf + 200);
  assert.equal(afterOpStatus.safe_hold_active, false);
  assert.equal(afterOpStatus.current_lane, "North");
  assert.equal(afterOpStatus.lane_signals.North, "GREEN");

  // 6. Live HTTP API verification for multi-ambulance detection + tie-breaker config
  const baseUrl = "http://127.0.0.1:3000";
  const cfgRes = await fetch(`${baseUrl}/api/detection/config`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookieHeader },
    body: JSON.stringify({ tieBreakerRule: "HIGHEST_CONFIDENCE", transitionAllRedMs: 1500 }),
  });
  assert.equal(cfgRes.status, 200);
  const nowHttp = Date.now();
  const multiHttpRes = await fetch(`${baseUrl}/api/detection/vision`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookieHeader },
    body: JSON.stringify({
      cameraConnected: true,
      ambulanceDetected: true,
      lane: "North",
      confidence: 0.95,
      detectedAmbulances: [
        { lane: "North", confidence: 0.72 },
        { lane: "East", confidence: 0.95 },
      ],
      timestamp: nowHttp,
    }),
  });
  assert.equal(multiHttpRes.status, 200);
  const multiHttpJson = await multiHttpRes.json();
  assert.equal(multiHttpJson.emergency_active, true);
  assert.equal(multiHttpJson.active_emergency_count, 2);
  assert.equal(multiHttpJson.current_lane, "East", "HTTP multi-ambulance HIGHEST_CONFIDENCE should pick East");
  assert.equal(multiHttpJson.lane_signals.East, "GREEN");
  assert.equal(multiHttpJson.lane_signals.North, "RED");

  // Clean up HTTP multi-emergency state back to defaults
  await fetch(`${baseUrl}/api/detection/config`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookieHeader },
    body: JSON.stringify({ tieBreakerRule: "DETECTION_ORDER", transitionAllRedMs: 1500 }),
  });
  await fetch(`${baseUrl}/api/emergency/stop`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookieHeader },
    body: JSON.stringify({ clearAll: true }),
  });
  await fetch(`${baseUrl}/api/detection/sensors`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookieHeader },
    body: JSON.stringify({ cameraConnected: false, microphoneConnected: false }),
  });

  console.log("  All Multi-Emergency Queue, ETA, Tie-Breaker, 4-Way Handoff & Safe Hold tests: PASS");
}

async function main() {
  await testVisionIndependent();
  testAudioIndependent();
  testDualDetectionAndClearance();
  const { cookieHeader, testEmail, testPass } = await testLiveServerIntegration();
  await testSystemHealthMonitor(cookieHeader);
  await testMultipleEmergencies(cookieHeader);
  await testAuthPersistenceProfileAndLogout(cookieHeader, testEmail, testPass);
  console.log("\nALL SIRENSYNC DETECTION, MULTI-EMERGENCY, HEALTH, AUTH & INTEGRATION TESTS PASSED!");
}

main().catch((err) => {
  console.error("Test failure:", err);
  process.exit(1);
});
