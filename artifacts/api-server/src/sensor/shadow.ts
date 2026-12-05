import type { BehaviouralFeatures } from "../services/feature_extractor.js";
import { score_authenticity, type ScoreOptions } from "../services/authenticity_scorer.js";
import { status_for } from "../services/verdict.js";
import { compare_with_trustedform, sensor_only_features, type SensorFeatures } from "./features.js";
import type { ClaimedSensorSession } from "./store.js";

// The side-by-side record stored in score_json.sensor on every lead that came
// with a sensor session. It never changes the lead's verdict: it is how the
// shadow period measures whether the sensor can replace TrustedForm Insights.

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Lead Prosper forwards the hidden form field as vs_sensor_id. An unfilled
// placeholder ("{{vs_sensor_id}}") or anything not shaped like an id is ignored.
export function read_sensor_id(payload: Record<string, unknown> | null | undefined): string | null {
  const v = payload?.["vs_sensor_id"];
  return typeof v === "string" && UUID_RE.test(v.trim()) ? v.trim().toLowerCase() : null;
}

export type SensorShadow =
  | { session_id: string; found: false }
  | {
      session_id: string;
      found: true;
      reused: boolean;
      reports: number;
      final: boolean;
      features: SensorFeatures;
      comparison: ReturnType<typeof compare_with_trustedform>;
      // The verdict the model would have reached on sensor data instead of Insights.
      sensor_only: {
        score: number;
        status: string;
        classification: string;
        risk_flags: string[];
        shadow_flags: string[];
      };
    };

export function build_sensor_shadow(
  session_id: string,
  claimed: ClaimedSensorSession | null,
  tf_features: BehaviouralFeatures,
  options: ScoreOptions,
  now: Date,
): SensorShadow {
  if (!claimed) return { session_id, found: false };
  const sensor = claimed.session.features_json as SensorFeatures;
  const result = score_authenticity(
    sensor_only_features(tf_features, sensor, claimed.session.reported_at, now),
    { ...options, sensor },
  );
  return {
    session_id,
    found: true,
    reused: claimed.reused,
    reports: claimed.session.reports,
    final: claimed.session.final,
    features: sensor,
    comparison: compare_with_trustedform(tf_features, sensor),
    sensor_only: {
      score: result.score,
      status: status_for(result),
      classification: result.classification,
      risk_flags: result.risk_flags,
      shadow_flags: result.shadow_findings.map((f) => f.flag).filter((f): f is string => !!f),
    },
  };
}
