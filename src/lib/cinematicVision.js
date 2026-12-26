// Automatic feature identification: one vision call over the ordered photos.
// `ask` is injectable so tests (and anything without a paid key) can stand in for Claude.
const { askClaude } = require("./cinematicClaude");

// The six approved movement-only AI Motion prompts, used verbatim with nothing added.
const AI_MOTION_PROMPTS = {
  dolly_forward: "Slow, smooth cinematic forward dolly with natural parallax.",
  glide_right: "Smooth cinematic camera glide from left to right with natural parallax.",
  push_center: "Slow, smooth cinematic dolly push-in toward the center of the frame with natural parallax.",
  glide_left: "Slow, subtle cinematic camera glide from right to left.",
  diagonal_right: "Smooth cinematic diagonal dolly forward and to the right with natural parallax.",
  rise_push: "Gentle cinematic camera rise combined with a smooth forward push.",
};

const INSTRUCTIONS = `You are the camera director for a real estate video. For each photo, in the order given, report what the camera should care about.
Return ONLY a JSON array with one object per photo:
{"id": the photo id, "space": "interior" or "exterior", "room": short room name (same text for two photos of the same room),
 "summary": one sentence on the composition: what is in front, what is behind, where the light and lines lead,
 "features": 2 or 3 of the most worthwhile things to look at, most important first, each {"name": plain words, "box": [left, top, width, height] as fractions of the photo},
 "light": [x, y] of the brightest light source or window,
 "ai_score": 0-10, how much real depth a moving AI camera would reveal (open plans, kitchens, exteriors, strong foreground and background score high),
 "ai_motion": one of ${Object.keys(AI_MOTION_PROMPTS).join(", ")}}
Name only things that are visibly in the photo. Draw boxes tightly around the thing named.`;

const unit = (v) => Number.isFinite(v) && v >= 0 && v <= 1;

function cleanBox(box) {
  if (!Array.isArray(box) || box.length !== 4 || !box.every(unit)) return null;
  const [x, y] = box;
  const w = Math.min(box[2], 1 - x);
  const h = Math.min(box[3], 1 - y);
  return w > 0.02 && h > 0.02 ? [x, y, w, h] : null;
}

// Anything missing or malformed falls back to a safe default; the engine then uses its own framings.
function cleanAnswer(id, raw = {}) {
  const features = (Array.isArray(raw.features) ? raw.features : [])
    .map((f) => ({ name: String((f && f.name) || "").trim(), box: cleanBox(f && f.box) }))
    .filter((f) => f.name && f.box)
    .slice(0, 3);
  const score = Number(raw.ai_score);
  return {
    id,
    space: raw.space === "exterior" ? "exterior" : "interior",
    room: String(raw.room || "").trim().toLowerCase() || null,
    summary: String(raw.summary || "").replace(/\s+/g, " ").trim().slice(0, 300),
    features,
    light: Array.isArray(raw.light) && raw.light.length === 2 && raw.light.every(unit) ? raw.light : null,
    aiScore: Number.isFinite(score) ? Math.min(10, Math.max(0, score)) : 0,
    aiMotion: AI_MOTION_PROMPTS[raw.ai_motion] ? raw.ai_motion : "dolly_forward",
  };
}

async function identifyFeatures({ photos, apiKey, ask = askClaude }) {
  const content = [];
  for (const photo of photos) {
    content.push({ type: "text", text: `Photo id: ${photo.id}` });
    content.push({ type: "image", path: photo.image });
  }
  const answers = await ask({ system: INSTRUCTIONS, content, apiKey, maxTokens: 500 + 350 * photos.length });
  const byId = new Map((Array.isArray(answers) ? answers : []).map((a) => [String(a && a.id), a]));
  return photos.map((p) => cleanAnswer(p.id, byId.get(String(p.id))));
}

module.exports = { identifyFeatures, AI_MOTION_PROMPTS };
