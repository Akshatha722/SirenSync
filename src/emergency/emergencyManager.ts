import fs from "node:fs";
import path from "node:path";
import type { Lane } from "../vision/features.ts";
import { computeEmergencyEtaSeconds } from "../vision/eta.ts";

export type DensityLevel = "LOW" | "MEDIUM" | "HIGH";

export type VerificationStatus =
  | "IDLE"
  | "VISION_ONLY_ACTIVE"
  | "SIREN_ONLY_LOCALIZED"
  | "SIREN_AWAITING_LANE"
  | "DUAL_CONFIRMED_ACTIVE"
  | "SAFE_HOLD"
  | "SAFE_TRANSITION"
  | "CLEARING";

export type EmergencySource =
  | "NONE"
  | "VISION_ONLY"
  | "SIREN_ONLY"
  | "DUAL_AI_DETECTION"
  | "MANUAL_OVERRIDE";

export type EmergencyRecordState = "ACTIVE_PRIORITY" | "QUEUED" | "CLEARING";

export type TieBreakerRule =
  | "DETECTION_ORDER"
  | "DIRECTION_ORDER"
  | "HIGHEST_CONFIDENCE"
  | "LANE_DENSITY";

export const VALID_TIE_BREAKER_RULES: TieBreakerRule[] = [
  "DETECTION_ORDER",
  "DIRECTION_ORDER",
  "HIGHEST_CONFIDENCE",
  "LANE_DENSITY",
];

export interface EmergencyEvent {
  event: "EMERGENCY_STARTED" | "EMERGENCY_STOPPED";
  date_time: string;
  ambulance_lane: string;
  previous_signal_lane: string;
  trigger_source?: string;
  vision_confidence?: number;
  siren_confidence?: number;
}

export interface PriorityTransitionEntry {
  timestampIso: string;
  action:
    | "PRIORITY_ASSIGNED"
    | "PRIORITY_QUEUED"
    | "CLEARED_HANDOFF"
    | "SAFE_HOLD"
    | "NORMAL_RESTORED";
  lane: Lane | null;
  fromLane: Lane | null;
  reason: string;
  queueSize: number;
}

export interface EmergencyRecord {
  id: string;
  lane: Lane | null;
  state: EmergencyRecordState;
  source: EmergencySource;
  ambulanceDetected: boolean;
  sirenDetected: boolean;
  visionConfidence: number;
  sirenConfidence: number;
  bboxAreaRatio: number | null;
  normalizedBbox: [number, number, number, number] | null;
  estimatedArrivalSec: number | null;
  detectedAtMs: number;
  detectedAtIso: string;
  lastSeenAtMs: number;
  lastVisionSeenAtMs: number | null;
  lastSirenSeenAtMs: number | null;
  promotedAtMs: number | null;
  consecutiveFrames: number;
  clearanceStartedAtMs: number | null;
  clearanceRemainingSec: number;
  uncertaintyReason: string | null;
  loggedStartEvent: boolean;
}

export interface EmergencyQueueItemView {
  id: string;
  lane: Lane | null;
  state: EmergencyRecordState;
  source: EmergencySource;
  ambulanceDetected: boolean;
  sirenDetected: boolean;
  confidence: number;
  visionConfidence: number;
  sirenConfidence: number;
  estimatedArrivalSec: number | null;
  detectedAtIso: string;
  clearanceActive: boolean;
  clearanceRemainingSec: number;
  queuePosition: number;
  uncertaintyReason: string | null;
}

export interface SavedSignalState {
  lane: Lane;
  remaining: number;
}

export interface DualDetectionConfig {
  verificationWindowMs: number;
  clearanceDurationMs: number;
  retriggerCooldownMs: number;
  transitionAllRedMs: number;
  etaTieToleranceSec: number;
  tieBreakerRule: TieBreakerRule;
  directionPriorityOrder: Lane[];
  minVisionConfidence: number;
  minAudioConfidence: number;
}

export interface DetectedAmbulanceInput {
  lane: Lane | null;
  confidence: number;
  normalizedBbox?: [number, number, number, number] | null;
  bboxAreaRatio?: number | null;
  estimatedArrivalSec?: number | null;
  directionUncertain?: boolean;
}

export interface VisionDetectionPayload {
  cameraConnected?: boolean;
  cameraError?: string | null;
  ambulanceDetected: boolean;
  lane: Lane | null;
  confidence: number;
  normalizedBbox?: [number, number, number, number] | null;
  bboxAreaRatio?: number | null;
  estimatedArrivalSec?: number | null;
  detectedAmbulances?: DetectedAmbulanceInput[];
  directionUncertain?: boolean;
  vehicleCountsByLane?: Partial<Record<Lane, number>>;
  timestamp?: number;
}

export interface AudioDetectionPayload {
  microphoneConnected?: boolean;
  microphoneError?: string | null;
  sirenDetected: boolean;
  confidence: number;
  pattern?: string;
  dominantFreqHz?: number;
  noiseFloorDb?: number;
  localizedLane?: Lane | null;
  timestamp?: number;
}

export const LANES: Lane[] = ["North", "South", "East", "West"];
const MIN_GREEN_TIME = 15;
const NORMAL_GREEN_TIME = 30;
const MAX_GREEN_TIME = 45;
const SENSOR_ACTIVE_TTL_MS = 1800;
const SIREN_ACTIVE_TTL_MS = 1800;
const SENSOR_HEARTBEAT_TTL_MS = 10000;
const RESTORED_BANNER_TTL_MS = 12000;
const SIMULTANEOUS_INTAKE_WINDOW_MS = 300;
const MAX_TRANSITION_LOG = 20;

export function isValidLane(value: unknown): value is Lane {
  return typeof value === "string" && LANES.includes(value as Lane);
}

export function isValidTieBreakerRule(value: unknown): value is TieBreakerRule {
  return (
    typeof value === "string" &&
    VALID_TIE_BREAKER_RULES.includes(value as TieBreakerRule)
  );
}

export function getDensity(count: number): DensityLevel {
  if (count <= 2) return "LOW";
  if (count <= 5) return "MEDIUM";
  return "HIGH";
}

export function formatDateTime(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

export class EmergencyManager {
  private readonly persistencePath: string | null;
  private startTimeMs = performance.now();
  private readonly laneDurations: Record<Lane, number> = {
    North: NORMAL_GREEN_TIME,
    South: NORMAL_GREEN_TIME,
    East: NORMAL_GREEN_TIME,
    West: NORMAL_GREEN_TIME,
  };
  private readonly trafficCounts: Record<Lane, number> = {
    North: 0,
    South: 0,
    East: 0,
    West: 0,
  };

  private nextRecordSeq = 1;
  private emergencyRecords: EmergencyRecord[] = [];
  private activeRecordId: string | null = null;

  private emergencyActive = false;
  private emergencyLane: Lane | null = null;
  private awaitingOperatorLane = false;
  private safeHoldActive = false;
  private safetyAlert: string | null = null;
  private priorityDecisionReason = "No active emergency — normal adaptive traffic cycling.";

  private transitionStartedAtMs: number | null = null;
  private transitionFromLane: Lane | null = null;
  private transitionToLane: Lane | null = null;

  private savedSignalState: SavedSignalState | null = null;
  private resumeStartTimeMs: number | null = null;
  private pausedLane: Lane | null = null;
  private pausedRemaining = 0;
  private emergencySource: EmergencySource = "NONE";
  private emergencyStartedAtIso: string | null = null;

  private cameraConnected = false;
  private cameraError: string | null = null;
  private lastVisionHeartbeatAt: number | null = null;

  private microphoneConnected = false;
  private microphoneError: string | null = null;
  private lastAudioHeartbeatAt: number | null = null;

  private latestVisionConfidence = 0;
  private latestVisionLane: Lane | null = null;

  private lastSirenDetection: {
    confidence: number;
    pattern: string;
    dominantFreqHz: number;
    localizedLane: Lane | null;
    at: number;
  } | null = null;
  private latestAudioConfidence = 0;
  private latestAudioPattern = "SILENCE";
  private latestDominantFreqHz = 0;
  private latestAudioLocalizedLane: Lane | null = null;

  private lastClearedLane: Lane | null = null;
  private lastClearedAt: number | null = null;
  private lastRestoredLane: Lane | null = null;
  private lastRestoredAtMs: number | null = null;
  private lastRestoredAtIso: string | null = null;
  private verificationStatus: VerificationStatus = "IDLE";

  private readonly config: DualDetectionConfig = {
    verificationWindowMs: 8000,
    clearanceDurationMs: 5000,
    retriggerCooldownMs: 3000,
    transitionAllRedMs: 1500,
    etaTieToleranceSec: 0.25,
    tieBreakerRule: "DETECTION_ORDER",
    directionPriorityOrder: ["North", "South", "East", "West"],
    minVisionConfidence: 0.55,
    minAudioConfidence: 0.52,
  };

  private emergencyEvents: EmergencyEvent[] = [];
  private transitionLog: PriorityTransitionEntry[] = [];

  constructor(
    persistencePath: string | null = path.resolve("logs", "emergency_events.json")
  ) {
    this.persistencePath = persistencePath;
    if (this.persistencePath && fs.existsSync(this.persistencePath)) {
      try {
        const raw = fs.readFileSync(this.persistencePath, "utf8");
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          this.emergencyEvents = parsed;
        }
      } catch {
        this.emergencyEvents = [];
      }
    }
  }

  private persistEvents(): void {
    if (!this.persistencePath) return;
    try {
      fs.mkdirSync(path.dirname(this.persistencePath), { recursive: true });
      fs.writeFileSync(
        this.persistencePath,
        JSON.stringify(this.emergencyEvents, null, 2),
        "utf8"
      );
    } catch (err) {
      console.error("Failed to persist emergency events:", err);
    }
  }

  private logEmergency(eventData: EmergencyEvent): void {
    this.emergencyEvents.push(eventData);
    this.persistEvents();
  }

  private recordTransition(entry: Omit<PriorityTransitionEntry, "timestampIso">, nowMs: number): void {
    this.transitionLog.unshift({
      ...entry,
      timestampIso: formatDateTime(new Date(nowMs)),
    });
    if (this.transitionLog.length > MAX_TRANSITION_LOG) {
      this.transitionLog.length = MAX_TRANSITION_LOG;
    }
  }

  private recomputeAllAdaptiveDurations(): void {
    for (const lane of LANES) {
      const density = getDensity(this.trafficCounts[lane]);
      if (density === "LOW") {
        this.laneDurations[lane] = MIN_GREEN_TIME;
      } else if (density === "MEDIUM") {
        this.laneDurations[lane] = NORMAL_GREEN_TIME;
      } else {
        this.laneDurations[lane] = MAX_GREEN_TIME;
      }
    }
  }

  public getNormalSignal(nowPerfMs: number = performance.now()): SavedSignalState {
    if (this.resumeStartTimeMs !== null && this.pausedLane !== null) {
      const elapsedAfterResume = (nowPerfMs - this.resumeStartTimeMs) / 1000;

      if (elapsedAfterResume < this.pausedRemaining) {
        const remaining = this.pausedRemaining - elapsedAfterResume;
        return {
          lane: this.pausedLane,
          remaining: Math.max(0, Math.trunc(remaining)),
        };
      }

      const pausedIdx = LANES.indexOf(this.pausedLane);
      const phaseOffset = LANES.slice(0, pausedIdx).reduce(
        (acc, l) => acc + this.laneDurations[l],
        0
      );
      const elapsedInLane =
        this.laneDurations[this.pausedLane] - this.pausedRemaining;

      this.startTimeMs =
        this.resumeStartTimeMs - (phaseOffset + elapsedInLane) * 1000;
      this.resumeStartTimeMs = null;
      this.pausedLane = null;
      this.pausedRemaining = 0;
    }

    const elapsed = Math.max(
      0,
      Math.trunc((nowPerfMs - this.startTimeMs) / 1000)
    );
    const cycleDuration = LANES.reduce(
      (acc, l) => acc + this.laneDurations[l],
      0
    );
    let cyclePosition = cycleDuration > 0 ? elapsed % cycleDuration : 0;

    for (const lane of LANES) {
      const duration = this.laneDurations[lane];
      if (cyclePosition < duration) {
        return { lane, remaining: duration - cyclePosition };
      }
      cyclePosition -= duration;
    }

    return { lane: LANES[0], remaining: this.laneDurations[LANES[0]] };
  }

  public updateVehicleCount(
    lane: Lane,
    count: number
  ): {
    lane: Lane;
    vehicle_count: number;
    traffic_density: DensityLevel;
    green_duration: number;
  } {
    const intCount = Math.max(0, Math.trunc(count));
    this.trafficCounts[lane] = intCount;

    const density = getDensity(intCount);
    if (!this.emergencyActive) {
      if (density === "LOW") {
        this.laneDurations[lane] = MIN_GREEN_TIME;
      } else if (density === "MEDIUM") {
        this.laneDurations[lane] = NORMAL_GREEN_TIME;
      } else {
        this.laneDurations[lane] = MAX_GREEN_TIME;
      }
    }

    return {
      lane,
      vehicle_count: intCount,
      traffic_density: density,
      green_duration: this.laneDurations[lane],
    };
  }

  public updateConfig(partial: Partial<DualDetectionConfig>): DualDetectionConfig {
    if (
      typeof partial.verificationWindowMs === "number" &&
      Number.isFinite(partial.verificationWindowMs)
    ) {
      this.config.verificationWindowMs = Math.max(
        2000,
        Math.min(30000, Math.trunc(partial.verificationWindowMs))
      );
    }
    if (
      typeof partial.clearanceDurationMs === "number" &&
      Number.isFinite(partial.clearanceDurationMs)
    ) {
      this.config.clearanceDurationMs = Math.max(
        2000,
        Math.min(30000, Math.trunc(partial.clearanceDurationMs))
      );
    }
    if (
      typeof partial.retriggerCooldownMs === "number" &&
      Number.isFinite(partial.retriggerCooldownMs)
    ) {
      this.config.retriggerCooldownMs = Math.max(
        1000,
        Math.min(30000, Math.trunc(partial.retriggerCooldownMs))
      );
    }
    if (
      typeof partial.transitionAllRedMs === "number" &&
      Number.isFinite(partial.transitionAllRedMs)
    ) {
      this.config.transitionAllRedMs = Math.max(
        0,
        Math.min(10000, Math.trunc(partial.transitionAllRedMs))
      );
    }
    if (
      typeof partial.etaTieToleranceSec === "number" &&
      Number.isFinite(partial.etaTieToleranceSec)
    ) {
      this.config.etaTieToleranceSec = Math.max(
        0,
        Math.min(5, partial.etaTieToleranceSec)
      );
    }
    if (isValidTieBreakerRule(partial.tieBreakerRule)) {
      this.config.tieBreakerRule = partial.tieBreakerRule;
    }
    if (
      Array.isArray(partial.directionPriorityOrder) &&
      partial.directionPriorityOrder.length === 4 &&
      LANES.every((l) => partial.directionPriorityOrder!.includes(l))
    ) {
      this.config.directionPriorityOrder = [...partial.directionPriorityOrder];
    }
    if (
      typeof partial.minVisionConfidence === "number" &&
      Number.isFinite(partial.minVisionConfidence)
    ) {
      this.config.minVisionConfidence = Math.max(
        0.3,
        Math.min(0.95, partial.minVisionConfidence)
      );
    }
    if (
      typeof partial.minAudioConfidence === "number" &&
      Number.isFinite(partial.minAudioConfidence)
    ) {
      this.config.minAudioConfidence = Math.max(
        0.3,
        Math.min(0.95, partial.minAudioConfidence)
      );
    }
    return this.getConfigCopy();
  }

  public getConfigCopy(): DualDetectionConfig {
    return {
      ...this.config,
      directionPriorityOrder: [...this.config.directionPriorityOrder],
    };
  }

  public updateSensorConnection(
    update: {
      cameraConnected?: boolean;
      cameraError?: string | null;
      microphoneConnected?: boolean;
      microphoneError?: string | null;
    },
    nowMs: number = Date.now(),
    nowPerfMs: number = performance.now()
  ): void {
    if (typeof update.cameraConnected === "boolean") {
      this.cameraConnected = update.cameraConnected;
      this.lastVisionHeartbeatAt = update.cameraConnected ? nowMs : null;
      if (!update.cameraConnected) {
        this.latestVisionConfidence = 0;
        this.latestVisionLane = null;
        for (const rec of this.emergencyRecords) {
          rec.ambulanceDetected = false;
          rec.consecutiveFrames = 0;
          rec.lastVisionSeenAtMs = null;
        }
      }
    }
    if (update.cameraError !== undefined) {
      this.cameraError = update.cameraError;
    }
    if (typeof update.microphoneConnected === "boolean") {
      this.microphoneConnected = update.microphoneConnected;
      this.lastAudioHeartbeatAt = update.microphoneConnected ? nowMs : null;
      if (!update.microphoneConnected) {
        this.latestAudioConfidence = 0;
        this.latestAudioPattern = "SILENCE";
        this.latestDominantFreqHz = 0;
        this.latestAudioLocalizedLane = null;
        this.lastSirenDetection = null;
        for (const rec of this.emergencyRecords) {
          rec.sirenDetected = false;
          rec.lastSirenSeenAtMs = null;
        }
      }
    }
    if (update.microphoneError !== undefined) {
      this.microphoneError = update.microphoneError;
    }
    this.evaluate(nowMs, nowPerfMs);
  }

  private getOrCreateRecordForLane(
    lane: Lane | null,
    nowMs: number,
    source: EmergencySource
  ): EmergencyRecord {
    if (lane !== null) {
      const existing = this.emergencyRecords.find((r) => r.lane === lane);
      if (existing) return existing;

      // Upgrade an unresolved or audio-only record only if no camera-confirmed record exists yet
      if (source !== "SIREN_ONLY") {
        const unresolved = this.emergencyRecords.find((r) => r.lane === null);
        if (unresolved) {
          unresolved.lane = lane;
          unresolved.uncertaintyReason = null;
          return unresolved;
        }
        const sirenOnly = this.emergencyRecords.find(
          (r) =>
            r.lane !== null &&
            r.source === "SIREN_ONLY" &&
            !r.ambulanceDetected
        );
        if (sirenOnly && this.emergencyRecords.length === 1) {
          sirenOnly.lane = lane;
          sirenOnly.uncertaintyReason = null;
          if (sirenOnly.loggedStartEvent) {
            const lastStarted = [...this.emergencyEvents]
              .reverse()
              .find((ev) => ev.event === "EMERGENCY_STARTED");
            if (lastStarted) {
              lastStarted.ambulance_lane = lane;
              this.persistEvents();
            }
          }
          return sirenOnly;
        }
      }
    } else {
      const unresolved = this.emergencyRecords.find((r) => r.lane === null);
      if (unresolved) return unresolved;
    }

    const rec: EmergencyRecord = {
      id: `em-${this.nextRecordSeq++}`,
      lane,
      state: "QUEUED",
      source,
      ambulanceDetected: false,
      sirenDetected: false,
      visionConfidence: 0,
      sirenConfidence: 0,
      bboxAreaRatio: null,
      normalizedBbox: null,
      estimatedArrivalSec: null,
      detectedAtMs: nowMs,
      detectedAtIso: formatDateTime(new Date(nowMs)),
      lastSeenAtMs: nowMs,
      lastVisionSeenAtMs: null,
      lastSirenSeenAtMs: null,
      promotedAtMs: null,
      consecutiveFrames: 0,
      clearanceStartedAtMs: null,
      clearanceRemainingSec: 0,
      uncertaintyReason: null,
      loggedStartEvent: false,
    };
    this.emergencyRecords.push(rec);
    return rec;
  }

  private applyVisionCandidate(
    cand: DetectedAmbulanceInput,
    eventTime: number
  ): void {
    const conf = Number.isFinite(cand.confidence) ? cand.confidence : 0;
    const isUncertain =
      Boolean(cand.directionUncertain) || !isValidLane(cand.lane);

    if (isUncertain) {
      const rec = this.getOrCreateRecordForLane(null, eventTime, "VISION_ONLY");
      rec.ambulanceDetected = true;
      rec.visionConfidence = conf;
      rec.lastSeenAtMs = eventTime;
      rec.lastVisionSeenAtMs = eventTime;
      rec.consecutiveFrames += 1;
      rec.clearanceStartedAtMs = null;
      rec.clearanceRemainingSec = 0;
      rec.uncertaintyReason =
        "Camera detected an emergency vehicle with uncertain direction — intersection held ALL RED pending operator confirmation.";
      return;
    }

    const lane = cand.lane as Lane;
    const rec = this.getOrCreateRecordForLane(lane, eventTime, "VISION_ONLY");

    const dtMs =
      rec.lastVisionSeenAtMs !== null ? eventTime - rec.lastVisionSeenAtMs : null;
    const { etaSec, areaRatio } = computeEmergencyEtaSeconds({
      explicitEtaSec: cand.estimatedArrivalSec,
      normalizedBbox: cand.normalizedBbox,
      bboxAreaRatio: cand.bboxAreaRatio,
      prevAreaRatio: rec.bboxAreaRatio,
      dtMs,
    });

    rec.ambulanceDetected = true;
    rec.visionConfidence = conf;
    rec.lastSeenAtMs = eventTime;
    rec.lastVisionSeenAtMs = eventTime;
    rec.consecutiveFrames += 1;
    rec.clearanceStartedAtMs = null;
    rec.clearanceRemainingSec = 0;
    rec.uncertaintyReason = null;
    if (areaRatio !== null) rec.bboxAreaRatio = areaRatio;
    if (cand.normalizedBbox) rec.normalizedBbox = cand.normalizedBbox;
    if (etaSec !== null) {
      rec.estimatedArrivalSec = etaSec;
    } else if (
      cand.estimatedArrivalSec === null ||
      (cand.normalizedBbox === undefined && cand.bboxAreaRatio === undefined)
    ) {
      // Preserve prior ETA only if bbox wasn't explicitly cleared; on fresh detection without geometry stay null
      if (rec.estimatedArrivalSec === null) {
        rec.estimatedArrivalSec = null;
      }
    }
    rec.source = rec.sirenDetected ? "DUAL_AI_DETECTION" : "VISION_ONLY";
  }

  public ingestVisionDetection(
    payload: VisionDetectionPayload,
    nowMs: number = Date.now(),
    nowPerfMs: number = performance.now()
  ): void {
    const eventTime =
      typeof payload.timestamp === "number" && Number.isFinite(payload.timestamp)
        ? payload.timestamp
        : nowMs;

    this.cameraConnected = payload.cameraConnected ?? true;
    this.cameraError = payload.cameraError ?? null;
    this.lastVisionHeartbeatAt = this.cameraConnected ? eventTime : null;

    if (payload.vehicleCountsByLane) {
      for (const lane of LANES) {
        const val = payload.vehicleCountsByLane[lane];
        if (typeof val === "number" && Number.isFinite(val) && val >= 0) {
          this.updateVehicleCount(lane, val);
        }
      }
    }

    if (Array.isArray(payload.detectedAmbulances)) {
      const validList = payload.detectedAmbulances.filter((d) => {
        const c = Number.isFinite(d.confidence) ? d.confidence : 0;
        return (
          c >= this.config.minVisionConfidence ||
          Boolean(d.directionUncertain)
        );
      });

      const presentLanes = new Set<Lane | null>();
      for (const item of validList) {
        presentLanes.add(isValidLane(item.lane) && !item.directionUncertain ? item.lane : null);
        this.applyVisionCandidate(item, eventTime);
      }

      // Lanes omitted in full-frame multi-ambulance report begin clearing independently
      for (const rec of this.emergencyRecords) {
        if (rec.source === "MANUAL_OVERRIDE") continue;
        if (!presentLanes.has(rec.lane)) {
          rec.ambulanceDetected = false;
          rec.consecutiveFrames = 0;
        }
      }

      const top = validList.reduce<DetectedAmbulanceInput | null>(
        (best, cur) => (!best || cur.confidence > best.confidence ? cur : best),
        null
      );
      this.latestVisionConfidence = top ? top.confidence : 0;
      this.latestVisionLane =
        top && isValidLane(top.lane) && !top.directionUncertain ? top.lane : null;
    } else {
      const conf = Number.isFinite(payload.confidence) ? payload.confidence : 0;
      const isPositive =
        payload.ambulanceDetected &&
        (conf >= this.config.minVisionConfidence ||
          Boolean(payload.directionUncertain));

      if (isPositive) {
        this.latestVisionConfidence = conf;
        this.latestVisionLane =
          isValidLane(payload.lane) && !payload.directionUncertain
            ? payload.lane
            : null;
        this.applyVisionCandidate(
          {
            lane: payload.lane,
            confidence: conf,
            normalizedBbox: payload.normalizedBbox,
            bboxAreaRatio: payload.bboxAreaRatio,
            estimatedArrivalSec: payload.estimatedArrivalSec,
            directionUncertain: payload.directionUncertain,
          },
          eventTime
        );
      } else {
        this.latestVisionConfidence = conf;
        if (isValidLane(payload.lane)) {
          // Single-lane clear (other approaching ambulance lanes remain active!)
          for (const rec of this.emergencyRecords) {
            if (rec.lane === payload.lane && rec.source !== "MANUAL_OVERRIDE") {
              rec.ambulanceDetected = false;
              rec.consecutiveFrames = 0;
            }
          }
          if (this.latestVisionLane === payload.lane) {
            this.latestVisionLane = null;
          }
        } else {
          // Global intersection negative frame
          this.latestVisionLane = null;
          for (const rec of this.emergencyRecords) {
            if (rec.source !== "MANUAL_OVERRIDE") {
              rec.ambulanceDetected = false;
              rec.consecutiveFrames = 0;
            }
          }
        }
      }
    }

    this.evaluate(eventTime, nowPerfMs);
  }

  public ingestAudioDetection(
    payload: AudioDetectionPayload,
    nowMs: number = Date.now(),
    nowPerfMs: number = performance.now()
  ): void {
    const eventTime =
      typeof payload.timestamp === "number" && Number.isFinite(payload.timestamp)
        ? payload.timestamp
        : nowMs;

    this.microphoneConnected = payload.microphoneConnected ?? true;
    this.microphoneError = payload.microphoneError ?? null;
    this.lastAudioHeartbeatAt = this.microphoneConnected ? eventTime : null;

    const conf = Number.isFinite(payload.confidence) ? payload.confidence : 0;
    this.latestAudioConfidence = conf;
    this.latestAudioPattern =
      payload.pattern ?? (payload.sirenDetected ? "SIREN" : "NOISE");
    this.latestDominantFreqHz = payload.dominantFreqHz ?? 0;
    this.latestAudioLocalizedLane = isValidLane(payload.localizedLane)
      ? payload.localizedLane
      : null;

    if (payload.sirenDetected && conf >= this.config.minAudioConfidence) {
      this.lastSirenDetection = {
        confidence: conf,
        pattern: this.latestAudioPattern,
        dominantFreqHz: this.latestDominantFreqHz,
        localizedLane: this.latestAudioLocalizedLane,
        at: eventTime,
      };

      if (this.latestAudioLocalizedLane !== null) {
        // If any camera-detected record exists and no camera record owns localizedLane,
        // check whether camera already owns the single ambulance vs starting SIREN_ONLY
        const existingCameraRecords = this.emergencyRecords.filter(
          (r) => r.lane !== null && r.ambulanceDetected
        );
        const targetLane =
          existingCameraRecords.length === 1 &&
          this.emergencyRecords.length === 1
            ? existingCameraRecords[0].lane!
            : this.latestAudioLocalizedLane;

        const rec = this.getOrCreateRecordForLane(targetLane, eventTime, "SIREN_ONLY");
        rec.sirenDetected = true;
        rec.sirenConfidence = conf;
        rec.lastSeenAtMs = eventTime;
        rec.lastSirenSeenAtMs = eventTime;
        rec.clearanceStartedAtMs = null;
        rec.clearanceRemainingSec = 0;
        rec.source = rec.ambulanceDetected ? "DUAL_AI_DETECTION" : "SIREN_ONLY";
      } else {
        // Unlocalized siren: attach to existing active/camera record if one exists, otherwise create pending record
        const resolved = this.emergencyRecords.filter((r) => r.lane !== null);
        if (resolved.length === 1) {
          const rec = resolved[0];
          rec.sirenDetected = true;
          rec.sirenConfidence = conf;
          rec.lastSeenAtMs = eventTime;
          rec.lastSirenSeenAtMs = eventTime;
          rec.clearanceStartedAtMs = null;
          rec.clearanceRemainingSec = 0;
          rec.source = rec.ambulanceDetected ? "DUAL_AI_DETECTION" : "SIREN_ONLY";
        } else if (resolved.length === 0) {
          const pending = this.getOrCreateRecordForLane(null, eventTime, "SIREN_ONLY");
          pending.sirenDetected = true;
          pending.sirenConfidence = conf;
          pending.lastSeenAtMs = eventTime;
          pending.lastSirenSeenAtMs = eventTime;
          pending.clearanceStartedAtMs = null;
          pending.clearanceRemainingSec = 0;
          pending.uncertaintyReason =
            "Siren detected without directional audio lock or camera confirmation — intersection held ALL RED.";
        }
      }
    } else {
      this.lastSirenDetection = null;
      for (const rec of this.emergencyRecords) {
        if (rec.source !== "MANUAL_OVERRIDE") {
          rec.sirenDetected = false;
        }
      }
    }

    this.evaluate(eventTime, nowPerfMs);
  }

  public selectEmergencyLaneByOperator(
    lane: Lane,
    nowMs: number = Date.now(),
    nowPerfMs: number = performance.now()
  ): {
    updated: boolean;
    message: string;
    priority_lane: Lane | null;
  } {
    if (!this.emergencyActive) {
      return {
        updated: false,
        message: "No active emergency requires lane selection",
        priority_lane: null,
      };
    }

    const unresolved = this.emergencyRecords.find((r) => r.lane === null);
    if (unresolved) {
      const existingForLane = this.emergencyRecords.find(
        (r) => r.lane === lane && r.id !== unresolved.id
      );
      if (existingForLane) {
        existingForLane.sirenDetected =
          existingForLane.sirenDetected || unresolved.sirenDetected;
        existingForLane.sirenConfidence = Math.max(
          existingForLane.sirenConfidence,
          unresolved.sirenConfidence
        );
        existingForLane.ambulanceDetected =
          existingForLane.ambulanceDetected || unresolved.ambulanceDetected;
        this.emergencyRecords = this.emergencyRecords.filter(
          (r) => r.id !== unresolved.id
        );
      } else {
        unresolved.lane = lane;
        unresolved.uncertaintyReason = null;
      }
    }

    this.emergencyLane = lane;
    this.awaitingOperatorLane = false;
    this.safeHoldActive = false;
    this.safetyAlert = null;

    const lastStarted = [...this.emergencyEvents]
      .reverse()
      .find((ev) => ev.event === "EMERGENCY_STARTED");
    if (lastStarted && lastStarted.ambulance_lane === "Pending Operator Selection") {
      lastStarted.ambulance_lane = lane;
      this.persistEvents();
    }

    this.recordTransition(
      {
        action: "PRIORITY_ASSIGNED",
        lane,
        fromLane: null,
        reason: `Operator manually resolved uncertain direction to ${lane} Lane.`,
        queueSize: this.emergencyRecords.length,
      },
      nowMs
    );

    this.evaluate(nowMs, nowPerfMs);
    return {
      updated: true,
      message: `Operator assigned priority lane ${lane}`,
      priority_lane: lane,
    };
  }

  private compareEmergencyRecords(a: EmergencyRecord, b: EmergencyRecord): {
    order: number;
    basis: string;
  } {
    // Resolved directions always sort ahead of unresolved records
    if (a.lane !== null && b.lane === null) {
      return { order: -1, basis: "Confirmed direction prioritized" };
    }
    if (a.lane === null && b.lane !== null) {
      return { order: 1, basis: "Confirmed direction prioritized" };
    }

    const etaA = a.estimatedArrivalSec;
    const etaB = b.estimatedArrivalSec;

    if (etaA !== null && etaB !== null) {
      const diff = etaA - etaB;
      if (Math.abs(diff) > this.config.etaTieToleranceSec) {
        return {
          order: diff,
          basis: `Earliest ETA (${Math.min(etaA, etaB).toFixed(1)}s vs ${Math.max(etaA, etaB).toFixed(1)}s)`,
        };
      }
    }

    // Equal or unavailable ETA -> consistent configurable tie-breaker rule
    const rule = this.config.tieBreakerRule;
    const dirOrder = this.config.directionPriorityOrder;
    const laneIdxA = a.lane ? dirOrder.indexOf(a.lane) : 99;
    const laneIdxB = b.lane ? dirOrder.indexOf(b.lane) : 99;

    if (rule === "DIRECTION_ORDER") {
      if (laneIdxA !== laneIdxB) {
        return {
          order: laneIdxA - laneIdxB,
          basis: `Tie-breaker (DIRECTION_ORDER: ${dirOrder.join(" > ")})`,
        };
      }
      return {
        order: a.detectedAtMs - b.detectedAtMs,
        basis: `Tie-breaker (DIRECTION_ORDER -> detection time)`,
      };
    }

    if (rule === "HIGHEST_CONFIDENCE") {
      const confA = Math.max(a.visionConfidence, a.sirenConfidence);
      const confB = Math.max(b.visionConfidence, b.sirenConfidence);
      if (Math.abs(confB - confA) > 1e-4) {
        return {
          order: confB - confA,
          basis: `Tie-breaker (HIGHEST_CONFIDENCE: ${(Math.max(confA, confB) * 100).toFixed(0)}%)`,
        };
      }
    }

    if (rule === "LANE_DENSITY") {
      const countA = a.lane ? this.trafficCounts[a.lane] : 0;
      const countB = b.lane ? this.trafficCounts[b.lane] : 0;
      if (countA !== countB) {
        return {
          order: countB - countA,
          basis: `Tie-breaker (LANE_DENSITY: ${Math.max(countA, countB)} vehicles)`,
        };
      }
    }

    // Default: DETECTION_ORDER (FIFO with deterministic direction fallback)
    if (a.detectedAtMs !== b.detectedAtMs) {
      return {
        order: a.detectedAtMs - b.detectedAtMs,
        basis: `Tie-breaker (DETECTION_ORDER: first detected)`,
      };
    }

    return {
      order: laneIdxA - laneIdxB,
      basis: `Tie-breaker (${rule} -> direction ${dirOrder.join(" > ")})`,
    };
  }

  private getSortedRecords(): EmergencyRecord[] {
    return [...this.emergencyRecords].sort(
      (a, b) => this.compareEmergencyRecords(a, b).order
    );
  }

  private buildPriorityDecisionReason(
    winner: EmergencyRecord,
    allSorted: EmergencyRecord[]
  ): string {
    const others = allSorted.filter((r) => r.id !== winner.id && r.lane !== null);
    const etaText =
      winner.estimatedArrivalSec !== null
        ? `ETA ${winner.estimatedArrivalSec.toFixed(1)}s`
        : "ETA unavailable";

    if (others.length === 0) {
      return `${winner.lane} Lane holds GREEN priority (${etaText}; no competing emergencies).`;
    }

    const runnerUp = others[0];
    const comparison = this.compareEmergencyRecords(winner, runnerUp);
    const queuedList = others
      .map(
        (o) =>
          `${o.lane}${o.estimatedArrivalSec !== null ? ` (${o.estimatedArrivalSec.toFixed(1)}s)` : " (ETA N/A)"}`
      )
      .join(", ");

    return `${winner.lane} Lane active (${etaText}) — ${comparison.basis}. Queued [${others.length}]: ${queuedList}.`;
  }

  private restoreNormalTrafficController(
    clearedLane: Lane | null,
    triggerSource: string,
    nowMs: number,
    nowPerfMs: number
  ): { restoredLane: Lane; remainingTime: number } {
    this.recomputeAllAdaptiveDurations();

    let targetLane = this.savedSignalState?.lane ?? "North";
    let targetRemaining =
      this.savedSignalState?.remaining ?? this.laneDurations[targetLane];

    // Never keep the just-cleared emergency lane GREEN immediately after clearance
    if ((clearedLane && targetLane === clearedLane) || targetRemaining <= 0) {
      const baseLane = clearedLane ?? targetLane;
      const nextIdx = (LANES.indexOf(baseLane) + 1) % LANES.length;
      targetLane = LANES[nextIdx];
      targetRemaining = this.laneDurations[targetLane];
    }

    this.logEmergency({
      event: "EMERGENCY_STOPPED",
      date_time: formatDateTime(new Date(nowMs)),
      ambulance_lane: clearedLane ?? "Unassigned",
      previous_signal_lane: targetLane,
      trigger_source: triggerSource,
    });

    this.recordTransition(
      {
        action: "NORMAL_RESTORED",
        lane: targetLane,
        fromLane: clearedLane,
        reason: `All emergencies cleared; resumed normal adaptive cycling on ${targetLane} Lane.`,
        queueSize: 0,
      },
      nowMs
    );

    this.lastClearedLane = clearedLane;
    this.lastClearedAt = nowMs;
    this.lastRestoredLane = targetLane;
    this.lastRestoredAtMs = nowMs;
    this.lastRestoredAtIso = formatDateTime(new Date(nowMs));

    this.pausedLane = targetLane;
    this.pausedRemaining = targetRemaining;
    this.resumeStartTimeMs = nowPerfMs;

    this.emergencyRecords = [];
    this.activeRecordId = null;
    this.emergencyActive = false;
    this.emergencyLane = null;
    this.awaitingOperatorLane = false;
    this.safeHoldActive = false;
    this.safetyAlert = null;
    this.transitionStartedAtMs = null;
    this.transitionFromLane = null;
    this.transitionToLane = null;
    this.savedSignalState = null;
    this.emergencySource = "NONE";
    this.emergencyStartedAtIso = null;
    this.lastSirenDetection = null;
    this.latestVisionConfidence = 0;
    this.latestVisionLane = null;
    this.verificationStatus = "IDLE";
    this.priorityDecisionReason =
      "All emergencies cleared — normal adaptive traffic scheduling active.";

    return { restoredLane: targetLane, remainingTime: targetRemaining };
  }

  public evaluate(
    nowMs: number = Date.now(),
    nowPerfMs: number = performance.now()
  ): void {
    // 1. Expire stale sensor heartbeats
    if (
      this.cameraConnected &&
      this.lastVisionHeartbeatAt !== null &&
      nowMs - this.lastVisionHeartbeatAt > SENSOR_HEARTBEAT_TTL_MS
    ) {
      this.cameraConnected = false;
      for (const rec of this.emergencyRecords) {
        rec.ambulanceDetected = false;
        rec.consecutiveFrames = 0;
        rec.lastVisionSeenAtMs = null;
      }
    }
    if (
      this.microphoneConnected &&
      this.lastAudioHeartbeatAt !== null &&
      nowMs - this.lastAudioHeartbeatAt > SENSOR_HEARTBEAT_TTL_MS
    ) {
      this.microphoneConnected = false;
      this.lastSirenDetection = null;
      for (const rec of this.emergencyRecords) {
        rec.sirenDetected = false;
        rec.lastSirenSeenAtMs = null;
      }
    }

    const sirenActiveNow =
      this.lastSirenDetection !== null &&
      nowMs - this.lastSirenDetection.at <= SIREN_ACTIVE_TTL_MS;

    const resolvedCount = this.emergencyRecords.filter(
      (r) => r.lane !== null
    ).length;

    // 2. Refresh sensor freshness flags and process per-record 5s clearance timers
    let justClearedActiveLane: Lane | null = null;
    const keptRecords: EmergencyRecord[] = [];

    for (const rec of this.emergencyRecords) {
      if (rec.source === "MANUAL_OVERRIDE") {
        rec.clearanceStartedAtMs = null;
        rec.clearanceRemainingSec = 0;
        keptRecords.push(rec);
        continue;
      }

      const visionFresh =
        rec.ambulanceDetected &&
        rec.lastVisionSeenAtMs !== null &&
        nowMs - rec.lastVisionSeenAtMs <= SENSOR_ACTIVE_TTL_MS &&
        rec.consecutiveFrames > 0;
      rec.ambulanceDetected = visionFresh;
      if (!visionFresh) {
        rec.consecutiveFrames = 0;
      }

      const sirenApplies =
        sirenActiveNow &&
        this.lastSirenDetection !== null &&
        (rec.lane === null ||
          this.lastSirenDetection.localizedLane === rec.lane ||
          resolvedCount <= 1);
      rec.sirenDetected = sirenApplies;

      if (rec.ambulanceDetected || rec.sirenDetected) {
        rec.clearanceStartedAtMs = null;
        rec.clearanceRemainingSec = 0;
        rec.source =
          rec.ambulanceDetected && rec.sirenDetected
            ? "DUAL_AI_DETECTION"
            : rec.ambulanceDetected
            ? "VISION_ONLY"
            : "SIREN_ONLY";
        keptRecords.push(rec);
        continue;
      }

      // Neither camera nor siren detects this specific ambulance anymore -> start / advance its independent 5s clearance
      if (rec.clearanceStartedAtMs === null) {
        rec.clearanceStartedAtMs = nowMs;
      }
      const elapsedClear = Math.max(0, nowMs - rec.clearanceStartedAtMs);
      if (elapsedClear < this.config.clearanceDurationMs) {
        rec.clearanceRemainingSec = Math.max(
          0,
          Math.ceil((this.config.clearanceDurationMs - elapsedClear) / 1000)
        );
        rec.state = "CLEARING";
        keptRecords.push(rec);
        continue;
      }

      // 5s clearance elapsed for this individual emergency record
      this.lastClearedLane = rec.lane;
      this.lastClearedAt = nowMs;
      if (rec.id === this.activeRecordId) {
        justClearedActiveLane = rec.lane;
        this.activeRecordId = null;
      }
    }

    this.emergencyRecords = keptRecords;

    // 3. No remaining emergency records anywhere in queue
    if (this.emergencyRecords.length === 0) {
      if (this.emergencyActive) {
        this.restoreNormalTrafficController(
          justClearedActiveLane ?? this.emergencyLane,
          "AUTO_CLEARANCE",
          nowMs,
          nowPerfMs
        );
      } else {
        this.verificationStatus = "IDLE";
        this.safeHoldActive = false;
        this.safetyAlert = null;
      }
      return;
    }

    // 4. First emergency intake -> pause normal traffic cycle
    if (!this.emergencyActive) {
      const currentSignal = this.getNormalSignal(nowPerfMs);
      this.savedSignalState = {
        lane: currentSignal.lane,
        remaining: currentSignal.remaining,
      };
      this.pausedLane = currentSignal.lane;
      this.pausedRemaining = currentSignal.remaining;
      this.emergencyActive = true;
      this.emergencyStartedAtIso = formatDateTime(new Date(nowMs));
      this.lastRestoredAtMs = null;
    }

    // 5. Safety Check (Requirement 14): If any active emergency lacks a confident direction,
    // keep the entire intersection in a safe ALL-RED hold and alert the operator!
    const unresolved = this.emergencyRecords.find((r) => r.lane === null);
    if (unresolved) {
      this.safeHoldActive = true;
      this.activeRecordId = null;
      this.emergencyLane = null;
      this.awaitingOperatorLane = true;
      this.transitionStartedAtMs = null;
      this.transitionFromLane = null;
      this.transitionToLane = null;
      this.emergencySource = unresolved.source;
      this.verificationStatus =
        unresolved.source === "SIREN_ONLY" ? "SIREN_AWAITING_LANE" : "SAFE_HOLD";
      this.safetyAlert =
        unresolved.uncertaintyReason ||
        "Emergency detected without confident direction — intersection held in ALL-RED safe state. Operator lane selection required.";
      this.priorityDecisionReason =
        "SAFE HOLD (ALL RED): Waiting for confident directional identification or operator lane assignment.";

      for (const rec of this.emergencyRecords) {
        rec.state = rec.clearanceStartedAtMs !== null ? "CLEARING" : "QUEUED";
      }

      if (!unresolved.loggedStartEvent) {
        unresolved.loggedStartEvent = true;
        this.logEmergency({
          event: "EMERGENCY_STARTED",
          date_time: unresolved.detectedAtIso,
          ambulance_lane: "Pending Operator Selection",
          previous_signal_lane: this.savedSignalState?.lane ?? "North",
          trigger_source: unresolved.source,
          vision_confidence: unresolved.ambulanceDetected
            ? Number(unresolved.visionConfidence.toFixed(3))
            : undefined,
          siren_confidence: unresolved.sirenDetected
            ? Number(unresolved.sirenConfidence.toFixed(3))
            : undefined,
        });
        this.recordTransition(
          {
            action: "SAFE_HOLD",
            lane: null,
            fromLane: null,
            reason: this.safetyAlert,
            queueSize: this.emergencyRecords.length,
          },
          nowMs
        );
      }
      return;
    }

    // All remaining emergencies have confirmed directions
    this.awaitingOperatorLane = false;

    // 6. Safe signal transition when an active lane just cleared and another emergency waits
    if (justClearedActiveLane !== null && this.emergencyRecords.length > 0) {
      if (this.config.transitionAllRedMs > 0) {
        this.transitionStartedAtMs = nowMs;
        this.transitionFromLane = justClearedActiveLane;
      }
    }

    const sortedQueue = this.getSortedRecords();

    if (this.transitionStartedAtMs !== null) {
      const elapsedTrans = Math.max(0, nowMs - this.transitionStartedAtMs);
      const nextCandidate = sortedQueue[0];
      if (elapsedTrans < this.config.transitionAllRedMs) {
        this.safeHoldActive = true;
        this.emergencyLane = null;
        this.transitionToLane = nextCandidate.lane;
        this.verificationStatus = "SAFE_TRANSITION";
        this.safetyAlert = `Safe signal transition: Holding ALL RED before activating ${nextCandidate.lane} Lane.`;
        this.priorityDecisionReason = `ALL-RED transition (${this.transitionFromLane} -> ${nextCandidate.lane}): ${this.buildPriorityDecisionReason(nextCandidate, sortedQueue)}`;
        for (const rec of this.emergencyRecords) {
          rec.state = rec.clearanceStartedAtMs !== null ? "CLEARING" : "QUEUED";
        }
        return;
      }

      this.transitionStartedAtMs = null;
      this.transitionFromLane = null;
      this.transitionToLane = null;
    }

    this.safeHoldActive = false;
    this.safetyAlert = null;

    // 7. Select or retain active priority emergency
    const currentActive = this.emergencyRecords.find(
      (r) => r.id === this.activeRecordId
    );
    const bestCandidate = sortedQueue[0];

    let chosenActive: EmergencyRecord;
    if (!currentActive) {
      chosenActive = bestCandidate;
    } else if (
      currentActive.id !== bestCandidate.id &&
      nowMs - (currentActive.promotedAtMs ?? currentActive.detectedAtMs) <=
        SIMULTANEOUS_INTAKE_WINDOW_MS
    ) {
      chosenActive = bestCandidate;
    } else {
      chosenActive = currentActive;
    }

    const activeChanged = this.activeRecordId !== chosenActive.id;
    const prevLane = this.emergencyLane;

    this.activeRecordId = chosenActive.id;
    if (chosenActive.promotedAtMs === null) {
      chosenActive.promotedAtMs = nowMs;
    }
    this.emergencyLane = chosenActive.lane;
    this.emergencySource = chosenActive.source;

    if (!chosenActive.loggedStartEvent) {
      chosenActive.loggedStartEvent = true;
      const previousLaneForLog =
        prevLane ?? this.lastClearedLane ?? this.savedSignalState?.lane ?? "North";

      this.logEmergency({
        event: "EMERGENCY_STARTED",
        date_time: chosenActive.detectedAtIso,
        ambulance_lane: chosenActive.lane ?? "Unassigned",
        previous_signal_lane: previousLaneForLog,
        trigger_source: chosenActive.source,
        vision_confidence: chosenActive.ambulanceDetected
          ? Number(chosenActive.visionConfidence.toFixed(3))
          : undefined,
        siren_confidence: chosenActive.sirenDetected
          ? Number(chosenActive.sirenConfidence.toFixed(3))
          : undefined,
      });
    }

    const orderedWithActive = [
      chosenActive,
      ...sortedQueue.filter((r) => r.id !== chosenActive.id),
    ];

    for (const rec of orderedWithActive) {
      if (rec.clearanceStartedAtMs !== null) {
        rec.state = "CLEARING";
      } else if (rec.id === chosenActive.id) {
        rec.state = "ACTIVE_PRIORITY";
      } else {
        rec.state = "QUEUED";
      }
    }

    this.priorityDecisionReason = this.buildPriorityDecisionReason(
      chosenActive,
      orderedWithActive
    );

    if (activeChanged) {
      this.recordTransition(
        {
          action: prevLane ? "CLEARED_HANDOFF" : "PRIORITY_ASSIGNED",
          lane: chosenActive.lane,
          fromLane: prevLane,
          reason: this.priorityDecisionReason,
          queueSize: this.emergencyRecords.length,
        },
        nowMs
      );
    }

    if (chosenActive.clearanceStartedAtMs !== null) {
      this.verificationStatus = "CLEARING";
    } else if (chosenActive.source === "DUAL_AI_DETECTION" || chosenActive.source === "MANUAL_OVERRIDE") {
      this.verificationStatus = "DUAL_CONFIRMED_ACTIVE";
    } else if (chosenActive.source === "VISION_ONLY") {
      this.verificationStatus = "VISION_ONLY_ACTIVE";
    } else {
      this.verificationStatus = "SIREN_ONLY_LOCALIZED";
    }
  }

  public startManualEmergency(
    lane: Lane,
    nowMs: number = Date.now(),
    nowPerfMs: number = performance.now()
  ):
    | { alreadyActive: true; message: string }
    | {
        alreadyActive: false;
        queued?: boolean;
        message: string;
        priority_lane: Lane;
        signal: "GREEN" | "RED";
        saved_signal: SavedSignalState;
      } {
    const existingSameLane = this.emergencyRecords.find(
      (r) => r.lane === lane && r.state === "ACTIVE_PRIORITY"
    );
    if (existingSameLane) {
      return {
        alreadyActive: true,
        message: `Emergency priority for ${lane} Lane is already active`,
      };
    }

    if (this.emergencyActive && this.awaitingOperatorLane) {
      this.selectEmergencyLaneByOperator(lane, nowMs, nowPerfMs);
      return {
        alreadyActive: false,
        queued: false,
        message: "Priority lane assigned to active siren emergency",
        priority_lane: lane,
        signal: "GREEN",
        saved_signal: this.savedSignalState ?? { lane: "North", remaining: 30 },
      };
    }

    const hadActive = this.emergencyActive;
    const rec = this.getOrCreateRecordForLane(lane, nowMs, "MANUAL_OVERRIDE");
    rec.source = "MANUAL_OVERRIDE";
    rec.ambulanceDetected = true;
    rec.visionConfidence = 1;
    rec.clearanceStartedAtMs = null;
    rec.clearanceRemainingSec = 0;

    this.evaluate(nowMs, nowPerfMs);

    const isNowActive = rec.id === this.activeRecordId;
    return {
      alreadyActive: false,
      queued: hadActive && !isNowActive,
      message: isNowActive
        ? "Emergency priority activated"
        : `${lane} Lane emergency added to priority queue`,
      priority_lane: this.emergencyLane ?? lane,
      signal: isNowActive ? "GREEN" : "RED",
      saved_signal: this.savedSignalState ?? { lane: "North", remaining: 30 },
    };
  }

  public stopManualEmergency(
    nowMs: number = Date.now(),
    nowPerfMs: number = performance.now(),
    clearAll: boolean = true
  ):
    | { notActive: true; message: string }
    | {
        notActive: false;
        message: string;
        restored_lane: Lane | null;
        remaining_time: number;
      } {
    if (!this.emergencyActive) {
      return { notActive: true, message: "No emergency is active" };
    }

    if (!clearAll && this.emergencyRecords.length > 1 && this.activeRecordId) {
      const clearing = this.emergencyRecords.find(
        (r) => r.id === this.activeRecordId
      );
      const clearedLane = clearing?.lane ?? this.emergencyLane;
      this.emergencyRecords = this.emergencyRecords.filter(
        (r) => r.id !== this.activeRecordId
      );
      this.activeRecordId = null;
      this.evaluate(nowMs, nowPerfMs);
      return {
        notActive: false,
        message: `Cleared ${clearedLane} Lane; transitioning to next queued emergency`,
        restored_lane: this.emergencyLane,
        remaining_time: 0,
      };
    }

    const restored = this.restoreNormalTrafficController(
      this.emergencyLane,
      this.emergencySource === "MANUAL_OVERRIDE"
        ? "MANUAL_OVERRIDE"
        : "MANUAL_CLEAR",
      nowMs,
      nowPerfMs
    );

    return {
      notActive: false,
      message: "Normal traffic signals restored",
      restored_lane: restored.restoredLane,
      remaining_time: restored.remainingTime,
    };
  }

  public getStatus(
    nowMs: number = Date.now(),
    nowPerfMs: number = performance.now()
  ) {
    this.evaluate(nowMs, nowPerfMs);

    const normalSignal = this.getNormalSignal(nowPerfMs);
    let currentLane: Lane | null;
    let remaining: number;

    if (this.emergencyActive) {
      currentLane = this.safeHoldActive ? null : this.emergencyLane;
      remaining = 0;
    } else {
      currentLane = normalSignal.lane;
      remaining = normalSignal.remaining;
    }

    let laneSignals: Record<Lane, "GREEN" | "RED"> = {
      North: currentLane === "North" ? "GREEN" : "RED",
      South: currentLane === "South" ? "GREEN" : "RED",
      East: currentLane === "East" ? "GREEN" : "RED",
      West: currentLane === "West" ? "GREEN" : "RED",
    };

    // Strict safety invariant: never allow > 1 GREEN signal simultaneously
    const greenLanes = LANES.filter((l) => laneSignals[l] === "GREEN");
    let conflictBlocked = false;
    if (greenLanes.length > 1) {
      conflictBlocked = true;
      laneSignals = { North: "RED", South: "RED", East: "RED", West: "RED" };
      currentLane = null;
      this.safeHoldActive = true;
      this.safetyAlert =
        "Conflicting GREEN movements detected and blocked — ALL RED safe state enforced.";
    }

    const activeRecord = this.emergencyRecords.find(
      (r) => r.id === this.activeRecordId
    );
    const anyVisualDetected = this.emergencyRecords.some(
      (r) => r.ambulanceDetected
    );
    const sirenDetected =
      this.lastSirenDetection !== null &&
      nowMs - this.lastSirenDetection.at <= SIREN_ACTIVE_TTL_MS;

    const clearanceActive =
      this.emergencyActive &&
      Boolean(
        activeRecord &&
          activeRecord.source !== "MANUAL_OVERRIDE" &&
          activeRecord.clearanceStartedAtMs !== null
      );

    const missingElapsedMs =
      clearanceActive && activeRecord?.clearanceStartedAtMs !== null
        ? Math.max(0, nowMs - activeRecord!.clearanceStartedAtMs!)
        : 0;

    const clearanceRemainingSec =
      clearanceActive && activeRecord ? activeRecord.clearanceRemainingSec : 0;

    const transitionActive =
      this.emergencyActive && this.transitionStartedAtMs !== null;
    const transitionRemainingSec =
      transitionActive && this.transitionStartedAtMs !== null
        ? Math.max(
            0,
            Math.ceil(
              (this.config.transitionAllRedMs -
                (nowMs - this.transitionStartedAtMs)) /
                1000
            )
          )
        : 0;

    const normalTrafficRestored =
      !this.emergencyActive &&
      this.lastRestoredAtMs !== null &&
      nowMs - this.lastRestoredAtMs <= RESTORED_BANNER_TTL_MS;

    const trafficDensity: Record<Lane, DensityLevel> = {
      North: getDensity(this.trafficCounts.North),
      South: getDensity(this.trafficCounts.South),
      East: getDensity(this.trafficCounts.East),
      West: getDensity(this.trafficCounts.West),
    };

    const sortedQueue = this.getSortedRecords();
    const orderedQueue = activeRecord
      ? [activeRecord, ...sortedQueue.filter((r) => r.id !== activeRecord.id)]
      : sortedQueue;

    const queueViews: EmergencyQueueItemView[] = orderedQueue.map((r, idx) => ({
      id: r.id,
      lane: r.lane,
      state: r.state,
      source: r.source,
      ambulanceDetected: r.ambulanceDetected,
      sirenDetected: r.sirenDetected,
      confidence: Number(
        Math.max(r.visionConfidence, r.sirenConfidence).toFixed(3)
      ),
      visionConfidence: Number(r.visionConfidence.toFixed(3)),
      sirenConfidence: Number(r.sirenConfidence.toFixed(3)),
      estimatedArrivalSec: r.estimatedArrivalSec,
      detectedAtIso: r.detectedAtIso,
      clearanceActive: r.clearanceStartedAtMs !== null,
      clearanceRemainingSec: r.clearanceRemainingSec,
      queuePosition: idx + 1,
      uncertaintyReason: r.uncertaintyReason,
    }));

    return {
      system: "Online",
      ambulance_detected: anyVisualDetected,
      ambulance_visual_detected: anyVisualDetected,
      consecutive_ambulance_frames: activeRecord?.consecutiveFrames ?? 0,
      siren_detected: sirenDetected,
      emergency_detected: anyVisualDetected || sirenDetected,
      emergency_active: this.emergencyActive,
      active_emergency_count: this.emergencyRecords.length,
      active_priority_lane: this.safeHoldActive ? null : this.emergencyLane,
      emergency_queue: queueViews,
      priority_decision_reason: this.priorityDecisionReason,
      safe_hold_active: this.safeHoldActive || conflictBlocked,
      safety_alert: this.safetyAlert,
      signal_transition_active: transitionActive,
      transition_from_lane: this.transitionFromLane,
      transition_to_lane: this.transitionToLane,
      transition_remaining_sec: transitionRemainingSec,
      transition_log: [...this.transitionLog],
      awaiting_operator_lane: this.awaitingOperatorLane,
      traffic_signal: this.safeHoldActive ? "ALL_RED" : "GREEN",
      current_lane: currentLane,
      remaining_time: remaining,
      lane_signals: laneSignals,
      traffic_counts: { ...this.trafficCounts },
      traffic_density: trafficDensity,
      lane_durations: { ...this.laneDurations },
      camera_connected: this.cameraConnected,
      camera_error: this.cameraError,
      microphone_connected: this.microphoneConnected,
      microphone_error: this.microphoneError,
      detected_ambulance_lane:
        this.emergencyLane ??
        (anyVisualDetected ? this.latestVisionLane : null),
      audio_localized_lane: this.latestAudioLocalizedLane,
      ambulance_confidence: Number(this.latestVisionConfidence.toFixed(3)),
      siren_confidence: Number(this.latestAudioConfidence.toFixed(3)),
      siren_pattern: this.latestAudioPattern,
      dominant_freq_hz: Math.round(this.latestDominantFreqHz),
      emergency_verification_status: this.verificationStatus,
      emergency_source: this.emergencySource,
      emergency_started_at: this.emergencyStartedAtIso,
      clearance_active: clearanceActive,
      clearance_remaining_sec: clearanceRemainingSec,
      missing_detection_elapsed_sec: Number((missingElapsedMs / 1000).toFixed(1)),
      normal_traffic_restored: normalTrafficRestored,
      last_restored_lane: this.lastRestoredLane,
      last_restored_at: this.lastRestoredAtIso,
      config: this.getConfigCopy(),
    };
  }

  public getEvents(): EmergencyEvent[] {
    return [...this.emergencyEvents].reverse();
  }

  public getRawEvents(): EmergencyEvent[] {
    return [...this.emergencyEvents];
  }

  public getPersistencePath(): string | null {
    return this.persistencePath;
  }
}
