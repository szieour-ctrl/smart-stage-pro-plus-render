// One cohesive script for the whole property, written before anything is rendered.
// The subscriber confirms it; recorded length then sets each scene's length.
const { askClaude } = require("./cinematicClaude");

const WORDS_PER_MINUTE = 130; // the pace narrationGen.js budgets for

const INSTRUCTIONS = `You write the narration for a real estate video. The pictures and camera moves are already choreographed; your words complement them.
Write one cohesive narrative about one property from the whole sequence given, not a separate description of each photo: connect the rooms, vary how lines open and what angle they take (how a space is used, flow from the last room, light, a detail), and never reuse a stock phrase. The viewer can already see the room, so add more than a description of it.
Use only the listed features, what the camera sees, the property information and the Scene Details. Never invent a property fact, improvement, renovation, material, age, size or view.
Scene Details are the subscriber's own selling points for that scene. Work them into that scene's line and keep their meaning; do not stretch them or add intensifiers ("remodeled" never becomes "completely remodeled").
Leave room to breathe: the word count is a maximum. A scene whose picture speaks for itself may have "line": "". Never leave more than two silent scenes in a row, and never leave a scene with Scene Details silent.
Never write the street address, city or state.
Each spoken line has a "cue": a short phrase copied exactly from that line which names the scene's first feature, so the camera can arrive on it as it is said. Name that feature in the first half of the line.
The lines are spoken by ElevenLabs v4 and must sound like one person talking, not an article read aloud. Put audio tags in them, using only [conversational] [emphasis] [warm] [thoughtful] [confident] (at most 5 across the whole script) and [pause] (at most 3, only at a natural breath). Never put tags inside words. Tags do not count as words.
The last scene's object also has "cta": one short closing call to action, a separate sentence from its line.
Return ONLY a JSON array with one object per scene, in order: [{"id": scene id, "line": "...", "cue": "..."}]`;

const words = (seconds) => Math.max(6, Math.round(((seconds - 0.6) / 60) * WORDS_PER_MINUTE));

// The tags and cap Agent Marketing uses for ElevenLabs v4.
const ALLOWED_TAGS = new Set(["conversational", "emphasis", "warm", "thoughtful", "confident", "pause"]);
const MAX_TAGS = 8;
const FALLBACK_CTA = "Reach out today to schedule your private showing.";

const oneLine = (text) => String(text || "").replace(/\s+/g, " ").trim();
const untagged = (text) => oneLine(String(text || "").replace(/\[[^\]]*\]/g, " "));

// Keeps allowed tags up to the cap across the whole script and drops the rest.
function tagKeeper() {
  let kept = 0;
  return (text) => oneLine(String(text || "").replace(/\[([^\]]*)\]/g, (m, name) => {
    const tag = name.trim().toLowerCase();
    return ALLOWED_TAGS.has(tag) && ++kept <= MAX_TAGS ? `[${tag}]` : "";
  }));
}

// scenes, in playing order: [{ id, room, features: [{name}], summary, seconds, details, current, suggestion }]
async function writeScript({ scenes, propertyInfo, apiKey, ask = askClaude, onUsage }) {
  const brief = scenes.map((s, i) => [
    `Scene ${i + 1} of ${scenes.length}. Scene id: ${s.id} (${s.room || "room"}), at most ${words(s.seconds)} words.`,
    `Features: ${s.features.map((f) => f.name).join("; ") || "none identified"}.`,
    s.summary ? `The camera sees: ${s.summary}` : "",
    s.details ? `Scene Details from the subscriber: ${s.details}` : "",
    s.current ? `Current line: ${s.current}` : "",
    s.suggestion ? `The subscriber suggests: ${s.suggestion}. Work it in within the word count.` : "",
  ].filter(Boolean).join("\n")).join("\n\n");
  const content = [{ type: "text", text: `${propertyInfo ? `Property information: ${propertyInfo}\n\n` : ""}${brief}` }];
  const answers = await ask({ system: INSTRUCTIONS, content, apiKey, maxTokens: 400 + 120 * scenes.length, onUsage });
  // Matched by id, never by position, so a missing line cannot shift the rest onto the wrong rooms.
  const byId = new Map((Array.isArray(answers) ? answers : []).map((a) => [String(a && a.id), a]));
  const keepTags = tagKeeper();
  return scenes.map((s, i) => {
    const answer = byId.get(String(s.id)) || {};
    const line = keepTags(answer.line);
    const cue = untagged(answer.cue);
    const out = { id: s.id, line, cue: cue && untagged(line).toLowerCase().includes(cue.toLowerCase()) ? cue : null };
    if (i === scenes.length - 1) out.cta = keepTags(answer.cta);
    return out;
  });
}

// The closing line ends: room text, the address sentence added by code (street only), then the call to action.
function withAddress(lines, address) {
  const street = String(address || "").split(",")[0].trim();
  if (!lines.length) return lines;
  return lines.map((l, i) => {
    if (i !== lines.length - 1) return l;
    const { cta, ...rest } = l;
    return { ...rest, line: [l.line, street ? `This is ${street}.` : "", cta || FALLBACK_CTA].filter(Boolean).join(" ") };
  });
}

module.exports = { writeScript, withAddress, words };
