import { RpcError, type RpcClient } from "../../rpc/client.js";

export interface LogFilter {
  chain_id: number;
  address: string;
  topic0: string;
  log_limit?: number;
}

export interface LogRow {
  block_number: number;
  block_hash: string;
  block_timestamp: number;
  tx_hash: string;
  log_index: number;
  topics: string[];
  data: string;
}

export class LogLimitError extends RpcError {
  constructor() {
    super(false, "possibly truncated log page");
  }
}

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new RpcError(false, message);
}

const hex = (n: number) => "0x" + n.toString(16);

function quantity(value: unknown): number {
  check(typeof value === "string" && /^0x(0|[1-9a-f][0-9a-f]*)$/i.test(value)
    && Number.isSafeInteger(Number(value)), "invalid RPC quantity");
  return Number(value);
}

function bytes(value: unknown, size?: number): string {
  check(typeof value === "string" && /^0x(?:[0-9a-f]{2})*$/i.test(value)
    && (size === undefined || value.length === 2 + size * 2), "invalid RPC bytes");
  return value.toLowerCase();
}

// Missing timestamps must fail here, not turn into synthetic observations at the epoch.
async function header(client: RpcClient, tag: "finalized" | number) {
  const raw = await client.call<Record<string, unknown> | null>("eth_getBlockByNumber", [
    tag === "finalized" ? tag : hex(tag), false,
  ]);
  if (raw === null) throw new RpcError(true, "missing block");
  const number = quantity(raw.number);
  check(tag === "finalized" || number === tag, "unexpected block number");
  return {
    number,
    hash: bytes(raw.hash, 32),
    parentHash: bytes(raw.parentHash, 32),
    timestamp: quantity(raw.timestamp),
  };
}

async function head(client: RpcClient, chainId: number) {
  check(quantity(await client.call("eth_chainId", [])) === chainId, "chain ID mismatch");
  return header(client, "finalized");
}

export async function finalized(client: RpcClient, chainId: number): Promise<number> {
  return (await head(client, chainId)).number;
}

/** One inclusive, finalized range. Callers only checkpoint a fully verified page. */
export async function readLogs(
  client: RpcClient, filter: LogFilter, from: number, to: number,
): Promise<{ rows: LogRow[]; startParentHash: string; endHash: string }> {
  check(Number.isSafeInteger(from) && Number.isSafeInteger(to) && from >= 0 && to >= from,
    "invalid log range");
  const address = bytes(filter.address, 20);
  const topic = bytes(filter.topic0, 32);
  const tip = await head(client, filter.chain_id);
  if (to > tip.number) throw new RpcError(true, "range exceeds finalized head");
  const end = tip.number === to ? tip : await header(client, to);
  let logs: unknown;
  try {
    logs = await client.call<unknown>("eth_getLogs", [{
      address, topics: [topic], fromBlock: hex(from), toBlock: hex(to),
    }]);
  } catch (err) {
    if (err instanceof RpcError &&
        /too many (results|logs)|block range (is )?too (large|wide)|block range limit exceeded|query returned more than|exceeds max results|response size exceeded/i.test(err.message)) {
      throw new LogLimitError();
    }
    throw err;
  }
  check(Array.isArray(logs), "invalid RPC log response");
  if (logs.length >= (filter.log_limit ?? 1000)) throw new LogLimitError();

  const seen = new Set<string>();
  const blocks = new Map<number, typeof end>();
  const rows = logs.map((log: Record<string, unknown>) => {
    check(log?.removed === false && bytes(log.address, 20) === address, "unexpected log");
    check(Array.isArray(log.topics) && log.topics.length <= 4, "invalid log topics");
    const topics = log.topics.map((value) => bytes(value, 32));
    check(topics[0] === topic, "unexpected topic");
    const block_number = quantity(log.blockNumber);
    check(from <= block_number && block_number <= to, "log outside requested range");
    const log_index = quantity(log.logIndex);
    const key = block_number + ":" + log_index;
    check(!seen.has(key), "duplicate log");
    seen.add(key);
    return { block_number, log_index, topics, data: bytes(log.data),
      block_hash: bytes(log.blockHash, 32), tx_hash: bytes(log.transactionHash, 32) };
  });

  // Drain each wave even on failure so a retry cannot pile up outstanding requests.
  const heights = [...new Set([from, ...rows.map((r) => r.block_number)])].filter((n) => n !== to);
  for (let i = 0; i < heights.length; i += 4) {
    const wave = await Promise.allSettled(heights.slice(i, i + 4).map((n) => header(client, n)));
    for (const result of wave) {
      if (result.status === "rejected") throw result.reason;
      blocks.set(result.value.number, result.value);
    }
  }
  const after = await header(client, to);
  check(after.hash === end.hash && after.parentHash === end.parentHash &&
    after.timestamp === end.timestamp, "range end changed");
  blocks.set(to, after);
  for (const block of blocks.values()) {
    const previous = blocks.get(block.number - 1);
    if (previous) check(previous.hash === block.parentHash, "block parent mismatch");
  }
  const verified = rows.map((row, i) => {
    const block = blocks.get(row.block_number)!;
    check(block.hash === row.block_hash, "log block hash mismatch");
    if (logs[i].blockTimestamp != null) {
      check(quantity(logs[i].blockTimestamp) === block.timestamp, "log block timestamp mismatch");
    }
    return { ...row, block_timestamp: block.timestamp };
  }).sort((a, b) => a.block_number - b.block_number || a.log_index - b.log_index);
  return { rows: verified, startParentHash: blocks.get(from)!.parentHash, endHash: end.hash };
}
