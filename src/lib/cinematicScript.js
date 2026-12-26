// One cohesive script for the whole property, written before anything is rendered.
// The subscriber confirms it; recorded length then sets each scene's length.
const { askClaude } = require("./cinematicClaude");

const WORDS_PER_MINUTE = 130; // the pace narrationGen.js budgets for

const INSTRUCTIONS = `You write the narration for a real estate video, one line per scene, in scene order.
It is one story about one property, not a caption per photo: connect rooms, vary how lines open and what angle they take (how a space is used, flow from the last room, light, a detail), and never reuse a stock phrase. The viewer can already see the room, so add more than a description of it.
Use only the features listed for a scene and the facts in Room Details. Never invent a feature, renovation, material, size or view.
Never write the street address, city or state.
Each line has a "cue": a short phrase copied exactly from that line which names the scene's first feature, so the camera can arrive on it as it is said. Name that feature in the first half of the line.
Aim for the word count given for each scene.
Return ONLY a JSON array: [{"id": scene id, "line": "...", "cue": "..."}]`;

const words = (seconds) => Math.max(6, Math.round(((seconds - 0.6) / 60) * WORDS_PER_MINUTE));

const oneLine = (text) => String(text || "").replace(/\[[^\]]*\]/g, "").replace(/\s+/g, " ").trim();

// scenes: [{ id, room, features: [{name}], seconds, roomDetails, current, suggestion }]
async function writeScript({ scenes, roomDetails, apiKey, ask = askClaude }) {
  const brief = scenes.map((s) => [
    `Scene id: ${s.id} (${s.room || "room"}), about ${words(s.seconds)} words.`,
    `Features: ${s.features.map((f) => f.name).join("; ") || "none identified"}.`,
    s.current ? `Current line: ${s.current}` : "",
    s.suggestion ? `The subscriber suggests: ${s.suggestion}. Work it in within the word count.` : "",
  ].filter(Boolean).join("\n")).join("\n\n");
  const content = [{ type: "text", text: `${roomDetails ? `Room Details from the subscriber: ${roomDetails}\n\n` : ""}${brief}` }];
  const answers = await ask({ system: INSTRUCTIONS, content, apiKey, maxTokens: 400 + 120 * scenes.length });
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
