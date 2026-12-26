// Records each confirmed line with character timings, so scene length and the camera's arrival
// on a feature follow the real voice. `request` is injectable; the default is a paid ElevenLabs call.
const https = require("https");
const fs = require("fs");
const path = require("path");

function elevenLabs({ text, voiceId, apiKey }) {
  const body = JSON.stringify({ text, model_id: "eleven_v3" });
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: "api.elevenlabs.io",
      path: `/v1/text-to-speech/${encodeURIComponent(voiceId)}/with-timestamps`,
      method: "POST",
      headers: { "xi-api-key": apiKey, "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const data = Buffer.concat(chunks).toString("utf8");
        if (res.statusCode !== 200) return reject(new Error(`ElevenLabs error (status ${res.statusCode}): ${data.slice(0, 200)}`));
        try { resolve(JSON.parse(data)); } catch (err) { reject(err); }
      });
    });
    req.setTimeout(120000, () => req.destroy(new Error("voice call timed out")));
    req.on("error", reject);
    req.end(body);
  });
}

// Seconds into the recording at which the cue phrase starts. Without timings, estimated from
// its place in the line.
function cueSeconds(text, cue, alignment, duration) {
  if (!cue) return null;
  const chars = alignment && alignment.characters;
  const starts = alignment && alignment.character_start_times_seconds;
  if (chars && starts && chars.length === starts.length) {
    const spoken = chars.join("").toLowerCase();
    const at = spoken.indexOf(cue.toLowerCase());
    if (at >= 0) {
      let seen = 0;
      for (let i = 0; i < chars.length; i++) {
        if (seen >= at) return starts[i];
        seen += chars[i].length;
      }
    }
  }
  const at = text.toLowerCase().indexOf(cue.toLowerCase());
  return at < 0 ? null : (at / text.length) * duration;
}

async function recordLines({ lines, voiceId, apiKey, workDir, probe, request = elevenLabs }) {
  const out = [];
  for (const [i, l] of lines.entries()) {
    if (!l.line) {
      out.push({ id: l.id, audioPath: null, seconds: 0, cueAt: null });
      continue;
    }
    const answer = await request({ text: l.line, voiceId, apiKey });
    const audioPath = path.join(workDir, `line_${String(i).padStart(2, "0")}.mp3`);
    fs.writeFileSync(audioPath, Buffer.from(answer.audio_base64, "base64"));
    const seconds = await probe(audioPath);
    out.push({ id: l.id, audioPath, seconds, cueAt: cueSeconds(l.line, l.cue, answer.alignment, seconds) });
  }
  return out;
}

module.exports = { recordLines, cueSeconds, elevenLabs };
