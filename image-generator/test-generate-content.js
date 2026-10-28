const apiKey = process.env.GEMINI_API_KEY;
if (!apiKey) {
  console.error("No API key!");
  process.exit(1);
}

const dummyPngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

const body = {
  contents: [
    {
      parts: [
        { text: "A scenic watercolor of a lone pine tree on a cliff overlooking a calm lake during sunrise, using the structure of the attached image." },
        {
          inline_data: {
            mime_type: "image/png",
            data: dummyPngBase64
          }
        }
      ]
    }
  ],
  generationConfig: {
    responseModalities: ["IMAGE"],
    responseFormat: {
      type: "image",
      aspectRatio: "1:1",
      imageSize: "1K"
    }
  }
};

async function main() {
  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-image:generateContent?key=${apiKey}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json"
    },
    body: JSON.stringify(body)
  });

  console.log("Status:", res.status);
  const data = await res.json();
  if (res.ok) {
    console.log("Success!");
    const part = data.candidates?.[0]?.content?.parts?.[0];
    if (part && part.inlineData) {
      console.log("Image Data Length:", part.inlineData.data.length);
      console.log("MimeType:", part.inlineData.mimeType);
    } else {
      console.log("No inlineData in response part:", JSON.stringify(data, null, 2));
    }
  } else {
    console.log("Error:", JSON.stringify(data, null, 2));
  }
}

main();