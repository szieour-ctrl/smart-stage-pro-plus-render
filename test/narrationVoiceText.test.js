const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const { textForVoice } = require("../src/lib/narrationGen");

const say = (street) => textForVoice(`Pool at dusk. This is ${street}. Come see it.`, `${street}, Roseville, CA`);

test("house numbers are spelled the way people say them", () => {
  const cases = { 234: "two thirty-four", 105: "one oh five", 200: "two hundred", 4533: "forty-five thirty-three", 1619: "sixteen nineteen", 7645: "seventy-six forty-five", 1500: "fifteen hundred", 2000: "two thousand" };
  for (const [n, words] of Object.entries(cases)) assert.equal(say(`${n} Bent Tree Ct`), `Pool at dusk. This is ${words} Bent Tree Ct. Come see it.`);
});

test("other numbers and lines are untouched", () => {
  for (const street of ["12 Oak St", "12345 Oak St", "One Market Plaza"]) assert.ok(say(street).includes(`This is ${street}.`));
  assert.equal(textForVoice("234 homes nearby.", "234 Bent Tree Ct"), "234 homes nearby.");
  assert.equal(textForVoice("Hello.", undefined), "Hello.");
});

test("no pace tags are added to narration", () => {
  const src = fs.readFileSync(path.join(__dirname, "../src/lib/narrationGen.js"), "utf8");
  assert.ok(!/PACE_TAG|fast-paced\]"/.test(src));
});
