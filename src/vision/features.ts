export type Lane = "North" | "South" | "East" | "West";

export interface AmbulanceModelWeights {
  version: number;
  inputSize: number;
  hiddenSize: number;
  numClasses: number;
  classes: ["ambulance", "other_vehicle", "background"];
  featureMean: number[];
  featureStd: number[];
  w1: number[][]; // [inputSize][hiddenSize]
  b1: number[]; // [hiddenSize]
  w2: number[][]; // [hiddenSize][numClasses]
  b2: number[]; // [numClasses]
  trainedAt: string;
  trainSamples: number;
  valAccuracy: number;
}

export interface ClassificationResult {
  label: "ambulance" | "other_vehicle" | "background";
  ambulanceConfidence: number;
  otherVehicleConfidence: number;
  backgroundConfidence: number;
  probabilities: [number, number, number];
}

export const MODEL_PATCH_SIZE = 32;
export const FEATURE_SIZE = 140;

/**
 * Maps a normalized bounding-box center (nx, ny in [0, 1]) to one of the
 * four intersection approaches (North, South, East, West) using diagonal
 * quadrant sectors centered at (0.5, 0.5).
 */
export function getLaneFromNormalizedCenter(nx: number, ny: number): Lane {
  const dx = nx - 0.5;
  const dy = ny - 0.5;
  if (Math.abs(dy) >= Math.abs(dx)) {
    return dy <= 0 ? "North" : "South";
  }
  return dx <= 0 ? "West" : "East";
}

function rgbToHsv(r: number, g: number, b: number): [number, number, number] {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  let h = 0;
  if (d > 1e-6) {
    if (max === r) {
      h = ((g - b) / d) % 6;
    } else if (max === g) {
      h = (b - r) / d + 2;
    } else {
      h = (r - g) / d + 4;
    }
    h *= 60;
    if (h < 0) h += 360;
  }
  const s = max > 1e-6 ? d / max : 0;
  const v = max;
  return [h, s, v];
}

/**
 * Extracts a 140-dimensional scale-invariant visual feature vector from a
 * 32x32 RGB or RGBA pixel buffer (channels = 3 or 4).
 */
export function extractPatchFeatures(
  pixels: Uint8Array | Uint8ClampedArray,
  channels: 3 | 4
): number[] {
  const size = MODEL_PATCH_SIZE;
  const grid = 4;
  const cellSize = size / grid; // 8

  const lum = new Float32Array(size * size);
  const features: number[] = [];

  // Per-cell accumulators (16 cells)
  const cellR = new Float32Array(16);
  const cellG = new Float32Array(16);
  const cellB = new Float32Array(16);
  const cellWhite = new Float32Array(16);
  const cellRed = new Float32Array(16);
  const cellBlue = new Float32Array(16);

  let totalWhite = 0;
  let totalRed = 0;
  let totalBlue = 0;
  let totalAmber = 0;
  let roofEmergency = 0;
  let centerEmergency = 0;

  for (let y = 0; y < size; y++) {
    const gy = Math.floor(y / cellSize);
    for (let x = 0; x < size; x++) {
      const gx = Math.floor(x / cellSize);
      const cellIdx = gy * grid + gx;
      const pIdx = (y * size + x) * channels;

      const r = pixels[pIdx] / 255;
      const g = pixels[pIdx + 1] / 255;
      const b = pixels[pIdx + 2] / 255;
      lum[y * size + x] = 0.299 * r + 0.587 * g + 0.114 * b;

      const [h, s, v] = rgbToHsv(r, g, b);
      const isWhite = v > 0.7 && s < 0.26 ? 1 : 0;
      const isRed = (h <= 22 || h >= 336) && s > 0.36 && v > 0.26 ? 1 : 0;
      const isBlue = h >= 195 && h <= 255 && s > 0.36 && v > 0.26 ? 1 : 0;
      const isAmber = h > 22 && h <= 52 && s > 0.45 && v > 0.4 ? 1 : 0;

      cellR[cellIdx] += r;
      cellG[cellIdx] += g;
      cellB[cellIdx] += b;
      cellWhite[cellIdx] += isWhite;
      cellRed[cellIdx] += isRed;
      cellBlue[cellIdx] += isBlue;

      totalWhite += isWhite;
      totalRed += isRed;
      totalBlue += isBlue;
      totalAmber += isAmber;

      if (y < 9) {
        roofEmergency += isRed + isBlue;
      }
      if (x >= 8 && x < 24 && y >= 8 && y < 24) {
        centerEmergency += isRed + isBlue;
      }
    }
  }

  const cellPixels = cellSize * cellSize; // 64
  for (let c = 0; c < 16; c++) {
    features.push(cellR[c] / cellPixels);
    features.push(cellG[c] / cellPixels);
    features.push(cellB[c] / cellPixels);
  }
  for (let c = 0; c < 16; c++) {
    features.push(cellWhite[c] / cellPixels);
  }
  for (let c = 0; c < 16; c++) {
    features.push(cellRed[c] / cellPixels);
  }
  for (let c = 0; c < 16; c++) {
    features.push(cellBlue[c] / cellPixels);
  }

  const totalPixels = size * size;
  const whiteFrac = totalWhite / totalPixels;
  const redFrac = totalRed / totalPixels;
  const blueFrac = totalBlue / totalPixels;
  const amberFrac = totalAmber / totalPixels;

  features.push(whiteFrac, redFrac, blueFrac, amberFrac);
  features.push(Math.min(whiteFrac, redFrac) * 2);
  features.push(Math.min(whiteFrac, blueFrac) * 2);
  features.push(roofEmergency / (9 * size));
  features.push(roofEmergency > 0 ? Math.min(1, roofEmergency / 16) : 0);
  features.push(whiteFrac * (redFrac + blueFrac) * 4);
  features.push(centerEmergency / (16 * 16));
  features.push(
    centerEmergency > 0 ? Math.min(1, (centerEmergency / 256) * 4) : 0
  );

  // 4x4 spatial horizontal & vertical edge gradients (32 features)
  const cellGx = new Float32Array(16);
  const cellGy = new Float32Array(16);
  for (let y = 1; y < size - 1; y++) {
    const gy = Math.floor(y / cellSize);
    for (let x = 1; x < size - 1; x++) {
      const gx = Math.floor(x / cellSize);
      const cellIdx = gy * grid + gx;
      const dx = Math.abs(lum[y * size + (x + 1)] - lum[y * size + (x - 1)]);
      const dy = Math.abs(lum[(y + 1) * size + x] - lum[(y - 1) * size + x]);
      cellGx[cellIdx] += dx;
      cellGy[cellIdx] += dy;
    }
  }
  for (let c = 0; c < 16; c++) {
    features.push(cellGx[c] / cellPixels);
    features.push(cellGy[c] / cellPixels);
  }

  // Left-right symmetry (1 feature)
  let symDiff = 0;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size / 2; x++) {
      symDiff += Math.abs(
        lum[y * size + x] - lum[y * size + (size - 1 - x)]
      );
    }
  }
  features.push(1 - symDiff / (totalPixels / 2));

  return features;
}

export function classifyFeatures(
  rawFeatures: number[],
  model: AmbulanceModelWeights
): ClassificationResult {
  const { inputSize, hiddenSize, numClasses, featureMean, featureStd, w1, b1, w2, b2 } =
    model;

  const norm = new Float32Array(inputSize);
  for (let i = 0; i < inputSize; i++) {
    const std = featureStd[i] > 1e-6 ? featureStd[i] : 1;
    norm[i] = (rawFeatures[i] - featureMean[i]) / std;
  }

  const hidden = new Float32Array(hiddenSize);
  for (let h = 0; h < hiddenSize; h++) {
    let sum = b1[h];
    for (let i = 0; i < inputSize; i++) {
      sum += norm[i] * w1[i][h];
    }
    hidden[h] = sum > 0 ? sum : 0; // ReLU
  }

  const logits = new Float32Array(numClasses);
  let maxLogit = -Infinity;
  for (let c = 0; c < numClasses; c++) {
    let sum = b2[c];
    for (let h = 0; h < hiddenSize; h++) {
      sum += hidden[h] * w2[h][c];
    }
    logits[c] = sum;
    if (sum > maxLogit) maxLogit = sum;
  }

  let expSum = 0;
  const probs = [0, 0, 0] as [number, number, number];
  for (let c = 0; c < numClasses; c++) {
    const e = Math.exp(logits[c] - maxLogit);
    probs[c] = e;
    expSum += e;
  }
  for (let c = 0; c < numClasses; c++) {
    probs[c] /= expSum;
  }

  let bestIdx = 0;
  if (probs[1] > probs[bestIdx]) bestIdx = 1;
  if (probs[2] > probs[bestIdx]) bestIdx = 2;

  return {
    label: model.classes[bestIdx],
    ambulanceConfidence: probs[0],
    otherVehicleConfidence: probs[1],
    backgroundConfidence: probs[2],
    probabilities: probs,
  };
}
