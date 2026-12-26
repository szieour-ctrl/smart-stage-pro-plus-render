// Property Marketing Intelligence V2 (experiment, not wired to any route).
// evidence -> strategy -> narration -> deterministic checks + claim audit -> revision.
const WPM = 130; // body narration
const CLOSE_WPM = 115; // address and CTA read slower (measured on real renders, see narrationGen.js)
const AIR = 0.6; // lead plus tail, as planner.py NARRATION_AIR
const OPENING_WAIT = 1.7; // OPENING_HOLD - VOICE_LEAD
const CLOSING_TAIL = 2.7; // CLOSING_HOLD - VOICE_LEAD
const PAUSE = 0.5;
const REVISIONS = 2;

const untag = (t) => String(t || "").replace(/\[[^\]]*\]/g, " ").replace(/\s+/g, " ").trim();
const ABBREVIATIONS = { dr: "Drive", st: "Street", n: "North", s: "South", ct: "Court", ave: "Avenue" };

// Words as a voice says them: "4533" is four, "floor-to-ceiling" is three.
function spokenWords(text) {
  return untag(text).split(/[\s\-—–]+/).filter((w) => /[A-Za-z0-9]/.test(w)).reduce((n, w) => {
    const digits = w.replace(/[^0-9]/g, "");
    return n + (digits.length > 1 ? Math.min(digits.length, 5) : 1);
  }, 0);
}
const seconds = (text, wpm = WPM) => (spokenWords(text) / wpm) * 60 + (String(text || "").match(/\[pause\]/g) || []).length * PAUSE;

const addressLine = (street) => `This is ${String(street).split(",")[0].split(/\s+/).map((w) => ABBREVIATIONS[w.toLowerCase()] || w).join(" ")}.`;

// Roles: the first scene carries the hook, the next to last the address, the last only the CTA.
function budgets(planned) {
  const last = planned.length - 1;
  return planned.map((s, i) => {
    const role = i === last ? "cta" : i === last - 1 ? "address" : i === 0 ? "hook" : "body";
    const hold = i === 0 ? OPENING_WAIT : i === last ? CLOSING_TAIL : 0;
    const available = Math.max(0, +(s - AIR - hold).toFixed(2));
    const wpm = role === "cta" || role === "address" ? CLOSE_WPM : WPM;
    return { role, planned: s, available, maxWords: Math.floor((available / 60) * wpm + 1e-9), wpm };
  });
}

// Claims the brief rules out unless the record or the subscriber states them.
const RULED_OUT = [
  ["warranty", /\bwarrant/i],
  ["occupancy", /\b(no one|nobody)\b[^.]*\blived\b|\bnever (been )?(lived|occupied)\b|\bfirst owner/i],
  ["financial value", /\b(price[ds]?|pricing|costs?|premium|afford\w*|equity|invest\w*|value[ds]?|savings?)\b/i],
];
const FORMULA = /^(some homes|there are homes|not every home|welcome to|imagine)\b/i;

function check(lines, plan, facts) {
  const problems = [];
  lines.forEach((l, i) => {
    const b = plan[i];
    if (l && b.role !== "address" && seconds(l, b.wpm) > b.available + 1e-9) {
      problems.push({ scene: i, type: "over budget", note: `${spokenWords(l)} spoken words, maximum ${b.maxWords}` });
    }
    for (const [type, re] of RULED_OUT) if (re.test(untag(l)) && !re.test(facts)) problems.push({ scene: i, type, note: "ruled out unless stated in the record or by the subscriber" });
  });
  if (FORMULA.test(untag(lines[0]))) problems.push({ scene: 0, type: "formulaic opening", note: "open on something only this property has" });
  if (!untag(lines[0])) problems.push({ scene: 0, type: "no hook", note: "the first scene needs the hook" });
  if (!untag(lines[lines.length - 1])) problems.push({ scene: lines.length - 1, type: "no call to action", note: "the last scene needs it" });
  let silent = 0;
  lines.forEach((l, i) => {
    silent = untag(l) ? 0 : silent + 1;
    if (silent === 3) problems.push({ scene: i, type: "three silent scenes in a row", note: "give one of them a short line" });
  });
  return problems;
}

// Last resort after revisions: a whole line goes silent, never a sentence cut in half.
function settle(lines, plan, problems, fallback) {
  const out = lines.slice();
  const dropped = [];
  for (const i of new Set(problems.filter((p) => p.type !== "formulaic opening" && !p.type.startsWith("no ") && !p.type.startsWith("three")).map((p) => p.scene))) {
    const role = plan[i].role;
    out[i] = role === "cta" ? fallback.cta : role === "hook" ? fallback.hook : "";
    dropped.push(i);
  }
  return { lines: out, dropped };
}

const EVIDENCE = `You establish what a property's photographs actually prove. For each scene you get the ORIGINAL photograph when one exists, then the DIGITALLY ENHANCED image shown in the video.
Only original photographs are evidence. Enhancement may add furniture, staging, lawn, planting, sky, sunset light or firelight, and may remove or repair things.
Return ONLY a JSON array holding one object: {"scenes": [{"id": scene id, "proven": ["permanent features visible in the original, plain words, no guessed materials"], "enhancedOnly": ["things visible in the enhanced image that the original does not show"]}], "conflicts": [{"scene": id, "detail": "the subscriber detail", "why": "what the original photograph or property record shows instead"}]}
A scene marked NO ORIGINAL is a recomposed image: list as proven only what another original photograph of this home also shows.
Report a conflict only when the record or an original photograph really contradicts a subscriber detail. A detail that simply cannot be seen is not a conflict.`;

const STRATEGY = `You are a real estate marketing strategist. Decide what makes this property marketable, what is worth saying aloud, and what the pictures say by themselves.
Facts you may use: the property record, what the subscriber states (confirmed facts: use them, do not set them aside as unverified), and features proven by original photographs. Lifestyle benefits must follow from those facts. Enhanced-only items are not facts about the property.
If a marketing direction is given it leads. Otherwise choose it from the evidence.
Choose one proposition and keep it from the first line to the last. Give each spoken scene one idea that moves that story on. Leave scenes silent where the picture does the work, never more than two in a row.
Return ONLY a JSON array holding one object: {"proposition": "one sentence", "marketable": ["strengths"], "say": ["what deserves narration"], "show": ["what the visuals carry without words"], "hook": "a short opening line specific to this property, within the first scene's maximum", "scenes": [{"id": id, "idea": "one idea, or empty for silence"}], "questions": ["only questions whose answer would change the narration"]}`;

const WRITER = `You write narration for a real estate video whose pictures and camera moves are already choreographed. Tell one story about one property, built on the proposition; do not describe the photographs.
Each scene has a hard maximum number of spoken words ("4533" counts as four, "floor-to-ceiling" as three, a [pause] as one). Much shorter is good. Use "" where the plan leaves a scene silent.
Scene 1 is the hook: specific to this property. Never open with "Some homes", "Welcome to" or "Imagine".
The address scene is filled in by the system: return "" for it.
The last scene is one call to action and nothing else.
State only facts you were given. No new materials, renovations, occupancy, warranties, condition, financial value or structural features. Never mention enhanced-only items. Do not name a city or street; a neighborhood the subscriber described may be mentioned in their words.
It must sound like one person talking. Audio tags allowed: [warm] [conversational] [thoughtful] [confident] [emphasis] (at most 4 in total) and [pause] (at most 2).
Return ONLY a JSON array with one object per scene in order: [{"id": scene id, "line": "..."}]`;

const AUDITOR = `You check a narration script against a fact ledger. List every factual claim or implied claim about the property in each line.
source is one of: record, subscriber, original (proven by an original photograph), inference (a fair lifestyle benefit that follows from those), enhanced-only, unsupported.
A specific material, renovation, age, condition, view, layout or feature that the ledger does not state is unsupported.
Return ONLY a JSON array of {"scene": scene number starting at 1, "claim": "a few words", "source": "..."}.`;

const BAD = new Set(["enhanced-only", "unsupported"]);
const one = (a) => (Array.isArray(a) ? a[0] : a) || {};

// photos: [{ id, image, original }] in playing order; image and original are local paths.
async function findEvidence({ photos, record, details, ask }) {
  const content = [{ type: "text", text: `Property record: ${record}\nSubscriber scene details: ${JSON.stringify(details || {})}` }];
  for (const p of photos) {
    content.push({ type: "text", text: `Scene ${p.id}${p.original ? "" : " (NO ORIGINAL)"}` });
    if (p.original) content.push({ type: "text", text: "ORIGINAL:" }, { type: "image", path: p.original });
    content.push({ type: "text", text: "ENHANCED:" }, { type: "image", path: p.image });
  }
  const out = one(await ask({ system: EVIDENCE, content, maxTokens: 6000 }));
  if (!Array.isArray(out.scenes)) throw new Error("no evidence returned");
  return { scenes: out.scenes, conflicts: out.conflicts || [] };
}

async function tell({ scenes, evidence, record, supplied, details, direction, street, ask }) {
  const plan = budgets(scenes.map((s) => s.seconds));
  // A contradicted detail never reaches the strategist or the writer.
  const conflicted = new Set(evidence.conflicts.map((c) => String(c.scene)));
  const ledger = {
    record,
    subscriber: [supplied, ...Object.entries(details || {}).filter(([id]) => !conflicted.has(id)).map(([id, d]) => `${id}: ${d}`)].filter(Boolean),
    scenes: scenes.map((s, i) => {
      const e = evidence.scenes.find((x) => String(x.id) === s.id) || {};
      return { id: s.id, room: s.room, role: plan[i].role, maxWords: plan[i].maxWords, proven: e.proven || [], enhancedOnly: e.enhancedOnly || [] };
    }),
  };
  const text = `${direction ? `Marketing direction from the subscriber: ${direction}` : "The subscriber gave no marketing direction."}\n\nLedger: ${JSON.stringify(ledger)}`;
  const strategy = one(await ask({ system: STRATEGY, content: [{ type: "text", text }], maxTokens: 3000 }));
  if (!strategy.proposition) throw new Error("no strategy returned");
  const facts = `${record} ${ledger.subscriber.join(" ")}`;
  const address = addressLine(street);
  const fallback = { cta: "Come see it.", hook: "" };

  const write = async (previous, problems) => {
    const answers = await ask({
      system: WRITER,
      content: [{ type: "text", text: `Strategy: ${JSON.stringify(strategy)}\n\nLedger: ${JSON.stringify(ledger)}${previous ? `\n\nYour previous script: ${JSON.stringify(previous)}\nRewrite to fix these, keeping the story whole. Say less rather than cramming: ${JSON.stringify(problems.map((p) => ({ scene: p.scene + 1, type: p.type, note: p.note })))}` : ""}` }],
      maxTokens: 2000,
    });
    const byId = new Map((Array.isArray(answers) ? answers : []).map((a) => [String(a && a.id), String((a && a.line) || "").trim()]));
    return scenes.map((s, i) => (plan[i].role === "address" ? address : byId.get(s.id) || ""));
  };
  const audit = async (lines) => {
    const claims = await ask({ system: AUDITOR, content: [{ type: "text", text: `Ledger: ${JSON.stringify(ledger)}\n\nScript: ${JSON.stringify(lines.map((l, i) => ({ scene: i + 1, line: untag(l) })))}` }], maxTokens: 4000 });
    return (Array.isArray(claims) ? claims : []).filter((c) => c && c.claim);
  };
  const problemsOf = (lines, claims) => [
    ...check(lines, plan, facts),
    ...claims.filter((c) => BAD.has(c.source) && plan[c.scene - 1] && plan[c.scene - 1].role !== "address" && lines[c.scene - 1])
      .map((c) => ({ scene: c.scene - 1, type: c.source, note: c.claim })),
  ];

  let lines = await write();
  let claims = await audit(lines);
  let problems = problemsOf(lines, claims);
  const history = [{ problems }];
  for (let r = 0; r < REVISIONS && problems.length; r++) {
    lines = await write(lines, problems);
    claims = await audit(lines);
    problems = problemsOf(lines, claims);
    history.push({ problems });
  }
  const settled = settle(lines, plan, problems, fallback);
  lines = settled.lines;
  claims = claims.filter((c) => !settled.dropped.includes(c.scene - 1));
  const narration = lines.reduce((t, l, i) => t + seconds(l, plan[i].wpm), 0);
  const extension = plan.reduce((t, b, i) => t + Math.max(0, seconds(lines[i], b.wpm) - b.available), 0);
  return {
    strategy, lines, plan, claims,
    firstDraft: history[0].problems, revisions: history.length - 1, dropped: settled.dropped,
    remaining: check(lines, plan, facts),
    silent: lines.flatMap((l, i) => (untag(l) ? [] : [i + 1])),
    words: lines.reduce((t, l) => t + spokenWords(l), 0),
    narrationSeconds: +narration.toFixed(1),
    plannedSeconds: scenes.reduce((t, s) => t + s.seconds, 0),
    extensionSeconds: +extension.toFixed(1),
  };
}

module.exports = { spokenWords, seconds, budgets, check, settle, addressLine, findEvidence, tell };
