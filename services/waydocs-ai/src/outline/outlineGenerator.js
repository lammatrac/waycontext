/**
 * Documentation Agent (Phase 4): builds a candidate tutorial *outline* --
 * grouped sections of ordered workflow candidates (REQ-006) -- derived
 * entirely from WayContext's WordPress UI-index tools, never from driving
 * a browser (REQ-005, AC-004).
 *
 * Q-002 decision (full writeup in contracts.md, Phase 4): WayContext's
 * UI-index MCP tools (`find_ui_element`, `get_ui_context`,
 * `resolve_ui_reference`, `find_ui_source`) are resolve-by-hint /
 * lookup-by-id operations -- none of them enumerate every UI screen or
 * element in a project (checked `src/ui/uiQueries.js` /
 * `src/operations.js` in the main `waycontext` project, and
 * `get_modules`/`get_project_overview`, which are directory/symbol-level
 * only). So this phase does not attempt automatic candidate discovery. v1
 * takes an operator/config-supplied list of *seed hints* -- "check whether
 * this workflow exists" -- and confirms/ranks each one against
 * WayContext's real UI index, the way `find_ui_element` is meant to be
 * called. No new business-entity extraction, per §19.1.
 *
 * False-positive control: only candidates with `ownership === "application"`
 * are ever proposed -- WordPress-core/framework-owned elements
 * (`find_ui_source`'s `not_relevant` signal) are excluded outright, so a
 * seed can surface as a *miss*, never as a *wrong* workflow.
 *
 * Miss/false-positive tradeoff (this phase's answer to Q-002's "what's the
 * acceptable rate"): false positives are structurally near-zero (gated on
 * `ownership === "application"` plus WayContext's own match_score floor);
 * misses are a real, expected cost of seed-driven discovery -- a workflow
 * the operator never seeds, or one WayContext's index doesn't cover
 * (Increment 1A, PHP-emitted UI only), never appears. Every seed that
 * fails to resolve is recorded in `misses`, not silently dropped, so
 * Phase 9's human outline-approval gate (EDGE-005) can see and correct for
 * them before anything is recorded.
 */
import { updateRun } from "../orchestrator/runStore.js";

export class OutlineGenerationError extends Error {
  constructor(message, details) {
    super(message);
    this.name = "OutlineGenerationError";
    this.details = details;
  }
}

/** REQ-005/AC-004's false-positive control: only application-owned UI
 * elements are ever proposed as tutorial candidates. */
export function isApplicationOwned(candidate) {
  return Boolean(candidate) && candidate.ownership === "application";
}

/** Highest-match_score application-owned candidate, deterministic tie-break
 * by element_id (mirrors WayContext's own candidate ordering). `null` if
 * none qualify. */
export function pickBestCandidate(candidates) {
  const owned = (candidates || []).filter(isApplicationOwned);
  if (!owned.length) return null;
  return [...owned].sort(
    (a, b) => b.match_score - a.match_score || String(a.element_id).localeCompare(String(b.element_id)),
  )[0];
}

function validateSeed(seed, index) {
  if (!seed || typeof seed !== "object") {
    throw new OutlineGenerationError(`seed[${index}] must be an object`, { index });
  }
  for (const field of ["section", "workflow", "text"]) {
    if (!seed[field] || typeof seed[field] !== "string" || seed[field].trim() === "") {
      throw new OutlineGenerationError(
        `seed[${index}].${field} is required and must be a non-empty string`,
        { index, field },
      );
    }
  }
}

/**
 * Confirms one seed hint against WayContext's UI index. Never throws for a
 * miss (not_found / no application-owned candidate) -- that's a normal,
 * recorded outcome, not an error. Throws OutlineGenerationError only when
 * WayContext itself reports UI indexing is unavailable (`enabled: false`)
 * -- REQ-005 requires WayContext understanding before anything else, so
 * there is nothing safe to fall back to.
 */
async function resolveSeed(client, seed) {
  const result = await client.findUiElement(seed.text, seed.screen);
  if (!result || result.enabled === false) {
    throw new OutlineGenerationError(
      "WayContext UI indexing is disabled for this project -- cannot derive an outline without it (REQ-005)",
      { seed },
    );
  }

  const best = pickBestCandidate(result.candidates);
  if (!best) {
    return {
      matched: false,
      miss: {
        section: seed.section,
        workflow: seed.workflow,
        text: seed.text,
        screen: seed.screen ?? null,
        reason: (result.candidates || []).length ? "framework_only" : "not_found",
      },
    };
  }

  let context = null;
  if (typeof client.getUiContext === "function") {
    context = await client.getUiContext(best.element_id);
  }

  const screen = best.screens && best.screens[0] ? best.screens[0] : null;
  return {
    matched: true,
    workflow: {
      title: seed.workflow,
      elementId: best.element_id,
      matchScore: best.match_score,
      sourceText: best.visible_text ?? seed.text,
      screen: screen ? screen.page_title || screen.menu_title || screen.route : seed.screen ?? null,
      route: screen ? screen.route : null,
      context,
    },
  };
}

/**
 * Builds a candidate tutorial outline (REQ-006: grouped sections, ordered
 * workflows beneath each) entirely from WayContext's UI-index tools.
 * `client` is a duck-typed WayContext UI-index client:
 *   findUiElement(text, screen?) -> { enabled, status, candidates }
 *   getUiContext(elementId)      -> object (optional; omit to skip enrichment)
 * `seeds`: [{ section, workflow, text, screen? }], at least one required.
 */
export async function generateOutline(client, seeds, options = {}) {
  if (!client || typeof client.findUiElement !== "function") {
    throw new OutlineGenerationError(
      "generateOutline requires a client with a findUiElement(text, screen?) method",
    );
  }
  if (!Array.isArray(seeds) || seeds.length === 0) {
    throw new OutlineGenerationError("generateOutline requires at least one seed");
  }
  seeds.forEach(validateSeed);

  const sectionOrder = [];
  const sections = new Map();
  const misses = [];

  for (const seed of seeds) {
    const resolved = await resolveSeed(client, seed);
    if (!resolved.matched) {
      misses.push(resolved.miss);
      continue;
    }
    if (!sections.has(seed.section)) {
      sections.set(seed.section, []);
      sectionOrder.push(seed.section);
    }
    sections.get(seed.section).push(resolved.workflow);
  }

  const outlineSections = sectionOrder.map((title) => ({ title, workflows: sections.get(title) }));

  return {
    generatedAt: options.generatedAt || new Date().toISOString(),
    sections: outlineSections,
    misses,
    stats: {
      seedCount: seeds.length,
      matchedCount: seeds.length - misses.length,
      missCount: misses.length,
    },
  };
}

/** REQ-006's worked-example format: "Getting Started → Login, Dashboard overview" */
export function formatOutlineText(outline) {
  return (outline.sections || [])
    .map((s) => `${s.title} → ${s.workflows.map((w) => w.title).join(", ")}`)
    .join("\n");
}

/**
 * Runs the outline stage for an existing run: generates the outline, then
 * records it on the run via Phase 2's runStore (`stage: "outline"`, per
 * the `stage` convention Phase 2's contract reserved for this phase --
 * `outline` is a pure additive field, never a rename of an existing one).
 */
export async function runOutlineStage(runId, seeds, { client, runsDir, generatedAt } = {}) {
  const outline = await generateOutline(client, seeds, { generatedAt });
  return updateRun(runId, { stage: "outline", outline }, { runsDir });
}
