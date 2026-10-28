import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

interface SessionEntry {
	type: string;
	message?: {
		role: string;
		content: string | Array<{ type: string; text?: string }>;
	};
}

interface GeminiPart {
	text?: string;
}

interface GeminiCandidate {
	content?: {
		parts?: GeminiPart[];
	};
}

interface GeminiResponse {
	candidates?: GeminiCandidate[];
}

export default function (pi: ExtensionAPI) {
	function getApiKey(): string | null {
		let apiKey = process.env.GEMINI_API_KEY;
		if (!apiKey) {
			try {
				const authPath = join(homedir(), ".pi", "agent", "auth.json");
				const auth = JSON.parse(readFileSync(authPath, "utf-8")) as { google?: { key?: string } };
				if (auth && auth.google && typeof auth.google.key === "string") {
					apiKey = auth.google.key;
				}
			} catch (e) {}
		}
		return apiKey || null;
	}

	pi.registerCommand("rename-auto", {
		description: "Automatically suggest and set a clean, descriptive name for the active session based on recent messages.",
		handler: async (args, ctx) => {
			const apiKey = getApiKey();
			if (!apiKey) {
				ctx.ui.notify("Error: GEMINI_API_KEY is not configured.", "error");
				return;
			}

			ctx.ui.notify("Analyzing conversation to auto-rename...", "info");

			// 1. Gather recent conversation entries
			const branchEntries = ctx.sessionManager.getBranch() as unknown as SessionEntry[];
			const messages = branchEntries
				.filter((e) => e.type === "message" && e.message && (e.message.role === "user" || e.message.role === "assistant"))
				.map((e) => {
					if (!e.message) return "";
					const role = e.message.role;
					let text = "";
					if (typeof e.message.content === "string") {
						text = e.message.content;
					} else if (Array.isArray(e.message.content)) {
						text = e.message.content
							.map((part) => (typeof part === "string" ? part : part.text || ""))
							.filter(Boolean)
							.join(" ");
					}
					return `${role.toUpperCase()}: ${text}`;
				})
				.filter(Boolean)
				.slice(-15); // Take up to the last 15 messages for context

			if (messages.length === 0) {
				ctx.ui.notify("Not enough messages in this session to auto-rename.", "warning");
				return;
			}

			const contextPayload = messages.join("\n\n");

			const prompt = `You are a helper utility inside Oh My Pi (OMP) terminal agent.
Based on the following conversation history, suggest a single, very concise, highly descriptive, and professional name for this terminal session (e.g. "Fix Next.js hydration error", "Deploy auth gateway", "Refactor exa search").

The name MUST be between 3 to 7 words.
Respond ONLY with the name itself. No quotes, no prefix, no explanations, no markdown formatting. Just the plain text name.

CONVERSATION:
${contextPayload}`;

			try {
				const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-lite:generateContent?key=${apiKey}`;

				const response = await fetch(geminiUrl, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						contents: [
							{ parts: [{ text: prompt }] }
						]
					})
				});

				if (!response.ok) {
					throw new Error(`Gemini API status ${response.status}`);
				}

				const resData = await response.json() as GeminiResponse;
				let suggestedName = resData.candidates?.[0]?.content?.parts?.[0]?.text?.trim();

				if (!suggestedName) {
					throw new Error("No name suggested by Gemini.");
				}

				// Strip potential outer quotes or markdown
				suggestedName = suggestedName.replace(/^["']|["']$/g, "").trim();

				await pi.setSessionName(suggestedName);
				ctx.ui.notify(`Session renamed to: "${suggestedName}"`, "success");
			} catch (err: unknown) {
				const errMsg = err instanceof Error ? err.message : String(err);
				ctx.ui.notify(`Failed to auto-rename session: ${errMsg}`, "error");
			}
		}
	});
}
