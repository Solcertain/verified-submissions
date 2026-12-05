import { randomUUID } from "node:crypto";
import express, { Router, type Request, type Response } from "express";
import { sign_token, verify_token } from "../lib/crypto.js";
import { logger } from "../lib/logger.js";
import { SENSOR_SCRIPT } from "../sensor/client_script.js";
import { parse_sensor_payload, summarize_sensor } from "../sensor/features.js";
import { save_sensor_report } from "../sensor/store.js";

// The first-party behaviour sensor's three endpoints. They are called from the
// open internet by our own form pages, so none takes an API key; instead:
//
//   - only listed form origins may start or report a session
//   - a session id is only accepted with the signed token issued for it, and
//     the token expires, so ids cannot be invented or reused days later
//   - the server measures time on page itself (token issue → report), so a
//     faked browser clock shows up (client_clock_mismatch)
//   - a session is frozen once a lead claims it
//
// A determined bot can still run the script and send made-up counts. That is
// the same limit every client-side sensor, TrustedForm's included, lives with;
// the server-side checks above raise the cost of doing it convincingly.

const router = Router();

const TOKEN_TTL_SECONDS = 2 * 60 * 60;
const DEFAULT_ORIGINS = ["https://solarenergynerds.com", "https://www.solarenergynerds.com"];

function sensor_secret(): string | null {
  return process.env["SENSOR_SECRET"] || null;
}

function allowed_origins(): string[] {
  const raw = process.env["SENSOR_ALLOWED_ORIGINS"];
  return raw
    ? raw
        .split(",")
        .map((o) => o.trim().replace(/\/$/, ""))
        .filter(Boolean)
    : DEFAULT_ORIGINS;
}

export function origin_allowed(origin: string | undefined): boolean {
  if (!origin) return false;
  if (allowed_origins().includes(origin)) return true;
  // Local development and the test page only, never in production.
  return process.env["NODE_ENV"] !== "production" && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
}

function header(req: Request, name: string): string | null {
  const v = req.headers[name];
  const s = Array.isArray(v) ? v[0] : v;
  return s && s.length > 0 ? s : null;
}

function client_ip(req: Request): string | null {
  const forwarded = header(req, "x-forwarded-for");
  return forwarded ? forwarded.split(",")[0]!.trim() : (header(req, "x-real-ip") ?? req.ip ?? null);
}

// Vercel sets these on every request at the edge.
function geo(req: Request) {
  const decode = (s: string | null) => (s ? decodeURIComponent(s) : null);
  return {
    geo_country_code: header(req, "x-vercel-ip-country"),
    geo_state: decode(header(req, "x-vercel-ip-country-region")),
    geo_postal_code: decode(header(req, "x-vercel-ip-postal-code")),
  };
}

// GET /api/sensor.js
router.get("/sensor.js", (_req: Request, res: Response) => {
  res.setHeader("Content-Type", "application/javascript; charset=utf-8");
  res.setHeader("Cache-Control", "public, max-age=300");
  res.send(SENSOR_SCRIPT);
});

// POST /api/sensor/start → { id, token }
router.post("/sensor/start", (req: Request, res: Response) => {
  const secret = sensor_secret();
  if (!secret) {
    res.status(503).json({ error: "Sensor is not configured" });
    return;
  }
  const origin = header(req, "origin") ?? undefined;
  if (!origin_allowed(origin)) {
    res.status(403).json({ error: "Origin not allowed" });
    return;
  }
  const id = randomUUID();
  const iat = Date.now();
  const token = sign_token({ sid: id, iat, o: origin, exp: Math.floor(iat / 1000) + TOKEN_TTL_SECONDS }, secret);
  res.status(200).json({ id, token });
});

// POST /api/sensor/session — the browser's summary, sent as text/plain so it
// needs no CORS preflight and still goes out while the page unloads.
router.post(
  "/sensor/session",
  express.text({ type: "*/*", limit: "64kb" }),
  async (req: Request, res: Response) => {
    const secret = sensor_secret();
    if (!secret) {
      res.status(503).json({ error: "Sensor is not configured" });
      return;
    }
    const origin = header(req, "origin") ?? undefined;
    if (!origin_allowed(origin)) {
      res.status(403).json({ error: "Origin not allowed" });
      return;
    }

    let body: unknown = req.body;
    if (typeof body === "string") {
      try {
        body = JSON.parse(body);
      } catch {
        res.status(400).json({ error: "Body is not JSON" });
        return;
      }
    }
    const token = typeof (body as Record<string, unknown> | null)?.["token"] === "string"
      ? ((body as Record<string, unknown>)["token"] as string)
      : "";
    const claims = verify_token<{ sid: string; iat: number; o: string; exp: number }>(token, secret);
    if (!claims || typeof claims.sid !== "string" || typeof claims.iat !== "number") {
      res.status(401).json({ error: "Invalid or expired sensor token" });
      return;
    }
    if (claims.o !== origin) {
      res.status(403).json({ error: "Token was issued to another origin" });
      return;
    }

    const payload = parse_sensor_payload(body);
    if (!payload) {
      res.status(400).json({ error: "Unrecognised sensor payload" });
      return;
    }

    const ip = client_ip(req);
    const user_agent = header(req, "user-agent");
    const features = summarize_sensor(payload, {
      server_seconds: Math.max(0, Math.round((Date.now() - claims.iat) / 1000)),
      ip,
      user_agent,
      ...geo(req),
    });

    const result = await save_sensor_report({
      id: claims.sid,
      started_at: new Date(claims.iat),
      origin: origin ?? null,
      ip,
      user_agent: user_agent ? user_agent.slice(0, 500) : null,
      payload,
      features,
    });
    if (result === "already_claimed") {
      res.status(409).json({ error: "Session already belongs to a lead" });
      return;
    }
    if (result === "error") {
      logger.warn({ sid: claims.sid }, "sensor: report not stored");
      res.status(500).json({ error: "Could not store sensor report" });
      return;
    }
    res.status(204).end();
  },
);

export default router;
