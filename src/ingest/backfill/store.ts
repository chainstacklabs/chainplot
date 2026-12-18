import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { DuckDBInstance, type DuckDBConnection } from "@duckdb/node-api";
import type { Source } from "./config.js";
import type { readLogs } from "./rpc.js";

export async function openStore(snapshot: string) {
  const dir = path.dirname(snapshot);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const db = await DuckDBInstance.create(path.join(dir, "progress.duckdb"), {
    autoinstall_known_extensions: "false", autoload_known_extensions: "false",
    memory_limit: "1GiB", threads: "2",
  });
  try {
    const conn = await db.connect();
    try {
      await conn.run(`CREATE TABLE IF NOT EXISTS cursors (
        source_id VARCHAR PRIMARY KEY, last_block BIGINT, last_hash VARCHAR, events BIGINT
      )`);
      await conn.run(`CREATE TABLE IF NOT EXISTS logs (
        source_id VARCHAR, chain_id BIGINT, address VARCHAR, block_number BIGINT,
        block_hash VARCHAR, block_timestamp BIGINT, tx_hash VARCHAR, log_index BIGINT,
        topics VARCHAR[], data VARCHAR
      )`);
    } finally {
      conn.closeSync();
    }
    return db;
  } catch (err) {
    db.closeSync();
    throw err;
  }
}

export async function cursor(conn: DuckDBConnection, source: Source) {
  const result = await conn.runAndReadAll(
    "SELECT last_block, last_hash, events FROM cursors WHERE source_id = $1", [source.id],
  );
  const row = result.getRows()[0];
  return row
    ? { next: Number(row[0]) + 1, hash: String(row[1]), events: Number(row[2]) }
    : { next: source.start_block, hash: null, events: 0 };
}

// A crash must leave either both the page and its cursor, or neither.
// Each concurrent source uses its own connection and transaction.
export async function checkpoint(
  conn: DuckDBConnection, source: Source, to: number, events: number,
  page: Awaited<ReturnType<typeof readLogs>>,
) {
  await conn.run("BEGIN");
  try {
    const app = await conn.createAppender("logs");
    try {
      for (const row of page.rows) {
        app.appendVarchar(source.id);
        app.appendBigInt(BigInt(source.chain_id));
        app.appendVarchar(source.address.toLowerCase());
        app.appendBigInt(BigInt(row.block_number));
        app.appendVarchar(row.block_hash);
        app.appendBigInt(BigInt(row.block_timestamp));
        app.appendVarchar(row.tx_hash);
        app.appendBigInt(BigInt(row.log_index));
        app.appendList(row.topics);
        app.appendVarchar(row.data);
        app.endRow();
      }
    } finally {
      app.closeSync();
    }
    await conn.run("INSERT OR REPLACE INTO cursors VALUES ($1,$2,$3,$4)",
      [source.id, BigInt(to), page.endHash, BigInt(events)]);
    await conn.run("COMMIT");
  } catch (err) {
    // A failed COMMIT may have already ended the transaction.
    await conn.run("ROLLBACK").catch(() => {});
    throw err;
  }
}

export async function exportSnapshot(db: DuckDBInstance, snapshot: string) {
  const conn = await db.connect();
  const tmp = snapshot + "." + randomUUID();
  try {
    await conn.run(`COPY (SELECT * FROM logs ORDER BY source_id, block_number, log_index)
      TO '${tmp.replaceAll("'", "''")}' (FORMAT PARQUET)`);
    fs.renameSync(tmp, snapshot);
  } finally {
    conn.closeSync();
    fs.rmSync(tmp, { force: true });
  }
}
