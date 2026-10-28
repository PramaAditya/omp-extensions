import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { constants, existsSync, readFileSync, statSync } from "node:fs";
import { access, readFile } from "node:fs/promises";
import { basename, extname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";

const MIME_MAP: Record<string, string> = {
	".mp4": "video/mp4",
	".mov": "video/quicktime",
	".webm": "video/webm",
	".mkv": "video/x-matroska",
	".avi": "video/x-msvideo",
	".m4v": "video/mp4",
	".wmv": "video/x-ms-wmv",
	".flv": "video/x-flv",
	".3gp": "video/3gpp"
};

const INLINE_SIZE_LIMIT = 20 * 1024 * 1024; // 20 MB

export default function (pi: ExtensionAPI) {
	const { z } = pi.zod;

	pi.registerTool({
		name: "read_video",
		label: "read_video",
		description: "Analyze and describe any local video file (.mp4, .mov, .mkv, .webm, etc.) natively using Google Gemini 3.5 Flash Lite. Delivers an extremely granular, scene-by-scene visual and auditory description designed so that someone who is blind and deaf can fully understand everything occurring in the video through text alone.",
		parameters: z.object({
			path: z.string().describe("Path to the local video file (relative to workspace or absolute)"),
			prompt: z.string()
				.optional()
				.describe("Additional specific questions, instructions, or areas of focus (e.g. 'Fokus ke interaksi UI software', 'Identifikasi nomor plat mobil')"),
			detailLevel: z.enum(["exhaustive", "chronological", "dialogue_and_action"])
				.optional()
				.default("exhaustive")
				.describe("Level of detail: 'exhaustive' (ultra-detailed visual + audio + on-screen text), 'chronological' (step-by-step timestamped breakdown), or 'dialogue_and_action' (focused strictly on speech and actions).")
		}),

		async execute(toolCallId, params, signal, onUpdate, ctx) {
			const { path, prompt, detailLevel } = params as { path: string; prompt?: string; detailLevel: string };

			if (signal?.aborted) {
				return { content: [{ type: "text", text: "Execution aborted by user." }], isAborted: true };
			}

			// 1. Resolve Gemini API Key
			let apiKey = process.env.GEMINI_API_KEY;
			if (!apiKey) {
				const envCandidates = [
					join(homedir(), ".omp", "agent", ".env"),
					join(homedir(), ".pi", "agent", ".env"),
					join(homedir(), ".pi", "agent", "auth.json")
				];
				for (const cand of envCandidates) {
					try {
						if (existsSync(cand)) {
							const content = readFileSync(cand, "utf-8");
							if (cand.endsWith(".json")) {
								const parsed = JSON.parse(content);
								if (parsed?.google?.key) {
									apiKey = parsed.google.key;
									break;
								}
							} else {
								const match = content.match(/^GEMINI_API_KEY=(.+)$/m);
								if (match?.[1]) {
									apiKey = match[1].trim().replace(/^["']|["']$/g, "");
									break;
								}
							}
						}
					} catch {}
				}
			}

			if (!apiKey) {
				return {
					content: [
						{ type: "text", text: "Error: GEMINI_API_KEY is not set in environment or agent config." }
					],
					isError: true
				};
			}

			// 2. Validate file existence and determine mime type
			const absolutePath = resolve(ctx.cwd, path);
			try {
				await access(absolutePath, constants.R_OK);
			} catch {
				return {
					content: [
						{ type: "text", text: `Error: Video file not found or inaccessible at "${path}" (resolved: ${absolutePath}).` }
					],
					isError: true
				};
			}

			const ext = extname(absolutePath).toLowerCase();
			const mimeType = MIME_MAP[ext] || "video/mp4";
			const fileStats = statSync(absolutePath);
			const fileSizeMb = (fileStats.size / (1024 * 1024)).toFixed(2);
			const fileName = basename(absolutePath);

			if (ctx.hasUI) {
				ctx.ui.notify(`Processing native video with Gemini 3.5 Flash Lite: ${fileName} (${fileSizeMb} MB)`, "info");
			}

			onUpdate?.({
				content: [{
					type: "text",
					text: `🎬 Menyiapkan analisis video native: **${fileName}** (${fileSizeMb} MB)\nModel: Google Gemini 3.5 Flash Lite\nMode: Aksesibilitas Total (Deskripsi Detail Visual & Auditori)`
				}]
			});

			// 3. Build comprehensive accessibility prompt
			const systemDirective = `Anda adalah sistem deskripsi video multimodal dengan tingkat presisi tertinggi untuk aksesibilitas total (seakan-akan audiens Anda adalah orang yang tunanetra sekaligus tunarungu).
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

			let finalPrompt = `${systemDirective}\n\nDetail Level: ${detailLevel.toUpperCase()}`;
			if (prompt && prompt.trim()) {
				finalPrompt += `\n\nFokus Tambahan Pengguna:\n${prompt.trim()}`;
			}

			let uploadedFileResourceName: string | null = null;

			try {
				let videoPart: { inline_data?: { mime_type: string; data: string }; file_data?: { file_uri: string; mime_type: string } };

				if (fileStats.size <= INLINE_SIZE_LIMIT) {
					// Inline Base64 (Fast path for < 20MB)
					onUpdate?.({
						content: [{
							type: "text",
							text: `📤 Mengirim video (${fileSizeMb} MB) langsung ke Gemini 3.5 Flash Lite...`
						}]
					});
					const buffer = await readFile(absolutePath, { signal });
					videoPart = {
						inline_data: {
							mime_type: mimeType,
							data: buffer.toString("base64")
						}
					};
				} else {
					// Google Gemini Files API (Resumable upload for files > 20MB up to 2GB)
					onUpdate?.({
						content: [{
							type: "text",
							text: `📤 Mengunggah video besar (${fileSizeMb} MB) ke Google Gemini Files API...`
						}]
					});

					// Step A: Initiate resumable upload
					const startUploadRes = await fetch(`https://generativelanguage.googleapis.com/upload/v1beta/files?key=${apiKey}`, {
						method: "POST",
						headers: {
							"X-Goog-Upload-Protocol": "resumable",
							"X-Goog-Upload-Command": "start",
							"X-Goog-Upload-Header-Content-Length": String(fileStats.size),
							"X-Goog-Upload-Header-Content-Type": mimeType,
							"Content-Type": "application/json"
						},
						signal,
						body: JSON.stringify({
							file: { display_name: fileName }
						})
					});

					if (!startUploadRes.ok) {
						const errText = await startUploadRes.text();
						throw new Error(`Failed to initiate Gemini file upload (${startUploadRes.status}): ${errText}`);
					}

					const uploadUrl = startUploadRes.headers.get("x-goog-upload-url");
					if (!uploadUrl) {
						throw new Error("Gemini did not provide a resumable upload URL.");
					}

					// Step B: Upload file binary stream / buffer
					const fileBuffer = await readFile(absolutePath, { signal });
					const uploadRes = await fetch(uploadUrl, {
						method: "PUT",
						headers: {
							"Content-Length": String(fileStats.size),
							"X-Goog-Upload-Offset": "0",
							"X-Goog-Upload-Command": "upload, finalize"
						},
						signal,
						body: fileBuffer
					});

					if (!uploadRes.ok) {
						const errText = await uploadRes.text();
						throw new Error(`Failed to upload file content to Gemini (${uploadRes.status}): ${errText}`);
					}

					const uploadData = await uploadRes.json();
					uploadedFileResourceName = uploadData.file?.name;
					let fileState = uploadData.file?.state;
					const fileUri = uploadData.file?.uri;

					// Step C: Poll until file state is ACTIVE
					let attempts = 0;
					while (fileState === "PROCESSING" && attempts < 60) {
						if (signal?.aborted) throw new Error("Processing aborted by user.");
						onUpdate?.({
							content: [{
								type: "text",
								text: `⏳ Google Gemini sedang memproses video (${fileName})... Menunggu status ACTIVE.`
							}]
						});
						await sleep(3000);
						attempts++;

						const pollRes = await fetch(`https://generativelanguage.googleapis.com/v1beta/${uploadedFileResourceName}?key=${apiKey}`, { signal });
						if (pollRes.ok) {
							const pollData = await pollRes.json();
							fileState = pollData.state;
						}
					}

					if (fileState !== "ACTIVE") {
						throw new Error(`Gemini video processing did not reach ACTIVE state (current: ${fileState}).`);
					}

					videoPart = {
						file_data: {
							file_uri: fileUri,
							mime_type: mimeType
						}
					};
				}

				// Generate Content with Gemini 3.5 Flash Lite
				onUpdate?.({
					content: [{
						type: "text",
						text: `🧠 Gemini 3.5 Flash Lite sedang menganalisis seluruh visual & audio video...`
					}]
				});

				const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${apiKey}`;
				const response = await fetch(geminiUrl, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					signal,
					body: JSON.stringify({
						contents: [
							{
								parts: [
									{ text: finalPrompt },
									videoPart
								]
							}
						]
					})
				});

				if (!response.ok) {
					const errorText = await response.text();
					throw new Error(`Gemini API error (${response.status}): ${errorText}`);
				}

				const responseData = await response.json();
				const textResult = responseData.candidates?.[0]?.content?.parts?.[0]?.text;

				if (!textResult) {
					throw new Error("Gemini returned an empty analysis result.");
				}

				return {
					content: [
						{
							type: "text",
							text: `### 🎬 Analisis Video Lengkap: [${fileName}]\n**Model:** Google Gemini 3.5 Flash Lite | **Ukuran:** ${fileSizeMb} MB | **Mime:** ${mimeType}\n\n${textResult}`
						}
					],
					details: {
						path: absolutePath,
						fileName,
						fileSizeMb,
						model: "gemini-3.5-flash-lite",
						detailLevel
					}
				};
			} catch (error: unknown) {
				const errMessage = error instanceof Error ? error.message : String(error);
				return {
					content: [
						{
							type: "text",
							text: `Gagal menganalisis video dengan Gemini 3.5 Flash Lite:\n${errMessage}`
						}
					],
					isError: true
				};
			} finally {
				// Cleanup temporary file in Gemini Files API if one was uploaded
				if (uploadedFileResourceName) {
					try {
						await fetch(`https://generativelanguage.googleapis.com/v1beta/${uploadedFileResourceName}?key=${apiKey}`, {
							method: "DELETE"
						});
					} catch {}
				}
			}
		}
	});
}
