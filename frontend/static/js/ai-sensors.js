(function () {
    const MODEL_PATCH_SIZE = 32;

    function getLaneFromNormalizedCenter(nx, ny) {
        const dx = nx - 0.5;
        const dy = ny - 0.5;
        if (Math.abs(dy) >= Math.abs(dx)) {
            return dy <= 0 ? "North" : "South";
        }
        return dx <= 0 ? "West" : "East";
    }

    function rgbToHsv(r, g, b) {
        const max = Math.max(r, g, b);
        const min = Math.min(r, g, b);
        const d = max - min;
        let h = 0;
        if (d > 1e-6) {
            if (max === r) h = ((g - b) / d) % 6;
            else if (max === g) h = (b - r) / d + 2;
            else h = (r - g) / d + 4;
            h *= 60;
            if (h < 0) h += 360;
        }
        const s = max > 1e-6 ? d / max : 0;
        return [h, s, max];
    }

    function extractPatchFeatures(pixels) {
        const size = MODEL_PATCH_SIZE;
        const grid = 4;
        const cellSize = size / grid;
        const lum = new Float32Array(size * size);
        const features = [];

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
                const pIdx = (y * size + x) * 4;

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

                if (y < 9) roofEmergency += isRed + isBlue;
                if (x >= 8 && x < 24 && y >= 8 && y < 24) centerEmergency += isRed + isBlue;
            }
        }

        const cellPixels = cellSize * cellSize;
        for (let c = 0; c < 16; c++) {
            features.push(cellR[c] / cellPixels);
            features.push(cellG[c] / cellPixels);
            features.push(cellB[c] / cellPixels);
        }
        for (let c = 0; c < 16; c++) features.push(cellWhite[c] / cellPixels);
        for (let c = 0; c < 16; c++) features.push(cellRed[c] / cellPixels);
        for (let c = 0; c < 16; c++) features.push(cellBlue[c] / cellPixels);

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
        features.push(centerEmergency / 256);
        features.push(centerEmergency > 0 ? Math.min(1, (centerEmergency / 256) * 4) : 0);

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

        let symDiff = 0;
        for (let y = 0; y < size; y++) {
            for (let x = 0; x < size / 2; x++) {
                symDiff += Math.abs(lum[y * size + x] - lum[y * size + (size - 1 - x)]);
            }
        }
        features.push(1 - symDiff / (totalPixels / 2));

        return features;
    }

    function classifyFeatures(rawFeatures, model) {
        const { inputSize, hiddenSize, numClasses, featureMean, featureStd, w1, b1, w2, b2 } = model;
        const norm = new Float32Array(inputSize);
        for (let i = 0; i < inputSize; i++) {
            const std = featureStd[i] > 1e-6 ? featureStd[i] : 1;
            norm[i] = (rawFeatures[i] - featureMean[i]) / std;
        }

        const hidden = new Float32Array(hiddenSize);
        for (let h = 0; h < hiddenSize; h++) {
            let sum = b1[h];
            for (let i = 0; i < inputSize; i++) sum += norm[i] * w1[i][h];
            hidden[h] = sum > 0 ? sum : 0;
        }

        const logits = new Float32Array(numClasses);
        let maxLogit = -Infinity;
        for (let c = 0; c < numClasses; c++) {
            let sum = b2[c];
            for (let h = 0; h < hiddenSize; h++) sum += hidden[h] * w2[h][c];
            logits[c] = sum;
            if (sum > maxLogit) maxLogit = sum;
        }

        let expSum = 0;
        const probs = [0, 0, 0];
        for (let c = 0; c < numClasses; c++) {
            const e = Math.exp(logits[c] - maxLogit);
            probs[c] = e;
            expSum += e;
        }
        for (let c = 0; c < numClasses; c++) probs[c] /= expSum;

        let bestIdx = 0;
        if (probs[1] > probs[bestIdx]) bestIdx = 1;
        if (probs[2] > probs[bestIdx]) bestIdx = 2;

        return {
            label: model.classes[bestIdx],
            ambulanceConfidence: probs[0],
            otherVehicleConfidence: probs[1],
            backgroundConfidence: probs[2],
        };
    }

    class SirenDetectorClient {
        constructor() {
            this.history = [];
            this.lastConfirmedAt = 0;
            this.windowMs = 2800;
            this.holdMs = 1100;
        }

        reset() {
            this.history = [];
            this.lastConfirmedAt = 0;
        }

        processSpectrumDb(spectrumDb, sampleRate, fftSize, timestampMs) {
            const binHz = sampleRate / fftSize;
            const minSirenBin = Math.max(1, Math.floor(520 / binHz));
            const maxSirenBin = Math.min(spectrumDb.length - 1, Math.ceil(1900 / binHz));
            const minRumbleBin = Math.max(1, Math.floor(60 / binHz));
            const maxRumbleBin = Math.min(spectrumDb.length - 1, Math.ceil(380 / binHz));

            let rumblePowerSum = 0;
            let rumbleBins = 0;
            for (let k = minRumbleBin; k <= maxRumbleBin; k++) {
                const db = Number.isFinite(spectrumDb[k]) ? spectrumDb[k] : -120;
                rumblePowerSum += Math.pow(10, db / 10);
                rumbleBins++;
            }
            const avgRumbleDb =
                rumbleBins > 0 ? 10 * Math.log10(Math.max(1e-12, rumblePowerSum / rumbleBins)) : -120;

            const bandDbs = [];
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
            const medianDb = sortedDbs.length > 0 ? sortedDbs[Math.floor(sortedDbs.length * 0.5)] : -120;
            const dominantFreqHz = peakBin * binHz;
            const tonalProminenceDb = peakDb - medianDb;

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
                isTonalCandidate,
            });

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
                };
            }

            if (tonalCount < 5) {
                const withinHold =
                    timestampMs - this.lastConfirmedAt <= this.holdMs && this.lastConfirmedAt > 0;
                return {
                    sirenDetected: withinHold,
                    confidence: withinHold ? 0.55 : Number(Math.min(0.35, (tonalCount / 6) * 0.35).toFixed(2)),
                    pattern: withinHold ? "WAIL" : isQuiet ? "SILENCE" : "TRAFFIC_NOISE",
                    dominantFreqHz: Math.round(dominantFreqHz),
                    tonalProminenceDb: Number(tonalProminenceDb.toFixed(1)),
                    modulationSpanHz: 0,
                    noiseFloorDb: Number(medianDb.toFixed(1)),
                };
            }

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
                        if (prevDir !== 0 && dir !== prevDir) reversals++;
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
            const sweepRate = totalAbsFreqDelta / spanSec;
            const tonalFraction = tonalCount / Math.max(1, this.history.length);

            if (modulationSpanHz < 75) {
                return {
                    sirenDetected: false,
                    confidence: 0.15,
                    pattern: "STEADY_TONE",
                    dominantFreqHz: Math.round(dominantFreqHz),
                    tonalProminenceDb: Number(tonalProminenceDb.toFixed(1)),
                    modulationSpanHz: Math.round(modulationSpanHz),
                    noiseFloorDb: Number(medianDb.toFixed(1)),
                };
            }

            let pattern = "WAIL";
            if (largeDiscreteJumps >= 2 && reversals >= 1 && sweepRate < 1600) pattern = "HI-LO";
            else if (reversals >= 3 || sweepRate >= 700) pattern = "YELP";

            const clamp01 = (v) => Math.max(0, Math.min(1, v));
            const confidence = Number(
                (
                    0.3 * clamp01((avgProm - 10) / 18) +
                    0.25 * clamp01((avgConc - 0.2) / 0.45) +
                    0.3 * clamp01((modulationSpanHz - 65) / 280) +
                    0.15 * clamp01(tonalFraction / 0.55)
                ).toFixed(3)
            );

            const confirmedNow =
                confidence >= 0.52 &&
                modulationSpanHz >= 85 &&
                tonalCount >= 6 &&
                tonalFraction >= 0.3;

            if (confirmedNow) this.lastConfirmedAt = timestampMs;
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
            };
        }
    }

    const state = {
        model: null,
        cocoModel: null,
        cocoLoading: false,
        cocoFailed: false,
        videoStream: null,
        audioStream: null,
        audioCtx: null,
        analyser: null,
        channelSplitter: null,
        leftAnalyser: null,
        rightAnalyser: null,
        visionTimer: null,
        audioTimer: null,
        lastAudioSentAt: 0,
        lastSentSirenState: false,
        lastSentLocalizedLane: null,
        sirenEngine: new SirenDetectorClient(),
        patchCanvas: null,
        patchCtx: null,
        sourceCanvas: null,
        sourceCtx: null,
        staticTestActive: false,
    };

    function setElText(id, text) {
        const el = document.getElementById(id);
        if (el) el.textContent = text;
    }

    function showSensorError(targetId, message) {
        const banner = document.getElementById(targetId);
        if (!banner) return;
        if (message) {
            banner.className = "status-banner error";
            banner.textContent = message;
        } else {
            banner.className = "status-banner";
            banner.textContent = "";
        }
    }

    function computeIoU(a, b) {
        const ix1 = Math.max(a[0], b[0]);
        const iy1 = Math.max(a[1], b[1]);
        const ix2 = Math.min(a[0] + a[2], b[0] + b[2]);
        const iy2 = Math.min(a[1] + a[3], b[1] + b[3]);
        const iw = Math.max(0, ix2 - ix1);
        const ih = Math.max(0, iy2 - iy1);
        const inter = iw * ih;
        const union = a[2] * a[3] + b[2] * b[3] - inter;
        return union > 0 ? inter / union : 0;
    }

    function applyNms(boxes, iouThreshold) {
        const sorted = [...boxes].sort((a, b) => b.confidence - a.confidence);
        const kept = [];
        for (const box of sorted) {
            let suppress = false;
            for (const k of kept) {
                if (computeIoU(box.bbox, k.bbox) > iouThreshold) {
                    suppress = true;
                    break;
                }
            }
            if (!suppress) kept.push(box);
        }
        return kept;
    }

    async function ensureModelsLoaded() {
        if (!state.model) {
            const res = await fetch("/api/vision/model", { credentials: "same-origin" });
            if (!res.ok) throw new Error("Failed to load trained ambulance model.");
            state.model = await res.json();
        }
        if (!state.cocoModel && !state.cocoLoading && !state.cocoFailed && window.cocoSsd) {
            state.cocoLoading = true;
            window.cocoSsd
                .load({ base: "lite_mobilenet_v2" })
                .then((m) => {
                    state.cocoModel = m;
                    state.cocoLoading = false;
                    setElText("visionEngineBadge", "COCO-SSD + YOLO-DATASET MLP");
                })
                .catch(() => {
                    state.cocoFailed = true;
                    state.cocoLoading = false;
                    setElText("visionEngineBadge", "YOLO-DATASET REGION SCAN");
                });
        }
    }

    function drawLaneOverlay(ctx, w, h) {
        ctx.save();
        ctx.strokeStyle = "rgba(56, 189, 248, 0.35)";
        ctx.lineWidth = 1.5;
        ctx.setLineDash([6, 6]);

        ctx.beginPath();
        ctx.moveTo(0, 0);
        ctx.lineTo(w, h);
        ctx.moveTo(w, 0);
        ctx.lineTo(0, h);
        ctx.stroke();

        ctx.setLineDash([]);
        ctx.font = "bold 11px Inter, sans-serif";
        ctx.fillStyle = "rgba(56, 189, 248, 0.9)";
        ctx.textAlign = "center";
        ctx.fillText("NORTH", w / 2, 18);
        ctx.fillText("SOUTH", w / 2, h - 10);
        ctx.textAlign = "left";
        ctx.fillText("WEST", 10, h / 2);
        ctx.textAlign = "right";
        ctx.fillText("EAST", w - 10, h / 2);
        ctx.restore();
    }

    function drawDetections(ctx, w, h, detections) {
        ctx.clearRect(0, 0, w, h);
        drawLaneOverlay(ctx, w, h);

        for (const det of detections) {
            const [bx, by, bw, bh] = det.bbox;
            const isAmbulance = det.label === "ambulance";
            const color = isAmbulance ? "#ef4444" : "#38bdf8";

            ctx.strokeStyle = color;
            ctx.lineWidth = isAmbulance ? 3 : 2;
            ctx.strokeRect(bx, by, bw, bh);

            const labelText = isAmbulance
                ? `AMBULANCE ${(det.confidence * 100).toFixed(0)}% [${det.lane}]`
                : `VEHICLE ${(det.confidence * 100).toFixed(0)}% [${det.lane}]`;

            ctx.font = "bold 12px Inter, sans-serif";
            const textW = ctx.measureText(labelText).width + 14;
            const labelY = by > 24 ? by - 22 : by + 2;

            ctx.fillStyle = isAmbulance ? "rgba(239, 68, 68, 0.92)" : "rgba(15, 23, 42, 0.88)";
            ctx.fillRect(bx, labelY, textW, 20);

            ctx.fillStyle = "#ffffff";
            ctx.textAlign = "left";
            ctx.fillText(labelText, bx + 7, labelY + 14);
        }
    }

    async function analyzeSourceFrame(sourceEl, sourceWidth, sourceHeight) {
        await ensureModelsLoaded();
        if (!state.patchCanvas) {
            state.patchCanvas = document.createElement("canvas");
            state.patchCanvas.width = MODEL_PATCH_SIZE;
            state.patchCanvas.height = MODEL_PATCH_SIZE;
            state.patchCtx = state.patchCanvas.getContext("2d", { willReadFrequently: true });
        }
        if (!state.sourceCanvas) {
            state.sourceCanvas = document.createElement("canvas");
            state.sourceCtx = state.sourceCanvas.getContext("2d");
        }

        const vehicleClasses = new Set(["car", "truck", "bus", "motorcycle"]);
        const candidates = [];

        if (state.cocoModel) {
            try {
                const preds = await state.cocoModel.detect(sourceEl, 10, 0.3);
                for (const p of preds) {
                    if (vehicleClasses.has(p.class)) {
                        candidates.push({
                            bbox: p.bbox,
                            cocoClass: p.class,
                            cocoScore: p.score,
                        });
                    }
                }
            } catch {
                // Fall back to multi-region scan below
            }
        }

        // If COCO-SSD has no proposals yet (loading or close-up frame), scan 4 lane zones + center
        if (candidates.length === 0) {
            const windows = [
                [0.08, 0.08, 0.84, 0.84],
                [0.02, 0.25, 0.96, 0.5],
                [0.2, 0.02, 0.6, 0.52],
                [0.2, 0.46, 0.6, 0.52],
                [0.02, 0.2, 0.52, 0.6],
                [0.46, 0.2, 0.52, 0.6],
            ];
            for (const [nx, ny, nw, nh] of windows) {
                candidates.push({
                    bbox: [
                        nx * sourceWidth,
                        ny * sourceHeight,
                        nw * sourceWidth,
                        nh * sourceHeight,
                    ],
                    cocoClass: "region",
                    cocoScore: 0.75,
                });
            }
        }

        const rawDetections = [];
        for (const cand of candidates) {
            const [bx, by, bw, bh] = cand.bbox;
            const x = Math.max(0, bx);
            const y = Math.max(0, by);
            const w = Math.max(8, Math.min(sourceWidth - x, bw));
            const h = Math.max(8, Math.min(sourceHeight - y, bh));

            state.patchCtx.clearRect(0, 0, MODEL_PATCH_SIZE, MODEL_PATCH_SIZE);
            state.patchCtx.drawImage(
                sourceEl,
                x,
                y,
                w,
                h,
                0,
                0,
                MODEL_PATCH_SIZE,
                MODEL_PATCH_SIZE
            );
            const imgData = state.patchCtx.getImageData(0, 0, MODEL_PATCH_SIZE, MODEL_PATCH_SIZE);
            const feats = extractPatchFeatures(imgData.data);
            const cls = classifyFeatures(feats, state.model);

            if (cls.label === "background" || cls.backgroundConfidence > 0.48) {
                continue;
            }

            const centerX = (x + w / 2) / sourceWidth;
            const centerY = (y + h / 2) / sourceHeight;
            const lane = getLaneFromNormalizedCenter(centerX, centerY);

            if (
                cls.label === "ambulance" &&
                cls.ambulanceConfidence >= 0.72 &&
                cls.ambulanceConfidence - cls.otherVehicleConfidence >= 0.25
            ) {
                rawDetections.push({
                    label: "ambulance",
                    confidence: cls.ambulanceConfidence,
                    lane,
                    bbox: [x, y, w, h],
                });
            } else if (cand.cocoClass !== "region" || cls.otherVehicleConfidence >= 0.55) {
                rawDetections.push({
                    label: "other_vehicle",
                    confidence:
                        cand.cocoClass !== "region"
                            ? Math.max(cls.otherVehicleConfidence, cand.cocoScore)
                            : cls.otherVehicleConfidence,
                    lane,
                    bbox: [x, y, w, h],
                });
            }
        }

        const finalDetections = applyNms(rawDetections, 0.45);
        const vehicleCountsByLane = { North: 0, South: 0, East: 0, West: 0 };
        let bestAmbulance = null;
        const perLaneBest = {};

        for (const d of finalDetections) {
            vehicleCountsByLane[d.lane] += 1;
            if (d.label === "ambulance") {
                if (!bestAmbulance || d.confidence > bestAmbulance.confidence) {
                    bestAmbulance = d;
                }
                if (!perLaneBest[d.lane] || d.confidence > perLaneBest[d.lane].confidence) {
                    perLaneBest[d.lane] = d;
                }
            }
        }

        const detectedAmbulances = Object.values(perLaneBest).map((d) => {
            const nx = Math.max(0, Math.min(1, d.bbox[0] / sourceWidth));
            const ny = Math.max(0, Math.min(1, d.bbox[1] / sourceHeight));
            const nw = Math.max(0.01, Math.min(1, d.bbox[2] / sourceWidth));
            const nh = Math.max(0.01, Math.min(1, d.bbox[3] / sourceHeight));
            return {
                lane: d.lane,
                confidence: Number(d.confidence.toFixed(3)),
                normalizedBbox: [nx, ny, nw, nh],
                bboxAreaRatio: Number((nw * nh).toFixed(4)),
            };
        });

        const bestNorm = bestAmbulance
            ? [
                  bestAmbulance.bbox[0] / sourceWidth,
                  bestAmbulance.bbox[1] / sourceHeight,
                  bestAmbulance.bbox[2] / sourceWidth,
                  bestAmbulance.bbox[3] / sourceHeight,
              ]
            : null;

        return {
            detections: finalDetections,
            detectedAmbulances,
            vehicleCountsByLane,
            ambulanceDetected: bestAmbulance !== null,
            lane: bestAmbulance ? bestAmbulance.lane : null,
            confidence: bestAmbulance ? Number(bestAmbulance.confidence.toFixed(3)) : 0,
            normalizedBbox: bestNorm,
            bboxAreaRatio: bestNorm ? Number((bestNorm[2] * bestNorm[3]).toFixed(4)) : null,
        };
    }

    async function runCameraFrameLoop() {
        const video = document.getElementById("cameraFeed");
        const overlay = document.getElementById("cameraOverlay");
        if (!video || !overlay || !state.videoStream || video.readyState < 2) return;

        const w = video.videoWidth || 640;
        const h = video.videoHeight || 480;
        if (overlay.width !== w || overlay.height !== h) {
            overlay.width = w;
            overlay.height = h;
        }

        try {
            const report = await analyzeSourceFrame(video, w, h);
            const ctx = overlay.getContext("2d");
            if (ctx) drawDetections(ctx, w, h, report.detections);

            const ambList = Array.isArray(report.detectedAmbulances)
                ? report.detectedAmbulances
                : [];
            if (ambList.length > 1) {
                const summary = ambList
                    .map((a) => `${a.lane} (${(a.confidence * 100).toFixed(0)}%)`)
                    .join(", ");
                setElText(
                    "cameraDetectionReadout",
                    `${ambList.length} AMBULANCES DETECTED — ${summary}`
                );
            } else {
                setElText(
                    "cameraDetectionReadout",
                    report.ambulanceDetected
                        ? `AMBULANCE DETECTED (${(report.confidence * 100).toFixed(1)}%) — Approach Lane: ${report.lane}`
                        : `Monitoring (${report.detections.length} vehicle${report.detections.length === 1 ? "" : "s"} in view, no ambulance)`
                );
            }

            await fetch("/api/detection/vision", {
                method: "POST",
                credentials: "same-origin",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    cameraConnected: true,
                    ambulanceDetected: report.ambulanceDetected,
                    lane: report.lane,
                    confidence: report.confidence,
                    normalizedBbox: report.normalizedBbox,
                    bboxAreaRatio: report.bboxAreaRatio,
                    detectedAmbulances: ambList,
                    vehicleCountsByLane: report.vehicleCountsByLane,
                    timestamp: Date.now(),
                }),
            });
            if (typeof window.updateDashboard === "function") {
                window.updateDashboard();
            }
        } catch (err) {
            console.error("Vision frame error:", err);
        }
    }

    async function startCamera() {
        showSensorError("cameraErrorBanner", "");
        state.staticTestActive = false;

        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
            const msg = "Camera API (getUserMedia) is not supported in this browser context.";
            showSensorError("cameraErrorBanner", msg);
            await reportSensorStatus({ cameraConnected: false, cameraError: msg });
            return;
        }

        try {
            await ensureModelsLoaded();
            const stream = await navigator.mediaDevices.getUserMedia({
                video: { width: { ideal: 640 }, height: { ideal: 480 }, facingMode: "environment" },
                audio: false,
            });
            state.videoStream = stream;
            const video = document.getElementById("cameraFeed");
            if (video) {
                video.srcObject = stream;
                video.style.display = "block";
                await video.play();
            }
            const testImg = document.getElementById("testSamplePreview");
            if (testImg) testImg.style.display = "none";

            setElText("cameraBtnLabel", "Camera Active");
            await reportSensorStatus({ cameraConnected: true, cameraError: null });

            if (state.visionTimer) clearInterval(state.visionTimer);
            state.visionTimer = setInterval(runCameraFrameLoop, 280);
            runCameraFrameLoop();
        } catch (err) {
            let message = "Camera access failed.";
            if (err && err.name === "NotAllowedError") {
                message = "Camera permission denied. Allow webcam access in your browser settings.";
            } else if (err && err.name === "NotFoundError") {
                message = "No camera device found. Connect a webcam or use a validation test frame.";
            } else if (err && err.name === "NotReadableError") {
                message = "Camera is currently in use by another application.";
            } else if (err && err.message) {
                message = `Camera error: ${err.message}`;
            }
            showSensorError("cameraErrorBanner", message);
            await reportSensorStatus({ cameraConnected: false, cameraError: message });
        }
    }

    async function stopCamera() {
        if (state.visionTimer) {
            clearInterval(state.visionTimer);
            state.visionTimer = null;
        }
        if (state.videoStream) {
            state.videoStream.getTracks().forEach((t) => t.stop());
            state.videoStream = null;
        }
        const video = document.getElementById("cameraFeed");
        if (video) {
            video.srcObject = null;
        }
        const overlay = document.getElementById("cameraOverlay");
        if (overlay) {
            const ctx = overlay.getContext("2d");
            if (ctx) ctx.clearRect(0, 0, overlay.width, overlay.height);
        }
        setElText("cameraDetectionReadout", "Camera stopped.");
        await reportSensorStatus({ cameraConnected: false, cameraError: null });
        if (typeof window.updateDashboard === "function") window.updateDashboard();
    }

    function drawAudioSpectrum(freqDb, sampleRate, fftSize, result) {
        const canvas = document.getElementById("audioSpectrumCanvas");
        if (!canvas) return;
        const ctx = canvas.getContext("2d");
        if (!ctx) return;

        const w = canvas.width;
        const h = canvas.height;
        ctx.clearRect(0, 0, w, h);

        const maxDisplayHz = 3000;
        const binHz = sampleRate / fftSize;
        const maxBin = Math.min(freqDb.length - 1, Math.ceil(maxDisplayHz / binHz));

        // Highlight siren band [520 Hz - 1900 Hz]
        const xSirenStart = (520 / maxDisplayHz) * w;
        const xSirenEnd = (1900 / maxDisplayHz) * w;
        ctx.fillStyle = result.sirenDetected
            ? "rgba(239, 68, 68, 0.18)"
            : "rgba(56, 189, 248, 0.08)";
        ctx.fillRect(xSirenStart, 0, xSirenEnd - xSirenStart, h);

        ctx.strokeStyle = result.sirenDetected ? "#ef4444" : "#38bdf8";
        ctx.lineWidth = 2;
        ctx.beginPath();

        for (let i = 1; i <= maxBin; i++) {
            const hz = i * binHz;
            const x = (hz / maxDisplayHz) * w;
            const db = Number.isFinite(freqDb[i]) ? Math.max(-100, Math.min(-10, freqDb[i])) : -100;
            const norm = (db + 100) / 90;
            const y = h - norm * (h - 24) - 8;
            if (i === 1) ctx.moveTo(x, y);
            else ctx.lineTo(x, y);
        }
        ctx.stroke();

        ctx.fillStyle = "#94a3b8";
        ctx.font = "11px Inter, sans-serif";
        ctx.textAlign = "left";
        ctx.fillText("60Hz", 4, h - 4);
        ctx.fillText("520Hz (Siren Band)", xSirenStart + 4, 14);
        ctx.textAlign = "right";
        ctx.fillText("3000Hz", w - 4, h - 4);
    }

    function computeStereoLocalizedLane(audioCtx, leftAnalyser, rightAnalyser) {
        if (!audioCtx || !leftAnalyser || !rightAnalyser) return null;
        const binHz = audioCtx.sampleRate / leftAnalyser.fftSize;
        const minBin = Math.max(1, Math.floor(520 / binHz));
        const maxBin = Math.min(leftAnalyser.frequencyBinCount - 1, Math.ceil(1900 / binHz));

        const leftDbArr = new Float32Array(leftAnalyser.frequencyBinCount);
        const rightDbArr = new Float32Array(rightAnalyser.frequencyBinCount);
        leftAnalyser.getFloatFrequencyData(leftDbArr);
        rightAnalyser.getFloatFrequencyData(rightDbArr);

        let leftPower = 0;
        let rightPower = 0;
        for (let k = minBin; k <= maxBin; k++) {
            const ldb = Number.isFinite(leftDbArr[k]) ? leftDbArr[k] : -120;
            const rdb = Number.isFinite(rightDbArr[k]) ? rightDbArr[k] : -120;
            leftPower += Math.pow(10, ldb / 10);
            rightPower += Math.pow(10, rdb / 10);
        }

        const leftDb = 10 * Math.log10(Math.max(1e-12, leftPower));
        const rightDb = 10 * Math.log10(Math.max(1e-12, rightPower));
        const diff = leftDb - rightDb;

        if (diff >= 4.0) return "West";
        if (diff <= -4.0) return "East";
        return null;
    }

    function runAudioLoop() {
        if (!state.analyser || !state.audioCtx) return;
        const fftSize = state.analyser.fftSize;
        const freqDb = new Float32Array(state.analyser.frequencyBinCount);
        state.analyser.getFloatFrequencyData(freqDb);

        const now = Date.now();
        const result = state.sirenEngine.processSpectrumDb(
            freqDb,
            state.audioCtx.sampleRate,
            fftSize,
            now
        );

        const localizedLane = result.sirenDetected
            ? computeStereoLocalizedLane(state.audioCtx, state.leftAnalyser, state.rightAnalyser)
            : null;

        drawAudioSpectrum(freqDb, state.audioCtx.sampleRate, fftSize, result);
        setElText(
            "audioDetectionReadout",
            result.sirenDetected
                ? `SIREN CONFIRMED (${result.pattern}, ${(result.confidence * 100).toFixed(0)}%, ${result.dominantFreqHz} Hz — ${localizedLane ? "Direction: " + localizedLane : "Unlocalized Audio"})`
                : `Listening: ${result.pattern} (Peak ${result.dominantFreqHz} Hz, Prominence ${result.tonalProminenceDb} dB)`
        );

        const stateChanged =
            result.sirenDetected !== state.lastSentSirenState ||
            localizedLane !== state.lastSentLocalizedLane;
        if (stateChanged || now - state.lastAudioSentAt >= 350) {
            state.lastAudioSentAt = now;
            state.lastSentSirenState = result.sirenDetected;
            state.lastSentLocalizedLane = localizedLane;
            fetch("/api/detection/audio", {
                method: "POST",
                credentials: "same-origin",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    microphoneConnected: true,
                    sirenDetected: result.sirenDetected,
                    confidence: result.confidence,
                    pattern: result.pattern,
                    dominantFreqHz: result.dominantFreqHz,
                    noiseFloorDb: result.noiseFloorDb,
                    localizedLane: localizedLane,
                    timestamp: now,
                }),
            })
                .then(() => {
                    if (stateChanged && typeof window.updateDashboard === "function") {
                        window.updateDashboard();
                    }
                })
                .catch(() => {});
        }
    }

    async function startMicrophone() {
        showSensorError("micErrorBanner", "");
        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
            const msg = "Microphone API (getUserMedia) is not supported in this browser context.";
            showSensorError("micErrorBanner", msg);
            await reportSensorStatus({ microphoneConnected: false, microphoneError: msg });
            return;
        }

        try {
            let stream;
            try {
                stream = await navigator.mediaDevices.getUserMedia({
                    audio: {
                        echoCancellation: false,
                        noiseSuppression: false,
                        autoGainControl: false,
                        channelCount: { ideal: 2 },
                    },
                    video: false,
                });
            } catch {
                stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
            }

            state.audioStream = stream;
            const AudioCtx = window.AudioContext || window.webkitAudioContext;
            state.audioCtx = new AudioCtx();
            if (state.audioCtx.state === "suspended") {
                await state.audioCtx.resume();
            }

            const source = state.audioCtx.createMediaStreamSource(stream);
            state.analyser = state.audioCtx.createAnalyser();
            state.analyser.fftSize = 4096;
            state.analyser.smoothingTimeConstant = 0.25;
            source.connect(state.analyser);

            const trackSettings = stream.getAudioTracks()[0]?.getSettings?.() || {};
            const channelCount = trackSettings.channelCount || source.channelCount || 1;
            if (channelCount >= 2) {
                state.channelSplitter = state.audioCtx.createChannelSplitter(2);
                state.leftAnalyser = state.audioCtx.createAnalyser();
                state.rightAnalyser = state.audioCtx.createAnalyser();
                state.leftAnalyser.fftSize = 4096;
                state.rightAnalyser.fftSize = 4096;
                state.leftAnalyser.smoothingTimeConstant = 0.25;
                state.rightAnalyser.smoothingTimeConstant = 0.25;
                source.connect(state.channelSplitter);
                state.channelSplitter.connect(state.leftAnalyser, 0);
                state.channelSplitter.connect(state.rightAnalyser, 1);
            } else {
                state.channelSplitter = null;
                state.leftAnalyser = null;
                state.rightAnalyser = null;
            }

            state.sirenEngine.reset();
            await reportSensorStatus({ microphoneConnected: true, microphoneError: null });

            if (state.audioTimer) clearInterval(state.audioTimer);
            state.audioTimer = setInterval(runAudioLoop, 50);
            runAudioLoop();
        } catch (err) {
            let message = "Microphone access failed.";
            if (err && err.name === "NotAllowedError") {
                message = "Microphone permission denied. Allow microphone access in your browser settings.";
            } else if (err && err.name === "NotFoundError") {
                message = "No microphone device detected. Connect a microphone to enable siren detection.";
            } else if (err && err.name === "NotReadableError") {
                message = "Microphone is busy or blocked by another application.";
            } else if (err && err.message) {
                message = `Microphone error: ${err.message}`;
            }
            showSensorError("micErrorBanner", message);
            await reportSensorStatus({ microphoneConnected: false, microphoneError: message });
        }
    }

    async function stopMicrophone() {
        if (state.audioTimer) {
            clearInterval(state.audioTimer);
            state.audioTimer = null;
        }
        if (state.audioStream) {
            state.audioStream.getTracks().forEach((t) => t.stop());
            state.audioStream = null;
        }
        if (state.audioCtx) {
            await state.audioCtx.close().catch(() => {});
            state.audioCtx = null;
        }
        state.analyser = null;
        state.channelSplitter = null;
        state.leftAnalyser = null;
        state.rightAnalyser = null;
        state.lastSentSirenState = false;
        state.lastSentLocalizedLane = null;
        state.sirenEngine.reset();
        setElText("audioDetectionReadout", "Microphone stopped.");
        await reportSensorStatus({ microphoneConnected: false, microphoneError: null });
        if (typeof window.updateDashboard === "function") window.updateDashboard();
    }

    async function reportSensorStatus(payload) {
        try {
            await fetch("/api/detection/sensors", {
                method: "POST",
                credentials: "same-origin",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(payload),
            });
            if (typeof window.updateDashboard === "function") {
                window.updateDashboard();
            }
        } catch {
            // ignore transient network errors
        }
    }

    async function startDualDetection() {
        await Promise.all([startCamera(), startMicrophone()]);
    }

    async function stopDualDetection() {
        await Promise.all([stopCamera(), stopMicrophone()]);
    }

    async function testValidationSample() {
        const select = document.getElementById("validationSampleSelect");
        if (!select || !select.value) return;
        showSensorError("cameraErrorBanner", "");

        try {
            const sampleName = select.value;
            const res = await fetch("/api/vision/detect-image", {
                method: "POST",
                credentials: "same-origin",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ sampleName }),
            });
            const report = await res.json();
            if (!res.ok) {
                showSensorError("cameraErrorBanner", report.error || "Sample detection failed.");
                return;
            }

            const preview = document.getElementById("testSamplePreview");
            const video = document.getElementById("cameraFeed");
            const overlay = document.getElementById("cameraOverlay");

            if (video && !state.videoStream) video.style.display = "none";
            if (preview) {
                preview.onload = () => {
                    if (overlay) {
                        overlay.width = report.width || preview.naturalWidth || 640;
                        overlay.height = report.height || preview.naturalHeight || 480;
                        const ctx = overlay.getContext("2d");
                        if (ctx) drawDetections(ctx, overlay.width, overlay.height, report.detections || []);
                    }
                };
                preview.src = "/api/vision/sample/" + encodeURIComponent(sampleName);
                preview.style.display = "block";
            }

            setElText(
                "cameraDetectionReadout",
                report.ambulanceDetected
                    ? `Validation Test [${sampleName}]: AMBULANCE (${(report.confidence * 100).toFixed(1)}%) — Lane: ${report.lane}`
                    : `Validation Test [${sampleName}]: No ambulance detected (${(report.detections || []).length} other vehicle(s))`
            );
        } catch (err) {
            showSensorError("cameraErrorBanner", "Failed to run validation frame inference.");
        }
    }

    async function loadValidationSamples() {
        const select = document.getElementById("validationSampleSelect");
        if (!select) return;
        try {
            const res = await fetch("/api/vision/samples", { credentials: "same-origin" });
            if (!res.ok) return;
            const data = await res.json();
            const samples = Array.isArray(data.samples) ? data.samples : [];
            select.innerHTML = "";
            samples.forEach((name) => {
                const opt = document.createElement("option");
                opt.value = name;
                opt.textContent = name;
                select.appendChild(opt);
            });
        } catch {
            // ignore
        }
    }

    async function saveDualConfig() {
        const windowInput = document.getElementById("cfgVerificationWindowSec");
        const clearInput = document.getElementById("cfgClearancePeriodSec");
        const tieSelect = document.getElementById("cfgTieBreakerRule");
        const transitionInput = document.getElementById("cfgTransitionSec");
        if (!windowInput || !clearInput) return;

        const verificationWindowMs = Math.round(Number(windowInput.value || 8) * 1000);
        const clearanceDurationMs = Math.round(Number(clearInput.value || 5) * 1000);
        const transitionAllRedMs = transitionInput
            ? Math.round(Number(transitionInput.value || 1.5) * 1000)
            : undefined;
        const tieBreakerRule = tieSelect ? tieSelect.value : undefined;

        const res = await fetch("/api/detection/config", {
            method: "POST",
            credentials: "same-origin",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                verificationWindowMs,
                clearanceDurationMs,
                transitionAllRedMs,
                tieBreakerRule,
            }),
        });
        if (res.ok) {
            setElText(
                "configSaveMessage",
                `Priority & timing updated: ${clearanceDurationMs / 1000}s clearance, ${((transitionAllRedMs ?? 1500) / 1000).toFixed(1)}s all-red transition, tie-breaker ${tieBreakerRule || "DETECTION_ORDER"}.`
            );
            if (typeof window.updateDashboard === "function") window.updateDashboard();
        }
    }

    function mountAiSensorHub() {
        const mount = document.getElementById("aiSensorHubMount");
        if (!mount) return;

        mount.innerHTML = `
        <section class="section">
            <div class="section-heading">
                <div>
                    <span class="eyebrow">REAL-TIME DUAL AI DETECTION</span>
                    <h2>Live Webcam &amp; Microphone Sensor Fusion</h2>
                </div>
                <div class="section-actions">
                    <span class="control-badge" id="visionEngineBadge">YOLO-DATASET MODEL</span>
                    <button type="button" class="start-button" id="btnStartDual">
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><polygon points="6 4 20 12 6 20 6 4"/></svg>
                        START DUAL AI
                    </button>
                    <button type="button" class="stop-button" id="btnStopDual">
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="5" y="5" width="14" height="14" rx="2"/></svg>
                        STOP ALL
                    </button>
                </div>
            </div>

            <div class="sensor-grid">
                <div class="sensor-panel">
                    <div class="sensor-panel-header">
                        <h3>
                            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M23 7l-7 5 7 5V7z"/><rect x="1" y="5" width="15" height="14" rx="2" ry="2"/></svg>
                            Camera Vision (Ambulance &amp; Lane)
                        </h3>
                        <div class="sensor-btn-row">
                            <button type="button" class="start-button" id="btnStartCam">Start Camera</button>
                            <button type="button" class="stop-button" id="btnStopCam">Stop</button>
                        </div>
                    </div>

                    <div id="cameraErrorBanner" class="status-banner"></div>

                    <div class="camera-stage">
                        <video id="cameraFeed" autoplay playsinline muted></video>
                        <img id="testSamplePreview" alt="Validation frame preview" style="display:none;" />
                        <canvas id="cameraOverlay" width="640" height="480"></canvas>
                    </div>

                    <div class="emergency-message">
                        <span class="status-dot"></span>
                        <p id="cameraDetectionReadout">Camera idle. Click Start Camera for live webcam detection.</p>
                    </div>

                    <div class="sample-test-row">
                        <select id="validationSampleSelect" aria-label="Validation test image"></select>
                        <button type="button" class="download-button" id="btnTestSample">Test Dataset Frame</button>
                    </div>
                </div>

                <div class="sensor-panel">
                    <div class="sensor-panel-header">
                        <h3>
                            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" y1="19" x2="12" y2="23"/><line x1="8" y1="23" x2="16" y2="23"/></svg>
                            Microphone Audio (Siren FFT)
                        </h3>
                        <div class="sensor-btn-row">
                            <button type="button" class="start-button" id="btnStartMic">Start Microphone</button>
                            <button type="button" class="stop-button" id="btnStopMic">Stop</button>
                        </div>
                    </div>

                    <div id="micErrorBanner" class="status-banner"></div>

                    <div class="audio-stage">
                        <canvas id="audioSpectrumCanvas" width="560" height="220"></canvas>
                    </div>

                    <div class="emergency-message">
                        <span class="status-dot"></span>
                        <p id="audioDetectionReadout">Microphone idle. Click Start Microphone for live siren detection.</p>
                    </div>

                    <div class="config-row">
                        <div class="config-field">
                            <label for="cfgVerificationWindowSec">CONFIRM WINDOW (s)</label>
                            <input id="cfgVerificationWindowSec" type="number" min="2" max="30" value="8" />
                        </div>
                        <div class="config-field">
                            <label for="cfgClearancePeriodSec">CLEARANCE DELAY (s)</label>
                            <input id="cfgClearancePeriodSec" type="number" min="2" max="30" value="5" />
                        </div>
                        <div class="config-field">
                            <label for="cfgTransitionSec">SAFE TRANSITION (s)</label>
                            <input id="cfgTransitionSec" type="number" min="0" max="10" step="0.5" value="1.5" />
                        </div>
                        <div class="config-field">
                            <label for="cfgTieBreakerRule">TIE-BREAKER RULE</label>
                            <select id="cfgTieBreakerRule">
                                <option value="DETECTION_ORDER">First Detected (FIFO)</option>
                                <option value="DIRECTION_ORDER">Direction Order (N-S-E-W)</option>
                                <option value="HIGHEST_CONFIDENCE">Highest Confidence</option>
                                <option value="LANE_DENSITY">Highest Traffic Density</option>
                            </select>
                        </div>
                        <button type="button" class="download-button" id="btnSaveDualConfig">Apply Config</button>
                    </div>
                    <p id="configSaveMessage" class="config-hint">Prioritizes earliest ETA (with configurable tie-breaker), tracks each ambulance's 5s clearance independently, and enforces ALL-RED safe transitions.</p>
                </div>
            </div>
        </section>`;

        document.getElementById("btnStartDual")?.addEventListener("click", startDualDetection);
        document.getElementById("btnStopDual")?.addEventListener("click", stopDualDetection);
        document.getElementById("btnStartCam")?.addEventListener("click", startCamera);
        document.getElementById("btnStopCam")?.addEventListener("click", stopCamera);
        document.getElementById("btnStartMic")?.addEventListener("click", startMicrophone);
        document.getElementById("btnStopMic")?.addEventListener("click", stopMicrophone);
        document.getElementById("btnTestSample")?.addEventListener("click", testValidationSample);
        document.getElementById("btnSaveDualConfig")?.addEventListener("click", saveDualConfig);

        loadValidationSamples();
    }

    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", mountAiSensorHub);
    } else {
        mountAiSensorHub();
    }

    window.SirenSyncSensors = {
        startCamera,
        stopCamera,
        startMicrophone,
        stopMicrophone,
        startDualDetection,
        stopDualDetection,
    };
})();
