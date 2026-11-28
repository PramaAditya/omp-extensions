import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import * as fs from "node:fs";
import * as path from "node:path";
import { homedir } from "node:os";

function getApiKey(): string | undefined {
  if (process.env.GEMINI_API_KEY) {
    return process.env.GEMINI_API_KEY;
  }
  try {
    const authPath = path.join(homedir(), ".pi", "agent", "auth.json");
    if (fs.existsSync(authPath)) {
      const auth = JSON.parse(fs.readFileSync(authPath, "utf-8")) as {
        google?: { key?: string };
      };
      return auth?.google?.key;
    }
  } catch (e) {
    // ignore errors reading key
  }
  return undefined;
}

function getMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case ".png": return "image/png";
    case ".jpg":
    case ".jpeg": return "image/jpeg";
    case ".webp": return "image/webp";
    case ".heic": return "image/heic";
    case ".heif": return "image/heif";
    default: return "image/png";
  }
}

interface GeminiImagePart {
  type?: string;
  mime_type?: string;
  data?: string;
}

interface GeminiStep {
  type?: string;
  content?: GeminiImagePart[];
}

interface GeminiInteractionsResponse {
  steps?: GeminiStep[];
}

export default function imageGeneratorExtension(pi: ExtensionAPI) {
  const { z } = pi.zod;

  pi.registerTool({
    name: "image_generation",
    label: "Image Generation",
    description: "Generate images using gemini-3.1-flash-image with optional web grounding search.",
    parameters: z.object({
      prompt: z.string().describe("The text description of the image to generate."),
      aspectRatio: z.enum(["1:1", "3:4", "4:3", "4:5", "5:4", "2:3", "3:2", "9:16", "16:9", "1:4", "4:1", "1:8", "8:1"])
        .optional()
        .default("1:1")
        .describe("Aspect ratio of the generated image (default: 1:1)"),
      imageSize: z.enum(["512", "0.5K", "1K", "2K", "4K"])
        .optional()
        .default("1K")
        .describe("Output resolution/size (default: 1K)"),
      enableSearch: z.boolean()
        .optional()
        .default(false)
        .describe("Enable Google Search grounding to inform generation with real-time web data (default: false)"),
      outputPath: z.string()
        .optional()
        .describe("The output path where the generated image should be saved. Can be relative to where the tool is called or an absolute path (including '~' for home directory). If targeting a directory, a timestamped name is automatically generated."),
      referenceImages: z.array(z.string())
        .optional()
        .describe("Optional local file paths or URLs to images that should be used as input references for style/structure/editing."),
    }),
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      if (signal?.aborted) {
        return { content: [{ type: "text" as const, text: "Cancelled" }], isAborted: true };
      }

      const apiKey = getApiKey();
      if (!apiKey) {
        throw new Error("GEMINI_API_KEY is not defined or found in ~/.pi/agent/auth.json");
      }

      const { prompt, aspectRatio = "1:1", imageSize = "1K", enableSearch = false, outputPath, referenceImages } = params;

      if (ctx.hasUI) {
        ctx.ui.notify(`Generating image: "${prompt}"...`, "info");
      }

      onUpdate?.({ content: [{ type: "text" as const, text: "Connecting to Gemini via REST API..." }] });

      const tools = enableSearch ? [{ type: "google_search" }] : undefined;

      let inputVal: string | object[] = prompt;

      if (referenceImages && referenceImages.length > 0) {
        const inputSteps: object[] = [
          {
            type: "text",
            text: prompt,
          }
        ];

        for (const imgPath of referenceImages) {
          let resolvedImgPath = imgPath;
          if (imgPath.startsWith("~")) {
            resolvedImgPath = path.join(homedir(), imgPath.slice(1));
          } else if (!path.isAbsolute(imgPath)) {
            resolvedImgPath = path.resolve(ctx.cwd || process.cwd(), imgPath);
          }

          if (fs.existsSync(resolvedImgPath)) {
            const fileData = fs.readFileSync(resolvedImgPath);
            const base64Data = fileData.toString("base64");
            const mimeType = getMimeType(resolvedImgPath);

            inputSteps.push({
              type: "image",
              mime_type: mimeType,
              data: base64Data,
            });
          } else {
            throw new Error(`Reference image not found at path: ${resolvedImgPath}`);
          }
        }

        inputVal = inputSteps;
      }

      let model = "gemini-3.1-flash-image";
      try {
        const resolved = ctx.models.resolve("@image");
        if (resolved?.provider === "google") model = resolved.id;
      } catch {
        // Keep the default when no image role is configured.
      }

      const body = {
        model,
        input: inputVal,
        tools,
        response_format: {
          type: "image",
          aspect_ratio: aspectRatio,
          image_size: imageSize === "0.5K" ? "512" : imageSize,
        },
      };

      let res: Response;
      try {
        res = await fetch("https://generativelanguage.googleapis.com/v1beta/interactions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": apiKey,
          },
          body: JSON.stringify(body),
          signal,
        });
      } catch (error) {
        if (signal?.aborted) return { content: [{ type: "text" as const, text: "Cancelled" }], isAborted: true };
        throw error;
      }

      if (!res.ok) {
        const errorText = await res.text();
        throw new Error(`Gemini API image generation failed: ${res.status} ${res.statusText} - ${errorText}`);
      }

      const data = (await res.json()) as GeminiInteractionsResponse;
      if (signal?.aborted) return { content: [{ type: "text" as const, text: "Cancelled" }], isAborted: true };

      let outputImageData: string | undefined;
      let outputMimeType = "image/png";

      if (data.steps && Array.isArray(data.steps)) {
        for (const step of data.steps) {
          if (step.type === "model_output" && step.content && Array.isArray(step.content)) {
            for (const item of step.content) {
              if (item.type === "image" && item.data) {
                outputImageData = item.data;
                outputMimeType = item.mime_type || "image/jpeg";
                break;
              }
            }
          }
          if (outputImageData) break;
        }
      }

      if (!outputImageData) {
        throw new Error("No image data returned from Gemini API interactions response steps.");
      }

      const buffer = Buffer.from(outputImageData, "base64");
      
      let finalPath = "";
      if (outputPath) {
        let expandedPath = outputPath;
        if (outputPath.startsWith("~")) {
          expandedPath = path.join(homedir(), outputPath.slice(1));
        }

        const resolvedPath = path.isAbsolute(expandedPath)
          ? expandedPath
          : path.resolve(ctx.cwd || process.cwd(), expandedPath);

        const isDir = outputPath.endsWith("/") || outputPath.endsWith("\\") || (fs.existsSync(resolvedPath) && fs.statSync(resolvedPath).isDirectory());

        if (isDir) {
          fs.mkdirSync(resolvedPath, { recursive: true });
          const filename = `gen-${Date.now()}-${Math.floor(Math.random() * 1000)}.png`;
          finalPath = path.join(resolvedPath, filename);
        } else {
          const parentDir = path.dirname(resolvedPath);
          fs.mkdirSync(parentDir, { recursive: true });
          finalPath = resolvedPath.toLowerCase().endsWith(".png") ? resolvedPath : resolvedPath + ".png";
        }
      } else {
        const outputDir = path.join(homedir(), "Pictures", "omp-generated");
        fs.mkdirSync(outputDir, { recursive: true });
        const filename = `gen-${Date.now()}-${Math.floor(Math.random() * 1000)}.png`;
        finalPath = path.join(outputDir, filename);
      }

      fs.writeFileSync(finalPath, buffer);

      if (ctx.hasUI) {
        ctx.ui.notify(`Successfully generated image and saved to ${finalPath}`, "info");
      }

      return {
        content: [
          {
            type: "text" as const,
            text: `Successfully generated image and saved to:\n\`${finalPath}\`\n\nAspect Ratio: ${aspectRatio}\nResolution/Size: ${imageSize}\nSearch Grounding Enabled: ${enableSearch}`,
          },
        ],
        details: {
          outputPath: finalPath,
          aspectRatio,
          imageSize,
          enableSearch,
        },
      };
    },
  });
}