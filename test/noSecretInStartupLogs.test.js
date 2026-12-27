// The startup log must never carry a credential.
const test = require("node:test");
const assert = require("node:assert");
const { spawn } = require("node:child_process");
const path = require("node:path");

test("startup output does not contain any secret value", async () => {
  const secrets = { WEBHOOK_SECRET: "sentinel-webhook-value", RAILWAY_SECRET: "sentinel-railway-value" };
  const child = spawn(process.execPath, [path.join(__dirname, "..", "src", "server.js")], {
    env: { ...process.env, ...secrets, PORT: "0", VIDEO_WEBHOOK_URL: "https://example.invalid/hook" },
  });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (out += d));
  await new Promise((resolve) => setTimeout(resolve, 4000));
  child.kill();
  assert.match(out, /listening on port/);
  for (const value of Object.values(secrets)) assert.ok(!out.includes(value));
});
