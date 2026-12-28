// The repeatable verification report: what the engine saw, what it decided,
// and what happened to the leads afterwards. Pure — the rows come from
// report_store — so the same numbers can be rebuilt and tested.
//
// Only aggregates and ids leave this module. No name, email, phone or address
// is ever read here.

export interface ReportSubmission {
  id: string;
  received_at: Date;
  score: number | null;
  status: string | null;
  classification: string | null;
  model_version: string | null; // null = scored by the legacy model
  consent_verdict: string | null;
  risk_flags: string[];
  shadow_flags: string[];
  source: string; // lead_source when sent, else the certificate's site
  is_mobile: boolean | null;
  // The TrustedForm certificate id: not personal, and how a customer matches a
  // verdict to the lead in their own system.
  certificate_id?: string | null;
  // Stored before scores were kept in the current format; rescored from its
  // stored features under the current model for this report.
  rescored?: boolean;
  // First-party behaviour-sensor shadow coverage for this lead, read from
  // score_json.sensor. `present` = the lead carried a vs_sensor_id; `found` =
  // the scorer located the session; `usable` = found, not reused, final, and at
  // least one field filled (the sensor_usable test). Read-only — it only sizes
  // the coverage numbers used to decide when SENSOR_SCORING can turn on.
  sensor?: { present: boolean; found: boolean; usable: boolean } | null;
}

export interface ReportOutcome {
  analysis_id: string | null;
  outcome: string | null; // sold | unsold | returned | confirmed_fraud | confirmed_genuine
  return_category: string | null;
  recorded_at?: Date | null;
  // Operator labels carry the engine's decision as it was when the lead
  // arrived, so the proof cannot drift if the model changes.
  engine_status?: string | null;
  engine_score?: number | null;
  engine_flags?: string[] | null;
  scored_at?: Date | null;
}

export interface ConfirmedCase {
  id: string;
  label: "fraud" | "genuine";
  engine_result: "caught" | "missed" | "false_alarm" | "correctly_approved";
  score: number | null;
  status: string | null;
  flags: string[];
  scored_at: string;
  confirmed_at: string | null;
}

const BANDS: [string, number, number][] = [
  ["90–98", 90, 100],
  ["80–89", 80, 89],
  ["62–79", 62, 79],
  ["39–61", 39, 61],
  ["0–38", 0, 38],
];

const VERIFICATION_RETURNS = new Set(["fraud", "contact_invalid", "consent_dispute"]);

// Origins the first-party sensor runs on (the SENSOR_ALLOWED_ORIGINS default,
// normalised the same way report sources are — no leading www). Used only to
// size the own-form denominator for sensor coverage; partner forms carry no
// sensor and are excluded from that percentage.
const SENSOR_SOURCES = new Set(["solarenergynerds.com"]);

function count<T>(items: T[], key: (t: T) => string | null | undefined): Record<string, number> {
  const out: Record<string, number> = {};
  for (const item of items) {
    const k = key(item);
    if (k) out[k] = (out[k] ?? 0) + 1;
  }
  return Object.fromEntries(Object.entries(out).sort((a, b) => b[1] - a[1]));
}

function count_all(items: string[][]): Record<string, number> {
  return count(items.flat(), (x) => x);
}

function pct(n: number, d: number): string {
  return d === 0 ? "—" : `${Math.round((100 * n) / d)}%`;
}

export interface VerificationReport {
  period: { start: string; end: string; days: number };
  leads: {
    scored: number;
    current_model: number;
    rescored: number;
    legacy_model: number;
    by_status: Record<string, number>;
    by_classification: Record<string, number>;
    by_score_band: Record<string, number>;
    by_source: Record<string, number>;
    consent_verified: number;
    mobile: number;
  };
  risk_flags: Record<string, number>;
  shadow_flags: Record<string, number>;
  outcomes: {
    linked_leads: number;
    sold: number;
    unsold: number;
    returned: number;
    returns_by_category: Record<string, number>;
    verification_returns: number;
    // Of leads that sold, how many came back for a verification reason, by the
    // score they had when sold. This is the calibration readout.
    verification_return_rate_by_band: Record<string, { sold: number; verification_returns: number }>;
  };
  // Leads a person has confirmed as fraud or genuine, set against what the
  // engine decided at intake. This is the evidence the product rests on.
  confirmed: {
    fraud: number;
    caught: number;
    missed: number;
    genuine: number;
    false_alarms: number;
    cases: ConfirmedCase[];
  };
  // Leads the engine held back, for a person to look at. Ids only.
  held_back: { id: string; score: number | null; status: string | null; flags: string[] }[];
  // First-party behaviour-sensor coverage, read-only. The cutover to
  // SENSOR_SCORING=partial needs a usable sensor session on >=98% of own-form
  // leads, which `coverage_pct_own_form` measures. Partner-source leads have no
  // sensor, so they are excluded from that percentage (but counted in the
  // whole-book `coverage_pct_all` for context).
  sensor: {
    own_form_leads: number; // current-model leads from a sensor-capable origin
    own_form_with_usable_session: number; // of those, how many have a usable session
    coverage_pct_own_form: number | null; // the >=98% cutover metric (null if no own-form leads)
    with_session_id: number; // current-model leads that carried a vs_sensor_id (any source)
    session_found: number; // of those, sessions the scorer located
    usable: number; // usable sessions across all current-model leads (any source)
    coverage_pct_all: number; // usable / current-model leads
  };
  markdown: string;
}

export function build_report(
  subs: ReportSubmission[],
  outcomes: ReportOutcome[],
  period: { start: Date; end: Date },
): VerificationReport {
  const current = subs.filter((s) => s.model_version !== null);
  const band_of = (score: number | null) =>
    score === null ? null : (BANDS.find(([, lo, hi]) => score >= lo && score <= hi)?.[0] ?? null);

  const by_analysis = new Map<string, ReportOutcome[]>();
  for (const o of outcomes) {
    if (!o.analysis_id) continue;
    const list = by_analysis.get(o.analysis_id) ?? [];
    list.push(o);
    by_analysis.set(o.analysis_id, list);
  }
  const in_window = new Set(subs.map((s) => s.id));
  const linked = [...by_analysis.keys()].filter((id) => in_window.has(id));

  const returned_rows = outcomes.filter((o) => o.outcome === "returned" && o.analysis_id && in_window.has(o.analysis_id));

  const rate: VerificationReport["outcomes"]["verification_return_rate_by_band"] = {};
  for (const [band] of BANDS) rate[band] = { sold: 0, verification_returns: 0 };
  for (const s of current) {
    const outs = by_analysis.get(s.id) ?? [];
    const sold = outs.some((o) => o.outcome === "sold" || o.outcome === "returned");
    const band = band_of(s.score);
    if (!sold || !band) continue;
    rate[band]!.sold++;
    if (outs.some((o) => o.outcome === "returned" && VERIFICATION_RETURNS.has(o.return_category ?? ""))) {
      rate[band]!.verification_returns++;
    }
  }

  const held_back = current
    .filter((s) => s.status === "review" || s.status === "reject")
    .map((s) => ({ id: s.id, score: s.score, status: s.status, flags: s.risk_flags }));

  const confirmed = confirmed_cases(current, by_analysis);

  // First-party sensor coverage (read-only). Own-form leads are the cutover
  // denominator; partner-source leads carry no sensor and are left out of it.
  const own_form = current.filter((s) => SENSOR_SOURCES.has(s.source));
  const own_form_usable = own_form.filter((s) => s.sensor?.usable).length;
  const sensor = {
    own_form_leads: own_form.length,
    own_form_with_usable_session: own_form_usable,
    coverage_pct_own_form: own_form.length === 0 ? null : Math.round((100 * own_form_usable) / own_form.length),
    with_session_id: current.filter((s) => s.sensor?.present).length,
    session_found: current.filter((s) => s.sensor?.found).length,
    usable: current.filter((s) => s.sensor?.usable).length,
    coverage_pct_all: current.length === 0 ? 0 : Math.round((100 * current.filter((s) => s.sensor?.usable).length) / current.length),
  };

  const days = Math.max(1, Math.round((period.end.getTime() - period.start.getTime()) / 86_400_000));

  const report: Omit<VerificationReport, "markdown"> = {
    period: { start: period.start.toISOString().slice(0, 10), end: period.end.toISOString().slice(0, 10), days },
    leads: {
      scored: subs.length,
      current_model: current.length,
      rescored: current.filter((s) => s.rescored).length,
      legacy_model: subs.length - current.length,
      by_status: count(current, (s) => s.status),
      by_classification: count(current, (s) => s.classification),
      by_score_band: count(current, (s) => band_of(s.score)),
      by_source: count(subs, (s) => s.source),
      consent_verified: current.filter((s) => s.consent_verdict === "VERIFIED").length,
      mobile: current.filter((s) => s.is_mobile === true).length,
    },
    risk_flags: count_all(current.map((s) => s.risk_flags)),
    shadow_flags: count_all(current.map((s) => s.shadow_flags)),
    outcomes: {
      linked_leads: linked.length,
      sold: linked.filter((id) => by_analysis.get(id)!.some((o) => o.outcome === "sold")).length,
      unsold: linked.filter((id) => by_analysis.get(id)!.some((o) => o.outcome === "unsold")).length,
      returned: returned_rows.length,
      returns_by_category: count(returned_rows, (o) => o.return_category),
      verification_returns: returned_rows.filter((o) => VERIFICATION_RETURNS.has(o.return_category ?? "")).length,
      verification_return_rate_by_band: rate,
    },
    confirmed: {
      fraud: confirmed.filter((c) => c.label === "fraud").length,
      caught: confirmed.filter((c) => c.engine_result === "caught").length,
      missed: confirmed.filter((c) => c.engine_result === "missed").length,
      genuine: confirmed.filter((c) => c.label === "genuine").length,
      false_alarms: confirmed.filter((c) => c.engine_result === "false_alarm").length,
      cases: confirmed,
    },
    held_back,
    sensor,
  };

  return { ...report, markdown: to_markdown(report) };
}

const HELD_BACK = new Set(["review", "reject"]);
const LABELS: Record<string, "fraud" | "genuine"> = { confirmed_fraud: "fraud", confirmed_genuine: "genuine" };

// One verdict per lead: if a lead was relabelled, the latest label stands.
function confirmed_cases(subs: ReportSubmission[], by_analysis: Map<string, ReportOutcome[]>): ConfirmedCase[] {
  const out: ConfirmedCase[] = [];
  for (const s of subs) {
    const labels = (by_analysis.get(s.id) ?? [])
      .filter((o) => o.outcome && LABELS[o.outcome])
      .sort((a, b) => (a.recorded_at?.getTime() ?? 0) - (b.recorded_at?.getTime() ?? 0));
    const latest = labels[labels.length - 1];
    if (!latest) continue;
    const label = LABELS[latest.outcome!]!;
    const status = latest.engine_status ?? s.status;
    const held = HELD_BACK.has(status ?? "");
    out.push({
      id: s.id,
      label,
      engine_result: label === "fraud" ? (held ? "caught" : "missed") : held ? "false_alarm" : "correctly_approved",
      score: latest.engine_score ?? s.score,
      status,
      flags: latest.engine_flags ?? s.risk_flags,
      scored_at: (latest.scored_at ?? s.received_at).toISOString(),
      confirmed_at: latest.recorded_at ? latest.recorded_at.toISOString() : null,
    });
  }
  return out.sort((a, b) => b.scored_at.localeCompare(a.scored_at));
}

function when(iso: string | null): string {
  return iso ? `${iso.slice(0, 16).replace("T", " ")} UTC` : "—";
}

const RESULT_TEXT: Record<ConfirmedCase["engine_result"], string> = {
  caught: "**Caught**",
  missed: "**Missed**",
  false_alarm: "False alarm",
  correctly_approved: "Correctly approved",
};

// Once enough leads carry a person's verdict, each engine flag can be judged:
// of the labelled leads it fired on, how many were really fraud. Below the
// threshold the numbers are too few to mean anything, so nothing is printed.
export const FLAG_ACCURACY_MIN_LABELS = 10;

export function flag_accuracy_lines(cases: VerificationReport["confirmed"]["cases"]): string[] {
  if (cases.length < FLAG_ACCURACY_MIN_LABELS) return [];
  const per = new Map<string, { fraud: number; genuine: number }>();
  for (const k of cases) {
    for (const flag of k.flags) {
      const t = per.get(flag) ?? { fraud: 0, genuine: 0 };
      t[k.label] += 1;
      per.set(flag, t);
    }
  }
  if (per.size === 0) return [];
  const rows = [...per.entries()].sort((a, b) => b[1].fraud + b[1].genuine - (a[1].fraud + a[1].genuine));
  return [
    "",
    "| Flag | Labelled leads it fired on | Really fraud |",
    "|---|---|---|",
    ...rows.map(([flag, t]) => {
      const n = t.fraud + t.genuine;
      return `| \`${flag}\` | ${n} | ${t.fraud} (${Math.round((100 * t.fraud) / n)}%) |`;
    }),
  ];
}

function confirmed_markdown(c: VerificationReport["confirmed"]): string {
  if (c.cases.length === 0) return "_No leads confirmed by a person in this period yet._\n";
  const lines: string[] = [];
  if (c.fraud) {
    lines.push(
      `- **${c.caught} of ${c.fraud} confirmed fraud leads were held back by the engine when they arrived**${c.missed ? `; ${c.missed} got through` : ""}.`,
    );
  }
  if (c.genuine) lines.push(`- ${c.genuine} leads confirmed genuine; ${c.false_alarms} of them had been held back for review.`);
  lines.push(...flag_accuracy_lines(c.cases));
  lines.push("");
  for (const k of c.cases) {
    const why = k.flags.map((f) => `\`${f}\`${FLAG_MEANING[f] ? ` (${FLAG_MEANING[f]})` : ""}`).join("; ");
    lines.push(
      `- ${RESULT_TEXT[k.engine_result]} — \`${k.id.slice(0, 8)}\`, confirmed ${k.label}. Scored ${k.score ?? "—"} and ${k.status ?? "—"} at ${when(k.scored_at)}; confirmed ${when(k.confirmed_at)}.${why ? ` Why: ${why}.` : ""}`,
    );
  }
  return lines.join("\n") + "\n";
}

const FLAG_MEANING: Record<string, string> = {
  synthetic_typing: "text appeared without matching keystrokes, or at machine speed — a person cannot type that way",
  repeat_submission: "the same phone or email already came in on another lead within 90 days",
  keyboard_word_insertion: "words inserted faster than keys at human speed — phone predictive or swipe typing",
  automation_environment: "a desktop Linux machine on an imprecise IP — the shape of a cloud-hosted browser",
  superhuman_typing_speed: "typing faster than any person sustains",
  stale_certificate: "consent captured long before the lead was sold",
  certificate_reused: "one consent certificate attached to more than one lead",
  certificate_page_mismatch: "consent captured on a different website than the lead claims",
  consent_language_missing: "the disclosure lacks the required TCPA phrasing",
  bot_detected: "TrustedForm's own bot check failed",
  no_typing_observed: "the form was filled without any typing",
  pasted_input: "at least one field was pasted",
  instant_submission: "submitted too fast to have been read",
  brief_session: "a very short session",
  placeholder_name: "a placeholder or test name",
  disposable_email: "a throwaway email address",
  ip_state_mismatch: "a home or office connection in a different state from the address",
  phone_unverified: "Lead Prosper's phone validation failed",
};

function table(rows: [string, string | number][], head: [string, string]): string {
  if (rows.length === 0) return "_None._\n";
  return [`| ${head[0]} | ${head[1]} |`, "|---|---|", ...rows.map(([a, b]) => `| ${a} | ${b} |`)].join("\n") + "\n";
}

function to_markdown(r: Omit<VerificationReport, "markdown">): string {
  const L = r.leads;
  const S = r.sensor;
  const approved = L.by_status["approved"] ?? 0;
  const review = L.by_status["review"] ?? 0;
  const reject = L.by_status["reject"] ?? 0;
  const flag_rows = Object.entries(r.risk_flags).map(
    ([f, n]) => [`\`${f}\` — ${FLAG_MEANING[f] ?? ""}`, `${n} (${pct(n, L.current_model)})`] as [string, string],
  );
  const shadow_rows = Object.entries(r.shadow_flags).map(
    ([f, n]) => [`\`${f}\` — ${FLAG_MEANING[f] ?? ""}`, `${n} (${pct(n, L.current_model)})`] as [string, string],
  );
  const band_rows = Object.entries(r.outcomes.verification_return_rate_by_band)
    .filter(([, v]) => v.sold > 0)
    .map(([b, v]) => [b, `${v.verification_returns} of ${v.sold} sold (${pct(v.verification_returns, v.sold)})`] as [string, string]);

  return `# Verification report — ${r.period.start} to ${r.period.end}

## Headline
- **${L.scored} leads scored**, ${L.current_model} under the current model${L.rescored ? ` (${L.rescored} of them rescored from stored data)` : ""}${L.legacy_model ? `; ${L.legacy_model} with no stored data to rescore` : ""}.
- **${approved} approved, ${review} sent to review, ${reject} rejected** — ${pct(review + reject, L.current_model)} held back.
- **Consent verified on ${L.consent_verified} (${pct(L.consent_verified, L.current_model)})** — the disclosure matched the approved language on file.
${r.confirmed.fraud ? `- **Confirmed fraud: ${r.confirmed.caught} of ${r.confirmed.fraud} caught at intake.**\n` : ""}- **${r.outcomes.returned} returns**, of which **${r.outcomes.verification_returns}** were verification problems (fraud, bad contact, consent)${r.outcomes.returned > r.outcomes.verification_returns ? `; the other ${r.outcomes.returned - r.outcomes.verification_returns} were duplicates, territory or fit` : ""}.

## Confirmed by a person
${confirmed_markdown(r.confirmed)}
## Where leads came from
${table(Object.entries(L.by_source), ["Source", "Leads"])}
${L.mobile} of ${L.current_model} on phones.

## Scores
${table(Object.entries(L.by_score_band), ["Score band", "Leads"])}
## What the engine caught
Each flag, and why it matters:

${table(flag_rows, ["Finding", "Leads"])}
## Checks being measured (shadow — no effect on any lead yet)
${table(shadow_rows, ["Finding", "Leads"])}
## First-party sensor coverage (shadow)
- Usable sensor session on **${S.own_form_with_usable_session} of ${S.own_form_leads} own-form leads (${pct(S.own_form_with_usable_session, S.own_form_leads)})** — the cutover to \`SENSOR_SCORING=partial\` wants ≥98%.
- ${S.with_session_id} leads carried a sensor id; ${S.session_found} sessions were found; ${S.usable} usable across all ${L.current_model} scored leads (${S.coverage_pct_all}%).

## What happened afterwards
- ${r.outcomes.linked_leads} leads have a recorded outcome: ${r.outcomes.sold} sold, ${r.outcomes.unsold} unsold, ${r.outcomes.returned} returned.

${table(Object.entries(r.outcomes.returns_by_category), ["Return reason", "Count"])}
### Verification returns by score at sale
${band_rows.length ? table(band_rows, ["Score band", "Came back for a verification reason"]) : "_Not enough sold leads with outcomes yet._\n"}
## Held back for review
${r.held_back.length ? r.held_back.map((h) => `- \`${h.id.slice(0, 8)}\` — ${h.score} ${h.status}${h.flags.length ? `: ${h.flags.join(", ")}` : ""}`).join("\n") : "_None._"}
`;
}
