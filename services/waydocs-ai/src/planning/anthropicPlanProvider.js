/**
 * PlanProvider backed by the Anthropic Messages API (structured outputs).
 *
 * - `client.beta.messages.parse` with `output_config.format` built by
 *   `betaZodOutputFormat` from a zod schema that mirrors `tutorialPlanSchema`
 *   minus refinements/defaults (the planner re-validates with the real schema).
 * - Thinking is always on for the default model, so no `thinking` param is
 *   sent; depth is set with `output_config.effort`. No forced `tool_choice`.
 * - Opts into server-side refusal fallbacks (`fallbacks: "default"`).
 * - `stop_reason === "refusal"` is checked before reading any content and
 *   mapped to `{ refusal }` (never retried by the planner); `max_tokens` and
 *   unparseable output are mapped to `{ invalid }` (one counted attempt).
 */
import Anthropic, { AnthropicError, APIError } from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import * as z from "zod/v4";

export const DEFAULT_PLAN_MODEL = "claude-opus-5-5";
export const SERVER_SIDE_FALLBACK_BETA = "server-side-fallback-2026-07-01";

const llmStepSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("goto"), url: z.string(), narration: z.string().optional() }),
  z.object({ action: z.literal("click"), target: z.string(), narration: z.string().optional() }),
  z.object({
    action: z.literal("type"),
    target: z.string(),
    value: z.string().optional(),
    credentialRef: z.string().optional(),
    narration: z.string().optional(),
  }),
]);

export const llmTutorialPlanSchema = z.object({
  title: z.string(),
  language: z.string(),
  steps: z.array(llmStepSchema),
});

function userContent(prompt, feedback) {
  return feedback ? `${prompt}\n\n${feedback}` : prompt;
}

export function createAnthropicPlanProvider({ client, model = DEFAULT_PLAN_MODEL, maxTokens = 16000 } = {}) {
  const api = client || new Anthropic();
  return {
    async proposePlan({ system, prompt, feedback } = {}) {
      let response;
      try {
        response = await api.beta.messages.parse({
          model,
          max_tokens: maxTokens,
          system,
          messages: [{ role: "user", content: userContent(prompt, feedback) }],
          output_config: { effort: "medium", format: betaZodOutputFormat(llmTutorialPlanSchema) },
          betas: [SERVER_SIDE_FALLBACK_BETA],
          fallbacks: "default",
        });
      } catch (err) {
        // The SDK throws an AnthropicError when structured output can't be
        // parsed; API/network errors (APIError subclasses) propagate.
        const isParseFailure = err instanceof AnthropicError && !(err instanceof APIError);
        if (isParseFailure) return { invalid: `unparseable structured output: ${err.message}` };
        throw err;
      }

      if (response.stop_reason === "refusal") {
        return { refusal: (response.stop_details && response.stop_details.category) || "refused" };
      }
      if (response.stop_reason === "max_tokens") {
        return { invalid: "response truncated at max_tokens" };
      }
      if (!response.parsed_output) {
        return { invalid: "no parsed structured output in response" };
      }
      return { plan: response.parsed_output };
    },
  };
}
