// Display formatting for values that must not lose precision.
//
// Amounts arrive as decimal strings because a uint256 does not fit in a
// double. Every transform here stays in BigInt or string space; `Number` is
// used only for chart geometry, where a pixel is the unit anyway and the
// exact value is still shown on hover.

export interface ColumnMeta {
  name: string;
  logical_type: string;
  raw_amount?: boolean;
  decimals?: number;
  symbol?: string;
  label?: string;
}

const DECIMAL = /^-?\d+$/;

export function asBigInt(value: unknown): bigint | null {
  if (typeof value === "bigint") return value;
  if (typeof value === "number") {
    return Number.isInteger(value) ? BigInt(value) : null;
  }
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!DECIMAL.test(trimmed)) return null;
  try {
    return BigInt(trimmed);
  } catch {
    return null;
  }
}

/** Group the integer part in threes without going through Number. */
export function groupDigits(digits: string): string {
  const negative = digits.startsWith("-");
  const body = negative ? digits.slice(1) : digits;
  let out = "";
  for (let i = body.length; i > 0; i -= 3) {
    const start = Math.max(0, i - 3);
    out = body.slice(start, i) + (out ? "," + out : "");
  }
  return (negative ? "-" : "") + out;
}

/**
 * Scale an integer amount by `decimals`, exactly.
 *
 * 983644533552 with 6 decimals → "983,644.533552". The integer part is never
 * rounded.
 *
 * `trimZeros` decides what happens to a fraction that ends in zeros, and the
 * two callers want opposite things. Rendering an exact value drops them, so
 * 9000000000000 reads "9,000,000" rather than "9,000,000.000000". Rendering a
 * figure that has already been rounded to a fixed width keeps them, so a
 * column of amounts lines up on the decimal point instead of showing
 * "9,000,000", "1,499,999.5" and "101,570,558.71" side by side.
 */
export function scaleAmount(value: bigint, decimals: number, trimZeros = true): string {
  if (decimals <= 0) return groupDigits(value.toString());
  const negative = value < 0n;
  const digits = (negative ? -value : value).toString().padStart(decimals + 1, "0");
  const whole = digits.slice(0, digits.length - decimals);
  const raw = digits.slice(digits.length - decimals);
  const fraction = trimZeros ? raw.replace(/0+$/, "") : raw;
  const body = groupDigits(whole) + (fraction ? `.${fraction}` : "");
  return (negative ? "-" : "") + body;
}

/**
 * Round an implied-decimal integer to `keep` decimal places, half away from
 * zero, entirely in BigInt. Used for display only — the exact value is always
 * still available, and `scaleAmount` remains the lossless rendering.
 */
export function roundAmount(value: bigint, decimals: number, keep: number): bigint {
  if (keep >= decimals) return value;
  const drop = BigInt(decimals - keep);
  const divisor = 10n ** drop;
  const half = divisor / 2n;
  return value < 0n ? (value - half) / divisor : (value + half) / divisor;
}

/**
 * How many decimal places are worth showing.
 *
 * Six decimals on a figure in the billions is noise, and it pushes a headline
 * number onto two lines. Below one unit the fraction is the whole story, so it
 * is kept in full.
 */
export function displayDecimals(value: bigint, decimals: number): number {
  if (decimals <= 0) return 0;
  const magnitude = (value < 0n ? -value : value) / 10n ** BigInt(decimals);
  return magnitude === 0n ? decimals : 2;
}

/**
 * Display rendering of a raw amount: exact below one unit, 2dp above, and
 * always padded to that width so a column aligns on the decimal point.
 */
export function displayAmount(value: bigint, decimals: number): string {
  const keep = displayDecimals(value, decimals);
  return scaleAmount(roundAmount(value, decimals, keep), keep, false);
}

/** Middle-truncate a 0x hash so a table column stays readable. */
export function shortHex(value: string): string {
  return value.length > 18 ? `${value.slice(0, 10)}…${value.slice(-8)}` : value;
}

export function isHex(value: unknown): value is string {
  return typeof value === "string" && /^0x[0-9a-fA-F]{16,}$/.test(value);
}

export interface Formatted {
  /** What the cell shows. */
  text: string;
  /** The exact value, for a title attribute and copy. */
  exact: string;
  numeric: boolean;
}

export function formatCell(value: unknown, column: ColumnMeta): Formatted {
  if (value === null || value === undefined) {
    return { text: "—", exact: "", numeric: false };
  }
  const exact = String(value);

  if (column.raw_amount) {
    const amount = asBigInt(value);
    if (amount !== null) {
      const scaled = displayAmount(amount, column.decimals ?? 0);
      const precise = scaleAmount(amount, column.decimals ?? 0);
      return {
        text: column.symbol ? `${scaled} ${column.symbol}` : scaled,
        // Hovering a rounded figure should reveal the full one, then the raw
        // integer it came from.
        exact:
          precise === scaled
            ? exact
            : `${precise}${column.symbol ? ` ${column.symbol}` : ""} (${exact})`,
        numeric: true,
      };
    }
  }

  const asInt = asBigInt(value);
  if (asInt !== null) {
    return { text: groupDigits(asInt.toString()), exact, numeric: true };
  }
  if (typeof value === "number") {
    return { text: String(value), exact, numeric: true };
  }
  if (isHex(value)) {
    return { text: shortHex(value), exact, numeric: false };
  }
  return { text: exact, exact, numeric: false };
}

/**
 * DuckDB types that are numbers in their own right. Raw amounts are not among
 * them: a uint256 arrives as VARCHAR, which is why `raw_amount` is checked
 * first everywhere this is used.
 *
 * The match runs to the end of the type on purpose. A list of numbers is not
 * a number — `INTEGER[]` renders as `[1, 2, 3]`, which belongs on the left
 * with the rest of the text — and anything that ends the type early would
 * accept it.
 */
/** The one type whose values decide, because DuckDB carries a uint256 in it. */
const TEXT_TYPE = /^VARCHAR(\(\s*\d+\s*\))?$/i;

const NUMERIC_TYPE =
  /^(U?(TINY|SMALL|BIG|HUGE)INT|U?INTEGER|BIGNUM|VARINT|FLOAT|REAL|DOUBLE|DECIMAL(\(\s*\d+\s*,\s*\d+\s*\))?)$/i;

/**
 * Whether a column should be read as a column of numbers.
 *
 * Alignment belongs to the column, not to the cell: deciding per value puts a
 * null, which has no digits, out of line with the figures above it, and can
 * left-align a header over right-aligned cells. The schema answers this for
 * every declared amount and every numeric type; a VARCHAR is settled by its
 * values, so a uint256 that was never declared an amount still reads as one.
 */
export function isNumericColumn(column: ColumnMeta, values: readonly unknown[] = []): boolean {
  if (column.raw_amount) return true;
  if (NUMERIC_TYPE.test(column.logical_type)) return true;
  // Only text is settled by its values. Every other type has already answered
  // for itself, and a type whose values happen to look like digits — a BIT
  // string, an enum label — is not a number because they do.
  if (!TEXT_TYPE.test(column.logical_type)) return false;
  let seen = 0;
  for (const value of values) {
    if (value === null || value === undefined) continue;
    if (asBigInt(value) === null) return false;
    seen += 1;
  }
  return seen > 0;
}

export function columnLabel(column: ColumnMeta): string {
  if (column.label) return column.label;
  const base = column.name.replace(/_/g, " ");
  return base.charAt(0).toUpperCase() + base.slice(1);
}

/**
 * Chart-space value. Scaling happens in BigInt, so only the final magnitude
 * touches a double — an amount too large for one still plots at the right
 * height, and the tooltip carries the exact figure.
 */
export function toChartNumber(value: unknown, column: ColumnMeta): number {
  const amount = asBigInt(value);
  if (amount === null) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  const decimals = column.raw_amount ? (column.decimals ?? 0) : 0;
  if (decimals <= 0) return Number(amount);
  const divisor = 10n ** BigInt(decimals);
  const whole = amount / divisor;
  const remainder = amount % divisor;
  return Number(whole) + Number(remainder) / Number(divisor);
}

// JSON has no infinities or NaN, so DuckDB sends those DOUBLEs as text.
const NON_FINITE = new Map([["-Infinity", -Infinity], ["Infinity", Infinity], ["NaN", NaN]]);

/** Compare the original cells, not their rounded or grouped display values. */
export function compareValues(a: unknown, b: unknown, numeric = true): number {
  const as = String(a ?? "");
  const bs = String(b ?? "");
  if (numeric) {
    // DOUBLE values arrive as numbers. Relational comparison with BigInt
    // preserves the precision of integer strings, including raw amounts.
    const left = typeof a === "number" && Number.isFinite(a) ? a : NON_FINITE.get(as) ?? asBigInt(a);
    const right = typeof b === "number" && Number.isFinite(b) ? b : NON_FINITE.get(bs) ?? asBigInt(b);
    if (left !== null && right !== null) {
      // NaN sorts above every other number, as in DuckDB.
      const ln = Number.isNaN(left);
      const rn = Number.isNaN(right);
      if (ln || rn) return ln === rn ? 0 : ln ? 1 : -1;
      return left < right ? -1 : left > right ? 1 : 0;
    }

    // DuckDB serializes DECIMAL as fixed-point text. Compare at a common
    // scale rather than rounding either operand through a double.
    const fixed = /^(-?\d+)(?:\.(\d+))?$/;
    const x = fixed.exec(as);
    const y = fixed.exec(bs);
    if (x && y) {
      const scale = Math.max(x[2]?.length ?? 0, y[2]?.length ?? 0);
      const l = BigInt(x[1] + (x[2] ?? "").padEnd(scale, "0"));
      const r = BigInt(y[1] + (y[2] ?? "").padEnd(scale, "0"));
      return l < r ? -1 : l > r ? 1 : 0;
    }
  }
  return as < bs ? -1 : as > bs ? 1 : 0;
}

/** "3 minutes ago" / "in 2 hours", or null when the input is unusable. */
export function relativeTime(iso: string | null, now = Date.now()): string | null {
  if (!iso) return null;
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return null;
  const seconds = Math.round((then - now) / 1000);
  const units: [Intl.RelativeTimeFormatUnit, number][] = [
    ["year", 31_536_000],
    ["month", 2_592_000],
    ["day", 86_400],
    ["hour", 3600],
    ["minute", 60],
  ];
  const formatter = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
  for (const [unit, size] of units) {
    if (Math.abs(seconds) >= size) {
      return formatter.format(Math.round(seconds / size), unit);
    }
  }
  return formatter.format(seconds, "second");
}

/**
 * Which slice of rows a virtualised table should render.
 *
 * Results ride inside the release, so a wide table would otherwise put every
 * row in the DOM. Spacer rows above and below stand in for what is not
 * rendered, so the scrollbar still spans the whole result.
 */
export interface RowWindow {
  /** Whether windowing applies at all. */
  virtual: boolean;
  /** First row index to render, inclusive. */
  first: number;
  /** Last row index to render, exclusive. */
  last: number;
}

export function rowWindow(
  total: number,
  scrollTop: number,
  viewport: number,
  rowHeight: number,
  opts: { threshold: number; overscan: number },
): RowWindow {
  if (total <= opts.threshold || rowHeight <= 0) {
    return { virtual: false, first: 0, last: total };
  }
  const first = Math.max(0, Math.floor(scrollTop / rowHeight) - opts.overscan);
  const last = Math.min(
    total,
    Math.ceil((scrollTop + viewport) / rowHeight) + opts.overscan,
  );
  // A viewport of zero happens on the first paint, before the container has
  // been measured; render the overscan rather than nothing.
  return { virtual: true, first, last: Math.max(last, first + opts.overscan) };
}

// ---- column presentation -------------------------------------------------

/** Per-column presentation a panel declares, keyed by column name. */
export interface PanelColumn {
  label?: string;
  description?: string;
  kind?: ColumnKind;
  full?: boolean;
}

/** What a column's values are: something with an explorer page, or text. */
export type ColumnKind = "address" | "tx" | "block" | "text";

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const HASH = /^0x[0-9a-fA-F]{64}$/;
const BLOCK = /^\d+$/;

/** Column names that mean the same thing in every project rindexer writes. */
const NAMED_KINDS: Record<string, ColumnKind> = {
  tx_hash: "tx",
  transaction_hash: "tx",
  block_number: "block",
};

/**
 * What a column holds. A declared kind wins; then the conventional names; then
 * the values, but only for addresses: a 32-byte hex value may be a transaction
 * or any bytes32 id, so it is never linked as one by guesswork.
 */
export function columnKind(
  column: ColumnMeta,
  presentation: PanelColumn | undefined,
  values: readonly unknown[] = [],
): ColumnKind {
  if (presentation?.kind) return presentation.kind;
  const named = NAMED_KINDS[column.name.toLowerCase()];
  if (named) return named;
  let seen = 0;
  for (const value of values) {
    if (value === null || value === undefined) continue;
    if (typeof value !== "string" || !ADDRESS.test(value)) return "text";
    seen += 1;
  }
  return seen > 0 ? "address" : "text";
}

// Validation already holds a project's explorer_url to http(s), but the viewer
// reads whatever dashboard JSON it is served, so it checks again: a
// `javascript:` base would otherwise become a clickable script.
const WEB_BASE = /^https?:\/\/[^\s"'<>]+$/;

/** The explorer page for one value, or null when the value is not that kind. */
export function explorerHref(
  base: string | null | undefined,
  kind: ColumnKind,
  value: unknown,
): string | null {
  if (!base || !WEB_BASE.test(base) || value === null || value === undefined) return null;
  const text = String(value);
  if (kind === "address" && ADDRESS.test(text)) return `${base}/address/${text}`;
  if (kind === "tx" && HASH.test(text)) return `${base}/tx/${text}`;
  if (kind === "block" && BLOCK.test(text)) return `${base}/block/${text}`;
  return null;
}

/** Header text: the panel's label, then the amount label, then the name. */
export function headerLabel(column: ColumnMeta, presentation?: PanelColumn): string {
  return presentation?.label ?? columnLabel(column);
}

/**
 * What hovering a header explains. A raw amount says what its figures are,
 * since the rounding is otherwise invisible.
 */
export function headerHelp(column: ColumnMeta, presentation?: PanelColumn): string | null {
  if (presentation?.description) return presentation.description;
  if (column.raw_amount) {
    const scale = column.decimals ? `, scaled by ${column.decimals} decimals` : "";
    return `Exact onchain amount${scale}. Hover a value for every digit.`;
  }
  return null;
}

// ---- table filter and export ---------------------------------------------

/** Whether any cell of a row contains the needle, ignoring case. */
export function rowMatches(row: readonly unknown[], columns: readonly number[], needle: string): boolean {
  const lowered = needle.trim().toLowerCase();
  if (!lowered) return true;
  return columns.some((index) => {
    const value = row[index];
    return value !== null && value !== undefined && String(value).toLowerCase().includes(lowered);
  });
}

function csvField(value: unknown): string {
  if (value === null || value === undefined) return "";
  const text = String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/**
 * RFC 4180 CSV of exactly what the result holds: column names as the query
 * returned them and raw values, never the display rounding.
 */
export function toCsv(
  columns: readonly ColumnMeta[],
  rows: readonly (readonly unknown[])[],
  visible: readonly number[],
): string {
  const lines = [visible.map((index) => csvField(columns[index]?.name)).join(",")];
  for (const row of rows) {
    lines.push(visible.map((index) => csvField(row[index])).join(","));
  }
  return `${lines.join("\r\n")}\r\n`;
}

// ---- layout ----------------------------------------------------------------

/**
 * Which KPI panels should keep their natural height. The two-column grid
 * stretches cards in a row to one height, which levels two KPIs side by side
 * but leaves a KPI beside a table as a tall card with its number at the
 * bottom. So a KPI stands alone exactly when its row-mate is something else.
 */
export function kpiStandsAlone(
  panels: readonly { chart: string; span?: "half" | "full" }[],
): boolean[] {
  const alone = panels.map(() => false);
  let open: number | null = null; // index of a half panel waiting for a row-mate
  panels.forEach((panel, index) => {
    if (panel.span === "full") {
      open = null;
      return;
    }
    if (open === null) {
      open = index;
      return;
    }
    const mate = panels[open]!;
    if ((mate.chart === "kpi") !== (panel.chart === "kpi")) {
      alone[mate.chart === "kpi" ? open : index] = true;
    }
    open = null;
  });
  return alone;
}

/**
 * A panel's SQL link, only when it points into the release's own source
 * bundle. Anything else — another origin, a scheme, a climb out with `..` —
 * is dropped rather than linked.
 */
export function sqlHref(path: string | null | undefined): string | null {
  if (!path) return null;
  return /^source\/[A-Za-z0-9._\/-]+\.sql$/.test(path) && !path.split("/").includes("..")
    ? path
    : null;
}
