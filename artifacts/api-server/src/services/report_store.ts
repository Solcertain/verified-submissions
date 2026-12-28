import { sql } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import pg from "pg";
import type { ReportOutcome, ReportSubmission } from "./verification_report.js";
import { read_stored_features } from "./leadprosper_flat_fields.js";
import { score_authenticity } from "./authenticity_scorer.js";
import { status_for } from "./verdict.js";

// Reads exactly the columns the verification report needs — scores, flags,
// outcomes and the lead's source — and nothing personal. Connection is lazy,
// matching submission_store and outcome_store.

let db: NodePgDatabase | undefined;
function getDb(): NodePgDatabase {
  if (db) return db;
  const url = process.env["DATABASE_URL"];
  if (!url) throw new Error("DATABASE_URL must be set");
  db = drizzle(new pg.Pool({ connectionString: url }));
  return db;
}

function host(url: unknown): string | null {
  if (typeof url !== "string") return null;
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return null;
  }
}

// score_json.sensor is the sensor shadow block (src/sensor/shadow.ts): absent
// when the lead carried no vs_sensor_id, { found: false } when the id resolved
// to nothing, else the located session. "usable" mirrors sensor_usable: found,
// not reused by another cert, final report sent, and at least one field filled.
function read_sensor_coverage(raw: unknown): ReportSubmission["sensor"] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const found = o["found"] === true;
  const reused = o["reused"] === true;
  const final = o["final"] === true;
  const feats = o["features"] as Record<string, unknown> | null | undefined;
  const filled = Number(feats?.["filled_fields"] ?? 0);
  return { present: true, found, usable: found && !reused && final && filled > 0 };
}

// customer_id limits the report to one customer's leads; omitted (Solcertain's
// own internal view) it covers everyone.
export async function load_report_rows(
  start: Date,
  end: Date,
  customer_id?: string,
): Promise<{ subs: ReportSubmission[]; outcomes: ReportOutcome[] }> {
  const only_customer = customer_id ? sql` and customer_id = ${customer_id}::uuid` : sql``;
  const s = await getDb().execute(sql`
    select id, received_at, certificate_id,
           score_json->>'value' as score, status,
           score_json->>'classification' as classification,
           score_json->>'model_version' as model_version,
           score_json->'consent'->>'verdict' as consent_verdict,
           score_json->'risk_flags' as risk_flags,
           score_json->'shadow_findings' as shadow_findings,
           score_json->'sensor' as sensor,
           raw_payload_json->>'lead_source' as lead_source,
           parsed_submission_json->'features'->>'page_url' as page_url,
           parsed_submission_json->'features'->>'is_mobile' as is_mobile,
           case when score_json->>'model_version' is null then parsed_submission_json end as stored_for_rescore
    from lead_submissions
    where received_at >= ${start.toISOString()} and received_at < ${end.toISOString()}${only_customer}`);

  const subs: ReportSubmission[] = (s.rows as Record<string, unknown>[]).map((r) => {
    const legacy_version = r["model_version"] === "legacy-event-log";
    const shadow = Array.isArray(r["shadow_findings"]) ? (r["shadow_findings"] as { flag?: string }[]) : [];
    const source = (typeof r["lead_source"] === "string" && r["lead_source"]) || host(r["page_url"]) || "unknown";
    const is_mobile = r["is_mobile"] == null ? null : r["is_mobile"] === "true";
    const sensor = read_sensor_coverage(r["sensor"]);

    // Rows stored before 2026-10-17 hold the legacy score, though the lead
    // was scored by the insights model at the time. Their features are
    // stored, so rescore them under the current model, as repeat requests do.
    const stored = r["stored_for_rescore"] ? read_stored_features(r["stored_for_rescore"]) : null;
    if (stored) {
      const a = score_authenticity(stored);
      return {
        id: String(r["id"]),
        received_at: new Date(String(r["received_at"])),
        score: a.score,
        status: status_for(a),
        classification: a.classification,
        model_version: a.model_version,
        consent_verdict: a.consent.verdict,
        risk_flags: a.risk_flags,
        shadow_flags: a.shadow_findings.map((f) => f.flag).filter((f): f is string => !!f),
        source,
        is_mobile,
        certificate_id: (r["certificate_id"] as string) ?? null,
        rescored: true,
        sensor,
      };
    }
    return {
      id: String(r["id"]),
      received_at: new Date(String(r["received_at"])),
      score: r["score"] == null ? null : Number(r["score"]),
      status: (r["status"] as string) ?? null,
      classification: (r["classification"] as string) ?? null,
      model_version: legacy_version ? null : ((r["model_version"] as string) ?? null),
      consent_verdict: (r["consent_verdict"] as string) ?? null,
      risk_flags: Array.isArray(r["risk_flags"]) ? (r["risk_flags"] as string[]) : [],
      shadow_flags: shadow.map((f) => f.flag).filter((f): f is string => !!f),
      source,
      is_mobile,
      certificate_id: (r["certificate_id"] as string) ?? null,
      rescored: false,
      sensor,
    };
  });

  const ids = subs.map((x) => x.id);
  if (ids.length === 0) return { subs, outcomes: [] };
  const o = await getDb().execute(sql`
    select analysis_id, outcome, received_at,
           raw_payload_json->>'return_category' as return_category,
           raw_payload_json->>'engine_status' as engine_status,
           raw_payload_json->>'engine_score' as engine_score,
           raw_payload_json->'engine_flags' as engine_flags,
           raw_payload_json->>'scored_at' as scored_at
    from lead_outcomes
    where analysis_id in (${sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `)})${only_customer}`);

  const outcomes: ReportOutcome[] = (o.rows as Record<string, unknown>[]).map((r) => ({
    analysis_id: (r["analysis_id"] as string) ?? null,
    outcome: (r["outcome"] as string) ?? null,
    return_category: (r["return_category"] as string) ?? null,
    recorded_at: r["received_at"] ? new Date(String(r["received_at"])) : null,
    engine_status: (r["engine_status"] as string) ?? null,
    engine_score: r["engine_score"] == null ? null : Number(r["engine_score"]),
    engine_flags: Array.isArray(r["engine_flags"]) ? (r["engine_flags"] as string[]) : null,
    scored_at: r["scored_at"] ? new Date(String(r["scored_at"])) : null,
  }));
  return { subs, outcomes };
}
