export interface EtaObservationInput {
  explicitEtaSec?: number | null;
  normalizedBbox?: [number, number, number, number] | null;
  bboxAreaRatio?: number | null;
  prevAreaRatio?: number | null;
  dtMs?: number | null;
}

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

/**
 * Computes a deterministic estimated arrival time (in seconds) when
 * sufficient camera bounding-box geometry or explicit distance/ETA info
 * is available. Returns `null` when camera geometry is insufficient.
 */
export function computeEmergencyEtaSeconds(
  input: EtaObservationInput
): { etaSec: number | null; areaRatio: number | null } {
  const bbox = input.normalizedBbox ?? null;
  let areaRatio: number | null =
    typeof input.bboxAreaRatio === "number" &&
    Number.isFinite(input.bboxAreaRatio) &&
    input.bboxAreaRatio > 0
      ? clamp(input.bboxAreaRatio, 0.0005, 1.0)
      : null;

  if (
    areaRatio === null &&
    bbox &&
    Number.isFinite(bbox[2]) &&
    Number.isFinite(bbox[3]) &&
    bbox[2] > 0 &&
    bbox[3] > 0
  ) {
    areaRatio = clamp(bbox[2] * bbox[3], 0.0005, 1.0);
  }

  if (
    typeof input.explicitEtaSec === "number" &&
    Number.isFinite(input.explicitEtaSec) &&
    input.explicitEtaSec >= 0
  ) {
    return {
      etaSec: Number(clamp(input.explicitEtaSec, 0.5, 60.0).toFixed(1)),
      areaRatio,
    };
  }

  if (areaRatio === null) {
    return { etaSec: null, areaRatio: null };
  }

  const distToCenter =
    bbox && Number.isFinite(bbox[0]) && Number.isFinite(bbox[1])
      ? Math.hypot(bbox[0] + bbox[2] / 2 - 0.5, bbox[1] + bbox[3] / 2 - 0.5)
      : 0.25;

  const apparentSize = Math.sqrt(areaRatio);
  const staticEta = clamp(
    (0.18 / apparentSize) * 8.0 * (0.75 + 0.5 * distToCenter),
    0.8,
    35.0
  );

  // If consecutive frames show steady expansion, blend pinhole optical expansion rate
  if (
    typeof input.prevAreaRatio === "number" &&
    Number.isFinite(input.prevAreaRatio) &&
    input.prevAreaRatio > 0 &&
    typeof input.dtMs === "number" &&
    Number.isFinite(input.dtMs) &&
    input.dtMs >= 80 &&
    input.dtMs <= 2500
  ) {
    const scaleRatio = apparentSize / Math.sqrt(input.prevAreaRatio);
    if (scaleRatio > 1.015) {
      const opticalTauSec = clamp(
        (input.dtMs / 1000) / (scaleRatio - 1),
        0.5,
        35.0
      );
      const blended = 0.65 * opticalTauSec + 0.35 * staticEta;
      return {
        etaSec: Number(clamp(blended, 0.5, 35.0).toFixed(1)),
        areaRatio,
      };
    }
  }

  return {
    etaSec: Number(staticEta.toFixed(1)),
    areaRatio,
  };
}
