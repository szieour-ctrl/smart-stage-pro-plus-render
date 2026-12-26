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

// Words as a voice says them: "1234" is four, "floor-to-ceiling" is three.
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
  ["condition", /\bmove[- ]in[- ]ready\b|\bturn-?key\b|\bnothing (needs|to) (fixing|fix|repair|update)/i],
];
const ruledOut = (text, facts) => RULED_OUT.filter(([, re]) => re.test(untag(text)) && !re.test(facts)).map(([type]) => type);
const FORMULA = /^(some homes|there are homes|not every home|welcome to|imagine)\b/i;

function check(lines, plan, facts) {
  const problems = [];
  lines.forEach((l, i) => {
    const b = plan[i];
    if (l && b.role !== "address" && seconds(l, b.wpm) > b.available + 1e-9) {
      problems.push({ scene: i, type: "over budget", note: `${seconds(l, b.wpm).toFixed(1)} s spoken, ${b.available} s available (about ${b.maxWords} words)` });
    }
    for (const type of ruledOut(l, facts)) problems.push({ scene: i, type, note: "ruled out unless stated in the record or by the subscriber" });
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

// The verified listing address is not a claim to check. Anything said alongside it still is.
function isAddressClaim(claim, street) {
  const words = (t) => String(t || "").toLowerCase().match(/[a-z0-9]+/g) || [];
  const address = new Set([...words(street), ...words(addressLine(street))]);
  const said = words(claim);
  const number = words(street)[0];
  return said.includes(number) && said.every((w) => address.has(w) || ["address", "is", "this", "the", "property", "home", "at", "located", "street"].includes(w));
}

// Last resort after revisions. A line that is only too long is kept and reported as a timing
// conflict. A line with a factual problem is withheld and reported. Neither counts as silence.
const WARNINGS = (p) => p.type === "formulaic opening" || p.type.startsWith("three");
function settle(lines, plan, problems, cta = "Come see it.") {
  const out = lines.slice();
  const timing = [];
  const held = [];
  for (const i of new Set(problems.filter((p) => !WARNINGS(p)).map((p) => p.scene))) {
    const mine = problems.filter((p) => p.scene === i && !WARNINGS(p));
    const b = plan[i];
    if (b.role === "cta" && seconds(cta, b.wpm) <= b.available) { out[i] = cta; continue; }
    const factual = mine.filter((p) => !["over budget", "missing line", "no hook", "no call to action"].includes(p.type));
    if (factual.length) {
      out[i] = "";
      held.push({ scene: i + 1, role: b.role, reason: factual.map((p) => `${p.type}: ${p.note}`).join("; ") });
    } else if (untag(out[i])) {
      timing.push({ scene: i + 1, role: b.role, needs: +seconds(out[i], b.wpm).toFixed(1), available: b.available });
    } else {
      held.push({ scene: i + 1, role: b.role, reason: "no line was written" });
    }
  }
  return { lines: out, timing, held };
}

const EVIDENCE = `You establish what a property's photographs actually show. You get, for each scene, the DIGITALLY ENHANCED image used in the video, then that image's own original photographs when known, and separately other original photographs from the same listing. Every photograph has an id.
Only original photographs are evidence. Enhancement may add furniture, staging, lawn, planting, sky, sunset light or firelight, and may remove or repair things. A listing can hold photographs of different rooms or even different homes: cite a photograph only when it shows the same room.
For each permanent feature in the enhanced image give "shownIn" (ids of originals of that room that show it) and "contradictedBy" (ids of originals of that room that show something different in its place). Plain words, no guessed materials.
Return items: one object {"scenes": [{"id": scene id, "features": [{"feature": "...", "shownIn": [], "contradictedBy": []}], "enhancedOnly": ["furnishings and effects that no original shows"]}], "conflicts": [{"scene": id, "detail": "the subscriber detail", "why": "what the original photograph or property record shows instead"}]}.
Report a conflict only when the record or an original photograph really contradicts a subscriber detail.`;

const STRATEGY = `You are a real estate marketing strategist. Decide what makes this property marketable, what is worth saying aloud, and what the pictures say by themselves.
Facts you may use: the property record, what the subscriber states (confirmed facts: use them), and features listed as verified. Lifestyle benefits must follow from those facts. Unverified, contradicted and enhanced-only items are not facts about the property.
If a marketing direction is given it leads. Otherwise choose it from the evidence.
Choose one proposition and keep it from the first line to the last. Give each spoken scene one idea that moves that story on. Leave a scene's idea empty only where the picture should do the work on purpose, never more than two in a row.
Ask the subscriber something only when the answer would change what is factually safe to say or which marketing direction to take.
Return items: one object {"proposition": "one sentence", "marketable": ["strengths"], "say": ["what deserves narration"], "show": ["what the visuals carry without words"], "hook": "a short opening line specific to this property, within the first scene's maximum", "scenes": [{"id": id, "idea": "one idea, or empty for intentional silence"}], "questions": [{"question": "...", "affects": "factual accuracy" or "marketing direction", "changes": "what would change"}]}.`;

const WRITER = `You write narration for a real estate video whose pictures and camera moves are already choreographed. Tell one story about one property, built on the proposition; do not describe the photographs.
Each scene has a hard maximum number of spoken words ("1234" counts as four, "floor-to-ceiling" as three, a [pause] as one). Much shorter is good. Scenes listed as intentionally silent get "". Every other scene gets a line.
Scene 1 is the hook: specific to this property and carrying the proposition. Never open with "Some homes", "Welcome to" or "Imagine". For scene 1 also give "alternates": two shorter versions, each still carrying the whole proposition.
The address scene is filled in by the system: return "" for it.
The last scene is one call to action and nothing else.
State only facts you were given. No new materials, renovations, occupancy, warranties, condition, financial value or structural features. Never mention unverified, contradicted or enhanced-only items. Do not name a city or street; a neighborhood the subscriber described may be mentioned in their words.
It must sound like one person talking. Audio tags allowed: [warm] [conversational] [thoughtful] [confident] [emphasis] (at most 4 in total) and [pause] (at most 2).
Return items: one object per scene in order: {"id": scene id, "line": "...", "alternates": []}.`;

const SOURCES = `source is one of: record, subscriber, original (a verified feature), inference (a fair lifestyle benefit that follows from those), enhanced-only, unsupported.
A specific material, renovation, age, condition, view, layout or feature that the ledger does not state as verified is unsupported. Check each descriptive word: "beamed" is not supported by "tray ceiling", and "gazebo" is not supported by "pergola". An invitation to call, visit or tour is not a claim about the property.`;

const STRATEGY_AUDITOR = `You check a marketing strategy against a fact ledger before anyone writes from it. For every item with a factual claim or implied claim about the property, give its source.
${SOURCES}
For an enhanced-only or unsupported claim add "question" only if the subscriber's answer would change the factual content or the marketing direction.
Return items: {"item": the item key, "claim": "a few words", "source": "...", "question": "optional"}.`;

const AUDITOR = `You check a narration script against a fact ledger. List every factual claim or implied claim about the property in each line.
${SOURCES}
Items with a "candidate" number are alternative opening lines. For each candidate also return {"scene": 1, "candidate": n, "carriesProposition": true or false}: true only if the line still conveys the primary marketing proposition on its own.
Return items: {"scene": scene number starting at 1, "candidate": n for opening lines, "claim": "a few words", "source": "..."}.`;

const BAD = new Set(["enhanced-only", "unsupported"]);
const one = (a) => (Array.isArray(a) ? a[0] : a) || {};
const list = (v) => (Array.isArray(v) ? v : []);
const MATERIAL = new Set(["factual accuracy", "marketing direction"]);

// One model step: a bad or unusable reply is retried once, then the step fails. Every bad reply is logged.
async function step(ask, name, request, valid, errors) {
  for (let attempt = 1; ; attempt++) {
    try {
      const rows = await ask(request);
      if (!valid(rows)) throw Object.assign(new Error(`${name}: reply is missing required fields`), { raw: JSON.stringify(rows).slice(0, 2000) });
      return rows;
    } catch (err) {
      errors.push({ step: name, attempt, error: err.message, raw: err.raw || null });
      if (attempt === 2) throw err;
    }
  }
}

// Parent and root originals on record, plus the same-named original, are this image's lineage.
const lineageOf = (p) => [["parent", p.parent], ["root", p.root], ["paired", p.original]].filter(([, path]) => path)
  .map(([kind, path]) => ({ id: `${p.id}:${kind}`, kind, path }));

// Status is decided here, not by the model. Lineage outranks the listing's other originals.
function grade(feature, lineage, supporting) {
  const shown = list(feature.shownIn).map(String);
  const against = list(feature.contradictedBy).map(String);
  const own = (ids) => ids.filter((id) => lineage.has(id));
  const other = (ids) => ids.filter((id) => supporting.has(id));
  const out = (status, basis, cites) => ({ feature: String(feature.feature), status, basis, cites });
  if (own(against).length) return out("contradicted", "lineage", own(against));
  if (own(shown).length) return out("verified", "lineage", own(shown));
  if (other(against).length) return out("contradicted", "supporting", other(against));
  if (other(shown).length) return out("verified", "supporting", other(shown));
  return out("unverified", null, []);
}

// photos: [{ id, image, original, parent, root }] in playing order; supporting: [{ id, path }],
// the listing's other original photographs.
async function findEvidence({ photos, supporting = [], record, details, ask, errors = [] }) {
  const content = [{ type: "text", text: `Property record: ${record}\nSubscriber scene details: ${JSON.stringify(details || {})}` }];
  for (const p of photos) {
    content.push({ type: "text", text: `Scene ${p.id}, ENHANCED:` }, { type: "image", path: p.image });
    const lineage = lineageOf(p);
    if (!lineage.length) content.push({ type: "text", text: `Scene ${p.id} has no recorded original.` });
    for (const o of lineage) content.push({ type: "text", text: `Original ${o.id} (${o.kind} of scene ${p.id}):` }, { type: "image", path: o.path });
  }
  for (const o of supporting) content.push({ type: "text", text: `Other listing original ${o.id}:` }, { type: "image", path: o.path });
  const out = one(await step(ask, "evidence", { system: EVIDENCE, content, maxTokens: 12000 }, (r) => photos.every((p) => list(one(r).scenes).some((x) => String(x.id) === p.id)), errors));
  const others = new Set(supporting.map((o) => o.id));
  return {
    scenes: photos.map((p) => {
      const found = out.scenes.find((x) => String(x.id) === p.id);
      const own = new Set(lineageOf(p).map((o) => o.id));
      return { id: p.id, features: list(found.features).filter((f) => f && f.feature).map((f) => grade(f, own, others)), enhancedOnly: list(found.enhancedOnly) };
    }),
    conflicts: list(out.conflicts),
    errors,
  };
}

function strategyItems(s) {
  const items = { proposition: s.proposition };
  if (s.hook) items.hook = s.hook;
  for (const key of ["marketable", "say", "show"]) list(s[key]).forEach((t, i) => (items[`${key}.${i}`] = t));
  list(s.scenes).forEach((x) => { if (x && x.idea) items[`idea.${x.id}`] = x.idea; });
  return items;
}

// Removes every item with an unsupported claim so that it cannot reach the Writer.
function cleanStrategy(s, claims, facts) {
  const items = strategyItems(s);
  const removed = [];
  for (const [item, text] of Object.entries(items)) {
    const reasons = [...ruledOut(text, facts), ...claims.filter((c) => c.item === item && BAD.has(c.source)).map((c) => `${c.source}: ${c.claim}`)];
    if (reasons.length) removed.push({ item, text, reasons });
  }
  const gone = new Set(removed.map((r) => r.item));
  const keep = (key) => list(s[key]).filter((_, i) => !gone.has(`${key}.${i}`));
  const questions = [
    ...list(s.questions).filter((q) => q && MATERIAL.has(q.affects) && q.changes).map((q) => q.question),
    ...claims.filter((c) => BAD.has(c.source) && c.question).map((c) => c.question),
  ];
  return {
    strategy: {
      proposition: s.proposition,
      marketable: keep("marketable"), say: keep("say"), show: keep("show"),
      hook: gone.has("hook") ? "" : s.hook || "",
      // A removed idea is left to the Writer. It does not turn the scene silent.
      scenes: list(s.scenes).map((x) => (gone.has(`idea.${x.id}`) ? { id: x.id, idea: "(write from verified facts)" } : x)),
    },
    removed,
    questions: [...new Set(questions.filter(Boolean))],
    propositionRejected: gone.has("proposition"),
  };
}

// Silence is decided before writing: scenes the strategy left empty, never the hook,
// address or call to action, and never a third in a row.
function plannedSilence(strategy, scenes, plan) {
  const idea = new Map(list(strategy.scenes).map((x) => [String(x.id), String(x.idea || "").trim()]));
  let run = 0;
  return scenes.map((s, i) => {
    const quiet = plan[i].role === "body" && idea.get(s.id) === "" && run < 2;
    run = quiet ? run + 1 : 0;
    return quiet;
  });
}

// The longest opening line that keeps the proposition, the facts and the time. If none does,
// keep the shortest factual one that carries the proposition and let it be reported.
function pickHook(candidates) {
  const ok = candidates.filter((c) => c.factual && c.carries);
  const fits = ok.filter((c) => c.fits).sort((a, b) => b.words - a.words);
  if (fits.length) return { chosen: fits[0], conflict: false };
  if (ok.length) return { chosen: ok.slice().sort((a, b) => a.words - b.words)[0], conflict: false };
  return { chosen: null, conflict: true };
}

async function tell({ scenes, evidence, record, supplied, details, direction, street, ask }) {
  const errors = [];
  const plan = budgets(scenes.map((s) => s.seconds));
  // A contradicted detail never reaches the strategist or the writer.
  const conflicted = new Set(evidence.conflicts.map((c) => String(c.scene)));
  const ledger = {
    record,
    subscriber: [supplied, ...Object.entries(details || {}).filter(([id]) => !conflicted.has(id)).map(([id, d]) => `${id}: ${d}`)].filter(Boolean),
    scenes: scenes.map((s, i) => {
      const e = evidence.scenes.find((x) => String(x.id) === s.id) || {};
      const of = (status) => list(e.features).filter((f) => f.status === status).map((f) => f.feature);
      return { id: s.id, room: s.room, role: plan[i].role, maxWords: plan[i].maxWords, verified: of("verified"), unverified: of("unverified"), contradicted: of("contradicted"), enhancedOnly: e.enhancedOnly || [] };
    }),
  };
  const facts = `${record} ${ledger.subscriber.join(" ")}`;
  const brief = `${direction ? `Marketing direction from the subscriber: ${direction}` : "The subscriber gave no marketing direction."}\n\nLedger: ${JSON.stringify(ledger)}`;

  // Strategy, checked before anything is written from it.
  let checked, note = "";
  for (let round = 0; round < 2; round++) {
    const raw = one(await step(ask, "strategy", { system: STRATEGY, content: [{ type: "text", text: brief + note }], maxTokens: 3000 }, (r) => typeof one(r).proposition === "string" && one(r).proposition, errors));
    const claims = await step(ask, "strategy check", { system: STRATEGY_AUDITOR, content: [{ type: "text", text: `Ledger: ${JSON.stringify(ledger)}\n\nStrategy items: ${JSON.stringify(strategyItems(raw))}` }], maxTokens: 4000 }, Array.isArray, errors);
    const cleaned = cleanStrategy(raw, claims, facts);
    checked = { ...cleaned, removed: [...(checked ? checked.removed : []), ...cleaned.removed] };
    if (!checked.propositionRejected) break;
    note = `\n\nYour last proposition was rejected as unsupported: ${JSON.stringify(cleaned.removed.find((r) => r.item === "proposition").reasons)}. Choose one built only on allowed facts.`;
  }
  if (checked.propositionRejected) throw Object.assign(new Error("no supported marketing proposition"), { removed: checked.removed, errors });
  const { strategy } = checked;
  const silentByPlan = plannedSilence(strategy, scenes, plan);
  const address = addressLine(street);

  const write = async (previous, problems) => {
    const quiet = scenes.filter((_, i) => silentByPlan[i]).map((s) => s.id);
    const rows = await step(ask, "writer", {
      system: WRITER,
      content: [{ type: "text", text: `Strategy: ${JSON.stringify(strategy)}\n\nIntentionally silent scenes: ${JSON.stringify(quiet)}\n\nLedger: ${JSON.stringify(ledger)}${previous ? `\n\nYour previous script: ${JSON.stringify(previous)}\nRewrite to fix these, keeping the story whole: ${JSON.stringify(problems.map((p) => ({ scene: p.scene + 1, type: p.type, note: p.note })))}` : ""}` }],
      maxTokens: 2000,
    }, (r) => Array.isArray(r) && scenes.every((s) => r.some((a) => a && String(a.id) === s.id && typeof a.line === "string")), errors);
    const byId = new Map(rows.map((a) => [String(a.id), a]));
    const lines = scenes.map((s, i) => (plan[i].role === "address" ? address : silentByPlan[i] ? "" : byId.get(s.id).line.trim()));
    const hooks = [...new Set([lines[0], ...list(byId.get(scenes[0].id).alternates).map((t) => String(t || "").trim())].filter((t) => untag(t)))];
    return { lines, hooks };
  };

  const audit = async (draft) => {
    const script = [
      ...draft.hooks.map((l, n) => ({ scene: 1, candidate: n + 1, line: untag(l) })),
      ...draft.lines.map((l, i) => ({ scene: i + 1, line: untag(l) })).slice(1),
    ];
    const rows = await step(ask, "claim check", { system: AUDITOR, content: [{ type: "text", text: `Primary marketing proposition: ${strategy.proposition}\n\nLedger: ${JSON.stringify(ledger)}\n\nScript: ${JSON.stringify(script)}` }], maxTokens: 4000 },
      (r) => Array.isArray(r) && draft.hooks.every((_, n) => r.some((c) => c && c.candidate === n + 1 && typeof c.carriesProposition === "boolean")), errors);
    return rows.map((c) => (c.claim && isAddressClaim(c.claim, street) ? { ...c, source: "record" } : c));
  };

  // Chooses the opening line and lists what is still wrong with a checked draft.
  const judge = (draft, rows) => {
    const claims = rows.filter((c) => c && c.claim);
    const candidates = draft.hooks.map((line, n) => {
      // A scene 1 claim with no candidate number counts against every candidate.
      const bad = [...ruledOut(line, facts), ...claims.filter((c) => c.scene === 1 && (c.candidate === n + 1 || !c.candidate) && BAD.has(c.source)).map((c) => `${c.source}: ${c.claim}`)];
      return {
        line, words: spokenWords(line), fits: seconds(line, plan[0].wpm) <= plan[0].available,
        carries: rows.some((c) => c.scene === 1 && c.candidate === n + 1 && c.carriesProposition === true),
        factual: !bad.length, problems: bad, n: n + 1,
      };
    });
    const hook = pickHook(candidates);
    const lines = draft.lines.slice();
    lines[0] = hook.chosen ? hook.chosen.line : "";
    const kept = claims.filter((c) => c.scene !== 1 || (hook.chosen && (c.candidate === hook.chosen.n || !c.candidate)));
    const problems = [
      ...check(lines, plan, facts).filter((p) => !(p.scene === 0 && p.type === "no hook")),
      ...kept.filter((c) => c.scene > 1 && BAD.has(c.source) && plan[c.scene - 1] && lines[c.scene - 1])
        .map((c) => ({ scene: c.scene - 1, type: c.source, note: c.claim })),
      ...lines.flatMap((l, i) => (!untag(l) && !silentByPlan[i] && (plan[i].role === "body" || plan[i].role === "cta") && plan[i].maxWords ? [{ scene: i, type: "missing line", note: "this scene is meant to be spoken" }] : [])),
    ];
    if (!hook.chosen) {
      const factual = candidates.filter((c) => c.factual);
      problems.push({ scene: 0, type: factual.length ? "proposition missing" : "unsupported", note: factual.length ? "no opening line carries the proposition" : candidates.flatMap((c) => c.problems).join("; ") || "no opening line was written" });
    }
    return { lines, claims: kept, candidates, problems };
  };

  // Only a parsed and checked draft counts. A later failure keeps the last one.
  let draft = await write();
  let best = judge(draft, await audit(draft));
  const firstDraft = best.problems;
  let revisions = 0;
  let stopped = null;
  while (revisions < REVISIONS && best.problems.length) {
    try {
      const next = await write(best.lines, best.problems);
      best = judge(next, await audit(next));
      revisions++;
    } catch (err) {
      stopped = `revision ${revisions + 1} failed (${err.message}); kept the last checked draft`;
      break;
    }
  }

  const settled = settle(best.lines, plan, best.problems);
  const lines = settled.lines;
  const heldScenes = new Set(settled.held.map((h) => h.scene));
  const narration = lines.reduce((t, l, i) => t + seconds(l, plan[i].wpm), 0);
  const extension = plan.reduce((t, b, i) => t + Math.max(0, seconds(lines[i], b.wpm) - b.available), 0);
  return {
    status: settled.held.length ? "needs review" : settled.timing.length ? "timing conflict" : "ready",
    strategy, removedFromStrategy: checked.removed, questions: checked.questions,
    lines, plan, claims: best.claims.filter((c) => !heldScenes.has(c.scene)),
    hookCandidates: best.candidates, timingConflicts: settled.timing, held: settled.held,
    firstDraft, revisions, stopped, errors,
    silent: silentByPlan.flatMap((q, i) => (q ? [i + 1] : [])),
    words: lines.reduce((t, l) => t + spokenWords(l), 0),
    narrationSeconds: +narration.toFixed(1),
    plannedSeconds: scenes.reduce((t, s) => t + s.seconds, 0),
    extensionSeconds: +extension.toFixed(1),
  };
}

module.exports = { spokenWords, seconds, budgets, check, settle, addressLine, isAddressClaim, grade, cleanStrategy, plannedSilence, pickHook, findEvidence, tell };
