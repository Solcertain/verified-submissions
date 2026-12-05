import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { pgTable, text, uuid, timestamp, jsonb, integer, boolean } from "drizzle-orm/pg-core";
import { and, eq, isNull, sql } from "drizzle-orm";
import pg from "pg";
import { logger } from "../lib/logger.js";
import type { SensorFeatures, SensorPayload } from "./features.js";

// Sensor sessions (migration 0006). Declared here, like submission_store, so
// Vercel's file-by-file build never has to load @workspace/db.

export const sensorSessionsTable = pgTable("sensor_sessions", {
  id: uuid("id").primaryKey(),
  started_at: timestamp("started_at", { withTimezone: true }).notNull(),
  reported_at: timestamp("reported_at", { withTimezone: true }).defaultNow().notNull(),
  reports: integer("reports").notNull().default(1),
  final: boolean("final").notNull().default(false),
  origin: text("origin"),
  ip: text("ip"),
  user_agent: text("user_agent"),
  features_json: jsonb("features_json").notNull(),
  payload_json: jsonb("payload_json").notNull(),
  certificate_url: text("certificate_url"),
  claimed_at: timestamp("claimed_at", { withTimezone: true }),
});

export type SensorSession = typeof sensorSessionsTable.$inferSelect;

const schema = { sensorSessionsTable };
let db: NodePgDatabase<typeof schema> | undefined;

function getDb(): NodePgDatabase<typeof schema> {
  if (db) return db;
  const url = process.env["DATABASE_URL"];
  if (!url) throw new Error("DATABASE_URL must be set.");
  db = drizzle(new pg.Pool({ connectionString: url }), { schema });
  return db;
}

export interface SensorReport {
  id: string;
  started_at: Date;
  origin: string | null;
  ip: string | null;
  user_agent: string | null;
  payload: SensorPayload;
  features: SensorFeatures;
}

export type SaveResult = "saved" | "already_claimed" | "error";

// Each report replaces the last: the browser sends a fuller picture each time.
// Once a lead has claimed the session it is frozen, so nothing can be changed
// after the score was taken.
export async function save_sensor_report(r: SensorReport): Promise<SaveResult> {
  try {
    const rows = await getDb()
      .insert(sensorSessionsTable)
      .values({
        id: r.id,
        started_at: r.started_at,
        origin: r.origin,
        ip: r.ip,
        user_agent: r.user_agent,
        final: r.payload.final,
        features_json: r.features,
        payload_json: r.payload,
      })
      .onConflictDoUpdate({
        target: sensorSessionsTable.id,
        set: {
          reported_at: sql`now()`,
          reports: sql`${sensorSessionsTable.reports} + 1`,
          final: sql`${sensorSessionsTable.final} or ${r.payload.final}`,
          ip: r.ip,
          user_agent: r.user_agent,
          features_json: r.features,
          payload_json: r.payload,
        },
        setWhere: isNull(sensorSessionsTable.certificate_url),
      })
      .returning({ id: sensorSessionsTable.id });
    return rows.length > 0 ? "saved" : "already_claimed";
  } catch (err) {
    logger.error({ err }, "sensor: failed to save report");
    return "error";
  }
}

export interface ClaimedSensorSession {
  session: SensorSession;
  // Another lead's certificate claimed this session first.
  reused: boolean;
}

// Looks the session up for scoring and records which certificate it belongs
// to. Never throws: a sensor problem must not fail a lead.
export async function claim_sensor_session(
  id: string,
  certificate_url: string,
): Promise<ClaimedSensorSession | null> {
  try {
    const client = getDb();
    await client
      .update(sensorSessionsTable)
      .set({ certificate_url, claimed_at: sql`now()` })
      .where(and(eq(sensorSessionsTable.id, id), isNull(sensorSessionsTable.certificate_url)));
    const [session] = await client.select().from(sensorSessionsTable).where(eq(sensorSessionsTable.id, id)).limit(1);
    if (!session) return null;
    return { session, reused: session.certificate_url !== certificate_url };
  } catch (err) {
    logger.error({ err }, "sensor: failed to claim session");
    return null;
  }
}
