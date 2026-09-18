#!/usr/bin/env node
// WayDocs AI CLI: node src/cli.js <command> [args...]
//
// This is the "operator request at handoff time" trigger (spec §6.2.7,
// Generate mode) -- the only trigger this phase implements. Maintenance
// mode's CI-on-deploy trigger is explicitly "(later phase)" in the spec
// and is out of scope here (see contracts.md, Phase 2).
import { triggerRun, getRun, listRuns } from "./orchestrator/runStore.js";
import { requestApproval, approveRun, rejectRun } from "./approval/approvalGate.js";
import { resetFixtures } from "./safety/fixtureReset.js";
import { triggerReplan } from "./execution/replanTrigger.js";

const HELP = `Usage: waydocs-ai <command> [args...]

Commands:
  run <target> [--requested-by NAME] [--notes TEXT]   Trigger a run
  status <runId>                                      Print one run as JSON
  list                                                 Print every run as JSON
  request-approval <runId> --gate outline|publish      Open an approval gate (Q-006)
  approve <runId> --gate outline|publish [--approved-by NAME]
                                                        Approve a run at that gate
  reject <runId> --gate outline|publish [--rejected-by NAME] [--reason TEXT]
                                                        Reject a run at that gate (returns to planning)
  reset-fixtures <runId>                               Run the configured fixture/seed reset (Q-008)
  replan <runId> [--reason TEXT]                       Send a "changed" run back to planning (Q-004)
  help                                                 Show this help
`;

function parseFlags(args) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      flags[key] = args[i + 1];
      i++;
    } else {
      positional.push(arg);
    }
  }
  return { flags, positional };
}

function printJson(data) {
  console.log(JSON.stringify(data, null, 2));
}

export async function main(argv) {
  const [cmd, ...rest] = argv;

  switch (cmd) {
    case "run": {
      const { flags, positional } = parseFlags(rest);
      const target = positional[0];
      const run = triggerRun({
        target,
        requestedBy: flags["requested-by"],
        notes: flags.notes,
      });
      printJson(run);
      return 0;
    }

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
        console.error("request-approval requires a run id and --gate outline|publish");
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
        console.error("approve requires a run id and --gate outline|publish");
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
        console.error("reject requires a run id and --gate outline|publish");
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
