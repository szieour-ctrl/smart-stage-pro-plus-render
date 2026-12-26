// THROWAWAY: text-only Writer V2 comparison. Never merge or deploy. Inputs arrive by form post.
// Claude text and vision calls only. No image, voice, video or storage writes.
const TOKEN_SHA256 = "4e3f2129c5b192d91a63d53be41624912a353d997c85a3f869ac20612c37f88f";
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const https = require("https");
const { execFileSync } = require("child_process");

const usage = [];
let tag = "none";
const MAX_CALLS = 180;
const realRequest = https.request;
// Counts every Claude call, including the live Writer's, which reports no usage itself.
https.request = function (options, callback) {
  if (!options || options.hostname !== "api.anthropic.com") return realRequest.apply(https, arguments);
  if (usage.length >= MAX_CALLS) throw new Error("call limit reached");
  const entry = { tag, in: 0, out: 0 };
  usage.push(entry);
  return realRequest.call(https, options, (res) => {
    const chunks = [];
    res.on("data", (c) => chunks.push(Buffer.from(c)));
    res.on("end", () => {
      try { const u = JSON.parse(Buffer.concat(chunks).toString("utf8")).usage; entry.in = u.input_tokens; entry.out = u.output_tokens; } catch (err) { /* error reply */ }
    });
    callback(res);
  });
};

const { askClaude } = require("./lib/cinematicClaude");
const v2 = require("./lib/cinematicIntelligenceV2");
const live = require("./lib/narrationGen");

const PHOTOS = "https://smart-stage-pro-media-938733852197-us-east-2-an.s3.us-east-2.amazonaws.com/listings/";
const dir = path.join(os.tmpdir(), "writer2");
const results = {};
let input = null;
let state = "waiting";

const allowed = (t) => crypto.createHash("sha256").update(String(t || "")).digest("hex") === TOKEN_SHA256;
const fetchFile = (url, file) => new Promise((resolve, reject) => {
  https.get(url, (res) => {
    if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode} for ${path.basename(file)}`));
    res.pipe(fs.createWriteStream(file)).on("finish", () => resolve(file)).on("error", reject);
  }).on("error", reject);
});
const small = (file) => {
  const out = `${file}.s.jpg`;
  execFileSync("ffmpeg", ["-v", "error", "-y", "-i", file, "-vf", "scale='min(1024,iw)':-2", "-q:v", "4", out]);
  return out;
};
const ask = (a) => askClaude({ ...a, apiKey: process.env.ANTHROPIC_API_KEY });

async function load(p) {
  const work = path.join(dir, p.key);
  fs.mkdirSync(work, { recursive: true });
  const photos = [];
  for (const [file, room, seconds, hasOriginal] of p.photos) {
    photos.push({
      id: file, room, seconds, hasOriginal,
      image: small(await fetchFile(`${PHOTOS}${p.slug}/finals/${file}.jpg`, path.join(work, `${file}.jpg`))),
      original: hasOriginal ? small(await fetchFile(`${PHOTOS}${p.slug}/originals/${file}.jpg`, path.join(work, `${file}.orig.jpg`))) : null,
    });
  }
  return photos;
}

async function liveWriter(p, photos) {
  let at = 0;
  const timeline = photos.map((ph) => { const t = { startTime: at, duration: ph.seconds }; at += ph.seconds; return t; });
  const groups = live.groupContiguousByRoom(photos.map((ph) => ({ roomLabel: ph.room, isHeroShot: !ph.hasOriginal })), photos.map((ph) => ph.image), timeline);
  const out = await live.generateSegmentedScript(`${p.street}, ${p.city}`, groups, process.env.ANTHROPIC_API_KEY);
  return groups.map((g, i) => ({ room: g.roomLabel, scenes: g.framePaths.length, window: +g.availableWindow.toFixed(1), line: (out[i] && out[i].text) || "" }));
}

async function arm(p, r, photos, name, extra) {
  if (r.arms[name] && !r.arms[name].error) return;
  tag = `${p.key}:${name}`;
  try {
    let evidence = r.evidence;
    if (extra.details) evidence = await v2.findEvidence({ photos, record: p.record, details: extra.details, ask });
    const out = await v2.tell({ scenes: photos, evidence, record: p.record, supplied: p.supplied, street: p.street, ask, ...extra });
    r.arms[name] = { ...extra, ...out, conflicts: evidence.conflicts };
  } catch (err) {
    r.arms[name] = { error: err.message };
  }
}

async function run() {
  state = "running";
  try {
    for (const p of input.properties) {
      state = `running ${p.key}`;
      const photos = await load(p);
      results[p.key] = results[p.key] || { arms: {} };
      const r = results[p.key];
      if (!r.live) { tag = `${p.key}:live`; try { r.live = await liveWriter(p, photos); } catch (err) { r.liveError = err.message; } }
      tag = `${p.key}:evidence`;
      if (!r.evidence) r.evidence = await v2.findEvidence({ photos, record: p.record, ask });
      await arm(p, r, photos, "B", {});
      for (let i = 0; i < p.directions.length; i++) await arm(p, r, photos, `C${i + 1}`, { direction: p.directions[i] });
      if (p.falseDetail) await arm(p, r, photos, "X-conflict-test", { details: p.falseDetail });
      if (p.enhancementTest) await arm(p, r, photos, "E-enhancement-test", { direction: p.enhancementTest });
    }
    state = "done";
  } catch (err) {
    state = `failed: ${err.message}`;
  }
}

const cost = (list) => ((list.reduce((t, u) => t + u.in, 0) * 3 + list.reduce((t, u) => t + u.out, 0) * 15) / 1e6).toFixed(4);
const tagged = (t) => usage.filter((u) => u.tag === t);
const kinds = (problems) => problems.map((p) => `s${p.scene + 1} ${p.type}: ${p.note}`).join(" | ") || "none";

function report(only, part) {
  const out = [`state: ${state} | calls ${usage.length} | total $${cost(usage)}`];
  for (const p of input ? input.properties : []) {
    const r = results[p.key];
    if (!r || (only && p.key !== only)) continue;
    out.push(`\n=== ${p.key}`);
    if (part === "evidence") {
      if (r.evidence) out.push(...r.evidence.scenes.map((s) => `${s.id}\n  proven: ${(s.proven || []).join("; ")}\n  enhanced only: ${(s.enhancedOnly || []).join("; ")}`));
      out.push(`evidence cost $${cost(tagged(`${p.key}:evidence`))} | live cost $${cost(tagged(`${p.key}:live`))}`);
      if (r.liveError) out.push(`LIVE ERROR ${r.liveError}`);
      if (r.live) out.push("--- live production Writer", ...r.live.map((g, i) => `${i + 1}. [${g.room} x${g.scenes}, ${g.window}s] ${g.line}`), `words ${r.live.reduce((t, g) => t + v2.spokenWords(g.line), 0)}`);
      continue;
    }
    for (const [name, a] of Object.entries(r.arms)) {
      out.push(`\n--- ${p.key} ${name}`);
      if (a.error) { out.push(`ERROR ${a.error}`); continue; }
      const s = a.strategy;
      out.push(`proposition: ${s.proposition}`, `say: ${(s.say || []).join("; ")}`, `show: ${(s.show || []).join("; ")}`, `questions: ${(s.questions || []).join(" ")}`);
      if (a.details) out.push(`FALSE detail: ${JSON.stringify(a.details)}`, `conflicts: ${JSON.stringify(a.conflicts)}`);
      out.push(...a.lines.map((l, i) => `${i + 1}. [${a.plan[i].role} max ${a.plan[i].maxWords}] ${l}`));
      out.push(`words ${a.words} | narration ${a.narrationSeconds}s of ${a.plannedSeconds}s | extension ${a.extensionSeconds}s | silent ${a.silent.join(",") || "none"} | revisions ${a.revisions} | silenced ${a.dropped.map((i) => i + 1).join(",") || "none"}`);
      out.push(`first draft problems: ${kinds(a.firstDraft)}`, `remaining: ${kinds(a.remaining)}`);
      const count = {};
      a.claims.forEach((c) => { count[c.source] = (count[c.source] || 0) + 1; });
      out.push(`claims: ${JSON.stringify(count)}`, `inferred or unsupported: ${a.claims.filter((c) => !["record", "subscriber", "original"].includes(c.source)).map((c) => `s${c.scene} ${c.claim} (${c.source})`).join(" | ") || "none"}`, `cost $${cost(tagged(`${p.key}:${name}`))}`);
    }
  }
  return out.join("\n");
}

module.exports = (app, express) => {
  // The unguessable first path segment is the only way in; its hash alone is committed.
  const gate = (req, res, next) => (allowed(req.params.k) ? next() : res.status(404).send("not found"));
  app.get("/:k/", gate, (req, res) => res.send('<!doctype html><title>Writer test</title><form method="post" action="run"><label>Input <textarea name="input" rows="30" cols="120"></textarea></label><br><button>Run</button></form>'));
  app.post("/:k/run", gate, express.urlencoded({ extended: false, limit: "200kb" }), (req, res) => {
    if (state.startsWith("running")) return res.send("already running");
    try { input = JSON.parse(req.body.input); } catch (err) { return res.status(400).send(`bad input: ${err.message}`); }
    run();
    res.send("started");
  });
  app.get("/:k/report", gate, (req, res) => res.type("text/plain").send(report(req.query.p, req.query.part)));
};
