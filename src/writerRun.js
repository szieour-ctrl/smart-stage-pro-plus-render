// THROWAWAY: text-only Writer V2.1 experiment. Never merge or deploy. Inputs arrive by form post.
// Claude text and vision calls only. No image, voice, video, database or storage writes.
const TOKEN_SHA256 = "5947e13366ac2f389fdbb2d187f3acf44b10b0db7dcc341047362fff59106c71";
const fs = require("fs");
const os = require("os");
const path = require("path");
const zlib = require("zlib");
const crypto = require("crypto");
const https = require("https");
const { execFileSync } = require("child_process");
const v2 = require("./lib/cinematicIntelligenceV2");
const { askStructured } = require("./lib/intelligenceReply");
const { loadSaved, mergeEvidence } = require("./lib/savedEvidence");

const CAP = 2.0;
const PART_SHA256 = ["ee47bb4faa60eb7ac4d25123b96804822d3bb39807e79ab0807a87bb916201e5", "8d932cdb21cd6b87b11a4bf51b75673fcdd2b148176acdb5eaf2c27d0ce6bec6", "f1b571c1ef7de5891431fe34bbbd4d5db78fae5b16e37a5abcf59388a99b6bf8", "e393be9417e3aeb4df9a3351e2e4edd0dc8c6f6cec95d8a833bb59f38158a8f5", "ccfe154e8ee0492c84b1668efb7c6237656e13a39895096daa5b10644bb63816"];
const IN = 3 / 1e6, OUT = 15 / 1e6;
const dir = path.join(os.tmpdir(), "writer21");
const usage = [];
const results = {};
let spent = 0, input = null, state = "waiting";

const STAGES = [["You establish", "photo analysis"], ["You are a real", "marketing intelligence"], ["You check a marketing", "strategy validation"], ["You write", "narration writing"], ["You check a narration", "factual validation"]];

// One asker per version, so retries and rewrites are counted against it. The cap is checked
// before every call against the most that call could cost.
function asker(arm) {
  const last = {};
  let rewriting = false, restrategy = false;
  return async (request) => {
    const stage = STAGES.find(([start]) => request.system.startsWith(start))[1];
    const text = request.content.filter((b) => b.type === "text").map((b) => b.text).join("");
    const images = request.content.filter((b) => b.type === "image").length;
    const inTokens = Math.ceil((request.system.length + text.length) / 3) + images * 1600 + 800;
    const reserve = inTokens * IN + Math.min(request.maxTokens, 16000) * OUT;
    if (spent + reserve > CAP) throw new Error("spending cap reached");
    let kind = "first";
    if (last[stage] === request) kind = "retry";
    else {
      if (stage === "narration writing") rewriting = text.includes("Your previous script:");
      if (stage === "marketing intelligence") restrategy = text.includes("was rejected as unsupported");
      if ((rewriting && (stage === "narration writing" || stage === "factual validation")) || (restrategy && (stage === "marketing intelligence" || stage === "strategy validation"))) kind = "rewrite";
    }
    last[stage] = request;
    const entry = { arm, stage, kind, in: 0, out: 0, cost: reserve, assumed: true };
    usage.push(entry);
    spent += reserve;
    await askStructuredCounted(request, entry, reserve);
    return entry.rows;
  };
}

async function askStructuredCounted(request, entry, reserve) {
  const onUsage = (u) => {
    entry.in = u.input_tokens; entry.out = u.output_tokens;
    entry.cost = entry.in * IN + entry.out * OUT; entry.assumed = false;
    spent += entry.cost - reserve;
  };
  const rows = await askStructured({ ...request, apiKey: process.env.ANTHROPIC_API_KEY, onUsage });
  Object.defineProperty(entry, "rows", { value: rows, configurable: true });
}

const allowed = (t) => crypto.createHash("sha256").update(String(t || "")).digest("hex") === TOKEN_SHA256;
const fetchFile = (url, file) => new Promise((resolve, reject) => {
  https.get(url, (res) => {
    if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode} for ${path.basename(file)}`));
    res.pipe(fs.createWriteStream(file)).on("finish", () => resolve(file)).on("error", reject);
  }).on("error", reject);
});
async function photo(url, file) {
  await fetchFile(url, file);
  execFileSync("ffmpeg", ["-v", "error", "-y", "-i", file, "-vf", "scale='min(1024,iw)':-2", "-q:v", "4", `${file}.s.jpg`]);
  return `${file}.s.jpg`;
}

async function load(p) {
  const work = path.join(dir, p.key);
  fs.mkdirSync(work, { recursive: true });
  const root = `${input.base}${p.slug}/`;
  const originals = {};
  for (const name of p.originals || []) originals[name] = await photo(`${root}originals/${name}.jpg`, path.join(work, `o-${name}.jpg`));
  const photos = [];
  for (const [file, room, seconds, hasOriginal] of p.photos) {
    photos.push({
      id: file, room, seconds,
      image: await photo(`${root}finals/${file}.jpg`, path.join(work, `f-${file}.jpg`)),
      original: hasOriginal ? originals[file] || (await photo(`${root}originals/${file}.jpg`, path.join(work, `o-${file}.jpg`))) : null,
    });
  }
  return { photos, supporting: Object.entries(originals).map(([id, file]) => ({ id, path: file })) };
}

async function evidenceFor(p, r, photos, supporting) {
  const reused = loadSaved({ photos, saved: p.saved });
  r.reused = reused.scenes.map((s) => s.id);
  r.analyzedNew = reused.missing;
  r.dropped = reused.dropped;
  const todo = photos.filter((ph) => reused.missing.includes(ph.id));
  const fresh = todo.length
    ? await v2.findEvidence({ photos: todo, supporting, record: p.record, ask: asker(`${p.key}:evidence`), errors: (r.errors = []) })
    : null;
  return mergeEvidence(photos, reused, fresh);
}

async function arm(p, r, photos, name, extra) {
  if (r.arms[name] && !r.arms[name].error) return;
  const ask = asker(`${p.key}:${name}`);
  try {
    let evidence = r.evidence;
    if (extra.details) {
      const todo = photos.filter((ph) => extra.details[ph.id]);
      const fresh = await v2.findEvidence({ photos: todo, record: p.record, details: extra.details, ask });
      evidence = mergeEvidence(photos, r.evidence, fresh);
    }
    const scenes = photos.map(({ id, room, seconds }) => ({ id, room, seconds }));
    const out = await v2.tell({ scenes, evidence, record: p.record, supplied: p.supplied, street: p.street, ask, ...extra });
    r.arms[name] = { ...extra, ...out, conflicts: evidence.conflicts, newAnalysis: evidence.scenes.filter((s) => s.source === "new").map((s) => s.id) };
  } catch (err) {
    r.arms[name] = { ...extra, error: err.message, errors: err.errors || [], removed: err.removed || [] };
  }
}

async function run() {
  state = "running";
  try {
    for (const p of input.properties) {
      state = `running ${p.key}`;
      const r = (results[p.key] = results[p.key] || { arms: {} });
      try {
        const { photos, supporting } = await load(p);
        if (!r.evidence) r.evidence = await evidenceFor(p, r, photos, supporting);
        await arm(p, r, photos, "B", {});
        for (let i = 0; i < p.directions.length; i++) await arm(p, r, photos, `C${i + 1}`, { direction: p.directions[i] });
        if (p.falseDetail) await arm(p, r, photos, "X-conflict-test", { details: p.falseDetail });
        if (p.enhancementTest) await arm(p, r, photos, "E-enhancement-test", { direction: p.enhancementTest });
      } catch (err) {
        r.error = err.message;
      }
    }
    state = "done";
  } catch (err) {
    state = `failed: ${err.message}`;
  }
}

function summary() {
  const lines = [`state: ${state} | calls ${usage.length} | spent $${spent.toFixed(4)} of $${CAP.toFixed(2)}`];
  for (const [key, r] of Object.entries(results)) {
    lines.push(`${key}: ${r.error ? `ERROR ${r.error}` : `reused ${(r.reused || []).length}, new ${(r.analyzedNew || []).length}`}`);
    for (const [name, a] of Object.entries(r.arms)) lines.push(`  ${name}: ${a.error ? `ERROR ${a.error}` : `${a.status}, rewrites ${a.revisions}, $${usage.filter((u) => u.arm === `${key}:${name}`).reduce((t, u) => t + u.cost, 0).toFixed(4)}`}`);
  }
  return lines.join("\n");
}

module.exports = (app, express) => {
  // The unguessable first path segment is the only way in; its hash alone is committed.
  const gate = (req, res, next) => (allowed(req.params.k) ? next() : res.status(404).send("not found"));
  app.get("/:k/", gate, (req, res) => res.send('<!doctype html><title>Writer test</title><form method="post" action="run"><label>Input <textarea name="input" rows="30" cols="120"></textarea></label><br><button>Run</button></form>'));
  // The input arrives in parts. Each is accepted only if it is byte for byte the prepared one,
  // and the run starts once, when all of them are in.
  const parts = [];
  app.post("/:k/run", gate, express.urlencoded({ extended: false, limit: "400kb" }), (req, res) => {
    if (input) return res.send("already started");
    let part;
    try { part = JSON.parse(req.body.input); } catch (err) { return res.status(400).send(`bad input: ${err.message}`); }
    const at = PART_SHA256.indexOf(crypto.createHash("sha256").update(JSON.stringify(part)).digest("hex"));
    if (at < 0) return res.send("rejected: does not match any prepared part");
    parts[at] = part;
    const have = parts.filter(Boolean).length;
    if (have === PART_SHA256.length) { input = { base: parts[0].base, properties: parts.slice(1) }; run(); }
    res.send(`accepted part ${at}; ${have} of ${PART_SHA256.length}${input ? "; started" : ""}`);
  });
  app.get("/:k/report", gate, (req, res) => res.type("text/plain").send(summary()));
  app.get("/:k/export", gate, (req, res) => {
    const json = JSON.stringify({ state, spent, cap: CAP, usage, results });
    const packed = zlib.gzipSync(json, { level: 9 }).toString("base64");
    const sha = crypto.createHash("sha256").update(json).digest("hex");
    res.type("text/plain").send(`SHA256 ${sha} LENGTH ${packed.length}\n${packed}`);
  });
};
