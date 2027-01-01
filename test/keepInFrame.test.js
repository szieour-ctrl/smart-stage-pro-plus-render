// Demo camera moves never leave the photo (leaving it smears the edge pixels).
const test = require("node:test");
const assert = require("node:assert");
const { execFileSync } = require("child_process");
const path = require("path");

test("every preset stays inside the photo with keep_in_frame", () => {
  const out = execFileSync("python3", ["-c", `
import sys, re
sys.path.insert(0, sys.argv[1])
import motionRenderer as m
names = re.findall(r'"([a-z_0-9]+)"', re.search(r'"--preset".*?choices=\\[(.*?)\\]', open(m.__file__).read(), re.S).group(1))
bad = [n for n in names for z, x, y in [m.keep_in_frame(*f) for f in m.build_motion_curve(n, 75, 1.0)] if max(abs(x), abs(y)) > (1 - 1 / z) / 2 + 1e-9]
print(len(names), len(bad))
`, path.join(__dirname, "..", "src", "lib")]).toString().trim().split(" ").map(Number);
  assert.ok(out[0] > 20);
  assert.strictEqual(out[1], 0);
});
