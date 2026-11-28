import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { executeMediaAnalysis, mediaKindFromPath, type MediaKind } from "./media.ts";
import { executeVideoInspect, type InspectVideoParams } from "./inspect.ts";
import { executeMediaTranscribe, type TranscribeMediaParams } from "./transcribe.ts";

const MEDIA_GUIDANCE_MARKER = "[OMP media routing]";

function detectMediaPaths(text: string): Record<MediaKind, string[]> {
	const detected: Record<MediaKind, string[]> = { audio: [], video: [] };
	for (const token of text.split(/\s+/)) {
		const path = token.replace(/^["'`(<\[]+/, "").replace(/["'`>)\].,!?;:]+$/, "");
		if (!path || /^https?:\/\//i.test(path)) continue;
		const kind = mediaKindFromPath(path);
		if (kind) detected[kind].push(path);
	}
	return detected;
}

export default function (pi: ExtensionAPI) {
	const { z } = pi.zod;

	pi.registerTool({
		name: "read_audio",
		label: "read_audio",
		description: "Analyze, transcribe, and describe a local audio file using the Google model configured in modelRoles.audio, with modelRoles.vision as fallback.",
		parameters: z.object({
			path: z.string().describe("Path to the local audio file (relative to workspace or absolute)"),
			prompt: z.string().optional().describe("Additional questions or areas of focus for the audio analysis"),
			detailLevel: z.enum(["exhaustive", "transcript", "summary"])
				.optional()
				.default("exhaustive")
				.describe("Level of detail: exhaustive audio description, verbatim transcript, or concise summary"),
		}),
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const { path, prompt, detailLevel } = params as { path: string; prompt?: string; detailLevel: string };
			return executeMediaAnalysis({ kind: "audio", path, prompt, detailLevel, ctx, signal, onUpdate });
		},
	});

	pi.registerTool({
		name: "read_video",
		label: "read_video",
		description: "Analyze and describe a local video file using the Google model configured in modelRoles.video, with modelRoles.vision as fallback. Includes visual, spoken, musical, and on-screen-text analysis.",
		parameters: z.object({
			path: z.string().describe("Path to the local video file (relative to workspace or absolute)"),
			prompt: z.string()
				.optional()
				.describe("Additional specific questions, instructions, or areas of focus (e.g. 'Fokus ke interaksi UI software', 'Identifikasi nomor plat mobil')"),
			detailLevel: z.enum(["exhaustive", "chronological", "dialogue_and_action"])
				.optional()
				.default("exhaustive")
				.describe("Level of detail: 'exhaustive' (ultra-detailed visual + audio + on-screen text), 'chronological' (step-by-step timestamped breakdown), or 'dialogue_and_action' (focused strictly on speech and actions)."),
		}),
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const { path, prompt, detailLevel } = params as { path: string; prompt?: string; detailLevel: string };
			return executeMediaAnalysis({ kind: "video", path, prompt, detailLevel, ctx, signal, onUpdate });
		},
	});

	pi.registerTool({
		name: "inspect_video",
		label: "inspect_video",
		description:
			"Fast local FFmpeg/FFprobe video inspector ($0 API cost). Modes: 'probe' (resolution, FPS, duration, codecs, audio), 'cuts' (scene-change timestamps + shot list, optionally with preview frames), or 'frames' (extract exact timestamps, consecutive frame bursts, or cropped regions and return them inline as images to inspect directly).",
		parameters: z.object({
			path: z.string().describe("Path to the local video file (relative to workspace or absolute)"),
			mode: z
				.enum(["probe", "cuts", "frames"])
				.optional()
				.default("probe")
				.describe("'probe' for metadata, 'cuts' for scene-change timestamps, 'frames' to extract and view images inline"),
			timestamps: z
				.array(z.number().nonnegative())
				.optional()
				.describe("For mode='frames': exact timestamps in seconds to capture (e.g. [0.5, 2.35, 6.0])"),
			start: z.number().nonnegative().optional().describe("Window start time in seconds (for 'frames' range or 'cuts')"),
			end: z.number().nonnegative().optional().describe("Window end time in seconds (for 'frames' range or 'cuts')"),
			fps: z
				.number()
				.positive()
				.max(60)
				.optional()
				.describe("For mode='frames' with start/end: sample rate in frames/sec (omit for consecutive native frames on short windows or even sampling)"),
			maxFrames: z
				.number()
				.int()
				.min(1)
				.max(16)
				.optional()
				.describe("Maximum inline frames to return (default 8, max 16)"),
			threshold: z
				.number()
				.min(0.05)
				.max(0.95)
				.optional()
				.describe("For mode='cuts': scene-change sensitivity 0.05–0.95 (default 0.3; lower catches subtle UI changes)"),
			withFrames: z
				.boolean()
				.optional()
				.default(false)
				.describe("For mode='cuts': also extract and attach one frame per detected shot (up to maxFrames)"),
			crop: z
				.object({
					x: z.number().nonnegative(),
					y: z.number().nonnegative(),
					width: z.number().positive(),
					height: z.number().positive(),
				})
				.optional()
				.describe("For mode='frames' or cuts withFrames: crop region in source pixels before scaling"),
			maxWidth: z
				.number()
				.int()
				.min(120)
				.max(3840)
				.optional()
				.describe("Max output image width in pixels (default 960; never upscales)"),
			format: z
				.enum(["jpeg", "png"])
				.optional()
				.default("jpeg")
				.describe("Image format: 'jpeg' (compact default) or 'png' (pixel-exact UI/asset extraction)"),
			outDir: z
				.string()
				.optional()
				.describe("Optional directory to persist extracted frames on disk (otherwise temporary and auto-cleaned)"),
		}),
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			return executeVideoInspect({
				params: params as InspectVideoParams,
				ctx,
				signal,
				onUpdate,
			});
		},
	});

	pi.registerTool({
		name: "transcribe_media",
		label: "transcribe_media",
		description:
			"Accurate word-level transcription & speaker diarization for any local audio or video file (full file or a specific [start, end] section) using local FFmpeg audio extraction + ElevenLabs Scribe. Timestamps are always aligned to the original media timeline. Optionally exports .srt subtitles or full .json word timings.",
		parameters: z.object({
			path: z.string().describe("Path to the local audio or video file (relative to workspace or absolute)"),
			start: z.number().nonnegative().optional().describe("Optional start time in seconds to transcribe only a section"),
			end: z.number().nonnegative().optional().describe("Optional end time in seconds to transcribe only a section"),
			languageCode: z
				.string()
				.optional()
				.describe("Optional primary ISO-639-1/3 language code (e.g. 'id', 'en'); omit to auto-detect"),
			secondaryLanguageCodes: z
				.array(z.string())
				.optional()
				.describe("Optional secondary language codes for code-switching (e.g. ['en'] with primary 'id'; supported by scribe_v3)"),
			diarize: z.boolean().optional().default(true).describe("Annotate speaker changes (default true)"),
			numSpeakers: z.number().int().min(1).max(32).optional().describe("Optional max speaker count hint (1–32)"),
			tagAudioEvents: z.boolean().optional().default(true).describe("Tag non-speech events like (laughter), (music)"),
			noVerbatim: z.boolean().optional().describe("If true, removes filler words and false starts"),
			modelId: z
				.enum(["scribe_v3", "scribe_v2"])
				.optional()
				.default("scribe_v3")
				.describe("ElevenLabs Scribe model (default 'scribe_v3')"),
			includeWords: z
				.boolean()
				.optional()
				.default(false)
				.describe("Include every word with exact start/end timestamps in the text output (great for kinetic captions)"),
			saveSrtPath: z.string().optional().describe("Optional file path to save a ready-to-use .srt subtitle file"),
			saveJsonPath: z
				.string()
				.optional()
				.describe("Optional file path to save full structured JSON (segments + word-level timestamps)"),
			polishWithGemini: z
				.boolean()
				.optional()
				.describe("Run a fast Gemini 3.5 Flash-Lite typo-fix pass for proper nouns & ID/EN code-switching while preserving exact Scribe v3 timestamps (default true)"),
			polishContext: z
				.string()
				.optional()
				.describe("Optional domain/name/terminology hints for the Gemini typo-fix pass"),
		}),
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			return executeMediaTranscribe({
				params: params as TranscribeMediaParams,
				ctx,
				signal,
				onUpdate,
			});
		},
	});

	pi.on("input", (event) => {
		if (event.text.includes(MEDIA_GUIDANCE_MARKER)) return;
		const detected = detectMediaPaths(event.text);
		const instructions: string[] = [];
		if (detected.audio.length > 0) {
			instructions.push(`Audio path terdeteksi: ${detected.audio.join(", ")}. Gunakan read_audio untuk pemahaman isi+nuansa audio, atau transcribe_media untuk transkrip presisi + timestamp kata/speaker/SRT; jangan mengklaim dapat mendengarnya secara langsung.`);
		}
		if (detected.video.length > 0) {
			instructions.push(`Video path terdeteksi: ${detected.video.join(", ")}. Gunakan read_video untuk pemahaman visual+audio menyeluruh, inspect_video untuk metadata/cut/frame gambar, dan/atau transcribe_media untuk transkrip presisi + timestamp kata/SRT; jangan mengklaim dapat menontonnya secara langsung.`);
		}
		if (instructions.length === 0) return;
		return { text: `${event.text}\n\n${MEDIA_GUIDANCE_MARKER}\n${instructions.join("\n")}` };
	});
}

