import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { execFile } from "node:child_process";
import { constants, existsSync, readFileSync, statSync } from "node:fs";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { probeVideo } from "./inspect.ts";

const execFileAsync = promisify(execFile);

const ELEVENLABS_STT_URL = "https://api.elevenlabs.io/v1/speech-to-text";
const DEFAULT_MODEL_ID = "scribe_v3";
const DIRECT_AUDIO_MAX_BYTES = 15 * 1024 * 1024;
const MAX_BUFFER = 16 * 1024 * 1024;

const AUDIO_MIME_BY_EXT: Record<string, string> = {
	".aac": "audio/aac",
	".flac": "audio/flac",
	".m4a": "audio/mp4",
	".mp3": "audio/mpeg",
	".ogg": "audio/ogg",
	".opus": "audio/opus",
	".wav": "audio/wav",
};

export interface TranscribeMediaParams {
	path: string;
	start?: number;
	end?: number;
	languageCode?: string;
	secondaryLanguageCodes?: string[];
	diarize?: boolean;
	numSpeakers?: number;
	tagAudioEvents?: boolean;
	noVerbatim?: boolean;
	modelId?: "scribe_v3" | "scribe_v2";
	includeWords?: boolean;
	saveSrtPath?: string;
	saveJsonPath?: string;
	polishWithGemini?: boolean;
	polishContext?: string;
}

interface ScribeWordRaw {
	text: string;
	type: "word" | "spacing" | "audio_event";
	start?: number | null;
	end?: number | null;
	speaker_id?: string | null;
	logprob?: number;
}

interface ScribeResponseRaw {
	language_code?: string;
	language_probability?: number;
	text?: string;
	words?: ScribeWordRaw[];
	audio_duration_secs?: number | null;
	transcription_id?: string | null;
}

export interface ShiftedWord {
	text: string;
	type: "word" | "spacing" | "audio_event";
	start: number | null;
	end: number | null;
	speakerId: string | null;
}

export interface TranscriptSegment {
	index: number;
	startSec: number;
	endSec: number;
	speakerId: string | null;
	text: string;
}

type TranscribeUpdate = (result: { content: Array<{ type: "text"; text: string }> }) => void;

function resolveEnvKey(keyName: string): string | undefined {
	const fromProc = process.env[keyName]?.trim();
	if (fromProc) return fromProc;
	const candidates = [
		join(homedir(), ".omp", "agent", ".env"),
		join(homedir(), ".pi", "agent", ".env"),
	];
	for (const candidate of candidates) {
		try {
			if (!existsSync(candidate)) continue;
			const content = readFileSync(candidate, "utf-8");
			const re = new RegExp(`^${keyName}=(.+)$`, "m");
			const match = content.match(re);
			if (match?.[1]) return match[1].trim().replace(/^["']|["']$/g, "");
		} catch {}
	}
	return undefined;
}

function resolveElevenLabsApiKey(): string | undefined {
	return resolveEnvKey("ELEVENLABS_API_KEY");
}

async function polishSegmentsWithGemini(
	segments: TranscriptSegment[],
	polishContext?: string,
	signal?: AbortSignal
): Promise<{ segments: TranscriptSegment[]; polished: boolean; warning?: string }> {
	if (segments.length === 0) return { segments, polished: false };
	const geminiKey = resolveEnvKey("GEMINI_API_KEY");
	if (!geminiKey) {
		return { segments, polished: false, warning: "GEMINI_API_KEY not set" };
	}
	const model = process.env.TRANSCRIBE_POLISH_MODEL?.trim() || "gemini-3.5-flash-lite";
	const indexed = segments.map((s, idx) => ({ i: idx + 1, text: s.text }));
	const prompt = [
		"You are a subtitle proofreader. Fix speech-to-text typos, misheard proper nouns, brand/creator names, technical/cultural terms, and Indonesian/English code-switching errors.",
		"",
		"STRICT RULES:",
		`1. Keep the EXACT same array length (${indexed.length} items) and exact same index "i" (1..${indexed.length}).`,
		"2. Do NOT merge, split, drop, or reorder cues. Each cue maps 1-to-1 to a timed subtitle segment.",
		"3. Keep the speaker's natural spoken language (Indonesian/English slang/code-switching). Do NOT translate or rewrite phrasing unless fixing an obvious ASR mishearing/typo or punctuation.",
		'4. Return ONLY valid JSON: { "cues": [{ "i": 1, "text": "..." }, ...] }',
		"",
		polishContext?.trim() ? `CONTEXT:\n${polishContext.trim()}\n` : "",
		`INPUT CUES JSON:\n${JSON.stringify({ cues: indexed })}`,
	]
		.filter(Boolean)
		.join("\n");

	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), 35_000);
	const onAbort = () => controller.abort();
	signal?.addEventListener("abort", onAbort, { once: true });
	try {
		const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(geminiKey)}`;
		const res = await fetch(endpoint, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			signal: controller.signal,
			body: JSON.stringify({
				contents: [{ role: "user", parts: [{ text: prompt }] }],
				generationConfig: {
					temperature: 0.1,
					responseMimeType: "application/json",
				},
			}),
		});
		if (!res.ok) {
			const errText = await res.text().catch(() => "");
			return { segments, polished: false, warning: `Gemini ${model} HTTP ${res.status}: ${errText.slice(0, 160)}` };
		}
		const data = (await res.json()) as {
			candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
		};
		const rawText = (data.candidates?.[0]?.content?.parts || [])
			.map((p) => p.text || "")
			.join("")
			.trim();
		if (!rawText) return { segments, polished: false, warning: "Gemini returned empty response" };
		const parsed = JSON.parse(rawText) as { cues?: Array<{ i?: number; text?: string }> };
		if (!Array.isArray(parsed.cues) || parsed.cues.length !== segments.length) {
			return { segments, polished: false, warning: "Gemini cue count mismatch" };
		}
		const updated = segments.map((orig, idx) => {
			const nextText = typeof parsed.cues?.[idx]?.text === "string" ? parsed.cues[idx].text.trim() : "";
			return { ...orig, text: nextText || orig.text };
		});
		return { segments: updated, polished: true };
	} catch (err) {
		return { segments, polished: false, warning: err instanceof Error ? err.message : String(err) };
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", onAbort);
	}
}

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
	if (signal?.aborted) return true;
	if (!error || typeof error !== "object") return false;
	const err = error as { name?: string; code?: string };
	return err.name === "AbortError" || err.code === "ABORT_ERR";
}

function formatTimecode(sec: number): string {
	const safe = Math.max(0, sec);
	const hrs = Math.floor(safe / 3600);
	const mins = Math.floor((safe % 3600) / 60);
	const rem = safe % 60;
	const whole = Math.floor(rem);
	const ms = Math.round((rem - whole) * 1000);
	const carry = ms === 1000 ? 1 : 0;
	const finalMs = carry ? 0 : ms;
	const totalWhole = Math.floor(safe) + carry;
	const fHrs = Math.floor(totalWhole / 3600);
	const fMins = Math.floor((totalWhole % 3600) / 60);
	const fSecs = totalWhole % 60;
	if (hrs > 0 || fHrs > 0) {
		return `${String(fHrs).padStart(2, "0")}:${String(fMins).padStart(2, "0")}:${String(fSecs).padStart(2, "0")}.${String(finalMs).padStart(3, "0")}`;
	}
	return `${String(fMins).padStart(2, "0")}:${String(fSecs).padStart(2, "0")}.${String(finalMs).padStart(3, "0")}`;
}

function formatSrtTimestamp(sec: number): string {
	const safe = Math.max(0, sec);
	const totalMs = Math.round(safe * 1000);
	const hrs = Math.floor(totalMs / 3_600_000);
	const mins = Math.floor((totalMs % 3_600_000) / 60_000);
	const secs = Math.floor((totalMs % 60_000) / 1000);
	const ms = totalMs % 1000;
	return `${String(hrs).padStart(2, "0")}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")},${String(ms).padStart(3, "0")}`;
}

function buildSegments(words: ShiftedWord[], maxSegDuration = 8.0, maxChars = 90, pauseSplitSec = 0.7): TranscriptSegment[] {
	const segments: TranscriptSegment[] = [];
	let curTokens: string[] = [];
	let curStart: number | null = null;
	let curEnd: number | null = null;
	let curSpeaker: string | null = null;
	let curCharLen = 0;

	const flush = () => {
		const text = curTokens.join("").replace(/\s+/g, " ").trim();
		if (text && curStart !== null) {
			segments.push({
				index: segments.length + 1,
				startSec: Number(curStart.toFixed(3)),
				endSec: Number((curEnd ?? curStart).toFixed(3)),
				speakerId: curSpeaker,
				text,
			});
		}
		curTokens = [];
		curStart = null;
		curEnd = null;
		curSpeaker = null;
		curCharLen = 0;
	};

	for (const w of words) {
		if (w.type === "spacing") {
			if (curTokens.length > 0) {
				curTokens.push(w.text);
				curCharLen += w.text.length;
			}
			continue;
		}

		const wordStart = w.start ?? curEnd ?? 0;
		const wordEnd = w.end ?? wordStart;
		const speaker = w.speakerId ?? curSpeaker;

		const speakerChanged = curTokens.length > 0 && w.speakerId && curSpeaker && w.speakerId !== curSpeaker;
		const longPause = curEnd !== null && wordStart - curEnd >= pauseSplitSec;
		const tooLong = curStart !== null && (wordEnd - curStart >= maxSegDuration || curCharLen + w.text.length > maxChars);

		if (curTokens.length > 0 && (speakerChanged || longPause || tooLong)) {
			flush();
		}

		if (curStart === null) {
			curStart = wordStart;
			curSpeaker = speaker;
		}
		curTokens.push(w.text);
		curCharLen += w.text.length;
		curEnd = wordEnd;

		// Split naturally after sentence-ending punctuation once segment is reasonably substantial
		if (/[.!?]["')\]]*$/.test(w.text) && curStart !== null && (curEnd - curStart >= 2.5 || curCharLen >= 45)) {
			flush();
		}
	}

	flush();
	return segments;
}

function buildSrt(segments: TranscriptSegment[], includeSpeakers: boolean): string {
	const uniqueSpeakers = new Set(segments.map((s) => s.speakerId).filter(Boolean));
	const showSpeaker = includeSpeakers && uniqueSpeakers.size > 1;
	return segments
		.map((seg, i) => {
			const prefix = showSpeaker && seg.speakerId ? `[${seg.speakerId}] ` : "";
			return `${i + 1}\n${formatSrtTimestamp(seg.startSec)} --> ${formatSrtTimestamp(seg.endSec)}\n${prefix}${seg.text}`;
		})
		.join("\n\n")
		.concat(segments.length > 0 ? "\n" : "");
}

async function extractAudioForStt(options: {
	absolutePath: string;
	startSec?: number;
	endSec?: number;
	outFile: string;
	signal?: AbortSignal;
}): Promise<void> {
	const { absolutePath, startSec, endSec, outFile, signal } = options;
	const ffmpeg = process.env.FFMPEG_PATH?.trim() || "ffmpeg";
	const args = ["-hide_banner", "-nostdin", "-v", "error", "-y"];
	if (startSec !== undefined && startSec > 0) {
		args.push("-ss", startSec.toFixed(3));
	}
	if (endSec !== undefined) {
		const dur = endSec - (startSec ?? 0);
		args.push("-t", dur.toFixed(3));
	}
	args.push(
		"-i",
		absolutePath,
		"-vn",
		"-ac",
		"1",
		"-ar",
		"16000",
		"-b:a",
		"64k",
		outFile,
	);
	await execFileAsync(ffmpeg, args, {
		shell: false,
		windowsHide: true,
		maxBuffer: MAX_BUFFER,
		encoding: "utf8",
		signal,
	});
}

async function callElevenLabsScribe(options: {
	apiKey: string;
	audioBuffer: Buffer;
	fileName: string;
	mimeType: string;
	params: TranscribeMediaParams;
	modelId: string;
	signal?: AbortSignal;
}): Promise<ScribeResponseRaw> {
	const { apiKey, audioBuffer, fileName, mimeType, params, modelId, signal } = options;
	const form = new FormData();
	form.append("model_id", modelId);
	form.append("file", new Blob([new Uint8Array(audioBuffer)], { type: mimeType }), fileName);
	form.append("timestamps_granularity", "word");
	form.append("diarize", String(params.diarize ?? true));
	form.append("tag_audio_events", String(params.tagAudioEvents ?? true));

	if (params.languageCode?.trim()) {
		form.append("language_code", params.languageCode.trim());
	}
	if (params.secondaryLanguageCodes && params.secondaryLanguageCodes.length > 0 && modelId === "scribe_v3") {
		for (const code of params.secondaryLanguageCodes) {
			if (code.trim()) form.append("secondary_language_codes", code.trim());
		}
	}
	if (params.numSpeakers !== undefined) {
		form.append("num_speakers", String(Math.round(params.numSpeakers)));
	}
	if (params.noVerbatim !== undefined) {
		form.append("no_verbatim", String(params.noVerbatim));
	}

	const res = await fetch(ELEVENLABS_STT_URL, {
		method: "POST",
		headers: { "xi-api-key": apiKey },
		body: form,
		signal,
	});

	if (!res.ok) {
		const errBody = await res.text().catch(() => "");
		throw new Error(`ElevenLabs STT error (${res.status}): ${errBody.slice(0, 600)}`);
	}

	return (await res.json()) as ScribeResponseRaw;
}

export async function executeMediaTranscribe(options: {
	params: TranscribeMediaParams;
	ctx: ExtensionContext;
	signal?: AbortSignal;
	onUpdate?: TranscribeUpdate;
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
					text: `Error: media file not found or inaccessible at "${params.path}" (resolved: ${absolutePath}).`,
				},
			],
			isError: true,
		};
	}

	const apiKey = resolveElevenLabsApiKey();
	if (!apiKey) {
		return {
			content: [
				{
					type: "text" as const,
					text: "Error: ELEVENLABS_API_KEY is not set in environment or ~/.omp/agent/.env.",
				},
			],
			isError: true,
		};
	}

	let tempDir: string | null = null;

	try {
		const fileName = basename(absolutePath);
		const fileStats = statSync(absolutePath);
		const ext = extname(absolutePath).toLowerCase();

		// Probe media so we know duration and whether an audio track exists
		onUpdate?.({ content: [{ type: "text", text: `🔎 Checking audio stream in ${fileName}...` }] });
		const info = await probeVideo(absolutePath, signal);
		if (!info.audio) {
			return {
				content: [{ type: "text" as const, text: `Error: "${fileName}" has no audio stream to transcribe.` }],
				isError: true,
			};
		}

		const hasSlice = params.start !== undefined || params.end !== undefined;
		const startSec = Math.max(0, params.start ?? 0);
		const endSec = params.end !== undefined ? Math.min(info.durationSec || params.end, params.end) : info.durationSec;

		if (hasSlice && endSec <= startSec) {
			return {
				content: [
					{
						type: "text" as const,
						text: `Error: invalid slice start=${startSec}s, end=${endSec}s (file duration: ${info.durationSec}s).`,
					},
				],
				isError: true,
			};
		}
		if (hasSlice && endSec - startSec < 0.12) {
			return {
				content: [
					{
						type: "text" as const,
						text: `Error: slice duration (${(endSec - startSec).toFixed(3)}s) is shorter than ElevenLabs minimum (0.1s).`,
					},
				],
				isError: true,
			};
		}

		const isSmallDirectAudio =
			!hasSlice && !info.video && Boolean(AUDIO_MIME_BY_EXT[ext]) && fileStats.size <= DIRECT_AUDIO_MAX_BYTES;

		let uploadPath = absolutePath;
		let uploadName = fileName;
		let uploadMime = AUDIO_MIME_BY_EXT[ext] || "audio/mpeg";

		if (!isSmallDirectAudio) {
			tempDir = await mkdtemp(join(tmpdir(), "omp-transcribe-"));
			uploadPath = join(tempDir, "audio.mp3");
			uploadName = "audio.mp3";
			uploadMime = "audio/mpeg";
			const sliceLabel = hasSlice ? ` (${startSec.toFixed(2)}s–${endSec.toFixed(2)}s)` : "";
			onUpdate?.({ content: [{ type: "text", text: `🎧 Extracting mono audio${sliceLabel} with FFmpeg...` }] });
			await extractAudioForStt({
				absolutePath,
				startSec: hasSlice ? startSec : undefined,
				endSec: hasSlice ? endSec : undefined,
				outFile: uploadPath,
				signal,
			});
		}

		const audioBuffer = await readFile(uploadPath, { signal });
		const uploadSizeKb = (audioBuffer.byteLength / 1024).toFixed(1);
		const modelId = params.modelId ?? DEFAULT_MODEL_ID;

		onUpdate?.({
			content: [
				{
					type: "text",
					text: `📝 Transcribing with ElevenLabs ${modelId} (${uploadSizeKb} KB audio)...`,
				},
			],
		});

		const raw = await callElevenLabsScribe({
			apiKey,
			audioBuffer,
			fileName: uploadName,
			mimeType: uploadMime,
			params,
			modelId,
			signal,
		});

		const offset = hasSlice ? startSec : 0;
		const shiftedWords: ShiftedWord[] = (raw.words ?? []).map((w) => ({
			text: w.text,
			type: w.type,
			start: typeof w.start === "number" ? Number((w.start + offset).toFixed(3)) : null,
			end: typeof w.end === "number" ? Number((w.end + offset).toFixed(3)) : null,
			speakerId: w.speaker_id ?? null,
		}));

		let segments = buildSegments(shiftedWords);
		let geminiPolished = false;
		let geminiPolishWarning: string | undefined;
		if (params.polishWithGemini !== false && segments.length > 0 && segments.length <= 250) {
			onUpdate?.({ content: [{ type: "text", text: "Polishing transcript typos with Gemini (preserving exact timestamps)..." }] });
			const polished = await polishSegmentsWithGemini(segments, params.polishContext, signal);
			segments = polished.segments;
			geminiPolished = polished.polished;
			geminiPolishWarning = polished.warning;
		}
		const fullText = geminiPolished
			? segments.map((s) => s.text).join(" ").trim()
			: (raw.text ?? "").trim();
		const uniqueSpeakers = [...new Set(shiftedWords.map((w) => w.speakerId).filter((s): s is string => Boolean(s)))];

		let savedSrtAbsolute: string | undefined;
		if (params.saveSrtPath) {
			savedSrtAbsolute = resolve(ctx.cwd, params.saveSrtPath);
			await mkdir(dirname(savedSrtAbsolute), { recursive: true });
			const srtContent = buildSrt(segments, params.diarize ?? true);
			await writeFile(savedSrtAbsolute, srtContent, "utf-8");
		}

		let savedJsonAbsolute: string | undefined;
		if (params.saveJsonPath) {
			savedJsonAbsolute = resolve(ctx.cwd, params.saveJsonPath);
			await mkdir(dirname(savedJsonAbsolute), { recursive: true });
			const payload = {
				sourcePath: absolutePath,
				modelId,
				slice: hasSlice ? { startSec, endSec } : null,
				languageCode: raw.language_code ?? null,
				languageProbability: raw.language_probability ?? null,
				audioDurationSecs: raw.audio_duration_secs ?? null,
				speakers: uniqueSpeakers,
				text: fullText,
				segments,
				words: shiftedWords.filter((w) => w.type !== "spacing"),
			};
			await writeFile(savedJsonAbsolute, JSON.stringify(payload, null, 2), "utf-8");
		}

		const windowLabel = hasSlice
			? `${startSec.toFixed(2)}s–${endSec.toFixed(2)}s (${formatTimecode(startSec)} → ${formatTimecode(endSec)})`
			: `Full (${info.durationSec}s)`;
		const langProb =
			typeof raw.language_probability === "number" ? ` (${Math.round(raw.language_probability * 100)}%)` : "";

		const lines: string[] = [
			`### 📝 Transcript: [${fileName}]`,
			`- **Model:** ${modelId}${geminiPolished ? " + gemini-3.5-flash-lite typo-fix" : ""} | **Window:** ${windowLabel} | **Language:** ${raw.language_code || "unknown"}${langProb} | **Speakers:** ${uniqueSpeakers.length || 1}`,
		];

		if (savedSrtAbsolute) lines.push(`- **Saved SRT:** \`${savedSrtAbsolute}\``);
		if (savedJsonAbsolute) lines.push(`- **Saved JSON:** \`${savedJsonAbsolute}\``);

		lines.push("", "#### Timestamped Segments");
		if (segments.length > 0) {
			for (const seg of segments) {
				const spk = seg.speakerId ? `**${seg.speakerId}**: ` : "";
				lines.push(`- \`[${formatTimecode(seg.startSec)} → ${formatTimecode(seg.endSec)}]\` ${spk}${seg.text}`);
			}
		} else {
			lines.push(fullText || "(no speech detected)");
		}

		if (params.includeWords) {
			const wordEntries = shiftedWords.filter((w) => w.type !== "spacing");
			lines.push("", `#### Word Timestamps (${wordEntries.length})`);
			for (const w of wordEntries) {
				const s = w.start !== null ? w.start.toFixed(3) : "?";
				const e = w.end !== null ? w.end.toFixed(3) : "?";
				const spk = w.speakerId ? ` [${w.speakerId}]` : "";
				const tag = w.type === "audio_event" ? " (event)" : "";
				lines.push(`- \`${s}s–${e}s\`${spk}: ${w.text}${tag}`);
			}
		}

		return {
			content: [{ type: "text" as const, text: lines.join("\n") }],
			details: {
				path: absolutePath,
				modelId,
				slice: hasSlice ? { startSec, endSec } : null,
				languageCode: raw.language_code,
				speakers: uniqueSpeakers,
				segmentCount: segments.length,
				wordCount: shiftedWords.filter((w) => w.type === "word").length,
				savedSrtPath: savedSrtAbsolute,
				savedJsonPath: savedJsonAbsolute,
				geminiPolished,
				geminiPolishWarning,
			},
		};
	} catch (error) {
		if (isAbortError(error, signal)) {
			return { content: [{ type: "text" as const, text: "Execution aborted by user." }], isAborted: true };
		}
		return {
			content: [
				{
					type: "text" as const,
					text: `Error transcribing media: ${error instanceof Error ? error.message : String(error)}`,
				},
			],
			isError: true,
		};
	} finally {
		if (tempDir) {
			await rm(tempDir, { recursive: true, force: true }).catch(() => {});
		}
	}
}
