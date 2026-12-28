// THROWAWAY: isolated Writer V3 creative test, one call. Never merge or deploy.
// Prompts and property data are posted at runtime and are not in this repository.
const fs = require("fs");
const crypto = require("crypto");
const https = require("https");
const H = {"token": "dcc0d965748b4a4e0031d2263e0c005a37f8a4c81314be7d584ba9ef0807ef30", "parts": ["324196e88457c882a5d3cd97a4f3865a7cdd8656464930a95e93e09971006fd0", "00a66d2a277a4e9a65ffd05f762c9c3fc09ed8c06daff214b176222951f9685f", "11a09d82a0075afb7cd73a62bf82c979aab0e9bb73397d3588b64eb7c5a10a77", "5a1584c57ebe5cb4c0f9156a003288bd0a28fc216909ff1f27c5c83e4278af37", "2b13be06433e6802991792128c6ffeb02c75de7183dc7f6d2e1130894dff057b", "9f091f2326fa9a0ef8324695fd8a34a9d9b7228d6a2d0417720f6cdf24c73587"]};
const FILE = "/tmp/writer-v3.12-results.json";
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

async function start({ images, t1, t2, t3, t4, inputs }) {
  run.state = "running";
  save();
  try {
    const content = images.flatMap((url, i) => [{ type: "text", text: `Image ${i + 1}:` }, { type: "image", source: { type: "url", url } }]).concat({ type: "text", text: t1 + t2 + t3 + t4 + "\n\n" + inputs });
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
    const at = H.parts.indexOf(sha(raw));
    if (at < 0) return res.send(`rejected: does not match a prepared part (length ${raw.length})`);
    parts[at] = JSON.parse(raw);
    const have = parts.filter(Boolean).length;
    if (have === H.parts.length) start(Object.assign({}, ...parts));
    res.send(`accepted part ${at}; ${have} of ${H.parts.length}`);
  });
  app.get("/:k/report", gate, (req, res) => res.type("text/plain").send(JSON.stringify(run)));
};
