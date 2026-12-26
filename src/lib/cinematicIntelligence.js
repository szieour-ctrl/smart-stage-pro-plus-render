// Property Marketing Intelligence: understand the whole property, then narrate it.
// For the text-only Writer test. Not called by any route or by cinematicProduction.js.
const { askClaude } = require("./cinematicClaude");
const { writeScript } = require("./cinematicScript");

const INTELLIGENCE = `You are a real estate marketing strategist. Study one whole property before any narration is written: its property record, the subscriber's Scene Details and what the camera sees in every scene.
Find why someone would want this home. Buyer motivations can be anything that moves people to buy real estate: pride of ownership, architectural distinction, financial value, a life transition, entertaining, convenience, flexible space, location, privacy, confidence from documented improvements, room to personalize, and others. These are examples, not a checklist; name the motivation this property actually supports, in your own words. Speak to housing needs and property benefits, never to a kind of person.
Use only facts given. Never invent a renovation, material, amenity, financial benefit or property characteristic.
If the subscriber gave a marketing direction, it leads: build the proposition around it and say plainly if the facts support only part of it. Otherwise choose the strongest one to three motivations.
Report every Scene Detail or property fact that disagrees with what the camera sees, so the subscriber can be asked.
Return ONLY a JSON array holding one object: [{"motivations": [{"name": "...", "evidence": ["fact and where it comes from"]}], "proposition": "one sentence, the primary reason to want this home", "themes": ["supporting idea"], "hook": "the idea the opening should plant", "arc": "how the story moves through the scenes in order", "conflicts": [{"scene": "scene id", "question": "what to ask the subscriber"}], "unsupported": ["any part of the subscriber's direction the facts do not support"]}]`;

const STORY = `
A marketing brief for the whole property comes first in the message. Narrate that brief, not the photographs:
- One story with one primary proposition. Use the themes to support it; do not try to say every benefit.
- Open on the hook. Each later line moves the argument on and connects to what came before.
- Say what a feature lets an owner do or why it matters. The viewer can already see what it looks like.
- Where the brief reports a conflict, leave the disputed fact out.
- The call to action follows from the proposition.`;

const sceneText = (s, i) => [
  `Scene ${i + 1}. Scene id: ${s.id} (${s.room || "room"}).`,
  `Features: ${s.features.map((f) => f.name).join("; ") || "none identified"}.`,
  s.summary ? `The camera sees: ${s.summary}` : "",
  s.details ? `Scene Details from the subscriber: ${s.details}` : "",
].filter(Boolean).join("\n");

async function marketingBrief({ scenes, propertyInfo, direction, apiKey, ask = askClaude, onUsage }) {
  const text = [
    propertyInfo ? `Property record: ${propertyInfo}` : "Property record: none available.",
    direction ? `Marketing direction from the subscriber: ${direction}` : "The subscriber gave no marketing direction.",
    ...scenes.map(sceneText),
  ].join("\n\n");
  const [brief] = await ask({ system: INTELLIGENCE, content: [{ type: "text", text }], apiKey, maxTokens: 4000, onUsage });
  if (!brief || !brief.proposition) throw new Error("no marketing brief returned");
  return brief;
}

// The current writer with the brief in front of it, so budgets, tags and cues stay identical.
async function writeStory({ scenes, propertyInfo, brief, apiKey, ask = askClaude, onUsage }) {
  const withBrief = (call) => ask({
    ...call,
    system: call.system + STORY,
    content: [{ type: "text", text: `Marketing brief: ${JSON.stringify(brief)}` }, ...call.content],
  });
  return writeScript({ scenes, propertyInfo, apiKey, ask: withBrief, onUsage });
}

module.exports = { marketingBrief, writeStory };
