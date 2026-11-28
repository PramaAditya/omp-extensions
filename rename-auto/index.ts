import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

interface SessionEntry {
	type: string;
	message?: {
		role: string;
		content: string | Array<{ type: string; text?: string }>;
	};
}

interface OpenAICompatibleResponse {
	choices?: Array<{
		message?: {
			content?: string;
		};
	}>;
}

const REQUEST_TIMEOUT_MS = 30_000;

function buildChatCompletionsUrl(baseUrl: string): string {
	const trimmed = baseUrl.trim().replace(/\/+$/, "");
	if (trimmed.endsWith("/chat/completions")) return trimmed;
	return `${trimmed}/chat/completions`;
}

export default function (pi: ExtensionAPI) {
	async function generateOpenAICompatibleName(options: {
		model: {
			id: string;
			provider: string;
			api?: string;
			baseUrl?: string;
			headers?: Record<string, string>;
			authHeader?: boolean;
			reasoning?: boolean;
		};
		apiKey?: string;
		prompt: string;
	}): Promise<string> {
		const { model, apiKey, prompt } = options;
		if (!model.baseUrl) {
			throw new Error(`Model "${model.provider}/${model.id}" does not expose a baseUrl.`);
		}

		const headers: Record<string, string> = {
			...model.headers,
			"Content-Type": "application/json",
		};
		if (apiKey && model.authHeader !== false) {
			const hasAuth = Object.keys(headers).some((key) => key.toLowerCase() === "authorization");
			if (!hasAuth) {
				headers.Authorization = `Bearer ${apiKey}`;
			}
		}
		const body: Record<string, unknown> = {
			model: model.id,
			messages: [{ role: "user", content: prompt }],
			max_tokens: 256,
			temperature: 0.2,
		};
		if (model.reasoning) {
			body.reasoning_effort = "low";
		}

		const response = await fetch(buildChatCompletionsUrl(model.baseUrl), {
			method: "POST",
			headers,
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
			body: JSON.stringify(body),
		});

		if (!response.ok) {
			const errorBody = await response.text();
			throw new Error(`${model.provider} API status ${response.status}${errorBody ? `: ${errorBody.slice(0, 200)}` : ""}`);
		}

		const resData = await response.json() as OpenAICompatibleResponse;
		const content = resData.choices?.[0]?.message?.content;
		return typeof content === "string" ? content.trim() : "";
	}

	pi.registerCommand("rename-auto", {
		description: "Automatically suggest and set a clean, descriptive name for the active session based on recent messages.",
		handler: async (args, ctx) => {
			const notify = (message: string, type: "info" | "warning" | "error" | "success"): void => {
				if (ctx.hasUI) ctx.ui.notify(message, type);
			};


			notify("Analyzing conversation to auto-rename...", "info");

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
				.filter(Boolean);

			const selectedMessages =
				messages.length <= 15
					? messages
					: [...messages.slice(0, 4), ...messages.slice(-11)];

			if (selectedMessages.length === 0) {
				notify("Not enough messages in this session to auto-rename.", "warning");
				return;
			}

			const contextPayload = selectedMessages.join("\n\n");

			const prompt = `You are a helper utility inside Oh My Pi (OMP) terminal agent.
Based on the following conversation history, suggest a single, very concise, highly descriptive, and professional name for this terminal session (e.g. "Fix Next.js hydration error", "Deploy auth gateway", "Refactor exa search").

The name MUST be between 3 to 7 words.
Respond ONLY with the name itself. No quotes, no prefix, no explanations, no markdown formatting. Just the plain text name.

CONVERSATION:
${contextPayload}`;

			try {
				const model = ctx.models.resolve("@autorename") as
					| {
							id: string;
							provider: string;
							api?: string;
							baseUrl?: string;
							headers?: Record<string, string>;
							authHeader?: boolean;
							reasoning?: boolean;
					  }
					| undefined;
				if (!model) {
					throw new Error("The @autorename model role could not be resolved.");
				}
				if (model.api && model.api !== "openai-completions") {
					throw new Error(`The @autorename model role must use an OpenAI-compatible (openai-completions) model, got "${model.api}".`);
				}

				const registry = ctx.modelRegistry as { getApiKey?: (model: unknown) => Promise<string | undefined> | string | undefined } | undefined;
				const apiKey = await registry?.getApiKey?.(model);
				let suggestedName = await generateOpenAICompatibleName({ model, apiKey, prompt });

				if (!suggestedName) {
					throw new Error(`No name suggested by ${model.provider}/${model.id}.`);
				}
				// Strip potential outer quotes or markdown
				suggestedName = suggestedName.replace(/^["']|["']$/g, "").trim();

				await pi.setSessionName(suggestedName);
				notify(`Session renamed to: "${suggestedName}"`, "success");
			} catch (err: unknown) {
				const errMsg = err instanceof Error ? err.message : String(err);
				notify(`Failed to auto-rename session: ${errMsg}`, "error");
			}
		}
	});
}
