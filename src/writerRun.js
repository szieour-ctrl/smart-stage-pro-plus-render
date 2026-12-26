// THROWAWAY: text-only Writer comparison. Inputs arrive by form post, so no property data is committed.
// Makes Claude text and vision calls only. No image, voice, video or storage writes.
const TOKEN_SHA256 = "90c3b76131dcfa5b7275e2f12fe2e81a5edd916db8155eca00658b8c6b254f23";
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const https = require("https");
const { execFileSync } = require("child_process");
const { identifyFeatures } = require("./lib/cinematicVision");
const { writeScript, withAddress, words } = require("./lib/cinematicScript");
const { marketingBrief, writeStory } = require("./lib/cinematicIntelligence");
const { askClaude } = require("./lib/cinematicClaude");

const PHOTOS = "https://smart-stage-pro-media-938733852197-us-east-2-an.s3.us-east-2.amazonaws.com/listings/";
const dir = path.join(os.tmpdir(), "writer");
const results = {};
const usage = [];
let input = null;
let state = "waiting";

const allowed = (t) => crypto.createHash("sha256").update(String(t || "")).digest("hex") === TOKEN_SHA256;
const fetchFile = (url, file) => new Promise((resolve, reject) => {
  https.get(url, (res) => {
    if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode} for ${path.basename(file)}`));
    res.pipe(fs.createWriteStream(file)).on("finish", () => resolve(file)).on("error", reject);
  }).on("error", reject);
});
const ask = (tag) => (a) => askClaude({ ...a, onUsage: (u) => usage.push({ tag, in: u.input_tokens, out: u.output_tokens }) });
const spoken = (line) => line.replace(/\[[^\]]*\]/g, " ").split(/\s+/).filter(Boolean).length;
const pauses = (line) => (line.match(/\[pause\]/g) || []).length;

async function shoot(p) {
  if (results[p.key]) return results[p.key];
  const work = path.join(dir, p.key);
  fs.mkdirSync(work, { recursive: true });
  const photos = [];
  for (const [file, room] of p.photos) {
    photos.push({ id: file, room, image: await fetchFile(`${PHOTOS}${p.slug}/finals/${file}.jpg`, path.join(work, `${file}.jpg`)) });
  }
  const seen = await identifyFeatures({ photos, apiKey: process.env.ANTHROPIC_API_KEY, ask: ask(`${p.key}:vision`) });
  // Same planner call as cinematicProduction.draft, one AI clip planned (none generated).
  const items = photos.map((ph, i) => ({
    image: ph.image, original: null, pair_verified: false, disclosure: "Digitally Enhanced", room: ph.room,
    boxes: seen[i].features.length ? seen[i].features.map((f) => f.box) : null, light: seen[i].light,
    ai: null, ai_score: seen[i].aiScore, style: null, reveal: true,
  }));
  const request = path.join(work, "plan.json");
  fs.writeFileSync(request, JSON.stringify({ items, ai_limit: 1 }));
  const plan = JSON.parse(execFileSync("python3", [path.join(__dirname, "lib", "cinematic", "planner.py"), request], { maxBuffer: 8 * 1024 * 1024 }));
  const scenes = photos.map((ph, i) => ({ id: ph.id, room: ph.room, features: seen[i].features, summary: seen[i].summary, seconds: plan.scenes[i].seconds }));
  results[p.key] = { scenes, arms: {} };
  return results[p.key];
}

async function arm(p, r, name, direction, details) {
  if (r.arms[name] && !r.arms[name].error) return;
  const tag = `${p.key}:${name}`;
  const scenes = r.scenes.map((s) => ({ ...s, details: (details && details[s.id]) || undefined }));
  const common = { scenes, propertyInfo: p.info, apiKey: process.env.ANTHROPIC_API_KEY, ask: ask(tag) };
  const started = Date.now();
  try {
    const brief = name === "A" ? null : await marketingBrief({ ...common, direction });
    const lines = brief ? await writeStory({ ...common, brief }) : await writeScript(common);
    r.arms[name] = { direction, details, brief, lines: withAddress(lines, p.street), seconds: (Date.now() - started) / 1000 };
  } catch (err) {
    r.arms[name] = { error: err.message };
  }
}

async function run() {
  state = "running";
  try {
    for (const p of input.properties) {
      state = `running ${p.key}`;
      const r = await shoot(p);
      await arm(p, r, "A");
      await arm(p, r, "B");
      for (let i = 0; i < p.directions.length; i++) await arm(p, r, `C${i + 1}`, p.directions[i]);
      // Separate conflict test with a deliberately false Scene Detail; never mixed into A, B or C.
      if (p.falseDetail) await arm(p, r, "X-conflict-test", undefined, p.falseDetail);
    }
    state = "done";
  } catch (err) {
    state = `failed: ${err.message}`;
  }
}

function report(only) {
  const out = [`state: ${state}`];
  for (const p of input ? input.properties : []) {
    if (only && p.key !== only) continue;
    const r = results[p.key];
    if (!r) continue;
    out.push(`\n=== ${p.key}`, ...r.scenes.map((s, i) => `scene ${i + 1} ${s.id} | ${s.seconds}s | max ${words(s.seconds)} words | ${s.features.map((f) => f.name).join("; ")}`));
    for (const [name, a] of Object.entries(r.arms)) {
      out.push(`\n--- ${p.key} ${name}${a.direction ? ` | direction: ${a.direction}` : ""}${a.details ? ` | FALSE detail: ${JSON.stringify(a.details)}` : ""}`);
      if (a.error) { out.push(`ERROR ${a.error}`); continue; }
      if (a.brief) out.push(`brief: ${JSON.stringify(a.brief)}`);
      a.lines.forEach((l, i) => out.push(`${i + 1}. ${l.line}`));
      const n = a.lines.reduce((t, l) => t + spoken(l.line), 0);
      const est = n / 130 * 60 + a.lines.reduce((t, l) => t + pauses(l.line), 0) * 0.5;
      out.push(`words ${n} | est narration ${est.toFixed(0)}s | wall ${a.seconds.toFixed(0)}s`);
    }
    out.push("usage tag in out:", ...usage.filter((u) => u.tag.startsWith(`${p.key}:`)).map((u) => `${u.tag} ${u.in} ${u.out}`));
  }
  const tin = usage.reduce((t, u) => t + u.in, 0);
  const tout = usage.reduce((t, u) => t + u.out, 0);
  out.push(`\nTOTAL calls ${usage.length} | in ${tin} | out ${tout} | list cost $${((tin * 3 + tout * 15) / 1e6).toFixed(4)}`);
  return out.join("\n");
}

module.exports = (app, express) => {
  app.get("/", (req, res) => res.send('<!doctype html><title>Writer test</title><form method="post" action="/run"><label>Token <input name="token" type="password" autocomplete="off"></label><br><label>Input <textarea name="input" rows="30" cols="120"></textarea></label><br><button>Run</button></form>'));
  app.post("/run", express.urlencoded({ extended: false, limit: "200kb" }), (req, res) => {
    if (!allowed(req.body.token)) return res.status(403).send("no");
    if (state.startsWith("running")) return res.send("already running");
    try { input = JSON.parse(req.body.input); } catch (err) { return res.status(400).send(`bad input: ${err.message}`); }
    run();
    res.send("started");
  });
  app.get("/report", (req, res) => {
    if (!allowed(req.query.t)) return res.status(403).send("no");
    res.type("text/plain").send(report(req.query.p));
  });
  app.get("/sheet", (req, res) => {
    if (!allowed(req.query.t) || !input) return res.status(403).send("no");
    const cell = (p, file, i) => `<figure style="margin:4px;display:inline-block;width:240px"><img src="${PHOTOS}${encodeURIComponent(p.slug)}/finals/${encodeURIComponent(file)}.jpg" style="width:240px;height:160px;object-fit:cover"><figcaption>${i + 1}</figcaption></figure>`;
    res.send(`<!doctype html><body style="margin:0;width:1000px">${input.properties.map((p) => `<div style="height:190px;white-space:nowrap;zoom:${Math.min(1, 992 / (p.photos.length * 248))}">${p.photos.map(([f], i) => cell(p, f, i)).join("")}</div>`).join("")}</body>`);
  });
};
