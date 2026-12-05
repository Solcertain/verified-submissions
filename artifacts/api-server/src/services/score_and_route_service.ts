import {
  claim_certificate,
  is_valid_trustedform_url,
  normalize_certificate_url,
} from "./trustedform_client.js";
import { extract_features, type BehaviouralFeatures } from "./feature_extractor.js";
import {
  parse_trustedform_text,
  parse_trustedform_payload,
} from "./event_parser.js";
import { infer_field_roles, normalize_submission } from "./field_inference.js";
import { score_lead, type ScoreResult } from "./scoring_engine.js";
import { score_authenticity } from "./authenticity_scorer.js";
import { REPEAT_WINDOW_DAYS } from "../config/authenticity_rules.js";
import { to_score_result } from "./verdict.js";
import {
  route_lead,
  build_webhook_payload,
  type RoutingConfig,
  type RoutingResult,
} from "./routing_engine.js";
import { append_review_row } from "./google_sheets.js";
import { dispatch_outbound_webhook } from "./webhook_dispatcher.js";
import { is_certificate_reused, read_landing_page_url } from "./certificate_integrity.js";
import { read_lead_fields, storable_payload, type LeadFields } from "./lead_fields.js";
import {
  save_submission,
  get_submission_by_certificate,
  find_prior_submissions,
} from "./submission_store.js";
import type { CustomerContext } from "./customer_store.js";
import { record_usage } from "./usage.js";
import { certificate_id_from_url } from "./leadprosper_flat_fields.js";
import { logger } from "../lib/logger.js";
import { claim_sensor_session } from "../sensor/store.js";
import { build_sensor_shadow, read_sensor_id, type SensorShadow } from "../sensor/shadow.js";
import { sensor_only_features, type SensorFeatures } from "../sensor/features.js";
import {
  insights_properties_for,
  scoring_source,
  sensor_scoring_mode,
  with_sensor_environment,
  type ScoringSource,
} from "../sensor/scoring_mode.js";

// Flat snapshot of a normalized submission, used both in API responses and
// when persisting to the lead_submissions table.
export interface ParsedLeadPayload {
  certificate_id: string;
  certificate_created_at: string;
  submitted_at: string;
  consent_detected: boolean;
  lead_source: string;
  business_name: string;
  address_full: string;
  email: string;
  phone: string;
  first_name: string;
  last_name: string;
  employee_count: number | null;
  field_map: Record<string, string>;
  parse_notes: string[];
  status: "parsed" | "partial" | "error";
}

type SheetResult = Awaited<ReturnType<typeof append_review_row>> | null;
type WebhookResult = Awaited<ReturnType<typeof dispatch_outbound_webhook>> | null;

// Discriminated outcome so each caller (generic route, LeadProsper adapter)
// can render its own response shape from one shared pipeline.
export type ScoreAndRouteOutcome =
  | { kind: "invalid_url"; error: string }
  | {
      kind: "cached";
      certificate_url: string;
      stored_at: Date | null;
      analysis_id: string | null;
      parsed_lead: unknown;
      score: unknown;
      required_consent_terms: string[] | undefined;
      certificate_reused: boolean;
      landing_page_url: string | undefined;
      lead: LeadFields;
      prior_submissions?: { count: number; days_since_last: number };
    }
  | {
      kind: "claim_failed";
      certificate_url: string;
      status_code: number | null;
      error: string;
    }
  | {
      kind: "scored";
      certificate_url: string;
      claim_result: { ok: boolean; status_code: number | null };
      parsed_lead: ParsedLeadPayload;
      features: BehaviouralFeatures;
      required_consent_terms: string[] | undefined;
      certificate_reused: boolean;
      landing_page_url: string | undefined;
      lead: LeadFields;
      prior_submissions?: { count: number; days_since_last: number };
      score: ScoreResult;
      routing: RoutingResult;
      sheet_result: SheetResult;
      webhook_result: WebhookResult;
      analysis_id: string | null;
      // A new certificate for this customer, counted toward their bill.
      billable: boolean;
    };

export interface ScoreAndRouteInput {
  // Whose lead this is: scopes the cache, the stored row and the usage count.
  customer: CustomerContext;
  // The customer's own ActiveProspect key (Solcertain: ACTIVEPROSPECT_API_KEY).
  // Only needed on a cache miss.
  activeprospect_key: string | null;
  // The raw certificate URL (may be a full browser URL — it is normalized here).
  raw_url: string;
  // The original request body, persisted as-is for audit/evidence.
  raw_payload: Record<string, unknown>;
  // Skip the dedup cache lookup when true.
  force?: boolean;
  // Where the request came from (informational; reserved for future logging).
  source?: "generic" | "leadprosper" | "v1";
}

// Build routing config from env vars so it's easy to configure without code changes.
function get_routing_config(): RoutingConfig {
  return {
    crm_webhook_url: process.env["CRM_WEBHOOK_URL"] ?? undefined,
    notify_webhook_url: process.env["NOTIFY_WEBHOOK_URL"] ?? undefined,
    google_sheets_enabled: process.env["GOOGLE_SHEETS_ENABLED"] !== "false",
    outbound_webhook_enabled: process.env["OUTBOUND_WEBHOOK_ENABLED"] === "true",
  };
}

function get_outbound_webhook_config() {
  return {
    enabled: process.env["OUTBOUND_WEBHOOK_ENABLED"] === "true",
    url: process.env["OUTBOUND_WEBHOOK_URL"] ?? "",
    retry_attempts: 3,
    timeout_seconds: 5,
  };
}

function friendly_claim_error(status_code: number | null, error: string | null): string {
  if (status_code === 404) {
    return "Certificate not found. It may have expired, already been claimed, or the URL is invalid.";
  }
  if (status_code === 401) {
    return "TrustedForm API authentication failed. Check the ActiveProspect API key on this account.";
  }
  return `TrustedForm returned an error (HTTP ${status_code ?? "unknown"}): ${error ?? "no detail"}`;
}

// Core score-and-route pipeline, extracted so both POST /api/score-and-route and
// POST /api/leadprosper/pre-ping share the exact same logic (no internal HTTP call).
//
// Flow: validate → dedup cache → claim → parse → infer → normalize → score →
// route → optional sheets/webhook → persist.
export async function scoreAndRouteLead(
  input: ScoreAndRouteInput,
): Promise<ScoreAndRouteOutcome> {
  // Normalize: strip trailing paths like /assets/#certificate that browsers append.
  const certificate_url = normalize_certificate_url(input.raw_url);

  if (!is_valid_trustedform_url(certificate_url)) {
    return {
      kind: "invalid_url",
      error: "certificate_url must begin with https://cert.trustedform.com",
    };
  }

  // Parsed before the cache check so a cached rescore is judged against the same
  // campaign terms as a fresh claim. Comma-separated so it can be set from a Lead Prosper data-append body,
  // which carries flat string values.
  const consent_terms =
    typeof input.raw_payload?.["consent_terms"] === "string"
      ? (input.raw_payload["consent_terms"] as string)
          .split(",")
          .map((t) => t.trim())
          .filter(Boolean)
      : undefined;

  const landing_page_url = read_landing_page_url(input.raw_payload);
  const lead = read_lead_fields(input.raw_payload);

  // The same person on another certificate. Looked up for fresh and cached
  // requests alike, so a retry reports the same repeat finding.
  const prior_submissions = await find_prior_submissions(
    input.customer.id,
    certificate_url,
    lead.phone,
    lead.email,
    REPEAT_WINDOW_DAYS,
  );

  // Dedup cache — return a previously stored result unless forced.
  if (!input.force) {
    const existing = await get_submission_by_certificate(input.customer.id, certificate_url, undefined);
    if (existing) {
      return {
        kind: "cached",
        certificate_url,
        stored_at: existing.processed_at ?? null,
        analysis_id: existing.id ?? null,
        parsed_lead: existing.parsed_submission_json,
        score: existing.score_json,
        required_consent_terms: consent_terms,
        // A cache hit is either a retry of the same lead or the certificate
        // being presented for a different one; only the stored request can tell.
        certificate_reused: is_certificate_reused(
          existing.raw_payload_json as Record<string, unknown> | null,
          input.raw_payload,
        ),
        landing_page_url,
        lead,
        prior_submissions,
      };
    }
  }

  // Claim the certificate from TrustedForm.
  // advertiser_name is per-campaign and arrives in the request body, so the
  // consent one_to_one check is measured against the right company. Absent, the
  // claim omits it rather than defaulting to another campaign's advertiser.
  const advertiser_name =
    typeof input.raw_payload?.["advertiser_name"] === "string"
      ? (input.raw_payload["advertiser_name"] as string)
      : undefined;

  // Our own behaviour sensor, when the form carried it. Looked up before the
  // claim because, with SENSOR_SCORING on, a usable session means buying fewer
  // Insights properties (see sensor/scoring_mode.ts and docs/SENSOR.md). With it
  // off the sensor is scored side by side only.
  const sensor_id = read_sensor_id(input.raw_payload);
  const sensor_session = sensor_id ? await claim_sensor_session(sensor_id, certificate_url) : null;
  let source: ScoringSource = scoring_source(sensor_scoring_mode(), sensor_session);

  const claim_options = { advertiser_name, scan_terms: consent_terms };
  let claim_result = await claim_certificate(certificate_url, input.activeprospect_key, {
    ...claim_options,
    insights_properties: insights_properties_for(source),
  });
  // A 400 means TrustedForm refused the request shape and claimed nothing, so
  // asking again with the full set is safe and the lead is never lost to it.
  if (!claim_result.ok && claim_result.status_code === 400 && source !== "trustedform") {
    logger.warn({ source, url: certificate_url }, "reduced Insights claim refused; retrying with all properties");
    source = "trustedform";
    claim_result = await claim_certificate(certificate_url, input.activeprospect_key, claim_options);
  }

  if (!claim_result.ok) {
    return {
      kind: "claim_failed",
      certificate_url,
      status_code: claim_result.status_code,
      error: friendly_claim_error(claim_result.status_code, claim_result.error),
    };
  }

  // Behavioural features come straight off the v4 insights/verify response.
  // The legacy parse below still feeds the old scoring path; see
  // docs/TRUSTEDFORM_FEATURE_MAP.md for why that model cannot be fed by the API.
  const tf_features = extract_features(claim_result.data);
  const now = new Date();
  const sensor_features = sensor_session ? (sensor_session.session.features_json as SensorFeatures) : undefined;
  const features =
    source === "sensor_full" && sensor_session && sensor_features
      ? sensor_only_features(tf_features, sensor_features, sensor_session.session.reported_at, now)
      : source === "sensor_partial" && sensor_session && sensor_features
        ? with_sensor_environment(tf_features, sensor_features, sensor_session.session.reported_at, now)
        : tf_features;

  // Parse → infer → normalize → score.
  let parsed_lead;
  if (
    typeof claim_result.data["raw_text"] === "string" &&
    (claim_result.data["raw_text"] as string).length > 0
  ) {
    parsed_lead = parse_trustedform_text(claim_result.data["raw_text"] as string);
  } else {
    parsed_lead = parse_trustedform_payload(claim_result.data);
  }

  const inferred_fields = infer_field_roles(parsed_lead.field_map);
  const normalized = normalize_submission(parsed_lead, inferred_fields);
  // One model everywhere: routing, Sheets, webhooks, the stored status and the
  // Lead Prosper response all decide on the current authenticity model. The
  // legacy event-log score is still computed and stored, for comparison only.
  const legacy_score = score_lead(normalized);

  // The sensor's own checks stay in shadow whichever source scored the lead.
  const score_options = {
    required_consent_terms: consent_terms,
    landing_page_url,
    lead,
    prior_submissions,
    sensor: sensor_features,
  };
  const authenticity = score_authenticity(features, score_options);
  // The side-by-side record compares against what TrustedForm returned.
  const sensor_shadow: SensorShadow | undefined = sensor_id
    ? build_sensor_shadow(sensor_id, sensor_session, tf_features, score_options, now)
    : undefined;
  const score = to_score_result(authenticity, legacy_score.metrics);

  // Route. The Sheets review queue and the outbound webhook are Solcertain's
  // own operations; a customer's leads (and their personal data) never go there.
  const routing_config = input.customer.internal
    ? get_routing_config()
    : { google_sheets_enabled: false, outbound_webhook_enabled: false };
  const routing = route_lead(normalized, score, routing_config);

  // Google Sheets — only for review leads.
  let sheet_result: SheetResult = null;
  if (score.status === "review" && routing_config.google_sheets_enabled !== false) {
    sheet_result = await append_review_row(
      {
        score: score.value,
        status: score.status,
        confidence: score.confidence,
        first_name: normalized.first_name,
        last_name: normalized.last_name,
        email: normalized.email,
        phone: normalized.phone,
        address: normalized.address_full,
        business_name: normalized.business_name,
        risk_flags: score.risk_flags,
        explanations: score.explanations,
        certificate_id: normalized.certificate_id,
        certificate_url,
        lead_source: normalized.lead_source,
        employee_count: normalized.employee_count,
        consent_detected: normalized.consent_detected,
      },
      certificate_url,
    );
  }

  // Outbound webhook.
  const webhook_config = input.customer.internal
    ? get_outbound_webhook_config()
    : { ...get_outbound_webhook_config(), enabled: false };
  let webhook_result: WebhookResult = null;
  if (webhook_config.enabled) {
    const payload = build_webhook_payload(normalized, score, routing, certificate_url);
    webhook_result = await dispatch_outbound_webhook(payload, webhook_config);
  }

  const parsed_lead_payload: ParsedLeadPayload = {
    certificate_id: normalized.certificate_id,
    certificate_created_at: normalized.certificate_created_at,
    submitted_at: normalized.submitted_at,
    consent_detected: normalized.consent_detected,
    lead_source: normalized.lead_source,
    business_name: normalized.business_name,
    address_full: normalized.address_full,
    email: normalized.email,
    phone: normalized.phone,
    first_name: normalized.first_name,
    last_name: normalized.last_name,
    employee_count: normalized.employee_count,
    field_map: normalized.field_map,
    parse_notes: normalized.parse_notes,
    status: normalized.status,
  };

  // Persist. save_submission is itself non-blocking (it swallows DB errors and
  // returns null), so a storage outage never fails the synchronous response.
  const saved = await save_submission({
    customer_id: input.customer.id,
    certificate_url,
    certificate_id: normalized.certificate_id || undefined,
    // Names are read for scoring and not kept; see lead_fields.storable_payload.
    raw_payload_json: storable_payload(input.raw_payload),
    trustedform_raw_json: claim_result.data,
    parsed_submission_json: {
      legacy: parsed_lead_payload,
      features,
    } as unknown as Record<string, unknown>,
    score_json: {
      ...score,
      model_version: authenticity.model_version,
      classification: authenticity.classification,
      consent: authenticity.consent,
      review_required: authenticity.review_required,
      // What shadow checks would have reported, kept so a candidate check can
      // be measured against this lead's outcome later.
      shadow_findings: authenticity.shadow_findings,
      // Where the behaviour behind this score came from.
      scoring_source: source,
      ...(sensor_shadow ? { sensor: sensor_shadow } : {}),
      legacy: legacy_score,
    } as unknown as Record<string, unknown>,
    status: score.status,
    processed_at: new Date(),
  });

  // The cert id comes from the URL: the v4 claim response carries none.
  const usage = await record_usage(
    input.customer,
    certificate_id_from_url(certificate_url) || normalized.certificate_id,
    saved?.id ?? null,
  );

  return {
    kind: "scored",
    certificate_url,
    claim_result: { ok: claim_result.ok, status_code: claim_result.status_code },
    parsed_lead: parsed_lead_payload,
    features,
    required_consent_terms: consent_terms,
    certificate_reused: false,
    landing_page_url,
    lead,
    prior_submissions,
    score,
    routing,
    sheet_result,
    webhook_result,
    analysis_id: saved?.id ?? null,
    billable: usage.billable,
  };
}
