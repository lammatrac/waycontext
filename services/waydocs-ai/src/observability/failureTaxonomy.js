/**
 * Failure taxonomy & observability consolidation (§15, §6.2.5, §6.2.8;
 * this phase's item 4).
 *
 * §6.2.5 ("Failure & Error Taxonomy") and §6.2.8 ("Observability") are
 * both explicit `NOTE [MISSING]` in this phase's own spec slice: no error
 * taxonomy, retry policy, timeout behavior, metrics, logs, traces,
 * alerts, or dashboards are established by the sources. §15 similarly
 * establishes no unit/integration/regression test *requirements*. This
 * module therefore does not invent a logging framework, a metrics
 * exporter, or a closed taxonomy enum imposed retroactively on phases
 * that already shipped their own error classes -- it only *consolidates*
 * what Phases 1/3/5/6/7/8/9/10 already built (each phase's own `Error`
 * subclass + `.details.reason` convention, confirmed by reading every
 * module in this package) into one lookup table plus a uniform,
 * never-throwing classifier, and extends Phase 2's existing
 * `run.history`/`updateRun` surface -- the only durable, already-
 * established observability mechanism in this system -- with one small
 * additive run-record field (`lastFailure`), rather than building
 * anything new.
 *
 * Deliberately NOT retrofitted into Phase 3/5/9's own modules: none of
 * `guardrails.js`, `credentialStore.js`, or `approvalGate.js` call
 * `updateRun` themselves -- their thrown errors are always caught and
 * recorded by a caller (Phase 6's `executor.js`, for 3/5; Phase 9's own
 * `run.approvals[]` already records every gate decision durably, so
 * nothing new is needed there -- see contracts.md, Phase 9, "What Phase
 * 10 needs from this phase"). `buildFailurePatch` is spread into
 * `executor.js`'s and `fixtureReset.js`'s existing `updateRun` calls
 * instead, which covers the taxonomy end-to-end without touching
 * already-shipped, already-tested modules that don't need it.
 */

/**
 * Every structured `Error` subclass shipped across this package, keyed by
 * `err.name` (which every one of them sets to its own class name in its
 * constructor). `source`/`phase` are informational only -- for a human or
 * a future dashboard to trace a failure class back to the module/phase
 * that owns it, never used to change behavior.
 */
export const FAILURE_TAXONOMY = Object.freeze({
  GuardrailViolation: { source: "safety/guardrails.js", phase: 3 },
  OutlineGenerationError: { source: "outline/outlineGenerator.js", phase: 4 },
  CredentialResolutionError: { source: "secrets/credentialStore.js", phase: 5 },
  ExecutionError: { source: "execution/executor.js", phase: 6 },
  TtsSynthesisError: { source: "narration/ttsProvider.js", phase: 7 },
  AssemblyError: { source: "assembly/*.js", phase: 8 },
  ApprovalError: { source: "approval/approvalGate.js", phase: 9 },
  FixtureResetError: { source: "safety/fixtureReset.js", phase: 10 },
  ReplanTriggerError: { source: "execution/replanTrigger.js", phase: 10 },
  PlanningError: { source: "planning/planner.js", phase: null },
});

/**
 * Classifies any error into a uniform shape:
 * `{ class, reason, known, phase }`. Never throws, including on
 * `null`/`undefined`. `reason` prefers the structured `.details.reason`
 * convention every taxonomy class uses, else falls back to `.message`,
 * else the class name itself.
 */
export function classifyError(err) {
  if (!err) {
    return { class: "unknown", reason: "unknown", known: false, phase: null };
  }
  const className = err.name || (err.constructor && err.constructor.name) || "Error";
  const known = Object.prototype.hasOwnProperty.call(FAILURE_TAXONOMY, className);
  const reason = (err.details && err.details.reason) || err.message || className;
  return { class: className, reason, known, phase: known ? FAILURE_TAXONOMY[className].phase : null };
}

/**
 * Builds an additive run-record patch recording a structured failure --
 * spread into an existing `updateRun` patch alongside whatever
 * `status`/`stage`/`failureReason` fields the caller already sets. Never
 * includes a resolved secret/credential value: it only ever carries
 * `class`/`reason`/`message`/`at`, and callers (executor.js, per Phase
 * 5's contract) are already responsible for redacting `err.message`
 * before constructing an error on a credential-derived step, so nothing
 * new leaks here.
 */
export function buildFailurePatch(err) {
  const classified = classifyError(err);
  return {
    lastFailure: {
      class: classified.class,
      reason: classified.reason,
      message: (err && err.message) || null,
      at: new Date().toISOString(),
    },
  };
}
