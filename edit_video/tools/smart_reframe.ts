import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import {
	buildDefaultOutputPath,
	ensureParentDir,
	formatBytes,
	getEnvValue,
	getExtensionDir,
	resolveExistingFile,
	runCommand,
	trimVideoSegment,
} from "../utils.ts";

export type ReframeMode = "follow" | "locked" | "active_speaker" | "split";
export type ReframeOutputType = "video" | "keyframes" | "both";

export function registerSmartReframeTool(pi: ExtensionAPI) {
	const { z } = pi.zod;

	pi.registerTool({
		name: "smart_reframe",
		label: "smart_reframe",
		description:
			"100% local AI smart reframing for lectures, talking heads, and 2-3 person podcasts (OpenCV YuNet + FFmpeg, $0). Modes: 'follow' (virtual cameraman with deadzone + smooth pan for pacing speakers), 'locked' (tripod-steady Rule-of-Thirds per scene), 'active_speaker' (podcast camera switching via lip-motion or optional transcribe_media speakerSegments), and 'split' (2-up vertical stack or 3-up 1+2 split-screen). Outputs Hyperframe-ready MP4, lightweight keyframes JSON, or both.",
		parameters: z.object({
			path: z.string().describe("Path to the local input video file."),
			mode: z
				.enum(["follow", "locked", "active_speaker", "split"])
				.optional()
				.describe(
					"'follow' (pacing speaker, default), 'locked' (static per-scene talking head), 'active_speaker' (podcast speaker switching), or 'split' (2-3 person stacked split-screen).",
				),
			aspectRatio: z
				.string()
				.optional()
				.describe('Target aspect ratio "W:H" (e.g. "9:16", "4:5", "1:1", "16:9"). Default: "9:16".'),
			output: z
				.enum(["video", "keyframes", "both"])
				.optional()
				.describe("'video' (render Hyperframe-ready MP4, default), 'keyframes' (fast JSON only for Hyperframe), or 'both'."),
			outputPath: z
				.string()
				.optional()
				.describe("Optional output video path (.mp4). Defaults to <input>_reframed_<mode>.mp4."),
			keyframesPath: z
				.string()
				.optional()
				.describe("Optional output JSON path when output='keyframes' or 'both'. Defaults to <input>_reframed_<mode>.json."),
			start: z
				.number()
				.nonnegative()
				.optional()
				.describe("Optional trim start time in seconds before reframing."),
			end: z
				.number()
				.positive()
				.optional()
				.describe("Optional trim end time in seconds before reframing."),
			targetWidth: z
				.number()
				.int()
				.positive()
				.optional()
				.describe("Optional output width in pixels (default 1080 for 9:16 / 4:5 / 1:1)."),
			fps: z
				.number()
				.positive()
				.optional()
				.describe("Optional output CFR fps override (default: source fps)."),
			zoom: z
				.number()
				.min(1)
				.max(3)
				.optional()
				.describe("Zoom factor >= 1.0 (e.g. 1.15 to punch in on vertical talking head). Default: 1.0."),
			headroom: z
				.number()
				.min(0.15)
				.max(0.6)
				.optional()
				.describe("Target eye-line height as fraction from top of frame (Rule of Thirds). Default: 0.35 (leaves bottom clear for captions)."),
			deadzone: z
				.number()
				.min(0)
				.max(0.4)
				.optional()
				.describe("Deadzone width fraction for mode='follow' so subtle head nods don't shake the camera. Default: 0.12."),
			smoothing: z
				.number()
				.min(0.1)
				.max(0.95)
				.optional()
				.describe("Camera pan smoothing factor for mode='follow' (higher = smoother/slower). Default: 0.80."),
			minHoldSec: z
				.number()
				.positive()
				.optional()
				.describe("Minimum seconds to hold on a speaker before switching in mode='active_speaker'. Default: 1.8."),
			splitCount: z
				.number()
				.int()
				.min(2)
				.max(3)
				.optional()
				.describe("Number of speaker panels in mode='split' (2 = vertical stack, 3 = 1 top + 2 bottom). Auto-detected if omitted."),
			speakerSegments: z
				.array(
					z.object({
						start: z.number().nonnegative(),
						end: z.number().positive(),
						speaker: z.string(),
					}),
				)
				.optional()
				.describe("Optional speaker diarization segments (e.g. from transcribe_media) for high-accuracy switching in mode='active_speaker'."),
			speakerSlots: z
				.record(z.string(), z.number().int().nonnegative())
				.optional()
				.describe("Optional explicit mapping from speaker label (e.g. 'speaker_0') to left-to-right face slot index (0, 1, 2). Auto-correlated via lip motion if omitted."),
		}),
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const startedAt = Date.now();
			const cwd = ctx.cwd || process.cwd();
			const inputPath = await resolveExistingFile(params.path, cwd);

			const mode: ReframeMode = params.mode ?? "follow";
			const aspectRatio = params.aspectRatio ?? "9:16";
			const outputType: ReframeOutputType = params.output ?? "video";

			const hasTrim = params.start !== undefined || params.end !== undefined;
			const trimTag = hasTrim ? `_${params.start ?? 0}s-${params.end ?? "end"}s` : "";
			const suffix = `reframed_${mode}${trimTag}`;

			const outputVideoPath =
				outputType === "video" || outputType === "both"
					? params.outputPath
						? resolve(cwd, params.outputPath)
						: buildDefaultOutputPath(inputPath, suffix, ".mp4")
					: undefined;

			const outputKeyframesPath =
				outputType === "keyframes" || outputType === "both"
					? params.keyframesPath
						? resolve(cwd, params.keyframesPath)
						: buildDefaultOutputPath(inputPath, suffix, ".json")
					: undefined;

			if (outputVideoPath) await ensureParentDir(outputVideoPath);
			if (outputKeyframesPath) await ensureParentDir(outputKeyframesPath);

			const notify = (text: string) => onUpdate?.({ content: [{ type: "text", text }], details: {} });
			let tempDir: string | undefined;
			let workingInputPath = inputPath;

			try {
				if (hasTrim) {
					tempDir = await mkdtemp(join(tmpdir(), "omp-reframe-trim-"));
					workingInputPath = join(tempDir, "trimmed.mp4");
					notify(`Trimming ${basename(inputPath)} (${params.start ?? 0}s -> ${params.end ?? "end"}s)...`);
					await trimVideoSegment({
						inputPath,
						outputPath: workingInputPath,
						start: params.start,
						end: params.end,
						signal,
					});
				}

				const scriptPath = join(getExtensionDir(), "local_backend", "reframe_local.py");
				const args = [
					scriptPath,
					"--input",
					workingInputPath,
					"--mode",
					mode,
					"--aspect",
					aspectRatio,
				];
				if (outputVideoPath) args.push("--output-video", outputVideoPath);
				if (outputKeyframesPath) args.push("--output-keyframes", outputKeyframesPath);
				if (params.targetWidth !== undefined) args.push("--target-width", String(params.targetWidth));
				if (params.fps !== undefined) args.push("--fps", String(params.fps));
				if (params.zoom !== undefined) args.push("--zoom", String(params.zoom));
				if (params.headroom !== undefined) args.push("--headroom", String(params.headroom));
				if (params.deadzone !== undefined) args.push("--deadzone", String(params.deadzone));
				if (params.smoothing !== undefined) args.push("--smoothing", String(params.smoothing));
				if (params.minHoldSec !== undefined) args.push("--min-hold-sec", String(params.minHoldSec));
				if (params.splitCount !== undefined) args.push("--split-count", String(params.splitCount));
				if (params.speakerSegments) args.push("--speaker-segments-json", JSON.stringify(params.speakerSegments));
				if (params.speakerSlots) args.push("--speaker-slots-json", JSON.stringify(params.speakerSlots));

				const pythonBin = getEnvValue("OMP_PYTHON_BIN") || "python";
				const result = await runCommand(pythonBin, args, {
					signal,
					timeoutMs: 30 * 60 * 1000,
					onStderrLine: (line) => {
						if (line.startsWith("[PROGRESS]")) {
							notify(line.replace(/^\[PROGRESS\]\s*/, ""));
						}
					},
				});

				if (result.exitCode !== 0) {
					throw new Error(
						`smart_reframe failed (exit ${result.exitCode}): ${result.stderr.trim().slice(-600) || result.stdout.trim().slice(-400)}`,
					);
				}

				const lastLine = result.stdout
					.trim()
					.split(/\r?\n/)
					.filter(Boolean)
					.pop();
				let summary: Record<string, unknown> = {};
				if (lastLine) {
					try {
						summary = JSON.parse(lastLine);
					} catch {
						// ignore non-JSON stdout
					}
				}

				const elapsedSecs = ((Date.now() - startedAt) / 1000).toFixed(1);
				const lines = [
					"Smart reframe completed successfully.",
					`- Input: ${inputPath}${hasTrim ? ` (trimmed ${params.start ?? 0}s -> ${params.end ?? "end"}s)` : ""}`,
					`- Mode: ${mode} | Aspect: ${aspectRatio} | Output: ${outputType}`,
				];

				let videoSizeBytes: number | null = null;
				if (outputVideoPath) {
					const vInfo = await stat(outputVideoPath);
					videoSizeBytes = vInfo.size;
					lines.push(`- Video: ${outputVideoPath} (${formatBytes(vInfo.size)})`);
				}
				if (outputKeyframesPath) {
					const kInfo = await stat(outputKeyframesPath);
					lines.push(`- Keyframes JSON: ${outputKeyframesPath} (${formatBytes(kInfo.size)})`);
				}
				lines.push(
					`- Tracking: ${summary.samplesAnalyzed ?? "?"} samples (${summary.facesDetectedSamples ?? "?"} with faces), ${summary.sceneCuts ?? 0} scene cut(s), ${summary.speakerSlots ?? 1} speaker slot(s)`,
					`- Elapsed: ${elapsedSecs}s`,
				);

				return {
					content: [{ type: "text", text: lines.join("\n") }],
					details: {
						inputPath,
						outputVideoPath: outputVideoPath ?? null,
						videoSizeBytes,
						outputKeyframesPath: outputKeyframesPath ?? null,
						mode,
						aspectRatio,
						outputType,
						summary,
						elapsedSec: Number(elapsedSecs),
					},
				};
			} finally {
				if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => {});
			}
		},
	});
}
