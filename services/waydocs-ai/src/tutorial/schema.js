/**
 * The shape of tutorial-plan.json: the AI-generated, Git-committed artifact
 * a Playwright runner replays to reproduce a tutorial (REQ-003, REQ-011).
 *
 * Established by spec §6.2.3 / §6 Rules / REQ-003 / REQ-013:
 *   { title, language, steps: [{ action, url?, target?, value?, narration? }] }
 * with plan-level actions `goto` (+url), `click` (+target), `type`
 * (+target, +value). `scroll` / `wait` / `login` are named for the
 * execution layer only and are deliberately NOT part of this schema's
 * action vocabulary (see contracts.md, Phase 1).
 *
 * Two additions this phase makes beyond the literal spec text (both
 * recorded in contracts.md):
 *   - `schemaVersion` (int, default 1) — spec flags schema versioning as
 *     NOTE [MISSING]; plans are committed to Git and replayed by an
 *     evolving runner (§13), so this phase adds it rather than leaving it
 *     unversioned.
 *   - `credentialRef` on `type` steps, mutually exclusive with `value` —
 *     the Q-009 resolution ("plans reference credentials by name/env-var,
 *     never a literal value") applied to the one plan-level action
 *     capable of entering a password.
 */
import { z } from "zod";

const narration = z.string().optional();

const gotoStep = z.object({
  action: z.literal("goto"),
  url: z.string().min(1),
  narration,
});

const clickStep = z.object({
  action: z.literal("click"),
  target: z.string().min(1),
  narration,
});

const typeStep = z.object({
  action: z.literal("type"),
  target: z.string().min(1),
  value: z.string().optional(),
  credentialRef: z.string().optional(),
  narration,
});

// `.refine` on `typeStep` alone would strip it from a ZodObject to a
// ZodEffects, which z.discriminatedUnion can't read `.shape` off of — so
// the value/credentialRef exclusivity check is applied to the union as a
// whole via `.superRefine` instead, scoped to the `type` action.
export const stepSchema = z.discriminatedUnion("action", [gotoStep, clickStep, typeStep]).superRefine((s, ctx) => {
  if (s.action === "type" && (s.value !== undefined) === (s.credentialRef !== undefined)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "a `type` step requires exactly one of `value` or `credentialRef`, never both or neither (Q-009)",
    });
  }
});

export const tutorialPlanSchema = z.object({
  schemaVersion: z.number().int().positive().default(1),
  title: z.string().min(1),
  language: z.string().min(2),
  steps: z.array(stepSchema).min(1),
});

/** Parse+normalize a tutorial-plan.json object, filling defaults. Throws on an invalid shape. */
export function validateTutorialPlan(data) {
  return tutorialPlanSchema.parse(data);
}

/** A fresh, schema-valid tutorial-plan.json for a new tutorial. */
export function newTutorialPlan({ title, language, steps, schemaVersion = 1 }) {
  return validateTutorialPlan({ schemaVersion, title, language, steps });
}
