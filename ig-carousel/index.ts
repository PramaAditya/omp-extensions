import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { readFileSync, existsSync } from "fs";
import { REDAKSI_MCP_TOOLS, type RedaksiClientConfig } from "D:/Developer/ig-news-maker-bot/src/mcp/tools.ts";

const REPO_ROOT = "D:/Developer/ig-news-maker-bot";
const ENV_PATH = `${REPO_ROOT}/.env`;

function loadRepoEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  if (existsSync(ENV_PATH)) {
    const content = readFileSync(ENV_PATH, "utf-8");
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const eqIdx = line.indexOf("=");
      if (eqIdx === -1) continue;
      const key = line.slice(0, eqIdx).trim();
      let val = line.slice(eqIdx + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      env[key] = val;
    }
    for (const [k, v] of Object.entries(env)) {
      if (v.includes("${")) {
        env[k] = v.replace(/\$\{([a-zA-Z0-9_]+)\}/g, (_, varName) => env[varName] || process.env[varName] || "");
      }
    }
  }
  return env;
}

function getClientConfigFromRepoEnv(): RedaksiClientConfig {
  const env = loadRepoEnv();
  const apiUrl = (
    env.REDAKSI_API_URL ||
    env.APP_URL ||
    process.env.REDAKSI_API_URL ||
    process.env.APP_URL ||
    "https://ignewsbot.rekapancatama.com"
  ).replace(/\/$/, "");
  const apiKey =
    env.REDAKSI_API_KEY ||
    env.DASHBOARD_PASSWORD ||
    process.env.REDAKSI_API_KEY ||
    process.env.DASHBOARD_PASSWORD ||
    "";
  return { apiUrl, apiKey };
}

export default function (pi: ExtensionAPI) {
  // Register all 23 Redaksi.AI MCP tools
  for (const toolDef of REDAKSI_MCP_TOOLS) {
    pi.registerTool({
      name: toolDef.name,
      label: toolDef.label,
      description: toolDef.description,
      promptSnippet: toolDef.description,
      parameters: toolDef.schema,
      async execute(_toolCallId, params) {
        const config = getClientConfigFromRepoEnv();
        const result = await toolDef.execute(params, config);
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          details: result,
        };
      },
    });
  }

  // Backward-compatible aliases for legacy tool names
  const listAccountsTool = REDAKSI_MCP_TOOLS.find((t) => t.name === "redaksi_list_accounts")!;
  const createFromScriptTool = REDAKSI_MCP_TOOLS.find((t) => t.name === "redaksi_create_from_script")!;

  pi.registerTool({
    name: "ig_list_connections",
    label: "Redaksi.AI: List Connections (Alias)",
    description: listAccountsTool.description,
    promptSnippet: listAccountsTool.description,
    parameters: listAccountsTool.schema,
    async execute(_toolCallId, params) {
      const config = getClientConfigFromRepoEnv();
      const result = await listAccountsTool.execute(params, config);
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        details: result,
      };
    },
  });

  pi.registerTool({
    name: "ig_create_carousel_from_script",
    label: "Redaksi.AI: Create Carousel from Script (Alias)",
    description: createFromScriptTool.description,
    promptSnippet: createFromScriptTool.description,
    parameters: createFromScriptTool.schema,
    async execute(_toolCallId, params) {
      const config = getClientConfigFromRepoEnv();
      const result = await createFromScriptTool.execute(params, config);
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        details: result,
      };
    },
  });
}
