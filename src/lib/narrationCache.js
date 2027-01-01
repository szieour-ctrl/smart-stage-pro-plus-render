// lib/narrationCache.js — an approved passage is recorded once. The voice check and the render that follows it use the
// same recording: same voice, same model, same words. Kept on local disk and in S3; losing it only means recording again.
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");

const dir = path.join(os.tmpdir(), "narration-cache");
const keyFor = (text, voiceId, model) => crypto.createHash("sha256").update(JSON.stringify([voiceId, model, text])).digest("hex");

function s3Store() {
  const bucket = process.env.S3_BUCKET_NAME;
  if (!bucket) return null;
  const { S3Client, GetObjectCommand, PutObjectCommand } = require("@aws-sdk/client-s3");
  const s3 = new S3Client({ region: process.env.AWS_REGION });
  const Key = (k) => `smart-stage-narration-cache/${k}.json`;
  return {
    get: async (k) => (await s3.send(new GetObjectCommand({ Bucket: bucket, Key: Key(k) }))).Body.transformToString(),
    put: (k, body) => s3.send(new PutObjectCommand({ Bucket: bucket, Key: Key(k), Body: body, ContentType: "application/json" })),
  };
}

// speak(text, voiceId, apiKey) wrapped so a recording already made is returned as it was, marked reused.
function cached(speak, model, { folder = dir, remote = s3Store } = {}) {
  const parse = (raw) => { const v = JSON.parse(raw); return { audio: Buffer.from(v.audio, "base64"), alignment: v.alignment || null, reused: true }; };
  return async (text, voiceId, apiKey) => {
    const key = keyFor(text, voiceId, model), file = path.join(folder, `${key}.json`);
    const store = remote();
    try { return parse(fs.readFileSync(file, "utf8")); } catch { /* not on disk */ }
    if (store) { try { return parse(await store.get(key)); } catch { /* not stored yet */ } }
    const take = await speak(text, voiceId, apiKey);
    const body = JSON.stringify({ audio: take.audio.toString("base64"), alignment: take.alignment || null });
    try { fs.mkdirSync(folder, { recursive: true }); fs.writeFileSync(file, body); } catch (e) { console.warn(`[narration cache] disk: ${e.message}`); }
    if (store) { try { await store.put(key, body); } catch (e) { console.warn(`[narration cache] S3: ${e.message}`); } }
    return take;
  };
}

module.exports = { cached, keyFor };
