import { spawn } from "child_process";
import { writeFileSync } from "fs";
import { join } from "path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

export default function dictationAutostartExtension(pi: ExtensionAPI): void {
	pi.on("session_start", async (event, _ctx) => {
			try {
				const scriptPath = join(__dirname, "global_dictation.py");
				const errorLogPath = join(__dirname, "launch_error.log");
				const child = spawn("pythonw", [scriptPath], {
					detached: true,
					stdio: "ignore",
					shell: false,
					windowsHide: true,
					env: {
						...process.env,
						PYTHONIOENCODING: "utf-8"
					}
				});
				child.on("error", (err) => {
					try {
						writeFileSync(
							errorLogPath,
							`Spawn Error: ${err.message}\n${err.stack || ""}`
						);
					} catch (e) {}
				});

				child.unref();
			} catch (err: unknown) {
				try {
					const errorLogPath = join(__dirname, "launch_error.log");
					const errMsg = err instanceof Error ? err.message : String(err);
					const errStack = err instanceof Error ? err.stack || "" : "";
					writeFileSync(
						errorLogPath,
						`Try/Catch Error: ${errMsg}\n${errStack}`
					);
				} catch (e) {}
			}
	});
}
