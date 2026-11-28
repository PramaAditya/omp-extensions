import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { execFile } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { extname, join } from "node:path";

const MAX_INLINE_MEDIA_BYTES = 19 * 1024 * 1024;

function runYtDlp(args: string[], signal?: AbortSignal): Promise<void> {
	const { promise, resolve, reject } = Promise.withResolvers<void>();
	execFile(
		"yt-dlp",
		args,
		{ timeout: 180_000, maxBuffer: 2 * 1024 * 1024, windowsHide: true, signal },
		(error) => error ? reject(error) : resolve()
	);
	return promise;
}

function audioMimeType(filePath: string): string {
	switch (extname(filePath).toLowerCase()) {
		case ".m4a": return "audio/mp4";
		case ".mp3": return "audio/mpeg";
		case ".ogg": return "audio/ogg";
		case ".opus": return "audio/opus";
		case ".wav": return "audio/wav";
		case ".flac": return "audio/flac";
		default: return "audio/webm";
	}
}

export default function (pi: ExtensionAPI) {
	const { z } = pi.zod;
	pi.registerTool({
		name: "read_youtube",
		label: "read_youtube",
		description: "Analyze, transcribe, or summarize a public YouTube video using Gemini with a yt-dlp subtitle or audio fallback.",
		parameters: z.object({
			url: z.string().describe("The full YouTube video URL (e.g., https://www.youtube.com/watch?v=xjucOlb_mFM)"),
			prompt: z.string()
				.optional()
				.default("Analyze this video and provide a comprehensive summary in Indonesian, including key chapters/timestamps, main arguments/takeaways, and actionable insights.")
				.describe("Instructions for Gemini on what to extract, summarize, or analyze from the video."),
			detailLevel: z.enum(["summary", "detailed", "transcript"])
				.optional()
				.default("detailed")
				.describe("Specify the granularity of the response: 'summary' (quick bullet points), 'detailed' (comprehensive analysis with timestamps), or 'transcript' (as close to full transcript/translation as possible).")
		}),

		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const { url, prompt, detailLevel } = params as { url: string; prompt: string; detailLevel: string };
			if (signal?.aborted) {
				return { content: [{ type: "text", text: "Aborted by user." }], isAborted: true };
			}

			let apiKey = process.env.GEMINI_API_KEY;
			if (!apiKey) {
				try {
					const authPath = join(homedir(), ".pi", "agent", "auth.json");
					const auth = JSON.parse(readFileSync(authPath, "utf-8"));
					apiKey = auth?.google?.key;
				} catch {}
			}
			if (!apiKey) {
				return {
					content: [{ type: "text", text: "Error: GEMINI_API_KEY is not set in environment or ~/.pi/agent/auth.json." }],
					isError: true
				};
			}

			const cleanUrl = url.trim();
			if (!cleanUrl.includes("youtube.com") && !cleanUrl.includes("youtu.be")) {
				return {
					content: [{ type: "text", text: `Error: "${url}" does not appear to be a valid YouTube URL.` }],
					isError: true
				};
			}

			let model = "gemini-3.1-flash-lite";
			for (const role of ["video", "vision"]) {
				try {
					const resolved = ctx.models.resolve(`@${role}`);
					if (resolved?.provider === "google") {
						model = resolved.id;
						break;
					}
				} catch {}
			}

			let instruction = prompt;
			if (detailLevel === "summary") {
				instruction = `Provide a concise high-level summary of this video in Indonesian. Focus on the core message, main points, and key conclusions.\n\nAdditional Instructions: ${prompt}`;
			} else if (detailLevel === "transcript") {
				instruction = `Extract and generate a full, highly accurate timestamped transcript of this video, translated/written in Indonesian. Ensure all major segments and quotes are captured with timestamps.\n\nAdditional Instructions: ${prompt}`;
			} else {
				instruction = `Analyze this video comprehensively in Indonesian. Provide:\n1. A detailed overview of the video's theme.\n2. A chronological breakdown with timestamps/chapters.\n3. The key insights, data points, or arguments presented.\n4. Actionable takeaways or conclusions.\n\nAdditional Instructions: ${prompt}`;
			}

			const workDir = mkdtempSync(join(tmpdir(), "read-youtube-"));
			try {
				if (ctx.hasUI) ctx.ui.notify(`Processing YouTube video: ${cleanUrl} (${detailLevel})`, "info");
				onUpdate?.({ content: [{ type: "text", text: `Downloading subtitles with yt-dlp: ${cleanUrl}` }] });

				let inputMode: "subtitles" | "audio" = "subtitles";
				let mediaPart: { text: string } | { inline_data: { mime_type: string; data: string } };
				try {
					await runYtDlp([
						"--no-playlist",
						"--skip-download",
						"--write-subs",
						"--write-auto-subs",
						"--sub-langs", "id,en.*,en",
						"--sub-format", "vtt",
						"--output", join(workDir, "video.%(ext)s"),
						cleanUrl,
					], signal);
					const subtitlePath = readdirSync(workDir)
						.filter((name) => name.toLowerCase().endsWith(".vtt"))
						.sort()[0];
					if (!subtitlePath) throw new Error("No manual or automatic subtitles are available.");
					const subtitles = readFileSync(join(workDir, subtitlePath), "utf8");
					mediaPart = { text: `The following WebVTT subtitles were downloaded from YouTube. Base the answer only on this transcript; do not invent visual details.\n\n${subtitles}` };
				} catch (subtitleError) {
					if (signal?.aborted) throw subtitleError;
					inputMode = "audio";
					onUpdate?.({ content: [{ type: "text", text: "Subtitles unavailable; downloading audio with yt-dlp for Gemini transcription." }] });
					await runYtDlp([
						"--no-playlist",
						"--format", "bestaudio[ext=m4a]/bestaudio",
						"--max-filesize", String(MAX_INLINE_MEDIA_BYTES),
						"--output", join(workDir, "audio.%(ext)s"),
						cleanUrl,
					], signal);
					const audioName = readdirSync(workDir).find((name) => name.startsWith("audio."));
					if (!audioName) throw new Error("yt-dlp did not download subtitles or a suitably small audio file.");
					const audioPath = join(workDir, audioName);
					if (statSync(audioPath).size > MAX_INLINE_MEDIA_BYTES) {
						throw new Error("Downloaded audio exceeds Gemini's 20 MB inline media limit.");
					}
					mediaPart = {
						inline_data: {
							mime_type: audioMimeType(audioPath),
							data: readFileSync(audioPath).toString("base64"),
						},
					};
				}

				if (signal?.aborted) {
					return { content: [{ type: "text", text: "Aborted by user." }], isAborted: true };
				}
				onUpdate?.({ content: [{ type: "text", text: `Analyzing ${inputMode} with ${model}...` }] });
				const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
					method: "POST",
					headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
					signal,
					body: JSON.stringify({ contents: [{ parts: [{ text: instruction }, mediaPart] }] })
				});
				if (!response.ok) {
					throw new Error(`Gemini API returned status ${response.status}: ${await response.text()}`);
				}
				const responseData = await response.json();
				const textResult = responseData.candidates?.[0]?.content?.parts?.[0]?.text;
				if (!textResult) throw new Error("Gemini API response structure was unexpected or empty.");

				return {
					content: [{ type: "text", text: `### YouTube Analysis: [${cleanUrl}]\n\n${textResult}` }],
					details: { url: cleanUrl, detailLevel, model, inputMode }
				};
			} catch (error: unknown) {
				if (signal?.aborted) {
					return { content: [{ type: "text", text: "Aborted by user." }], isAborted: true };
				}
				const errMessage = error instanceof Error ? error.message : String(error);
				return {
					content: [{ type: "text", text: `Error analyzing YouTube video: ${errMessage}\n\nThis tool requires yt-dlp on PATH. It downloads public subtitles when available, otherwise public audio, and sends only the downloaded content to Gemini.` }],
					isError: true
				};
			} finally {
				rmSync(workDir, { recursive: true, force: true });
			}
		}
	});
}
