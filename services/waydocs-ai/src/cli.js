#!/usr/bin/env node
// WayDocs AI CLI: node src/cli.js <command> [args...]
//
// This is the "operator request at handoff time" trigger (spec §6.2.7,
// Generate mode) -- the only trigger this phase implements. Maintenance
// mode's CI-on-deploy trigger is explicitly "(later phase)" in the spec
// and is out of scope here (see contracts.md, Phase 2).
import fs from "node:fs";
import { triggerRun, getRun, listRuns, updateRun } from "./orchestrator/runStore.js";
import { advanceRun } from "./orchestrator/pipeline.js";
import { retryRun } from "./orchestrator/retry.js";
import { createPipelineDeps } from "./orchestrator/deps.js";
import { requestApproval, approveRun, rejectRun } from "./approval/approvalGate.js";
import { resetFixtures } from "./safety/fixtureReset.js";
import { triggerReplan } from "./execution/replanTrigger.js";

const HELP = `Usage: waydocs-ai <command> [args...]

Commands:
  run <target> [--requested-by NAME] [--notes TEXT]   Trigger a run
      [--seeds FILE.json] [--language CODE] [--advance]
                                                        --advance runs the pipeline up to the next gate
                                                        (requires --seeds, a JSON array of seed entries)
  advance <runId>                                      Resume a run until a gate, completion or a block
                                                        (exit 0 waiting/done, 2 blocked, 1 error)
  retry <runId>                                        Move a failed, blocked or interrupted run back to
                                                        the stage it failed in (never past an uncleared gate);
                                                        then run \`advance\`. A "changed" run needs \`replan\`.
  show-plan <runId>                                    Print the run's plan and planHash for review
  status <runId>                                      Print one run as JSON
  list                                                 Print every run as JSON
  request-approval <runId> --gate outline|plan|publish      Open an approval gate (Q-006)
  approve <runId> --gate outline|plan|publish [--approved-by NAME]
                                                        Approve a run at that gate
  reject <runId> --gate outline|plan|publish [--rejected-by NAME] [--reason TEXT]
                                                        Reject a run at that gate (returns to planning)
  reset-fixtures <runId>                               Run the configured fixture/seed reset (Q-008)
  replan <runId> [--reason TEXT]                       Send a "changed" run back to planning (Q-004)
  help                                                 Show this help
`;

// Flags that are switches; every other flag must be given a value.
const BOOLEAN_FLAGS = new Set(["advance"]);

function parseFlags(args) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      if (BOOLEAN_FLAGS.has(key)) {
        // A switch takes no value, so the next arg stays positional.
        flags[key] = true;
      } else {
        const next = args[i + 1];
        if (next === undefined || next.startsWith("--")) {
          throw new Error(`--${key} requires a value`);
        }
        flags[key] = next;
        i++;
      }
    } else {
      positional.push(arg);
    }
  }
  return { flags, positional };
}

function printJson(data) {
  console.log(JSON.stringify(data, null, 2));
}

// Stages a stage module leaves behind when it records its own failure.
const FAILURE_STAGES = new Set(["blocked", "changed", "failed"]);

// Stages from which `advance` has work to do (and so needs pipeline deps).
const RESUMABLE_STAGES = new Set([
  null,
  "planning",
  "outline",
  "approved",
  "planned",
  "plan_approved",
  "executed",
  "narrated",
  "assembled",
]);

const WAITING_ON_BY_STAGE = {
  awaiting_outline_approval: "outline",
  awaiting_plan_approval: "plan",
  awaiting_approval: "publish",
};

function readSeedsFile(file) {
  let seeds;
  try {
    seeds = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    throw new Error(`Cannot read --seeds file "${file}": ${err.message}`);
  }
  if (!Array.isArray(seeds) || seeds.length === 0) {
    throw new Error(`--seeds file "${file}" must contain a non-empty JSON array`);
  }
  return seeds;
}

function summarize(result) {
  const { run } = result;
  const out = { id: run.id, stage: run.stage ?? null };
  if (result.waitingOn) out.waitingOn = result.waitingOn;
  else if (result.done) out.done = true;
  else if (result.blocked) {
    out.blocked = result.blocked;
    if (run.failureReason) out.failureReason = run.failureReason;
  }
  return out;
}

// Prints the summary and maps it to an exit code: 2 when blocked, else 0.
function report(result) {
  printJson(summarize(result));
  return result.blocked ? 2 : 0;
}

// Builds deps, runs advanceRun and always closes the deps.
async function advanceWithDeps(runId, opts) {
  const deps = await createPipelineDeps();
  try {
    return await advanceRun(runId, deps, opts);
  } finally {
    await deps.close();
  }
}

// A language code is at least 2 characters ("vi", "en", "pt-BR"); checked
// before any run exists, so a typo never reaches a paid LLM call.
function readLanguageFlag(flags) {
  if (!("language" in flags)) return undefined;
  const language = String(flags.language).trim();
  if (language.length < 2) {
    throw new Error("--language must be a language code of at least 2 characters (e.g. vi, en)");
  }
  return language;
}

async function runCommand(rest) {
  const { flags, positional } = parseFlags(rest);
  const advance = "advance" in flags;
  if (advance && !flags.seeds) {
    console.error("run --advance requires --seeds <file.json>");
    return 1;
  }
  const language = readLanguageFlag(flags);
  const seeds = flags.seeds ? readSeedsFile(flags.seeds) : undefined;

  // With --advance, build (and validate) the pipeline deps before creating the
  // run, so a config error never leaves an orphan run behind.
  const deps = advance ? await createPipelineDeps() : null;
  try {
    const run = triggerRun({
      target: positional[0],
      requestedBy: flags["requested-by"],
      notes: flags.notes,
    });
    const patch = {
      ...(seeds ? { seeds } : {}),
      ...(language ? { language } : {}),
    };
    const created = Object.keys(patch).length ? updateRun(run.id, patch) : run;
    if (!advance) {
      printJson(created);
      return 0;
    }

    let result;
    try {
      result = await advanceRun(run.id, deps, { seeds });
    } catch (err) {
      console.error(`run ${run.id} created; resume with: waydocs-ai advance ${run.id}`);
      throw err;
    }
    if (result.blocked) {
      console.error(`run ${run.id} blocked; once the cause is fixed, resume with: waydocs-ai retry ${run.id}`);
    }
    return report(result);
  } finally {
    if (deps) await deps.close();
  }
}

async function advanceCommand(rest) {
  const [runId] = rest;
  if (!runId) {
    console.error("advance requires a run id");
    return 1;
  }
  const run = getRun(runId);
  if (!run) {
    console.error(`No such run: ${runId}`);
    return 1;
  }
  const stage = run.stage ?? null;
  if (!RESUMABLE_STAGES.has(stage)) {
    // Gate-waiting, published, failed or in-flight/unknown: nothing to run.
    // Mirrors advanceRun, without building deps.
    if (stage in WAITING_ON_BY_STAGE) return report({ run, waitingOn: WAITING_ON_BY_STAGE[stage] });
    if (stage === "published") return report({ run, done: true });
    if (FAILURE_STAGES.has(stage)) return report({ run, blocked: run.failureReason ?? stage });
    return report({ run, blocked: "interrupted" });
  }
  return report(await advanceWithDeps(runId));
}

function retryCommand(rest) {
  const [runId] = rest;
  if (!runId) {
    console.error("retry requires a run id");
    return 1;
  }
  printJson(retryRun(runId));
  return 0;
}

function showPlanCommand(rest) {
  const [runId] = rest;
  if (!runId) {
    console.error("show-plan requires a run id");
    return 1;
  }
  const run = getRun(runId);
  if (!run) {
    console.error(`No such run: ${runId}`);
    return 1;
  }
  if (!run.plan) {
    console.error(`Run ${runId} has no plan yet`);
    return 1;
  }
  printJson({ id: run.id, planHash: run.planHash ?? null, plan: run.plan });
  return 0;
}

// Config and usage errors exit 1 with the message only (no env values).
async function guardCommand(fn) {
  try {
    return await fn();
  } catch (err) {
    console.error(err.message || String(err));
    return 1;
  }
}

export async function main(argv) {
  const [cmd, ...rest] = argv;

  switch (cmd) {
    case "run":
      return guardCommand(() => runCommand(rest));

    case "advance":
      return guardCommand(() => advanceCommand(rest));

    case "show-plan":
      return guardCommand(() => showPlanCommand(rest));

    case "retry":
      return guardCommand(() => retryCommand(rest));

    case "status": {
      const [runId] = rest;
      if (!runId) {
        console.error("status requires a run id");
        return 1;
      }
      const run = getRun(runId);
      if (!run) {
        console.error(`No such run: ${runId}`);
        return 1;
      }
      printJson(run);
      return 0;
    }

    case "list": {
      printJson(listRuns());
      return 0;
    }

    case "request-approval": {
      const { flags, positional } = parseFlags(rest);
      const [runId] = positional;
      if (!runId || !flags.gate) {
        console.error("request-approval requires a run id and --gate outline|plan|publish");
        return 1;
      }
      try {
        printJson(requestApproval(runId, flags.gate));
        return 0;
      } catch (err) {
        console.error(err.message || String(err));
        return 1;
      }
    }

    case "approve": {
      const { flags, positional } = parseFlags(rest);
      const [runId] = positional;
      if (!runId || !flags.gate) {
        console.error("approve requires a run id and --gate outline|plan|publish");
        return 1;
      }
      try {
        printJson(approveRun(runId, flags.gate, { approvedBy: flags["approved-by"] }));
        return 0;
      } catch (err) {
        console.error(err.message || String(err));
        return 1;
      }
    }

    case "reject": {
      const { flags, positional } = parseFlags(rest);
      const [runId] = positional;
      if (!runId || !flags.gate) {
        console.error("reject requires a run id and --gate outline|plan|publish");
        return 1;
      }
      try {
        printJson(rejectRun(runId, flags.gate, { rejectedBy: flags["rejected-by"], reason: flags.reason }));
        return 0;
      } catch (err) {
        console.error(err.message || String(err));
        return 1;
      }
    }

    case "reset-fixtures": {
      const [runId] = rest;
      if (!runId) {
        console.error("reset-fixtures requires a run id");
        return 1;
      }
      try {
        printJson(await resetFixtures(runId));
        return 0;
      } catch (err) {
        console.error(err.message || String(err));
        return 1;
      }
    }

    case "replan": {
      const { flags, positional } = parseFlags(rest);
      const [runId] = positional;
      if (!runId) {
        console.error("replan requires a run id");
        return 1;
      }
      try {
        printJson(await triggerReplan(runId, { reason: flags.reason }));
        return 0;
      } catch (err) {
        console.error(err.message || String(err));
        return 1;
      }
    }

    case "help":
    case undefined:
      console.log(HELP);
      return 0;

    default:
      console.error(`Unknown command: ${cmd}\n`);
      console.log(HELP);
      return 1;
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  let exitCode;
  try {
    exitCode = await main(process.argv.slice(2));
  } catch (err) {
    console.error(err.message || String(err));
    exitCode = 1;
  }
  process.exit(exitCode);
}
