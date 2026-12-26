// THROWAWAY: Stage 2 test server for a Railway sandbox. Never merge or deploy this branch.
// It has no production route, timer or webhook, and drops every variable the test does not need.
const KEEP = /^(PATH|HOME|HOSTNAME|PORT|LANG|LC_.*|TMPDIR|PWD|NODE_.*|NPM_.*|npm_.*|FONTCONFIG_.*|S3_(REGION|BUCKET_NAME|ACCESS_KEY_ID|SECRET_ACCESS_KEY)|ANTHROPIC_API_KEY|FAL_KEY|ELEVENLABS_API_KEY)$/;
const removed = Object.keys(process.env).filter((k) => !KEEP.test(k)).sort();
removed.forEach((k) => delete process.env[k]);

const express = require("express");
const app = express();
app.locals.removed = removed; // names only
app.get("/health", (req, res) => res.json({ ok: true }));
require("./stage2Run")(app);
app.listen(process.env.PORT || 3000, () => console.log("stage2 test server listening"));
