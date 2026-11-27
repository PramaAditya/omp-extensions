import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { execFile } from "node:child_process";
import { constants, statSync } from "node:fs";
import { access, mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const MAX_BUFFER = 32 * 1024 * 1024;
const DEFAULT_MAX_FRAMES = 8;
const HARD_MAX_FRAMES = 16;
const DEFAULT_MAX_WIDTH = 960;
const DEFAULT_CUT_THRESHOLD = 0.3;
const MAX_CUTS_REPORTED = 200;

export interface CropRect {
	x: number;
	y: number;
	width: number;
	height: number;
}

export interface InspectVideoParams {
	path: string;
	mode: "probe" | "cuts" | "frames";
	timestamps?: number[];
	start?: number;
	end?: number;
	fps?: number;
	maxFrames?: number;
	threshold?: number;
	withFrames?: boolean;
	crop?: CropRect;
	maxWidth?: number;
	format?: "jpeg" | "png";
	outDir?: string;
}

export interface VideoProbeInfo {
	path: string;
	fileName: string;
	fileSizeBytes: number;
	fileSizeMb: string;
	formatName: string;
	durationSec: number;
	bitrateKbps: number | null;
	video: {
		codec: string;
		width: number;
		height: number;
		aspectRatio: string;
		fpsRational: string;
		fps: number;
		frameCount: number | null;
		pixelFormat: string | null;
	} | null;
	audio: {
		codec: string;
		sampleRateHz: number | null;
		channels: number | null;
		channelLayout: string | null;
		bitrateKbps: number | null;
	} | null;
}

interface ExtractedFrame {
	index: number;
	timestampSec: number;
	filePath: string;
	mimeType: "image/jpeg" | "image/png";
	base64: string;
	bytes: number;
}

type InspectUpdate = (result: { content: Array<{ type: "text"; text: string }> }) => void;

function resolveBin(envKey: string, fallback: string): string {
	const fromEnv = process.env[envKey]?.trim();
	return fromEnv || fallback;
}

function parseRational(value?: string): number {
	if (!value || value === "0/0") return 0;
	const parts = value.split("/");
	if (parts.length === 2) {
		const num = Number(parts[0]);
		const den = Number(parts[1]);
		if (Number.isFinite(num) && Number.isFinite(den) && den > 0) return num / den;
		return 0;
	}
	const parsed = Number(value);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function gcd(a: number, b: number): number {
	let x = Math.abs(Math.round(a));
	let y = Math.abs(Math.round(b));
	while (y !== 0) {
		const t = y;
		y = x % y;
		x = t;
	}
	return x || 1;
}

function formatAspectRatio(width: number, height: number): string {
	if (width <= 0 || height <= 0) return "unknown";
	const d = gcd(width, height);
	return `${width / d}:${height / d}`;
}

function formatTimecode(sec: number): string {
	const safe = Math.max(0, sec);
	const mins = Math.floor(safe / 60);
	const rem = safe - mins * 60;
	const whole = Math.floor(rem);
	const ms = Math.round((rem - whole) * 1000);
	const carry = ms === 1000 ? 1 : 0;
	const finalMs = carry ? 0 : ms;
	const finalWhole = whole + carry;
	const finalMins = mins + Math.floor(finalWhole / 60);
	const displaySec = finalWhole % 60;
	return `${String(finalMins).padStart(2, "0")}:${String(displaySec).padStart(2, "0")}.${String(finalMs).padStart(3, "0")}`;
}

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
	if (signal?.aborted) return true;
	if (!error || typeof error !== "object") return false;
	const err = error as { name?: string; code?: string };
	return err.name === "AbortError" || err.code === "ABORT_ERR";
}

function formatExecError(tool: string, error: unknown): string {
	if (error && typeof error === "object") {
		const err = error as { code?: string; stderr?: string; message?: string };
		if (err.code === "ENOENT") {
			return `${tool} was not found on PATH (or ${tool.toUpperCase()}_PATH). Install FFmpeg/FFprobe to use inspect_video.`;
		}
		const stderr = typeof err.stderr === "string" ? err.stderr.trim() : "";
		if (stderr) {
			const tail = stderr.split(/\r?\n/).slice(-8).join("\n");
			return `${tool} failed:\n${tail}`;
		}
		if (err.message) return `${tool} failed: ${err.message}`;
	}
	return `${tool} failed: ${String(error)}`;
}

async function runExec(bin: string, args: string[], signal?: AbortSignal): Promise<{ stdout: string; stderr: string }> {
	const result = await execFileAsync(bin, args, {
		shell: false,
		windowsHide: true,
		maxBuffer: MAX_BUFFER,
		encoding: "utf8",
		signal,
	});
	return { stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

export async function probeVideo(absolutePath: string, signal?: AbortSignal): Promise<VideoProbeInfo> {
	const ffprobe = resolveBin("FFPROBE_PATH", "ffprobe");
	const { stdout } = await runExec(
		ffprobe,
		["-v", "error", "-print_format", "json", "-show_format", "-show_streams", absolutePath],
		signal,
	);

	const parsed = JSON.parse(stdout) as {
		format?: { format_name?: string; duration?: string; bit_rate?: string };
		streams?: Array<{
			codec_type?: string;
			codec_name?: string;
			width?: number;
			height?: number;
			avg_frame_rate?: string;
			r_frame_rate?: string;
			nb_frames?: string;
			pix_fmt?: string;
			sample_rate?: string;
			channels?: number;
			channel_layout?: string;
			bit_rate?: string;
			duration?: string;
		}>;
	};

	const stats = statSync(absolutePath);
	const streams = parsed.streams ?? [];
	const videoStream = streams.find((s) => s.codec_type === "video");
	const audioStream = streams.find((s) => s.codec_type === "audio");

	const durationRaw = Number(videoStream?.duration ?? parsed.format?.duration ?? 0);
	const durationSec = Number.isFinite(durationRaw) && durationRaw > 0 ? durationRaw : 0;
	const bitrateRaw = Number(parsed.format?.bit_rate ?? 0);

	let video: VideoProbeInfo["video"] = null;
	if (videoStream) {
		const width = Number(videoStream.width ?? 0);
		const height = Number(videoStream.height ?? 0);
		const avgRate = parseRational(videoStream.avg_frame_rate);
		const realRate = parseRational(videoStream.r_frame_rate);
		const fps = avgRate > 0 ? avgRate : realRate;
		const fpsRational =
			avgRate > 0 && videoStream.avg_frame_rate
				? videoStream.avg_frame_rate
				: videoStream.r_frame_rate || (fps > 0 ? String(fps) : "0/1");
		const nbFramesRaw = Number(videoStream.nb_frames);
		const frameCount =
			Number.isFinite(nbFramesRaw) && nbFramesRaw > 0
				? Math.round(nbFramesRaw)
				: durationSec > 0 && fps > 0
					? Math.round(durationSec * fps)
					: null;

		video = {
			codec: videoStream.codec_name || "unknown",
			width,
			height,
			aspectRatio: formatAspectRatio(width, height),
			fpsRational,
			fps: Number(fps.toFixed(3)),
			frameCount,
			pixelFormat: videoStream.pix_fmt || null,
		};
	}

	let audio: VideoProbeInfo["audio"] = null;
	if (audioStream) {
		const sr = Number(audioStream.sample_rate);
		const abr = Number(audioStream.bit_rate);
		audio = {
			codec: audioStream.codec_name || "unknown",
			sampleRateHz: Number.isFinite(sr) && sr > 0 ? Math.round(sr) : null,
			channels: typeof audioStream.channels === "number" ? audioStream.channels : null,
			channelLayout: audioStream.channel_layout || null,
			bitrateKbps: Number.isFinite(abr) && abr > 0 ? Math.round(abr / 1000) : null,
		};
	}

	return {
		path: absolutePath,
		fileName: basename(absolutePath),
		fileSizeBytes: stats.size,
		fileSizeMb: (stats.size / (1024 * 1024)).toFixed(2),
		formatName: parsed.format?.format_name || "unknown",
		durationSec: Number(durationSec.toFixed(3)),
		bitrateKbps: Number.isFinite(bitrateRaw) && bitrateRaw > 0 ? Math.round(bitrateRaw / 1000) : null,
		video,
		audio,
	};
}

function buildFilterChain(crop: CropRect | undefined, maxWidth: number, extraPrefix?: string, extraSuffix?: string): string {
	const filters: string[] = [];
	if (extraPrefix) filters.push(extraPrefix);
	if (crop) {
		const w = Math.round(crop.width);
		const h = Math.round(crop.height);
		const x = Math.round(crop.x);
		const y = Math.round(crop.y);
		filters.push(`crop=${w}:${h}:${x}:${y}`);
	}
	const clampedWidth = Math.max(120, Math.min(3840, Math.round(maxWidth)));
	filters.push(`scale='min(${clampedWidth},iw)':-2`);
	if (extraSuffix) filters.push(extraSuffix);
	return filters.join(",");
}

function parseShowInfoPts(stderr: string): number[] {
	const pts: number[] = [];
	const regex = /pts_time:(-?\d+(?:\.\d+)?)/g;
	let match: RegExpExecArray | null;
	while ((match = regex.exec(stderr)) !== null) {
		const value = Number(match[1]);
		if (Number.isFinite(value)) pts.push(value);
	}
	return pts;
}

function validateCrop(crop: CropRect, info: VideoProbeInfo): string | null {
	if (!info.video) return "Cannot crop: file has no video stream.";
	const x = Math.round(crop.x);
	const y = Math.round(crop.y);
	const w = Math.round(crop.width);
	const h = Math.round(crop.height);
	if (x < 0 || y < 0 || w <= 0 || h <= 0) {
		return `Invalid crop rectangle: x=${x}, y=${y}, width=${w}, height=${h}. Coordinates must be >= 0 and dimensions > 0.`;
	}
	if (x + w > info.video.width || y + h > info.video.height) {
		return `Crop rectangle (${x},${y} ${w}x${h}) exceeds video dimensions (${info.video.width}x${info.video.height}).`;
	}
	return null;
}

async function extractSingleFrame(options: {
	ffmpeg: string;
	absolutePath: string;
	timestampSec: number;
	outFile: string;
	crop?: CropRect;
	maxWidth: number;
	format: "jpeg" | "png";
	signal?: AbortSignal;
}): Promise<Buffer> {
	const { ffmpeg, absolutePath, timestampSec, outFile, crop, maxWidth, format, signal } = options;
	const vf = buildFilterChain(crop, maxWidth);
	const args = [
		"-hide_banner",
		"-nostdin",
		"-v",
		"error",
		"-y",
		"-ss",
		timestampSec.toFixed(3),
		"-i",
		absolutePath,
		"-frames:v",
		"1",
		"-vf",
		vf,
		...(format === "jpeg" ? ["-q:v", "3"] : []),
		outFile,
	];
	await runExec(ffmpeg, args, signal);
	return readFile(outFile, { signal });
}

async function extractFramesAtTimestamps(options: {
	ffmpeg: string;
	absolutePath: string;
	timestamps: number[];
	durationSec: number;
	workDir: string;
	crop?: CropRect;
	maxWidth: number;
	format: "jpeg" | "png";
	signal?: AbortSignal;
}): Promise<ExtractedFrame[]> {
	const { ffmpeg, absolutePath, timestamps, durationSec, workDir, crop, maxWidth, format, signal } = options;
	const ext = format === "png" ? "png" : "jpg";
	const mimeType = format === "png" ? ("image/png" as const) : ("image/jpeg" as const);
	const maxSeek = durationSec > 0.02 ? durationSec - 0.01 : 0;
	const frames: ExtractedFrame[] = [];

	for (let i = 0; i < timestamps.length; i++) {
		if (signal?.aborted) throw Object.assign(new Error("Aborted"), { name: "AbortError" });
		const clamped = Math.max(0, maxSeek > 0 ? Math.min(timestamps[i], maxSeek) : timestamps[i]);
		const fileName = `frame_${String(i + 1).padStart(3, "0")}_${clamped.toFixed(3)}s.${ext}`;
		const outFile = join(workDir, fileName);
		const buf = await extractSingleFrame({
			ffmpeg,
			absolutePath,
			timestampSec: clamped,
			outFile,
			crop,
			maxWidth,
			format,
			signal,
		});
		frames.push({
			index: i + 1,
			timestampSec: Number(clamped.toFixed(3)),
			filePath: outFile,
			mimeType,
			base64: buf.toString("base64"),
			bytes: buf.byteLength,
		});
	}

	return frames;
}

async function extractFramesSequence(options: {
	ffmpeg: string;
	absolutePath: string;
	startSec: number;
	endSec: number;
	fps?: number;
	maxFrames: number;
	workDir: string;
	crop?: CropRect;
	maxWidth: number;
	format: "jpeg" | "png";
	signal?: AbortSignal;
}): Promise<ExtractedFrame[]> {
	const { ffmpeg, absolutePath, startSec, endSec, fps, maxFrames, workDir, crop, maxWidth, format, signal } = options;
	const ext = format === "png" ? "png" : "jpg";
	const mimeType = format === "png" ? ("image/png" as const) : ("image/jpeg" as const);
	const duration = Math.max(0.01, endSec - startSec);
	const fpsPrefix = fps ? `fps=${Number(fps.toFixed(4))}` : undefined;
	const vf = buildFilterChain(crop, maxWidth, fpsPrefix, "showinfo");
	const pattern = join(workDir, `seq_%03d.${ext}`);

	const args = [
		"-hide_banner",
		"-nostdin",
		"-v",
		"info",
		"-y",
		"-ss",
		startSec.toFixed(3),
		"-t",
		duration.toFixed(3),
		"-i",
		absolutePath,
		"-vf",
		vf,
		"-fps_mode",
		"vfr",
		"-frames:v",
		String(maxFrames),
		...(format === "jpeg" ? ["-q:v", "3"] : []),
		pattern,
	];

	const { stderr } = await runExec(ffmpeg, args, signal);
	const ptsList = parseShowInfoPts(stderr);

	const files = (await readdir(workDir))
		.filter((name) => name.startsWith("seq_") && name.endsWith(`.${ext}`))
		.sort();

	const frames: ExtractedFrame[] = [];
	for (let i = 0; i < files.length; i++) {
		const filePath = join(workDir, files[i]);
		const buf = await readFile(filePath, { signal });
		const relPts = ptsList[i] ?? (files.length > 1 ? (duration * i) / (files.length - 1) : 0);
		frames.push({
			index: i + 1,
			timestampSec: Number((startSec + relPts).toFixed(3)),
			filePath,
			mimeType,
			base64: buf.toString("base64"),
			bytes: buf.byteLength,
		});
	}

	return frames;
}

async function detectCuts(options: {
	ffmpeg: string;
	absolutePath: string;
	threshold: number;
	startSec: number;
	endSec: number;
	signal?: AbortSignal;
}): Promise<number[]> {
	const { ffmpeg, absolutePath, threshold, startSec, endSec, signal } = options;
	const clampedThreshold = Math.max(0.05, Math.min(0.95, threshold));
	const args = ["-hide_banner", "-nostdin", "-v", "info"];
	if (startSec > 0) {
		args.push("-ss", startSec.toFixed(3));
	}
	if (endSec > startSec) {
		args.push("-t", (endSec - startSec).toFixed(3));
	}
	args.push(
		"-i",
		absolutePath,
		"-vf",
		`select='gt(scene,${clampedThreshold.toFixed(3)})',showinfo`,
		"-fps_mode",
		"vfr",
		"-f",
		"null",
		"-",
	);

	const { stderr } = await runExec(ffmpeg, args, signal);
	const rawPts = parseShowInfoPts(stderr);
	const seen = new Set<string>();
	const cuts: number[] = [];

	for (const rel of rawPts) {
		const abs = Number((startSec + rel).toFixed(3));
		if (abs <= startSec + 0.001) continue;
		const key = abs.toFixed(3);
		if (seen.has(key)) continue;
		seen.add(key);
		cuts.push(abs);
		if (cuts.length >= MAX_CUTS_REPORTED) break;
	}

	return cuts;
}

function evenlySpacedTimestamps(startSec: number, endSec: number, count: number): number[] {
	const n = Math.max(1, count);
	const span = Math.max(0, endSec - startSec);
	if (n === 1 || span <= 0.01) return [Number(startSec.toFixed(3))];
	// Inset slightly from exact end so FFmpeg always hits a valid frame
	const usableEnd = Math.max(startSec, endSec - Math.min(0.05, span * 0.02));
	const step = (usableEnd - startSec) / (n - 1);
	const out: number[] = [];
	for (let i = 0; i < n; i++) {
		out.push(Number((startSec + step * i).toFixed(3)));
	}
	return out;
}

function formatProbeReport(info: VideoProbeInfo): string {
	const lines: string[] = [
		`### 🎞️ Video Probe: [${info.fileName}]`,
		`- **Path:** \`${info.path}\``,
		`- **Container:** ${info.formatName} | **Size:** ${info.fileSizeMb} MB | **Duration:** ${info.durationSec}s (${formatTimecode(info.durationSec)})${info.bitrateKbps ? ` | **Bitrate:** ${info.bitrateKbps} kbps` : ""}`,
	];

	if (info.video) {
		lines.push(
			`- **Video:** ${info.video.width}×${info.video.height} (${info.video.aspectRatio}) | **FPS:** ${info.video.fps} (\`${info.video.fpsRational}\`) | **Codec:** ${info.video.codec}${info.video.pixelFormat ? ` (${info.video.pixelFormat})` : ""}${info.video.frameCount ? ` | **Frames:** ~${info.video.frameCount}` : ""}`,
		);
	} else {
		lines.push("- **Video:** none");
	}

	if (info.audio) {
		const ch = info.audio.channelLayout || (info.audio.channels ? `${info.audio.channels}ch` : "unknown");
		lines.push(
			`- **Audio:** ${info.audio.codec}${info.audio.sampleRateHz ? ` | ${info.audio.sampleRateHz} Hz` : ""} | ${ch}${info.audio.bitrateKbps ? ` | ${info.audio.bitrateKbps} kbps` : ""}`,
		);
	} else {
		lines.push("- **Audio:** none");
	}

	return lines.join("\n");
}

export async function executeVideoInspect(options: {
	params: InspectVideoParams;
	ctx: ExtensionContext;
	signal?: AbortSignal;
	onUpdate?: InspectUpdate;
}) {
	const { params, ctx, signal, onUpdate } = options;
	if (signal?.aborted) {
		return { content: [{ type: "text" as const, text: "Execution aborted by user." }], isAborted: true };
	}

	const absolutePath = resolve(ctx.cwd, params.path);
	try {
		await access(absolutePath, constants.R_OK);
		if (!statSync(absolutePath).isFile()) {
			return {
				content: [{ type: "text" as const, text: `Error: "${params.path}" is not a regular file.` }],
				isError: true,
			};
		}
	} catch {
		return {
			content: [
				{
					type: "text" as const,
					text: `Error: video file not found or inaccessible at "${params.path}" (resolved: ${absolutePath}).`,
				},
			],
			isError: true,
		};
	}

	const ffmpeg = resolveBin("FFMPEG_PATH", "ffmpeg");
	let tempDir: string | null = null;

	try {
		onUpdate?.({ content: [{ type: "text", text: `🔎 Probing ${basename(absolutePath)}...` }] });
		const info = await probeVideo(absolutePath, signal);

		if (params.mode === "probe") {
			return {
				content: [{ type: "text" as const, text: formatProbeReport(info) }],
				details: { mode: "probe", probe: info },
			};
		}

		if (!info.video) {
			return {
				content: [{ type: "text" as const, text: `Error: "${info.fileName}" has no video stream.` }],
				isError: true,
			};
		}

		const maxFrames = Math.max(1, Math.min(HARD_MAX_FRAMES, Math.round(params.maxFrames ?? DEFAULT_MAX_FRAMES)));
		const maxWidth = params.maxWidth ?? DEFAULT_MAX_WIDTH;
		const format = params.format ?? "jpeg";

		if (params.crop) {
			const cropErr = validateCrop(params.crop, info);
			if (cropErr) {
				return { content: [{ type: "text" as const, text: `Error: ${cropErr}` }], isError: true };
			}
		}

		const resolveWorkDir = async (): Promise<string> => {
			if (params.outDir) {
				const resolved = resolve(ctx.cwd, params.outDir);
				await mkdir(resolved, { recursive: true });
				return resolved;
			}
			tempDir = await mkdtemp(join(tmpdir(), "omp-video-inspect-"));
			return tempDir;
		};

		if (params.mode === "cuts") {
			const startSec = Math.max(0, params.start ?? 0);
			const endSec = params.end !== undefined ? Math.min(info.durationSec, params.end) : info.durationSec;
			if (endSec <= startSec) {
				return {
					content: [{ type: "text" as const, text: `Error: invalid time window start=${startSec}s, end=${endSec}s.` }],
					isError: true,
				};
			}

			const threshold = params.threshold ?? DEFAULT_CUT_THRESHOLD;
			onUpdate?.({
				content: [{ type: "text", text: `✂️ Detecting scene cuts in ${info.fileName} (threshold=${threshold})...` }],
			});
			const cuts = await detectCuts({ ffmpeg, absolutePath, threshold, startSec, endSec, signal });

			// Build shot ranges
			const boundaries = [startSec, ...cuts, endSec];
			const shots = [];
			for (let i = 0; i < boundaries.length - 1; i++) {
				const s = Number(boundaries[i].toFixed(3));
				const e = Number(boundaries[i + 1].toFixed(3));
				shots.push({
					shot: i + 1,
					startSec: s,
					endSec: e,
					durationSec: Number((e - s).toFixed(3)),
				});
			}

			let extracted: ExtractedFrame[] = [];
			if (params.withFrames) {
				const workDir = await resolveWorkDir();
				const shotTargets = shots.map((sh) => {
					const offset = Math.min(0.1, sh.durationSec * 0.25);
					return Number((sh.startSec + offset).toFixed(3));
				});
				const selectedTargets =
					shotTargets.length <= maxFrames
						? shotTargets
						: Array.from({ length: maxFrames }, (_, idx) => {
								const pos = Math.round((idx * (shotTargets.length - 1)) / Math.max(1, maxFrames - 1));
								return shotTargets[pos];
							});

				onUpdate?.({
					content: [{ type: "text", text: `🖼️ Extracting ${selectedTargets.length} cut preview frames...` }],
				});
				extracted = await extractFramesAtTimestamps({
					ffmpeg,
					absolutePath,
					timestamps: selectedTargets,
					durationSec: info.durationSec,
					workDir,
					crop: params.crop,
					maxWidth,
					format,
					signal,
				});
			}

			const lines = [
				formatProbeReport(info),
				"",
				`### ✂️ Scene Cuts (threshold=${threshold}, window=${startSec.toFixed(2)}s–${endSec.toFixed(2)}s)`,
				`- **Detected cuts:** ${cuts.length} (${shots.length} shots)`,
				...shots.map(
					(sh) =>
						`  - Shot ${sh.shot}: \`${sh.startSec.toFixed(3)}s\` (${formatTimecode(sh.startSec)}) → \`${sh.endSec.toFixed(3)}s\` (${formatTimecode(sh.endSec)}) — ${sh.durationSec.toFixed(2)}s`,
				),
			];
			if (extracted.length > 0) {
				lines.push("", `**Attached frames (${extracted.length}):**`);
				for (const f of extracted) {
					lines.push(
						`- Frame ${f.index}: \`${f.timestampSec.toFixed(3)}s\` (${formatTimecode(f.timestampSec)}, ${(f.bytes / 1024).toFixed(1)} KB)${params.outDir ? ` → \`${f.filePath}\`` : ""}`,
					);
				}
			}

			return {
				content: [
					{ type: "text" as const, text: lines.join("\n") },
					...extracted.map((f) => ({
						type: "image" as const,
						mimeType: f.mimeType,
						data: f.base64,
					})),
				],
				details: {
					mode: "cuts",
					threshold,
					cuts,
					shots,
					frameTimestamps: extracted.map((f) => f.timestampSec),
					savedPaths: params.outDir ? extracted.map((f) => f.filePath) : undefined,
				},
			};
		}

		// mode === "frames"
		const workDir = await resolveWorkDir();
		let frames: ExtractedFrame[] = [];
		let samplingNote = "";

		if (params.timestamps && params.timestamps.length > 0) {
			const limited = params.timestamps.slice(0, maxFrames);
			if (params.timestamps.length > maxFrames) {
				samplingNote = `Requested ${params.timestamps.length} timestamps; capped to first ${maxFrames} (maxFrames).`;
			}
			onUpdate?.({
				content: [{ type: "text", text: `🖼️ Extracting ${limited.length} frame(s) from ${info.fileName}...` }],
			});
			frames = await extractFramesAtTimestamps({
				ffmpeg,
				absolutePath,
				timestamps: limited,
				durationSec: info.durationSec,
				workDir,
				crop: params.crop,
				maxWidth,
				format,
				signal,
			});
		} else if (params.start !== undefined || params.end !== undefined) {
			const startSec = Math.max(0, params.start ?? 0);
			const endSec = params.end !== undefined ? Math.min(info.durationSec, params.end) : info.durationSec;
			if (endSec <= startSec) {
				return {
					content: [{ type: "text" as const, text: `Error: invalid range start=${startSec}s, end=${endSec}s.` }],
					isError: true,
				};
			}

			const nativeFps = info.video.fps > 0 ? info.video.fps : 30;
			const estimatedNativeFrames = Math.max(1, Math.round((endSec - startSec) * nativeFps));

			if (params.fps !== undefined) {
				onUpdate?.({
					content: [
						{
							type: "text",
							text: `🖼️ Extracting frames ${startSec.toFixed(2)}s–${endSec.toFixed(2)}s at ${params.fps} fps...`,
						},
					],
				});
				frames = await extractFramesSequence({
					ffmpeg,
					absolutePath,
					startSec,
					endSec,
					fps: params.fps,
					maxFrames,
					workDir,
					crop: params.crop,
					maxWidth,
					format,
					signal,
				});
				samplingNote = `Extracted at ${params.fps} fps across ${startSec.toFixed(3)}s–${endSec.toFixed(3)}s (cap: ${maxFrames}).`;
			} else if (estimatedNativeFrames <= maxFrames) {
				onUpdate?.({
					content: [
						{
							type: "text",
							text: `🖼️ Extracting consecutive native frames (${startSec.toFixed(2)}s–${endSec.toFixed(2)}s)...`,
						},
					],
				});
				frames = await extractFramesSequence({
					ffmpeg,
					absolutePath,
					startSec,
					endSec,
					maxFrames,
					workDir,
					crop: params.crop,
					maxWidth,
					format,
					signal,
				});
				samplingNote = `Consecutive native frames across ${startSec.toFixed(3)}s–${endSec.toFixed(3)}s (unthinned).`;
			} else {
				const targets = evenlySpacedTimestamps(startSec, endSec, maxFrames);
				onUpdate?.({
					content: [
						{
							type: "text",
							text: `🖼️ Sampling ${targets.length} frames across ${startSec.toFixed(2)}s–${endSec.toFixed(2)}s...`,
						},
					],
				});
				frames = await extractFramesAtTimestamps({
					ffmpeg,
					absolutePath,
					timestamps: targets,
					durationSec: info.durationSec,
					workDir,
					crop: params.crop,
					maxWidth,
					format,
					signal,
				});
				const approxStep = Math.max(1, Math.round(estimatedNativeFrames / maxFrames));
				samplingNote = `Thinned overview (~every ${approxStep} native frames across ${startSec.toFixed(3)}s–${endSec.toFixed(3)}s). Narrow start/end for consecutive frames.`;
			}
		} else {
			const count = Math.min(maxFrames, params.maxFrames ?? 6);
			const targets = evenlySpacedTimestamps(0, info.durationSec, count);
			onUpdate?.({
				content: [{ type: "text", text: `🖼️ Sampling ${targets.length} overview frames from ${info.fileName}...` }],
			});
			frames = await extractFramesAtTimestamps({
				ffmpeg,
				absolutePath,
				timestamps: targets,
				durationSec: info.durationSec,
				workDir,
				crop: params.crop,
				maxWidth,
				format,
				signal,
			});
			samplingNote = `Evenly sampled ${frames.length} overview frames across full duration (0s–${info.durationSec}s).`;
		}

		if (frames.length === 0) {
			return {
				content: [{ type: "text" as const, text: `Error: FFmpeg extracted 0 frames from "${info.fileName}".` }],
				isError: true,
			};
		}

		const lines = [
			formatProbeReport(info),
			"",
			`### 🖼️ Extracted Frames (${frames.length})`,
			`- **Sampling:** ${samplingNote}`,
			...(params.crop
				? [
						`- **Crop:** x=${Math.round(params.crop.x)}, y=${Math.round(params.crop.y)}, ${Math.round(params.crop.width)}×${Math.round(params.crop.height)}`,
					]
				: []),
			...frames.map(
				(f) =>
					`- Frame ${f.index}: \`${f.timestampSec.toFixed(3)}s\` (${formatTimecode(f.timestampSec)}, ${(f.bytes / 1024).toFixed(1)} KB)${params.outDir ? ` → \`${f.filePath}\`` : ""}`,
			),
		];

		return {
			content: [
				{ type: "text" as const, text: lines.join("\n") },
				...frames.map((f) => ({
					type: "image" as const,
					mimeType: f.mimeType,
					data: f.base64,
				})),
			],
			details: {
				mode: "frames",
				frameCount: frames.length,
				timestamps: frames.map((f) => f.timestampSec),
				crop: params.crop,
				savedPaths: params.outDir ? frames.map((f) => f.filePath) : undefined,
			},
		};
	} catch (error) {
		if (isAbortError(error, signal)) {
			return { content: [{ type: "text" as const, text: "Execution aborted by user." }], isAborted: true };
		}
		const binName = params.mode === "probe" ? "ffprobe" : "ffmpeg";
		return {
			content: [{ type: "text" as const, text: `Error: ${formatExecError(binName, error)}` }],
			isError: true,
		};
	} finally {
		if (tempDir) {
			await rm(tempDir, { recursive: true, force: true }).catch(() => {});
		}
	}
}
