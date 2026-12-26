// Structured replies for the Writer experiment. Separate from cinematicClaude.js so the
// approved engine's Writer is untouched. No retry here: the caller allows exactly one.
const https = require("https");
const { execFileSync } = require("child_process");

const MODEL = "claude-sonnet-4-6";
const TOOL = "submit";

// First complete JSON array of objects (or object) in free text. Brackets inside strings,
// audio tags such as [pause] and words around the JSON are skipped.
function extractJson(text) {
  const s = String(text || "");
  for (let start = 0; start < s.length; start++) {
    if (s[start] !== "[" && s[start] !== "{") continue;
    let depth = 0, quoted = false;
    for (let i = start; i < s.length; i++) {
      const c = s[i];
      if (quoted) { if (c === "\\") i++; else if (c === '"') quoted = false; continue; }
      if (c === '"') quoted = true;
      else if (c === "[" || c === "{") depth++;
      else if (c === "]" || c === "}") {
        if (--depth) continue;
        try {
          const v = JSON.parse(s.slice(start, i + 1));
          const list = Array.isArray(v) ? v : [v];
          if (list.length && list.every((x) => x && typeof x === "object" && !Array.isArray(x))) return list;
        } catch (err) { /* not JSON, keep looking */ }
        break;
      }
    }
  }
  return null;
}

// A Messages API response to a list of rows. The forced tool call is read first; text is the fallback.
function readReply(response) {
  const blocks = (response && response.content) || [];
  const bad = (why) => Object.assign(new Error(why), { raw: JSON.stringify(blocks.length ? blocks : response).slice(0, 2000) });
  if (response && response.stop_reason === "max_tokens") throw bad("model answer was cut off at max_tokens");
  const tool = blocks.find((b) => b.type === "tool_use");
  const items = tool && tool.input && tool.input.items;
  if (Array.isArray(items)) return items;
  const rows = extractJson(typeof items === "string" ? items : blocks.filter((b) => b.type === "text").map((b) => b.text).join("\n"));
  if (rows) return rows;
  throw bad("no readable JSON in model answer");
}

function shrink(imagePath) {
  return execFileSync("ffmpeg", ["-v", "error", "-i", imagePath, "-vf", "scale='min(1280,iw)':-2", "-frames:v", "1", "-q:v", "4", "-f", "image2pipe", "-vcodec", "mjpeg", "-"], { maxBuffer: 16 * 1024 * 1024 });
}

function requestBody({ system, content, maxTokens }) {
  return {
    model: MODEL,
    max_tokens: Math.min(maxTokens, 16000),
    system,
    tools: [{ name: TOOL, description: "Return the answer.", input_schema: { type: "object", properties: { items: { type: "array", items: { type: "object" } } }, required: ["items"] } }],
    tool_choice: { type: "tool", name: TOOL },
    messages: [{ role: "user", content: content.map((b) => (b.type === "image" && b.path
      ? { type: "image", source: { type: "base64", media_type: "image/jpeg", data: shrink(b.path).toString("base64") } }
      : b)) }],
  };
}

function send(body, apiKey) {
  const data = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: "api.anthropic.com", path: "/v1/messages", method: "POST",
      headers: { "x-api-key": apiKey, "anthropic-version": "2023-06-01", "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) },
    }, (res) => {
      res.setEncoding("utf8");
      let text = "";
      res.on("data", (c) => (text += c));
      res.on("end", () => {
        try {
          const parsed = JSON.parse(text);
          if (parsed.type === "error") return reject(new Error(`model call failed (status ${res.statusCode}): ${text.slice(0, 200)}`));
          resolve(parsed);
        } catch (err) { reject(err); }
      });
    });
    req.setTimeout(180000, () => req.destroy(new Error("model call timed out")));
    req.on("error", reject);
    req.end(data);
  });
}

async function askStructured({ system, content, apiKey, maxTokens, onUsage, transport = send }) {
  const response = await transport(requestBody({ system, content, maxTokens }), apiKey);
  if (onUsage && response.usage) onUsage({ model: MODEL, ...response.usage });
  return readReply(response);
}

module.exports = { extractJson, readReply, requestBody, askStructured };
