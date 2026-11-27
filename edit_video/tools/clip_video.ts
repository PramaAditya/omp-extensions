import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";
import {
	buildDefaultOutputPath,
	ensureParentDir,
	formatBytes,
	resolveExistingFile,
	runCommand,
	trimVideoSegment,
} from "../utils.ts";

export interface ClipSegment {
	start: number;
	end?: number;
	name?: string;
}

function sanitizeFilenamePart(name: string): string {
	return name
		.trim()
		.replace(/[^a-zA-Z0-9._-]+/g, "_")
		.replace(/^_+|_+$/g, "")
		.slice(0, 64);
}

async function trimSegmentFastCopy(
	inputPath: string,
	outputPath: string,
	start: number,
	end: number | undefined,
	signal?: AbortSignal,
): Promise<void> {
	await ensureParentDir(outputPath);
	const args: string[] = ["-y", "-v", "error"];
	if (start > 0) args.push("-ss", String(start));
	args.push("-i", inputPath);
	if (end !== undefined) {
		args.push("-t", String(end - start));
	}
	args.push("-c", "copy", "-avoid_negative_ts", "make_zero", outputPath);

	const res = await runCommand("ffmpeg", args, { signal, timeoutMs: 10 * 60 * 1000 });
	if (res.exitCode !== 0) {
		throw new Error(`FFmpeg fast-copy trim failed (exit ${res.exitCode}): ${res.stderr.trim().slice(-400)}`);
	}
}

async function trimSegmentWithAudioFade(
	inputPath: string,
	outputPath: string,
	start: number,
	end: number | undefined,
	audioFadeMs: number,
	signal?: AbortSignal,
): Promise<void> {
	await ensureParentDir(outputPath);
	const fadeSec = audioFadeMs / 1000;
	const args: string[] = ["-y", "-v", "error"];
	if (start > 0) args.push("-ss", String(start));
	args.push("-i", inputPath);
	let duration: number | undefined;
	if (end !== undefined) {
		duration = end - start;
		args.push("-t", String(duration));
	}

	const afParts: string[] = [`afade=t=in:st=0:d=${fadeSec.toFixed(4)}`];
	if (duration !== undefined && duration > fadeSec * 2) {
		const outStart = Math.max(0, duration - fadeSec);
		afParts.push(`afade=t=out:st=${outStart.toFixed(4)}:d=${fadeSec.toFixed(4)}`);
	}

	args.push(
		"-af",
		afParts.join(","),
		"-c:v",
		"libx264",
		"-preset",
		"veryfast",
		"-crf",
		"16",
		"-pix_fmt",
		"yuv420p",
		"-c:a",
		"aac",
		"-b:a",
		"192k",
		"-movflags",
		"+faststart",
		outputPath,
	);

	const res = await runCommand("ffmpeg", args, { signal, timeoutMs: 10 * 60 * 1000 });
	if (res.exitCode !== 0) {
		throw new Error(`FFmpeg trim with audio fade failed (exit ${res.exitCode}): ${res.stderr.trim().slice(-400)}`);
	}
}

export function registerClipVideoTool(pi: ExtensionAPI) {
	const { z } = pi.zod;

	pi.registerTool({
		name: "clip_video",
		label: "clip_video",
		description:
			"Batch trim/clip a local video using an array of {start, end} timestamps (in seconds). Outputs either individual clip files (mode='clips') or a single stitched video in order (mode='stitch').",
		parameters: z.object({
			path: z.string().describe("Path to the local input video file."),
			segments: z
				.array(
					z.object({
						start: z.number().nonnegative().describe("Segment start time in seconds."),
						end: z
							.number()
							.positive()
							.optional()
							.describe("Segment end time in seconds (omit for end of video)."),
						name: z
							.string()
							.optional()
							.describe("Optional label used in output filename when mode='clips'."),
					}),
				)
				.min(1)
				.describe("Ordered list of {start, end, name?} segments to extract."),
			mode: z
				.enum(["clips", "stitch"])
				.optional()
				.describe("'clips' saves each segment as its own file; 'stitch' concatenates all segments into one video. Default: 'clips'."),
			outputDir: z
				.string()
				.optional()
				.describe("Output directory when mode='clips'. Defaults to <input_dir>/<input_name>_clips/."),
			outputPath: z
				.string()
				.optional()
				.describe("Output file path when mode='stitch'. Defaults to <input>_stitched.mp4."),
			fastCopy: z
				.boolean()
				.optional()
				.describe("If true, uses stream copy (-c copy) instead of frame-accurate re-encoding. Faster for large files, but cuts snap to keyframes. Default: false."),
			padMs: z
				.number()
				.nonnegative()
				.optional()
				.describe("Optional padding in milliseconds added before start and after end of each segment (e.g. 50 for word-level transcript timestamps). Default: 0."),
			audioFadeMs: z
				.number()
				.nonnegative()
				.optional()
				.describe("Optional micro audio fade-in/out in milliseconds on each segment (e.g. 15-25) to prevent clicks/pops at jumpcut seams. Ignored when fastCopy=true. Default: 0."),
		}),
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const startedAt = Date.now();
			const cwd = ctx.cwd || process.cwd();
			const inputPath = await resolveExistingFile(params.path, cwd);
			const mode = params.mode ?? "clips";
			const fastCopy = params.fastCopy ?? false;
			const padSec = (params.padMs ?? 0) / 1000;
			const audioFadeMs = params.audioFadeMs ?? 0;
			const segments: ClipSegment[] = params.segments;

			// Validate all segments up front
			for (let i = 0; i < segments.length; i++) {
				const seg = segments[i];
				if (seg.start < 0) {
					throw new Error(`Segment #${i + 1}: start (${seg.start}) must be >= 0`);
				}
				if (seg.end !== undefined && seg.end <= seg.start) {
					throw new Error(`Segment #${i + 1}: end (${seg.end}s) must be greater than start (${seg.start}s)`);
				}
			}

			const notify = (text: string) => {
				onUpdate?.({ content: [{ type: "text", text }], details: {} });
			};

			const baseName = basename(inputPath, extname(inputPath));
			const trimOne = async (seg: ClipSegment, outPath: string) => {
				const effStart = Math.max(0, seg.start - padSec);
				const effEnd = seg.end !== undefined ? seg.end + padSec : undefined;
				if (fastCopy) {
					await trimSegmentFastCopy(inputPath, outPath, effStart, effEnd, signal);
				} else if (audioFadeMs > 0) {
					await trimSegmentWithAudioFade(inputPath, outPath, effStart, effEnd, audioFadeMs, signal);
				} else {
					await trimVideoSegment({
						inputPath,
						outputPath: outPath,
						start: effStart,
						end: effEnd,
						signal,
					});
				}
			};

			if (mode === "clips") {
				const outDir = params.outputDir
					? resolve(cwd, params.outputDir)
					: join(dirname(inputPath), `${baseName}_clips`);
				await mkdir(outDir, { recursive: true });

				const outputs: Array<{ index: number; start: number; end: number | null; path: string; sizeBytes: number }> = [];

				for (let i = 0; i < segments.length; i++) {
					const seg = segments[i];
					const idx = String(i + 1).padStart(2, "0");
					const label = seg.name
						? sanitizeFilenamePart(seg.name)
						: `${seg.start}s-${seg.end !== undefined ? `${seg.end}s` : "end"}`;
					const clipPath = join(outDir, `${idx}_${label}.mp4`);

					notify(`Clipping segment ${i + 1}/${segments.length} (${seg.start}s -> ${seg.end ?? "end"}s)...`);
					await trimOne(seg, clipPath);
					const info = await stat(clipPath);
					outputs.push({
						index: i + 1,
						start: seg.start,
						end: seg.end ?? null,
						path: clipPath,
						sizeBytes: info.size,
					});
				}

				const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
				const lines = [
					`Created ${outputs.length} clip(s) in ${outDir} (${elapsedSec}s):`,
					...outputs.map(
						(o) =>
							`- #${o.index} [${o.start}s -> ${o.end !== null ? `${o.end}s` : "end"}]: ${o.path} (${formatBytes(o.sizeBytes)})`,
					),
				];

				return {
					content: [{ type: "text", text: lines.join("\n") }],
					details: {
						inputPath,
						mode,
						outputDir: outDir,
						fastCopy,
						clips: outputs,
						elapsedSec: Number(elapsedSec),
					},
				};
			}

			// mode === "stitch"
			const outputPath = params.outputPath
				? resolve(cwd, params.outputPath)
				: buildDefaultOutputPath(inputPath, "stitched", ".mp4");
			await ensureParentDir(outputPath);

			const tempDir = await mkdtemp(join(tmpdir(), "omp-edit-video-stitch-"));
			try {
				const partPaths: string[] = [];
				for (let i = 0; i < segments.length; i++) {
					const seg = segments[i];
					const partPath = join(tempDir, `part_${String(i + 1).padStart(3, "0")}.mp4`);
					notify(`Extracting segment ${i + 1}/${segments.length} (${seg.start}s -> ${seg.end ?? "end"}s)...`);
					await trimOne(seg, partPath);
					partPaths.push(partPath);
				}

				notify(`Stitching ${partPaths.length} segments into ${basename(outputPath)}...`);
				const listFile = join(tempDir, "concat.txt");
				const listContent = partPaths
					.map((p) => `file '${p.replace(/\\/g, "/").replace(/'/g, "'\\''")}'`)
					.join("\n");
				await writeFile(listFile, listContent, "utf8");

				const concatRes = await runCommand(
					"ffmpeg",
					[
						"-y",
						"-v",
						"error",
						"-f",
						"concat",
						"-safe",
						"0",
						"-i",
						listFile,
						"-c",
						"copy",
						"-movflags",
						"+faststart",
						outputPath,
					],
					{ signal, timeoutMs: 10 * 60 * 1000 },
				);

				if (concatRes.exitCode !== 0) {
					throw new Error(`FFmpeg stitch failed (exit ${concatRes.exitCode}): ${concatRes.stderr.trim().slice(-400)}`);
				}
			} finally {
				await rm(tempDir, { recursive: true, force: true }).catch(() => {});
			}

			const outInfo = await stat(outputPath);
			const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
			const lines = [
				`Stitched ${segments.length} segment(s) successfully.`,
				`- Input: ${inputPath}`,
				`- Output: ${outputPath} (${formatBytes(outInfo.size)})`,
				`- Segments: ${segments.map((s) => `[${s.start}s-${s.end ?? "end"}s]`).join(", ")}`,
				`- Elapsed: ${elapsedSec}s`,
			];

			return {
				content: [{ type: "text", text: lines.join("\n") }],
				details: {
					inputPath,
					mode,
					outputPath,
					sizeBytes: outInfo.size,
					fastCopy,
					segmentCount: segments.length,
					elapsedSec: Number(elapsedSec),
				},
			};
		},
	});
}
