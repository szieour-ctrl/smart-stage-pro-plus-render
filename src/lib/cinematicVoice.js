// Records each confirmed line with character timings, so scene length and the camera's arrival
// on a feature follow the real voice. `request` is injectable; the default is a paid ElevenLabs call.
const https = require("https");
const fs = require("fs");
const path = require("path");
const { textForVoice } = require("./narrationGen");

// The closing "This is <street>." reaches the voice with the house number said as people say it; script and captions keep the digits.
const forVoice = (line) => {
  const m = line.match(/This is (\d+\s[^.]*)\./);
  return textForVoice(line, m && m[1]);
};

function elevenLabs({ text, voiceId, apiKey }) {
  const body = JSON.stringify({ text, model_id: "eleven_v4" });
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

const TAG = /\[[^\]]*\]/g;

// Seconds into the recording at which the cue phrase starts. Without timings, estimated from
// its place in the line. Audio tags are directions, not speech, so they are skipped.
function cueSeconds(text, cue, alignment, duration) {
  if (!cue) return null;
  const wanted = cue.toLowerCase().replace(/\s+/g, "");
  const chars = alignment && alignment.characters;
  const starts = alignment && alignment.character_start_times_seconds;
  if (chars && starts && chars.length === starts.length) {
    let spoken = "";
    const times = [];
    let inTag = false;
    chars.forEach((c, i) => {
      if (c === "[") inTag = true;
      else if (c === "]") inTag = false;
      else if (!inTag && c.trim()) {
        for (const unit of c.toLowerCase()) { spoken += unit; times.push(starts[i]); }
      }
    });
    const at = spoken.indexOf(wanted);
    if (at >= 0) return times[at];
  }
  const said = text.replace(TAG, "").replace(/\s+/g, "").toLowerCase();
  const at = said.indexOf(wanted);
  return at < 0 ? null : (at / said.length) * duration;
}

async function recordLines({ lines, voiceId, apiKey, workDir, probe, request = elevenLabs }) {
  const out = [];
  for (const [i, l] of lines.entries()) {
    if (!l.line) {
      out.push({ id: l.id, audioPath: null, seconds: 0, cueAt: null });
      continue;
    }
    const answer = await request({ text: forVoice(l.line), voiceId, apiKey });
    const audioPath = path.join(workDir, `line_${String(i).padStart(2, "0")}.mp3`);
    fs.writeFileSync(audioPath, Buffer.from(answer.audio_base64, "base64"));
    const seconds = await probe(audioPath);
    out.push({ id: l.id, audioPath, seconds, cueAt: cueSeconds(l.line, l.cue, answer.alignment, seconds) });
  }
  return out;
}

module.exports = { recordLines, cueSeconds };
