import sharp from "sharp";
import fs from "node:fs";
import path from "node:path";
import {
  extractPatchFeatures,
  classifyFeatures,
  getLaneFromNormalizedCenter,
  MODEL_PATCH_SIZE,
  type AmbulanceModelWeights,
  type Lane,
} from "./features.ts";
import { computeEmergencyEtaSeconds } from "./eta.ts";

export interface VisionBoxDetection {
  label: "ambulance" | "other_vehicle";
  confidence: number;
  ambulanceScore: number;
  otherVehicleScore: number;
  lane: Lane;
  bbox: [number, number, number, number]; // [x, y, width, height] in source image pixels
  normalizedBbox: [number, number, number, number]; // [nx, ny, nw, nh]
}

export interface DetectedAmbulanceSummary {
  lane: Lane;
  confidence: number;
  bbox: [number, number, number, number];
  normalizedBbox: [number, number, number, number];
  bboxAreaRatio: number;
  estimatedArrivalSec: number | null;
}

export interface ImageDetectionReport {
  width: number;
  height: number;
  ambulanceDetected: boolean;
  lane: Lane | null;
  confidence: number;
  detections: VisionBoxDetection[];
  detectedAmbulances: DetectedAmbulanceSummary[];
  vehicleCountsByLane: Record<Lane, number>;
}

let cachedModel: AmbulanceModelWeights | null = null;

export function loadAmbulanceModel(
  modelPath: string = path.resolve("models", "ambulance_classifier.json")
): AmbulanceModelWeights {
  if (cachedModel) return cachedModel;
  const raw = fs.readFileSync(modelPath, "utf8");
  cachedModel = JSON.parse(raw) as AmbulanceModelWeights;
  return cachedModel;
}

function computeIoU(
  a: [number, number, number, number],
  b: [number, number, number, number]
): number {
  const ax1 = a[0];
  const ay1 = a[1];
  const ax2 = a[0] + a[2];
  const ay2 = a[1] + a[3];

  const bx1 = b[0];
  const by1 = b[1];
  const bx2 = b[0] + b[2];
  const by2 = b[1] + b[3];

  const ix1 = Math.max(ax1, bx1);
  const iy1 = Math.max(ay1, by1);
  const ix2 = Math.min(ax2, bx2);
  const iy2 = Math.min(ay2, by2);

  const iw = Math.max(0, ix2 - ix1);
  const ih = Math.max(0, iy2 - iy1);
  const inter = iw * ih;
  const union = a[2] * a[3] + b[2] * b[3] - inter;
  return union > 0 ? inter / union : 0;
}

function nms(boxes: VisionBoxDetection[], iouThreshold = 0.45): VisionBoxDetection[] {
  const sorted = [...boxes].sort((a, b) => b.confidence - a.confidence);
  const kept: VisionBoxDetection[] = [];
  for (const box of sorted) {
    let suppress = false;
    for (const k of kept) {
      if (computeIoU(box.normalizedBbox, k.normalizedBbox) > iouThreshold) {
        suppress = true;
        break;
      }
    }
    if (!suppress) kept.push(box);
  }
  return kept;
}

/**
 * Runs multi-scale sliding-window inference on an image buffer using the
 * trained SirenSync YOLO-dataset ambulance classifier.
 */
export async function detectAmbulanceInImageBuffer(
  imageBuffer: Buffer,
  model?: AmbulanceModelWeights
): Promise<ImageDetectionReport> {
  const loadedModel = model ?? loadAmbulanceModel();
  const base = sharp(imageBuffer).rotate();
  const meta = await base.metadata();
  const width = meta.width ?? 0;
  const height = meta.height ?? 0;

  if (width < 16 || height < 16) {
    throw new Error("Image dimensions too small for detection.");
  }

  // Generate candidate windows: full frame + centered crops + 2x2 / 3x3 sliding windows
  const candidateBoxes: Array<[number, number, number, number]> = [
    [0.05, 0.05, 0.9, 0.9],
    [0.12, 0.12, 0.76, 0.76],
    // Quadrants / lane zones
    [0.0, 0.0, 0.55, 0.55],
    [0.45, 0.0, 0.55, 0.55],
    [0.0, 0.45, 0.55, 0.55],
    [0.45, 0.45, 0.55, 0.55],
    // Lane directional sectors (North, South, West, East) & horizontal center band
    [0.02, 0.25, 0.96, 0.5],
    [0.2, 0.02, 0.6, 0.5],
    [0.2, 0.48, 0.6, 0.5],
    [0.02, 0.2, 0.5, 0.6],
    [0.48, 0.2, 0.5, 0.6],
  ];

  const rawDetections: VisionBoxDetection[] = [];

  for (const [nx, ny, nw, nh] of candidateBoxes) {
    const left = Math.max(0, Math.floor(nx * width));
    const top = Math.max(0, Math.floor(ny * height));
    const cropW = Math.max(16, Math.min(width - left, Math.floor(nw * width)));
    const cropH = Math.max(16, Math.min(height - top, Math.floor(nh * height)));

    const patchBuf = await base
      .clone()
      .extract({ left, top, width: cropW, height: cropH })
      .resize(MODEL_PATCH_SIZE, MODEL_PATCH_SIZE, { fit: "fill" })
      .removeAlpha()
      .raw()
      .toBuffer();

    const features = extractPatchFeatures(patchBuf, 3);
    const res = classifyFeatures(features, loadedModel);

    if (res.label === "background" || res.backgroundConfidence > 0.45) {
      continue;
    }

    const centerX = nx + nw / 2;
    const centerY = ny + nh / 2;
    const lane = getLaneFromNormalizedCenter(centerX, centerY);

    if (
      res.label === "ambulance" &&
      res.ambulanceConfidence >= 0.72 &&
      res.ambulanceConfidence - res.otherVehicleConfidence >= 0.25
    ) {
      rawDetections.push({
        label: "ambulance",
        confidence: Number(res.ambulanceConfidence.toFixed(3)),
        ambulanceScore: Number(res.ambulanceConfidence.toFixed(3)),
        otherVehicleScore: Number(res.otherVehicleConfidence.toFixed(3)),
        lane,
        bbox: [left, top, cropW, cropH],
        normalizedBbox: [nx, ny, nw, nh],
      });
    } else if (res.label === "other_vehicle" && res.otherVehicleConfidence >= 0.55) {
      rawDetections.push({
        label: "other_vehicle",
        confidence: Number(res.otherVehicleConfidence.toFixed(3)),
        ambulanceScore: Number(res.ambulanceConfidence.toFixed(3)),
        otherVehicleScore: Number(res.otherVehicleConfidence.toFixed(3)),
        lane,
        bbox: [left, top, cropW, cropH],
        normalizedBbox: [nx, ny, nw, nh],
      });
    }
  }

  const finalDetections = nms(rawDetections, 0.42);
  const ambulanceBoxes = finalDetections.filter((d) => d.label === "ambulance");

  // Group highest-confidence ambulance box per approach lane for multi-direction awareness
  const perLaneBest = new Map<Lane, VisionBoxDetection>();
  for (const box of ambulanceBoxes) {
    const existing = perLaneBest.get(box.lane);
    if (!existing || box.confidence > existing.confidence) {
      perLaneBest.set(box.lane, box);
    }
  }

  const detectedAmbulances: DetectedAmbulanceSummary[] = Array.from(
    perLaneBest.values()
  )
    .map((box) => {
      const { etaSec, areaRatio } = computeEmergencyEtaSeconds({
        normalizedBbox: box.normalizedBbox,
      });
      return {
        lane: box.lane,
        confidence: box.confidence,
        bbox: box.bbox,
        normalizedBbox: box.normalizedBbox,
        bboxAreaRatio: areaRatio ?? 0,
        estimatedArrivalSec: etaSec,
      };
    })
    .sort((a, b) => {
      if (a.estimatedArrivalSec !== null && b.estimatedArrivalSec !== null) {
        return a.estimatedArrivalSec - b.estimatedArrivalSec;
      }
      return b.confidence - a.confidence;
    });

  const bestAmbulance =
    ambulanceBoxes.length > 0
      ? ambulanceBoxes.reduce((a, b) => (b.confidence > a.confidence ? b : a))
      : null;

  const vehicleCountsByLane: Record<Lane, number> = {
    North: 0,
    South: 0,
    East: 0,
    West: 0,
  };
  for (const det of finalDetections) {
    vehicleCountsByLane[det.lane] += 1;
  }

  return {
    width,
    height,
    ambulanceDetected: bestAmbulance !== null,
    lane: bestAmbulance ? bestAmbulance.lane : null,
    confidence: bestAmbulance ? bestAmbulance.confidence : 0,
    detections: finalDetections,
    detectedAmbulances,
    vehicleCountsByLane,
  };
}
