import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../services/submission_store.js", () => ({
  save_submission: vi.fn(async () => ({ id: "analysis-123" })),
  get_submission_by_certificate: vi.fn(async () => null),
  find_prior_submissions: vi.fn(async () => undefined),
  leadSubmissionsTable: {},
}));
vi.mock("../services/google_sheets.js", () => ({
  append_review_row: vi.fn(async () => ({ success: true, row_id: "r1", error: null })),
}));
vi.mock("../services/webhook_dispatcher.js", () => ({
  dispatch_outbound_webhook: vi.fn(async () => ({ success: true })),
}));
vi.mock("../services/usage.js", () => ({ record_usage: vi.fn(async () => ({ billable: false })) }));
vi.mock("../services/trustedform_client.js", async (importActual) => {
  const actual = await importActual<typeof import("../services/trustedform_client.js")>();
  return { ...actual, claim_certificate: vi.fn() };
});
vi.mock("../sensor/store.js", () => ({
  save_sensor_report: vi.fn(async () => "saved"),
  claim_sensor_session: vi.fn(async () => null),
  sensorSessionsTable: {},
}));

import express, { type Express } from "express";
import request from "supertest";
import router from "../routes/index.js";
import { claim_certificate, INSIGHTS_PROPERTIES } from "../services/trustedform_client.js";
import { save_submission } from "../services/submission_store.js";
import { claim_sensor_session, save_sensor_report } from "../sensor/store.js";
import { extract_features } from "../services/feature_extractor.js";
import { score_authenticity } from "../services/authenticity_scorer.js";
import {
  compare_with_trustedform,
  parse_sensor_payload,
  parse_user_agent,
  sensor_only_features,
  summarize_sensor,
  type SensorFeatures,
  type SensorRequestMeta,
} from "../sensor/features.js";
import { read_sensor_id } from "../sensor/shadow.js";
import { SENSOR_SCRIPT } from "../sensor/client_script.js";

// ── Fixtures: what the browser script sends for each kind of visitor ────────

const IPHONE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1";
const LINUX_UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const META: SensorRequestMeta = {
  server_seconds: 185,
  ip: "203.0.113.7",
  user_agent: IPHONE_UA,
  geo_country_code: "US",
  geo_state: "OH",
  geo_postal_code: "43004",
};

// Uneven human gaps: 90-400ms with pauses.
function human_gaps(n: number): number[] {
  return Array.from({ length: n }, (_, i) => 90 + ((i * 137) % 310) + (i % 7 === 0 ? 900 : 0));
}

function field(over: Record<string, unknown>) {
  return { n: "f", len: 0, w: 0, k: 0, d: 0, p: 0, pc: 0, dr: 0, ik: 0, iu: 0, ic: 0, ia: 0, iv: [], ft: null, lt: null, fo: 0, fm: 0, ev: 0, ...over };
}

function body(fields: unknown[], over: Record<string, unknown> = {}) {
  return {
    v: 1,
    token: "t",
    final: true,
    ms: 180_000,
    f: fields,
    s: { pm: 0, tc: 42, sc: 12, vh: 0, ut: 0 },
    env: { wd: false, tp: 5, lang: "en-US", tz: "America/New_York", sw: 390, sh: 844, vw: 390, vh: 664 },
    page: "https://solarenergynerds.com/form-step/?email=someone%40example.com",
    ...over,
  };
}

const HUMAN = body([
  field({ n: "first_name", len: 5, w: 1, k: 6, d: 1, ik: 6, iv: human_gaps(5), ft: 20_000, lt: 21_500, fo: 1, fm: 4000, ev: 12 }),
  field({ n: "email", len: 18, w: 1, k: 20, d: 2, ik: 20, iv: human_gaps(19), ft: 30_000, lt: 36_000, fo: 1, fm: 9000, ev: 40 }),
  field({ n: "phone", len: 10, w: 1, k: 10, ik: 10, iv: human_gaps(9), ft: 50_000, lt: 54_000, fo: 1, fm: 6000, ev: 20 }),
]);

function summarize(b: unknown, meta: Partial<SensorRequestMeta> = {}): SensorFeatures {
  const p = parse_sensor_payload(b);
  if (!p) throw new Error("fixture did not parse");
  return summarize_sensor(p, { ...META, ...meta });
}

// ── Pure feature extraction ─────────────────────────────────────────────────

describe("summarize_sensor", () => {
  it("reads a person typing as typed, at a human rate, with an uneven rhythm", () => {
    const s = summarize(HUMAN);
    expect(s.typed).toBe(true);
    expect(s.pasted).toBe(false);
    expect(s.input_methods).toEqual(["typing"]);
    expect(s.keys).toBe(36);
    expect(s.kpm).toBeGreaterThan(50);
    expect(s.kpm).toBeLessThan(400);
    expect(s.interval_cv!).toBeGreaterThan(0.3);
    expect(s.silent_fields).toBe(0);
    expect(s.is_mobile).toBe(true);
    expect(s.os_name).toBe("iOS");
    expect(s.client_seconds).toBe(180);
  });

  it("keeps the page's origin and path only, never its query string", () => {
    expect(summarize(HUMAN).page_url).toBe("https://solarenergynerds.com/form-step/");
  });

  it("reads a fully pasted form as pasted, not typed", () => {
    const s = summarize(
      body([field({ n: "email", len: 18, w: 1, p: 1, pc: 18, fo: 1, fm: 2000, ev: 2 })]),
    );
    expect(s.typed).toBe(false);
    expect(s.pasted).toBe(true);
    expect(s.kpm).toBeNull();
  });

  it("catches text set by script with no event at all", () => {
    const s = summarize(body([field({ n: "email", len: 18, w: 1 }), field({ n: "phone", len: 10, w: 1 })]));
    expect(s.silent_fields).toBe(2);
    expect(s.input_methods).toContain("programmatic");
  });

  it("reports an agent inserting text with no keys as typing at 0 kpm", () => {
    // What the Oct 16 ChatGPT agent's TrustedForm certificate showed: typed, kpm 0.
    const s = summarize(body([field({ n: "email", len: 18, w: 1, iu: 1, fo: 1, fm: 300, ev: 1 })]));
    expect(s.typed).toBe(true);
    expect(s.keys).toBe(0);
    expect(s.kpm).toBe(0);
  });

  it("measures a metronome typist's rhythm as near-constant", () => {
    const s = summarize(body([field({ n: "email", len: 30, w: 1, k: 30, ik: 30, iv: Array(29).fill(50), ft: 1000, lt: 2450, fo: 1, fm: 2000, ev: 60 })]));
    expect(s.interval_cv).toBe(0);
    expect(s.interval_count).toBe(29);
  });

  it("clamps hostile numbers and caps arrays", () => {
    const p = parse_sensor_payload(body([field({ k: 1e12, iv: Array(5000).fill(10) })], { ms: -5 }))!;
    expect(p.fields[0]!.k).toBe(100_000);
    expect(p.fields[0]!.iv.length).toBe(300);
    expect(p.ms).toBe(0);
  });

  it("rejects payloads it does not recognise", () => {
    expect(parse_sensor_payload({ v: 2, f: [] })).toBeNull();
    expect(parse_sensor_payload("nope")).toBeNull();
  });
});

describe("parse_user_agent", () => {
  it("names systems the way TrustedForm does", () => {
    expect(parse_user_agent(IPHONE_UA)).toEqual({ os_name: "iOS", browser_name: "Safari", is_mobile: true });
    expect(parse_user_agent(LINUX_UA)).toEqual({ os_name: "Linux", browser_name: "Chrome", is_mobile: false });
  });
});

// ── Shadow detectors ────────────────────────────────────────────────────────

const TF_HUMAN = extract_features({
  insights: {
    properties: {
      bot_detected: false,
      form_input_method: ["typing"],
      form_input_kpm: 120,
      form_input_wpm: 30,
      seconds_on_page: 180,
      age_seconds: 5,
      page_url: "https://solarenergynerds.com/form-step/",
      os: { name: "iOS", is_mobile: true },
      approx_ip_geo: { state: "Ohio", country_code: "US" },
    },
  },
  verify: { result: { success: true } },
});

function shadow_flags(sensor: SensorFeatures): string[] {
  return score_authenticity(TF_HUMAN, { sensor }).shadow_findings.map((f) => f.flag!);
}

describe("sensor shadow detectors", () => {
  it("stay silent on a person", () => {
    expect(shadow_flags(summarize(HUMAN))).toEqual([]);
  });

  it("never move the score", () => {
    const silent = summarize(body([field({ n: "email", len: 18, w: 1 })], { s: { pm: 0, tc: 0, sc: 0, vh: 0, ut: 9 } }));
    expect(score_authenticity(TF_HUMAN, { sensor: silent }).score).toBe(score_authenticity(TF_HUMAN).score);
  });

  it("flag script-set values, untrusted events, webdriver and a faked clock", () => {
    const s = summarize(
      body([field({ n: "email", len: 18, w: 1 })], {
        ms: 600_000,
        s: { pm: 0, tc: 0, sc: 0, vh: 0, ut: 4 },
        env: { wd: true, tp: 0 },
      }),
      { server_seconds: 20 },
    );
    expect(shadow_flags(s)).toEqual(
      expect.arrayContaining(["value_without_keys", "untrusted_input_events", "webdriver_flag", "client_clock_mismatch"]),
    );
  });

  it("flag an even key rhythm and a desktop with no mouse", () => {
    const s = summarize(
      body([field({ n: "email", len: 30, w: 1, k: 30, ik: 30, iv: Array(29).fill(50), ft: 1000, lt: 2450, fo: 1, fm: 2000, ev: 60 })], {
        s: { pm: 0, tc: 0, sc: 0, vh: 0, ut: 0 },
        env: { wd: false, tp: 0 },
      }),
      { user_agent: LINUX_UA },
    );
    expect(shadow_flags(s)).toEqual(expect.arrayContaining(["robotic_key_rhythm", "no_pointer_activity"]));
  });
});

// ── Sensor in place of Insights ─────────────────────────────────────────────

describe("sensor_only_features", () => {
  const reported = new Date("2026-12-05T12:00:00Z");
  const now = new Date("2026-12-05T12:00:06Z");

  it("scores a person on sensor data alone as approved, close to the Insights score", () => {
    const f = sensor_only_features(TF_HUMAN, summarize(HUMAN), reported, now);
    expect(f.bot_detected).toBeNull();
    expect(f.consent_verified).toBe(true); // still from the basic certificate
    expect(f.age_seconds).toBe(6);
    expect(f.geo_state).toBe("OH");
    const sensor_score = score_authenticity(f).score;
    expect(sensor_score).toBeGreaterThanOrEqual(80);
    // Only the bot check (+8) is missing without Insights.
    expect(score_authenticity(TF_HUMAN).score - sensor_score).toBeLessThanOrEqual(8);
  });

  it("sends a no-keys agent to review through the existing synthetic_typing check", () => {
    const agent = summarize(body([field({ n: "email", len: 18, w: 1, iu: 1, fo: 1, fm: 300, ev: 1 })], { ms: 40_000 }), {
      server_seconds: 40,
    });
    const r = score_authenticity(sensor_only_features(TF_HUMAN, agent, reported, now));
    expect(r.risk_flags).toContain("synthetic_typing");
    expect(r.review_required).toBe(true);
  });

  it("believes the server's clock over an inflated browser clock", () => {
    const s = summarize(HUMAN, { server_seconds: 30 });
    expect(sensor_only_features(TF_HUMAN, s, reported, now).seconds_on_page).toBe(30);
  });

  it("compares readings with TrustedForm's", () => {
    const c = compare_with_trustedform(TF_HUMAN, summarize(HUMAN));
    expect(c.typed_agrees).toBe(true);
    expect(c.kpm.trustedform).toBe(120);
    expect(c.kpm.ratio).not.toBeNull();
  });
});

describe("read_sensor_id", () => {
  it("accepts an id and ignores placeholders and junk", () => {
    expect(read_sensor_id({ vs_sensor_id: "0F0E8F8A-6B4E-4C7E-9E1A-1D2C3B4A5F60" })).toBe("0f0e8f8a-6b4e-4c7e-9e1a-1d2c3b4a5f60");
    expect(read_sensor_id({ vs_sensor_id: "{{vs_sensor_id}}" })).toBeNull();
    expect(read_sensor_id({})).toBeNull();
  });
});

// ── Endpoints ───────────────────────────────────────────────────────────────

const ORIGIN = "https://solarenergynerds.com";

function makeApp(): Express {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.headers["x-api-key"] ??= "internal-test-key";
    next();
  });
  app.use("/api", router);
  return app;
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env["INTERNAL_API_KEY"] = "internal-test-key";
  process.env["SENSOR_SECRET"] = "sensor-test-secret";
  delete process.env["SENSOR_ALLOWED_ORIGINS"];
});

async function start(app: Express): Promise<{ id: string; token: string }> {
  const res = await request(app).post("/api/sensor/start").set("Origin", ORIGIN).set("Content-Type", "text/plain").send("{}");
  expect(res.status).toBe(200);
  return res.body;
}

describe("sensor endpoints", () => {
  it("serves the script", async () => {
    const res = await request(makeApp()).get("/api/sensor.js");
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toContain("javascript");
    expect(res.text).toBe(SENSOR_SCRIPT);
  });

  it("issues a session only to listed origins", async () => {
    const bad = await request(makeApp()).post("/api/sensor/start").set("Origin", "https://evil.example").send("{}");
    expect(bad.status).toBe(403);
    const { id, token } = await start(makeApp());
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(token).toContain(".");
  });

  it("stores a report sent as text/plain, with the server's own clock and geo", async () => {
    const app = makeApp();
    const { id, token } = await start(app);
    const res = await request(app)
      .post("/api/sensor/session")
      .set("Origin", ORIGIN)
      .set("Content-Type", "text/plain")
      .set("User-Agent", IPHONE_UA)
      .set("x-vercel-ip-country", "US")
      .set("x-vercel-ip-country-region", "OH")
      .send(JSON.stringify({ ...HUMAN, token }));
    expect(res.status).toBe(204);
    const saved = (save_sensor_report as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(saved.id).toBe(id);
    expect(saved.features.geo_state).toBe("OH");
    expect(saved.features.server_seconds).toBeLessThan(5);
    expect(saved.features.client_seconds).toBe(180);
  });

  it("refuses a forged token, a token from another origin, and a claimed session", async () => {
    const app = makeApp();
    const forged = await request(app)
      .post("/api/sensor/session")
      .set("Origin", ORIGIN)
      .set("Content-Type", "text/plain")
      .send(JSON.stringify({ ...HUMAN, token: "abc.def" }));
    expect(forged.status).toBe(401);

    process.env["SENSOR_ALLOWED_ORIGINS"] = `${ORIGIN},https://partner.example`;
    const { token } = await start(app);
    const moved = await request(app)
      .post("/api/sensor/session")
      .set("Origin", "https://partner.example")
      .set("Content-Type", "text/plain")
      .send(JSON.stringify({ ...HUMAN, token }));
    expect(moved.status).toBe(403);

    (save_sensor_report as ReturnType<typeof vi.fn>).mockResolvedValueOnce("already_claimed");
    const claimed = await request(app)
      .post("/api/sensor/session")
      .set("Origin", ORIGIN)
      .set("Content-Type", "text/plain")
      .send(JSON.stringify({ ...HUMAN, token }));
    expect(claimed.status).toBe(409);
  });

  it("is off until SENSOR_SECRET is set", async () => {
    delete process.env["SENSOR_SECRET"];
    const res = await request(makeApp()).post("/api/sensor/start").set("Origin", ORIGIN).send("{}");
    expect(res.status).toBe(503);
  });
});

// ── Pipeline ────────────────────────────────────────────────────────────────

const CERT = `https://cert.trustedform.com/${"b".repeat(40)}`;
const SID = "0f0e8f8a-6b4e-4c7e-9e1a-1d2c3b4a5f60";

function usable() {
  return { reused: false, session: { reports: 2, final: true, reported_at: new Date(), features_json: summarize(HUMAN) } };
}
// The insights properties sent on the n-th claim; undefined becomes [] (none bought).
function claim_props(n: number): readonly string[] {
  const opts = (claim_certificate as ReturnType<typeof vi.fn>).mock.calls[n]![2];
  return opts?.insights_properties ?? INSIGHTS_PROPERTIES;
}
function stored() {
  return (save_submission as ReturnType<typeof vi.fn>).mock.calls[0]![0].score_json;
}

describe("pre-ping with a sensor session", () => {
  afterEach(() => {
    delete process.env["SENSOR_SCORING"];
  });
  beforeEach(() => {
    (claim_certificate as ReturnType<typeof vi.fn>).mockResolvedValue({
      ok: true,
      status_code: 200,
      data: {
        insights: {
          properties: {
            bot_detected: false,
            form_input_method: ["typing"],
            form_input_kpm: 120,
            form_input_wpm: 30,
            seconds_on_page: 180,
            age_seconds: 5,
            page_url: "https://solarenergynerds.com/form-step/",
            os: { name: "iOS", is_mobile: true },
            approx_ip_geo: { state: "Ohio", country_code: "US" },
          },
        },
        verify: { result: { success: true } },
      },
      error: null,
    });
  });

  it("stores the side-by-side record without changing the verdict", async () => {
    const sensor = summarize(HUMAN);
    (claim_sensor_session as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      reused: false,
      session: { reports: 2, final: true, reported_at: new Date(), features_json: sensor },
    });
    const res = await request(makeApp())
      .post("/api/leadprosper/pre-ping")
      .send({ trustedform_cert_url: CERT, vs_sensor_id: SID, phone: "5555555555" });
    expect(res.status).toBe(200);
    expect(res.body.vs_score).toBe(98);
    expect(claim_sensor_session).toHaveBeenCalledWith(SID, CERT);
    const stored = (save_submission as ReturnType<typeof vi.fn>).mock.calls[0]![0].score_json;
    expect(stored.sensor.found).toBe(true);
    expect(stored.sensor.comparison.typed_agrees).toBe(true);
    expect(stored.sensor.sensor_only.status).toBe("approved");
  });

  it("records a missing session and scores as before", async () => {
    const res = await request(makeApp())
      .post("/api/leadprosper/pre-ping")
      .send({ trustedform_cert_url: CERT, vs_sensor_id: SID });
    expect(res.body.vs_score).toBe(98);
    const stored = (save_submission as ReturnType<typeof vi.fn>).mock.calls[0]![0].score_json;
    expect(stored.sensor).toEqual({ session_id: SID, found: false });
  });

  it("asks TrustedForm for every Insights property while SENSOR_SCORING is off", async () => {
    (claim_sensor_session as ReturnType<typeof vi.fn>).mockResolvedValueOnce(usable());
    await request(makeApp()).post("/api/leadprosper/pre-ping").send({ trustedform_cert_url: CERT, vs_sensor_id: SID });
    expect(claim_props(0)).toEqual(INSIGHTS_PROPERTIES);
    expect(stored().scoring_source).toBe("trustedform");
  });

  it("partial: buys only typing and the bot check, takes device/IP/page/age from the sensor", async () => {
    process.env["SENSOR_SCORING"] = "partial";
    (claim_sensor_session as ReturnType<typeof vi.fn>).mockResolvedValueOnce(usable());
    const res = await request(makeApp())
      .post("/api/leadprosper/pre-ping")
      .send({ trustedform_cert_url: CERT, vs_sensor_id: SID });
    expect(res.status).toBe(200);
    expect([...claim_props(0)].sort()).toEqual(
      ["bot_detected", "form_input_kpm", "form_input_method", "form_input_wpm", "seconds_on_page"].sort(),
    );
    expect(stored().scoring_source).toBe("sensor_partial");
    const features = (save_submission as ReturnType<typeof vi.fn>).mock.calls[0]![0].parsed_submission_json.features;
    expect(features.form_input_kpm).toBe(120); // still Insights
    expect(features.geo_state).toBe(summarize(HUMAN).geo_state); // from the sensor
  });

  it("full: buys no Insights properties and scores a person as approved on the sensor", async () => {
    process.env["SENSOR_SCORING"] = "full";
    (claim_certificate as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      ok: true,
      status_code: 200,
      data: { insights: { scans: { found: [], not_found: [] } }, verify: { result: { success: true } } },
      error: null,
    });
    (claim_sensor_session as ReturnType<typeof vi.fn>).mockResolvedValueOnce(usable());
    const res = await request(makeApp())
      .post("/api/leadprosper/pre-ping")
      .send({ trustedform_cert_url: CERT, vs_sensor_id: SID });
    expect(claim_props(0)).toEqual([]);
    expect(stored().scoring_source).toBe("sensor_full");
    expect(stored().status).toBe("approved");
    expect(res.body.vs_score).toBeGreaterThanOrEqual(80);
  });

  it("falls back to Insights when the session is unusable: not final, reused, or missing", async () => {
    process.env["SENSOR_SCORING"] = "full";
    const cases = [
      { ...usable(), session: { ...usable().session, final: false } },
      { ...usable(), reused: true },
      null,
    ];
    for (const [i, c] of cases.entries()) {
      (claim_sensor_session as ReturnType<typeof vi.fn>).mockResolvedValueOnce(c);
      await request(makeApp()).post("/api/leadprosper/pre-ping").send({ trustedform_cert_url: CERT, vs_sensor_id: SID });
      expect(claim_props(i)).toEqual(INSIGHTS_PROPERTIES);
      expect((save_submission as ReturnType<typeof vi.fn>).mock.calls[i]![0].score_json.scoring_source).toBe("trustedform");
    }
  });

  it("retries with every property when TrustedForm refuses a reduced claim", async () => {
    process.env["SENSOR_SCORING"] = "full";
    (claim_certificate as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      ok: false,
      status_code: 400,
      data: {},
      error: "No valid products detected",
    });
    (claim_sensor_session as ReturnType<typeof vi.fn>).mockResolvedValueOnce(usable());
    const res = await request(makeApp())
      .post("/api/leadprosper/pre-ping")
      .send({ trustedform_cert_url: CERT, vs_sensor_id: SID });
    expect(res.status).toBe(200);
    expect(claim_certificate).toHaveBeenCalledTimes(2);
    expect(claim_props(0)).toEqual([]);
    expect(claim_props(1)).toEqual(INSIGHTS_PROPERTIES);
    expect(stored().scoring_source).toBe("trustedform");
    expect(res.body.vs_score).toBe(98);
  });

  it("does nothing without a sensor id", async () => {
    await request(makeApp()).post("/api/leadprosper/pre-ping").send({ trustedform_cert_url: CERT });
    expect(claim_sensor_session).not.toHaveBeenCalled();
    expect((save_submission as ReturnType<typeof vi.fn>).mock.calls[0]![0].score_json.sensor).toBeUndefined();
  });
});
