import { Ajv2020 } from "ajv/dist/2020.js";
import { canonicalJson, sha256Hex } from "../../plan/digest.js";
import { commandError } from "../../plan/errors.js";
import { DEFAULT_BLOCK_BUDGET } from "../../project/limits.js";
import type { LogFilter } from "./rpc.js";

export interface Source extends LogFilter {
  id: string;
  rpc_secret: string;
  archive_rpc_secret?: string;
  start_block: number;
  end_block: number | "finalized";
}

interface Config {
  sources: Source[];
  block_budget?: number;
  batch_size?: number;
}

const block = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER - 1 };
const secret = { type: "string", pattern: "^[A-Z][A-Z0-9_]{0,127}$" };
const valid = new Ajv2020().compile<Config>({
  type: "object", additionalProperties: false, required: ["sources"],
  properties: {
    block_budget: { type: "integer", minimum: 1, maximum: DEFAULT_BLOCK_BUDGET },
    batch_size: { type: "integer", minimum: 1, maximum: 2000 },
    sources: {
      type: "array", minItems: 1, maxItems: 20,
      items: {
        type: "object", additionalProperties: false,
        required: ["id", "chain_id", "rpc_secret", "address", "topic0", "start_block", "end_block"],
        properties: {
          id: { type: "string", pattern: "^[a-z][a-z0-9_]{0,62}$" },
          chain_id: { ...block, minimum: 1 },
          rpc_secret: secret,
          archive_rpc_secret: secret,
          log_limit: { type: "integer", minimum: 1, maximum: 100000 },
          address: { type: "string", pattern: "^0x[0-9a-fA-F]{40}$" },
          topic0: { type: "string", pattern: "^0x[0-9a-fA-F]{64}$" },
          start_block: block,
          end_block: { anyOf: [block, { const: "finalized" }] },
        },
      },
    },
  },
});

export function planBackfill(value: unknown) {
  if (!valid(value)) {
    const problem = valid.errors?.[0];
    throw commandError("validation", `invalid backfill config: ${problem?.message}`, {
      pointer: problem?.instancePath,
    });
  }
  const { sources, block_budget = DEFAULT_BLOCK_BUDGET, batch_size = 500 } = value;
  const ids = new Set<string>();
  const filters = new Set<string>();
  if (block_budget < sources.length) throw commandError("validation", "budget must cover each source");
  const identity = sources.map(({ id, chain_id, address, topic0, start_block, end_block }) => {
    const key = [chain_id, address, topic0].join(":").toLowerCase();
    if (filters.has(key) || ids.has(id) || (end_block !== "finalized" && end_block < start_block)) {
      throw commandError("validation", "duplicate source or invalid bounds", { resource_id: id });
    }
    ids.add(id);
    filters.add(key);
    return { id, key, start_block };
  }).sort((a, b) => a.id < b.id ? -1 : 1);

  // Changing a filter must never reuse its old cursor. Extending the target
  // or rotating an endpoint must not require indexing the same blocks again.
  const scope = sha256Hex(canonicalJson(identity));
  const snapshot = `.chainplot/backfill/${scope}/logs.parquet`;
  const plan = { sources, block_budget, batch_size, snapshot };
  return { ...plan, digest: sha256Hex(canonicalJson(plan)) };
}

export type BackfillPlan = ReturnType<typeof planBackfill>;
