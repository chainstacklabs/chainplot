# Backfill EVM logs across chains

Use `backfill` to make one Parquet dataset from several finalized EVM log filters.
It is a separate local producer, not a change to the single-chain rindexer adapter.
It does not decode ABIs, run automatically in `refresh`, use the plan/apply journal,
or build or publish a dashboard.

## Preview and run

Create a local `sources.json`. Replace these synthetic filters with your own.
Only run reviewed configs in a trusted directory. Set the named variables to
trusted HTTPS RPC URLs in the environment or local `.env`, never in the JSON.

```json
{
  "block_budget": 10000,
  "batch_size": 500,
  "sources": [
    {
      "id": "alpha",
      "chain_id": 1,
      "rpc_secret": "ALPHA_RPC",
      "archive_rpc_secret": "ALPHA_ARCHIVE_RPC",
      "address": "0x1212121212121212121212121212121212121212",
      "topic0": "0x3434343434343434343434343434343434343434343434343434343434343434",
      "start_block": 1000,
      "end_block": 2000
    },
    {
      "id": "beta",
      "chain_id": 10,
      "rpc_secret": "BETA_RPC",
      "address": "0x5656565656565656565656565656565656565656",
      "topic0": "0x3434343434343434343434343434343434343434343434343434343434343434",
      "start_block": 1000,
      "end_block": "finalized"
    }
  ]
}
```

Preview offline. Review the filters, budget and target policy in `data`.
Use the returned `data.digest` for execution:

```sh
chainplot backfill --config sources.json --json
chainplot backfill --config sources.json --apply <digest> --jsonl --json
```

The digest covers configuration, not endpoint values, current checkpoints or
live heads. Both range ends are inclusive. Numeric targets must be finalized
and cannot rewind a cursor. With `"finalized"`, each run follows the primary's
finalized head without rolling back previously collected blocks.

- Use 1 to 20 unique IDs and unique (chain, address, topic0) filters.
- Each invocation divides `block_budget` (default and maximum 100,000) among
  sources. Allow at least one block per source. Unused shares are not reassigned.
  This limits blocks, **not RPC charges**. Retries and header checks cost requests.
- Up to four sources run at once, with up to four concurrent block lookups
  per source. `batch_size` is 1 to 2,000 blocks, default 500.
- The optional archive retries failed historical pages after transient primary
  failures. Both endpoints must support finalized headers and serve the same
  canonical chain. The primary must be available unless the pinned range
  is already complete.
- Set each source's optional `log_limit` to the smallest response cap across
  its endpoints (default 1,000, maximum 100,000). Pages reaching the cap
  are split. A single capped block stops that source without advancing.
  Never raise the limit unless both endpoints support it.

## Resume and build

With `--jsonl`, checkpoint lines report the source, committed block, target and
cumulative event count. Read the last JSON line for the command result:

- `ok: false`: investigate the reported source. Committed progress survives.
- `ok: true` and `data.complete: false`: repeat the same command to continue.
  Use pinned targets if new blocks arrive faster than the budget can scan them.
- `ok: true` and `data.complete: true`: the shared snapshot is ready. Set
  `datasets[].snapshot` in `chainplot.yaml` to the returned `data.snapshot`
  path and run `chainplot build --json`. Gate automation on **both** flags.

Each page and cursor commit together in a local DuckDB file. Failed or partial
runs leave the last complete Parquet file in place. Keep the entire
`.chainplot/backfill/` directory private and persistent. Changing source IDs,
filters, chains or start blocks creates a separate scope and snapshot path.
Increasing an end block or rotating an endpoint preserves progress.

The dataset contains `source_id`, `chain_id`, `address`, `block_number`,
`block_hash`, `block_timestamp` (Unix seconds), `tx_hash`, `log_index`,
`topics` (list of hex strings) and `data` (hex). Results are sorted by source,
block and log index. If the dataset ID is `events`, a query can use:

```sql
SELECT source_id, chain_id, count(*) AS events
FROM events
GROUP BY source_id, chain_id
ORDER BY source_id, chain_id
```

This checks chain IDs, finalized ranges, returned log metadata and joins
between consecutive pages. It trusts the RPC endpoints for completeness.
It cannot detect silently omitted logs, including a pruned provider returning
an empty array or a response truncated below the configured limit.
