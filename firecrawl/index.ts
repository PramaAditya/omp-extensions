import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

interface PiInternals {
	truncateHead: (content: string, options: { maxBytes?: number; maxLines?: number }) => {
		content: string;
		truncated: boolean;
		bytesBefore: number;
		bytesAfter: number;
		outputLines: number;
		totalLines: number;
		outputBytes: number;
		totalBytes: number;
	};
	formatSize: (bytes: number) => string;
	DEFAULT_MAX_BYTES: number;
	DEFAULT_MAX_LINES: number;
}

export default function firecrawlExtension(pi: ExtensionAPI) {
	const { z } = pi.zod;
	const { truncateHead, formatSize, DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES } = (pi as unknown as { pi: PiInternals }).pi;

	pi.registerTool({
		name: "firecrawl_scrape",
		label: "Firecrawl Scrape",
		description: "Scrape a single URL using Firecrawl and return clean markdown content.",
		promptSnippet: "Scrape a webpage and extract clean markdown content using Firecrawl",
		promptGuidelines: [
			"Use firecrawl_scrape when you need to read the full content of a specific webpage in clean markdown format.",
			"Use this for extracting documentation, articles, or data from known URLs."
		],
		parameters: z.object({
			url: z.string().describe("The URL to scrape"),
			onlyMainContent: z.boolean().optional().default(true).describe("Only extract the main content, excluding navs/footers. Default: true")
		}),
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			if (signal?.aborted) return { content: [{ type: "text", text: "Cancelled" }] };

			const { url, onlyMainContent = true } = params;

			// 1. Resolve API Key
			let apiKey = process.env.FIRECRAWL_API_KEY;
			if (!apiKey) {
				try {
					const authPath = join(homedir(), ".pi", "agent", "auth.json");
					const auth = JSON.parse(readFileSync(authPath, "utf-8"));
					apiKey = auth?.firecrawl?.key || auth?.FIRECRAWL_API_KEY;
				} catch (e) {}
			}

			if (!apiKey) {
				throw new Error("FIRECRAWL_API_KEY environment variable is not set, nor found in ~/.pi/agent/auth.json");
			}

			if (ctx.hasUI) {
				ctx.ui.notify(`Scraping URL with Firecrawl: ${url}`, "info");
			}

			// 2. Fetch from Firecrawl API
			const res = await fetch("https://api.firecrawl.dev/v1/scrape", {
				method: "POST",
				headers: {
					"Authorization": `Bearer ${apiKey}`,
					"Content-Type": "application/json"
				},
				body: JSON.stringify({
					url,
					formats: ["markdown"],
					onlyMainContent
				}),
				signal
			});

			if (!res.ok) {
				const errorText = await res.text();
				throw new Error(`Firecrawl API error (${res.status}): ${errorText}`);
			}

			const data = await res.json();

			if (!data.success) {
				throw new Error(`Firecrawl failed: ${data.error || 'Unknown error'}`);
			}

			let markdown = data.data.markdown || "";
			const title = data.data.metadata?.title || url;

			let fullContent = `# ${title}\n\n${markdown}`;

			// 3. Output Truncation for Agent Safety
			const truncation = truncateHead(fullContent, {
				maxLines: DEFAULT_MAX_LINES,
				maxBytes: DEFAULT_MAX_BYTES,
			});

			let resultText = truncation.content;

			if (truncation.truncated) {
				const tempId = randomBytes(4).toString("hex");
				const tempPath = join(tmpdir(), `firecrawl_${tempId}.md`);
				writeFileSync(tempPath, fullContent, "utf8");

				resultText += `\n\n[Output truncated: ${truncation.outputLines} of ${truncation.totalLines} lines`;
				resultText += ` (${formatSize(truncation.outputBytes)} of ${formatSize(truncation.totalBytes)}).`;
				resultText += ` Full output saved to: ${tempPath}]`;
			}

			return {
				content: [{ type: "text", text: resultText }],
				details: { metadata: data.data.metadata }
			};
		}
	});
}
