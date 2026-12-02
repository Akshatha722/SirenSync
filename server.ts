import express from "express";
import type { NextFunction, Request, Response } from "express";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BASE_DIR = __dirname;
const TEMPLATES_DIR = path.join(BASE_DIR, "frontend", "templates");

const app = express();
app.set("trust proxy", 1);

const PORT = Number(process.env.PORT) || 3000;
const SESSION_COOKIE_NAME = "sirensync_session";
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const SESSION_SECRET =
  process.env.SESSION_SECRET || crypto.randomBytes(32).toString("hex");

app.use(express.json());
app.use(
  "/static",
  express.static(path.join(BASE_DIR, "frontend", "static"), {
    setHeaders: (res) => {
      res.setHeader("Cache-Control", "no-store");
    },
  })
);

type Lane = "North" | "South" | "East" | "West";
type DensityLevel = "LOW" | "MEDIUM" | "HIGH";

interface EmergencyEvent {
  event: string;
  date_time: string;
  ambulance_lane: string;
  previous_signal_lane: string;
}

interface SavedSignalState {
  lane: Lane;
  remaining: number;
}

interface OperatorAccount {
  id: string;
  name: string;
  email: string;
  badgeId: string;
  passwordSalt: string;
  passwordHash: string;
  createdAt: string;
}

interface SessionRecord {
  id: string;
  operatorId: string;
  name: string;
  email: string;
  badgeId: string;
  expiresAt: number;
}

interface AuthenticatedRequest extends Request {
  operator?: SessionRecord;
}

const operatorsByEmail = new Map<string, OperatorAccount>();
const sessionsById = new Map<string, SessionRecord>();

const lanes: Lane[] = ["North", "South", "East", "West"];
const MIN_GREEN_TIME = 15;
const NORMAL_GREEN_TIME = 30;
const MAX_GREEN_TIME = 45;

const laneDurations: Record<Lane, number> = {
  North: 30,
  South: 30,
  East: 30,
  West: 30,
};

const trafficCounts: Record<Lane, number> = {
  North: 0,
  South: 0,
  East: 0,
  West: 0,
};

let startTimeMs = performance.now();
let emergencyActive = false;
let emergencyLane: Lane | null = null;
let savedSignalState: SavedSignalState | null = null;
let resumeStartTimeMs: number | null = null;
let pausedLane: Lane | null = null;
let pausedRemaining = 0;

const emergencyEvents: EmergencyEvent[] = [];

function hashPassword(password: string, saltHex: string): string {
  return crypto.scryptSync(password, saltHex, 64).toString("hex");
}

function verifyPassword(
  password: string,
  saltHex: string,
  expectedHashHex: string
): boolean {
  const actualBuf = Buffer.from(hashPassword(password, saltHex), "hex");
  const expectedBuf = Buffer.from(expectedHashHex, "hex");
  if (actualBuf.length !== expectedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

function signSessionId(sessionId: string): string {
  const signature = crypto
    .createHmac("sha256", SESSION_SECRET)
    .update(sessionId)
    .digest("hex");
  return `${sessionId}.${signature}`;
}

function verifySignedSessionCookie(rawValue: string): string | null {
  const dotIndex = rawValue.indexOf(".");
  if (dotIndex <= 0) return null;

  const sessionId = rawValue.slice(0, dotIndex);
  const providedSig = rawValue.slice(dotIndex + 1);
  const expectedSig = crypto
    .createHmac("sha256", SESSION_SECRET)
    .update(sessionId)
    .digest("hex");

  const providedBuf = Buffer.from(providedSig, "utf8");
  const expectedBuf = Buffer.from(expectedSig, "utf8");
  if (providedBuf.length !== expectedBuf.length) {
    return null;
  }
  if (!crypto.timingSafeEqual(providedBuf, expectedBuf)) {
    return null;
  }
  return sessionId;
}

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

function getAuthenticatedSession(req: Request): SessionRecord | null {
  const cookies = parseCookies(req.headers.cookie);
  const rawToken = cookies[SESSION_COOKIE_NAME];
  if (!rawToken) return null;

  const sessionId = verifySignedSessionCookie(rawToken);
  if (!sessionId) return null;

  const session = sessionsById.get(sessionId);
  if (!session) return null;

  if (Date.now() > session.expiresAt) {
    sessionsById.delete(sessionId);
    return null;
  }
  return session;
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
  const session = getAuthenticatedSession(req);
  if (!session) {
    res.redirect("/login");
    return;
  }
  (req as AuthenticatedRequest).operator = session;
  next();
}

function requireApiAuth(req: Request, res: Response, next: NextFunction): void {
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
  next();
}

function sendTemplate(res: Response, filename: string): void {
  const resolvedPath = path.resolve(TEMPLATES_DIR, filename);
  if (!resolvedPath.startsWith(TEMPLATES_DIR + path.sep)) {
    res.status(404).send("Not found");
    return;
  }
  res.setHeader("Cache-Control", "no-store");
  res.sendFile(resolvedPath);
}

function isValidLane(value: unknown): value is Lane {
  return typeof value === "string" && lanes.includes(value as Lane);
}

function getDensity(count: number): DensityLevel {
  if (count <= 2) return "LOW";
  if (count <= 5) return "MEDIUM";
  return "HIGH";
}

function formatDateTime(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function logEmergency(eventData: EmergencyEvent): void {
  emergencyEvents.push(eventData);
}

function getNormalSignal(): { lane: Lane; remaining: number } {
  if (resumeStartTimeMs !== null && pausedLane !== null) {
    const elapsedAfterResume = (performance.now() - resumeStartTimeMs) / 1000;

    if (elapsedAfterResume < pausedRemaining) {
      const remaining = pausedRemaining - elapsedAfterResume;
      return { lane: pausedLane, remaining: Math.max(0, Math.trunc(remaining)) };
    }

    const pausedIdx = lanes.indexOf(pausedLane);
    const phaseOffset = lanes
      .slice(0, pausedIdx)
      .reduce((acc, l) => acc + laneDurations[l], 0);
    const elapsedInLane = laneDurations[pausedLane] - pausedRemaining;

    startTimeMs =
      resumeStartTimeMs - (phaseOffset + elapsedInLane) * 1000;

    resumeStartTimeMs = null;
    pausedLane = null;
    pausedRemaining = 0;
  }

  const elapsed = Math.trunc((performance.now() - startTimeMs) / 1000);
  const cycleDuration = lanes.reduce((acc, l) => acc + laneDurations[l], 0);
  let cyclePosition = cycleDuration > 0 ? elapsed % cycleDuration : 0;

  for (const lane of lanes) {
    const duration = laneDurations[lane];
    if (cyclePosition < duration) {
      return { lane, remaining: duration - cyclePosition };
    }
    cyclePosition -= duration;
  }

  return { lane: lanes[0], remaining: laneDurations[lanes[0]] };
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

  if (
    typeof badgeId !== "string" ||
    badgeId.trim().length < 2 ||
    badgeId.trim().length > 40
  ) {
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

  const normalizedEmail = email.trim().toLowerCase();
  if (operatorsByEmail.has(normalizedEmail)) {
    res
      .status(409)
      .json({ error: "An operator account with this email already exists." });
    return;
  }

  const salt = crypto.randomBytes(16).toString("hex");
  const passwordHash = hashPassword(password, salt);

  const account: OperatorAccount = {
    id: crypto.randomUUID(),
    name: name.trim(),
    email: normalizedEmail,
    badgeId: badgeId.trim().toUpperCase(),
    passwordSalt: salt,
    passwordHash,
    createdAt: new Date().toISOString(),
  };

  operatorsByEmail.set(normalizedEmail, account);

  res.status(201).json({
    message: "Operator registered successfully.",
    redirect: "/login?registered=1",
  });
});

app.post("/api/auth/login", (req: Request, res: Response) => {
  if (!verifySameOriginForMutation(req, res)) return;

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

  const normalizedEmail = email.trim().toLowerCase();
  const account = operatorsByEmail.get(normalizedEmail);

  if (
    !account ||
    !verifyPassword(password, account.passwordSalt, account.passwordHash)
  ) {
    res.status(401).json({ error: "Invalid email or password" });
    return;
  }

  const sessionId = crypto.randomBytes(32).toString("hex");
  const session: SessionRecord = {
    id: sessionId,
    operatorId: account.id,
    name: account.name,
    email: account.email,
    badgeId: account.badgeId,
    expiresAt: Date.now() + SESSION_TTL_MS,
  };

  sessionsById.set(sessionId, session);
  const signedToken = signSessionId(sessionId);
  setSessionCookie(req, res, signedToken);

  res.json({
    message: "Login successful.",
    redirect: "/dashboard",
    operator: {
      name: account.name,
      email: account.email,
      badgeId: account.badgeId,
    },
  });
});

app.post("/api/auth/logout", (req: Request, res: Response) => {
  if (!verifySameOriginForMutation(req, res)) return;

  const session = getAuthenticatedSession(req);
  if (session) {
    sessionsById.delete(session.id);
  }
  clearSessionCookie(req, res);
  res.json({ message: "Signed out.", redirect: "/login" });
});

app.get("/api/auth/me", requireApiAuth, (req: Request, res: Response) => {
  const operator = (req as AuthenticatedRequest).operator!;
  res.json({
    name: operator.name,
    email: operator.email,
    badgeId: operator.badgeId,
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

    const intCount = Math.trunc(count);
    trafficCounts[lane] = intCount;

    const density = getDensity(intCount);
    if (!emergencyActive) {
      if (density === "LOW") {
        laneDurations[lane] = MIN_GREEN_TIME;
      } else if (density === "MEDIUM") {
        laneDurations[lane] = NORMAL_GREEN_TIME;
      } else {
        laneDurations[lane] = MAX_GREEN_TIME;
      }
    }

    res.json({
      lane,
      vehicle_count: intCount,
      traffic_density: density,
      green_duration: laneDurations[lane],
    });
  }
);

app.get("/api/status", requireApiAuth, (_req: Request, res: Response) => {
  let currentLane: Lane;
  let remaining: number;

  if (emergencyActive && emergencyLane !== null) {
    currentLane = emergencyLane;
    remaining = 0;
  } else {
    const signal = getNormalSignal();
    currentLane = signal.lane;
    remaining = signal.remaining;
  }

  const laneSignals: Record<Lane, "GREEN" | "RED"> = {
    North: currentLane === "North" ? "GREEN" : "RED",
    South: currentLane === "South" ? "GREEN" : "RED",
    East: currentLane === "East" ? "GREEN" : "RED",
    West: currentLane === "West" ? "GREEN" : "RED",
  };

  const trafficDensity: Record<Lane, DensityLevel> = {
    North: getDensity(trafficCounts.North),
    South: getDensity(trafficCounts.South),
    East: getDensity(trafficCounts.East),
    West: getDensity(trafficCounts.West),
  };

  res.json({
    system: "Online",
    ambulance_detected: emergencyActive,
    emergency_active: emergencyActive,
    traffic_signal: "GREEN",
    current_lane: currentLane,
    remaining_time: remaining,
    lane_signals: laneSignals,
    traffic_counts: trafficCounts,
    traffic_density: trafficDensity,
    lane_durations: laneDurations,
  });
});

app.get(
  "/api/emergency/history",
  requireApiAuth,
  (_req: Request, res: Response) => {
    res.json({ events: [...emergencyEvents].reverse() });
  }
);

app.get(
  "/api/emergency/download",
  requireApiAuth,
  (_req: Request, res: Response) => {
    if (emergencyEvents.length === 0) {
      res.status(404).json({ message: "No emergency records available" });
      return;
    }

    const header = "event,date_time,ambulance_lane,previous_signal_lane";
    const rows = emergencyEvents.map((ev) =>
      [
        ev.event,
        ev.date_time,
        ev.ambulance_lane,
        ev.previous_signal_lane,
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

    if (emergencyActive) {
      res.json({ message: "An emergency is already active" });
      return;
    }

    const { lane: currentLane, remaining } = getNormalSignal();

    savedSignalState = {
      lane: currentLane,
      remaining,
    };

    pausedLane = currentLane;
    pausedRemaining = remaining;

    emergencyLane = lane;
    emergencyActive = true;

    logEmergency({
      event: "EMERGENCY_STARTED",
      date_time: formatDateTime(new Date()),
      ambulance_lane: emergencyLane,
      previous_signal_lane: currentLane,
    });

    res.json({
      message: "Emergency priority activated",
      priority_lane: emergencyLane,
      signal: "GREEN",
      saved_signal: savedSignalState,
    });
  }
);

app.post(
  "/api/emergency/stop",
  requireApiAuth,
  (_req: Request, res: Response) => {
    if (!emergencyActive || savedSignalState === null || emergencyLane === null) {
      res.json({ message: "No emergency is active" });
      return;
    }

    const savedLane = savedSignalState.lane;
    const savedRemaining = savedSignalState.remaining;

    logEmergency({
      event: "EMERGENCY_STOPPED",
      date_time: formatDateTime(new Date()),
      ambulance_lane: emergencyLane,
      previous_signal_lane: savedLane,
    });

    emergencyActive = false;
    emergencyLane = null;
    savedSignalState = null;
    pausedLane = null;
    pausedRemaining = 0;
    resumeStartTimeMs = null;

    res.json({
      message: "Normal traffic signals restored",
      restored_lane: savedLane,
      remaining_time: savedRemaining,
    });
  }
);

app.listen(PORT, "0.0.0.0", () => {
  console.log(`SirenSync server running at http://0.0.0.0:${PORT}`);
});
