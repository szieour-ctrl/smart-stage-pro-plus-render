// Writer V3 request builder. Offline test branch only: not wired to any route.
// Prompts, property data and subscriber text are supplied by the caller and passed through unchanged.
// Relationships come only from stored records or a subscriber fact. Nothing is matched or guessed.

const MI_OUTPUT = 'Output format: one JSON object with the keys "primaryProposition" (one string), "supportingThemes" (a list of {"theme","sceneIds"}), "propertyEvidence" (a list of feature IDs from the property data) and "narrativeProgression" (one {"sceneId","intent"} per scene, in order).';
const WRITER_OUTPUT = 'Output format: one JSON object {"scenes":[{"id":"...","narration":"..."}]} with one entry per scene, in order. Use an empty string where a scene has no narration. Scene 7 carries the address line, which the system inserts, so return an empty string for scene 7.';
const CLOSING = { role: "closing invitation", maxWords: 10 };
const MODEL = "claude-sonnet-4-6", IN = 3 / 1e6, OUT = 15 / 1e6, MI_TOKENS = 6000, WRITER_TOKENS = 2000;

const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const stem = (url) => (url ? String(url).split("?")[0].split("/").pop().replace(/\.[a-z0-9]+$/i, "") : null);

// scenes: [{ id, room, seconds, maxWords, features: [string] }] in playing order.
// records: stored staged image rows, matched to a scene by their own file name.
// sharedFeatures: [{ text, in: { sceneId: featureText } }], only for identities someone has confirmed.
function structure({ scenes, records = [], sharedFeatures = [] }) {
  const rooms = new Map();
  const shared = new Map();
  sharedFeatures.forEach((f, i) => {
    for (const [sceneId, text] of Object.entries(f.in)) {
      const scene = scenes.find((s) => s.id === sceneId);
      if (!scene || !scene.features.includes(text)) throw new Error(`shared feature not on scene ${sceneId}`);
      shared.set(`${sceneId}\n${text}`, `shared-${i + 1}`);
    }
  });
  const data = scenes.map((scene, i) => {
    const matches = records.filter((r) => stem(r.cloudinary_staged_url) === scene.id);
    if (matches.length > 1) throw new Error(`more than one record for scene ${scene.id}`);
    const row = matches[0] || {};
    const closeUp = !!(row.is_hero_shot && row.parent_room_label);
    const roomName = closeUp ? row.parent_room_label : row.room_type;
    const out = { id: scene.id, room: scene.room };
    if (roomName) {
      out.roomId = slug(roomName);
      rooms.set(out.roomId, roomName);
    }
    if (closeUp) out.closeUpOfRoomId = out.roomId;
    const source = row.source_asset_id || stem(row.cloudinary_original_url);
    if (source) out.sourcePhotoId = source;
    if (row.hero_parent_asset_id) out.parentAssetId = row.hero_parent_asset_id;
    out.features = scene.features.map((text, j) => ({ id: shared.get(`${scene.id}\n${text}`) || `s${i + 1}.f${j + 1}`, text }));
    return out;
  });
  return { rooms: [...rooms].map(([id, name]) => ({ id, name })), scenes: data };
}

// The last scene is the invitation.
function timing(scenes) {
  const plan = scenes.map((s, i) => ({ scene: i + 1, id: s.id, room: s.room, seconds: s.seconds,
    maxWords: i === scenes.length - 1 ? CLOSING.maxWords : s.maxWords, ...(i === scenes.length - 1 ? { role: CLOSING.role } : {}) }));
  return `Scene sequence and narration time (${scenes.reduce((t, s) => t + s.seconds, 0)} seconds in total):\n${JSON.stringify(plan)}`;
}

function context({ propertyRecord, subscriberFacts, ...rest }) {
  return `Property record: ${propertyRecord}\nSubscriber's property facts: ${subscriberFacts}\nVerified property features by scene:\n${JSON.stringify(structure(rest))}`;
}

const head = (direction) => (direction ? `Marketing direction from the subscriber: ${direction}\n\n` : "");
const miRequest = (input, direction) => ({ model: MODEL, max_tokens: MI_TOKENS, system: input.prompts.mi,
  user: `${head(direction)}${context(input)}\n\n${MI_OUTPUT}` });
const writerRequest = (input, direction, strategy) => ({ model: MODEL, max_tokens: WRITER_TOKENS, system: input.prompts.writer,
  user: `${head(direction)}Property marketing strategy:\n${strategy}\n\n${context(input)}\n\n${timing(input.scenes)}\n\n${WRITER_OUTPUT}` });

// Two calls per direction, one attempt each. send(body) resolves to { text, input_tokens, output_tokens }.
async function run(input, directions, { send, cap }) {
  const calls = [];
  let spent = 0;
  async function call(name, request) {
    const { user, system, ...body } = request;
    const reserve = (Buffer.byteLength(system + user) / 3 + 100) * IN + body.max_tokens * OUT;
    if (spent + reserve > cap) throw new Error(`cap: ${name} not sent`);
    const entry = { name, system, user, cost: reserve, assumed: true };
    calls.push(entry);
    spent += reserve;
    const reply = await send({ ...body, system, messages: [{ role: "user", content: user }] });
    const cost = reply.input_tokens * IN + reply.output_tokens * OUT;
    spent += cost - reserve;
    Object.assign(entry, reply, { cost, assumed: false });
    return reply.text;
  }
  const errors = [];
  for (const [i, direction] of directions.entries()) {
    try {
      const strategy = await call(`D${i + 1} marketing intelligence`, miRequest(input, direction));
      await call(`D${i + 1} cinematic writer`, writerRequest(input, direction, strategy));
    } catch (err) {
      errors.push(err.message);
    }
  }
  return { calls, spent, errors };
}

module.exports = { structure, timing, context, miRequest, writerRequest, run, MI_OUTPUT, WRITER_OUTPUT };
