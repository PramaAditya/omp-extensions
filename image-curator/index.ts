import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { spawn, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";

const OPENSERP_STARTUP_TIMEOUT_MS = 15_000;
const DOWNLOAD_TIMEOUT_MS = 5_000;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_TOTAL_IMAGE_BYTES = 20 * 1024 * 1024;

let openserpProcess: ChildProcess | null = null;
let openserpReady: Promise<number> | null = null;

function cancelledResult() {
	return { content: [{ type: "text" as const, text: "Cancelled" }], isAborted: true };
}

function throwIfAborted(signal?: AbortSignal): void {
	if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
}

function withTimeout(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
	const timeout = AbortSignal.timeout(timeoutMs);
	return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function getAvailablePort(): Promise<number> {
	const { promise, resolve, reject } = Promise.withResolvers<number>();
	const server = createServer();
	server.unref();
	server.once("error", reject);
	server.listen(0, "127.0.0.1", () => {
		const address = server.address();
		if (!address || typeof address === "string") {
			server.close();
			reject(new Error("Could not allocate an OpenSERP port"));
			return;
		}
		server.close((error) => error ? reject(error) : resolve(address.port));
	});
	return promise;
}

async function probeOpenSerp(port: number, signal?: AbortSignal): Promise<boolean> {
	try {
		const response = await fetch(`http://127.0.0.1:${port}/`, {
			signal: withTimeout(signal, 750),
		});
		await response.body?.cancel();
		return true;
	} catch (error) {
		throwIfAborted(signal);
		return false;
	}
}

async function waitForOpenSerp(port: number, child: ChildProcess, signal?: AbortSignal): Promise<void> {
	let processError: Error | null = null;
	const onError = (error: Error) => { processError = error; };
	const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
		processError = new Error(`OpenSERP exited before becoming ready (${code ?? signal ?? "unknown"})`);
	};
	child.on("error", onError);
	child.on("exit", onExit);
	const deadline = Date.now() + OPENSERP_STARTUP_TIMEOUT_MS;
	try {
		while (Date.now() < deadline) {
			throwIfAborted(signal);
			if (processError) throw processError;
			if (await probeOpenSerp(port, signal)) return;
			await delay(100, undefined, { signal });
		}
		throw new Error("OpenSERP did not become ready within 15 seconds");
	} finally {
		child.off("error", onError);
		child.off("exit", onExit);
	}
}

async function startOpenSerp(signal?: AbortSignal): Promise<number> {
	const port = await getAvailablePort();
	throwIfAborted(signal);
	const binPath = join(__dirname, "bin", process.platform === "win32" ? "openserp.exe" : "openserp");
	const child = spawn(binPath, ["serve", "-a", "127.0.0.1", "-p", port.toString()], { stdio: "ignore" });
	openserpProcess = child;
	const clearProcess = () => {
		if (openserpProcess === child) {
			openserpProcess = null;
			openserpReady = null;
		}
	};
	child.once("error", clearProcess);
	child.once("exit", clearProcess);
	try {
		await waitForOpenSerp(port, child, signal);
		return port;
	} catch (error) {
		clearProcess();
		if (child.exitCode === null && child.signalCode === null) child.kill();
		throw error;
	}
}

async function ensureOpenSerp(signal?: AbortSignal): Promise<number> {
	throwIfAborted(signal);
	if (!openserpReady) {
		const startup = startOpenSerp(signal);
		openserpReady = startup;
		startup.catch(() => {
			if (openserpReady === startup) openserpReady = null;
		});
	}
	const startup = openserpReady;
	if (!signal) return startup;
	const { promise: aborted, reject } = Promise.withResolvers<never>();
	const onAbort = () => reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
	signal.addEventListener("abort", onAbort, { once: true });
	try {
		return await Promise.race([startup, aborted]);
	} finally {
		signal.removeEventListener("abort", onAbort);
	}
}

const AI_TAG_REGEX = /\b(ai[- ]?generated|midjourney|stable[- ]?diffusion|dall-?e|generative[- ]?ai)\b/i;

function resolvePixabayApiKey(): string | undefined {
	if (process.env.PIXABAY_API_KEY?.trim()) return process.env.PIXABAY_API_KEY.trim();
	const envPath = join(homedir(), ".omp", "agent", ".env");
	if (!existsSync(envPath)) return undefined;
	try {
		const m = readFileSync(envPath, "utf-8").match(/^PIXABAY_API_KEY=(.+)$/m);
		if (m?.[1]) return m[1].trim().replace(/^["']|["']$/g, "");
	} catch {}
	return undefined;
}

async function searchPixabayImages(
	query: string,
	orientation: "all" | "horizontal" | "vertical" = "all",
	signal?: AbortSignal,
) {
	const apiKey = resolvePixabayApiKey();
	if (!apiKey) {
		throw new Error("PIXABAY_API_KEY not found in environment or ~/.omp/agent/.env");
	}
	const params = new URLSearchParams({
		key: apiKey,
		q: query,
		image_type: "photo",
		orientation,
		safesearch: "true",
		per_page: "30",
		order: "popular",
	});
	const res = await fetch(`https://pixabay.com/api/?${params.toString()}`, {
		signal: withTimeout(signal, 15_000),
	});
	if (!res.ok) {
		throw new Error(`Pixabay search failed: HTTP ${res.status}`);
	}
	const data = (await res.json()) as {
		hits?: Array<{
			id: number;
			type?: string;
			tags?: string;
			user?: string;
			pageURL?: string;
			webformatURL?: string;
			largeImageURL?: string;
			isAiGenerated?: boolean;
			isLowQuality?: boolean;
		}>;
	};
	const clean = [];
	for (const h of data.hits ?? []) {
		if (h.isAiGenerated === true || h.isLowQuality === true || AI_TAG_REGEX.test(h.tags || "")) continue;
		if (h.type && h.type !== "photo") continue;
		clean.push({
			id: `pixabay-${h.id}`,
			title: h.tags || `Pixabay photo ${h.id}`,
			source: "pixabay" as const,
			photographer: h.user,
			pageURL: h.pageURL,
			image: { url: h.largeImageURL || h.webformatURL, thumbnail: h.webformatURL || h.largeImageURL },
		});
		if (clean.length >= 12) break;
	}
	return clean;
}

async function readBoundedImage(response: Response, maxBytes: number, signal?: AbortSignal): Promise<Buffer> {
	const declaredLength = Number(response.headers.get("content-length"));
	if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
		await response.body?.cancel();
		throw new Error("Image exceeds the download size limit");
	}
	if (!response.body) return Buffer.alloc(0);
	const reader = response.body.getReader();
	const chunks: Buffer[] = [];
	let totalBytes = 0;
	try {
		while (true) {
			throwIfAborted(signal);
			const { done, value } = await reader.read();
			if (done) break;
			totalBytes += value.byteLength;
			if (totalBytes > maxBytes) {
				await reader.cancel();
				throw new Error("Image exceeds the download size limit");
			}
			chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
		}
		return Buffer.concat(chunks, totalBytes);
	} finally {
		reader.releaseLock();
	}
}

export default function imageCuratorExtension(pi: ExtensionAPI) {
	const { z } = pi.zod;

	pi.on("session_shutdown", async () => {
		openserpProcess?.kill();
		openserpProcess = null;
		openserpReady = null;
	});

	pi.registerTool({
		name: "curate_images",
		label: "Curate Images",
		description: "Search for images using OpenSERP, Pixabay (royalty-free non-AI photos), or both, and use Gemini to evaluate and select the best, visually distinct images matching your context.",
		promptSnippet: "Search and curate images using OpenSERP/Pixabay and Gemini",
		promptGuidelines: ["Use curate_images when you need to find specific visual references or context-relevant images from the web or royalty-free Pixabay stock."],
		parameters: z.object({
			query: z.string().describe("Search query for OpenSERP and/or Pixabay"),
			context: z.string().describe("Context explaining what kind of images are needed"),
			targetCount: z.number().optional().default(1).describe("Number of images to find (default 1)"),
			source: z.enum(["openserp", "pixabay", "both"]).optional().default("openserp").describe("Image source: 'openserp' (Google Images), 'pixabay' (royalty-free non-AI photos), or 'both' (default 'openserp')"),
			orientation: z.enum(["all", "horizontal", "vertical"]).optional().default("all").describe("Pixabay orientation filter (default 'all')"),
		}),
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			try {
				if (signal?.aborted) return cancelledResult();

				const { query, context, targetCount = 1, source = "openserp", orientation = "all" } = params;

				if (ctx.hasUI) {
					ctx.ui.notify(`Starting image curation (${source}) for: ${query}`, "info");
				}

				interface RawImageHit {
					id?: string | number;
					title?: string;
					source?: "openserp" | "pixabay";
					photographer?: string;
					pageURL?: string;
					image?: { url?: string; thumbnail?: string };
				}
				const fetchOpenSerp = async (): Promise<RawImageHit[]> => {
					const port = await ensureOpenSerp(signal);
					throwIfAborted(signal);
					const searchRes = await fetch(`http://127.0.0.1:${port}/google/image?limit=20&text=${encodeURIComponent(query)}`, { signal });
					if (!searchRes.ok) {
						throw new Error(`OpenSERP search failed: ${searchRes.statusText}`);
					}
					const searchData = (await searchRes.json()) as { results?: RawImageHit[] };
					throwIfAborted(signal);
					return (searchData.results || []).map((r) => ({ ...r, source: "openserp" as const }));
				};

				let results: RawImageHit[] = [];
				if (source === "pixabay") {
					results = await searchPixabayImages(query, orientation, signal);
				} else if (source === "both") {
					const [osHits, pxHits] = await Promise.all([
						fetchOpenSerp().catch(() => [] as RawImageHit[]),
						searchPixabayImages(query, orientation, signal).catch(() => [] as RawImageHit[]),
					]);
					results = [...pxHits.slice(0, 5), ...osHits.slice(0, 5)];
				} else {
					results = await fetchOpenSerp();
				}
				if (results.length === 0) {
					return { content: [{ type: "text", text: "No images found." }] };
				}
				const candidates = [];
				let totalImageBytes = 0;
				for (const res of results.slice(0, 10)) {
					throwIfAborted(signal);
					const remainingBytes = MAX_TOTAL_IMAGE_BYTES - totalImageBytes;
					if (remainingBytes <= 0) break;
					const url = res.image?.thumbnail || res.image?.url;
					if (!url) continue;
					try {
						const dl = await fetch(url, { signal: withTimeout(signal, DOWNLOAD_TIMEOUT_MS) });
						if (!dl.ok) {
							await dl.body?.cancel();
							continue;
						}
						const mimeType = dl.headers.get("content-type") || "image/jpeg";
						if (mimeType.includes("text/html") || mimeType.includes("svg")) {
							await dl.body?.cancel();
							continue;
						}

						const bytes = await readBoundedImage(dl, Math.min(MAX_IMAGE_BYTES, remainingBytes), signal);
						if (bytes.length === 0) continue;
						totalImageBytes += bytes.length;
						candidates.push({
							id: res.id,
							url: res.image.url,
							title: res.title,
							source: res.source || "openserp",
							photographer: res.photographer,
							pageURL: res.pageURL,
							mimeType: mimeType.split(";")[0],
							base64: bytes.toString("base64")
						});
					} catch (error) {
						if (signal?.aborted) return cancelledResult();
						// Ignore individual download failures and try the next candidate.
					}
				}

			if (candidates.length === 0) {
				return { content: [{ type: "text", text: "Failed to download any candidate thumbnails." }] };
			}

			if (signal?.aborted) return cancelledResult();

			const model = ctx.models.resolve("@vision");
			if (model.provider !== "google") {
				throw new Error("Image curation requires a Google model configured for @vision");
			}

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
				throwIfAborted(signal);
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

			const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model.id)}:generateContent`;
			const llmRes = await fetch(geminiUrl, {
				method: "POST",
				headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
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
			throwIfAborted(signal);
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
					source: c.source,
					...(c.photographer ? { photographer: c.photographer } : {}),
					...(c.pageURL ? { pageURL: c.pageURL } : {}),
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
			} catch (error) {
				if (signal?.aborted) return cancelledResult();
				throw error;
			}
		}
	});
}