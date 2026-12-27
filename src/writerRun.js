// THROWAWAY: isolated Writer V3 first-draft benchmark. Never merge or deploy.
// Four Claude text calls, no retries, no rewrites. Prompts and property data are
// supplied at runtime and are not in this repository.
const fs = require("fs");
const crypto = require("crypto");
const https = require("https");
const H = {"token": "73cace64f0656ab267e7a467171bd2558f5ba7aa6caa724ea5f04786de369610", "parts": ["d225466d8cfa8f4bc8154e48ca69bfc64e23087b7e77bbf712b1eb8ebed3447a", "45ab5b491e34fc6d94f03b8dadd5a5f446748f6da509a6d3e40d63a01a2d6c50"]};
const CAP = 0.25, IN = 3 / 1e6, OUT = 15 / 1e6, MODEL = "claude-sonnet-4-6";
const FILE = "/tmp/writer-v3-results.json";
const sha = (t) => crypto.createHash("sha256").update(t).digest("hex");

let run = fs.existsSync(FILE) ? JSON.parse(fs.readFileSync(FILE, "utf8")) : { state: "waiting", spent: 0, calls: [] };
const save = () => fs.writeFileSync(FILE, JSON.stringify(run));

function send(body) {
  const data = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: "api.anthropic.com", path: "/v1/messages", method: "POST",
      headers: { "x-api-key": process.env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) },
    }, (res) => {
      res.setEncoding("utf8");
      let text = "";
      res.on("data", (c) => (text += c));
      res.on("end", () => resolve({ status: res.statusCode, text }));
    });
    req.on("error", reject);
    req.setTimeout(180000, () => req.destroy(new Error("model call timed out")));
    req.end(data);
  });
}

async function call(name, system, user, maxTokens) {
  const reserve = (Buffer.byteLength(system + user) / 3 + 100) * IN + maxTokens * OUT;
  if (run.spent + reserve > CAP) throw new Error(`cap: ${name} not sent`);
  const entry = { name, max_tokens: maxTokens, user, cost: reserve, assumed: true };
  run.calls.push(entry);
  run.spent += reserve;
  save();
  const started = Date.now();
  const res = await send({ model: MODEL, max_tokens: maxTokens, system, messages: [{ role: "user", content: user }] });
  entry.status = res.status;
  entry.ms = Date.now() - started;
  const reply = JSON.parse(res.text);
  if (res.status !== 200) { entry.error = res.text.slice(0, 500); save(); throw new Error(`${name}: status ${res.status}`); }
  entry.id = reply.id;
  entry.stop = reply.stop_reason;
  entry.in = reply.usage.input_tokens;
  entry.out = reply.usage.output_tokens;
  entry.text = reply.content.filter((b) => b.type === "text").map((b) => b.text).join("");
  entry.sha = sha(entry.text);
  run.spent -= reserve;
  entry.cost = entry.in * IN + entry.out * OUT;
  entry.assumed = false;
  run.spent += entry.cost;
  save();
  return entry.text;
}

async function start(p) {
  run.state = "running";
  save();
  for (let i = 0; i < p.directions.length; i++) {
    const head = `Marketing direction from the subscriber: ${p.directions[i]}`;
    try {
      const strategy = await call(`D${i + 1} marketing intelligence`, p.mi, `${head}\n\n${p.context}\n\n${p.miOutput}`, 6000);
      await call(`D${i + 1} cinematic writer`, p.writer, `${head}\n\nProperty marketing strategy:\n${strategy}\n\n${p.context}\n\n${p.timing}\n\n${p.writerOutput}`, 2000);
    } catch (err) {
      (run.errors = run.errors || []).push(err.message);
    }
  }
  run.state = "done";
  save();
}

module.exports = (app, express) => {
  const gate = (req, res, next) => (sha(req.params.k) === H.token ? next() : res.status(404).send("not found"));
  const parts = [];
  app.get("/:k/", gate, (req, res) => res.send('<!doctype html><title>Writer V3</title><form method="post" action="run"><label>Input <textarea name="input" rows="20" cols="100"></textarea></label><br><button>Send</button></form>'));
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
  app.get("/:k/report", gate, (req, res) => {
    const calls = run.calls.map(({ user, text, ...c }) => c);
    res.type("text/plain").send(`${JSON.stringify({ state: run.state, spent: run.spent, errors: run.errors || [], calls })}\n` +
      run.calls.map((c) => `\n=====BEGIN ${c.name}=====\n${c.text || ""}\n=====END ${c.name}=====`).join("\n"));
  });
};
