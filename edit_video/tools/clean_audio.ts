import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, extname, join, resolve } from "node:path";
import {
	buildDefaultOutputPath,
	ensureParentDir,
	formatBytes,
	getEnvValue,
	resolveExistingFile,
	runCommand,
} from "../utils.ts";

export type CleanAudioBackend = "auto" | "modal" | "local";

export interface CleanAudioParams {
	path: string;
	outputPath?: string;
	targetLufs?: number;
	truePeakDb?: number;
	denoiseStrength?: "light" | "medium" | "strong";
	backend?: CleanAudioBackend;
}
const AUDIO_EXTENSIONS: Record<string, true> = {
	".wav": true,
	".mp3": true,
	".m4a": true,
	".aac": true,
	".flac": true,
	".ogg": true,
	".opus": true,
};
const VIDEO_EXTENSIONS: Record<string, true> = {
	".mp4": true,
	".mov": true,
	".webm": true,
	".mkv": true,
	".avi": true,
	".m4v": true,
};

function isAudioPath(p: string): boolean {
	return Boolean(AUDIO_EXTENSIONS[extname(p).toLowerCase()]);
}

function isVideoPath(p: string): boolean {
	return Boolean(VIDEO_EXTENSIONS[extname(p).toLowerCase()]);
}

async function runModalAudioClean(
	wavPath: string,
	outWavPath: string,
	endpointUrl: string,
	token: string | undefined,
	signal?: AbortSignal,
): Promise<void> {
	const wavBuffer = await readFile(wavPath);
	const form = new FormData();
	form.append("file", new Blob([wavBuffer], { type: "audio/wav" }), basename(wavPath));

	const headers: Record<string, string> = {};
	if (token) headers.Authorization = `Bearer ${token}`;

	const response = await fetch(endpointUrl, {
		method: "POST",
		headers,
		body: form,
		signal,
	});

	if (!response.ok) {
		const errText = await response.text().catch(() => "");
		throw new Error(`Modal audio clean HTTP ${response.status}: ${errText.slice(0, 300)}`);
	}

	const resultBytes = new Uint8Array(await response.arrayBuffer());
	if (resultBytes.byteLength === 0) {
		throw new Error("Modal audio clean returned empty body");
	}
	await writeFile(outWavPath, resultBytes);
}

async function runLocalAudioClean(
	wavPath: string,
	outWavPath: string,
	denoiseStrength: "light" | "medium" | "strong",
	targetLufs: number,
	truePeakDb: number,
	signal?: AbortSignal,
): Promise<void> {
	const nrMap = { light: 8, medium: 14, strong: 20 };
	const nfMap = { light: -35, medium: -28, strong: -22 };
	const nr = nrMap[denoiseStrength];
	const nf = nfMap[denoiseStrength];

	const filterChain = [
		"highpass=f=80",
		`afftdn=nr=${nr}:nf=${nf}:tn=1`,
		"acompressor=threshold=-20dB:ratio=3:attack=5:release=50:makeup=2",
		`loudnorm=I=${targetLufs}:TP=${truePeakDb}:LRA=11`,
	].join(",");

	const res = await runCommand(
		"ffmpeg",
		["-y", "-v", "error", "-i", wavPath, "-af", filterChain, "-ar", "48000", "-ac", "1", outWavPath],
		{ signal, timeoutMs: 10 * 60 * 1000 },
	);
	if (res.exitCode !== 0) {
		throw new Error(`Local FFmpeg audio clean failed (exit ${res.exitCode}): ${res.stderr.trim().slice(-400)}`);
	}
}

async function normalizeWav(
	inWavPath: string,
	outWavPath: string,
	targetLufs: number,
	truePeakDb: number,
	signal?: AbortSignal,
): Promise<void> {
	const filterChain = [
		"highpass=f=80",
		"acompressor=threshold=-20dB:ratio=2.5:attack=5:release=50",
		`loudnorm=I=${targetLufs}:TP=${truePeakDb}:LRA=11`,
	].join(",");
	const res = await runCommand(
		"ffmpeg",
		["-y", "-v", "error", "-i", inWavPath, "-af", filterChain, "-ar", "48000", "-ac", "1", outWavPath],
		{ signal, timeoutMs: 10 * 60 * 1000 },
	);
	if (res.exitCode !== 0) {
		throw new Error(`Loudness normalization failed (exit ${res.exitCode}): ${res.stderr.trim().slice(-400)}`);
	}
}

export interface CleanAudioTrackOptions {
	inputPath: string;
	outputWavPath: string;
	workDir: string;
	start?: number;
	end?: number;
	targetLufs?: number;
	truePeakDb?: number;
	denoiseStrength?: "light" | "medium" | "strong";
	backend?: CleanAudioBackend;
	signal?: AbortSignal;
	onProgress?: (msg: string) => void;
}

export interface CleanAudioTrackResult {
	backendUsed: "modal" | "local";
	fallbackReason?: string;
	targetLufs: number;
	truePeakDb: number;
}

/**
 * Reusable audio extraction + denoise (Modal DeepFilterNet3 or local FFmpeg fallback) + loudness normalization.
 * Writes a cleaned 48kHz mono WAV to options.outputWavPath.
 */
export async function cleanAudioTrackToWav(options: CleanAudioTrackOptions): Promise<CleanAudioTrackResult> {
	const targetLufs = options.targetLufs ?? -14;
	const truePeakDb = options.truePeakDb ?? -1.5;
	const denoiseStrength = options.denoiseStrength ?? "medium";
	const requestedBackend: CleanAudioBackend = options.backend ?? "auto";
	const notify = options.onProgress ?? (() => {});

	const rawWav = join(options.workDir, "raw.wav");
	notify(`Extracting audio from ${basename(options.inputPath)}...`);
	const extArgs: string[] = ["-y", "-v", "error"];
	if (options.start !== undefined) extArgs.push("-ss", String(options.start));
	extArgs.push("-i", options.inputPath);
	if (options.end !== undefined) {
		extArgs.push("-t", String(options.end - (options.start ?? 0)));
	}
	extArgs.push("-vn", "-acodec", "pcm_s16le", "-ar", "48000", "-ac", "1", rawWav);

	const extRes = await runCommand("ffmpeg", extArgs, {
		signal: options.signal,
		timeoutMs: 5 * 60 * 1000,
	});
	if (extRes.exitCode !== 0) {
		throw new Error(`Failed to extract audio (exit ${extRes.exitCode}): ${extRes.stderr.trim().slice(-400)}`);
	}

	const modalUrl = getEnvValue("MODAL_AUDIO_CLEAN_URL");
	const modalToken = getEnvValue("MODAL_AUDIO_CLEAN_TOKEN") ?? getEnvValue("MODAL_BG_REMOVE_TOKEN");

	let backendUsed: "modal" | "local" = "local";
	let fallbackReason: string | undefined;

	const tryModal = requestedBackend === "modal" || (requestedBackend === "auto" && Boolean(modalUrl));
	if (requestedBackend === "modal" && !modalUrl) {
		throw new Error(
			'backend="modal" requested, but MODAL_AUDIO_CLEAN_URL is not configured in extensions/edit_video/.env.',
		);
	}

	if (tryModal && modalUrl) {
		try {
			const denoisedWav = join(options.workDir, "modal_denoised.wav");
			notify("Denoising audio on Modal GPU (DeepFilterNet3)...");
			await runModalAudioClean(rawWav, denoisedWav, modalUrl, modalToken, options.signal);
			notify(`Normalizing loudness to ${targetLufs} LUFS...`);
			await normalizeWav(denoisedWav, options.outputWavPath, targetLufs, truePeakDb, options.signal);
			backendUsed = "modal";
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			if (requestedBackend === "modal") {
				throw new Error(`Modal audio clean failed: ${msg}`);
			}
			fallbackReason = msg;
			notify(`Modal audio clean unavailable (${msg.slice(0, 100)}). Falling back to local FFmpeg...`);
		}
	} else if (requestedBackend === "auto" && !modalUrl) {
		fallbackReason = "MODAL_AUDIO_CLEAN_URL not configured";
	}

	if (backendUsed !== "modal") {
		notify(`Cleaning audio locally (FFmpeg afftdn=${denoiseStrength} + loudnorm=${targetLufs} LUFS)...`);
		await runLocalAudioClean(rawWav, options.outputWavPath, denoiseStrength, targetLufs, truePeakDb, options.signal);
		backendUsed = "local";
	}

	return { backendUsed, fallbackReason, targetLufs, truePeakDb };
}

export function registerCleanAudioTool(pi: ExtensionAPI) {
	const { z } = pi.zod;

	pi.registerTool({
		name: "clean_audio",
		label: "clean_audio",
		description:
			"Denoise and normalize voice audio to broadcast/social loudness (-14 LUFS default). Works on both audio files and video files (remuxes cleaned audio back into video without re-encoding video). Uses Modal GPU (DeepFilterNet3) if MODAL_AUDIO_CLEAN_URL is configured, with automatic local FFmpeg spectral denoise + loudnorm fallback.",
		parameters: z.object({
			path: z.string().describe("Path to the input audio or video file."),
			outputPath: z
				.string()
				.optional()
				.describe(
					"Optional output file path. Defaults to <input>_clean.<ext> (same extension as input). Set to .wav/.mp3/.m4a to extract cleaned audio only from a video.",
				),
			targetLufs: z
				.number()
				.optional()
				.describe("Target integrated loudness in LUFS. Default: -14 (standard for Reels/TikTok/YouTube)."),
			truePeakDb: z
				.number()
				.optional()
				.describe("True peak ceiling in dBTP. Default: -1.5."),
			denoiseStrength: z
				.enum(["light", "medium", "strong"])
				.optional()
				.describe('Local FFmpeg denoise strength: "light", "medium" (default), or "strong".'),
			backend: z
				.enum(["auto", "modal", "local"])
				.optional()
				.describe(
					'Backend: "auto" (try Modal DeepFilterNet3 if MODAL_AUDIO_CLEAN_URL is set, else local FFmpeg), "modal", or "local".',
				),
		}),
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const startedAt = Date.now();
			const cwd = ctx.cwd || process.cwd();
			const inputPath = await resolveExistingFile(params.path, cwd);

			const targetLufs = params.targetLufs ?? -14;
			const truePeakDb = params.truePeakDb ?? -1.5;
			const denoiseStrength = params.denoiseStrength ?? "medium";
			const requestedBackend: CleanAudioBackend = params.backend ?? "auto";

			const inExt = extname(inputPath).toLowerCase() || ".wav";
			const outputPath = params.outputPath
				? resolve(cwd, params.outputPath)
				: buildDefaultOutputPath(inputPath, "clean", inExt);
			await ensureParentDir(outputPath);

			const inputIsVideo = isVideoPath(inputPath);
			const outputIsAudioOnly = isAudioPath(outputPath);

			const notify = (text: string) => onUpdate?.({ content: [{ type: "text", text }] });
			const workDir = await mkdtemp(join(tmpdir(), "omp-clean-audio-"));

			try {
				const cleanedWav = join(workDir, "cleaned.wav");
				const { backendUsed, fallbackReason } = await cleanAudioTrackToWav({
					inputPath,
					outputWavPath: cleanedWav,
					workDir,
					targetLufs,
					truePeakDb,
					denoiseStrength,
					backend: requestedBackend,
					signal,
					onProgress: notify,
				});

				// 2. Encode final output (either remux into video without re-encoding video, or export audio)
				if (inputIsVideo && !outputIsAudioOnly) {
					notify(`Muxing cleaned audio back into ${basename(outputPath)} (video stream copied)...`);
					const outExt = extname(outputPath).toLowerCase();
					const audioCodec = outExt === ".webm" ? ["-c:a", "libopus", "-b:a", "128k"] : ["-c:a", "aac", "-b:a", "192k", "-ar", "48000"];
					const muxArgs = [
						"-y",
						"-v",
						"error",
						"-i",
						inputPath,
						"-i",
						cleanedWav,
						"-map",
						"0:v:0",
						"-map",
						"1:a:0",
						"-c:v",
						"copy",
						...audioCodec,
						...(outExt === ".mp4" || outExt === ".mov" ? ["-movflags", "+faststart"] : []),
						"-shortest",
						outputPath,
					];
					const muxRes = await runCommand("ffmpeg", muxArgs, { signal, timeoutMs: 5 * 60 * 1000 });
					if (muxRes.exitCode !== 0) {
						throw new Error(`Failed to mux cleaned audio into video (exit ${muxRes.exitCode}): ${muxRes.stderr.trim().slice(-400)}`);
					}
				} else {
					const outExt = extname(outputPath).toLowerCase();
					const encArgs = ["-y", "-v", "error", "-i", cleanedWav];
					if (outExt === ".mp3") encArgs.push("-c:a", "libmp3lame", "-b:a", "192k");
					else if (outExt === ".m4a" || outExt === ".aac") encArgs.push("-c:a", "aac", "-b:a", "192k");
					else if (outExt === ".flac") encArgs.push("-c:a", "flac");
					else if (outExt === ".ogg" || outExt === ".opus") encArgs.push("-c:a", "libopus", "-b:a", "128k");
					else encArgs.push("-c:a", "pcm_s16le");
					encArgs.push(outputPath);

					const encRes = await runCommand("ffmpeg", encArgs, { signal, timeoutMs: 5 * 60 * 1000 });
					if (encRes.exitCode !== 0) {
						throw new Error(`Failed to encode output audio (exit ${encRes.exitCode}): ${encRes.stderr.trim().slice(-400)}`);
					}
				}

				const outInfo = await stat(outputPath);
				const elapsedSecs = ((Date.now() - startedAt) / 1000).toFixed(1);

				const lines = [
					"Audio cleaned successfully.",
					`- Input: ${inputPath}`,
					`- Output: ${outputPath} (${formatBytes(outInfo.size)})`,
					`- Target loudness: ${targetLufs} LUFS (true peak ${truePeakDb} dBTP)`,
					`- Backend used: ${backendUsed}${fallbackReason ? ` (fallback: ${fallbackReason})` : ""}`,
					`- Elapsed: ${elapsedSecs}s`,
				];

				return {
					content: [{ type: "text", text: lines.join("\n") }],
					details: {
						inputPath,
						outputPath,
						sizeBytes: outInfo.size,
						targetLufs,
						truePeakDb,
						denoiseStrength,
						backendUsed,
						fallbackReason: fallbackReason ?? null,
						elapsedSec: Number(elapsedSecs),
					},
				};
			} finally {
				await rm(workDir, { recursive: true, force: true }).catch(() => {});
			}
		},
	});
}
