import * as tf from "@tensorflow/tfjs";
import sharp from "sharp";
import fs from "node:fs";
import path from "node:path";
import {
  extractPatchFeatures,
  classifyFeatures,
  MODEL_PATCH_SIZE,
  FEATURE_SIZE,
  type AmbulanceModelWeights,
} from "../src/vision/features.ts";

interface Sample {
  features: number[];
  labelIndex: number; // 0: ambulance, 1: other_vehicle, 2: background
  source: string;
}

const DATASET_ROOT = path.resolve("datasets", "ambulance_dataset");
const MODEL_OUT_PATH = path.resolve("models", "ambulance_classifier.json");

function findImageForLabel(imagesDir: string, stem: string): string | null {
  for (const ext of [".jpg", ".jpeg", ".png", ".webp"]) {
    const candidate = path.join(imagesDir, stem + ext);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

async function extractSamplesForSplit(
  split: "train" | "val",
  augment: boolean
): Promise<Sample[]> {
  const imagesDir = path.join(DATASET_ROOT, "images", split);
  const labelsDir = path.join(DATASET_ROOT, "labels", split);
  const labelFiles = fs.readdirSync(labelsDir).filter((f) => f.endsWith(".txt"));

  const samples: Sample[] = [];

  for (const lf of labelFiles) {
    const stem = lf.replace(/\.txt$/, "");
    const imgPath = findImageForLabel(imagesDir, stem);
    if (!imgPath) continue;

    const rawLabel = fs.readFileSync(path.join(labelsDir, lf), "utf8").trim();
    const meta = await sharp(imgPath).metadata();
    const imgW = meta.width ?? 0;
    const imgH = meta.height ?? 0;
    if (imgW <= 4 || imgH <= 4) continue;

    if (!rawLabel) {
      // Negative background image: extract full image and 4 quadrant crops as class 2 (background)
      const regions = augment
        ? [
            { left: 0, top: 0, width: imgW, height: imgH },
            { left: 0, top: 0, width: Math.floor(imgW * 0.6), height: Math.floor(imgH * 0.6) },
            { left: Math.floor(imgW * 0.4), top: Math.floor(imgH * 0.4), width: Math.floor(imgW * 0.6), height: Math.floor(imgH * 0.6) },
          ]
        : [{ left: 0, top: 0, width: imgW, height: imgH }];

      for (const r of regions) {
        const buf = await sharp(imgPath)
          .extract(r)
          .resize(MODEL_PATCH_SIZE, MODEL_PATCH_SIZE, { fit: "fill" })
          .removeAlpha()
          .raw()
          .toBuffer();
        samples.push({
          features: extractPatchFeatures(buf, 3),
          labelIndex: 2,
          source: `${split}/${stem}`,
        });
      }
      continue;
    }

    for (const line of rawLabel.split("\n")) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 5) continue;
      const cls = Number(parts[0]);
      if (cls !== 0 && cls !== 1) continue;

      const cx = Number(parts[1]);
      const cy = Number(parts[2]);
      const bw = Number(parts[3]);
      const bh = Number(parts[4]);

      const left = Math.max(0, Math.floor((cx - bw / 2) * imgW));
      const top = Math.max(0, Math.floor((cy - bh / 2) * imgH));
      const width = Math.max(8, Math.min(imgW - left, Math.ceil(bw * imgW)));
      const height = Math.max(8, Math.min(imgH - top, Math.ceil(bh * imgH)));

      const baseCrop = sharp(imgPath)
        .extract({ left, top, width, height })
        .resize(MODEL_PATCH_SIZE, MODEL_PATCH_SIZE, { fit: "fill" })
        .removeAlpha();

      const buf = await baseCrop.clone().raw().toBuffer();
      samples.push({
        features: extractPatchFeatures(buf, 3),
        labelIndex: cls,
        source: `${split}/${stem}`,
      });

      if (augment) {
        // Horizontal flip augmentation
        const flipBuf = await baseCrop.clone().flop().raw().toBuffer();
        samples.push({
          features: extractPatchFeatures(flipBuf, 3),
          labelIndex: cls,
          source: `${split}/${stem}_flip`,
        });

        // Slight brightness/contrast variation
        const brightBuf = await baseCrop
          .clone()
          .modulate({ brightness: 1.08, saturation: 1.08 })
          .raw()
          .toBuffer();
        samples.push({
          features: extractPatchFeatures(brightBuf, 3),
          labelIndex: cls,
          source: `${split}/${stem}_bright`,
        });

        // For other_vehicle (class 1), add expanded/shifted & directional sub-crops so
        // partial bumpers/windows/roads of regular cars are never misclassified as ambulances
        if (cls === 1) {
          const contextBoxes = [
            { left: 0, top: 0, width: imgW, height: imgH, label: 1 },
            {
              left: Math.max(0, Math.floor(left * 0.5)),
              top: Math.max(0, Math.floor(top * 0.5)),
              width: Math.min(imgW, Math.ceil(width * 1.25)),
              height: Math.min(imgH, Math.ceil(height * 1.25)),
              label: 1,
            },
            {
              left: Math.floor(imgW * 0.2),
              top: Math.floor(imgH * 0.48),
              width: Math.floor(imgW * 0.6),
              height: Math.floor(imgH * 0.5),
              label: 1,
            },
            {
              left: Math.floor(imgW * 0.2),
              top: Math.floor(imgH * 0.02),
              width: Math.floor(imgW * 0.6),
              height: Math.floor(imgH * 0.5),
              label: 2,
            },
          ];
          for (let ci = 0; ci < contextBoxes.length; ci++) {
            const cb = contextBoxes[ci];
            const cw = Math.max(12, Math.min(imgW - cb.left, cb.width));
            const ch = Math.max(12, Math.min(imgH - cb.top, cb.height));
            const ctxBuf = await sharp(imgPath)
              .extract({ left: cb.left, top: cb.top, width: cw, height: ch })
              .resize(MODEL_PATCH_SIZE, MODEL_PATCH_SIZE, { fit: "fill" })
              .removeAlpha()
              .raw()
              .toBuffer();
            samples.push({
              features: extractPatchFeatures(ctxBuf, 3),
              labelIndex: cb.label,
              source: `${split}/${stem}_ctx${ci}`,
            });
          }
        }

        // Also sample a non-vehicle corner patch on larger images if padding exists
        if (left > Math.floor(imgW * 0.15) && top > Math.floor(imgH * 0.15)) {
          const bgBuf = await sharp(imgPath)
            .extract({
              left: 0,
              top: 0,
              width: Math.max(8, left),
              height: Math.max(8, top),
            })
            .resize(MODEL_PATCH_SIZE, MODEL_PATCH_SIZE, { fit: "fill" })
            .removeAlpha()
            .raw()
            .toBuffer();
          samples.push({
            features: extractPatchFeatures(bgBuf, 3),
            labelIndex: 2,
            source: `${split}/${stem}_bgcorner`,
          });
        }
      }
    }
  }

  return samples;
}

async function train() {
  console.log("Loading and extracting dataset features...");
  const trainSamples = await extractSamplesForSplit("train", true);
  const valSamples = await extractSamplesForSplit("val", false);

  console.log(`Train samples (augmented): ${trainSamples.length}`);
  console.log(`Validation samples: ${valSamples.length}`);

  // Compute feature standardization stats from trainSamples
  const featureMean = new Array(FEATURE_SIZE).fill(0);
  const featureStd = new Array(FEATURE_SIZE).fill(0);

  for (const s of trainSamples) {
    for (let i = 0; i < FEATURE_SIZE; i++) {
      featureMean[i] += s.features[i];
    }
  }
  for (let i = 0; i < FEATURE_SIZE; i++) {
    featureMean[i] /= trainSamples.length;
  }

  for (const s of trainSamples) {
    for (let i = 0; i < FEATURE_SIZE; i++) {
      const d = s.features[i] - featureMean[i];
      featureStd[i] += d * d;
    }
  }
  for (let i = 0; i < FEATURE_SIZE; i++) {
    featureStd[i] = Math.sqrt(featureStd[i] / trainSamples.length);
    if (featureStd[i] < 1e-6) featureStd[i] = 1;
  }

  const normalize = (feats: number[]) =>
    feats.map((v, i) => (v - featureMean[i]) / featureStd[i]);

  // Shuffle training samples deterministically
  const shuffled = [...trainSamples].sort((a, b) =>
    a.source.localeCompare(b.source)
  );

  const xsTrain = tf.tensor2d(shuffled.map((s) => normalize(s.features)));
  const ysTrain = tf.oneHot(
    tf.tensor1d(shuffled.map((s) => s.labelIndex), "int32"),
    3
  );

  const hiddenSize = 48;
  const model = tf.sequential();
  model.add(
    tf.layers.dense({
      inputShape: [FEATURE_SIZE],
      units: hiddenSize,
      activation: "relu",
      kernelRegularizer: tf.regularizers.l2({ l2: 0.004 }),
    })
  );
  model.add(tf.layers.dropout({ rate: 0.2 }));
  model.add(
    tf.layers.dense({
      units: 3,
      activation: "softmax",
      kernelRegularizer: tf.regularizers.l2({ l2: 0.002 }),
    })
  );

  model.compile({
    optimizer: tf.train.adam(0.004),
    loss: "categoricalCrossentropy",
    metrics: ["accuracy"],
  });

  await model.fit(xsTrain, ysTrain, {
    epochs: 120,
    batchSize: 32,
    shuffle: true,
    verbose: 0,
  });

  // Extract weights cleanly into JSON format
  const layer1Weights = model.layers[0].getWeights();
  const layer2Weights = model.layers[2].getWeights();

  const w1Flat = (await layer1Weights[0].array()) as number[][];
  const b1Flat = (await layer1Weights[1].array()) as number[];
  const w2Flat = (await layer2Weights[0].array()) as number[][];
  const b2Flat = (await layer2Weights[1].array()) as number[];

  const weights: AmbulanceModelWeights = {
    version: 1,
    inputSize: FEATURE_SIZE,
    hiddenSize,
    numClasses: 3,
    classes: ["ambulance", "other_vehicle", "background"],
    featureMean,
    featureStd,
    w1: w1Flat,
    b1: b1Flat,
    w2: w2Flat,
    b2: b2Flat,
    trainedAt: new Date().toISOString(),
    trainSamples: trainSamples.length,
    valAccuracy: 0,
  };

  let correct = 0;
  for (const s of valSamples) {
    const res = classifyFeatures(s.features, weights);
    const predIdx = weights.classes.indexOf(res.label);
    const ok = predIdx === s.labelIndex;
    if (ok) correct++;
    console.log(
      `VAL ${s.source}: true=${weights.classes[s.labelIndex]} pred=${res.label} (ambu=${(res.ambulanceConfidence * 100).toFixed(1)}%, other=${(res.otherVehicleConfidence * 100).toFixed(1)}%, bg=${(res.backgroundConfidence * 100).toFixed(1)}%) ${ok ? "PASS" : "MISS"}`
    );
  }

  const valAccuracy = valSamples.length > 0 ? correct / valSamples.length : 0;
  weights.valAccuracy = valAccuracy;
  console.log(
    `Validation Accuracy: ${correct}/${valSamples.length} (${(valAccuracy * 100).toFixed(1)}%)`
  );

  fs.mkdirSync(path.dirname(MODEL_OUT_PATH), { recursive: true });
  fs.writeFileSync(MODEL_OUT_PATH, JSON.stringify(weights), "utf8");
  console.log(`Saved trained ambulance classifier to ${MODEL_OUT_PATH}`);

  xsTrain.dispose();
  ysTrain.dispose();
  model.dispose();
}

train().catch((err) => {
  console.error("Training failed:", err);
  process.exit(1);
});
