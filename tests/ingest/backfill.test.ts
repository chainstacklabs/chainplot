import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../../src/cli/run.js";
import { planBackfill } from "../../src/ingest/backfill/config.js";
import { runBackfill } from "../../src/ingest/backfill/run.js";
import { checkpoint, cursor, openStore } from "../../src/ingest/backfill/store.js";
import { acquireLocalLock } from "../../src/runtime/locks.js";
import { RpcError, type RpcClient } from "../../src/rpc/client.js";

let cwd: string;
beforeEach(() => { cwd = fs.mkdtempSync(path.join(os.tmpdir(), "chainplot-backfill-")); });
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  fs.rmSync(cwd, { recursive: true, force: true });
});

const source = {
  id: "alpha", chain_id: 1, address: "0x" + "12".repeat(20), topic0: "0x" + "34".repeat(32),
  start_block: 2, end_block: 5, rpc_secret: "ALPHA_RPC",
};
const second = { ...source, id: "beta", rpc_secret: "BETA_RPC", chain_id: 2 };
const config = { sources: [source, second], batch_size: 2 };
const hash = (n: number) => "0x" + n.toString(16).padStart(64, "0");
const hex = (n: number) => "0x" + n.toString(16);

function fixture() {
  const ranges: string[] = [];
  const client = (key: string): RpcClient => ({
    async call<T>(method: string, params: unknown[]): Promise<T> {
      if (method === "eth_chainId") return (key === "BETA_RPC" ? "0x2" : "0x1") as T;
      if (method === "eth_getBlockByNumber") {
        const n = params[0] === "finalized" ? state.head : Number(params[0]);
        return {
          number: hex(n), timestamp: hex(n + 1024), hash: hash(n),
          parentHash: hash(state.fork === n ? 500 : n - 1),
        } as T;
      }
      if (method !== "eth_getLogs") throw Error("unexpected request");
      const { fromBlock, toBlock } = params[0] as { fromBlock: string; toBlock: string };
      const from = Number(fromBlock), to = Number(toBlock);
      ranges.push(`${key}:${from}-${to}`);
      if (state.fail === key && from >= state.failFrom) throw new RpcError(true, "private-provider-detail");
      if (state.rangeError && from !== to) throw new RpcError(true, "block range too large");
      if (to - from >= state.cap) return Array(1000).fill({}) as T;
      return Array.from({ length: to - from + 1 }, (_, i) => from + i)
        .filter(n => n % 2 === 0).map(n => ({
          blockNumber: hex(n), blockHash: hash(n), logIndex: "0x0", removed: false,
          transactionHash: hash(100 + n), address: source.address, topics: [source.topic0], data: "0x",
        })) as T;
    },
  });
  const state = {
    ranges, head: 6, fail: "", failFrom: 0, fork: -1, cap: Infinity, rangeError: false, client,
    wait: vi.fn(async (_ms: number) => {}),
  };
  return state;
}

async function snapshot(file: string) {
  const db = await DuckDBInstance.create(":memory:");
  const c = await db.connect();
  try {
    return (await c.runAndReadAll(
      "SELECT source_id, block_number::INT, topics[1] FROM read_parquet($1) ORDER BY 1,2",
      [path.join(cwd, file)],
    )).getRows();
  } finally {
    c.closeSync();
    db.closeSync();
  }
}

describe("multichain backfill", () => {
  it("builds a dashboard from a CLI snapshot and reports only committed progress", async () => {
    const f = fixture();
    const plan = planBackfill(config);
    fs.writeFileSync(path.join(cwd, "input.json"), JSON.stringify(config));
    vi.stubEnv("ALPHA_RPC", "https://alpha.invalid/private-key");
    vi.stubEnv("BETA_RPC", "https://beta.invalid/private-key");
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      const { id, method, params } = JSON.parse(String(init.body));
      const client = f.client(url.includes("alpha") ? "ALPHA_RPC" : "BETA_RPC");
      return Response.json({ jsonrpc: "2.0", id, result: await client.call(method, params) });
    });
    const stream = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    try {
      const result = await runCli(["backfill", "--config", "input.json", "--apply", plan.digest, "--jsonl", "--json"], { cwd });
      expect(result.error).toBeNull();
      expect(result.data).toMatchObject({ complete: true, snapshot: plan.snapshot });
      const lines = stream.mock.calls.map(([line]) => JSON.parse(String(line)));
      expect(lines).toHaveLength(4);
      expect(lines.map(l => l.message).sort()).toEqual(["alpha: 3/5", "alpha: 5/5", "beta: 3/5", "beta: 5/5"]);
      expect(JSON.stringify(lines)).not.toContain("private-key");
    } finally {
      stream.mockRestore();
    }
    fs.writeFileSync(path.join(cwd, "chainplot.yaml"), JSON.stringify({
      format_version: 1, id: "multi", datasets: [{ id: "events", snapshot: plan.snapshot }],
      queries: [{ id: "total", file: "total.sql", dataset: "events" }],
      dashboards: [{ id: "d", title: "Totals", panels: [{ query: "total", chart: "kpi" }] }],
    }));
    fs.writeFileSync(path.join(cwd, "total.sql"), "SELECT count(*) AS n FROM events");
    const build = await runCli(["build", "--json"], { cwd });
    expect(build.error).toBeNull();
    const result = fs.readFileSync(path.join(cwd, "dist/releases/local/results/total.json"), "utf8");
    expect(JSON.parse(result).rows).toEqual([["4"]]);
  });

  it("rolls back appended logs if the cursor write fails", async () => {
    const db = await openStore(path.join(cwd, "logs.parquet"));
    const conn = await db.connect();
    try {
      const page = { startParentHash: hash(1), endHash: hash(2), rows: [{
        block_number: 2, block_timestamp: 42, log_index: 0, block_hash: hash(2),
        tx_hash: hash(3), topics: [source.topic0], data: "0x",
      }] };
      await expect(checkpoint(conn, source, 2, NaN, page)).rejects.toThrow();
      expect(await cursor(conn, source)).toEqual({ next: 2, hash: null, events: 0 });
      expect((await conn.runAndReadAll("SELECT * FROM logs")).getRows()).toEqual([]);
      await checkpoint(conn, source, 2, 1, page);
      expect(await cursor(conn, source)).toEqual({ next: 3, hash: hash(2), events: 1 });
    } finally {
      conn.closeSync();
      db.closeSync();
    }
  });

  it("keeps completed targets when an endpoint lags but never reads future blocks", async () => {
    const f = fixture();
    const plan = planBackfill({ sources: [{ ...source, end_block: "finalized" }] });
    await runBackfill(cwd, plan, f);
    f.head--;
    f.ranges.length = 0;
    expect((await runBackfill(cwd, plan, f)).sources[0]).toMatchObject({ through: 6, remaining: 0 });
    const pinned = (end_block: number) => planBackfill({ sources: [{ ...source, end_block }] });
    expect((await runBackfill(cwd, pinned(6), f)).complete).toBe(true);
    await expect(runBackfill(cwd, pinned(7), f)).rejects.toMatchObject({
      code: "transient_dependency", retryable: true,
    });
    await expect(runBackfill(cwd, pinned(5), f)).rejects.toMatchObject({ code: "policy_refused" });
    expect(f.ranges).toEqual([]);
  });

  it("splits range errors and stops safely at a single-block limit", async () => {
    const f = fixture();
    f.rangeError = true;
    const plan = planBackfill({ sources: [{ ...source, log_limit: 1 }] });
    await expect(runBackfill(cwd, plan, f)).rejects.toMatchObject({
      code: "unsupported_capability", message: "log limit reached at block 2",
    });
    expect(f.wait).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(cwd, plan.snapshot))).toBe(false);
    const fresh = planBackfill({ sources: [source] });
    expect(fresh.snapshot).toBe(plan.snapshot);
    expect((await runBackfill(cwd, fresh, f)).complete).toBe(true);
    expect(await snapshot(plan.snapshot)).toHaveLength(2);
  });

  it("previews offline, gates execution by digest and never exposes endpoint errors", async () => {
    fs.writeFileSync(path.join(cwd, "input.json"), JSON.stringify(config));
    const args = ["backfill", "--config", "input.json", "--json"];
    const request = vi.fn(async () => { throw Error("private-provider-detail"); });
    vi.stubGlobal("fetch", request);
    const plan = planBackfill(config);
    expect((await runCli(args, { cwd })).data).toEqual(plan);
    expect((await runCli([...args, "--apply", "wrong"], { cwd })).error?.code).toBe("policy_refused");
    expect(request).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(cwd, ".chainplot"))).toBe(false);
    vi.stubEnv("ALPHA_RPC", "https://example.invalid/private-key");
    vi.stubEnv("BETA_RPC", "https://example.invalid/other-key");
    const failed = await runCli([...args, "--apply", plan.digest], { cwd });
    expect(failed.error?.code).toBe("transient_dependency");
    expect(JSON.stringify(failed)).not.toMatch(/private|other-key/);
    expect(request).toHaveBeenCalledTimes(6);
  });

  it("names the provider's error code or HTTP status, never its message", async () => {
    const plan = planBackfill({ sources: [source] });
    vi.stubEnv("ALPHA_RPC", "https://example.invalid/private-key");
    for (const [response, expected, retryable] of [
      [Response.json({ jsonrpc: "2.0", id: 1, error: { code: -32002, message: "private-provider-detail" } }), "JSON-RPC error -32002", true],
      [new Response("private-provider-detail", { status: 503 }), "HTTP 503", true],
      [new Response("private-provider-detail", { status: 401 }), "HTTP 401", false],
    ] as const) {
      const request = vi.fn(async () => response.clone());
      vi.stubGlobal("fetch", request);
      const error = await runBackfill(cwd, plan, { wait: async () => {} }).catch((err: unknown) => err);
      expect(error).toMatchObject({ resource_id: "alpha", retryable });
      // A rejected credential fails on the first request instead of retrying.
      if (!retryable) expect(request).toHaveBeenCalledTimes(1);
      expect((error as Error).message).toContain(expected);
      expect(JSON.stringify(error)).not.toMatch(/private/);
    }
  });

  it("keeps the last snapshot, retries, and resumes each chain without duplicate logs", async () => {
    const f = fixture();
    const plan = planBackfill(config);
    const first = await runBackfill(cwd, plan, f);
    expect(first.complete).toBe(true);
    const old = await snapshot(plan.snapshot);
    expect(old).toEqual(["alpha", "beta"].flatMap(id => [2, 4].map(n => [id, n, source.topic0])));
    const extended = planBackfill({ ...config, sources: config.sources.map(s => ({ ...s, end_block: "finalized" })) });
    expect(extended.digest).not.toBe(plan.digest);
    expect(extended.snapshot).toBe(plan.snapshot);
    f.head = 9;
    f.fail = "BETA_RPC";
    f.failFrom = 8;
    await expect(runBackfill(cwd, extended, f)).rejects.toMatchObject({ resource_id: "beta" });
    expect(f.wait.mock.calls).toEqual([[250], [500]]);
    expect(await snapshot(plan.snapshot)).toEqual(old);
    f.ranges.length = 0;
    f.fail = "";
    expect((await runBackfill(cwd, extended, f)).complete).toBe(true);
    expect(f.ranges).toEqual(["BETA_RPC:8-9"]);
    expect(await snapshot(plan.snapshot)).toHaveLength(8);
    await expect(runBackfill(cwd, plan, f)).rejects.toMatchObject({ code: "policy_refused" });
  });

  it("budgets across chains, saves empty ranges and refuses broken checkpoint joins", async () => {
    const f = fixture();
    const plan = planBackfill({ ...config, block_budget: 3 });
    const first = await runBackfill(cwd, plan, f);
    expect(first).toMatchObject({ complete: false, snapshot: null,
      sources: [{ through: 3, events: 1 }, { through: 2, events: 1 }] });
    expect(fs.existsSync(path.join(cwd, plan.snapshot))).toBe(false);
    f.fork = 4;
    await expect(runBackfill(cwd, plan, f)).rejects.toMatchObject({ code: "source_inconsistent" });
    f.fork = -1;
    f.ranges.length = 0;
    await runBackfill(cwd, plan, f);
    expect(f.ranges.sort()).toEqual(["ALPHA_RPC:4-5", "BETA_RPC:4-4"]);
    expect((await runBackfill(cwd, plan, f)).complete).toBe(true);
    expect(await snapshot(plan.snapshot)).toHaveLength(4);
  });

  it("splits capped pages and only uses the archive when primary reads fail", async () => {
    const f = fixture();
    f.cap = 1;
    f.fail = "ALPHA_RPC";
    f.failFrom = 4;
    const plan = planBackfill({ sources: [{ ...source, archive_rpc_secret: "ARCHIVE" }] });
    const result = await runBackfill(cwd, plan, f);
    expect(result.sources[0]).toMatchObject({ through: 5, events: 2 });
    expect(f.ranges.filter(r => r.startsWith("ARCHIVE"))).toEqual(["ARCHIVE:4-4", "ARCHIVE:5-5"]);
    expect(await snapshot(plan.snapshot)).toHaveLength(2);
  });

  it("refuses duplicate filters, inline URLs, excess budget, and concurrent writers", async () => {
    for (const input of [
      { sources: [source, { ...source, id: "other" }] },
      { sources: [{ ...source, rpc_secret: "https://example.invalid" }] },
      { ...config, block_budget: 100001 },
    ]) expect(() => planBackfill(input)).toThrow();
    const plan = planBackfill(config);
    expect(planBackfill({ sources: [second, source] }).snapshot).toBe(plan.snapshot);
    expect(planBackfill({ sources: [second, { ...source, start_block: 1 }] }).snapshot).not.toBe(plan.snapshot);
    const lock = acquireLocalLock(cwd, "ingest");
    try {
      await expect(runBackfill(cwd, plan, fixture())).rejects.toMatchObject({ code: "policy_refused" });
    } finally {
      lock.release();
    }
  });
});
