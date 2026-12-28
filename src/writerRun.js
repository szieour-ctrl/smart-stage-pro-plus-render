// THROWAWAY: isolated Writer V3 creative test, one call. Never merge or deploy.
// Prompts and property data are posted at runtime and are not in this repository.
const fs = require("fs");
const crypto = require("crypto");
const https = require("https");
const H = {"token": "8502b5ecc9d3554901907ac7cd6355fd6e1e2a43f3ec1b42c7802459fed05d65", "parts": ["324196e88457c882a5d3cd97a4f3865a7cdd8656464930a95e93e09971006fd0", "9721d551767761349791b0e537fe4c2047f35a52bae7b05b6d243c1be08f4788", "24bfb4d86cf95d6d2b39e82c6a2a955539c6e9f6f48baf5d214a304a61aa05eb"]};
const FILE = "/tmp/writer-v3.8-results.json";
const sha = (t) => crypto.createHash("sha256").update(t).digest("hex");

let run = fs.existsSync(FILE) ? JSON.parse(fs.readFileSync(FILE, "utf8")) : { state: "waiting", calls: [] };
const save = () => fs.writeFileSync(FILE, JSON.stringify(run));

function send(body) {
  const data = JSON.stringify(body);
  const started = Date.now();
  const record = { request: { model: body.model, max_tokens: body.max_tokens, content_sha256: sha(JSON.stringify(body.messages[0].content)) } };
  run.calls.push(record);
  save();
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: "api.anthropic.com", path: "/v1/messages", method: "POST",
      headers: { "x-api-key": process.env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) },
    }, (res) => {
      res.setEncoding("utf8");
      let text = "";
      res.on("data", (c) => (text += c));
      res.on("end", () => {
        try {
          if (res.statusCode !== 200) throw new Error(`status ${res.statusCode}: ${text.slice(0, 300)}`);
          const reply = JSON.parse(text);
          const out = { text: reply.content.filter((b) => b.type === "text").map((b) => b.text).join(""), input_tokens: reply.usage.input_tokens, output_tokens: reply.usage.output_tokens, stop_reason: reply.stop_reason, thinking: reply.content.filter((b) => b.type === "thinking").map((b) => b.thinking).join(""), id: reply.id, ms: Date.now() - started };
          Object.assign(record, out);
          save();
          resolve(out);
        } catch (err) {
          record.error = err.message;
          save();
          reject(err);
        }
      });
    });
    req.on("error", reject);
    req.setTimeout(600000, () => req.destroy(new Error("model call timed out")));
    req.end(data);
  });
}

async function start({ images, a, b, inputs }) {
  run.state = "running";
  save();
  try {
    const content = images.flatMap((url, i) => [{ type: "text", text: `Image ${i + 1}:` }, { type: "image", source: { type: "url", url } }]).concat({ type: "text", text: a + b + "\n\n" + inputs });
    const out = await send({ model: "claude-sonnet-4-6", max_tokens: 13000, thinking: { type: "enabled", budget_tokens: 10000 }, messages: [{ role: "user", content }] });
    run.spent = out.input_tokens * 3e-6 + out.output_tokens * 15e-6;
    run.errors = [];
  } catch (err) {
    run.errors = [err.message];
  }
  run.state = "done";
  save();
}

module.exports = (app, express) => {
  const gate = (req, res, next) => (sha(req.params.k) === H.token ? next() : res.status(404).send("not found"));
  const parts = [];
  app.get("/:k/", gate, (req, res) => res.send('<!doctype html><title>Writer V3.1</title><form method="post" action="run"><label>Input <textarea name="input" rows="20" cols="100"></textarea></label><br><button>Send</button></form>'));
  app.post("/:k/run", gate, express.urlencoded({ extended: false, limit: "200kb" }), (req, res) => {
    if (run.state !== "waiting") return res.send("already started");
    const raw = String(req.body.input || "").trim();
    // Parts 0-2 (images, prompt) must match their hashes; the property inputs may change without a rebuild.
    let at = H.parts.indexOf(sha(raw)), value = null;
    try { value = JSON.parse(raw); } catch (e) { return res.send(`rejected: not JSON (length ${raw.length})`); }
    if (at < 0 && typeof value.inputs === "string" && Object.keys(value).length === 1) at = H.parts.length;
    if (at < 0) return res.send(`rejected: does not match a prepared part (length ${raw.length})`);
    parts[at] = value;
    const have = parts.filter(Boolean).length;
    if (have === H.parts.length + 1) start(Object.assign({}, ...parts));
    res.send(`accepted part ${at}; ${have} of ${H.parts.length + 1}`);
  });
  app.get("/:k/report", gate, (req, res) => res.type("text/plain").send(JSON.stringify(run)));
};
