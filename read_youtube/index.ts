import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

export default function (pi: ExtensionAPI) {
	const { z } = pi.zod;
	pi.registerTool({
		name: "read_youtube",
		label: "read_youtube",
		description: "Analyze, transcribe, or summarize any public YouTube video natively using Google Gemini's multimodal video understanding API.",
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

		async execute(toolCallId, params, signal, onUpdate, ctx) {
			const { url, prompt, detailLevel } = params as { url: string; prompt: string; detailLevel: string };
			if (signal?.aborted) {
				return { content: [{ type: "text", text: "Aborted by user." }] };
			}

			// 1. Resolve Gemini API Key
			let apiKey = process.env.GEMINI_API_KEY;
			if (!apiKey) {
				try {
					const authPath = join(homedir(), ".pi", "agent", "auth.json");
					const auth = JSON.parse(readFileSync(authPath, "utf-8"));
					apiKey = auth?.google?.key;
				} catch (e) {}
			}

			if (!apiKey) {
				return {
					content: [
						{ type: "text", text: "Error: GEMINI_API_KEY is not set in environment or ~/.pi/agent/auth.json." }
					],
					isError: true
				};
			}

			// Clean up/validate YouTube URL
			let cleanUrl = url.trim();
			if (!cleanUrl.includes("youtube.com") && !cleanUrl.includes("youtu.be")) {
				return {
					content: [
						{ type: "text", text: `Error: "${url}" does not appear to be a valid YouTube URL.` }
					],
					isError: true
				};
			}

			if (ctx.hasUI) {
				ctx.ui.notify(`Processing YouTube video: ${cleanUrl} (${detailLevel})`, "info");
			}
			onUpdate?.({
				content: [{ type: "text", text: `🎥 Processing YouTube video: ${cleanUrl}...\nLevel of Detail: ${detailLevel}` }]
			});

			let instruction = prompt;
			if (detailLevel === "summary") {
				instruction = `Provide a concise high-level summary of this video in Indonesian. Focus on the core message, main points, and key conclusions.\n\nAdditional Instructions: ${prompt}`;
			} else if (detailLevel === "transcript") {
				instruction = `Extract and generate a full, highly accurate timestamped transcript of this video, translated/written in Indonesian. Ensure all major segments and quotes are captured with timestamps.\n\nAdditional Instructions: ${prompt}`;
			} else {
				instruction = `Analyze this video comprehensively in Indonesian. Provide:\n1. A detailed overview of the video's theme.\n2. A chronological breakdown with timestamps/chapters.\n3. The key insights, data points, or arguments presented.\n4. Actionable takeaways or conclusions.\n\nAdditional Instructions: ${prompt}`;
			}

			try {
				// Use gemini-3.1-flash-lite as the ultra-fast and cheap model for video understanding
				const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-lite:generateContent?key=${apiKey}`;

				const response = await fetch(geminiUrl, {
					method: "POST",
					headers: {
						"Content-Type": "application/json"
					},
					signal,
					body: JSON.stringify({
						contents: [
							{
								parts: [
									{ text: instruction },
									{
										file_data: {
											mime_type: "video/mp4",
											file_uri: cleanUrl
										}
									}
								]
							}
						]
					})
				});

				if (!response.ok) {
					const errorText = await response.text();
					throw new Error(`Gemini API returned status ${response.status}: ${errorText}`);
				}

				const responseData = await response.json();
				const textResult = responseData.candidates?.[0]?.content?.parts?.[0]?.text;

				if (!textResult) {
					throw new Error("Gemini API response structure was unexpected or empty.");
				}

				return {
					content: [
						{
							type: "text",
							text: `### 🎥 YouTube Analysis: [${cleanUrl}]\n\n${textResult}`
						}
					],
					details: {
						url: cleanUrl,
						detailLevel,
						model: "gemini-3.1-flash-lite"
					}
				};
			} catch (error: unknown) {
				const errMessage = error instanceof Error ? error.message : String(error);
				return {
					content: [
						{
							type: "text",
							text: `Error analyzing YouTube video with Gemini: ${errMessage}\n\nFallback: If this fails, make sure the video is public and the Gemini API key is valid.`
						}
					],
					isError: true
				};
			}
		}
	});
}