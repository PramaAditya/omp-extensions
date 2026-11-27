import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

interface HandoffSession {
	compact(
		customInstructions?: string,
		options?: { mode?: "handoff" | "default" },
	): Promise<{ summary: string } | undefined>;
}

interface PiHostInternals {
	AgentRegistry?: {
		global(): {
			get(id: string): { session?: HandoffSession } | undefined;
		};
	};
	MAIN_AGENT_ID?: string;
}

export default function handoffNewExtension(pi: ExtensionAPI): void {
	pi.registerCommand("ho", {
		description: "Generate a handoff summary and start a fresh session with it (no files written to project)",
		handler: async (args, ctx) => {
			const focus = args.trim() || undefined;
			const host = ("pi" in pi && pi.pi && typeof pi.pi === "object" ? pi.pi : undefined) as
				| PiHostInternals
				| undefined;
			const mainId = host?.MAIN_AGENT_ID ?? "main";
			const mainSession = host?.AgentRegistry?.global().get(mainId)?.session;

			if (!mainSession) {
				ctx.ui.notify("Could not access active session for handoff.", "error");
				return;
			}

			if (ctx.sessionManager.getEntries().length === 0) {
				ctx.ui.notify("Current session is empty — nothing to hand off.", "warning");
				return;
			}

			const parentSession = ctx.sessionManager.getSessionFile();
			ctx.ui.notify("Generating handoff summary...", "info");

			let summary: string | undefined;
			try {
				const result = await mainSession.compact(focus, { mode: "handoff" });
				summary = result?.summary?.trim();
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				ctx.ui.notify(`Handoff failed: ${msg}`, "error");
				return;
			}

			if (!summary) {
				ctx.ui.notify("Handoff produced no summary; staying in current session.", "warning");
				return;
			}

			const { cancelled } = await ctx.newSession({ parentSession });
			if (cancelled) {
				ctx.ui.notify("New session cancelled.", "info");
				return;
			}

			pi.sendMessage(
				{
					customType: "handoff-context",
					content:
						"Continuing from a previous session handoff. Use this as working context for the tasks ahead:\n\n" +
						summary,
					display: true,
					attribution: "user",
				},
				{ triggerTurn: false },
			);

			ctx.ui.notify("Started new session with handoff context.", "info");
		},
	});
}
