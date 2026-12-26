// One Claude Messages call returning a JSON array. Images are given as local paths and
// shrunk to 1280 px before upload. Same model and transport as narrationGen.js.
const https = require("https");
const { execFileSync } = require("child_process");

const MODEL = "claude-sonnet-4-6";

function shrink(imagePath) {
  return execFileSync("ffmpeg", ["-v", "error", "-i", imagePath, "-vf", "scale='min(1280,iw)':-2", "-frames:v", "1", "-q:v", "4", "-f", "image2pipe", "-vcodec", "mjpeg", "-"], { maxBuffer: 16 * 1024 * 1024 });
}

function parseArray(text) {
  const start = text.indexOf("[");
  const end = text.lastIndexOf("]");
  if (start === -1 || end < start) throw new Error(`no JSON array in model answer: ${text.slice(0, 200)}`);
  return JSON.parse(text.slice(start, end + 1));
}

function askClaude({ system, content, apiKey, maxTokens, onUsage }) {
  const blocks = content.map((b) => (b.type === "image" && b.path
    ? { type: "image", source: { type: "base64", media_type: "image/jpeg", data: shrink(b.path).toString("base64") } }
    : b));
  const body = JSON.stringify({ model: MODEL, max_tokens: Math.min(maxTokens, 16000), system, messages: [{ role: "user", content: blocks }] });
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: "api.anthropic.com",
      path: "/v1/messages",
      method: "POST",
      headers: { "x-api-key": apiKey, "anthropic-version": "2023-06-01", "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
    }, (res) => {
      res.setEncoding("utf8");
      let data = "";
      res.on("data", (c) => (data += c));
      res.on("end", () => {
        try {
          const parsed = JSON.parse(data);
          if (onUsage && parsed.usage) onUsage({ model: MODEL, ...parsed.usage });
          const text = parsed.content && parsed.content.find((b) => b.type === "text");
          if (!text) return reject(new Error(`model call returned no text (status ${res.statusCode}): ${data.slice(0, 200)}`));
          if (parsed.stop_reason === "max_tokens") return reject(new Error("model answer was cut off at max_tokens"));
          resolve(parseArray(text.text));
        } catch (err) {
          reject(err);
        }
      });
    });
    req.setTimeout(180000, () => req.destroy(new Error("model call timed out")));
    req.on("error", reject);
    req.end(body);
  });
}

module.exports = { askClaude, parseArray };
