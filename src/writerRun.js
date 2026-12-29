// THROWAWAY: isolated Writer V5.1 creative test, two listings, one call each. Never merge or deploy.
// Prompts and property data are posted at runtime and are not in this repository.
const fs = require("fs");
const crypto = require("crypto");
const https = require("https");
const H = {"token": "1738b73d484c07b417edec29750bfea4a612f3d74d0f6c51037ce8911af341f0", "parts": ["f3e20b80e1a11e3b461efc9cb7750a4ab50544ac4929a59836731ff5447ba07a", "74705ba7b69a94b79dbe9f79c339ce74c77b0b60caca14121ebd0e2ed8a5916c", "a940a28fc314b40aa20f3628831fc66692dcfe2cca1e20fd65864cab7e16d6de", "c37f9f98ab43ed46bd9658f16574af631ef7fa86a967e98b57d4132530864b09"]};
const FILE = "/tmp/writer-v51-results.json";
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

const norm = (s) => s.replace(/\r\n/g, "\n").split("\n").map((l) => l.replace(/\s+$/, "")).join("\n").trim();

async function start([p1, p2, mg, bm]) {
  run.state = "running";
  run.errors = [];
  save();
  for (const [name, job] of [["mg", mg], ["bm", bm]]) {
    try {
      const [head, ...rest] = job.split("\n");
      const [base, slug, ...files] = head.split(" ");
      const content = files.flatMap((f, i) => [{ type: "text", text: `Image ${i + 1}:` }, { type: "image", source: { type: "url", url: `${base}${slug}/${f}.jpg` } }]).concat({ type: "text", text: p1 + "\n\n" + p2 + "\n\n" + rest.join("\n").trim() });
      const out = await send({ model: "claude-sonnet-4-6", max_tokens: 16000, thinking: { type: "enabled", budget_tokens: 10000 }, messages: [{ role: "user", content }] });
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
  app.get("/:k/", gate, (req, res) => res.send('<!doctype html><title>Writer V5.1</title><form method="post" action="run"><label>Input <textarea name="input" rows="20" cols="100"></textarea></label><br><button>Send</button></form>'));
  app.post("/:k/run", gate, express.urlencoded({ extended: false, limit: "200kb" }), (req, res) => {
    if (run.state !== "waiting") return res.send("already started");
    const raw = norm(String(req.body.input || ""));
    const at = H.parts.indexOf(sha(raw));
    if (at < 0) return res.send(`rejected: does not match a prepared part (length ${raw.length})`);
    parts[at] = raw;
    const have = parts.filter(Boolean).length;
    if (have === H.parts.length) start(parts);
    res.send(`accepted part ${at}; ${have} of ${H.parts.length}`);
  });
  app.get("/:k/report", gate, (req, res) => res.type("text/plain").send(JSON.stringify(run)));
};
