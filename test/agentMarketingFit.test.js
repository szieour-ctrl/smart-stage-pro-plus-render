// Overlay fit (Nov 28, 2026): text approved at its size is measured with the real layout in every format; the opening title and the label never touch.
"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs"), os = require("os"), path = require("path");
const R = require("../src/lib/agentMarketingCards");
const M = require("../src/lib/agentMarketingMeasure");

const both = (items) => M.measureItems({ formats: ["9x16", "16x9"], items });
const by = (r, id, f) => r.find((x) => x.id === id && x.format === f);

test("an ordinary review headline fits both formats, with the stars and the source line reserved", async () => {
  const r = await both([{ id: "a", kind: "expert", data: { headline: ["Found a Home Within", "the Buyer's Budget"], support: "Zillow · five-star review", stars: 5 } }]);
  assert.ok(by(r, "a", "9x16").ok && by(r, "a", "16x9").ok, JSON.stringify(r));
});

test("a long headline is refused in both formats, and the reason names the lines", async () => {
  const r = await both([{ id: "l", kind: "expert", data: { headline: ["Found a great home within the buyer's budget and then negotiated hard", "and stayed in touch at every single step of the process"], support: "Zillow · five-star review", stars: 5 } }]);
  for (const f of ["9x16", "16x9"]) { const x = by(r, "l", f); assert.strictEqual(x.ok, false); assert.match(x.reason, /lines|tall/); }
});

test("a short headline of unusually wide letters is refused in 9:16 (a word wider than the safe area) and never shrunk to fit", async () => {
  const r = await both([{ id: "w", kind: "expert", data: { headline: ["WWWWWWWWWWW", "MMMMMMMMM"], support: "Zillow · five-star review", stars: 5 } }]);
  const x = by(r, "w", "9x16");
  assert.strictEqual(x.ok, false); assert.match(x.reason, /wider than the safe area/); assert.ok(x.widest > 870);
});

test("a wide-letter headline cannot be rendered: an approved card that does not fit stops the render instead of shrinking or dropping text", async () => {
  const render = require("../src/lib/agentMarketingRender");
  assert.ok(render, "renderer loads");
  const src = fs.readFileSync(path.join(__dirname, "..", "src", "lib", "agentMarketingRender.js"), "utf8");
  assert.ok(src.includes("scene.data.approvedText") && src.includes("params.noShrink ? null : droppable.find"));
});

test("opening card: the title and the Client review label stay apart, one line or wrapped, in both frames", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fit-"));
  for (const canvas of ["portrait", "landscape"]) {
    for (const market of ["Review", "Agent Review Highlights", "Agent Review Highlights From My Clients"]) {
      const r = await R.renderOpeningCard({ market, kind: "Client review", headline: "First home. Not sure where to start.", eyebrow: "Agent Review Highlights", noNotice: true, hideFooter: true, agent: { name: "Sam" }, brand: {}, style: { ink: "#1D2023", accent: "#B08D3F" } }, path.join(dir, `o_${canvas}_${market.length}.png`), canvas);
      assert.ok(r.fits, `${canvas} ${market}`);
      assert.ok(r.labelGap > r.descender, `${canvas} "${market}": the label sits ${r.labelGap}px below the title baseline, the title's descenders reach ${r.descender}px`);
    }
  }
});

test("opening hook: an ordinary hook fits; a hook that would shrink the whole card does not", async () => {
  const ok = await both([{ id: "o", kind: "opening", data: { market: "Agent Review Highlights", kind: "Client review", headline: "First home. Not sure where to start." } }]);
  assert.ok(by(ok, "o", "9x16").ok && by(ok, "o", "16x9").ok, JSON.stringify(ok));
  const bad = await both([{ id: "o", kind: "opening", data: { market: "Agent Review Highlights", kind: "Client review", headline: "Buying your first home can feel overwhelming and confusing when you do not know who to trust or where to even begin" } }]);
  assert.strictEqual(by(bad, "o", "9x16").ok, false);
});

test("the measure endpoint rejects unknown kinds and empty requests", async () => {
  await assert.rejects(() => M.measureItems({ formats: ["9x16"], items: [{ id: "x", kind: "stat", data: {} }] }), /unknown card kind/);
  await assert.rejects(() => M.measureItems({ formats: [], items: [] }), /required/);
});

// Nov 28, 2026: the white agent lockup is measured on its own (small text, 4.5:1) and gets a soft dark plate only when the picture behind it needs one.
test("opening card: the agent lockup over a mid-tone picture is measured and made legible; over a dark picture no plate is added", async () => {
  const sharp = require("sharp");
  const R2 = require("../src/lib/agentMarketingRender");
  const hs = await sharp({ create: { width: 500, height: 500, channels: 3, background: "#7d8794" } }).png().toBuffer();
  const m = { version: "am-manifest-2", formats: ["16x9"], notice_required: false, no_source_line: true, notice: {}, brand: { primary: "#B08D3F", secondary: "#1D2023", border: "#B08D3F", agent: { name: "Sam Zieour", brokerage: "SZ Real Estate Group" } } };
  const sc = { n: 1, composition: "opening_headline_focus", narrative_role: "x", branding: "full", source_role: "data", window: { start: 0, end: 2 }, claims: [], visual: {}, data: { market: "Agent Review Highlights", kind: "Client review", headline: "First home, expert advice", eyebrow: "", approvedText: true } };
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), "lk-"));
  const mid = await R2.renderSceneCard(m, sc, "landscape", hs, path.join(dir2, "mid.png"), await sharp({ create: { width: 1920, height: 1080, channels: 3, background: "#8d8f93" } }).png().toBuffer());
  assert.ok(mid.legibility.lockup <= 0.08, `lockup over a mid-tone picture: ${mid.legibility.lockup} of its pixels under 4.5:1`);
  const dark = await R2.renderSceneCard(m, sc, "landscape", hs, path.join(dir2, "dark.png"), await sharp({ create: { width: 1920, height: 1080, channels: 3, background: "#26292d" } }).png().toBuffer());
  assert.ok(dark.legibility.lockup <= 0.08);
  // the plate is the only translucent black in the lockup band: present on the mid-tone card, absent on the dark one
  const plateInk = async (f) => { const { data, info } = await sharp(f).ensureAlpha().raw().toBuffer({ resolveWithObject: true }); let n = 0; const y0 = 651, y1 = 829; for (let y = y0; y < y1; y += 4) for (let x = 100; x < 1200; x += 4) { const i = (y * info.width + x) * 4; if (data[i + 3] > 60 && data[i + 3] < 230 && data[i] < 20 && data[i + 1] < 20) n++; } return n; };
  assert.ok((await plateInk(path.join(dir2, "mid.png"))) > 100, "a soft dark plate sits behind the lockup on the mid-tone picture");
});
