import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { readFileSync, existsSync } from "fs";
import { spawn } from "child_process";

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
        env[k] = v.replace(/\$\{([a-zA-Z0-9_]+)\}/g, (_, ref) => env[ref] || process.env[ref] || "");
      }
    }
  }
  return env;
}

export default function (pi: ExtensionAPI) {
  const { z } = pi.zod;

  pi.registerTool({
    name: "ig_list_connections",
    label: "IG Bot: List Connections",
    description: "List all Instagram connections configured on ignewsbot.rekapancatama.com (e.g. AA Geopolitik, Poros Perjuangan).",
    promptSnippet: "List available Instagram connections and their IDs from ignewsbot.rekapancatama.com",
    parameters: z.object({}),
    async execute(_toolCallId, _params, signal) {
      const env = loadRepoEnv();
      const appUrl = (env.APP_URL || process.env.APP_URL || "https://ignewsbot.rekapancatama.com").replace(/\/$/, "");
      const password = env.DASHBOARD_PASSWORD || process.env.DASHBOARD_PASSWORD;

      if (!password) {
        return {
          content: [{ type: "text", text: "Error: DASHBOARD_PASSWORD not found in D:/Developer/ig-news-maker-bot/.env" }],
          isError: true
        };
      }

      const res = await fetch(`${appUrl}/api/connections`, {
        headers: { Authorization: `Bearer ${password}` },
        signal
      });
      if (!res.ok) {
        return {
          content: [{ type: "text", text: `Error ${res.status}: ${await res.text()}` }],
          isError: true
        };
      }
      const connections: Array<{ id: number; name: string; bufferChannelNetwork?: string }> = await res.json();
      const lines = connections.map(c => `- ID ${c.id}: ${c.name} (${c.bufferChannelNetwork || "instagram"})`);
      return {
        content: [{ type: "text", text: `Available Connections:\n${lines.join("\n")}` }],
        details: { connections }
      };
    }
  });

  pi.registerTool({
    name: "ig_create_carousel_from_script",
    label: "IG Bot: Create Carousel from Script",
    description: "Create an AA Geopolitik (or other template) Instagram carousel from a multi-slide script (Slide 1 = Cover title+subtitle, Slide 2..N = dynamic body slides with minimal text changes, auto AI images, and rendered 1080x1350 PNGs in production).",
    promptSnippet: "Create an Instagram carousel from a slide script, generate AI images, and render slides on ignewsbot.rekapancatama.com",
    promptGuidelines: [
      "Use ig_create_carousel_from_script when the user wants to turn a multi-slide script (Slide 1 ... Slide N) into an AA Geopolitik carousel post in production.",
      "Use mode='draft' (default) to run the 4-step production pipeline: parse script -> generate Cover AI image -> generate all Slide AI images -> render final 1080x1350 PNGs into the production queue."
    ],
    parameters: z.object({
      script: z.string().describe("Full multi-slide script (e.g. 'Slide 1\\nHeadline: ...\\nTeks: ...\\nSlide 2...')"),
      connectionId: z.number().optional().describe("Connection ID (if omitted, auto-selects AA Geopolitik / ID 5)"),
      templateId: z.string().optional().default("image:aa.geopolitik:carousel_analysis").describe("Template ID (default: image:aa.geopolitik:carousel_analysis)"),
      mode: z.enum(["draft", "worker", "preview"]).optional().default("draft").describe("'draft' = full step-by-step production creation (parse + generate cover/slide AI images + render PNGs on ignewsbot.rekapancatama.com); 'preview' = test text & prompts only; 'worker' = enqueue async background job")
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const env = loadRepoEnv();
      const appUrl = (env.APP_URL || process.env.APP_URL || "https://ignewsbot.rekapancatama.com").replace(/\/$/, "");
      const password = env.DASHBOARD_PASSWORD || process.env.DASHBOARD_PASSWORD;

      if (!password) {
        return {
          content: [{ type: "text", text: "Error: DASHBOARD_PASSWORD not found in D:/Developer/ig-news-maker-bot/.env" }],
          isError: true
        };
      }

      let connId = params.connectionId;
      if (!connId) {
        try {
          const cRes = await fetch(`${appUrl}/api/connections`, {
            headers: { Authorization: `Bearer ${password}` },
            signal
          });
          if (cRes.ok) {
            const conns: Array<{ id: number; name: string }> = await cRes.json();
            const geo = conns.find(c => /geopolitik|aa\./i.test(c.name));
            connId = geo ? geo.id : (conns[0]?.id || 5);
          }
        } catch {
          connId = 5;
        }
      }

      if (ctx.hasUI) {
        ctx.ui.notify(`Generating carousel in production (mode: ${params.mode}, connection: ${connId})...`, "info");
      }

      // Both 'draft' and 'worker' execute the reliable 4-step production pipeline via test_pipeline_aa_geopolitik_text.ts
      const saveToQueue = params.mode !== "preview";
      const runnerOutput = await new Promise<string>((resolve, reject) => {
        const child = spawn(
          "npx",
          ["tsx", "scripts/test_pipeline_aa_geopolitik_text.ts"],
          {
            cwd: REPO_ROOT,
            shell: true,
            env: {
              ...process.env,
              ...env,
              INPUT_TEXT: params.script,
              CONNECTION_ID: String(connId),
              SAVE_TO_QUEUE: saveToQueue ? "true" : "false"
            }
          }
        );

        let stdout = "";
        let stderr = "";
        child.stdout.on("data", d => { stdout += d.toString(); });
        child.stderr.on("data", d => { stderr += d.toString(); });
        child.on("error", reject);
        child.on("close", code => {
          if (code !== 0) {
            reject(new Error(`Runner exited with code ${code}: ${stderr || stdout}`));
          } else {
            resolve(stdout);
          }
        });
      });

      return {
        content: [{ type: "text", text: runnerOutput }],
        details: { connectionId: connId, mode: params.mode }
      };
    }
  });
}
