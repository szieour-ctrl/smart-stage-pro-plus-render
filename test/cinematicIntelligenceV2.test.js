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

test("an over-long script is revised, then silenced by whole line, never truncated", async () => {
  const long = "word ".repeat(40).trim();
  let writes = 0;
  const ask = async ({ system }) => {
    if (system.startsWith("You are a real estate marketing strategist")) return [{ proposition: "p" }];
    if (system.startsWith("You write narration")) { writes++; return [{ id: "a", line: "Oaks frame the door." }, { id: "b", line: long }, { id: "c", line: "" }, { id: "d", line: "Come see it." }]; }
    return [];
  };
  const scenes = ["a", "b", "c", "d"].map((id) => ({ id, room: id, seconds: 7 }));
  const r = await v2.tell({ scenes, evidence: { scenes: [], conflicts: [] }, record: "r", street: "1 Elm St", ask });
  assert.equal(writes, 3);
  assert.equal(r.lines[1], "");
  assert.equal(r.lines[2], "This is 1 Elm Street.");
  assert.equal(r.extensionSeconds, 0);
});

test("unsupported and enhanced-only claims are sent back; conflicted details are withheld", async () => {
  const seen = [];
  const ask = async ({ system, content }) => {
    seen.push(content[0].text);
    if (system.startsWith("You are a real estate")) return [{ proposition: "p" }];
    if (system.startsWith("You write")) return [{ id: "a", line: "A green lawn." }, { id: "c", line: "Call today." }];
    return [{ scene: 1, claim: "green lawn", source: "enhanced-only" }];
  };
  const r = await v2.tell({ scenes: ["a", "b", "c"].map((id) => ({ id, seconds: 7 })), evidence: { scenes: [], conflicts: [{ scene: "a", detail: "d" }] }, record: "r", details: { a: "new quartz" }, street: "1 Elm St", ask });
  assert.ok(seen.every((t) => !t.includes("new quartz")));
  assert.equal(r.firstDraft[0].type, "enhanced-only");
  assert.equal(r.lines[0], "");
});
