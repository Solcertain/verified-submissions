// The first-party behaviour sensor that runs on our own forms, served from
// GET /api/sensor.js. Kept as a string here rather than a static file because
// Vercel compiles this package file by file and ships no loose assets.
//
// What it records: counts and timings of keystrokes, pastes, drops, autofill,
// focus and pointer activity per field, and the time between keystrokes. What
// it never records: which keys were pressed or what any field contains. At the
// end it reads each text field's length and word count, nothing else.
//
// How a lead is tied to its session: on load the script asks the API for a
// session id and a signed token, writes the id into a hidden vs_sensor_id field
// in every form on the page (and window.VSSensor.id), and sends its summary on
// submit, on page hide, and whenever the page calls VSSensor.flush(). Lead
// Prosper forwards vs_sensor_id in the pre-ping, and the scorer looks it up.
//
// Usage on a form page:
//   <script src="https://<api-host>/api/sensor.js" async></script>
// Optional attributes: data-api (API origin, default the script's own origin),
// data-field (hidden field name, default vs_sensor_id).
//
// Plain ES5 on purpose: it has to run on every browser a lead might use, and
// it is shipped as-is with no build step.

export const SENSOR_SCRIPT_VERSION = 1;

export const SENSOR_SCRIPT = String.raw`(function () {
  "use strict";
  if (window.VSSensor) return;
  var script = document.currentScript;
  var api = (script && script.getAttribute("data-api")) || (script && script.src ? new URL(script.src).origin : "");
  var fieldName = (script && script.getAttribute("data-field")) || "vs_sensor_id";
  var perf = window.performance;
  function now() { return perf && perf.now ? perf.now() : Date.now(); }
  var t0 = now();
  var fields = {};
  var session = { pm: 0, tc: 0, sc: 0, vh: 0, ut: 0 };
  var lastKeyAt = -1e9;
  var lastPointer = 0;
  var sid = null, token = null, sends = 0, pending = null;

  function isText(el) {
    if (!el || !el.tagName) return false;
    // The SMS code box comes after the lead is submitted; pasting a code there is
    // not how the form was filled.
    if ((el.getAttribute("autocomplete") || "") === "one-time-code") return false;
    if (el.tagName === "TEXTAREA") return true;
    if (el.tagName !== "INPUT") return false;
    return /^(text|email|tel|number|search|url|password|)$/i.test(el.getAttribute("type") || "");
  }
  function keyOf(el) { return String(el.name || el.id || el.getAttribute("type") || "field").slice(0, 40); }
  function field(el) {
    var k = keyOf(el);
    if (!fields[k]) fields[k] = { n: k, k: 0, d: 0, p: 0, pc: 0, dr: 0, ik: 0, iu: 0, ic: 0, ia: 0, iv: [], ft: null, lt: null, lk: null, fo: 0, fm: 0, fs: null, ev: 0, len: 0, w: 0 };
    return fields[k];
  }
  function on(target, type, fn, opts) { target.addEventListener(type, fn, opts || true); }

  on(document, "keydown", function (e) {
    if (!e.isTrusted) session.ut++;
    var el = e.target;
    if (!isText(el)) return;
    var key = e.key || "";
    var editing = key === "Backspace" || key === "Delete";
    // Count keys that produce or remove text; skip Shift, arrows, Tab and the rest.
    if (key.length > 1 && !editing && key !== "Unidentified" && key !== "Process") return;
    if (e.ctrlKey || e.metaKey) return;
    var f = field(el), t = now();
    f.k++; f.ev++;
    if (editing) f.d++;
    if (f.lk !== null && f.iv.length < 300) f.iv.push(Math.round(t - f.lk));
    f.lk = t;
    if (f.ft === null) f.ft = t;
    f.lt = t;
    lastKeyAt = t;
  });

  on(document, "input", function (e) {
    if (!e.isTrusted) session.ut++;
    var el = e.target;
    if (!isText(el)) return;
    var f = field(el), type = e.inputType || "", keyed = now() - lastKeyAt < 150;
    f.ev++;
    remember(f, el);
    if (type === "insertFromPaste" || type === "insertFromDrop") return; // counted by paste/drop
    if (type === "insertCompositionText") { f.ic++; return; }
    if (type === "" || type === "insertReplacementText") { if (keyed) f.ik++; else f.ia++; return; }
    if (keyed) f.ik++; else f.iu++;
  });

  on(document, "paste", function (e) {
    if (!e.isTrusted) session.ut++;
    if (!isText(e.target)) return;
    var f = field(e.target), text = "";
    try { text = (e.clipboardData && e.clipboardData.getData("text")) || ""; } catch (err) {}
    f.p++; f.ev++; f.pc += text.length;
  });
  on(document, "drop", function (e) { if (isText(e.target)) { var f = field(e.target); f.dr++; f.ev++; } });
  on(document, "focusin", function (e) { if (isText(e.target)) { var f = field(e.target); f.fo++; f.fs = now(); } });
  on(document, "focusout", function (e) {
    if (!isText(e.target)) return;
    var f = field(e.target);
    remember(f, e.target);
    if (f.fs !== null) { f.fm += now() - f.fs; f.fs = null; }
  });
  on(document, "pointermove", function () { var t = now(); if (t - lastPointer > 100) { session.pm++; lastPointer = t; } }, { passive: true, capture: true });
  on(document, "touchstart", function () { session.tc++; }, { passive: true, capture: true });
  on(window, "scroll", function () { session.sc++; }, { passive: true, capture: true });

  function textFields() {
    var out = [], els = document.querySelectorAll("input, textarea");
    for (var i = 0; i < els.length; i++) if (isText(els[i])) out.push(els[i]);
    return out;
  }
  // Multi-step forms remove earlier steps' fields from the page, so each field's
  // length and word count are kept as it changes, not only read at the end.
  function remember(f, el) { var v = el.value || ""; f.len = v.length; f.w = words(v); }
  function words(v) { var m = String(v).trim().match(/\S+/g); return m ? m.length : 0; }

  function summary(final) {
    var t = now(), list = [], els = textFields(), seen = {}, k, f;
    function row(k, f, len, w) {
      var open = f && f.fs !== null ? t - f.fs : 0;
      return {
        n: k, len: len, w: w,
        k: f ? f.k : 0, d: f ? f.d : 0, p: f ? f.p : 0, pc: f ? f.pc : 0, dr: f ? f.dr : 0,
        ik: f ? f.ik : 0, iu: f ? f.iu : 0, ic: f ? f.ic : 0, ia: f ? f.ia : 0,
        iv: f ? f.iv : [], ft: f && f.ft !== null ? Math.round(f.ft - t0) : null,
        lt: f && f.lt !== null ? Math.round(f.lt - t0) : null,
        fo: f ? f.fo : 0, fm: f ? Math.round(f.fm + open) : 0, ev: f ? f.ev : 0
      };
    }
    // Fields on the page now, read directly (this is what catches a value set by script).
    for (var i = 0; i < els.length; i++) {
      var v = els[i].value || "";
      k = keyOf(els[i]);
      if (k === fieldName || seen[k]) continue;
      seen[k] = 1;
      list.push(row(k, fields[k], v.length, words(v)));
    }
    // Fields from earlier steps that are no longer on the page.
    for (k in fields) {
      if (!Object.prototype.hasOwnProperty.call(fields, k) || seen[k] || k === fieldName) continue;
      f = fields[k];
      list.push(row(k, f, f.len, f.w));
    }
    var nav = navigator, scr = window.screen || {};
    var tz = null;
    try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || null; } catch (err) {}
    return {
      v: 1, token: token, final: !!final, ms: Math.round(t - t0), f: list, s: session,
      env: {
        wd: nav.webdriver === true, tp: nav.maxTouchPoints || 0, lang: nav.language || null,
        hc: nav.hardwareConcurrency || null, sw: scr.width || null, sh: scr.height || null,
        vw: window.innerWidth || null, vh: window.innerHeight || null, dpr: window.devicePixelRatio || null, tz: tz
      },
      page: location.origin + location.pathname
    };
  }

  function send(final) {
    if (!token) return;
    var body = JSON.stringify(summary(final));
    sends++;
    var url = api + "/api/sensor/session";
    // text/plain keeps this a simple request: no CORS preflight, so it still
    // goes out while the page is unloading.
    if (final === "unload" && navigator.sendBeacon) {
      navigator.sendBeacon(url, new Blob([body], { type: "text/plain" }));
      return;
    }
    try {
      return fetch(url, { method: "POST", body: body, headers: { "Content-Type": "text/plain" }, keepalive: true, credentials: "omit" });
    } catch (err) {}
  }

  function stamp() {
    if (!sid) return;
    var forms = document.forms;
    for (var i = 0; i < forms.length; i++) {
      var input = forms[i].querySelector('input[name="' + fieldName + '"]');
      if (!input) {
        input = document.createElement("input");
        input.type = "hidden";
        input.name = fieldName;
        forms[i].appendChild(input);
      }
      input.value = sid;
    }
  }

  on(document, "submit", function () { send(true); });
  on(document, "click", function (e) {
    var el = e.target && e.target.closest ? e.target.closest('button, input[type="submit"]') : null;
    if (el && (el.type === "submit" || el.getAttribute("type") === null)) send(false);
  });
  on(document, "visibilitychange", function () {
    if (document.visibilityState === "hidden") { session.vh++; send("unload"); }
  });
  on(window, "pagehide", function () { send("unload"); });

  pending = fetch(api + "/api/sensor/start", { method: "POST", headers: { "Content-Type": "text/plain" }, body: "{}", credentials: "omit" })
    .then(function (r) { return r.ok ? r.json() : null; })
    .then(function (j) {
      if (!j || !j.id) return null;
      sid = j.id; token = j.token;
      window.VSSensor.id = sid;
      stamp();
      if (window.MutationObserver) new MutationObserver(stamp).observe(document.documentElement, { childList: true, subtree: true });
      return sid;
    })
    ["catch"](function () { return null; });

  window.VSSensor = {
    id: null,
    // Resolves to the session id once known, so a form can wait for it.
    ready: function () { return pending; },
    // Send the summary now, e.g. just before a single-page form posts its data.
    flush: function () { return pending.then(function () { return send(true); }); },
    sends: function () { return sends; }
  };
})();`;
