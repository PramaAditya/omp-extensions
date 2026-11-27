import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import {
	buildDefaultOutputPath,
	ensureParentDir,
	formatBytes,
	resolveExistingFile,
	runCommand,
} from "../utils.ts";
import { type CleanAudioBackend, cleanAudioTrackToWav } from "./clean_audio.ts";

export type PrepPreset = "hyperframe" | "proxy" | "high_quality";

export interface PrepVideoParams {
	path: string;
	outputPath?: string;
	preset?: PrepPreset;
	fps?: number;
	maxWidth?: number;
	keyframeInterval?: number;
	crf?: number;
	start?: number;
	end?: number;
	cleanAudio?: boolean;
	targetLufs?: number;
	denoiseStrength?: "light" | "medium" | "strong";
	audioBackend?: CleanAudioBackend;
	stripAudio?: boolean;
}

const PRESET_DEFAULTS: Record<
	PrepPreset,
	{ fps: number; maxWidth: number | undefined; keyframeInterval: number; crf: number; x264Preset: string }
> = {
	hyperframe: {
		fps: 30,
		maxWidth: 1080,
		keyframeInterval: 15,
		crf: 18,
		x264Preset: "fast",
	},
	proxy: {
		fps: 30,
		maxWidth: 720,
		keyframeInterval: 10,
		crf: 23,
		x264Preset: "veryfast",
	},
	high_quality: {
		fps: 30,
		maxWidth: 1920,
		keyframeInterval: 15,
		crf: 16,
		x264Preset: "medium",
	},
};

export function registerPrepVideoTool(pi: ExtensionAPI) {
	const { z } = pi.zod;

	pi.registerTool({
		name: "prep_video",
		label: "prep_video",
		description:
			"Prepare raw video footage for Hyperframe / browser editing in one pass: converts to CFR (constant frame rate), dense keyframes for instant seeking, H.264 yuv420p, +faststart, optional resize/trim, and optional voice denoising + loudness normalization (-14 LUFS) when cleanAudio=true.",
		parameters: z.object({
			path: z.string().describe("Path to the input video file."),
			outputPath: z
				.string()
				.optional()
				.describe("Optional output MP4 path. Defaults to <input>_prepped.mp4."),
			preset: z
				.enum(["hyperframe", "proxy", "high_quality"])
				.optional()
				.describe(
					'Prep preset: "hyperframe" (1080p max, 30fps CFR, GOP 15, CRF 18 - default), "proxy" (720p max, GOP 10, fast seek), or "high_quality" (1920px max, CRF 16).',
				),
			fps: z
				.number()
				.positive()
				.optional()
				.describe("Target constant frame rate (CFR). Overrides preset default (30)."),
			maxWidth: z
				.number()
				.int()
				.positive()
				.optional()
				.describe("Max width in pixels (aspect ratio preserved, never upscales). Overrides preset default."),
			keyframeInterval: z
				.number()
				.int()
				.positive()
				.optional()
				.describe("Keyframe (GOP) interval in frames for fast seeking. Lower = faster seek. Overrides preset default."),
			crf: z
				.number()
				.int()
				.min(0)
				.max(51)
				.optional()
				.describe("H.264 CRF quality (lower = higher quality, 16-23 typical). Overrides preset default."),
			start: z
				.number()
				.nonnegative()
				.optional()
				.describe("Optional trim start time in seconds."),
			end: z
				.number()
				.positive()
				.optional()
				.describe("Optional trim end time in seconds. Must be greater than start."),
			cleanAudio: z
				.boolean()
				.optional()
				.describe("If true, denoises voice and normalizes audio to targetLufs (default -14 LUFS) in the same pass. Default: false."),
			targetLufs: z
				.number()
				.optional()
				.describe("Target integrated loudness in LUFS when cleanAudio=true. Default: -14."),
			denoiseStrength: z
				.enum(["light", "medium", "strong"])
				.optional()
				.describe('Local FFmpeg denoise strength when cleanAudio=true: "light", "medium" (default), or "strong".'),
			audioBackend: z
				.enum(["auto", "modal", "local"])
				.optional()
				.describe('Audio clean backend when cleanAudio=true: "auto" (Modal DeepFilterNet3 if configured, else local FFmpeg), "modal", or "local".'),
			stripAudio: z
				.boolean()
				.optional()
				.describe("If true, removes audio track (useful for muted B-roll). Overrides cleanAudio. Default: false."),
		}),
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const startedAt = Date.now();
			const cwd = ctx.cwd || process.cwd();
			const inputPath = await resolveExistingFile(params.path, cwd);

			if (params.start !== undefined && params.start < 0) {
				throw new Error(`Invalid start time: ${params.start} (must be >= 0)`);
			}
			if (params.end !== undefined && params.end <= (params.start ?? 0)) {
				throw new Error(`Invalid end time: ${params.end} (must be > ${params.start ?? 0})`);
			}

			const presetName: PrepPreset = params.preset ?? "hyperframe";
			const preset = PRESET_DEFAULTS[presetName];
			const fps = params.fps ?? preset.fps;
			const maxWidth = params.maxWidth ?? preset.maxWidth;
			const keyframeInterval = params.keyframeInterval ?? preset.keyframeInterval;
			const crf = params.crf ?? preset.crf;
			const stripAudio = params.stripAudio ?? false;
			const cleanAudio = !stripAudio && (params.cleanAudio ?? false);

			const hasTrim = params.start !== undefined || params.end !== undefined;
			const suffix = hasTrim
				? `prepped_${params.start ?? 0}s-${params.end ?? "end"}s`
				: "prepped";
			const outputPath = params.outputPath
				? resolve(cwd, params.outputPath)
				: buildDefaultOutputPath(inputPath, suffix, ".mp4");
			await ensureParentDir(outputPath);

			const notify = (text: string) => onUpdate?.({ content: [{ type: "text", text }], details: {} });
			let workDir: string | undefined;
			let cleanedWavPath: string | undefined;
			let audioCleanMeta: { backendUsed: "modal" | "local"; fallbackReason?: string; targetLufs: number } | undefined;

			try {
				if (cleanAudio) {
					workDir = await mkdtemp(join(tmpdir(), "omp-prep-audio-"));
					cleanedWavPath = join(workDir, "cleaned.wav");
					const audioRes = await cleanAudioTrackToWav({
						inputPath,
						outputWavPath: cleanedWavPath,
						workDir,
						start: params.start,
						end: params.end,
						targetLufs: params.targetLufs,
						denoiseStrength: params.denoiseStrength,
						backend: params.audioBackend,
						signal,
						onProgress: notify,
					});
					audioCleanMeta = {
						backendUsed: audioRes.backendUsed,
						fallbackReason: audioRes.fallbackReason,
						targetLufs: audioRes.targetLufs,
					};
				}

				notify(
					`Prepping ${basename(inputPath)} (preset=${presetName}, ${fps}fps CFR, GOP=${keyframeInterval}${maxWidth ? `, maxWidth=${maxWidth}` : ""}${cleanAudio ? ", +cleanAudio" : ""})...`,
				);

				const vfParts: string[] = [];
				if (maxWidth) {
					vfParts.push(`scale='min(${maxWidth},iw)':-2:flags=lanczos`);
				} else {
					vfParts.push("scale=trunc(iw/2)*2:trunc(ih/2)*2");
				}
				vfParts.push(`fps=${fps}`);

				const args: string[] = ["-y", "-v", "error"];
				if (params.start !== undefined) args.push("-ss", String(params.start));
				args.push("-i", inputPath);
				if (params.end !== undefined) {
					args.push("-t", String(params.end - (params.start ?? 0)));
				}

				if (cleanedWavPath) {
					args.push("-i", cleanedWavPath, "-map", "0:v:0", "-map", "1:a:0");
				}

				args.push(
					"-vf",
					vfParts.join(","),
					"-vsync",
					"cfr",
					"-c:v",
					"libx264",
					"-preset",
					preset.x264Preset,
					"-crf",
					String(crf),
					"-pix_fmt",
					"yuv420p",
					"-g",
					String(keyframeInterval),
					"-keyint_min",
					String(keyframeInterval),
					"-sc_threshold",
					"0",
					"-movflags",
					"+faststart",
				);

				if (stripAudio) {
					args.push("-an");
				} else {
					args.push("-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2");
					if (cleanedWavPath) args.push("-shortest");
				}

				args.push(outputPath);

				const res = await runCommand("ffmpeg", args, {
					signal,
					timeoutMs: 15 * 60 * 1000,
				});
				if (res.exitCode !== 0) {
					throw new Error(`FFmpeg prep_video failed (exit ${res.exitCode}): ${res.stderr.trim().slice(-500)}`);
				}

				const outInfo = await stat(outputPath);
				const probeRes = await runCommand("ffprobe", [
					"-v",
					"error",
					"-select_streams",
					"v:0",
					"-show_entries",
					"stream=width,height,r_frame_rate,duration",
					"-of",
					"csv=p=0",
					outputPath,
				]);
				const probeLine = probeRes.exitCode === 0 ? probeRes.stdout.trim() : "";
				const elapsedSecs = ((Date.now() - startedAt) / 1000).toFixed(1);

				const audioLabel = stripAudio
					? "stripped"
					: audioCleanMeta
						? `cleaned (${audioCleanMeta.backendUsed}, ${audioCleanMeta.targetLufs} LUFS${audioCleanMeta.fallbackReason ? `, fallback: ${audioCleanMeta.fallbackReason}` : ""})`
						: "AAC 48kHz";

				const lines = [
					"Video prepped successfully.",
					`- Input: ${inputPath}${hasTrim ? ` (trimmed ${params.start ?? 0}s -> ${params.end ?? "end"}s)` : ""}`,
					`- Output: ${outputPath} (${formatBytes(outInfo.size)})`,
					`- Preset: ${presetName} | CFR: ${fps} fps | GOP: ${keyframeInterval} | CRF: ${crf}`,
					`- Audio: ${audioLabel}`,
					...(probeLine ? [`- Stream info (w,h,fps,dur): ${probeLine}`] : []),
					`- Elapsed: ${elapsedSecs}s`,
				];

				return {
					content: [{ type: "text", text: lines.join("\n") }],
					details: {
						inputPath,
						outputPath,
						sizeBytes: outInfo.size,
						preset: presetName,
						fps,
						maxWidth: maxWidth ?? null,
						keyframeInterval,
						crf,
						cleanAudio,
						audioBackendUsed: audioCleanMeta?.backendUsed ?? null,
						stripAudio,
						elapsedSec: Number(elapsedSecs),
					},
				};
			} finally {
				if (workDir) await rm(workDir, { recursive: true, force: true }).catch(() => {});
			}
		},
	});
}
