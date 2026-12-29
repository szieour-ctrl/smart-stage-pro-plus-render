// THROWAWAY: isolated Writer V5.2 creative test, one listing, one call. Never merge or deploy.
// Prompts and property data are posted at runtime and are not in this repository.
const fs = require("fs");
const crypto = require("crypto");
const https = require("https");
const H = {"token": "a889feca8c1ab2e6293f0bd2ff72b275b0274144cf1b90c3248c8ef5295abe0e", "parts": ["698dae2db502f70ebb84e2dbdb3eec0e47eef797de6c771187cce18d38e082cc", "0d22f091cf121fc204d234c968b21c7f938aa91c1bdbac1c3fd06378167a4859", "96cae12f5e696a8471f9212375a3ede2697b7dc1275850d6798862c5c8d80f78"]};
const FILE = "/tmp/writer-v61-results.json";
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

const sharp = require("sharp");
const { S3Client, GetObjectCommand } = require("@aws-sdk/client-s3");
// Images are fetched by web address and resized like production. View links are held in memory only, never saved or echoed.
const links = {};
let origin = null;
async function load(key) {
  const got = await fetch(links[key] || `${origin}/${key}`);
  if (!got.ok) { const err = new Error("fetch failed"); err.name = `HTTP ${got.status}`; throw err; }
  const jpg = await sharp(Buffer.from(await got.arrayBuffer())).rotate().resize({ width: 1568, height: 1568, fit: "inside", withoutEnlargement: true }).jpeg({ quality: 90 }).toBuffer();
  return { type: "base64", media_type: "image/jpeg", data: jpg.toString("base64") };
}
function addLinks(raw) {
  const urls = raw.split("\n").map((l) => l.trim()).filter(Boolean).map((l) => new URL(l));
  if (!urls.every((u) => u.protocol === "https:" && /^[a-z0-9.-]+\.s3[a-z0-9.-]*\.amazonaws\.com$/.test(u.hostname) && u.hostname === urls[0].hostname)) return "rejected: not this storage";
  for (const u of urls) links[decodeURIComponent(u.pathname.slice(1)).replace(/\.proc\.jpg$/, ".jpg")] = u.href;
  origin = urls[0].origin;
  return `links held: ${Object.keys(links).length}`;
}

const norm = (s) => s.replace(/\r\n/g, "\n").split("\n").map((l) => l.replace(/\s+$/, "")).join("\n").trim();

async function start([p1, p2, mg]) {
  run.state = "running";
  run.errors = [];
  save();
  for (const [name, job] of [["crete", mg]]) {
    try {
      const [head, ...rest] = job.split("\n");
      const keys = head.split(" ").slice(1);
      const images = [];
      for (let i = 0; i < keys.length; i++) {
        try { images.push(await load(keys[i])); }
        catch (err) { throw new Error(`image ${i + 1}: ${err.name}`); }
      }
      const content = images.flatMap((source, i) => [{ type: "text", text: `Image ${i + 1}:` }, { type: "image", source }]).concat({ type: "text", text: p1 + "\n\n" + p2 + "\n\n" + rest.join("\n").trim() });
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
  app.get("/:k/", gate, (req, res) => res.send('<!doctype html><title>Writer V5.2</title><form method="post" action="run"><label>Input <textarea name="input" rows="20" cols="100"></textarea></label><br><button>Send</button></form>'));
  app.post("/:k/run", gate, express.urlencoded({ extended: false, limit: "200kb" }), (req, res) => {
    if (run.state !== "waiting") return res.send("already started");
    const raw = norm(String(req.body.input || ""));
    if (raw.startsWith("https://")) return res.send(addLinks(raw));
    if (!origin) return res.send("send the links first");
    const at = H.parts.indexOf(sha(raw));
    if (at < 0) return res.send(`rejected: does not match a prepared part (length ${raw.length})`);
    parts[at] = raw;
    const have = parts.filter(Boolean).length;
    if (have === H.parts.length) start(parts);
    res.send(`accepted part ${at}; ${have} of ${H.parts.length}`);
  });
  app.get("/:k/report", gate, (req, res) => res.type("text/plain").send(JSON.stringify(run)));
};
