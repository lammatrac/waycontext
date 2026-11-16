/**
 * Narration-script builder (Phase 7, REQ-008).
 *
 * Turns a validated `tutorial-plan.json` (Phase 1's schema) into a
 * per-step narration script: one line per step, using `step.narration`
 * verbatim where the plan author supplied it, and a reasonable synthesized
 * fallback line where it's absent. This is the input to TTS synthesis
 * (`ttsProvider.js`) and, downstream, to Phase 8's caption generation
 * (captions inherit `language` per the Q-005 resolution — see
 * contracts.md).
 *
 * Security note (Phase 5's no-logging-a-secret precedent applied here):
 * the synthesized fallback text for a `type` step deliberately never
 * includes `step.value` or `step.credentialRef` — narration ends up in an
 * audio track and (via Phase 8) burned-in captions that ship in the
 * published video, so it must not leak whatever was typed.
 *
 * `plan` — a validated tutorial-plan.json (Phase 1's `validateTutorialPlan`
 * / `newTutorialPlan` output). Not re-validated here; callers are expected
 * to have already validated it (matches Phase 6's own integration pattern).
 */

/** One templated fallback line per plan-level action (goto/click/type). */
function synthesizeFallback(step) {
  switch (step.action) {
    case "goto":
      return `Navigate to ${step.url}.`;
    case "click":
      return `Click "${step.target}".`;
    case "type":
      return `Enter information into "${step.target}".`;
    default:
      // Unreachable for a plan that passed Phase 1's stepSchema, but
      // fail loudly rather than emit a blank narration line.
      throw new Error(`buildNarrationScript: unrecognized step action "${step.action}"`);
  }
}

export function buildNarrationScript(plan) {
  const lines = plan.steps.map((step, stepIndex) => {
    const hasOwnNarration = typeof step.narration === "string" && step.narration.trim() !== "";
    return {
      stepIndex,
      action: step.action,
      text: hasOwnNarration ? step.narration : synthesizeFallback(step),
      source: hasOwnNarration ? "plan" : "synthesized",
    };
  });

  return { language: plan.language, lines };
}
