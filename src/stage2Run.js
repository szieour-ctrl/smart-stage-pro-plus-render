// THROWAWAY: Stage 2 paid integration run, for a Railway sandbox only. Never merge this branch.
// The manifest arrives with the request, so no listing data is committed here.
const TOKEN_SHA256 = "a1ed27e453f774bc9eeb915179fdfd5a7440fd028c4e5d2414c3e25a0c309b80";
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const https = require("https");
const { execFileSync } = require("child_process");
const { S3Client, GetObjectCommand, PutObjectCommand } = require("@aws-sdk/client-s3");
const { getSignedUrl } = require("@aws-sdk/s3-request-presigner");
// The stock prep step copies the start frame to a PUBLIC prefix. The frame here is already a sized
// 16:9 JPEG behind an expiring signed link, so it is passed through (patched before klingMotion loads).
require("./lib/imagePrep").prepareImageForMotionAPI = async (url) => url;
const { draft, produce } = require("./lib/cinematicProduction");
const { generateKlingClip } = require("./lib/klingMotion");
const { elevenLabs } = require("./lib/cinematicVoice");

const dir = path.join(os.tmpdir(), "stage2");
const stateFile = path.join(dir, "state.json");
const s3 = new S3Client({ region: process.env.S3_REGION, credentials: { accessKeyId: process.env.S3_ACCESS_KEY_ID, secretAccessKey: process.env.S3_SECRET_ACCESS_KEY } });
const bucket = process.env.S3_BUCKET_NAME;
const prefix = `stage2-private/${crypto.randomUUID()}`; // not a public prefix; checked before any paid call
const LINK_SECONDS = 7 * 24 * 3600;

const load = () => (fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile)) : null);
const save = (state) => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(stateFile, JSON.stringify(state)); };
const timed = async (bag, name, fn) => { const t = Date.now(); try { return await fn(); } finally { bag[name] = (Date.now() - t) / 1000; } };

async function fromS3(key, file) {
  const out = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  fs.writeFileSync(file, Buffer.from(await out.Body.transformToByteArray()));
  return file;
}
// Writes only NEW objects under this run's own prefix; never overwrites or deletes anything.
async function toS3(file, name, type) {
  const Key = `${prefix}/${name}`;
  await s3.send(new PutObjectCommand({ Bucket: bucket, Key, Body: fs.readFileSync(file), ContentType: type, IfNoneMatch: "*" }));
  return getSignedUrl(s3, new GetObjectCommand({ Bucket: bucket, Key }), { expiresIn: LINK_SECONDS });
}
const httpStatus = (url) => new Promise((resolve, reject) => {
  https.get(url, (res) => { res.resume(); resolve(res.statusCode); }).on("error", reject);
});
async function provePrivate() {
  const probe = path.join(dir, "probe.txt");
  fs.writeFileSync(probe, "stage2 privacy probe");
  const signed = await toS3(probe, `probe-${Date.now()}.txt`, "text/plain");
  const result = { unsigned: await httpStatus(signed.split("?")[0]), signed: await httpStatus(signed) };
  if (result.unsigned !== 403 || result.signed !== 200) throw new Error(`test storage is not private: ${JSON.stringify(result)}`);
  return result;
}
// Each paid generation can start once in this sandbox.
const once = (name) => fs.writeFileSync(path.join(dir, `${name}.lock`), "", { flag: "wx" });
// A repeated render reuses the recordings instead of paying for them again.
async function cachedVoice(args) {
  const file = path.join(dir, `voice_${crypto.createHash("sha256").update(args.text).digest("hex")}.json`);
  if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file));
  once(path.basename(file));
  const answer = await elevenLabs(args);
  fs.writeFileSync(file, JSON.stringify(answer));
  return answer;
}
const fetchFile = (url, file) => new Promise((resolve, reject) => {
  https.get(url, (res) => {
    if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode} for ${url}`));
    res.pipe(fs.createWriteStream(file)).on("finish", () => resolve(file)).on("error", reject);
  }).on("error", reject);
});

// Older demo finals carry a small baked "Virtually Staged" line at lower left. Cleared on the working copy only.
const CLEAN = `
import sys, cv2, numpy as np
a = cv2.resize(cv2.imread(sys.argv[1]), (2400, 1599), interpolation=cv2.INTER_AREA)
r = a[1200:1300, 60:400]
g = cv2.cvtColor(r, cv2.COLOR_BGR2GRAY)
m = ((g.astype(int) - cv2.medianBlur(g, 31).astype(int)) > 18).astype(np.uint8) * 255
a[1200:1300, 60:400] = cv2.inpaint(r, cv2.dilate(m, np.ones((7, 7), np.uint8)), 6, cv2.INPAINT_TELEA)
cv2.imwrite(sys.argv[2], a)
`;

async function runDraft(manifest) {
  const state = { phase: "drafting", manifest, times: {}, usage: [] };
  save(state);
  state.privacy = await provePrivate();
  save(state);
  const photos = [];
  for (const p of manifest.photos) {
    let image = await fromS3(p.key, path.join(dir, `${p.id}_in.jpg`));
    if (p.clean) {
      execFileSync("python3", ["-c", CLEAN, image, path.join(dir, `${p.id}.png`)]);
      image = path.join(dir, `${p.id}.png`);
    }
    const original = p.originalKey ? await fromS3(p.originalKey, path.join(dir, `${p.id}_orig.jpg`)) : null;
    photos.push({ id: p.id, image, original, pairVerified: Boolean(original), disclosure: p.disclosure, details: p.details, ai: p.ai === true });
  }
  const d = await timed(state.times, "vision_and_script", () => draft({
    photos, address: manifest.address, propertyInfo: manifest.propertyInfo, aiLimit: 1, workDir: dir,
    anthropicKey: process.env.ANTHROPIC_API_KEY, onUsage: (u) => state.usage.push(u),
  }));
  Object.assign(state, { draft: d, phase: "generating clip" });
  save(state);

  const wanted = d.aiClips[0];
  if (!wanted) throw new Error("no AI clip was planned");
  // Kling takes its aspect from the start image: send a native 16:9, the same center crop the renderer shows.
  const start = path.join(dir, "kling_start.jpg");
  execFileSync("ffmpeg", ["-v", "error", "-y", "-i", wanted.image, "-vf", "crop='min(iw,ih*16/9)':'min(ih,iw*9/16)',scale=1920:1080", "-q:v", "2", start]);
  const imageUrl = await toS3(start, "kling_start.jpg", "image/jpeg");
  once("kling");
  const clip = await timed(state.times, "kling_clip", () => generateKlingClip({ imageUrl, customPrompt: wanted.prompt, singleReferenceShortClip: true, roomType: "open plan" }, dir));
  state.clipPath = clip;
  state.clipInfo = execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=width,height,r_frame_rate:format=duration", "-of", "json", clip]).toString();
  state.clipUrl = await toS3(clip, "kling_clip.mp4", "video/mp4");
  state.clipSheet = path.join(dir, "sheet.jpg");
  execFileSync("ffmpeg", ["-v", "error", "-y", "-i", clip, "-vf", "fps=2,scale=640:-2,tile=2x3", "-frames:v", "1", state.clipSheet]);
  state.sheetUrl = await toS3(state.clipSheet, "kling_sheet.jpg", "image/jpeg");
  state.phase = "awaiting clip review";
  save(state);
}

async function runProduce(accept) {
  const state = load();
  state.phase = "producing";
  save(state);
  const d = state.draft;
  const id = d.aiClips[0].id;
  const music = await fetchFile(state.manifest.musicUrl, path.join(dir, "music.mp3"));
  const out = await timed(state.times, "voice_and_render", () => produce({
    draft: d, lines: d.lines, clips: accept ? { [id]: state.clipPath } : {}, rejected: accept ? [] : [id],
    musicPath: music, voiceId: state.manifest.voiceId, elevenLabsKey: process.env.ELEVENLABS_API_KEY, workDir: dir, voiceRequest: cachedVoice,
  }));
  state.times.voice = out.narration.length;
  state.video = {
    seconds: out.seconds,
    url: await toS3(out.path, "walkthrough.mp4", "video/mp4"),
    scenes: out.plan.scenes.map((s, i) => ({ id: d.ids[i], style: s.style, seconds: s.seconds, ai: Boolean(s.clip), reveal: Boolean(s.original) })),
    narration: out.narration.map((n) => ({ at: n.startTime, seconds: n.duration, text: n.text })),
    characters: out.narration.reduce((sum, n) => sum + n.text.length, 0),
  };
  state.phase = "done";
  save(state);
}

function fail(err) {
  console.error("[stage2]", err);
  const state = load() || {};
  save({ ...state, phase: "failed", failedAt: state.phase, error: String(err.message || err) });
}

// Ids arrive with the request; everything else about the test is fixed here.
function buildManifest({ l, k, o }) {
  const uuid = /^[0-9a-f-]{36}$/;
  const finals = String(k).split(","), originals = String(o).split(",");
  if (!uuid.test(l) || finals.length !== 6 || originals.length !== 5 || ![...finals, ...originals].every((x) => uuid.test(x))) throw new Error("bad ids");
  const key = (folder, id) => `smart-stage-${folder}/${l}/${id}.jpg`;
  // Illustrative Scene Details: test facts only, not claims about any property.
  const details = { kitchen: "Kitchen remodeled in 2025.", suite: "Primary bedroom freshly painted with new hardwood floors." };
  const photos = ["front", "kitchen", "openplan", "suite", "bath", "balcony"].map((id, i) => (i === 0
    ? { id, key: key("originals", finals[0]), disclosure: "none" }
    : { id, key: key("finals", finals[i]), originalKey: key("originals", originals[i - 1]), disclosure: "enhanced", clean: true, details: details[id], ai: id === "openplan" ? true : undefined }));
  return {
    address: "1515 Demo St, Rocklin, CA", voiceId: "32k6j8e9sZJuuBXxDcVP",
    musicUrl: `https://${bucket}.s3.${process.env.S3_REGION}.amazonaws.com/smart-stage-music/default-ambient.mp3`, photos,
  };
}

module.exports = function mount(app) {
  const allowed = (req) => crypto.createHash("sha256").update(String(req.query.token || "")).digest("hex") === TOKEN_SHA256;
  const route = (url, handler) => app.get(url, (req, res) => (allowed(req) ? handler(req, res) : res.status(404).end()));
  route("/stage2/draft", (req, res) => {
    const prior = load();
    if (prior && !(prior.phase === "failed" && !fs.existsSync(path.join(dir, "kling.lock")))) return res.json({ already: prior.phase });
    const manifest = buildManifest(req.query);
    runDraft(manifest).catch(fail);
    res.json({ started: "draft" });
  });
  route("/stage2/produce", (req, res) => {
    const now = load();
    if (!(now?.phase === "awaiting clip review" || (now?.phase === "failed" && now?.failedAt === "producing"))) return res.json({ refused: load()?.phase || "no draft" });
    runProduce(req.query.accept === "1").catch(fail);
    res.json({ started: "produce" });
  });
  // Short address for reviewing an output without copying its signed link.
  route("/stage2/view", (req, res) => {
    const s = load();
    const url = { sheet: s?.sheetUrl, clip: s?.clipUrl, video: s?.video?.url }[req.query.what];
    return url ? res.redirect(url) : res.status(404).end();
  });
  route("/stage2/status", (req, res) => {
    const s = load() || { phase: "idle" };
    const d = s.draft;
    res.json({
      phase: s.phase, privacy: s.privacy, removedVariables: app.locals.removed, error: s.error, failedAt: s.failedAt, times: s.times, usage: s.usage, clipInfo: s.clipInfo && JSON.parse(s.clipInfo),
      clipUrl: s.clipUrl, sheetUrl: s.sheetUrl, lines: d?.lines, prompt: d?.aiClips?.[0]?.prompt,
      plan: d?.plan.scenes.map((x, i) => ({ id: d.ids[i], style: x.style, seconds: x.seconds })), video: s.video,
      keys: ["ANTHROPIC_API_KEY", "FAL_KEY", "ELEVENLABS_API_KEY", "S3_ACCESS_KEY_ID"].filter((k) => !process.env[k]).map((k) => "missing " + k),
    });
  });
};
