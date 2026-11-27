import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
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

export type BgRemoveMode = "person" | "general";
export type BgRemoveFormat = "webm" | "prores" | "greenscreen" | "matte";
export type BgRemoveBackend = "auto" | "modal" | "local";

export interface RemoveVideoBgParams {
	path: string;
	outputPath?: string;
	start?: number;
	end?: number;
	mode?: BgRemoveMode;
	outputFormat?: BgRemoveFormat;
	bgColor?: string;
	backend?: BgRemoveBackend;
	maxWidth?: number;
	fps?: number;
	enhanceDark?: boolean;
}

const FORMAT_EXT: Record<BgRemoveFormat, string> = {
	webm: ".webm",
	prores: ".mov",
	greenscreen: ".mp4",
	matte: ".mp4",
};

async function runModalBackend(
	inputPath: string,
	outputPath: string,
	params: Required<Pick<RemoveVideoBgParams, "mode" | "outputFormat" | "bgColor" | "enhanceDark">> &
		Pick<RemoveVideoBgParams, "maxWidth" | "fps">,
	endpointUrl: string,
	token: string | undefined,
	signal?: AbortSignal,
): Promise<void> {
	const url = new URL(endpointUrl);
	url.searchParams.set("mode", params.mode);
	url.searchParams.set("output_format", params.outputFormat);
	url.searchParams.set("bg_color", params.bgColor);
	if (params.maxWidth) url.searchParams.set("max_width", String(params.maxWidth));
	if (params.fps) url.searchParams.set("fps", String(params.fps));
	if (params.enhanceDark) url.searchParams.set("enhance_dark", "true");

	const videoBuffer = await readFile(inputPath);
	const form = new FormData();
	form.append("file", new Blob([videoBuffer]), basename(inputPath));

	const headers: Record<string, string> = {};
	if (token) {
		headers.Authorization = `Bearer ${token}`;
	}

	const response = await fetch(url.toString(), {
		method: "POST",
		headers,
		body: form,
		signal,
	});

	if (!response.ok) {
		const errText = await response.text().catch(() => "");
		throw new Error(`Modal HTTP ${response.status}: ${errText.slice(0, 300) || response.statusText}`);
	}

	const arrayBuf = await response.arrayBuffer();
	if (arrayBuf.byteLength === 0) {
		throw new Error("Modal returned an empty video response");
	}

	await ensureParentDir(outputPath);
	await writeFile(outputPath, Buffer.from(arrayBuf));
}

async function runLocalBackend(
	inputPath: string,
	outputPath: string,
	params: Required<Pick<RemoveVideoBgParams, "mode" | "outputFormat" | "bgColor" | "enhanceDark">> &
		Pick<RemoveVideoBgParams, "maxWidth" | "fps">,
	signal?: AbortSignal,
	onProgress?: (msg: string) => void,
): Promise<Record<string, unknown> | null> {
	const scriptPath = join(getExtensionDir(), "local_backend", "bg_remove_local.py");
	await ensureParentDir(outputPath);

	const args = [
		scriptPath,
		"--input",
		inputPath,
		"--output",
		outputPath,
		"--mode",
		params.mode,
		"--format",
		params.outputFormat,
		"--bg-color",
		params.bgColor,
	];
	if (params.maxWidth) args.push("--max-width", String(params.maxWidth));
	if (params.fps) args.push("--fps", String(params.fps));
	if (params.enhanceDark) args.push("--enhance-dark");

	const pythonBin = getEnvValue("OMP_PYTHON_BIN") || "python";
	const result = await runCommand(pythonBin, args, {
		signal,
		timeoutMs: 30 * 60 * 1000, // 30 min max for CPU local processing
		onStderrLine: (line) => {
			if (line.startsWith("[PROGRESS]")) {
				onProgress?.(line.replace(/^\[PROGRESS\]\s*/, ""));
			}
		},
	});

	if (result.exitCode !== 0) {
		throw new Error(`Local backend failed (exit ${result.exitCode}): ${result.stderr.trim().slice(-600)}`);
	}

	try {
		return JSON.parse(result.stdout.trim()) as Record<string, unknown>;
	} catch {
		return null;
	}
}

export function registerRemoveBgTool(pi: ExtensionAPI) {
	const { z } = pi.zod;

	pi.registerTool({
		name: "remove_video_bg",
		label: "remove_video_bg",
		description:
			"Remove background from a local video clip. Uses Modal GPU endpoint when configured (MODAL_BG_REMOVE_URL) and automatically falls back to local ONNX + FFmpeg processing if Modal is unavailable, unconfigured, or out of credits.",
		parameters: z.object({
			path: z.string().describe("Path to the local input video file."),
			outputPath: z
				.string()
				.optional()
				.describe("Optional output file path. Defaults to <input>_nobg.<ext> next to the input file."),
			start: z
				.number()
				.nonnegative()
				.optional()
				.describe("Optional trim start time in seconds (e.g. 12.5). Trims locally with FFmpeg before background removal."),
			end: z
				.number()
				.positive()
				.optional()
				.describe("Optional trim end time in seconds (e.g. 25.0). Must be greater than start."),
			mode: z
				.enum(["person", "general"])
				.optional()
				.describe("Matting model mode: 'person' (RVM, best for talking heads/people) or 'general' (BiRefNet/ISNet for products/objects). Default: 'person'."),
			outputFormat: z
				.enum(["webm", "prores", "greenscreen", "matte"])
				.optional()
				.describe("Output format: 'webm' (VP9+alpha), 'prores' (ProRes 4444 .mov), 'greenscreen' (H.264 on solid bgColor), or 'matte' (grayscale alpha mask). Default: 'webm'."),
			bgColor: z
				.string()
				.optional()
				.describe("Hex background color used when outputFormat='greenscreen'. Default: '#00FF00'."),
			backend: z
				.enum(["auto", "modal", "local"])
				.optional()
				.describe("Execution backend: 'auto' (Modal GPU first, fallback to local on error), 'modal' (Modal only), or 'local' (local ONNX/FFmpeg only). Default: 'auto'."),
			maxWidth: z
				.number()
				.int()
				.positive()
				.optional()
				.describe("Optional max output width in pixels (preserves aspect ratio) to speed up processing."),
			fps: z
				.number()
				.positive()
				.optional()
				.describe("Optional output FPS override."),
			enhanceDark: z
				.boolean()
				.optional()
				.describe("If true, temporarily lifts shadows (gamma boost) for mask inference while keeping original RGB colors. Helps separate dark clothing from dark backgrounds. Default: false."),
		}),
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const startedAt = Date.now();
			const cwd = ctx.cwd || process.cwd();
			const inputPath = await resolveExistingFile(params.path, cwd);

			const mode: BgRemoveMode = params.mode ?? "person";
			const outputFormat: BgRemoveFormat = params.outputFormat ?? "webm";
			const bgColor = params.bgColor ?? "#00FF00";
			const requestedBackend: BgRemoveBackend = params.backend ?? "auto";
			const enhanceDark = params.enhanceDark ?? false;

			const hasTrim = params.start !== undefined || params.end !== undefined;
			const suffix = hasTrim ? `nobg_${params.start ?? 0}s-${params.end ?? "end"}s` : "nobg";
			const outputPath = params.outputPath
				? resolve(cwd, params.outputPath)
				: buildDefaultOutputPath(inputPath, suffix, FORMAT_EXT[outputFormat]);

			const modalUrl = getEnvValue("MODAL_BG_REMOVE_URL", cwd);
			const modalToken = getEnvValue("MODAL_BG_REMOVE_TOKEN", cwd);

			let backendUsed: "modal" | "local" = "local";
			let fallbackReason: string | undefined;
			let localMeta: Record<string, unknown> | null = null;
			let tempDir: string | undefined;
			let workingInputPath = inputPath;

			const notify = (text: string) => {
				onUpdate?.({ content: [{ type: "text", text }], details: {} });
			};

			try {
				if (hasTrim) {
					tempDir = await mkdtemp(join(tmpdir(), "omp-edit-video-trim-"));
					workingInputPath = join(tempDir, "trimmed.mp4");
					notify(
						`Trimming ${basename(inputPath)} (${params.start ?? 0}s -> ${params.end !== undefined ? `${params.end}s` : "end"})...`,
					);
					await trimVideoSegment({
						inputPath,
						outputPath: workingInputPath,
						start: params.start,
						end: params.end,
						signal,
					});
				}

				if (requestedBackend === "modal" || (requestedBackend === "auto" && modalUrl)) {
					if (!modalUrl) {
						throw new Error(
							"MODAL_BG_REMOVE_URL is not configured. Deploy modal_backend/bg_remove_app.py and set MODAL_BG_REMOVE_URL in .env, or use backend='auto'/'local'.",
						);
					}
					notify(`Uploading ${basename(workingInputPath)} to Modal GPU (${mode}, ${outputFormat})...`);
					try {
						await runModalBackend(
							workingInputPath,
							outputPath,
							{ mode, outputFormat, bgColor, maxWidth: params.maxWidth, fps: params.fps, enhanceDark },
							modalUrl,
							modalToken,
							signal,
						);
						backendUsed = "modal";
					} catch (err) {
						const reason = err instanceof Error ? err.message : String(err);
						if (requestedBackend === "modal") {
							throw new Error(`Modal backend failed: ${reason}`);
						}
						fallbackReason = reason;
						notify(`Modal failed (${reason}). Falling back to local ONNX backend...`);
					}
				} else if (requestedBackend === "auto" && !modalUrl) {
					fallbackReason = "MODAL_BG_REMOVE_URL not configured";
					notify("MODAL_BG_REMOVE_URL not set; using local ONNX backend...");
				}

				if (backendUsed === "local") {
					notify(`Processing ${basename(workingInputPath)} locally (${mode}, ${outputFormat})...`);
					localMeta = await runLocalBackend(
						workingInputPath,
						outputPath,
						{ mode, outputFormat, bgColor, maxWidth: params.maxWidth, fps: params.fps, enhanceDark },
						signal,
						notify,
					);
				}
			} finally {
				if (tempDir) {
					await rm(tempDir, { recursive: true, force: true }).catch(() => {});
				}
			}

			const outInfo = await stat(outputPath);
			const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);

			const lines = [
				`Background removed successfully.`,
				`- Input: ${inputPath}${hasTrim ? ` (trimmed ${params.start ?? 0}s -> ${params.end !== undefined ? `${params.end}s` : "end"})` : ""}`,
				`- Output: ${outputPath} (${formatBytes(outInfo.size)})`,
				`- Mode: ${mode} | Format: ${outputFormat}`,
				`- Backend used: ${backendUsed}${fallbackReason ? ` (fallback: ${fallbackReason})` : ""}`,
				`- Elapsed: ${elapsedSec}s`,
			];

			if (localMeta) {
				lines.push(
					`- Local details: ${localMeta.frames ?? "?"} frames @ ${localMeta.fps ?? "?"} fps (${localMeta.width}x${localMeta.height}), provider=${localMeta.provider}, model=${localMeta.model}`,
				);
			}

			return {
				content: [{ type: "text", text: lines.join("\n") }],
				details: {
					inputPath,
					outputPath,
					start: params.start ?? null,
					end: params.end ?? null,
					sizeBytes: outInfo.size,
					mode,
					outputFormat,
					backendUsed,
					fallbackReason: fallbackReason ?? null,
					elapsedSec: Number(elapsedSec),
					localMeta,
				},
			};
		},
	});
}
