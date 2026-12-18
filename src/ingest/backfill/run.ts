import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { DuckDBInstance } from "@duckdb/node-api";
import { createRpcClient, RpcError, type RpcClient } from "../../rpc/client.js";
import { acquireLocalLock } from "../../runtime/locks.js";
import { commandError } from "../../plan/errors.js";
import type { BackfillPlan, Source } from "./config.js";
import { finalized, LogLimitError, readLogs } from "./rpc.js";
import { checkpoint, cursor, exportSnapshot, openStore } from "./store.js";

interface Options {
  client?: (secret: string) => RpcClient;
  progress?: (stage: string, message: string, rows: number) => void;
  wait?: (ms: number) => Promise<void>;
}

function endpoint(secret: string) {
  const url = URL.parse(process.env[secret] ?? "");
  if (!url || url.protocol !== "https:" || url.username || url.password || url.hash) {
    throw commandError("missing_credentials", "expected an HTTPS RPC endpoint", { resource_id: secret });
  }
  return createRpcClient(url.href);
}

async function retry<T>(call: () => Promise<T>, opts: Options): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await call();
    } catch (err) {
      if (!(err instanceof RpcError) || !err.retryable || attempt >= 2) throw err;
      await (opts.wait ?? delay)(250 * 2 ** attempt);
    }
  }
}

interface Job {
  source: Source;
  primary: RpcClient;
  archive?: RpcClient;
  budget: number;
}

async function collect(db: DuckDBInstance, job: Job, batch: number, opts: Options) {
  const { source, primary, archive, budget } = job;
  const conn = await db.connect();
  try {
    const saved = await cursor(conn, source);
    if (source.end_block === saved.next - 1 && saved.hash !== null) {
      return { id: source.id, through: source.end_block, target: source.end_block,
        events: saved.events, remaining: 0 };
    }
    const head = await retry(() => finalized(primary, source.chain_id), opts);
    // A load-balanced node may lag a previously observed finalized head.
    const target = source.end_block === "finalized"
      ? Math.max(head, saved.next - 1)
      : source.end_block;
    if (target < saved.next - 1) {
      throw commandError("policy_refused", "target is behind saved history", {
        resource_id: source.id,
      });
    }
    if (target < source.start_block || (source.end_block !== "finalized" && target > head)) {
      throw commandError("transient_dependency", "requested range is not finalized yet", {
        resource_id: source.id, retryable: true,
      });
    }
    const stop = Math.min(target, saved.next - 1 + budget);
    let { next, hash, events } = saved;
    let size = batch;
    while (next <= stop) {
      const to = Math.min(stop, next + size - 1);
      const read = (client: RpcClient) => retry(() => readLogs(client, source, next, to), opts);
      let page;
      try {
        try {
          page = await read(primary);
        } catch (err) {
          if (!archive || !(err instanceof RpcError) || !err.retryable) throw err;
          page = await read(archive);
        }
      } catch (err) {
        if (err instanceof LogLimitError && next < to) {
          size = Math.floor((to - next + 1) / 2);
          continue;
        }
        if (err instanceof LogLimitError) {
          throw commandError("unsupported_capability", `log limit reached at block ${to}`, {
            resource_id: source.id,
            suggested_next: "Check the provider's actual per-request cap before raising log_limit.",
          });
        }
        throw err;
      }
      if (hash !== null && hash !== page.startParentHash) {
        throw commandError("source_inconsistent", "range does not join saved history", {
          resource_id: source.id,
        });
      }
      events += page.rows.length;
      await checkpoint(conn, source, to, events, page);
      hash = page.endHash;
      next = to + 1;
      opts.progress?.("checkpoint", `${source.id}: ${to}/${target}`, events);
    }
    return { id: source.id, through: next - 1, target, events, remaining: target - next + 1 };
  } finally {
    conn.closeSync();
  }
}

export async function runBackfill(cwd: string, plan: BackfillPlan, opts: Options = {}) {
  const client = opts.client ?? endpoint;
  const n = plan.sources.length;
  const jobs = plan.sources.map((source, i) => ({
    source,
    primary: client(source.rpc_secret),
    archive: source.archive_rpc_secret ? client(source.archive_rpc_secret) : undefined,
    budget: Math.floor(plan.block_budget / n) + (i < plan.block_budget % n ? 1 : 0),
  }));
  const snapshot = path.join(cwd, plan.snapshot);
  const lock = acquireLocalLock(cwd, "ingest");
  try {
    const db = await openStore(snapshot);
    try {
      // Drain all workers even when one source fails. Only a complete run
      // can replace the shared snapshot; good checkpoints survive a retry.
      const results: Awaited<ReturnType<typeof collect>>[] = [];
      const failures: { id: string; error: unknown }[] = [];
      async function worker() {
        for (let job = jobs.shift(); job; job = jobs.shift()) {
          try {
            results.push(await collect(db, job, plan.batch_size, opts));
          } catch (error) {
            failures.push({ id: job.source.id, error });
          }
        }
      }
      await Promise.all(Array.from({ length: Math.min(4, n) }, worker));
      if (failures.length) {
        const { id, error } = failures[0];
        // Never forward an RPC response body, network exception or secret URL.
        if (error instanceof RpcError) {
          // A numeric code or status is safe to show and tells the user what to fix.
          const [, code, status] = /^rpc (?:error (-?\d+):|http status (\d{3})$)/.exec(error.message) ?? [];
          const detail = code ? ` (JSON-RPC error ${code})` : status ? ` (HTTP ${status})` : "";
          throw commandError(error.retryable ? "transient_dependency" : "source_inconsistent",
            `RPC request failed or returned inconsistent data${detail}`, { resource_id: id, retryable: error.retryable });
        }
        throw error;
      }
      results.sort((a, b) => a.id.localeCompare(b.id));
      const complete = results.every((s) => s.remaining === 0);
      if (complete) await exportSnapshot(db, snapshot);
      return { complete, snapshot: complete ? plan.snapshot : null, sources: results };
    } finally {
      db.closeSync();
    }
  } finally {
    lock.release();
  }
}
