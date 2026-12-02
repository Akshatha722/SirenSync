import fs from "node:fs";
import path from "node:path";
import { classifyFeatures, type AmbulanceModelWeights } from "../vision/features.ts";
import { SirenDetectorEngine } from "../audio/sirenDetector.ts";
import type { EmergencyManager } from "../emergency/emergencyManager.ts";
import type { AuthStore } from "../auth/authStore.ts";

export type HealthLevel = "healthy" | "warning" | "failed";

export interface ComponentHealth {
  id: "camera" | "microphone" | "yolo" | "siren" | "backend" | "database";
  name: string;
  status: string;
  level: HealthLevel;
  ready?: boolean;
  lastChecked: string;
  error: string | null;
  details?: string;
}

export interface BackendHealthResponse {
  checked_at: string;
  overall_health: "Healthy" | "Warning" | "Critical";
  server: ComponentHealth;
  database: ComponentHealth;
  yolo: ComponentHealth;
  siren: ComponentHealth;
  sensor_telemetry: {
    camera_connected: boolean;
    camera_error: string | null;
    microphone_connected: boolean;
    microphone_error: string | null;
  };
}

export function checkDatabaseHealth(
  persistencePath: string | null,
  nowIso: string = new Date().toISOString(),
  authStore?: AuthStore | null
): ComponentHealth {
  if (!persistencePath) {
    return {
      id: "database",
      name: "Database",
      status: "Disconnected",
      level: "failed",
      lastChecked: nowIso,
      error: "Database persistence path is not configured.",
    };
  }

  const dir = path.dirname(persistencePath);
  const probeFile = path.join(dir, `.health_probe_${process.pid}_${Date.now()}`);

  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.accessSync(dir, fs.constants.R_OK | fs.constants.W_OK);

    // Verify existing store file is readable and valid JSON if it already exists
    if (fs.existsSync(persistencePath)) {
      const raw = fs.readFileSync(persistencePath, "utf8");
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) {
        throw new Error("Emergency event store schema is corrupted (expected JSON array).");
      }
    }

    // Verify SQLite auth/session database if provided
    let sqliteDetails = "";
    if (authStore) {
      const authStatus = authStore.checkHealth();
      if (!authStatus.ok) {
        throw new Error(authStatus.error || "SQLite database connection check failed.");
      }
      sqliteDetails = ` · SQLite Auth DB (${authStatus.operatorCount} operator(s))`;
    }

    // Verify write/delete capability on the backing store directory
    fs.writeFileSync(probeFile, "ok", "utf8");
    fs.unlinkSync(probeFile);

    return {
      id: "database",
      name: "Database",
      status: "Connected",
      level: "healthy",
      lastChecked: nowIso,
      error: null,
      details: `Connected (${path.basename(persistencePath)})${sqliteDetails}`,
    };
  } catch (err) {
    try {
      if (fs.existsSync(probeFile)) fs.unlinkSync(probeFile);
    } catch {
      // ignore cleanup error
    }
    const message =
      err instanceof Error ? err.message : "Database storage check failed.";
    return {
      id: "database",
      name: "Database",
      status: "Disconnected",
      level: "failed",
      lastChecked: nowIso,
      error: message,
    };
  }
}

export function checkYoloServiceHealth(
  model: AmbulanceModelWeights | null,
  modelLoadError: string | null,
  options: {
    serviceEnabled?: boolean;
    cameraConnected?: boolean;
    nowIso?: string;
  } = {}
): ComponentHealth {
  const nowIso = options.nowIso ?? new Date().toISOString();
  const serviceEnabled = options.serviceEnabled ?? true;

  if (modelLoadError || !model) {
    return {
      id: "yolo",
      name: "YOLO Ambulance Detection",
      status: "Error",
      level: "failed",
      ready: false,
      lastChecked: nowIso,
      error: modelLoadError || "YOLO ambulance detection model failed to load.",
    };
  }

  if (!serviceEnabled) {
    return {
      id: "yolo",
      name: "YOLO Ambulance Detection",
      status: "Stopped",
      level: "warning",
      ready: false,
      lastChecked: nowIso,
      error: "YOLO detection service is stopped.",
    };
  }

  try {
    if (
      !Number.isFinite(model.inputSize) ||
      model.inputSize <= 0 ||
      !Array.isArray(model.w1) ||
      !Array.isArray(model.w2) ||
      !Array.isArray(model.classes) ||
      !model.classes.includes("ambulance")
    ) {
      throw new Error("Invalid YOLO classifier weight structure.");
    }

    // Real inference self-check with zero feature vector
    const probeFeatures = new Array<number>(model.inputSize).fill(0);
    const probeResult = classifyFeatures(probeFeatures, model);
    if (!Number.isFinite(probeResult.ambulanceConfidence)) {
      throw new Error("Classifier inference returned non-finite confidence.");
    }

    return {
      id: "yolo",
      name: "YOLO Ambulance Detection",
      status: "Running",
      level: "healthy",
      ready: true,
      lastChecked: nowIso,
      error: null,
      details: options.cameraConnected
        ? "AI Engine Ready · Processing live camera feed"
        : "AI Engine Ready · Model loaded and verified",
    };
  } catch (err) {
    return {
      id: "yolo",
      name: "YOLO Ambulance Detection",
      status: "Error",
      level: "failed",
      ready: false,
      lastChecked: nowIso,
      error:
        err instanceof Error ? err.message : "YOLO detection model check failed.",
    };
  }
}

export function checkSirenServiceHealth(options: {
  serviceEnabled?: boolean;
  serviceError?: string | null;
  microphoneConnected?: boolean;
  latestPattern?: string;
  nowIso?: string;
} = {}): ComponentHealth {
  const nowIso = options.nowIso ?? new Date().toISOString();
  const serviceEnabled = options.serviceEnabled ?? true;

  if (options.serviceError) {
    return {
      id: "siren",
      name: "Siren Detection",
      status: "Error",
      level: "failed",
      ready: false,
      lastChecked: nowIso,
      error: options.serviceError,
    };
  }

  if (!serviceEnabled) {
    return {
      id: "siren",
      name: "Siren Detection",
      status: "Stopped",
      level: "warning",
      ready: false,
      lastChecked: nowIso,
      error: "Siren detection DSP service is stopped.",
    };
  }

  try {
    // Real runtime DSP check via SirenDetectorEngine
    const probeEngine = new SirenDetectorEngine();
    const silentSpectrum = new Float32Array(2048).fill(-100);
    const res = probeEngine.processSpectrumDb(silentSpectrum, 44100, 4096, Date.now());
    if (!res || typeof res.sirenDetected !== "boolean") {
      throw new Error("Siren DSP engine probe returned invalid output.");
    }

    return {
      id: "siren",
      name: "Siren Detection",
      status: "Running",
      level: "healthy",
      ready: true,
      lastChecked: nowIso,
      error: null,
      details: options.microphoneConnected
        ? `AI Engine Ready · Live audio (${options.latestPattern ?? "LISTENING"})`
        : "AI Engine Ready · FFT siren analyzer verified",
    };
  } catch (err) {
    return {
      id: "siren",
      name: "Siren Detection",
      status: "Error",
      level: "failed",
      ready: false,
      lastChecked: nowIso,
      error:
        err instanceof Error ? err.message : "Siren detection engine probe failed.",
    };
  }
}

export function buildBackendHealthReport(params: {
  emergencyManager: EmergencyManager;
  authStore?: AuthStore | null;
  ambulanceModel: AmbulanceModelWeights | null;
  ambulanceModelError: string | null;
  yoloEnabled?: boolean;
  sirenEnabled?: boolean;
  sirenError?: string | null;
  now?: Date;
}): BackendHealthResponse {
  const now = params.now ?? new Date();
  const nowIso = now.toISOString();
  const liveStatus = params.emergencyManager.getStatus(now.getTime(), performance.now());

  const server: ComponentHealth = {
    id: "backend",
    name: "Backend Server",
    status: "Online",
    level: "healthy",
    lastChecked: nowIso,
    error: null,
    details: `Node.js Express API (Uptime ${Math.round(process.uptime())}s)`,
  };

  const database = checkDatabaseHealth(
    params.emergencyManager.getPersistencePath(),
    nowIso,
    params.authStore
  );

  const yolo = checkYoloServiceHealth(
    params.ambulanceModel,
    params.ambulanceModelError,
    {
      serviceEnabled: params.yoloEnabled ?? true,
      cameraConnected: liveStatus.camera_connected,
      nowIso,
    }
  );

  const siren = checkSirenServiceHealth({
    serviceEnabled: params.sirenEnabled ?? true,
    serviceError: params.sirenError ?? null,
    microphoneConnected: liveStatus.microphone_connected,
    latestPattern: liveStatus.siren_pattern,
    nowIso,
  });

  const checks = [server, database, yolo, siren];
  const hasFailed = checks.some((c) => c.level === "failed");
  const hasWarning = checks.some((c) => c.level === "warning");

  return {
    checked_at: nowIso,
    overall_health: hasFailed ? "Critical" : hasWarning ? "Warning" : "Healthy",
    server,
    database,
    yolo,
    siren,
    sensor_telemetry: {
      camera_connected: liveStatus.camera_connected,
      camera_error: liveStatus.camera_error,
      microphone_connected: liveStatus.microphone_connected,
      microphone_error: liveStatus.microphone_error,
    },
  };
}
