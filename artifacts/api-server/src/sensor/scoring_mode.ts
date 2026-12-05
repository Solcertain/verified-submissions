import type { BehaviouralFeatures } from "../services/feature_extractor.js";
import { INSIGHTS_PROPERTIES } from "../services/trustedform_client.js";
import type { SensorFeatures } from "./features.js";
import type { ClaimedSensorSession } from "./store.js";

// Whether a lead is scored on our own sensor instead of the TrustedForm
// Insights properties we pay for. Set with the SENSOR_SCORING env var:
//
//   off      (default) Insights as before; the sensor is scored in shadow only.
//   partial  Device, IP/geo, page and certificate age come from the sensor; the
//            typing properties and bot_detected are still bought from Insights.
//   full     All behaviour comes from the sensor; no Insights properties are
//            bought. The certificate claim, consent verify and the consent text
//            scan are kept.
//
// Either sensor mode applies only to a lead whose sensor session is usable
// (see sensor_usable). Every other lead, including partner forms without the
// sensor, is claimed and scored on Insights exactly as in "off".

export type SensorScoringMode = "off" | "partial" | "full";
export type ScoringSource = "trustedform" | "sensor_partial" | "sensor_full";

export function sensor_scoring_mode(): SensorScoringMode {
  const v = (process.env["SENSOR_SCORING"] ?? "").trim().toLowerCase();
  return v === "partial" || v === "full" ? v : "off";
}

// The properties the sensor replaces in partial mode. form_input_wpm stays with
// form_input_kpm: synthetic_typing compares the two, so both must come from the
// same source.
const PARTIAL_FROM_SENSOR = new Set(["os", "approx_ip_geo", "page_url", "age_seconds"]);

export function insights_properties_for(source: ScoringSource): readonly string[] {
  if (source === "sensor_full") return [];
  if (source === "sensor_partial") return INSIGHTS_PROPERTIES.filter((p) => !PARTIAL_FROM_SENSOR.has(p));
  return INSIGHTS_PROPERTIES;
}

// A session the lead can be scored on: it exists, no other certificate claimed
// it first, the browser sent its submit-time report, and it saw at least one
// filled field. Anything less falls back to Insights.
export function sensor_usable(claimed: ClaimedSensorSession | null): claimed is ClaimedSensorSession {
  if (!claimed || claimed.reused || !claimed.session.final) return false;
  const s = claimed.session.features_json as SensorFeatures | null;
  return !!s && s.filled_fields > 0;
}

export function scoring_source(mode: SensorScoringMode, claimed: ClaimedSensorSession | null): ScoringSource {
  if (mode === "off" || !sensor_usable(claimed)) return "trustedform";
  return mode === "full" ? "sensor_full" : "sensor_partial";
}

// Partial mode: Insights typing and bot check, sensor device/IP/page/age.
export function with_sensor_environment(
  tf: BehaviouralFeatures,
  s: SensorFeatures,
  sensor_reported_at: Date,
  now: Date,
): BehaviouralFeatures {
  return {
    ...tf,
    domain: s.domain,
    page_url: s.page_url,
    is_mobile: s.is_mobile,
    browser_name: s.browser_name,
    os_name: s.os_name,
    ip: s.ip,
    geo_state: s.geo_state,
    geo_postal_code: s.geo_postal_code,
    geo_country_code: s.geo_country_code,
    age_seconds: Math.max(0, Math.round((now.getTime() - sensor_reported_at.getTime()) / 1000)),
    parse_notes: [...tf.parse_notes, "Device, IP, page and age from the first-party sensor"],
  };
}
