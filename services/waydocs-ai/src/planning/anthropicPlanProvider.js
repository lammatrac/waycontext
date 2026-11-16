/**
 * PlanProvider backed by the Anthropic Messages API (structured outputs).
 *
 * - `client.beta.messages.create` with `output_config.format` = the JSON
 *   schema built by `betaZodOutputFormat` from a zod schema that mirrors
 *   `tutorialPlanSchema` minus refinements/defaults (the planner re-validates
 *   with the real schema).
 * - `create` rather than `parse`: `parse` parses every text block regardless
 *   of `stop_reason` and throws on non-JSON, which would turn a refusal that
 *   carries text into a (retried) invalid attempt. Here `stop_reason` is
 *   checked FIRST, and only then is the text block parsed.
 * - Thinking is always on for the default model, so no `thinking` param is
 *   sent; depth is set with `output_config.effort`. No forced `tool_choice`.
 * - Opts into server-side refusal fallbacks (`fallbacks: "default"`).
 * - `refusal` -> `{ refusal }` (never retried by the planner); `max_tokens`,
 *   non-JSON and schema-mismatched output -> `{ invalid }` (one attempt).
 * - Model: explicit `model` option > `WAYDOCS_AI_PLANNER_MODEL` > default.
 */
import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import * as z from "zod/v4";

export const DEFAULT_PLAN_MODEL = "claude-opus-5-5";
export const SERVER_SIDE_FALLBACK_BETA = "server-side-fallback-2026-07-01";

// Narration is required and non-empty on every step (Q-005): a missing one
// would otherwise fall back to generic English narration in a video of
// another language, so it is an invalid attempt the planner retries with
// feedback instead.
const narrationSchema = z.string().regex(/\S/, "narration must be a non-empty sentence");

const llmStepSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("goto"), url: z.string(), narration: narrationSchema }),
  z.object({ action: z.literal("click"), target: z.string(), narration: narrationSchema }),
  z.object({
    action: z.literal("type"),
    target: z.string(),
    value: z.string().optional(),
    credentialRef: z.string().optional(),
    narration: narrationSchema,
  }),
]);

export const llmTutorialPlanSchema = z.object({
  title: z.string(),
  language: z.string(),
  steps: z.array(llmStepSchema),
});

const { type: formatType, schema: formatSchema } = betaZodOutputFormat(llmTutorialPlanSchema);
const OUTPUT_FORMAT = Object.freeze({ type: formatType, schema: formatSchema });

function userContent(prompt, feedback) {
  return feedback ? `${prompt}\n\n${feedback}` : prompt;
}

function formatIssues(issues) {
  return issues
    .map((issue) => `${issue.path.length ? issue.path.join(".") : "(root)"}: ${issue.message}`)
    .join("\n");
}

export function createAnthropicPlanProvider({
  client,
  model = process.env.WAYDOCS_AI_PLANNER_MODEL || DEFAULT_PLAN_MODEL,
  maxTokens = 16000,
} = {}) {
  const api = client || new Anthropic();
  return {
    async proposePlan({ system, prompt, feedback } = {}) {
      // API/network errors propagate; they are not invalid plan attempts.
      const response = await api.beta.messages.create({
        model,
        max_tokens: maxTokens,
        system,
        messages: [{ role: "user", content: userContent(prompt, feedback) }],
        output_config: { effort: "medium", format: OUTPUT_FORMAT },
        betas: [SERVER_SIDE_FALLBACK_BETA],
        fallbacks: "default",
      });

      if (response.stop_reason === "refusal") {
        return { refusal: (response.stop_details && response.stop_details.category) || "refused" };
      }
      if (response.stop_reason === "max_tokens") {
        return { invalid: "response truncated at max_tokens" };
      }

      const textBlock = (response.content || []).find((block) => block.type === "text");
      if (!textBlock) return { invalid: "response contained no text block" };

      let data;
      try {
        data = JSON.parse(textBlock.text);
      } catch (err) {
        return { invalid: `response was not valid JSON: ${err.message}` };
      }
      const parsed = llmTutorialPlanSchema.safeParse(data);
      if (!parsed.success) {
        return { invalid: `response did not match the plan schema:\n${formatIssues(parsed.error.issues)}` };
      }
      return { plan: parsed.data };
    },
  };
}
