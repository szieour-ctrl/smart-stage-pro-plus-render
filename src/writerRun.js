// THROWAWAY: isolated Writer V3 creative test, one call. Never merge or deploy.
// Prompts and property data are posted at runtime and are not in this repository.
const fs = require("fs");
const crypto = require("crypto");
const https = require("https");
const H = {"token": "12b3311f5559cecd08373d0466b4d998fe308bdb1b117029a545819ed1f04f27", "parts": ["f4511399bf8b4108464282ed4a971e29002c3ca3eac577b4241a2a1a75aad291"]};
const FILE = "/tmp/writer-v3.3-results.json";
const sha = (t) => crypto.createHash("sha256").update(t).digest("hex");

let run = fs.existsSync(FILE) ? JSON.parse(fs.readFileSync(FILE, "utf8")) : { state: "waiting", calls: [] };
const save = () => fs.writeFileSync(FILE, JSON.stringify(run));

function send(body) {
  const data = JSON.stringify(body);
  const started = Date.now();
  const record = { request: { model: body.model, max_tokens: body.max_tokens, system_sha256: sha(body.system), user_sha256: sha(body.messages[0].content) } };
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
          const out = { text: reply.content.filter((b) => b.type === "text").map((b) => b.text).join(""), input_tokens: reply.usage.input_tokens, output_tokens: reply.usage.output_tokens, stop_reason: reply.stop_reason, id: reply.id, ms: Date.now() - started };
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
    req.setTimeout(180000, () => req.destroy(new Error("model call timed out")));
    req.end(data);
  });
}

async function start({ system, user }) {
  run.state = "running";
  save();
  try {
    const out = await send({ model: "claude-sonnet-4-6", max_tokens: 1000, system, messages: [{ role: "user", content: user }] });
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
