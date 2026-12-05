import type { Detector } from "./types.js";
import { bot_check, input_method, keyboard_word_insertion, superhuman_typing, synthetic_typing } from "./input.js";
import { automation_environment } from "./environment.js";
import { session_duration } from "./session.js";
import { consent_language } from "./consent.js";
import { certificate_page_mismatch, certificate_reuse, stale_certificate } from "./certificate.js";
import {
  client_clock_mismatch,
  no_pointer_activity,
  robotic_key_rhythm,
  untrusted_input_events,
  value_without_keys,
  webdriver_flag,
} from "./sensor.js";
import { disposable_email, ip_state_mismatch, phone_unverified, placeholder_name, repeat_submission } from "./plausibility.js";

// Every check the engine runs, in order. Order only affects the order of
// sentences in vs_reason, never the score.
//
// To add a check: write it in the matching family file, add it here with
// status "shadow", watch its shadow_findings on live traffic, then promote it
// to "active" in a new MODEL_VERSION. See docs/BOT_LAB.md.
export const DETECTORS: readonly Detector[] = [
  bot_check,
  input_method,
  superhuman_typing,
  synthetic_typing,
  automation_environment,
  session_duration,
  consent_language,
  stale_certificate,
  certificate_reuse,
  certificate_page_mismatch,
  // Active since 0.5.
  repeat_submission,
  // Shadow since 2026-10-17: measured on live traffic, not yet scored.
  placeholder_name,
  disposable_email,
  ip_state_mismatch,
  phone_unverified,
  // Shadow since 0.5: the slow half of the old synthetic_typing rule.
  keyboard_word_insertion,
  // Shadow: the first-party sensor's own checks. Silent without a sensor session.
  value_without_keys,
  untrusted_input_events,
  robotic_key_rhythm,
  webdriver_flag,
  client_clock_mismatch,
  no_pointer_activity,
];
