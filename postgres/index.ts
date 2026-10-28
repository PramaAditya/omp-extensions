import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import pg from "pg";

export default function postgresExtension(pi: ExtensionAPI) {
  const { z } = pi.zod;
  
  let pool: pg.Pool | null = null;
  let currentUrl: string | null = null;

  function getPool(url?: string): pg.Pool {
    const targetUrl = url || currentUrl || process.env.POSTGRES_URL;
    if (!targetUrl) {
      throw new Error("No database URL provided. Use /pg-connect <url> or set POSTGRES_URL env var, or pass it to the tool.");
    }
    if (pool && targetUrl === currentUrl) {
      return pool;
    }
    if (pool) {
      pool.end().catch((err: unknown) => {
        const error = err instanceof Error ? err : new Error(String(err));
        pi.logger.error("Failed to end previous pool", { error });
      });
    }
    currentUrl = targetUrl;
    pool = new pg.Pool({ connectionString: currentUrl });
    return pool;
  }

  pi.on("session_shutdown", async () => {
    if (pool) {
      await pool.end();
      pool = null;
    }
  });

  pi.registerCommand("pg-connect", {
    description: "Connect to a PostgreSQL database (e.g. postgresql://user:pass@localhost:5432/mydb)",
    handler: async (args, ctx) => {
      const url = args.trim();
      if (!url) {
        ctx.ui.notify("Please provide a connection URL", "error");
        return;
      }
      try {
        getPool(url);
        ctx.ui.notify("Connected to PostgreSQL database", "info");
      } catch (err: unknown) {
        const error = err instanceof Error ? err : new Error(String(err));
        ctx.ui.notify(`Failed to connect: ${error.message}`, "error");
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
    async execute(_id, params, _signal, _onUpdate, _ctx) {
      const client = await getPool(params.databaseUrl).connect();
      try {
        const result = await client.query(
          "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'"
        );
        return {
          content: [{ type: "text", text: JSON.stringify(result.rows, null, 2) }],
          details: { count: result.rowCount },
        };
      } finally {
        client.release();
      }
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
    async execute(_id, params, _signal, _onUpdate, _ctx) {
      const client = await getPool(params.databaseUrl).connect();
      try {
        const result = await client.query(
          "SELECT column_name, data_type FROM information_schema.columns WHERE table_name = $1",
          [params.tableName]
        );
        return {
          content: [{ type: "text", text: JSON.stringify(result.rows, null, 2) }],
          details: { count: result.rowCount },
        };
      } finally {
        client.release();
      }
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
    async execute(_id, params, _signal, _onUpdate, _ctx) {
      const client = await getPool(params.databaseUrl).connect();
      try {
        await client.query("BEGIN TRANSACTION READ ONLY");
        const result = await client.query(params.sql);
        return {
          content: [{ type: "text", text: JSON.stringify(result.rows, null, 2) }],
          details: { rowCount: result.rowCount },
        };
      } catch (err: unknown) {
        const error = err instanceof Error ? err : new Error(String(err));
        return {
          isError: true,
          content: [{ type: "text", text: `Error executing query: ${error.message}` }],
        };
      } finally {
        client.query("ROLLBACK").catch((error: unknown) => {
          const err = error instanceof Error ? error : new Error(String(error));
          pi.logger.warn("Could not roll back transaction:", { message: err.message });
        });
        client.release();
      }
    }
  });
}
