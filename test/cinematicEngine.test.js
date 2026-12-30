const test = require("node:test");
const assert = require("node:assert");
const { spawnSync } = require("child_process");
const path = require("path");

const hasCv = spawnSync("python3", ["-c", "import cv2, numpy"]).status === 0;

test("choreographed scene engine", { skip: hasCv ? false : "python3 with OpenCV not installed" }, () => {
  const run = spawnSync("python3", ["-B", path.join(__dirname, "cinematic_engine_test.py")], { encoding: "utf8" });
  assert.strictEqual(run.status, 0, run.stdout + run.stderr);
});
