import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

const DEFAULT_MAX_BYTES = 50 * 1024;
const DEFAULT_MAX_LINES = 2000;

function formatSize(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function truncateHead(content: string, options: { maxBytes?: number; maxLines?: number } = {}) {
	const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
	const maxLines = options.maxLines ?? DEFAULT_MAX_LINES;
	const totalBytes = Buffer.byteLength(content, "utf8");
	const lines = content.split(/\r?\n/);
	let output = lines.slice(0, maxLines).join("\n");
	const outputBuffer = Buffer.from(output, "utf8");
	if (outputBuffer.length > maxBytes) {
		output = outputBuffer.subarray(0, maxBytes).toString("utf8");
	}
	const outputBytes = Buffer.byteLength(output, "utf8");
	return {
		content: output,
		truncated: outputBytes < totalBytes || lines.length > maxLines,
		outputLines: output ? output.split(/\r?\n/).length : 0,
		totalLines: lines.length,
		outputBytes,
		totalBytes,
	};
}

export default function firecrawlExtension(pi: ExtensionAPI) {
	const { z } = pi.zod;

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
			if (signal?.aborted) return { content: [{ type: "text", text: "Cancelled" }], isAborted: true };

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
			let res: Response;
			try {
				res = await fetch("https://api.firecrawl.dev/v1/scrape", {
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
			} catch (error) {
				if (signal?.aborted) return { content: [{ type: "text", text: "Cancelled" }], isAborted: true };
				throw error;
			}

			if (!res.ok) {
				const errorText = await res.text();
				throw new Error(`Firecrawl API error (${res.status}): ${errorText}`);
			}

			const data = await res.json();
			if (signal?.aborted) return { content: [{ type: "text", text: "Cancelled" }], isAborted: true };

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
