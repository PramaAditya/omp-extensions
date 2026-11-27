import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { Model } from "@oh-my-pi/pi-ai";
import { constants, existsSync, readFileSync, statSync } from "node:fs";
import { access, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, extname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

export type MediaKind = "audio" | "video";
type MediaModel = Model;
type MediaUpdate = (result: { content: Array<{ type: "text"; text: string }> }) => void;

const INLINE_SIZE_LIMIT = 20 * 1024 * 1024;
const GOOGLE_API_ROOT = "https://generativelanguage.googleapis.com";

const MIME_MAP: Record<MediaKind, Record<string, string>> = {
	audio: {
		".aac": "audio/aac",
		".aif": "audio/aiff",
		".aiff": "audio/aiff",
		".flac": "audio/flac",
		".m4a": "audio/mp4",
		".mp3": "audio/mpeg",
		".ogg": "audio/ogg",
		".opus": "audio/opus",
		".wav": "audio/wav",
	},
	video: {
		".3gp": "video/3gpp",
		".avi": "video/x-msvideo",
		".flv": "video/x-flv",
		".m4v": "video/mp4",
		".mkv": "video/x-matroska",
		".mov": "video/quicktime",
		".mp4": "video/mp4",
		".webm": "video/webm",
		".wmv": "video/x-ms-wmv",
	},
};

const VIDEO_DIRECTIVE = `Anda adalah sistem deskripsi video multimodal dengan tingkat presisi tertinggi untuk aksesibilitas total (seakan-akan audiens Anda adalah orang yang tunanetra sekaligus tunarungu).
Audiens TIDAK BISA MELIHAT layar dan TIDAK BISA MENDENGAR audio sama sekali. Deskripsi teks Anda adalah SATU-SATUNYA cara mereka mengerti isi video secara utuh.

Jelaskan video ini dengan detail luar biasa dalam Bahasa Indonesia yang runut, akurat, dan kaya konteks:

1. Struktur Kronologis & Timestamp ([MM:SS]):
   - Berikan deskripsi segmen demi segmen secara berurutan sesuai timeline video.
   - Cantumkan timestamp awal dan akhir pada setiap momen atau transisi adegan penting.

2. Dimensi Visual (Pengganti Penglihatan):
   - Latar & Suasana: setting tempat, kondisi pencahayaan, palet warna dominan, serta teknik pergerakan kamera (pan, tilt, zoom, static, shaky-cam, cut).
   - Subjek & Karakter: penampilan fisik, busana/pakaian, ekspresi wajah, mikro-ekspresi, arah lirikan mata, gestur tangan, bahasa tubuh, dan postur.
   - Teks Pada Layar (On-screen text / UI): transkripsikan SETIAP teks yang muncul di layar (subtitle, judul, grafik, watermark, UI interface, chat, banner, nama produk) persis seperti yang tertulis.
   - Aksi & Interaksi: jelaskan setiap gerakan secara konkret (misal: "tangan kanannya meraih cangkir kopi putih, meniup permukaannya dua kali, lalu meminumnya perlahan").

3. Dimensi Auditori (Pengganti Pendengaran):
   - Transkripsi Dialog & Ucapan: tuliskan setiap kata yang diucapkan (verbatim) beserta identitas pembicara, intonasi/nada suara (berbisik, lantang, sarkastik, terbata-bata), tawa, desah napas, atau jeda ragu.
   - Efek Suara (Sound Effects & Foley): deskripsikan suara lingkungan, ketukan, gemerisik baju, derit pintu, deru mesin, langkah kaki, denting kaca, dll.
   - Musik Latar (BGM/Score): jenis musik/genre, tempo, instrumen utama yang menonjol, serta kapan volume musik naik, turun, atau mendadak berhenti.

4. Makna, Pesan, & Emosi:
   - Rangkum nuansa emosional, tensi cerita, serta tujuan atau pesan inti yang disampaikan oleh video tersebut.`;

const AUDIO_DIRECTIVE = `Anda adalah sistem deskripsi dan transkripsi audio multimodal dengan presisi tinggi untuk aksesibilitas total.
Audiens TIDAK BISA MENDENGAR audio sama sekali. Deskripsi teks Anda adalah SATU-SATUNYA cara mereka memahami seluruh isi audio.

Berikan hasil dalam Bahasa Indonesia yang runut dan akurat:

1. Struktur & Timestamp ([MM:SS]):
   - Petakan segmen pembicaraan, perubahan pembicara, efek suara, musik, dan jeda penting secara kronologis.

2. Ucapan & Dialog:
   - Transkripsikan seluruh ucapan secara verbatim dalam bahasa aslinya.
   - Bedakan pembicara berdasarkan bukti audio; gunakan label netral seperti Speaker 1 dan Speaker 2, jangan menebak identitas.
   - Jelaskan bahasa, intonasi, emosi, tempo, dan keraguan yang terdengar.

3. Suara Non-Ucapan:
   - Deskripsikan musik, instrumen, genre, tempo, efek suara, ambience, dan suara lingkungan penting.
   - Jangan mengarang suara atau informasi yang tidak terdengar.

4. Ringkasan & Makna:
   - Akhiri dengan ringkasan singkat mengenai tujuan, konteks, dan nuansa emosional audio.`;

export function mediaKindFromPath(path: string): MediaKind | undefined {
	const extension = extname(path).toLowerCase();
	if (MIME_MAP.audio[extension]) return "audio";
	if (MIME_MAP.video[extension]) return "video";
	return undefined;
}

function resolveApiKey(): string | undefined {
	if (process.env.GEMINI_API_KEY) return process.env.GEMINI_API_KEY;
	const candidates = [
		join(homedir(), ".omp", "agent", ".env"),
		join(homedir(), ".pi", "agent", ".env"),
		join(homedir(), ".pi", "agent", "auth.json"),
	];
	for (const candidate of candidates) {
		try {
			if (!existsSync(candidate)) continue;
			const content = readFileSync(candidate, "utf-8");
			if (candidate.endsWith(".json")) {
				const parsed = JSON.parse(content);
				if (parsed?.google?.key) return parsed.google.key;
			} else {
				const match = content.match(/^GEMINI_API_KEY=(.+)$/m);
				if (match?.[1]) return match[1].trim().replace(/^["']|["']$/g, "");
			}
		} catch {}
	}
	return undefined;
}

function candidateModels(ctx: ExtensionContext, kind: MediaKind): MediaModel[] {
	const models: MediaModel[] = [];
	const seen = new Set<string>();
	for (const role of [kind, "vision"]) {
		let model: MediaModel | undefined;
		try {
			model = ctx.models.resolve(`@${role}`);
		} catch {}
		if (!model || model.provider !== "google") continue;
		const key = `${model.provider}/${model.id}`;
		if (!seen.has(key)) {
			seen.add(key);
			models.push(model);
		}
	}
	return models;
}

function googleHeaders(apiKey: string): Record<string, string> {
	return { "x-goog-api-key": apiKey, "Content-Type": "application/json" };
}

async function generateWithModel(options: {
	model: MediaModel;
	apiKey: string;
	absolutePath: string;
	mimeType: string;
	prompt: string;
	kind: MediaKind;
	signal?: AbortSignal;
	onUpdate?: MediaUpdate;
}): Promise<string> {
	const { model, apiKey, absolutePath, mimeType, prompt, kind, signal, onUpdate } = options;
	const fileName = basename(absolutePath);
	const fileStats = statSync(absolutePath);
	const fileSizeMb = (fileStats.size / (1024 * 1024)).toFixed(2);
	let uploadedFileResourceName: string | null = null;

	onUpdate?.({
		content: [{ type: "text", text: `🧠 ${model.id} sedang menganalisis ${kind} ${fileName} (${fileSizeMb} MB)...` }],
	});

	try {
		let mediaPart: { inline_data?: { mime_type: string; data: string }; file_data?: { file_uri: string; mime_type: string } };
		if (fileStats.size <= INLINE_SIZE_LIMIT) {
			const buffer = await readFile(absolutePath, { signal });
			mediaPart = { inline_data: { mime_type: mimeType, data: buffer.toString("base64") } };
		} else {
			const startUploadRes = await fetch(`${GOOGLE_API_ROOT}/upload/v1beta/files`, {
				method: "POST",
				headers: {
					...googleHeaders(apiKey),
					"X-Goog-Upload-Protocol": "resumable",
					"X-Goog-Upload-Command": "start",
					"X-Goog-Upload-Header-Content-Length": String(fileStats.size),
					"X-Goog-Upload-Header-Content-Type": mimeType,
				},
				signal,
				body: JSON.stringify({ file: { display_name: fileName } }),
			});
			if (!startUploadRes.ok) throw new Error(`Failed to initiate Gemini file upload (${startUploadRes.status}): ${await startUploadRes.text()}`);

			const uploadUrl = startUploadRes.headers.get("x-goog-upload-url");
			if (!uploadUrl) throw new Error("Gemini did not provide a resumable upload URL.");

			const fileBuffer = await readFile(absolutePath, { signal });
			const uploadRes = await fetch(uploadUrl, {
				method: "PUT",
				headers: {
					"Content-Length": String(fileStats.size),
					"X-Goog-Upload-Offset": "0",
					"X-Goog-Upload-Command": "upload, finalize",
				},
				signal,
				body: fileBuffer,
			});
			if (!uploadRes.ok) throw new Error(`Failed to upload file content to Gemini (${uploadRes.status}): ${await uploadRes.text()}`);

			const uploadData = await uploadRes.json();
			uploadedFileResourceName = uploadData.file?.name;
			let fileState = uploadData.file?.state;
			const fileUri = uploadData.file?.uri;
			let attempts = 0;
			while (fileState === "PROCESSING" && attempts < 60) {
				if (signal?.aborted) throw new Error("Processing aborted by user.");
				await sleep(3000);
				attempts++;
				const pollRes = await fetch(`${GOOGLE_API_ROOT}/v1beta/${uploadedFileResourceName}`, {
					headers: googleHeaders(apiKey),
					signal,
				});
				if (pollRes.ok) fileState = (await pollRes.json()).state;
			}
			if (fileState !== "ACTIVE") throw new Error(`Gemini media processing did not reach ACTIVE state (current: ${fileState}).`);
			mediaPart = { file_data: { file_uri: fileUri, mime_type: mimeType } };
		}

		const response = await fetch(`${GOOGLE_API_ROOT}/v1beta/models/${encodeURIComponent(model.id)}:generateContent`, {
			method: "POST",
			headers: googleHeaders(apiKey),
			signal,
			body: JSON.stringify({ contents: [{ parts: [{ text: prompt }, mediaPart] }] }),
		});
		if (!response.ok) throw new Error(`Gemini API error (${response.status}): ${await response.text()}`);

		const responseData = await response.json();
		const textResult = responseData.candidates?.[0]?.content?.parts
			?.filter((part: { text?: string }) => typeof part.text === "string")
			.map((part: { text: string }) => part.text)
			.join("\n");
		if (!textResult) throw new Error("Gemini returned an empty analysis result.");
		return textResult;
	} finally {
		if (uploadedFileResourceName) {
			try {
				await fetch(`${GOOGLE_API_ROOT}/v1beta/${uploadedFileResourceName}`, {
					method: "DELETE",
					headers: googleHeaders(apiKey),
				});
			} catch {}
		}
	}
}

export async function executeMediaAnalysis(options: {
	kind: MediaKind;
	path: string;
	prompt?: string;
	detailLevel: string;
	ctx: ExtensionContext;
	signal?: AbortSignal;
	onUpdate?: MediaUpdate;
}) {
	const { kind, path, prompt, detailLevel, ctx, signal, onUpdate } = options;
	if (signal?.aborted) return { content: [{ type: "text" as const, text: "Execution aborted by user." }], isAborted: true };

	const absolutePath = resolve(ctx.cwd, path);
	try {
		await access(absolutePath, constants.R_OK);
	} catch {
		return { content: [{ type: "text" as const, text: `Error: ${kind} file not found or inaccessible at "${path}" (resolved: ${absolutePath}).` }], isError: true };
	}

	const apiKey = resolveApiKey();
	if (!apiKey) return { content: [{ type: "text" as const, text: "Error: GEMINI_API_KEY is not set in environment or agent config." }], isError: true };

	const models = candidateModels(ctx, kind);
	if (models.length === 0) {
		return {
			content: [{ type: "text" as const, text: `Error: no Google model could be resolved from @${kind} or @vision. Set modelRoles.${kind} and modelRoles.vision in config.yml.` }],
			isError: true,
		};
	}

	const extension = extname(absolutePath).toLowerCase();
	const mimeType = MIME_MAP[kind][extension] || (kind === "audio" ? "audio/mpeg" : "video/mp4");
	const fileStats = statSync(absolutePath);
	const fileSizeMb = (fileStats.size / (1024 * 1024)).toFixed(2);
	const fileName = basename(absolutePath);
	const directive = kind === "audio" ? AUDIO_DIRECTIVE : VIDEO_DIRECTIVE;
	const finalPrompt = `${directive}\n\nDetail Level: ${detailLevel.toUpperCase()}${prompt?.trim() ? `\n\nFokus Tambahan Pengguna:\n${prompt.trim()}` : ""}`;
	const errors: string[] = [];

	for (const model of models) {
		try {
			const textResult = await generateWithModel({ model, apiKey, absolutePath, mimeType, prompt: finalPrompt, kind, signal, onUpdate });
			return {
				content: [{
					type: "text" as const,
					text: `### ${kind === "audio" ? "🎧 Analisis Audio" : "🎬 Analisis Video"} Lengkap: [${fileName}]\n**Model:** ${model.id} | **Ukuran:** ${fileSizeMb} MB | **Mime:** ${mimeType}\n\n${textResult}`,
				}],
				details: { path: absolutePath, fileName, fileSizeMb, model: model.id, detailLevel, kind },
			};
		} catch (error) {
			if (signal?.aborted || (error instanceof Error && error.name === "AbortError")) {
				return { content: [{ type: "text" as const, text: "Execution aborted by user." }], isAborted: true };
			}
			errors.push(`${model.id}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	return {
		content: [{ type: "text" as const, text: `Gagal menganalisis ${kind} dengan seluruh kandidat model:\n${errors.join("\n\n")}` }],
		isError: true,
	};
}
