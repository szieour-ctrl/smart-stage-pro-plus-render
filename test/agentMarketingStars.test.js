// A published review's rating is drawn as star shapes on the card (Nov 28, 2026), never as a font glyph: the render image has no font with one.
"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs"), os = require("os"), path = require("path");
const sharp = require("sharp");
const R = require("../src/lib/agentMarketingCards");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stars-"));
const base = { headline: ["A Great Home,", "Inside Your Budget"], statement: "", support: "Zillow · five-star review", noNotice: true, hideFooter: true, agent: { name: "Sam" }, brand: { border: "#B08D57" } };
const ink = async (png) => { const { data, info } = await sharp(png).ensureAlpha().raw().toBuffer({ resolveWithObject: true }); let n = 0; for (let i = 0; i < data.length; i += 4) if (data[i + 3] > 200) n++; return n; };

for (const canvas of ["portrait", "landscape"]) {
  test(`expert card (${canvas}): stars add shapes, no stars changes nothing, and the card still fits`, async () => {
    const a = path.join(dir, `a_${canvas}.png`), b = path.join(dir, `b_${canvas}.png`), c = path.join(dir, `c_${canvas}.png`);
    const none = await R.renderExpertCard({ ...base }, a, canvas);
    const zero = await R.renderExpertCard({ ...base, stars: 0 }, b, canvas);
    const five = await R.renderExpertCard({ ...base, stars: 5 }, c, canvas);
    assert.ok(none.fits && zero.fits && five.fits);
    assert.deepStrictEqual(fs.readFileSync(a), fs.readFileSync(b), "stars: 0 is the same card as no stars");
    assert.ok(await ink(c) > await ink(a), "five stars are drawn");
  });
}
test("stars are clamped to one through five", async () => {
  const six = path.join(dir, "six.png"), five = path.join(dir, "five.png");
  await R.renderExpertCard({ ...base, stars: 9 }, six, "landscape"); await R.renderExpertCard({ ...base, stars: 5 }, five, "landscape");
  assert.deepStrictEqual(fs.readFileSync(six), fs.readFileSync(five));
});
