// Node entry point for the choreographed scene engine (src/lib/cinematic).
// Not yet called by renderPipeline.js or any route.
const { execFile } = require("child_process");
const fs = require("fs");
const path = require("path");

const SCRIPT = path.join(__dirname, "cinematic", "render.py");

function renderCinematicPlan(plan, workDir, outputName = "cinematic.mp4", { timeoutMs = 15 * 60 * 1000 } = {}) {
  const planPath = path.join(workDir, `${outputName}.plan.json`);
  const outPath = path.join(workDir, outputName);
  fs.writeFileSync(planPath, JSON.stringify(plan));
  return new Promise((resolve, reject) => {
    execFile("python3", [SCRIPT, planPath, outPath], { timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) return reject(new Error(`[cinematicRender] ${String(stderr || err.message).trim().slice(-800)}`));
      resolve({ path: outPath, ...JSON.parse(stdout) });
    });
  });
}

module.exports = { renderCinematicPlan };
