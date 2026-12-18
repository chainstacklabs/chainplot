import { setImmediate as tick } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { finalized, LogLimitError, readLogs } from "../../src/ingest/backfill/rpc.js";
import { RpcError, type RpcClient } from "../../src/rpc/client.js";

const hex = (n: number) => "0x" + n.toString(16);
const hash = (n: number) => "0x" + n.toString(16).padStart(64, "0");
const address = "0x" + "ab".repeat(20);
const filter = { chain_id: 42, address, topic0: hash(255) };
const block = (n: number) => ({
  number: hex(n), hash: hash(n), parentHash: hash(Math.max(0, n - 1)), timestamp: hex(5000 + n),
});
const log = (n: number, i = 0) => ({
  address, topics: [hash(255), hash(3)], data: "0xaB", removed: false,
  blockNumber: hex(n), blockHash: hash(n), transactionHash: hash(100 + n), logIndex: hex(i),
});

function fixture(logs: unknown, header: (n: number) => unknown = block) {
  const calls = { ranges: [] as unknown[][], heights: [] as number[], pending: 0, peak: 0 };
  const client: RpcClient = {
    async call<T>(method: string, params: unknown[]): Promise<T> {
      if (method === "eth_chainId") return "0x2a" as T;
      if (method === "eth_getLogs") {
        calls.ranges.push(params);
        return logs as T;
      }
      expect(method).toBe("eth_getBlockByNumber");
      const n = params[0] === "finalized" ? 20 : Number(params[0]);
      calls.heights.push(n);
      calls.peak = Math.max(calls.peak, ++calls.pending);
      try {
        await tick();
        return header(n) as T;
      } finally {
        calls.pending--;
      }
    },
  };
  return { calls, client };
}

describe("finalized log reads", () => {
  it("filters inclusively, orders logs, and bounds distinct block lookups", async () => {
    const { calls, client } = fixture([log(20), log(10, 2), log(10), log(11), log(12), log(13), log(14)]);
    const { rows, startParentHash, endHash } = await readLogs(client, filter, 10, 20);
    expect(startParentHash).toBe(hash(9));
    expect(endHash).toBe(hash(20));
    expect(calls.ranges).toEqual([[{
      fromBlock: "0xa", toBlock: "0x14", address, topics: [hash(255)],
    }]]);
    expect(rows.map((r) => [r.block_number, r.log_index])).toEqual([
      [10, 0], [10, 2], [11, 0], [12, 0], [13, 0], [14, 0], [20, 0],
    ]);
    expect(rows[0]).toEqual({
      block_number: 10, log_index: 0, block_timestamp: 5010, block_hash: hash(10),
      tx_hash: hash(110), data: "0xab", topics: [hash(255), hash(3)],
    });
    expect(calls.heights.filter((n) => n === 10)).toHaveLength(1);
    expect(calls.peak).toBe(4);
  });

  it("refuses a wrong chain, invalid head, or unsafe range before fetching logs", async () => {
    const { calls, client } = fixture([]);
    expect(await finalized(client, 42)).toBe(20);
    await expect(finalized(client, 43)).rejects.toThrow("chain ID mismatch");
    await expect(readLogs(client, { ...filter, chain_id: 43 }, 1, 10)).rejects.toThrow(RpcError);
    for (const [a, b] of [[0, 21], [-1, 5], [1, 0], [1.2, 5]]) {
      await expect(readLogs(client, filter, a, b)).rejects.toThrow(RpcError);
    }
    expect(calls.ranges).toHaveLength(0);
    for (const number of ["0x20000000000000", "0x", "", "20", null]) {
      const invalid = fixture([], () => ({ ...block(20), number }));
      await expect(finalized(invalid.client, 42)).rejects.toThrow(RpcError);
    }
  });

  it("checks the range end even on empty pages", async () => {
    const stable = fixture([]);
    expect(await readLogs(stable.client, filter, 0, 10)).toEqual({
      rows: [], startParentHash: hash(0), endHash: hash(10),
    });
    expect(stable.calls.heights).toEqual([20, 10, 0, 10]);
    expect(await readLogs(stable.client, filter, 10, 10)).toEqual({
      rows: [], startParentHash: hash(9), endHash: hash(10),
    });
    const broken = fixture([], (n) => n === 10 ? { ...block(n), parentHash: hash(8) } : block(n));
    await expect(readLogs(broken.client, filter, 9, 10)).rejects.toThrow("block parent mismatch");
    let reads = 0;
    const changed = fixture([], (n) => n === 10 && ++reads === 2
      ? { ...block(10), hash: hash(88) } : block(n));
    await expect(readLogs(changed.client, filter, 0, 10)).rejects.toThrow("range end changed");
  });

  it("distinguishes potentially capped results from malformed responses", async () => {
    for (const n of [1000, 1001]) {
      const { client } = fixture(Array(n).fill(log(1)));
      await expect(readLogs(client, filter, 1, 1)).rejects.toThrow(LogLimitError);
    }
    for (const bad of [null, {}, [null], [log(1), log(1)], [log(0)], [log(11)]]) {
      await expect(readLogs(fixture(bad).client, filter, 1, 10)).rejects.toThrow(RpcError);
    }
    for (const change of [
      { removed: true }, { removed: "false" }, { address: hash(2) }, { topics: [hash(0)] },
      { topics: [hash(255), "0x00"] }, { topics: [] }, { topics: Array(5).fill(hash(255)) },
      { logIndex: null }, { blockHash: hash(2) }, { transactionHash: "0x1" },
      { blockTimestamp: "0x2" }, { data: "0x0" }, { data: 12 },
    ]) {
      const { client } = fixture([{ ...log(1), ...change }]);
      await expect(readLogs(client, filter, 1, 10)).rejects.toThrow(RpcError);
    }
  });

  it("treats providers' range and result caps as a capped page", async () => {
    for (const message of [
      "rpc error -32602: Block range limit exceeded. See more details at https://docs.chainstack.com/docs/limits#evm-range-limits",
      "rpc error -32602: query exceeds max results 20000, retry with the range 1-5",
    ]) {
      const { client } = fixture([]);
      const capped: RpcClient = {
        async call<T>(method: string, params: unknown[]): Promise<T> {
          if (method === "eth_getLogs") throw new RpcError(true, message);
          return client.call<T>(method, params);
        },
      };
      await expect(readLogs(capped, filter, 1, 10)).rejects.toThrow(LogLimitError);
    }
  });

  it("drains outstanding header lookups on failure and rejects missing metadata", async () => {
    for (const bad of [null, block(4), { ...block(1), timestamp: undefined }]) {
      const { calls, client } = fixture([log(1), log(2), log(3)], (n) => n === 1 ? bad : block(n));
      await expect(readLogs(client, filter, 1, 10)).rejects.toThrow(RpcError);
      expect(calls.pending).toBe(0);
    }
  });
});
