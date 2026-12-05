# First-party behaviour sensor

Our own replacement for the TrustedForm Insights properties we pay for on every
lead (typing, paste, autofill, keys/words per minute, time on page, device,
IP and geo). The basic TrustedForm certificate stays: buyers want it as
independent consent evidence, and consent verification still comes from it.

Status: **shadow**. The sensor is scored side by side with Insights and changes
no lead's verdict until the comparison has been reviewed.

## How it works

1. The form page loads `https://<api-host>/api/sensor.js`.
2. The script calls `POST /api/sensor/start` and gets a session id plus a
   signed token (HMAC, 2 h expiry, bound to the page's origin). It writes the id
   into a hidden `vs_sensor_id` field in every form and into `window.VSSensor.id`.
3. It counts, per text field: keys pressed, Backspace/Delete, pastes and pasted
   length, drops, text inserted with and without a key press, composition
   (Android/IME), autofill, focus time, and the gaps between keys. Per page:
   pointer moves, touches, scrolls, tab switches, script-generated events,
   `navigator.webdriver`, screen and timezone. **It never records which keys
   were pressed or what a field contains** — only each field's length and word
   count at the end.
4. On submit, on page hide, and on `VSSensor.flush()` it posts the summary to
   `POST /api/sensor/session` (text/plain, no preflight). The server adds what
   it sees itself: IP, user agent, Vercel geo headers, and its own measure of
   time on page (token issue → report).
5. Lead Prosper forwards `vs_sensor_id` in the pre-ping. The scorer claims the
   session (freezing it), runs the sensor's shadow checks, rescores the lead on
   sensor data in place of Insights, and stores `score_json.sensor`:
   `features`, `comparison` (typed/pasted/autofill agreement, kpm/wpm ratio,
   seconds on page) and `sensor_only` (score, status, flags).

## Shadow checks (src/detectors/sensor.ts)

| Check | Fires when |
|---|---|
| `value_without_keys` | a field holds text no event put there, or text was "typed" with zero keys |
| `untrusted_input_events` | key/input events were dispatched by a script |
| `robotic_key_rhythm` | 20+ key gaps with variation under 0.15 |
| `webdriver_flag` | the browser reports automation control |
| `client_clock_mismatch` | the page claims 30 s+ more than the server saw |
| `no_pointer_activity` | desktop typing with no mouse movement |

Verified in a browser on 2026-12-05: an automation tool's "type" (text with no
key events — the pattern of the Oct 16 ChatGPT agent) was recorded as keyless
inserts, a value set by script as a silent field, and real key presses as keys
with their gaps. No field value reached the report.

## Turning it on

1. Apply migration `lib/db/migrations/0006_sensor_sessions.sql`.
2. Vercel env: `SENSOR_SECRET` (random, 32+ bytes). Optional
   `SENSOR_ALLOWED_ORIGINS` (comma list; default the two solarenergynerds.com
   origins). Without `SENSOR_SECRET` the endpoints answer 503 and nothing else
   changes.
3. Add the script tag to the SEN form (see the deploy-sen-form skill). If the
   form posts with JavaScript rather than a native submit, call
   `await VSSensor.flush()` before posting and include `VSSensor.id` as
   `vs_sensor_id`.
4. Lead Prosper: add `"vs_sensor_id": "{{vs_sensor_id}}"` to the pre-ping body
   and make sure the campaign stores the field.

## Cutting over (later, on the user's go)

Exit criteria for the shadow period: sensor session on ≥98% of own-form leads;
sensor kpm/wpm within ±15% of TrustedForm's on ≥90% of leads (or a stable,
explainable ratio to recalibrate thresholds against); no confirmed fraud that
Insights caught and the sensor missed. Then: score from `sensor_only_features`,
drop the Insights properties from the claim (the test pinning the 9 properties
changes with it), keep Insights for partner forms that lack the sensor.

## Limits

A client-side sensor can be imitated by a bot that runs the script and sends
invented counts — TrustedForm's script has the same limit. The signed token,
origin binding, server-side clock, freeze-on-claim and reuse detection raise the
cost. There is no per-IP rate limit in the app; use Vercel's firewall if the
endpoints are abused.
