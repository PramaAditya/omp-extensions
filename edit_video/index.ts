import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { registerCleanAudioTool } from "./tools/clean_audio.ts";
import { registerClipVideoTool } from "./tools/clip_video.ts";
import { registerPrepVideoTool } from "./tools/prep_video.ts";
import { registerRemoveBgTool } from "./tools/remove_bg.ts";
import { registerSmartReframeTool } from "./tools/smart_reframe.ts";

/**
 * Modular video editing extension for omp.
 * Add new editing tools under ./tools/<tool_name>.ts and register them here.
 */
export default function (pi: ExtensionAPI) {
	registerRemoveBgTool(pi);
	registerClipVideoTool(pi);
	registerPrepVideoTool(pi);
	registerCleanAudioTool(pi);
	registerSmartReframeTool(pi);
}
