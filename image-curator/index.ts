import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { spawn, ChildProcess } from "node:child_process";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";

let openserpProcess: ChildProcess | null = null;

function sleep(ms: number): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setTimeout(resolve, ms);
	return promise;
}

export default function imageCuratorExtension(pi: ExtensionAPI) {
	const { z } = pi.zod;

	pi.on("session_shutdown", async () => {
		if (openserpProcess) {
			openserpProcess.kill();
			openserpProcess = null;
		}
	});

	pi.registerTool({
		name: "curate_images",
		label: "Curate Images",
		description: "Search for images using OpenSERP and use Gemini to evaluate and select the best, visually distinct images matching your context.",
		promptSnippet: "Search and curate images using OpenSERP and Gemini",
		promptGuidelines: ["Use curate_images when you need to find specific visual references or context-relevant images from the web."],
		parameters: z.object({
			query: z.string().describe("Search query for OpenSERP"),
			context: z.string().describe("Context explaining what kind of images are needed"),
			targetCount: z.number().optional().default(1).describe("Number of images to find (default 1)")
		}),
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			if (signal?.aborted) return { content: [{ type: "text", text: "Cancelled" }] };

			const { query, context, targetCount = 1 } = params;
			const port = 7000;

			if (ctx.hasUI) {
				ctx.ui.notify(`Starting image curation for: ${query}`, "info");
			}

			if (!openserpProcess) {
				const binPath = join(__dirname, "bin", process.platform === "win32" ? "openserp.exe" : "openserp");
				openserpProcess = spawn(binPath, ["serve", "-a", "127.0.0.1", "-p", port.toString()]);

				// Listen for exit to reset the process handle
				openserpProcess.on('exit', () => {
					openserpProcess = null;
				});

				await sleep(3000);
			}

			if (signal?.aborted) return { content: [{ type: "text", text: "Cancelled" }] };

			const searchRes = await fetch(`http://127.0.0.1:${port}/google/image?limit=20&text=${encodeURIComponent(query)}`, { signal });
			if (!searchRes.ok) {
				throw new Error(`OpenSERP search failed: ${searchRes.statusText}`);
			}
			const searchData = await searchRes.json();
			const results = searchData.results || [];
			if (results.length === 0) {
				return { content: [{ type: "text", text: "No images found." }] };
			}

			const candidates = [];
			for (const res of results.slice(0, 10)) {
				const url = res.image?.thumbnail || res.image?.url;
				if (!url) continue;
				try {
					const dl = await fetch(url, { signal: AbortSignal.timeout(5000) });
					if (!dl.ok) continue;
					const mimeType = dl.headers.get("content-type") || "image/jpeg";
					if (mimeType.includes("text/html") || mimeType.includes("svg")) continue;

					const arrayBuffer = await dl.arrayBuffer();
					const base64 = Buffer.from(arrayBuffer).toString('base64');
					candidates.push({
						id: res.id,
						url: res.image.url,
						title: res.title,
						mimeType: mimeType.split(";")[0],
						base64
					});
				} catch (e) {
					// ignore download errors
				}
			}

			if (candidates.length === 0) {
				return { content: [{ type: "text", text: "Failed to download any candidate thumbnails." }] };
			}

			if (signal?.aborted) return { content: [{ type: "text", text: "Cancelled" }] };

			let apiKey = process.env.GEMINI_API_KEY;
			if (!apiKey) {
				try {
					const authPath = join(homedir(), ".pi", "agent", "auth.json");
					const auth = JSON.parse(readFileSync(authPath, "utf-8"));
					apiKey = auth?.google?.key;
				} catch (e) {}
			}
			if (!apiKey) {
				throw new Error("GEMINI_API_KEY missing or not found in ~/.pi/agent/auth.json");
			}

			const messages = [
				{
					role: "user",
					parts: [
						{ text: `Context: ${context}\n\nGoal: We need up to ${targetCount} best image(s). Select the most relevant and visually distinct images from the following candidates.` },
					]
				}
			];

			for (let i = 0; i < candidates.length; i++) {
				messages[0].parts.push({ text: `Candidate Index: ${i}` });
				messages[0].parts.push({
					inline_data: {
						mime_type: candidates[i].mimeType,
						data: candidates[i].base64
					}
				});
			}

			const schema = {
				type: "OBJECT",
				properties: {
					selected: {
						type: "ARRAY",
						items: {
							type: "OBJECT",
							properties: {
								candidateIndex: { type: "INTEGER", description: "The index of the candidate image" },
								relevanceScore: { type: "INTEGER", description: "Score from 1 to 10" },
								description: { type: "STRING", description: "Why this image was selected" }
							}
						}
					}
				}
			};

			const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${apiKey}`;
			const llmRes = await fetch(geminiUrl, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					contents: messages,
					generationConfig: {
						response_mime_type: "application/json",
						response_schema: schema
					}
				}),
				signal
			});

			if (!llmRes.ok) {
				const err = await llmRes.text();
				throw new Error(`Gemini evaluation failed: ${err}`);
			}

			const llmData = await llmRes.json();
			const rawText = llmData?.candidates?.[0]?.content?.parts?.[0]?.text;
			if (!rawText) throw new Error("No response from Gemini");

			const parsed = JSON.parse(rawText);
			const selectedIndices = parsed.selected || [];

			const curated = selectedIndices.map((sel: { candidateIndex: number; relevanceScore: number; description: string }) => {
				const c = candidates[sel.candidateIndex];
				if (!c) return null;
				return {
					url: c.url,
					title: c.title,
					relevanceScore: sel.relevanceScore,
					description: sel.description
				};
			}).filter(Boolean).slice(0, targetCount);

			if (curated.length === 0) {
				return { content: [{ type: "text", text: "Gemini did not select any images." }] };
			}

			return {
				content: [{ type: "text", text: `Curated ${curated.length} images:\n\n${JSON.stringify(curated, null, 2)}` }],
				details: { curated }
			};
		}
	});
}