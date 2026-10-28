const { GoogleGenAI } = require("@google/genai");
const fs = require("node:fs");
const path = require("node:path");
const { homedir } = require("node:os");

async function main() {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    console.error("No GEMINI_API_KEY in environment!");
    process.exit(1);
  }

  const ai = new GoogleGenAI({ apiKey });
  const prompt = "A magnificent cyber-punk owl perched on a neon sign, glowing purple and teal, high-fidelity, highly detailed digital art, 4K resolution";

  console.log("Generating image with gemini-3.1-flash-image...");
  try {
    const interaction = await ai.interactions.create({
      model: "gemini-3.1-flash-image",
      input: prompt,
      response_format: {
        type: "image",
        aspect_ratio: "16:9",
        image_size: "4K"
      }
    });

    if (interaction.output_image && interaction.output_image.data) {
      const buffer = Buffer.from(interaction.output_image.data, "base64");
      
      const outputDir = path.join(homedir(), "Pictures", "omp-generated");
      fs.mkdirSync(outputDir, { recursive: true });
      const outputPath = path.join(outputDir, "owl.png");
      
      fs.writeFileSync(outputPath, buffer);
      console.log(`SUCCESS: Image saved to ${outputPath}`);
    } else {
      console.error("Error: No image returned.", interaction);
    }
  } catch (error) {
    console.error("FAILED:", error);
  }
}

main();