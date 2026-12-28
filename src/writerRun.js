// THROWAWAY: isolated Writer V4 creative test, two listings, one call each. Never merge or deploy.
// Prompts and property data are posted at runtime and are not in this repository.
const fs = require("fs");
const crypto = require("crypto");
const https = require("https");
const H = {"token": "4e33d9942988ce0af059e76c3b889f22144010830b88a3d17f5228881b220abf", "parts": ["10b6d47d7bb07dff406ec095dc1b90d2bc6235b1cdaa3f618e2a168a7828167d", "6b1d05a7f25dc8de177ba0088397b121699474ed28866a3128736a7b6649e272", "7c973240e09402aade9954c1563bd65703452292257635b0b6978012a546a1e0", "4ce93c87acd0c6e64b1a1c66f28f6dfaf7a905f488e01318094ce09bb0b65cd6"]};
const FILE = "/tmp/writer-v4-results.json";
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

async function start({ p1, p2, mg, bm }) {
  run.state = "running";
  run.errors = [];
  save();
  for (const [name, job] of [["mg", mg], ["bm", bm]]) {
    try {
      const content = job.images.flatMap((url, i) => [{ type: "text", text: `Image ${i + 1}:` }, { type: "image", source: { type: "url", url } }]).concat({ type: "text", text: p1 + p2 + "\n\n" + job.inputs });
      const out = await send({ model: "claude-sonnet-4-6", max_tokens: 13000, thinking: { type: "enabled", budget_tokens: 10000 }, messages: [{ role: "user", content }] });
      run.calls[run.calls.length - 1].listing = name;
      run.spent = (run.spent || 0) + out.input_tokens * 3e-6 + out.output_tokens * 15e-6;
    } catch (err) {
      run.errors.push(`${name}: ${err.message}`);
    }
    save();
  }
  run.state = "done";
  save();
}

module.exports = (app, express) => {
  const gate = (req, res, next) => (sha(req.params.k) === H.token ? next() : res.status(404).send("not found"));
  const parts = [];
  app.get("/:k/", gate, (req, res) => res.send('<!doctype html><title>Writer V4</title><form method="post" action="run"><label>Input <textarea name="input" rows="20" cols="100"></textarea></label><br><button>Send</button></form>'));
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
