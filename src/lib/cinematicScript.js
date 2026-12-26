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
Return ONLY a JSON array with one object per scene, in order: [{"id": scene id, "line": "...", "cue": "..."}]`;

const words = (seconds) => Math.max(6, Math.round(((seconds - 0.6) / 60) * WORDS_PER_MINUTE));

const oneLine = (text) => String(text || "").replace(/\[[^\]]*\]/g, "").replace(/\s+/g, " ").trim();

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
  return scenes.map((s) => {
    const answer = byId.get(String(s.id)) || {};
    const line = oneLine(answer.line);
    const cue = oneLine(answer.cue);
    return { id: s.id, line, cue: cue && line.toLowerCase().includes(cue.toLowerCase()) ? cue : null };
  });
}

// The address sentence is added by code, street only, to the closing line (as narrationGen.js does).
function withAddress(lines, address) {
  const street = String(address || "").split(",")[0].trim();
  if (!street || !lines.length) return lines;
  return lines.map((l, i) => (i === lines.length - 1 ? { ...l, line: `${l.line} This is ${street}.`.trim() } : l));
}

module.exports = { writeScript, withAddress, words };
