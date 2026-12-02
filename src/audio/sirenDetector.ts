export type SirenPattern =
  | "WAIL"
  | "YELP"
  | "HI-LO"
  | "STEADY_TONE"
  | "TRAFFIC_NOISE"
  | "SILENCE";

export interface SirenFrameObservation {
  timestampMs: number;
  dominantFreqHz: number;
  tonalProminenceDb: number;
  spectralConcentration: number;
  rumbleRatioDb: number;
  bandPeakDb: number;
  isTonalCandidate: boolean;
}

export interface SirenDetectionResult {
  sirenDetected: boolean;
  confidence: number;
  pattern: SirenPattern;
  dominantFreqHz: number;
  tonalProminenceDb: number;
  modulationSpanHz: number;
  noiseFloorDb: number;
  tonalFrameCount: number;
}

export class SirenDetectorEngine {
  private history: SirenFrameObservation[] = [];
  private lastConfirmedAt = 0;
  private readonly windowMs = 2800;
  private readonly holdMs = 1100;

  public reset(): void {
    this.history = [];
    this.lastConfirmedAt = 0;
  }

  /**
   * Analyzes one FFT magnitude-in-dB frame (e.g. from Web Audio AnalyserNode.getFloatFrequencyData
   * or a Hann-windowed real-FFT in Node.js tests).
   */
  public processSpectrumDb(
    spectrumDb: ArrayLike<number>,
    sampleRate: number,
    fftSize: number,
    timestampMs: number = Date.now()
  ): SirenDetectionResult {
    const binHz = sampleRate / fftSize;
    const minSirenBin = Math.max(1, Math.floor(520 / binHz));
    const maxSirenBin = Math.min(spectrumDb.length - 1, Math.ceil(1900 / binHz));
    const minRumbleBin = Math.max(1, Math.floor(60 / binHz));
    const maxRumbleBin = Math.min(spectrumDb.length - 1, Math.ceil(380 / binHz));

    // 1. Measure traffic rumble band [60, 380] Hz average power
    let rumblePowerSum = 0;
    let rumbleBins = 0;
    for (let k = minRumbleBin; k <= maxRumbleBin; k++) {
      const db = Number.isFinite(spectrumDb[k]) ? spectrumDb[k] : -120;
      rumblePowerSum += Math.pow(10, db / 10);
      rumbleBins++;
    }
    const avgRumbleDb =
      rumbleBins > 0 ? 10 * Math.log10(Math.max(1e-12, rumblePowerSum / rumbleBins)) : -120;

    // 2. Analyze siren band [520, 1900] Hz
    const bandDbs: number[] = [];
    let peakDb = -Infinity;
    let peakBin = minSirenBin;
    let totalBandPower = 0;

    for (let k = minSirenBin; k <= maxSirenBin; k++) {
      const db = Number.isFinite(spectrumDb[k]) ? spectrumDb[k] : -120;
      bandDbs.push(db);
      totalBandPower += Math.pow(10, db / 10);
      if (db > peakDb) {
        peakDb = db;
        peakBin = k;
      }
    }

    const sortedDbs = [...bandDbs].sort((a, b) => a - b);
    const medianDb =
      sortedDbs.length > 0 ? sortedDbs[Math.floor(sortedDbs.length * 0.5)] : -120;

    const dominantFreqHz = peakBin * binHz;
    const tonalProminenceDb = peakDb - medianDb;

    // Power within +-70 Hz of dominant peak
    const halfWidthBins = Math.max(1, Math.round(70 / binHz));
    let peakNeighborhoodPower = 0;
    for (
      let k = Math.max(minSirenBin, peakBin - halfWidthBins);
      k <= Math.min(maxSirenBin, peakBin + halfWidthBins);
      k++
    ) {
      const db = Number.isFinite(spectrumDb[k]) ? spectrumDb[k] : -120;
      peakNeighborhoodPower += Math.pow(10, db / 10);
    }

    const spectralConcentration =
      totalBandPower > 1e-12 ? peakNeighborhoodPower / totalBandPower : 0;
    const rumbleRatioDb = peakDb - avgRumbleDb;

    const isQuiet = peakDb < -58;
    const isTonalCandidate =
      !isQuiet &&
      tonalProminenceDb >= 11.5 &&
      spectralConcentration >= 0.24 &&
      rumbleRatioDb >= -6;

    this.history.push({
      timestampMs,
      dominantFreqHz,
      tonalProminenceDb,
      spectralConcentration,
      rumbleRatioDb,
      bandPeakDb: peakDb,
      isTonalCandidate,
    });

    // Keep sliding window
    const cutoff = timestampMs - this.windowMs;
    while (this.history.length > 0 && this.history[0].timestampMs < cutoff) {
      this.history.shift();
    }

    const tonalFrames = this.history.filter((f) => f.isTonalCandidate);
    const tonalCount = tonalFrames.length;

    if (isQuiet && tonalCount === 0) {
      return {
        sirenDetected: false,
        confidence: 0,
        pattern: "SILENCE",
        dominantFreqHz: Math.round(dominantFreqHz),
        tonalProminenceDb: Number(tonalProminenceDb.toFixed(1)),
        modulationSpanHz: 0,
        noiseFloorDb: Number(medianDb.toFixed(1)),
        tonalFrameCount: 0,
      };
    }

    if (tonalCount < 5) {
      const withinHold = timestampMs - this.lastConfirmedAt <= this.holdMs && this.lastConfirmedAt > 0;
      return {
        sirenDetected: withinHold,
        confidence: withinHold ? 0.55 : Number(Math.min(0.35, (tonalCount / 6) * 0.35).toFixed(2)),
        pattern: withinHold ? "WAIL" : isQuiet ? "SILENCE" : "TRAFFIC_NOISE",
        dominantFreqHz: Math.round(dominantFreqHz),
        tonalProminenceDb: Number(tonalProminenceDb.toFixed(1)),
        modulationSpanHz: 0,
        noiseFloorDb: Number(medianDb.toFixed(1)),
        tonalFrameCount: tonalCount,
      };
    }

    // 3. Temporal modulation analysis over tonal frames
    let fMin = Infinity;
    let fMax = -Infinity;
    let promSum = 0;
    let concSum = 0;
    let totalAbsFreqDelta = 0;
    let reversals = 0;
    let largeDiscreteJumps = 0;
    let prevDir = 0;

    for (let i = 0; i < tonalFrames.length; i++) {
      const f = tonalFrames[i];
      if (f.dominantFreqHz < fMin) fMin = f.dominantFreqHz;
      if (f.dominantFreqHz > fMax) fMax = f.dominantFreqHz;
      promSum += f.tonalProminenceDb;
      concSum += f.spectralConcentration;

      if (i > 0) {
        const df = f.dominantFreqHz - tonalFrames[i - 1].dominantFreqHz;
        const absDf = Math.abs(df);
        totalAbsFreqDelta += absDf;
        if (absDf >= 140) largeDiscreteJumps++;
        if (absDf >= 22) {
          const dir = df > 0 ? 1 : -1;
          if (prevDir !== 0 && dir !== prevDir) {
            reversals++;
          }
          prevDir = dir;
        }
      }
    }

    const modulationSpanHz = fMax - fMin;
    const avgProm = promSum / tonalCount;
    const avgConc = concSum / tonalCount;
    const spanSec = Math.max(
      0.2,
      (tonalFrames[tonalFrames.length - 1].timestampMs - tonalFrames[0].timestampMs) / 1000
    );
    const sweepRateHzPerSec = totalAbsFreqDelta / spanSec;
    const tonalFraction = tonalCount / Math.max(1, this.history.length);

    // Reject constant non-modulated tones (e.g. steady beep/hum)
    if (modulationSpanHz < 75) {
      return {
        sirenDetected: false,
        confidence: 0.15,
        pattern: "STEADY_TONE",
        dominantFreqHz: Math.round(dominantFreqHz),
        tonalProminenceDb: Number(tonalProminenceDb.toFixed(1)),
        modulationSpanHz: Math.round(modulationSpanHz),
        noiseFloorDb: Number(medianDb.toFixed(1)),
        tonalFrameCount: tonalCount,
      };
    }

    // Classify modulation pattern
    let pattern: SirenPattern = "WAIL";
    if (largeDiscreteJumps >= 2 && reversals >= 1 && sweepRateHzPerSec < 1600) {
      pattern = "HI-LO";
    } else if (reversals >= 3 || sweepRateHzPerSec >= 700) {
      pattern = "YELP";
    } else {
      pattern = "WAIL";
    }

    const clamp01 = (v: number) => Math.max(0, Math.min(1, v));
    const promScore = clamp01((avgProm - 10) / 18);
    const concScore = clamp01((avgConc - 0.2) / 0.45);
    const modScore = clamp01((modulationSpanHz - 65) / 280);
    const consistencyScore = clamp01(tonalFraction / 0.55);

    const confidence = Number(
      (0.3 * promScore + 0.25 * concScore + 0.3 * modScore + 0.15 * consistencyScore).toFixed(
        3
      )
    );

    const confirmedNow =
      confidence >= 0.52 &&
      modulationSpanHz >= 85 &&
      tonalCount >= 6 &&
      tonalFraction >= 0.3;

    if (confirmedNow) {
      this.lastConfirmedAt = timestampMs;
    }

    const withinHold =
      timestampMs - this.lastConfirmedAt <= this.holdMs && this.lastConfirmedAt > 0;

    return {
      sirenDetected: confirmedNow || withinHold,
      confidence,
      pattern: confirmedNow || withinHold ? pattern : "TRAFFIC_NOISE",
      dominantFreqHz: Math.round(dominantFreqHz),
      tonalProminenceDb: Number(tonalProminenceDb.toFixed(1)),
      modulationSpanHz: Math.round(modulationSpanHz),
      noiseFloorDb: Number(medianDb.toFixed(1)),
      tonalFrameCount: tonalCount,
    };
  }
}

/**
 * Pure TypeScript Cooley-Tukey Radix-2 FFT + Hann window -> magnitude spectrum in dBFS,
 * used in Node.js automated audio tests on raw PCM buffers.
 */
export function computeSpectrumDbFromPcm(samples: Float32Array, fftSize: number): Float32Array {
  const real = new Float32Array(fftSize);
  const imag = new Float32Array(fftSize);

  const n = Math.min(samples.length, fftSize);
  let windowSum = 0;
  for (let i = 0; i < n; i++) {
    const w = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (fftSize - 1)));
    real[i] = samples[i] * w;
    windowSum += w;
  }

  // Bit-reversal permutation
  let j = 0;
  for (let i = 0; i < fftSize; i++) {
    if (i < j) {
      const tr = real[i];
      real[i] = real[j];
      real[j] = tr;
    }
    let m = fftSize >> 1;
    while (m >= 1 && j >= m) {
      j -= m;
      m >>= 1;
    }
    j += m;
  }

  // Butterfly stages
  for (let size = 2; size <= fftSize; size <<= 1) {
    const half = size >> 1;
    const angleStep = (-2 * Math.PI) / size;
    for (let i = 0; i < fftSize; i += size) {
      for (let k = 0; k < half; k++) {
        const angle = angleStep * k;
        const wr = Math.cos(angle);
        const wi = Math.sin(angle);
        const idx1 = i + k;
        const idx2 = idx1 + half;
        const tr = wr * real[idx2] - wi * imag[idx2];
        const ti = wr * imag[idx2] + wi * real[idx2];
        real[idx2] = real[idx1] - tr;
        imag[idx2] = imag[idx1] - ti;
        real[idx1] += tr;
        imag[idx1] += ti;
      }
    }
  }

  const bins = fftSize >> 1;
  const outDb = new Float32Array(bins);
  const normFactor = windowSum > 0 ? windowSum / 2 : fftSize / 2;
  for (let k = 0; k < bins; k++) {
    const mag = Math.hypot(real[k], imag[k]) / normFactor;
    outDb[k] = 20 * Math.log10(Math.max(1e-6, mag));
  }
  return outDb;
}
