// Presenter frame (Nov 29, 2026): the approved seated-at-desk pose in a larger frame on the opening and closing cards; the circle stays when there is no pose.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs"), os = require("os"), path = require("path");
const sharp = require("sharp");
const R = require("../src/lib/agentMarketingRender");
const cards = require("../src/lib/agentMarketingCards");
const L = require("../src/lib/agentMarketingLipSync");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "presenter-"));
const solid = (w, h, c) => sharp({ create: { width: w, height: h, channels: 3, background: c } }).jpeg().toBuffer();
const m = { version: "am-manifest-2", notice_required: false, no_source_line: true, brand: { primary: "#B08D3F", secondary: "#1D2023", border: "#B08D3F", headshot_key: "hs", agent: { name: "Sam Zieour", brokerage: "SZ Real Estate Group" }, text_style: "image" } };
const opening = { n: 1, composition: "opening_headline_focus", narrative_role: "hook", branding: "full", window: { start: 0, end: 4 }, claims: [], data: { market: "My Proven Process", kind: "Starting", headline: "Most Sellers Stall Because They Don't Know What Happens First", eyebrow: "My Proven Process" } };
const closing = { n: 5, composition: "closing_headline_focus", narrative_role: "cta", branding: "full", window: { start: 30, end: 40 }, claims: [], data: { headline: ["Drop a question in", "the comments or send"], support: "Message me your first question about selling your home.", tagline: "" } };

test("with a pose, both cards draw a rounded presenter frame (rect) beside/under which the name sits, and the lip-sync clip is placed over that same frame", async () => {
  const pose = await solid(900, 900, "#8a6f55"), plate = (c) => solid(c === "portrait" ? 1080 : 1920, c === "portrait" ? 1920 : 1080, "#cfd8e3");
  for (const canvas of ["portrait", "landscape"]) for (const sc of [opening, closing]) {
    const r = await R.renderSceneCard(m, sc, canvas, pose, path.join(dir, `p_${canvas}_${sc.n}.png`), await plate(canvas), { bigHeadshot: true, presenterBuf: pose });
    assert.strictEqual(r.headshot.shape, "rect", `${canvas} ${sc.composition}`);
    assert.ok(r.headshot.w > r.headshot.h, "a landscape-shaped frame, not a circle");
    const place = L.placement(r.headshot);
    assert.strictEqual(place.shape, "rect");
    assert.ok(place.w > 400 && place.h > 300, "the clip fills the whole frame");
  }
});

test("without a pose (or an unreadable one) the card is exactly the circular headshot it was", async () => {
  const hs = await solid(500, 500, "#7d8794"), plate = await solid(1080, 1920, "#cfd8e3");
  const a = await R.renderSceneCard(m, opening, "portrait", hs, path.join(dir, "c1.png"), plate, { bigHeadshot: true });
  const b = await R.renderSceneCard(m, opening, "portrait", hs, path.join(dir, "c2.png"), plate, { bigHeadshot: true, presenterBuf: Buffer.from("not an image") });
  assert.strictEqual(a.headshot.shape, "circle"); assert.strictEqual(b.headshot.shape, "circle");
  assert.deepStrictEqual(b.headshot, a.headshot);
});

test("9:16: the presenter frame sits where the big circle sat, so the text above keeps exactly the same limit", async () => {
  const hs = await solid(500, 500, "#7d8794"), plate = await solid(1080, 1920, "#cfd8e3");
  const circle = await R.renderSceneCard(m, closing, "portrait", hs, path.join(dir, "k1.png"), plate, { bigHeadshot: true });
  const pres = await R.renderSceneCard(m, closing, "portrait", hs, path.join(dir, "k2.png"), plate, { bigHeadshot: true, presenterBuf: hs });
  assert.strictEqual(pres.headshot.h, circle.headshot.h);
  assert.strictEqual(pres.headshot.y, circle.headshot.y);
  assert.strictEqual(pres.headshot.x, circle.headshot.x);
  assert.strictEqual(pres.limit, circle.limit);
});

test("a title label that only repeats the title is left off the opening card", async () => {
  const a = await cards.measureCard("opening", { market: "My Proven Process", kind: "Starting", headline: "Most sellers stall", eyebrow: "My Proven Process", agent: { name: "Sam" } }, "portrait");
  const b = await cards.measureCard("opening", { market: "My Proven Process", kind: "Starting", headline: "Most sellers stall", eyebrow: "", agent: { name: "Sam" } }, "portrait");
  assert.strictEqual(a.bottom, b.bottom);
});

test("measuring with presenter:true uses the presenter geometry; without it nothing changes", async () => {
  const base = { market: "Roseville", kind: "Update", headline: "A short hook", agent: { name: "Sam" } };
  const c = await cards.measureCard("opening", base, "landscape");
  const p = await cards.measureCard("opening", { ...base, presenter: true }, "landscape");
  assert.strictEqual(c.limit, 610);
  assert.strictEqual(p.limit, 700);
  assert.ok(c.ok && p.ok);
});

test("circle headshot: a flat border on the photo does not show as lines inside the badge", async () => {
  // a grey studio picture with a 60 px white band on top and a 50 px light-grey band at the bottom
  const inner = await sharp({ create: { width: 500, height: 390, channels: 3, background: "#8a8f98" } }).png().toBuffer();
  const photo = await sharp({ create: { width: 500, height: 500, channels: 3, background: "#ffffff" } })
    .composite([{ input: inner, top: 60, left: 0 }, { input: await sharp({ create: { width: 500, height: 50, channels: 3, background: "#d9d9d9" } }).png().toBuffer(), top: 450, left: 0 }]).png().toBuffer();
  const hs = await sharp(photo).metadata();
  const m2 = { ...m, brand: { ...m.brand } };
  const plate = await solid(1080, 1920, "#cfd8e3");
  const out = path.join(dir, "border.png");
  await R.renderSceneCard(m2, opening, "portrait", photo, out, plate, { bigHeadshot: true });
  const { data, info } = await sharp(out).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  // sample a column through the circle: no white or light-grey band pixels inside it
  const cx = 105 + 168, top = 1395 - 168 + 12;
  let bright = 0;
  for (let y = top; y < top + 312; y += 2) { const i = (y * info.width + cx) * 4; if (data[i] > 200 && data[i + 1] > 200 && data[i + 2] > 200 && data[i + 3] > 200) bright++; }
  assert.strictEqual(bright, 0, "no light border band inside the circle");
  assert.ok(hs.width === 500);
});

test("the seated frame is drawn only on the cards the subscriber chose it for", () => {
  const { presenterFor } = require("../src/lib/agentMarketingRender");
  const buf = Buffer.from("pose");
  assert.strictEqual(presenterFor(buf, ["closing"], 0, false), null, "opening keeps the headshot circle");
  assert.strictEqual(presenterFor(buf, ["closing"], 4, true), buf);
  assert.strictEqual(presenterFor(buf, ["opening", "closing"], 2, false), null, "a middle scene never gets the frame");
  assert.strictEqual(presenterFor(buf, [], 0, false), null);
  assert.strictEqual(presenterFor(null, ["opening"], 0, false), null, "no readable pose: the circle");
});
