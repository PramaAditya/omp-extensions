import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { readFileSync, existsSync } from "fs";
import { join } from "path";
import { homedir } from "os";

// Helper function to extract Exa key from central auth.json
function getExaApiKey(): string | undefined {
  const authPath = join(homedir(), ".pi/agent/auth.json");
  if (existsSync(authPath)) {
    try {
      const data = JSON.parse(readFileSync(authPath, "utf-8"));
      return data?.exa?.key;
    } catch (e) {
      return undefined;
    }
  }
  return process.env.EXA_API_KEY;
}

export default function (pi: ExtensionAPI) {
  const { z } = pi.zod;

  // 1. REGISTER THE NEURAL WEB SEARCH TOOL
  pi.registerTool({
    name: "exa_search",
    label: "Exa Search",
    description: "Search the web using Exa's semantic/neural search engine to find extremely high-quality and relevant web pages, articles, or resources.",
    promptSnippet: "Perform semantic or keyword web search via Exa",
    promptGuidelines: [
      "Use exa_search when you need real-time web results, documentation, or news.",
      "Prefer neural search (default) for natural language queries, and keyword search when looking for exact matching terms."
    ],
    parameters: z.object({
      query: z.string().describe("The search query (e.g., 'Hermes Agent Nous Research GitHub')"),
      numResults: z.number().optional().default(5).describe("Number of search results to return (default 5, max 10)"),
      useAutoprompt: z.boolean().optional().default(true).describe("Convert query into a prompt optimized for Exa (default true)"),
      type: z.string().optional().default("neural").describe("Search type: 'neural' (semantic) or 'keyword' (default 'neural')")
    }),

    async execute(toolCallId, params, signal, onUpdate, ctx) {
      if (signal?.aborted) {
        return { content: [{ type: "text", text: "Aborted by user." }] };
      }

      const apiKey = getExaApiKey();
      if (!apiKey) {
        return {
          content: [{ type: "text", text: "Error: Exa API Key not configured in ~/.pi/agent/auth.json" }],
          isError: true
        };
      }

      if (ctx.hasUI) {
        ctx.ui.notify(`Searching Exa for: "${params.query}"`, "info");
      }

      try {
        const response = await fetch("https://api.exa.ai/search", {
          method: "POST",
          headers: {
            "x-api-key": apiKey,
            "content-type": "application/json"
          },
          body: JSON.stringify({
            query: params.query,
            useAutoprompt: params.useAutoprompt,
            type: params.type,
            numResults: params.numResults
          }),
          signal
        });

        if (!response.ok) {
          const errText = await response.text();
          throw new Error(`Exa API returned ${response.status}: ${errText}`);
        }

        const data: any = await response.json();
        const results = data.results || [];

        if (results.length === 0) {
          return {
            content: [{ type: "text", text: "No results found." }]
          };
        }

        // Format search results cleanly for the LLM
        let textResult = `Exa Search results for: "${params.query}"\n\n`;
        results.forEach((r: any, idx: number) => {
          textResult += `[${idx + 1}] ${r.title}\n`;
          textResult += `URL: ${r.url}\n`;
          if (r.publishedDate) {
            textResult += `Published: ${r.publishedDate}\n`;
          }
          if (r.score) {
            textResult += `Relevance Score: ${Math.round(r.score * 100)}%\n`;
          }
          textResult += `\n`;
        });

        return {
          content: [{ type: "text", text: textResult }],
          details: { query: params.query, numResults: params.numResults, type: params.type, resultCount: results.length }
        };
      } catch (err: any) {
        return {
          content: [{ type: "text", text: `Error: ${err.message}` }],
          isError: true
        };
      }
    }
  });

  // 2. REGISTER THE WEBPAGE SCRAPER / CONTENT EXTRACTOR TOOL
  pi.registerTool({
    name: "exa_get_contents",
    label: "Exa Get Contents",
    description: "Extract clean, parsed markdown/text content of specific web URLs using Exa's highly accurate content extractor.",
    promptSnippet: "Extract clean readable text/markdown from specific web URLs",
    promptGuidelines: [
      "Use exa_get_contents to read the text inside a specific webpage or documentation URL returned from search results."
    ],
    parameters: z.object({
      urls: z.array(z.string()).describe("The web URLs to parse")
    }),

    async execute(toolCallId, params, signal, onUpdate, ctx) {
      if (signal?.aborted) {
        return { content: [{ type: "text", text: "Aborted by user." }] };
      }

      const apiKey = getExaApiKey();
      if (!apiKey) {
        return {
          content: [{ type: "text", text: "Error: Exa API Key not configured in ~/.pi/agent/auth.json" }],
          isError: true
        };
      }

      if (ctx.hasUI) {
        ctx.ui.notify(`Extracting content for ${params.urls.join(", ")}`, "info");
      }

      try {
        const response = await fetch("https://api.exa.ai/contents", {
          method: "POST",
          headers: {
            "x-api-key": apiKey,
            "content-type": "application/json"
          },
          body: JSON.stringify({
            urls: params.urls
          }),
          signal
        });

        if (!response.ok) {
          const errText = await response.text();
          throw new Error(`Exa API returned ${response.status}: ${errText}`);
        }

        const data: any = await response.json();
        const contents = data.results || [];

        if (contents.length === 0) {
          return {
            content: [{ type: "text", text: "No content extracted." }]
          };
        }

        let textResult = "";
        contents.forEach((c: any) => {
          textResult += `=== CONTENT FROM URL: ${c.url} ===\n`;
          textResult += `Title: ${c.title}\n\n`;
          textResult += c.text || "No readable content found.";
          textResult += `\n\n=========================================\n\n`;
        });

        return {
          content: [{ type: "text", text: textResult }],
          details: { urlCount: params.urls.length, extractedCount: contents.length }
        };
      } catch (err: any) {
        return {
          content: [{ type: "text", text: `Error: ${err.message}` }],
          isError: true
        };
      }
    }
  });
}
