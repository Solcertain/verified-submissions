import type { BehaviouralFeatures } from "../services/feature_extractor.js";

// Turns what the first-party sensor sent (see client_script.ts) into features.
//
// Pure: no network, no database, no clock. Everything here runs on numbers the
// browser counted; no keystroke, character or field value ever reaches it.
//
// Two jobs:
//   summarize_sensor          — raw counters → SensorFeatures, stored per session
//   sensor_only_features      — the BehaviouralFeatures the model would see if
//                               the sensor replaced TrustedForm Insights, so the
//                               two can be scored side by side in shadow.

export interface SensorField {
  n: string; // field name or id, not its value
  len: number; // characters in the field at the end
  w: number; // words in the field at the end
  k: number; // text keys pressed (incl. Backspace/Delete)
  d: number; // Backspace/Delete
  p: number; // pastes
  pc: number; // characters pasted
  dr: number; // drops
  ik: number; // text inserted just after a key press
  iu: number; // text inserted as typing with no key press
  ic: number; // composition (IME, Android keyboards, swipe)
  ia: number; // replacement with no key press (autofill, suggestion taps)
  iv: number[]; // ms between consecutive key presses
  ft: number | null; // ms from page load to first key
  lt: number | null; // ms from page load to last key
  fo: number; // focus count
  fm: number; // ms focused
  ev: number; // any recorded event on this field
}

export interface SensorPayload {
  v: number;
  final: boolean;
  ms: number;
  fields: SensorField[];
  session: { pm: number; tc: number; sc: number; vh: number; ut: number };
  env: {
    webdriver: boolean | null;
    touch_points: number | null;
    language: string | null;
    timezone: string | null;
    screen_width: number | null;
    screen_height: number | null;
    viewport_width: number | null;
    viewport_height: number | null;
  };
  page_url: string | null;
}

// Request facts the server sees for itself, never taken from the browser.
export interface SensorRequestMeta {
  // Seconds between issuing the session token and this report.
  server_seconds: number | null;
  ip: string | null;
  user_agent: string | null;
  geo_country_code: string | null;
  geo_state: string | null; // region code, e.g. "OH"
  geo_postal_code: string | null;
}

export interface SensorFeatures {
  version: number;
  client_seconds: number;
  server_seconds: number | null;
  text_fields: number;
  filled_fields: number;
  keys: number;
  deletes: number;
  pastes: number;
  pasted_chars: number;
  drops: number;
  keyed_inserts: number;
  unkeyed_inserts: number;
  composition_inserts: number;
  autofill_inserts: number;
  // Fields holding text with not one recorded event: the value was set by script.
  silent_fields: number;
  typed: boolean;
  pasted: boolean;
  autofilled: boolean;
  input_methods: string[];
  focus_seconds: number;
  typing_seconds: number;
  // Keys and words per minute of time spent in text fields.
  kpm: number | null;
  wpm: number | null;
  interval_count: number;
  interval_median_ms: number | null;
  // Spread of the gaps between keys relative to their mean. People are uneven;
  // a script pressing keys on a timer is not.
  interval_cv: number | null;
  pointer_moves: number;
  touches: number;
  scrolls: number;
  hidden_count: number;
  untrusted_events: number;
  webdriver: boolean | null;
  is_mobile: boolean | null;
  os_name: string | null;
  browser_name: string | null;
  page_url: string | null;
  domain: string | null;
  ip: string | null;
  geo_country_code: string | null;
  geo_state: string | null;
  geo_postal_code: string | null;
}

// ── Parsing ─────────────────────────────────────────────────────────────────
// The body comes from the open internet. Every number is clamped and every
// array capped, so a hostile client can send nonsense but not something large.

const MAX_FIELDS = 60;
const MAX_INTERVALS = 300;

function rec(v: unknown): Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function num(v: unknown, max = 1e9): number {
  return typeof v === "number" && Number.isFinite(v) ? Math.max(0, Math.min(max, v)) : 0;
}

function num_or_null(v: unknown, max = 1e9): number | null {
  return typeof v === "number" && Number.isFinite(v) ? Math.max(0, Math.min(max, v)) : null;
}

function str_or_null(v: unknown, max = 200): string | null {
  return typeof v === "string" && v.length > 0 ? v.slice(0, max) : null;
}

// Origin and path only: a query string can carry a lead's details.
function clean_page_url(v: unknown): string | null {
  const s = str_or_null(v, 500);
  if (!s) return null;
  try {
    const u = new URL(s);
    return u.protocol === "https:" || u.protocol === "http:" ? `${u.origin}${u.pathname}` : null;
  } catch {
    return null;
  }
}

export function parse_sensor_payload(body: unknown): SensorPayload | null {
  const root = rec(body);
  if (root["v"] !== 1 || !Array.isArray(root["f"])) return null;
  const fields: SensorField[] = (root["f"] as unknown[]).slice(0, MAX_FIELDS).map((raw) => {
    const f = rec(raw);
    const iv = Array.isArray(f["iv"]) ? (f["iv"] as unknown[]).slice(0, MAX_INTERVALS).map((x) => num(x, 600_000)) : [];
    return {
      n: str_or_null(f["n"], 40) ?? "field",
      len: num(f["len"], 100_000),
      w: num(f["w"], 100_000),
      k: num(f["k"], 100_000),
      d: num(f["d"], 100_000),
      p: num(f["p"], 10_000),
      pc: num(f["pc"], 1_000_000),
      dr: num(f["dr"], 10_000),
      ik: num(f["ik"], 100_000),
      iu: num(f["iu"], 100_000),
      ic: num(f["ic"], 100_000),
      ia: num(f["ia"], 100_000),
      iv,
      ft: num_or_null(f["ft"]),
      lt: num_or_null(f["lt"]),
      fo: num(f["fo"], 100_000),
      fm: num(f["fm"]),
      ev: num(f["ev"], 1_000_000),
    };
  });
  const s = rec(root["s"]);
  const env = rec(root["env"]);
  return {
    v: 1,
    final: root["final"] === true || root["final"] === "unload",
    ms: num(root["ms"]),
    fields,
    session: { pm: num(s["pm"]), tc: num(s["tc"]), sc: num(s["sc"]), vh: num(s["vh"]), ut: num(s["ut"]) },
    env: {
      webdriver: typeof env["wd"] === "boolean" ? (env["wd"] as boolean) : null,
      touch_points: num_or_null(env["tp"], 100),
      language: str_or_null(env["lang"], 35),
      timezone: str_or_null(env["tz"], 64),
      screen_width: num_or_null(env["sw"], 100_000),
      screen_height: num_or_null(env["sh"], 100_000),
      viewport_width: num_or_null(env["vw"], 100_000),
      viewport_height: num_or_null(env["vh"], 100_000),
    },
    page_url: clean_page_url(root["page"]),
  };
}

// ── User agent ──────────────────────────────────────────────────────────────
// Only the coarse facts the environment checks use, named as TrustedForm names them.

export function parse_user_agent(ua: string | null): { os_name: string | null; browser_name: string | null; is_mobile: boolean | null } {
  if (!ua) return { os_name: null, browser_name: null, is_mobile: null };
  const os_name = /iPhone|iPad|iPod/.test(ua)
    ? "iOS"
    : /Android/.test(ua)
      ? "Android"
      : /Windows/.test(ua)
        ? "Windows"
        : /Mac OS X|Macintosh/.test(ua)
          ? "Mac OS"
          : /CrOS/.test(ua)
            ? "Chrome OS"
            : /Linux/.test(ua)
              ? "Linux"
              : null;
  const browser_name = /Edg\//.test(ua)
    ? "Edge"
    : /SamsungBrowser/.test(ua)
      ? "Samsung Internet"
      : /Firefox|FxiOS/.test(ua)
        ? "Firefox"
        : /Chrome|CriOS/.test(ua)
          ? "Chrome"
          : /Safari/.test(ua)
            ? "Safari"
            : null;
  const is_mobile = /Mobi|iPhone|iPod|Android.*Mobile/.test(ua) ? true : os_name === null ? null : false;
  return { os_name, browser_name, is_mobile };
}

// ── Summary ─────────────────────────────────────────────────────────────────

function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

function coefficient_of_variation(xs: number[]): number | null {
  if (xs.length < 2) return null;
  const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
  if (mean === 0) return 0;
  const variance = xs.reduce((a, b) => a + (b - mean) ** 2, 0) / xs.length;
  return Math.sqrt(variance) / mean;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

// Gaps longer than this are a pause to think or switch fields, not typing rhythm.
const RHYTHM_GAP_MAX_MS = 2000;

export function summarize_sensor(p: SensorPayload, meta: SensorRequestMeta): SensorFeatures {
  const sum = (pick: (f: SensorField) => number) => p.fields.reduce((a, f) => a + pick(f), 0);
  const keys = sum((f) => f.k);
  const pastes = sum((f) => f.p);
  const drops = sum((f) => f.dr);
  const unkeyed_inserts = sum((f) => f.iu);
  const autofill_inserts = sum((f) => f.ia);
  const silent_fields = p.fields.filter((f) => f.len > 0 && f.ev === 0).length;

  // "Typing" in TrustedForm's sense: text arrived as typing, whether or not
  // keys were pressed. Text typed with no keys is exactly what the
  // synthetic_typing check exists to catch, so it must be reported as typing
  // with kpm 0 rather than hidden.
  const typed = keys > 0 || unkeyed_inserts > 0;
  const pasted = pastes > 0 || drops > 0;
  const autofilled = autofill_inserts > 0;
  const input_methods: string[] = [];
  if (typed) input_methods.push("typing");
  if (autofilled) input_methods.push("autofill");
  if (pasted) input_methods.push("paste");
  if (silent_fields > 0) input_methods.push("programmatic");

  const focus_ms = sum((f) => f.fm);
  const typing_ms = sum((f) => (f.ft !== null && f.lt !== null ? Math.max(0, f.lt - f.ft) : 0));
  const typed_words = p.fields.filter((f) => f.k > 0 || f.iu > 0).reduce((a, f) => a + f.w, 0);

  // Per minute of time spent in text fields. Below a second of focus there is
  // nothing to measure a rate over, except the zero-key case which is exact.
  let kpm: number | null = null;
  let wpm: number | null = null;
  if (typed) {
    if (focus_ms >= 1000) {
      kpm = round2((keys * 60_000) / focus_ms);
      wpm = round2((typed_words * 60_000) / focus_ms);
    } else if (keys === 0) {
      kpm = 0;
    }
  }

  const intervals = p.fields.flatMap((f) => f.iv).filter((ms) => ms > 0 && ms <= RHYTHM_GAP_MAX_MS);
  const ua = parse_user_agent(meta.user_agent);
  const touch_capable = (p.env.touch_points ?? 0) > 0;

  let domain: string | null = null;
  try {
    domain = p.page_url ? new URL(p.page_url).hostname : null;
  } catch {
    domain = null;
  }

  return {
    version: p.v,
    client_seconds: Math.round(p.ms / 1000),
    server_seconds: meta.server_seconds,
    text_fields: p.fields.length,
    filled_fields: p.fields.filter((f) => f.len > 0).length,
    keys,
    deletes: sum((f) => f.d),
    pastes,
    pasted_chars: sum((f) => f.pc),
    drops,
    keyed_inserts: sum((f) => f.ik),
    unkeyed_inserts,
    composition_inserts: sum((f) => f.ic),
    autofill_inserts,
    silent_fields,
    typed,
    pasted,
    autofilled,
    input_methods,
    focus_seconds: Math.round(focus_ms / 1000),
    typing_seconds: Math.round(typing_ms / 1000),
    kpm,
    wpm,
    interval_count: intervals.length,
    interval_median_ms: median(intervals),
    interval_cv: (() => {
      const cv = coefficient_of_variation(intervals);
      return cv === null ? null : round2(cv);
    })(),
    pointer_moves: p.session.pm,
    touches: p.session.tc,
    scrolls: p.session.sc,
    hidden_count: p.session.vh,
    untrusted_events: p.session.ut,
    webdriver: p.env.webdriver,
    // The user agent decides; touch support alone also covers tablets in desktop mode.
    is_mobile: ua.is_mobile ?? (touch_capable ? true : null),
    os_name: ua.os_name,
    browser_name: ua.browser_name,
    page_url: p.page_url,
    domain,
    ip: meta.ip,
    geo_country_code: meta.geo_country_code,
    geo_state: meta.geo_state,
    geo_postal_code: meta.geo_postal_code,
  };
}

// ── Side-by-side scoring ────────────────────────────────────────────────────

// What the model would see if the sensor replaced Insights. Consent and the
// certificate's own creation time still come from TrustedForm: the basic
// certificate stays. TrustedForm's bot check does not exist without Insights,
// so it is left empty here; the sensor's own checks stand in for it.
// age_seconds is measured from the sensor's last report to scoring time.
export function sensor_only_features(
  tf: BehaviouralFeatures,
  s: SensorFeatures,
  sensor_reported_at: Date,
  now: Date,
): BehaviouralFeatures {
  // A browser clock that claims more time on the page than the server saw pass
  // is not believed: the server's measurement wins.
  const seconds_on_page =
    s.server_seconds !== null && s.client_seconds > s.server_seconds + 10 ? s.server_seconds : s.client_seconds;
  return {
    ...tf,
    bot_detected: null,
    input_methods: s.input_methods,
    typed: s.typed,
    autofilled: s.autofilled,
    pasted: s.pasted,
    seconds_on_page,
    domain: s.domain,
    page_url: s.page_url,
    is_framed: null,
    is_mobile: s.is_mobile,
    browser_name: s.browser_name,
    os_name: s.os_name,
    ip: s.ip,
    geo_state: s.geo_state,
    geo_postal_code: s.geo_postal_code,
    geo_country_code: s.geo_country_code,
    age_seconds: Math.max(0, Math.round((now.getTime() - sensor_reported_at.getTime()) / 1000)),
    form_input_kpm: s.kpm,
    form_input_wpm: s.wpm,
    parse_notes: [...tf.parse_notes.filter((n) => !/insights/i.test(n)), "Behaviour from the first-party sensor"],
  };
}

export interface SensorComparison {
  typed_agrees: boolean | null;
  pasted_agrees: boolean | null;
  autofilled_agrees: boolean | null;
  kpm: { trustedform: number | null; sensor: number | null; ratio: number | null };
  wpm: { trustedform: number | null; sensor: number | null; ratio: number | null };
  seconds_on_page: { trustedform: number | null; sensor: number };
}

function agree(a: boolean | null, b: boolean): boolean | null {
  return a === null ? null : a === b;
}

function ratio(sensor: number | null, tf: number | null): number | null {
  return sensor === null || tf === null || tf === 0 ? null : round2(sensor / tf);
}

// How far the sensor's reading is from TrustedForm's on the same lead. This is
// what the shadow period measures before Insights can be switched off.
export function compare_with_trustedform(tf: BehaviouralFeatures, s: SensorFeatures): SensorComparison {
  return {
    typed_agrees: agree(tf.typed, s.typed),
    pasted_agrees: agree(tf.pasted, s.pasted),
    autofilled_agrees: agree(tf.autofilled, s.autofilled),
    kpm: { trustedform: tf.form_input_kpm, sensor: s.kpm, ratio: ratio(s.kpm, tf.form_input_kpm) },
    wpm: { trustedform: tf.form_input_wpm, sensor: s.wpm, ratio: ratio(s.wpm, tf.form_input_wpm) },
    seconds_on_page: { trustedform: tf.seconds_on_page, sensor: s.client_seconds },
  };
}
