const test = require("node:test");
const assert = require("node:assert");
const v2 = require("../src/lib/cinematicIntelligenceV2");

test("counts words as spoken", () => {
  assert.equal(v2.spokenWords("[warm] This is 1200 Example Drive."), 8);
  assert.equal(v2.spokenWords("Floor-to-ceiling cabinetry [pause] here."), 5);
  assert.equal(v2.addressLine("1200 N Sample Oak Dr"), "This is 1200 North Sample Oak Drive.");
});

test("budgets leave room for the holds, the address and the CTA", () => {
  const plan = v2.budgets([7, 7, 5, 6, 7]);
  assert.deepEqual(plan.map((b) => b.role), ["hook", "body", "body", "address", "cta"]);
  assert.deepEqual(plan.map((b) => b.maxWords), [10, 13, 9, 10, 7]);
  for (const s of [5, 6, 7]) assert.ok(v2.seconds(v2.addressLine("1200 Example Dr"), 115) <= v2.budgets([7, s, 6])[1].available, `address fits ${s}s`);
});

test("flags over-length, formula openings and ruled-out claims; subscriber facts pass", () => {
  const plan = v2.budgets([7, 7, 7, 6]);
  const lines = ["Some homes are built to last and keep on giving for years and years.", "A warranty covers it all.", "This is 1 Elm Street.", ""];
  const types = v2.check(lines, plan, "built 2022").map((p) => p.type);
  for (const t of ["over budget", "formulaic opening", "warranty", "no call to action"]) assert.ok(types.includes(t), t);
  assert.ok(!v2.check(["Priced to move.", "", "", "Call."], plan, "price reduced").some((p) => p.type === "financial value"));
});

const { extractJson, readReply, askStructured } = require("../src/lib/intelligenceReply");

const scenes = (n = 5) => "abcde".slice(0, n).split("").map((id) => ({ id, room: id, seconds: 7 }));
const none = { scenes: [], conflicts: [] };
const LONG = "word ".repeat(30).trim();

// A scripted model. Each handler gets the request text and returns rows (or throws).
function model({ strategy, strategyCheck, writer, audit } = {}) {
  const seen = { strategy: [], strategyCheck: [], writer: [], audit: [] };
  const ask = async ({ system, content }) => {
    const text = content[0].text;
    const kind = system.startsWith("You are a real estate") ? "strategy" : system.startsWith("You check a marketing") ? "strategyCheck" : system.startsWith("You write") ? "writer" : "audit";
    seen[kind].push(text);
    const n = seen[kind].length;
    if (kind === "strategy") return strategy ? strategy(n, text) : [{ proposition: "Oaks shade a quiet single-level home." }];
    if (kind === "strategyCheck") return strategyCheck ? strategyCheck(n, text) : [];
    if (kind === "writer") return writer ? writer(n, text) : script();
    if (audit) return audit(n, text);
    return verdicts(text);
  };
  return { ask, seen };
}
const script = (over = {}) => {
  const lines = { a: "Oaks shade this quiet home.", b: "Everything on one level.", c: "Light fills the room.", d: "", e: "Come see it.", ...over.lines };
  return Object.entries(lines).map(([id, line]) => ({ id, line, alternates: id === "a" ? over.alternates || [] : [] }));
};
// Marks every opening candidate as carrying the proposition unless told otherwise.
const verdicts = (text, carries = () => true, claims = []) => {
  const items = JSON.parse(text.split("Script: ")[1]);
  return [...items.filter((x) => x.candidate).map((x) => ({ scene: 1, candidate: x.candidate, carriesProposition: carries(x.line) })), ...claims];
};
const run = (m, extra = {}) => v2.tell({ scenes: scenes(), evidence: none, record: "built 1990", street: "12 Elm St", ask: m.ask, ...extra });

// Fix 1: opening hook
test("hook: the longest alternate that fits and keeps the proposition is used", async () => {
  const m = model({ writer: () => script({ lines: { a: LONG }, alternates: ["Oaks shade a quiet single-level home.", "Quiet oaks."] }), audit: (n, t) => verdicts(t, (l) => l !== "Quiet oaks.") });
  const r = await run(m);
  assert.equal(r.lines[0], "Oaks shade a quiet single-level home.");
  assert.equal(r.status, "ready");
});

test("hook: when nothing fits it is kept and a timing conflict is flagged", async () => {
  const m = model({ writer: () => script({ lines: { a: LONG }, alternates: ["word ".repeat(20).trim()] }) });
  const r = await run(m);
  assert.equal(r.status, "timing conflict");
  assert.equal(v2.spokenWords(r.lines[0]), 20);
  assert.equal(r.timingConflicts[0].scene, 1);
  assert.ok(r.extensionSeconds > 0);
  assert.ok(!r.silent.includes(1));
});

test("hook: a short line that drops the proposition does not replace the hook", async () => {
  const m = model({ writer: () => script({ lines: { a: LONG }, alternates: ["Nice."] }), audit: (n, t) => verdicts(t, (l) => l !== "Nice.") });
  const r = await run(m);
  assert.equal(r.lines[0], LONG);
  assert.equal(r.status, "timing conflict");
});

test("hook: no factual line means held for review, not silent; long body lines are kept too", async () => {
  const unsupported = model({ audit: (n, t) => verdicts(t, () => true, [{ scene: 1, candidate: 1, claim: "quartz", source: "unsupported" }]) });
  const held = await run(unsupported);
  assert.equal(held.status, "needs review");
  assert.equal(held.held[0].scene, 1);
  assert.ok(!held.silent.includes(1));
  const unnumbered = await run(model({ audit: (n, t) => verdicts(t, () => true, [{ scene: 1, claim: "quartz", source: "unsupported" }]) }));
  assert.equal(unnumbered.held[0].scene, 1);
  const long = await run(model({ writer: () => script({ lines: { b: LONG } }) }));
  assert.equal(long.lines[1], LONG);
  assert.equal(long.status, "timing conflict");
});

test("silence is only what the plan chose; the writer cannot add or remove it", async () => {
  const m = model({ strategy: () => [{ proposition: "p", scenes: [{ id: "a", idea: "" }, { id: "b", idea: "" }, { id: "c", idea: "light" }] }], writer: () => script({ lines: { b: "Should not be said.", c: "" } }) });
  const r = await run(m);
  assert.deepEqual(r.silent, [2]);
  assert.equal(r.lines[1], "");
  assert.equal(r.held[0].scene, 3);
  assert.ok(r.lines[0], "the hook is never planned silent");
});

// Fix 2: strategy validation
test("strategy: unsupported claims never reach the writer; only material questions are kept", async () => {
  const m = model({
    strategy: () => [{ proposition: "A quiet single-level home.", say: ["Still under warranty", "A wood-burning fireplace", "One level"], show: ["Move-in ready rooms"], hook: "Priced to move.", scenes: [{ id: "b", idea: "wood-burning fire" }],
      questions: [{ question: "How many floors?", affects: "factual accuracy", changes: "single-level claim" }, { question: "What colour is the mailbox?", affects: "other", changes: "nothing" }] }],
    strategyCheck: () => [{ item: "say.1", claim: "wood-burning", source: "unsupported", question: "Is the fireplace wood-burning?" }, { item: "idea.b", claim: "wood-burning", source: "unsupported" }],
  });
  const r = await run(m);
  for (const word of ["warranty", "wood-burning", "Move-in ready", "Priced"]) assert.ok(m.seen.writer.every((t) => !t.includes(word)), word);
  assert.deepEqual(r.strategy.say, ["One level"]);
  assert.equal(r.strategy.scenes[0].idea, "(write from verified facts)");
  assert.deepEqual(r.questions, ["How many floors?", "Is the fireplace wood-burning?"]);
});

test("strategy: an unsupported proposition is rewritten once, then the version fails", async () => {
  const bad = model({ strategy: () => [{ proposition: "A warranty backs this home." }] });
  await assert.rejects(run(bad), /no supported marketing proposition/);
  assert.equal(bad.seen.strategy.length, 2);
  assert.equal(bad.seen.writer.length, 0);
});

// Fix 3: response parsing
test("parsing: audio tags, brackets and surrounding text are handled", () => {
  const rows = [{ id: "a", line: "Oaks [pause] and \"shade\" ] here }" }];
  const text = `I kept one [pause] in scene 2 [see note].\n${JSON.stringify(rows)}\nDone [1].`;
  assert.deepEqual(extractJson(text), rows);
  assert.deepEqual(readReply({ content: [{ type: "text", text }] }), rows);
  assert.deepEqual(readReply({ content: [{ type: "tool_use", input: { items: rows } }] }), rows);
  assert.throws(() => readReply({ content: [{ type: "text", text: "no [pause] data" }] }), /no readable JSON/);
  assert.throws(() => readReply({ stop_reason: "max_tokens", content: [] }), /cut off/);
});

test("parsing: the request forces a structured reply", async () => {
  let body;
  await askStructured({ system: "s", content: [{ type: "text", text: "t" }], maxTokens: 10, apiKey: "test", transport: async (b) => { body = b; return { content: [{ type: "tool_use", input: { items: [] } }] }; } });
  assert.equal(body.tool_choice.name, "submit");
});

test("parsing: one retry, then the last checked draft is kept", async () => {
  const once = model({ writer: (n) => { if (n === 1) throw new Error("bad reply"); return script(); } });
  const ok = await run(once);
  assert.equal(once.seen.writer.length, 2);
  assert.equal(ok.errors.length, 1);
  const broken = model({ writer: (n) => { if (n > 1) throw Object.assign(new Error("bad reply"), { raw: "x" }); return script({ lines: { b: LONG } }); } });
  const r = await run(broken);
  assert.equal(broken.seen.writer.length, 3);
  assert.equal(r.lines[1], LONG);
  assert.match(r.stopped, /kept the last checked draft/);
  assert.equal(r.errors[0].raw, "x");
});

test("parsing: a partial script or missing hook verdict is not a valid reply", async () => {
  await assert.rejects(run(model({ writer: () => [{ id: "a", line: "Only one." }] })), /missing required fields/);
  await assert.rejects(run(model({ audit: () => [] })), /missing required fields/);
});

// Fix 4: photo verification
test("photos: lineage outranks other listing originals", () => {
  const own = new Set(["s:parent"]), other = new Set(["x", "y"]);
  const g = (shownIn, contradictedBy) => v2.grade({ feature: "f", shownIn, contradictedBy }, own, other);
  assert.deepEqual([g(["s:parent"], ["x"]).status, g(["s:parent"], ["x"]).basis], ["verified", "lineage"]);
  assert.equal(g(["x"], ["s:parent"]).status, "contradicted");
  assert.deepEqual([g(["x"], []).status, g(["x"], []).basis], ["verified", "supporting"]);
  assert.equal(g(["x"], ["y"]).status, "contradicted");
  assert.equal(g(["not-a-photo"], []).status, "unverified");
});

test("photos: only verified features are offered as facts", async () => {
  const ask = async ({ content }) => {
    const labels = content.filter((c) => c.type === "text").map((c) => c.text).join("\n");
    assert.match(labels, /Original a:parent/);
    assert.match(labels, /Original a:root/);
    assert.match(labels, /Other listing original x/);
    return [{ scenes: [{ id: "a", features: [{ feature: "island", shownIn: ["a:root"] }, { feature: "beams", shownIn: [] }, { feature: "marble", shownIn: ["x"], contradictedBy: ["a:parent"] }] }] }];
  };
  const evidence = await v2.findEvidence({ photos: [{ id: "a", image: "i", parent: "p", root: "r" }], supporting: [{ id: "x", path: "x" }], record: "r", ask });
  const m = model({});
  await run(m, { evidence });
  const ledger = JSON.parse(m.seen.writer[0].split("Ledger: ")[1]);
  assert.deepEqual(ledger.scenes[0].verified, ["island"]);
  assert.deepEqual(ledger.scenes[0].unverified, ["beams"]);
  assert.deepEqual(ledger.scenes[0].contradicted, ["marble"]);
});

// Fix 5: factual checker
test("checker: the verified address is exempt, other claims are not", async () => {
  assert.ok(v2.isAddressClaim("address is 12 Elm Street", "12 Elm St"));
  assert.ok(!v2.isAddressClaim("12 Elm Street has a quartz island", "12 Elm St"));
  assert.ok(!v2.isAddressClaim("address is 14 Elm Street", "12 Elm St"));
  const m = model({ audit: (n, t) => verdicts(t, () => true, [{ scene: 4, claim: "address is 12 Elm Street", source: "unsupported" }, { scene: 3, claim: "beamed ceiling", source: "unsupported" }]) });
  const r = await run(m);
  assert.equal(r.claims.find((c) => c.scene === 4).source, "record");
  assert.equal(r.lines[3], "This is 12 Elm Street.");
  assert.equal(r.held[0].scene, 3);
});
