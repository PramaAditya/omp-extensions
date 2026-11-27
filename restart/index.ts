import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

const RESTART_EXIT_CODE = 42;

export default function restartExtension(pi: ExtensionAPI): void {
	pi.registerCommand("restart", {
		description: "Exit omp with code 42 so a shell wrapper can auto-restart it",
		handler: async (_args, ctx) => {
			ctx.ui.notify("Restarting omp...", "info");
			process.exit(RESTART_EXIT_CODE);
		},
	});
}
