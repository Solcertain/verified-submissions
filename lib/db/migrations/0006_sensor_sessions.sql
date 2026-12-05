-- First-party behaviour sensor sessions (see artifacts/api-server/src/sensor).
--
-- One row per page view of a form carrying the sensor. The browser sends only
-- counts and timings: no keystrokes, no field values. The id is issued by the
-- API with a signed token, written into the form as vs_sensor_id, and forwarded
-- by Lead Prosper in the pre-ping so the scorer can find the row.
--
-- certificate_url is set the first time a lead claims the session, so the same
-- session presented for a second lead is visible.
--
-- Additive only: the code currently in production keeps working with this
-- applied.

create table if not exists sensor_sessions (
  id uuid primary key,
  started_at timestamptz not null,
  reported_at timestamptz not null default now(),
  reports integer not null default 1,
  final boolean not null default false,
  origin text,
  ip text,
  user_agent text,
  features_json jsonb not null,
  payload_json jsonb not null,
  certificate_url text,
  claimed_at timestamptz
);

create index if not exists sensor_sessions_reported_at_idx on sensor_sessions (reported_at);
create index if not exists sensor_sessions_certificate_url_idx on sensor_sessions (certificate_url);

alter table sensor_sessions enable row level security;
