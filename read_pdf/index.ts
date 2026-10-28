import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { constants } from "node:fs";
import { access, readFile } from "node:fs/promises";
import { resolve } from "node:path";

export default function (pi: ExtensionAPI) {
	const { z } = pi.zod;

	pi.registerTool({
		name: "read_pdf",
		label: "read_pdf",
		description: "Read a PDF file and pass it directly as a document to the LLM. Useful for image-only PDFs or natively processing PDFs with Gemini.",
		parameters: z.object({
			path: z.string().describe("Path to the PDF file to read (relative or absolute)")
		}),

		async execute(toolCallId, params, signal, onUpdate, ctx) {
			if (signal?.aborted) {
				return {
					content: [{ type: "text", text: "Tool execution was aborted." }],
					isAborted: true,
				};
			}

			const { path } = params as { path: string };
			const absolutePath = resolve(ctx.cwd, path);

			ctx.ui.notify(`Reading PDF: ${path}`, "info");

			try {
				// Verify file exists and is readable
				await access(absolutePath, constants.R_OK);

				// Read PDF file as binary buffer
				const buffer = await readFile(absolutePath, { signal });

				return {
					content: [
						{ type: "text", text: `Read PDF file: [${path}]` },
						{
							type: "image",
							mimeType: "application/pdf",
							data: buffer.toString("base64"),
						},
					],
					details: { path },
				};
			} catch (error: unknown) {
				const errMessage = error instanceof Error ? error.message : String(error);
				return {
					content: [
						{ type: "text", text: `Error reading PDF file "${path}": ${errMessage}` },
					],
					isError: true,
				};
			}
		}
	});
}
