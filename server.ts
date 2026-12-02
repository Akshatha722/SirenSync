import express from "express";
import type { NextFunction, Request, Response } from "express";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  EmergencyManager,
  isValidLane,
  isValidTieBreakerRule,
  LANES,
  type DetectedAmbulanceInput,
  type EmergencyEvent,
} from "./src/emergency/emergencyManager.ts";
import {
  detectAmbulanceInImageBuffer,
  loadAmbulanceModel,
} from "./src/vision/detector.ts";
import type { AmbulanceModelWeights, Lane } from "./src/vision/features.ts";
import { buildBackendHealthReport } from "./src/health/healthMonitor.ts";
import { AuthStore, type SessionRecord } from "./src/auth/authStore.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BASE_DIR = __dirname;
const TEMPLATES_DIR = path.join(BASE_DIR, "frontend", "templates");
const DATASET_VAL_DIR = path.join(
  BASE_DIR,
  "datasets",
  "ambulance_dataset",
  "images",
  "val"
);
const DATASET_NEG_DIR = path.join(
  BASE_DIR,
  "datasets",
  "ambulance_dataset",
  "images",
  "negative"
);

const app = express();
app.set("trust proxy", 1);

const PORT = Number(process.env.PORT) || 3000;
const SESSION_COOKIE_NAME = "sirensync_session";
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;

app.use(express.json({ limit: "8mb" }));
app.use(
  "/static",
  express.static(path.join(BASE_DIR, "frontend", "static"), {
    setHeaders: (res) => {
      res.setHeader("Cache-Control", "no-store");
    },
  })
);

// Serve local TensorFlow.js & COCO-SSD browser bundles (zero external script CDN dependency)
app.get("/vendor/tf.min.js", (_req: Request, res: Response) => {
  res.sendFile(
    path.join(BASE_DIR, "node_modules", "@tensorflow", "tfjs", "dist", "tf.min.js")
  );
});

app.get("/vendor/coco-ssd.min.js", (_req: Request, res: Response) => {
  res.sendFile(
    path.join(
      BASE_DIR,
      "node_modules",
      "@tensorflow-models",
      "coco-ssd",
      "dist",
      "coco-ssd.min.js"
    )
  );
});

interface AuthenticatedRequest extends Request {
  operator?: SessionRecord;
  rawSessionToken?: string;
}

const authStore = new AuthStore();
const emergencyManager = new EmergencyManager();
let ambulanceModel: AmbulanceModelWeights | null = null;
let ambulanceModelError: string | null = null;
try {
  ambulanceModel = loadAmbulanceModel();
} catch (err) {
  ambulanceModelError =
    err instanceof Error ? err.message : "Failed to load YOLO ambulance model";
  console.error("Ambulance model load error:", ambulanceModelError);
}

// Periodically evaluate emergency clearance timeouts even when frames stop arriving
const evaluationTimer = setInterval(() => {
  emergencyManager.evaluate(Date.now(), performance.now());
}, 500);
evaluationTimer.unref();

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!cookieHeader) return cookies;

  for (const part of cookieHeader.split(";")) {
    const eqIndex = part.indexOf("=");
    if (eqIndex <= 0) continue;
    const key = part.slice(0, eqIndex).trim();
    const val = part.slice(eqIndex + 1).trim();
    try {
      cookies[key] = decodeURIComponent(val);
    } catch {
      cookies[key] = val;
    }
  }
  return cookies;
}

function getFirstHeaderValue(
  header: string | string[] | undefined
): string | null {
  if (typeof header === "string") {
    return header.split(",")[0].trim();
  }
  if (Array.isArray(header) && header.length > 0) {
    return header[0].split(",")[0].trim();
  }
  return null;
}

function isHttpsRequest(req: Request): boolean {
  if (req.secure) return true;

  const forwardedProto = getFirstHeaderValue(req.headers["x-forwarded-proto"]);
  if (forwardedProto && forwardedProto.toLowerCase() === "https") {
    return true;
  }

  const forwardedSsl = getFirstHeaderValue(req.headers["x-forwarded-ssl"]);
  if (forwardedSsl && forwardedSsl.toLowerCase() === "on") {
    return true;
  }

  const forwarded = getFirstHeaderValue(req.headers["forwarded"]);
  if (forwarded && /proto=https/i.test(forwarded)) {
    return true;
  }

  const origin = getFirstHeaderValue(req.headers.origin);
  if (origin && origin.toLowerCase().startsWith("https://")) {
    return true;
  }

  const referer = getFirstHeaderValue(req.headers.referer);
  if (referer && referer.toLowerCase().startsWith("https://")) {
    return true;
  }

  const host =
    getFirstHeaderValue(req.headers["x-forwarded-host"]) ||
    getFirstHeaderValue(req.headers.host);
  if (host && host.toLowerCase().endsWith(".run.app")) {
    return true;
  }

  return false;
}

function setSessionCookie(req: Request, res: Response, token: string): void {
  const maxAgeSeconds = Math.floor(SESSION_TTL_MS / 1000);
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    "Path=/",
    "HttpOnly",
    `Max-Age=${maxAgeSeconds}`,
  ];
  if (isHttpsRequest(req)) {
    parts.push("Secure", "SameSite=None", "Partitioned");
  } else {
    parts.push("SameSite=Lax");
  }
  res.setHeader("Set-Cookie", parts.join("; "));
}

function clearSessionCookie(req: Request, res: Response): void {
  const parts = [
    `${SESSION_COOKIE_NAME}=`,
    "Path=/",
    "HttpOnly",
    "Max-Age=0",
  ];
  if (isHttpsRequest(req)) {
    parts.push("Secure", "SameSite=None", "Partitioned");
  } else {
    parts.push("SameSite=Lax");
  }
  res.setHeader("Set-Cookie", parts.join("; "));
}

function getRawSessionToken(req: Request): string | null {
  const cookies = parseCookies(req.headers.cookie);
  const rawToken = cookies[SESSION_COOKIE_NAME];
  return rawToken ? rawToken : null;
}

function getAuthenticatedSession(req: Request): SessionRecord | null {
  const rawToken = getRawSessionToken(req);
  if (!rawToken) return null;
  return authStore.getSessionByToken(rawToken);
}

function setNoCacheHeaders(res: Response): void {
  res.setHeader(
    "Cache-Control",
    "no-store, no-cache, must-revalidate, private"
  );
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");
}

function verifySameOriginForMutation(req: Request, res: Response): boolean {
  const originHeader = getFirstHeaderValue(req.headers.origin);
  const hostHeader =
    getFirstHeaderValue(req.headers["x-forwarded-host"]) ||
    getFirstHeaderValue(req.headers.host);

  if (originHeader && hostHeader) {
    try {
      const originHost = new URL(originHeader).host;
      if (originHost !== hostHeader) {
        res.status(403).json({ error: "Cross-origin request rejected" });
        return false;
      }
    } catch {
      res.status(403).json({ error: "Invalid origin header" });
      return false;
    }
  }
  return true;
}

function requirePageAuth(req: Request, res: Response, next: NextFunction): void {
  setNoCacheHeaders(res);
  const session = getAuthenticatedSession(req);
  if (!session) {
    res.redirect("/login");
    return;
  }
  (req as AuthenticatedRequest).operator = session;
  (req as AuthenticatedRequest).rawSessionToken =
    getRawSessionToken(req) ?? undefined;
  next();
}

function requireApiAuth(req: Request, res: Response, next: NextFunction): void {
  setNoCacheHeaders(res);
  const session = getAuthenticatedSession(req);
  if (!session) {
    res.status(401).json({ error: "Authentication required" });
    return;
  }
  if (
    ["POST", "PUT", "PATCH", "DELETE"].includes(req.method.toUpperCase()) &&
    !verifySameOriginForMutation(req, res)
  ) {
    return;
  }
  (req as AuthenticatedRequest).operator = session;
  (req as AuthenticatedRequest).rawSessionToken =
    getRawSessionToken(req) ?? undefined;
  next();
}

function sendTemplate(res: Response, filename: string): void {
  const resolvedPath = path.resolve(TEMPLATES_DIR, filename);
  if (!resolvedPath.startsWith(TEMPLATES_DIR + path.sep)) {
    res.status(404).send("Not found");
    return;
  }
  setNoCacheHeaders(res);
  res.sendFile(resolvedPath);
}

// Public pages
app.get("/", (_req: Request, res: Response) => {
  sendTemplate(res, "home.html");
});

app.get("/login", (req: Request, res: Response) => {
  if (getAuthenticatedSession(req)) {
    res.redirect("/dashboard");
    return;
  }
  sendTemplate(res, "login.html");
});

app.get("/register", (req: Request, res: Response) => {
  if (getAuthenticatedSession(req)) {
    res.redirect("/dashboard");
    return;
  }
  sendTemplate(res, "register.html");
});

// Auth API routes
app.post("/api/auth/register", (req: Request, res: Response) => {
  if (!verifySameOriginForMutation(req, res)) return;
  setNoCacheHeaders(res);

  const { name, email, badgeId, password } = req.body ?? {};

  if (
    typeof name !== "string" ||
    name.trim().length < 2 ||
    name.trim().length > 80
  ) {
    res.status(400).json({ error: "Operator name must be 2-80 characters." });
    return;
  }

  if (
    typeof email !== "string" ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim()) ||
    email.trim().length > 120
  ) {
    res.status(400).json({ error: "Please enter a valid operator email." });
    return;
  }

  const effectiveBadgeId =
    typeof badgeId === "string" && badgeId.trim().length > 0
      ? badgeId.trim()
      : "OP-STD";
  if (effectiveBadgeId.length < 2 || effectiveBadgeId.length > 40) {
    res
      .status(400)
      .json({ error: "Operator badge ID must be 2-40 characters." });
    return;
  }

  if (
    typeof password !== "string" ||
    password.length < 8 ||
    password.length > 128
  ) {
    res
      .status(400)
      .json({ error: "Password must be at least 8 characters long." });
    return;
  }

  const created = authStore.createOperator({
    name: name.trim(),
    email: email.trim(),
    badgeId: effectiveBadgeId,
    password,
    role: "Traffic Operator",
  });

  if (!created.ok) {
    res.status(409).json({ error: created.error });
    return;
  }

  res.status(201).json({
    message: "Operator registered successfully.",
    redirect: "/login?registered=1",
  });
});

app.post("/api/auth/login", (req: Request, res: Response) => {
  if (!verifySameOriginForMutation(req, res)) return;
  setNoCacheHeaders(res);

  const { email, password } = req.body ?? {};

  if (
    typeof email !== "string" ||
    typeof password !== "string" ||
    !email.trim() ||
    !password
  ) {
    res.status(400).json({ error: "Email and password are required." });
    return;
  }

  const verified = authStore.verifyCredentials(email, password);
  if (!verified.ok) {
    res.status(401).json({ error: verified.error });
    return;
  }

  const account = verified.operator;
  const session = authStore.createSession(account.id, SESSION_TTL_MS);
  setSessionCookie(req, res, session.rawToken);

  res.json({
    message: "Login successful.",
    redirect: "/dashboard",
    operator: {
      id: account.id,
      name: account.name,
      email: account.email,
      badgeId: account.badgeId,
      role: account.role,
      createdAt: account.createdAt,
    },
  });
});

app.post("/api/auth/logout", (req: Request, res: Response) => {
  if (!verifySameOriginForMutation(req, res)) return;
  setNoCacheHeaders(res);

  const rawToken = getRawSessionToken(req);
  if (rawToken) {
    authStore.deleteSessionByToken(rawToken);
  }
  clearSessionCookie(req, res);
  res.json({ message: "Signed out.", redirect: "/login" });
});

app.get("/api/auth/me", requireApiAuth, (req: Request, res: Response) => {
  const operator = (req as AuthenticatedRequest).operator!;
  res.json({
    id: operator.operatorId,
    name: operator.name,
    email: operator.email,
    badgeId: operator.badgeId,
    role: operator.role,
    createdAt: operator.createdAt,
    sessionExpiresAt: new Date(operator.expiresAt).toISOString(),
  });
});

// Protected Dashboard Pages
app.get("/dashboard", requirePageAuth, (_req: Request, res: Response) => {
  sendTemplate(res, "index.html");
});

app.get(
  "/dashboard/live-traffic",
  requirePageAuth,
  (_req: Request, res: Response) => {
    sendTemplate(res, "live-traffic.html");
  }
);

app.get(
  "/dashboard/emergency-control",
  requirePageAuth,
  (_req: Request, res: Response) => {
    sendTemplate(res, "emergency-control.html");
  }
);

app.get(
  "/dashboard/traffic-analytics",
  requirePageAuth,
  (_req: Request, res: Response) => {
    sendTemplate(res, "traffic-analytics.html");
  }
);

app.get(
  "/dashboard/emergency-history",
  requirePageAuth,
  (_req: Request, res: Response) => {
    sendTemplate(res, "emergency-history.html");
  }
);

app.get(
  "/dashboard/system-health",
  requirePageAuth,
  (_req: Request, res: Response) => {
    sendTemplate(res, "system-health.html");
  }
);

app.get(
  "/dashboard/profile",
  requirePageAuth,
  (_req: Request, res: Response) => {
    sendTemplate(res, "profile.html");
  }
);

// Vision Model & Real Validation Sample Endpoints
app.get("/api/vision/model", requireApiAuth, (_req: Request, res: Response) => {
  if (!ambulanceModel) {
    res.status(503).json({
      error: ambulanceModelError || "YOLO ambulance detection model is unavailable",
    });
    return;
  }
  res.setHeader("Cache-Control", "no-store");
  res.json(ambulanceModel);
});

app.get("/api/vision/samples", requireApiAuth, (_req: Request, res: Response) => {
  const valFiles = fs.existsSync(DATASET_VAL_DIR)
    ? fs.readdirSync(DATASET_VAL_DIR).filter((f) => /\.(jpe?g|png|webp)$/i.test(f))
    : [];
  const negFiles = fs.existsSync(DATASET_NEG_DIR)
    ? fs
        .readdirSync(DATASET_NEG_DIR)
        .filter((f) => /\.(jpe?g|png|webp)$/i.test(f))
        .slice(0, 4)
        .map((f) => `negative_${f}`)
    : [];
  res.json({ samples: [...valFiles, ...negFiles] });
});

app.get(
  "/api/vision/sample/:filename",
  requireApiAuth,
  (req: Request, res: Response) => {
    const rawParam = Array.isArray(req.params.filename)
      ? req.params.filename[0]
      : req.params.filename;
    const filename = path.basename(rawParam || "");
    if (!filename || !/^[a-zA-Z0-9_.-]+$/.test(filename)) {
      res.status(400).json({ error: "Invalid sample filename" });
      return;
    }

    let resolvedPath = path.resolve(DATASET_VAL_DIR, filename);
    let allowedDir = DATASET_VAL_DIR;

    if (filename.startsWith("negative_")) {
      const actualName = filename.replace(/^negative_/, "");
      resolvedPath = path.resolve(DATASET_NEG_DIR, actualName);
      allowedDir = DATASET_NEG_DIR;
    }

    if (!resolvedPath.startsWith(allowedDir + path.sep) || !fs.existsSync(resolvedPath)) {
      res.status(404).json({ error: "Sample image not found" });
      return;
    }

    res.sendFile(resolvedPath);
  }
);

app.post(
  "/api/vision/detect-image",
  requireApiAuth,
  async (req: Request, res: Response) => {
    try {
      const { imageBase64, sampleName } = req.body ?? {};
      let imageBuffer: Buffer | null = null;

      if (typeof sampleName === "string" && sampleName.trim()) {
        const cleanName = path.basename(sampleName.trim());
        const isNeg = cleanName.startsWith("negative_");
        const targetDir = isNeg ? DATASET_NEG_DIR : DATASET_VAL_DIR;
        const actualName = isNeg ? cleanName.replace(/^negative_/, "") : cleanName;
        const resolvedPath = path.resolve(targetDir, actualName);
        if (!resolvedPath.startsWith(targetDir + path.sep) || !fs.existsSync(resolvedPath)) {
          res.status(404).json({ error: "Sample image not found" });
          return;
        }
        imageBuffer = fs.readFileSync(resolvedPath);
      } else if (typeof imageBase64 === "string" && imageBase64.trim()) {
        const cleaned = imageBase64.replace(/^data:image\/[a-zA-Z0-9+.-]+;base64,/, "");
        imageBuffer = Buffer.from(cleaned, "base64");
      }

      if (!imageBuffer || imageBuffer.length === 0) {
        res.status(400).json({ error: "Image data or sampleName is required" });
        return;
      }

      if (!ambulanceModel) {
        res.status(503).json({
          error: ambulanceModelError || "YOLO ambulance detection model is unavailable",
        });
        return;
      }

      const report = await detectAmbulanceInImageBuffer(imageBuffer, ambulanceModel);
      res.json(report);
    } catch (err) {
      const message = err instanceof Error ? err.message : "Vision inference failed";
      res.status(400).json({ error: message });
    }
  }
);

// Real Dual-Detection Sensor Ingestion & Configuration APIs
app.post(
  "/api/detection/sensors",
  requireApiAuth,
  (req: Request, res: Response) => {
    const {
      cameraConnected,
      cameraError,
      microphoneConnected,
      microphoneError,
    } = req.body ?? {};

    emergencyManager.updateSensorConnection({
      cameraConnected:
        typeof cameraConnected === "boolean" ? cameraConnected : undefined,
      cameraError:
        cameraError === null || typeof cameraError === "string"
          ? cameraError
          : undefined,
      microphoneConnected:
        typeof microphoneConnected === "boolean" ? microphoneConnected : undefined,
      microphoneError:
        microphoneError === null || typeof microphoneError === "string"
          ? microphoneError
          : undefined,
    });

    res.json(emergencyManager.getStatus());
  }
);

function sanitizeNormalizedBbox(
  raw: unknown
): [number, number, number, number] | null {
  if (!Array.isArray(raw) || raw.length !== 4) return null;
  const nums = raw.map((n) => Number(n));
  if (nums.some((n) => !Number.isFinite(n))) return null;
  return [nums[0], nums[1], nums[2], nums[3]];
}

app.post(
  "/api/detection/vision",
  requireApiAuth,
  (req: Request, res: Response) => {
    const {
      cameraConnected,
      cameraError,
      ambulanceDetected,
      lane,
      confidence,
      normalizedBbox,
      bboxAreaRatio,
      estimatedArrivalSec,
      detectedAmbulances,
      directionUncertain,
      vehicleCountsByLane,
      timestamp,
    } = req.body ?? {};

    if (typeof ambulanceDetected !== "boolean") {
      res.status(400).json({ error: "ambulanceDetected boolean is required" });
      return;
    }

    if (lane !== null && lane !== undefined && !isValidLane(lane)) {
      res.status(400).json({ error: "Invalid lane" });
      return;
    }

    const sanitizedCounts: Partial<Record<Lane, number>> = {};
    if (vehicleCountsByLane && typeof vehicleCountsByLane === "object") {
      for (const l of LANES) {
        const val = (vehicleCountsByLane as Record<string, unknown>)[l];
        if (typeof val === "number" && Number.isFinite(val) && val >= 0) {
          sanitizedCounts[l] = Math.trunc(val);
        }
      }
    }

    let sanitizedList: DetectedAmbulanceInput[] | undefined;
    if (Array.isArray(detectedAmbulances)) {
      sanitizedList = [];
      for (const item of detectedAmbulances) {
        if (!item || typeof item !== "object") continue;
        const itemObj = item as Record<string, unknown>;
        if (
          itemObj.lane !== null &&
          itemObj.lane !== undefined &&
          !isValidLane(itemObj.lane)
        ) {
          res.status(400).json({ error: "Invalid lane in detectedAmbulances" });
          return;
        }
        sanitizedList.push({
          lane: isValidLane(itemObj.lane) ? itemObj.lane : null,
          confidence:
            typeof itemObj.confidence === "number" &&
            Number.isFinite(itemObj.confidence)
              ? itemObj.confidence
              : 0,
          normalizedBbox: sanitizeNormalizedBbox(itemObj.normalizedBbox),
          bboxAreaRatio:
            typeof itemObj.bboxAreaRatio === "number" &&
            Number.isFinite(itemObj.bboxAreaRatio)
              ? itemObj.bboxAreaRatio
              : null,
          estimatedArrivalSec:
            typeof itemObj.estimatedArrivalSec === "number" &&
            Number.isFinite(itemObj.estimatedArrivalSec)
              ? itemObj.estimatedArrivalSec
              : null,
          directionUncertain: Boolean(itemObj.directionUncertain),
        });
      }
    }

    emergencyManager.ingestVisionDetection({
      cameraConnected:
        typeof cameraConnected === "boolean" ? cameraConnected : true,
      cameraError: typeof cameraError === "string" ? cameraError : null,
      ambulanceDetected,
      lane: isValidLane(lane) ? lane : null,
      confidence:
        typeof confidence === "number" && Number.isFinite(confidence)
          ? confidence
          : 0,
      normalizedBbox: sanitizeNormalizedBbox(normalizedBbox),
      bboxAreaRatio:
        typeof bboxAreaRatio === "number" && Number.isFinite(bboxAreaRatio)
          ? bboxAreaRatio
          : null,
      estimatedArrivalSec:
        typeof estimatedArrivalSec === "number" &&
        Number.isFinite(estimatedArrivalSec)
          ? estimatedArrivalSec
          : null,
      detectedAmbulances: sanitizedList,
      directionUncertain: Boolean(directionUncertain),
      vehicleCountsByLane: sanitizedCounts,
      timestamp: typeof timestamp === "number" ? timestamp : undefined,
    });

    res.json(emergencyManager.getStatus());
  }
);

app.post(
  "/api/detection/audio",
  requireApiAuth,
  (req: Request, res: Response) => {
    const {
      microphoneConnected,
      microphoneError,
      sirenDetected,
      confidence,
      pattern,
      dominantFreqHz,
      noiseFloorDb,
      localizedLane,
      timestamp,
    } = req.body ?? {};

    if (typeof sirenDetected !== "boolean") {
      res.status(400).json({ error: "sirenDetected boolean is required" });
      return;
    }

    if (
      localizedLane !== null &&
      localizedLane !== undefined &&
      !isValidLane(localizedLane)
    ) {
      res.status(400).json({ error: "Invalid localizedLane" });
      return;
    }

    emergencyManager.ingestAudioDetection({
      microphoneConnected:
        typeof microphoneConnected === "boolean" ? microphoneConnected : true,
      microphoneError: typeof microphoneError === "string" ? microphoneError : null,
      sirenDetected,
      confidence: typeof confidence === "number" && Number.isFinite(confidence) ? confidence : 0,
      pattern: typeof pattern === "string" ? pattern : undefined,
      dominantFreqHz:
        typeof dominantFreqHz === "number" && Number.isFinite(dominantFreqHz)
          ? dominantFreqHz
          : undefined,
      noiseFloorDb:
        typeof noiseFloorDb === "number" && Number.isFinite(noiseFloorDb)
          ? noiseFloorDb
          : undefined,
      localizedLane: isValidLane(localizedLane) ? localizedLane : null,
      timestamp: typeof timestamp === "number" ? timestamp : undefined,
    });

    res.json(emergencyManager.getStatus());
  }
);

app.post(
  "/api/detection/config",
  requireApiAuth,
  (req: Request, res: Response) => {
    const {
      verificationWindowMs,
      clearanceDurationMs,
      transitionAllRedMs,
      etaTieToleranceSec,
      tieBreakerRule,
      directionPriorityOrder,
      minVisionConfidence,
      minAudioConfidence,
    } = req.body ?? {};

    if (tieBreakerRule !== undefined && !isValidTieBreakerRule(tieBreakerRule)) {
      res.status(400).json({ error: "Invalid tieBreakerRule" });
      return;
    }

    const validDirectionOrder =
      Array.isArray(directionPriorityOrder) &&
      directionPriorityOrder.length === 4 &&
      LANES.every((l) => directionPriorityOrder.includes(l))
        ? (directionPriorityOrder as Lane[])
        : undefined;

    const updated = emergencyManager.updateConfig({
      verificationWindowMs:
        typeof verificationWindowMs === "number"
          ? verificationWindowMs
          : undefined,
      clearanceDurationMs:
        typeof clearanceDurationMs === "number"
          ? clearanceDurationMs
          : undefined,
      transitionAllRedMs:
        typeof transitionAllRedMs === "number" ? transitionAllRedMs : undefined,
      etaTieToleranceSec:
        typeof etaTieToleranceSec === "number" ? etaTieToleranceSec : undefined,
      tieBreakerRule: isValidTieBreakerRule(tieBreakerRule)
        ? tieBreakerRule
        : undefined,
      directionPriorityOrder: validDirectionOrder,
      minVisionConfidence:
        typeof minVisionConfidence === "number"
          ? minVisionConfidence
          : undefined,
      minAudioConfidence:
        typeof minAudioConfidence === "number" ? minAudioConfidence : undefined,
    });

    res.json({ config: updated, status: emergencyManager.getStatus() });
  }
);

// Protected Operational APIs (preserving exact endpoints and contracts)
app.post(
  "/api/traffic/count",
  requireApiAuth,
  (req: Request, res: Response) => {
    const { lane, count } = req.body ?? {};

    if (!isValidLane(lane)) {
      res.status(400).json({ error: "Invalid lane" });
      return;
    }

    if (typeof count !== "number" || !Number.isFinite(count) || count < 0) {
      res.status(400).json({ error: "Invalid vehicle count" });
      return;
    }

    const result = emergencyManager.updateVehicleCount(lane, count);
    res.json(result);
  }
);

app.get("/api/status", requireApiAuth, (_req: Request, res: Response) => {
  res.json(emergencyManager.getStatus());
});

app.get("/api/health", requireApiAuth, (_req: Request, res: Response) => {
  setNoCacheHeaders(res);
  res.json(
    buildBackendHealthReport({
      emergencyManager,
      authStore,
      ambulanceModel,
      ambulanceModelError,
    })
  );
});

app.get(
  "/api/emergency/history",
  requireApiAuth,
  (_req: Request, res: Response) => {
    res.json({ events: emergencyManager.getEvents() });
  }
);

app.get(
  "/api/emergency/download",
  requireApiAuth,
  (_req: Request, res: Response) => {
    const events: EmergencyEvent[] = emergencyManager.getRawEvents();
    if (events.length === 0) {
      res.status(404).json({ message: "No emergency records available" });
      return;
    }

    const header = "event,date_time,ambulance_lane,previous_signal_lane,trigger_source";
    const rows = events.map((ev) =>
      [
        ev.event,
        ev.date_time,
        ev.ambulance_lane,
        ev.previous_signal_lane,
        ev.trigger_source ?? "MANUAL_OVERRIDE",
      ].join(",")
    );
    const csvContent = [header, ...rows].join("\n") + "\n";

    res.setHeader("Content-Type", "text/csv");
    res.setHeader(
      "Content-Disposition",
      'attachment; filename="SirenSync_Emergency_Report.csv"'
    );
    res.send(csvContent);
  }
);

app.post(
  "/api/emergency/start",
  requireApiAuth,
  (req: Request, res: Response) => {
    const { lane } = req.body ?? {};

    if (!isValidLane(lane)) {
      res.status(400).json({ error: "Invalid lane" });
      return;
    }

    const result = emergencyManager.startManualEmergency(lane);
    if (result.alreadyActive) {
      res.json({ message: result.message });
      return;
    }

    res.json({
      message: result.message,
      queued: result.queued ?? false,
      priority_lane: result.priority_lane,
      signal: result.signal,
      saved_signal: result.saved_signal,
      status: emergencyManager.getStatus(),
    });
  }
);

app.post(
  "/api/emergency/stop",
  requireApiAuth,
  (req: Request, res: Response) => {
    const clearAll =
      req.body && typeof req.body.clearAll === "boolean"
        ? req.body.clearAll
        : true;
    const result = emergencyManager.stopManualEmergency(
      Date.now(),
      performance.now(),
      clearAll
    );
    if (result.notActive) {
      res.json({ message: result.message });
      return;
    }

    res.json({
      message: result.message,
      restored_lane: result.restored_lane,
      remaining_time: result.remaining_time,
    });
  }
);

app.post(
  "/api/emergency/select-lane",
  requireApiAuth,
  (req: Request, res: Response) => {
    const { lane } = req.body ?? {};

    if (!isValidLane(lane)) {
      res.status(400).json({ error: "Invalid lane" });
      return;
    }

    const result = emergencyManager.selectEmergencyLaneByOperator(lane);
    res.json({
      ...result,
      status: emergencyManager.getStatus(),
    });
  }
);

app.listen(PORT, "0.0.0.0", () => {
  console.log(`SirenSync server running at http://0.0.0.0:${PORT}`);
});
