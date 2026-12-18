import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { planBackfill } from "../../ingest/backfill/config.js";
import { runBackfill } from "../../ingest/backfill/run.js";
import { commandError, isCommandError } from "../../plan/errors.js";
import { failResult, okResult, type CommandResult } from "../envelope.js";

export async function backfillCommand(
  cwd: string, options: { config: string; apply?: string; jsonl?: boolean },
): Promise<CommandResult> {
  let value: unknown;
  try {
    value = JSON.parse(fs.readFileSync(path.resolve(cwd, options.config), "utf8"));
  } catch {
    return failResult("backfill", commandError("validation", "cannot read backfill JSON"));
  }
  try {
    const plan = planBackfill(value);
    if (options.apply === undefined) return okResult("backfill", plan);
    if (options.apply !== plan.digest) {
      return failResult("backfill", commandError("policy_refused", "backfill digest does not match"));
    }
    const run_id = randomUUID();
    const data = await runBackfill(cwd, plan, {
      progress: options.jsonl ? (stage, message, rows) => {
        process.stdout.write(JSON.stringify({
          schema_version: 1, type: "progress", run_id, stage, message, rows, ts: new Date().toISOString(),
        }) + "\n");
      } : undefined,
    });
    return okResult("backfill", data);
  } catch (err) {
    return failResult("backfill", isCommandError(err) ? err :
      commandError("internal", "backfill failed; check local storage and RPC configuration"));
  }
}
