import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { homedir } from "node:os";

const MAX_DOCUMENT_BYTES = 64 * 1024;
const MAX_TOTAL_CONTENT_BYTES = 256 * 1024;
const MAX_SCRAPE_RESPONSE_BYTES = 2 * 1024 * 1024;

let cachedExaApiKey: Promise<string | undefined> | undefined;

async function resolveExaApiKey(): Promise<string | undefined> {
  try {
    const authPath = join(homedir(), ".pi", "agent", "auth.json");
    const data = JSON.parse(await readFile(authPath, "utf-8"));
    return data?.exa?.key || process.env.EXA_API_KEY;
  } catch {
    return process.env.EXA_API_KEY;
  }
}

function getExaApiKey(): Promise<string | undefined> {
  cachedExaApiKey ??= resolveExaApiKey();
  return cachedExaApiKey;
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    await response.body?.cancel();
    throw new Error(`Exa response exceeds the ${maxBytes}-byte limit`);
  }
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel();
        throw new Error(`Exa response exceeds the ${maxBytes}-byte limit`);
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
    return Buffer.concat(chunks, totalBytes).toString("utf-8");
  } finally {
    reader.releaseLock();
  }
}

function truncateUtf8(text: string, maxBytes: number): { text: string; byteLength: number; truncated: boolean } {
  const bytes = Buffer.from(text, "utf-8");
  if (bytes.length <= maxBytes) return { text, byteLength: bytes.length, truncated: false };
  const truncatedText = bytes.subarray(0, maxBytes).toString("utf-8");
  return { text: truncatedText, byteLength: Buffer.byteLength(truncatedText), truncated: true };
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
        return { content: [{ type: "text", text: "Aborted by user." }], isAborted: true };
      }

      const apiKey = await getExaApiKey();
      if (signal?.aborted) {
        return { content: [{ type: "text", text: "Aborted by user." }], isAborted: true };
      }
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
          const errText = await readBoundedText(response, 64 * 1024);
          throw new Error(`Exa API returned ${response.status}: ${errText}`);
        }

        const data: any = await response.json();
        const results = data.results || [];
        if (signal?.aborted) {
          return { content: [{ type: "text", text: "Aborted by user." }], isAborted: true };
        }

        if (results.length === 0) {
          return {
            content: [{ type: "text", text: "No results found." }]
          };
        }

        // Format search results cleanly for the LLM
        let textResult = `Exa Search results for: "${params.query}"\n\n`;
        for (const [idx, r] of results.entries()) {
          if (signal?.aborted) {
            return { content: [{ type: "text", text: "Aborted by user." }], isAborted: true };
          }
          textResult += `[${idx + 1}] ${r.title}\n`;
          textResult += `URL: ${r.url}\n`;
          if (r.publishedDate) {
            textResult += `Published: ${r.publishedDate}\n`;
          }
          if (r.score) {
            textResult += `Relevance Score: ${Math.round(r.score * 100)}%\n`;
          }
          textResult += `\n`;
        }

        return {
          content: [{ type: "text", text: textResult }],
          details: { query: params.query, numResults: params.numResults, type: params.type, resultCount: results.length }
        };
      } catch (err: unknown) {
        if (signal?.aborted) {
          return { content: [{ type: "text", text: "Aborted by user." }], isAborted: true };
        }
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text", text: `Error: ${message}` }],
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
        return { content: [{ type: "text", text: "Aborted by user." }], isAborted: true };
      }

      const apiKey = await getExaApiKey();
      if (signal?.aborted) {
        return { content: [{ type: "text", text: "Aborted by user." }], isAborted: true };
      }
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
          const errText = await readBoundedText(response, 64 * 1024);
          throw new Error(`Exa API returned ${response.status}: ${errText}`);
        }

        const data: any = JSON.parse(await readBoundedText(response, MAX_SCRAPE_RESPONSE_BYTES));
        const contents = data.results || [];
        if (signal?.aborted) {
          return { content: [{ type: "text", text: "Aborted by user." }], isAborted: true };
        }

        if (contents.length === 0) {
          return {
            content: [{ type: "text", text: "No content extracted." }]
          };
        }

        let textResult = "";
        let totalContentBytes = 0;
        for (const c of contents) {
          if (signal?.aborted) {
            return { content: [{ type: "text", text: "Aborted by user." }], isAborted: true };
          }
          const remainingBytes = MAX_TOTAL_CONTENT_BYTES - totalContentBytes;
          if (remainingBytes <= 0) {
            textResult += "[Remaining content omitted: total content byte limit reached.]\n";
            break;
          }
          const document = truncateUtf8(
            typeof c.text === "string" && c.text ? c.text : "No readable content found.",
            Math.min(MAX_DOCUMENT_BYTES, remainingBytes)
          );
          totalContentBytes += document.byteLength;
          textResult += `=== CONTENT FROM URL: ${c.url} ===\n`;
          textResult += `Title: ${c.title}\n\n`;
          textResult += document.text;
          if (document.truncated) {
            textResult += "\n[Document truncated: per-document or total content byte limit reached.]";
          }
          textResult += `\n\n=========================================\n\n`;
        }

        return {
          content: [{ type: "text", text: textResult }],
          details: { urlCount: params.urls.length, extractedCount: contents.length }
        };
      } catch (err: unknown) {
        if (signal?.aborted) {
          return { content: [{ type: "text", text: "Aborted by user." }], isAborted: true };
        }
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text", text: `Error: ${message}` }],
          isError: true
        };
      }
    }
  });
}
