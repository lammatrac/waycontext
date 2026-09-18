/**
 * Q-003 + Q-008(guardrail-half) safety guardrails (REQ-014, REQ-015,
 * AC-007, EDGE-002, §10 Security).
 *
 * These are pure, synchronous precondition/gate functions with no side
 * effects of their own -- deliberately dependency-free so Phase 6's
 * Playwright runner (not built yet) can call them before it exists to
 * satisfy this contract, and so this module doesn't have to know about
 * Playwright, an approval store, or a reset-hook implementation.
 *
 * Two independent Q-003 mechanisms, per §19.1's proposed resolution
 * (adopted as-is -- see contracts.md, Phase 3):
 *   1. A staging-URL allowlist, checked against every `goto` step's URL
 *      -- makes AC-007 observable. Fails closed: an empty/unset allowlist
 *      means nothing is staging, so nothing runs.
 *   2. Destructive actions (delete/publish/payment, per REQ-015 and
 *      EDGE-002's "Delete property" example) are permitted only when the
 *      caller asserts the plan has been through human approval --
 *      reframes REQ-015 from a blanket AI-judgment ban to a plan-review
 *      control, resolving the EDGE-002 tension.
 *
 * Q-008's guardrail half: a run must have had its fixture/seed data reset
 * before it's allowed to proceed (`run.fixturesReset === true`). This
 * module only checks the flag -- the reset hook itself, and setting the
 * flag, is Phase 10's responsibility.
 */
import { URL } from "node:url";

export class GuardrailViolation extends Error {
  constructor(reason, details = {}) {
    super(reason);
    this.name = "GuardrailViolation";
    this.details = details;
  }
}

// --- Q-003 mechanism 1: staging-URL allowlist ------------------------------

function matchesAllowlistEntry(hostname, pattern) {
  if (pattern.startsWith("*.")) {
    const suffix = pattern.slice(1); // ".staging.example.com"
    return hostname.endsWith(suffix) && hostname.length > suffix.length;
  }
  return hostname === pattern;
}

/** Whether `url`'s hostname matches an entry in `allowlist`. Fails closed. */
export function isStagingUrl(url, allowlist) {
  if (!allowlist || allowlist.length === 0) return false;

  let hostname;
  try {
    hostname = new URL(url).hostname;
  } catch {
    return false;
  }

  return allowlist.some((pattern) => matchesAllowlistEntry(hostname, pattern));
}

/** Throws GuardrailViolation if `url` is not on the staging allowlist (AC-007). */
export function assertStagingTarget(url, allowlist) {
  if (!isStagingUrl(url, allowlist)) {
    throw new GuardrailViolation(
      `refusing to run: target "${url}" is not on the configured staging allowlist (REQ-014, AC-007)`,
      { url, allowlist: allowlist || [] },
    );
  }
}

/**
 * Resolves the staging allowlist from an explicit `options.allowlist`
 * array, else the `WAYDOCS_AI_STAGING_ALLOWLIST` env var (comma-
 * separated), else an empty array -- mirroring `runStore.js`'s
 * `WAYDOCS_AI_RUNS_DIR` convention for this package's config.
 */
export function loadStagingAllowlist(options) {
  if (options && Array.isArray(options.allowlist)) return options.allowlist;

  const raw = process.env.WAYDOCS_AI_STAGING_ALLOWLIST;
  if (!raw) return [];
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

// --- Q-003 mechanism 2: destructive actions require an approved plan ------

// Covers REQ-015's own examples ("delete") and EDGE-002's "Delete
// property", plus the § 19.1 categories named for Q-003 (delete, publish,
// payment). Intentionally a keyword heuristic, not a closed enum -- the
// schema (Phase 1) has no explicit "destructive" flag on a step, so this
// is the only signal available without a schema change.
const DEFAULT_DESTRUCTIVE_PATTERN =
  /\b(delete|remove|destroy|cancel|refund)\b|\bpublish\b|\b(pay|charge|purchase|checkout|order)\b/i;

/**
 * Whether `step` reads as a destructive action (delete/publish/payment --
 * REQ-015, EDGE-002). A heuristic keyword match over the step's
 * human-visible text (`target`/`value`/`narration`), since the schema
 * carries no explicit destructive flag. `pattern` is overridable per
 * project/caller if the default proves too broad/narrow.
 */
export function isDestructiveStep(step, pattern = DEFAULT_DESTRUCTIVE_PATTERN) {
  if (!step) return false;
  const haystack = [step.target, step.value, step.narration].filter(Boolean).join(" ");
  return pattern.test(haystack);
}

/**
 * Throws GuardrailViolation if `step` is destructive (see
 * `isDestructiveStep`) and the caller has not asserted `planApproved` --
 * REQ-015 reframed as a plan-review control (Q-003), not a blanket
 * AI-judgment ban, so EDGE-002's approved "Delete property" step is
 * permitted while an unapproved one is not. This is the gate Phase 6's
 * runner is expected to call before executing *each* step.
 */
export function assertStepPermitted(step, { planApproved, index } = {}) {
  if (isDestructiveStep(step) && planApproved !== true) {
    const label = [step && step.action, step && step.target].filter(Boolean).join(" ");
    throw new GuardrailViolation(
      `refusing to execute step${index === undefined ? "" : ` ${index}`} ("${label}"): destructive actions ` +
        "are only permitted when explicitly present in a human-approved plan (Q-003, REQ-015, EDGE-002)",
      { step, index },
    );
  }
}

// --- Q-008 guardrail half: fixture/seed reset precondition -----------------

/**
 * Throws GuardrailViolation unless `run.fixturesReset === true` (Q-008
 * guardrail precondition). Setting the flag is Phase 10's reset-hook's
 * job, not this module's -- this only checks it.
 */
export function assertFixturesReset(run) {
  if (!run || run.fixturesReset !== true) {
    throw new GuardrailViolation(
      "refusing to run: fixture/seed data has not been reset for this run (Q-008 precondition)",
      { runId: run && run.id },
    );
  }
}

// --- Combined run-start gate -----------------------------------------------

/**
 * The single precondition gate Phase 6's runner is expected to call once,
 * before executing any step of a validated `plan`: every `goto` step's
 * URL must be on the staging allowlist (AC-007 -- the plan's `goto` steps
 * are the only URLs it actually visits, since the run record's own
 * `target` field is a free-text description, not a URL), and the run's
 * fixtures must have been reset (Q-008 guardrail precondition). Throws
 * the first `GuardrailViolation` it finds. Per-step destructive-action
 * permission (`assertStepPermitted`) is checked separately, per step, as
 * the runner walks the plan.
 */
export function assertRunGuardrails({ plan, run, allowlist } = {}) {
  assertFixturesReset(run);
  for (const step of (plan && plan.steps) || []) {
    if (step.action === "goto") assertStagingTarget(step.url, allowlist);
  }
}
