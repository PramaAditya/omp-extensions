import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import pg from "pg";

const CONNECT_TIMEOUT_MS = 10_000;
const QUERY_TIMEOUT_MS = 35_000;
const STATEMENT_TIMEOUT_MS = 30_000;
const LOCK_TIMEOUT_MS = 5_000;
const MAX_RESULT_ROWS = 1_000;
const MAX_RESULT_BYTES = 1_000_000;

interface ExtendedQueryConfig extends pg.QueryConfig {
  queryMode: "extended";
  rows?: number;
}

interface SqlToken {
  value: string;
  depth: number;
  word: boolean;
}

interface ToolResult {
  content: Array<{ type: "text"; text: string }>;
  details?: Record<string, unknown>;
  isError?: boolean;
  isAborted?: boolean;
}

class QueryAbortError extends Error {
  constructor() {
    super("The operation was aborted");
    this.name = "AbortError";
  }
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function errorResult(prefix: string, error: unknown): ToolResult {
  const normalized = asError(error);
  const code = (normalized as Error & { code?: unknown }).code;
  return {
    isError: true,
    content: [{ type: "text", text: `${prefix}: ${normalized.message}` }],
    details: {
      error: {
        message: normalized.message,
        ...(typeof code === "string" ? { code } : {}),
      },
    },
  };
}

function abortedResult(): ToolResult {
  return {
    isAborted: true,
    content: [{ type: "text", text: "Operation aborted" }],
  };
}

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  return signal?.aborted === true || (error instanceof Error && error.name === "AbortError");
}

/**
 * Validate the SQL subset accepted by pg_query without touching a database.
 * The extended query protocol is still required as a second line of defence.
 */
export function validateReadOnlySql(sql: string): void {
  const tokens: SqlToken[] = [];
  let depth = 0;
  let terminated = false;

  for (let i = 0; i < sql.length;) {
    const char = sql[i];
    const next = sql[i + 1];

    if (/\s/.test(char)) {
      i += 1;
      continue;
    }
    if (char === "-" && next === "-") {
      const end = sql.indexOf("\n", i + 2);
      i = end === -1 ? sql.length : end + 1;
      continue;
    }
    if (char === "/" && next === "*") {
      let commentDepth = 1;
      i += 2;
      while (i < sql.length && commentDepth > 0) {
        if (sql[i] === "/" && sql[i + 1] === "*") {
          commentDepth += 1;
          i += 2;
        } else if (sql[i] === "*" && sql[i + 1] === "/") {
          commentDepth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      }
      if (commentDepth !== 0) {
        throw new Error("Unterminated SQL block comment");
      }
      continue;
    }

    const escapedString = (char === "e" || char === "E") && next === "'";
    const unicodeString = (char === "u" || char === "U") && next === "&" && sql[i + 2] === "'";
    if (char === "'" || escapedString || unicodeString) {
      const backslashEscapes = escapedString;
      i += escapedString ? 2 : unicodeString ? 3 : 1;
      let closed = false;
      while (i < sql.length) {
        if (backslashEscapes && sql[i] === "\\") {
          i += 2;
        } else if (sql[i] === "'" && sql[i + 1] === "'") {
          i += 2;
        } else if (sql[i] === "'") {
          i += 1;
          closed = true;
          break;
        } else {
          i += 1;
        }
      }
      if (!closed) {
        throw new Error("Unterminated SQL string literal");
      }
      if (terminated) {
        throw new Error("Only one SQL statement is allowed");
      }
      continue;
    }

    if (char === '"') {
      i += 1;
      let closed = false;
      while (i < sql.length) {
        if (sql[i] === '"' && sql[i + 1] === '"') {
          i += 2;
        } else if (sql[i] === '"') {
          i += 1;
          closed = true;
          break;
        } else {
          i += 1;
        }
      }
      if (!closed) {
        throw new Error("Unterminated quoted identifier");
      }
      if (terminated) {
        throw new Error("Only one SQL statement is allowed");
      }
      continue;
    }

    if (char === "$") {
      const tag = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i));
      if (tag) {
        const end = sql.indexOf(tag[0], i + tag[0].length);
        if (end === -1) {
          throw new Error("Unterminated dollar-quoted string");
        }
        i = end + tag[0].length;
        if (terminated) {
          throw new Error("Only one SQL statement is allowed");
        }
        continue;
      }
    }

    if (char === ";") {
      if (terminated || depth !== 0) {
        throw new Error("Only one SQL statement is allowed");
      }
      terminated = true;
      i += 1;
      continue;
    }

    if (terminated) {
      throw new Error("Only one SQL statement is allowed");
    }

    if (char === "(") {
      tokens.push({ value: char, depth, word: false });
      depth += 1;
      i += 1;
      continue;
    }
    if (char === ")") {
      depth = Math.max(0, depth - 1);
      tokens.push({ value: char, depth, word: false });
      i += 1;
      continue;
    }

    if (/[A-Za-z_\u0080-\uffff]/.test(char)) {
      const start = i;
      i += 1;
      while (i < sql.length && /[A-Za-z0-9_$\u0080-\uffff]/.test(sql[i])) {
        i += 1;
      }
      tokens.push({ value: sql.slice(start, i).toUpperCase(), depth, word: true });
      continue;
    }

    tokens.push({ value: char, depth, word: false });
    i += 1;
  }

  if (tokens.length === 0) {
    throw new Error("SQL query cannot be empty");
  }
  if (depth !== 0) {
    throw new Error("Unbalanced parentheses in SQL query");
  }

  const first = tokens.find((token) => token.word || token.value !== "(");
  if (!first || first.depth !== 0 || !first.word) {
    throw new Error("Query must start with a read-only SQL command");
  }

  let commandIndex = tokens.indexOf(first);
  let command = first.value;
  if (command === "EXPLAIN") {
    commandIndex += 1;
    if (tokens[commandIndex]?.value === "(") {
      const optionDepth = tokens[commandIndex].depth;
      commandIndex += 1;
      while (commandIndex < tokens.length) {
        const token = tokens[commandIndex];
        if (token.value === ")" && token.depth === optionDepth) {
          commandIndex += 1;
          break;
        }
        commandIndex += 1;
      }
    }
    while (tokens[commandIndex]?.value === "ANALYZE" || tokens[commandIndex]?.value === "VERBOSE") {
      commandIndex += 1;
    }
    command = tokens[commandIndex]?.value ?? "";
  }

  const allowed: Record<string, true> = {
    SELECT: true,
    WITH: true,
    VALUES: true,
    TABLE: true,
    SHOW: true,
  };
  if (!allowed[command]) {
    throw new Error("Only a single read-only SELECT, WITH, VALUES, TABLE, SHOW, or EXPLAIN statement is allowed");
  }
  if (tokens.some((token) => token.word && token.value === "INTO")) {
    throw new Error("SELECT INTO is not allowed because it creates a table");
  }
  if (command === "WITH") {
    const writes: Record<string, true> = { INSERT: true, UPDATE: true, DELETE: true, MERGE: true };
    if (tokens.some((token) => token.word && writes[token.value])) {
      throw new Error("Data-modifying CTEs are not allowed");
    }
  }
}

function extendedQuery(text: string, values?: unknown[], rows?: number): ExtendedQueryConfig {
  return { text, values, queryMode: "extended", rows } as ExtendedQueryConfig;
}

function serializeRows(allRows: pg.QueryResultRow[]): {
  text: string;
  returnedRows: number;
  truncated: boolean;
  bytes: number;
} {
  const rows = allRows.slice(0, MAX_RESULT_ROWS);
  const parts: string[] = [];
  let bytes = 4; // "[\n" + "\n]" for a non-empty array
  let truncated = allRows.length > rows.length;

  for (const row of rows) {
    const json = JSON.stringify(row, null, 2);
    if (json === undefined) {
      throw new Error("Could not serialize a query result row");
    }
    const part = `  ${json.replace(/\n/g, "\n  ")}`;
    const additionalBytes = Buffer.byteLength(part, "utf8") + (parts.length > 0 ? 2 : 0);
    if (bytes + additionalBytes > MAX_RESULT_BYTES) {
      truncated = true;
      break;
    }
    parts.push(part);
    bytes += additionalBytes;
  }

  if (parts.length === 0) {
    return { text: "[]", returnedRows: 0, truncated, bytes: 2 };
  }
  return {
    text: `[\n${parts.join(",\n")}\n]`,
    returnedRows: parts.length,
    truncated,
    bytes,
  };
}

export default function postgresExtension(pi: ExtensionAPI) {
  const { z } = pi.zod;

  interface ClientLease {
    client: pg.PoolClient;
    pool: pg.Pool;
    temporary: boolean;
    released: boolean;
  }

  let pool: pg.Pool | null = null;
  let currentUrl: string | null = null;
  let selectedUrl: string | null = null;
  const allPools = new Set<pg.Pool>();

  async function closePool(target: pg.Pool): Promise<void> {
    allPools.delete(target);
    try {
      await target.end();
    } catch (error: unknown) {
      pi.logger.warn("Could not close PostgreSQL pool", { message: asError(error).message });
    }
  }

  function createPool(connectionString: string): pg.Pool {
    const candidate = new pg.Pool({
      connectionString,
      max: 4,
      connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
      query_timeout: QUERY_TIMEOUT_MS,
      statement_timeout: STATEMENT_TIMEOUT_MS,
      lock_timeout: LOCK_TIMEOUT_MS,
      idle_in_transaction_session_timeout: QUERY_TIMEOUT_MS + 5_000,
      idleTimeoutMillis: 30_000,
      allowExitOnIdle: true,
    });
    candidate.on("error", (error) => {
      pi.logger.warn("Idle PostgreSQL client error", { message: error.message });
    });
    allPools.add(candidate);
    return candidate;
  }

  function destroyLease(lease: ClientLease): void {
    if (lease.released) return;
    lease.released = true;
    try {
      lease.client.release(true);
    } catch (error: unknown) {
      pi.logger.warn("Could not destroy PostgreSQL client", { message: asError(error).message });
    }
  }

  async function releaseLease(lease: ClientLease): Promise<void> {
    try {
      if (!lease.released) {
        lease.client.release();
        lease.released = true;
      }
    } finally {
      if (lease.temporary) {
        await closePool(lease.pool);
      }
    }
  }

  async function abortable<T>(
    work: () => Promise<T>,
    signal: AbortSignal | undefined,
    onAbort: () => void,
  ): Promise<T> {
    if (!signal) return work();
    if (signal.aborted) {
      try { onAbort(); } catch { /* disposal is best-effort after cancellation */ }
      throw new QueryAbortError();
    }

    const { promise: cancellation, reject } = Promise.withResolvers<never>();
    const listener = () => {
      try { onAbort(); } catch { /* disposal is best-effort after cancellation */ }
      reject(new QueryAbortError());
    };
    signal.addEventListener("abort", listener, { once: true });
    try {
      return await Promise.race([work(), cancellation]);
    } finally {
      signal.removeEventListener("abort", listener);
    }
  }

  async function connectWithAbort(target: pg.Pool, signal?: AbortSignal): Promise<pg.PoolClient> {
    if (signal?.aborted) throw new QueryAbortError();
    const connecting = target.connect();
    return abortable(() => connecting, signal, () => {
      void connecting.then(
        (client) => {
          try { client.release(true); } catch { /* the pool may already be closed */ }
        },
        () => { /* the original connection error is observed by Promise.race */ },
      );
    });
  }

  async function querySingle(
    lease: ClientLease,
    config: ExtendedQueryConfig,
    signal?: AbortSignal,
  ): Promise<pg.QueryResult> {
    const result = await abortable(
      () => lease.client.query(config),
      signal,
      () => destroyLease(lease),
    );
    if (Array.isArray(result)) {
      throw new Error("Expected one SQL statement result, but received multiple results");
    }
    return result;
  }

  async function acquireClient(
    databaseUrl: string | undefined,
    signal: AbortSignal | undefined,
    forceDefault = false,
  ): Promise<ClientLease> {
    const defaultUrl = selectedUrl || process.env.POSTGRES_URL;
    const targetUrl = databaseUrl || defaultUrl;
    if (!targetUrl) {
      throw new Error("No database URL provided. Use /pg-connect <url> or set POSTGRES_URL env var, or pass it to the tool.");
    }

    const temporary = !forceDefault && Boolean(databaseUrl && databaseUrl !== defaultUrl);
    if (!temporary && pool && targetUrl === currentUrl) {
      const client = await connectWithAbort(pool, signal);
      return { client, pool, temporary: false, released: false };
    }

    const candidate = createPool(targetUrl);
    let lease: ClientLease | null = null;
    try {
      const client = await connectWithAbort(candidate, signal);
      lease = { client, pool: candidate, temporary, released: false };
      await querySingle(lease, extendedQuery("SELECT 1"), signal);
      if (signal?.aborted) throw new QueryAbortError();

      if (!temporary) {
        const previous = pool;
        pool = candidate;
        currentUrl = targetUrl;
        if (previous && previous !== candidate) {
          await abortable(() => closePool(previous), signal, () => {});
        }
      }
      if (signal?.aborted) throw new QueryAbortError();
      return lease;
    } catch (error: unknown) {
      if (lease) destroyLease(lease);
      const activated = !temporary && pool === candidate;
      if (!activated) {
        if (isAbortError(error, signal)) {
          void closePool(candidate);
        } else {
          await closePool(candidate);
        }
      }
      throw error;
    }
  }

  async function runReadOnly(
    sql: string,
    values: unknown[] | undefined,
    databaseUrl: string | undefined,
    signal: AbortSignal | undefined,
    errorPrefix: string,
    rowCountField: "rowCount" | "count" = "rowCount",
  ): Promise<ToolResult> {
    let lease: ClientLease | null = null;
    let transactionStarted = false;
    let result: ToolResult;

    try {
      lease = await acquireClient(databaseUrl, signal);
      await querySingle(lease, extendedQuery("BEGIN TRANSACTION READ ONLY"), signal);
      transactionStarted = true;
      const queryResult = await querySingle(
        lease,
        extendedQuery(sql, values, MAX_RESULT_ROWS + 1),
        signal,
      );
      const serialized = serializeRows(queryResult.rows);
      const content: ToolResult["content"] = [{ type: "text", text: serialized.text }];
      if (serialized.truncated) {
        content.push({
          type: "text",
          text: `Result truncated to ${serialized.returnedRows} rows (${serialized.bytes} bytes).`,
        });
      }
      result = {
        content,
        details: {
          [rowCountField]: queryResult.rowCount,
          returnedRows: serialized.returnedRows,
          truncated: serialized.truncated,
          bytes: serialized.bytes,
        },
      };
    } catch (error: unknown) {
      result = isAbortError(error, signal) ? abortedResult() : errorResult(errorPrefix, error);
    }

    if (lease && !transactionStarted && !lease.released) {
      // A failed BEGIN has unknown transaction state, so do not reuse the session.
      destroyLease(lease);
    }
    if (lease && signal?.aborted && !lease.released) {
      destroyLease(lease);
      result = abortedResult();
    } else if (lease && transactionStarted && !lease.released) {
      try {
        await querySingle(lease, extendedQuery("ROLLBACK"), signal);
      } catch (error: unknown) {
        destroyLease(lease);
        if (isAbortError(error, signal)) {
          result = abortedResult();
        } else {
          pi.logger.warn("Could not roll back PostgreSQL transaction", { message: asError(error).message });
          if (!result.isError) result = errorResult("Error rolling back query", error);
        }
      }
    }

    if (lease) {
      try {
        await releaseLease(lease);
      } catch (error: unknown) {
        destroyLease(lease);
        if (!result.isError && !result.isAborted) {
          result = errorResult("Error releasing PostgreSQL connection", error);
        }
      }
    }
    return result;
  }

  pi.on("session_shutdown", async () => {
    pool = null;
    currentUrl = null;
    selectedUrl = null;
    await Promise.all(Array.from(allPools, (target) => closePool(target)));
  });

  pi.registerCommand("pg-connect", {
    description: "Connect to a PostgreSQL database (e.g. postgresql://user:pass@localhost:5432/mydb)",
    handler: async (args, ctx) => {
      const url = args.trim();
      if (!url) {
        ctx.ui.notify("Please provide a connection URL", "error");
        return;
      }
      let lease: ClientLease | null = null;
      const alreadyCurrent = pool !== null && currentUrl === url;
      try {
        lease = await acquireClient(url, undefined, true);
        if (alreadyCurrent) {
          await querySingle(lease, extendedQuery("SELECT 1"));
        }
        selectedUrl = url;
        ctx.ui.notify("Connected to PostgreSQL database", "info");
      } catch (error: unknown) {
        if (lease) destroyLease(lease);
        ctx.ui.notify(`Failed to connect: ${asError(error).message}`, "error");
      } finally {
        if (lease) {
          try {
            await releaseLease(lease);
          } catch (error: unknown) {
            destroyLease(lease);
            pi.logger.warn("Could not release PostgreSQL connection", { message: asError(error).message });
          }
        }
      }
    }
  });

  pi.registerTool({
    name: "pg_list_tables",
    label: "Postgres: List Tables",
    description: "List all tables in the public schema of the connected PostgreSQL database",
    parameters: z.object({
      databaseUrl: z.string().optional().describe("Optional database URL. If not provided, uses the connected/env URL."),
    }),
    async execute(_id, params, signal, _onUpdate, _ctx) {
      return runReadOnly(
        "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'",
        undefined,
        params.databaseUrl,
        signal,
        "Error listing tables",
        "count",
      );
    }
  });

  pi.registerTool({
    name: "pg_get_schema",
    label: "Postgres: Get Schema",
    description: "Get the column names and data types for a specific table in the PostgreSQL database",
    parameters: z.object({
      tableName: z.string().describe("Name of the table"),
      databaseUrl: z.string().optional().describe("Optional database URL. If not provided, uses the connected/env URL."),
    }),
    async execute(_id, params, signal, _onUpdate, _ctx) {
      return runReadOnly(
        "SELECT column_name, data_type FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1",
        [params.tableName],
        params.databaseUrl,
        signal,
        "Error getting schema",
        "count",
      );
    }
  });

  pi.registerTool({
    name: "pg_query",
    label: "Postgres: Query",
    description: "Execute a read-only SQL query against the PostgreSQL database",
    parameters: z.object({
      sql: z.string().describe("The SQL query to execute"),
      databaseUrl: z.string().optional().describe("Optional database URL. If not provided, uses the connected/env URL."),
    }),
    async execute(_id, params, signal, _onUpdate, _ctx) {
      if (signal?.aborted) return abortedResult();
      try {
        validateReadOnlySql(params.sql);
      } catch (error: unknown) {
        return errorResult("Invalid read-only SQL", error);
      }
      return runReadOnly(params.sql, undefined, params.databaseUrl, signal, "Error executing query");
    }
  });
}
