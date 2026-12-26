// THROWAWAY: text-only Writer test server for a Railway sandbox. Never merge or deploy this branch.
// Keeps one secret, the Claude key, and drops every other variable before anything else loads.
const KEEP = /^(PATH|HOME|HOSTNAME|PORT|LANG|LC_.*|TMPDIR|PWD|NODE_.*|NPM_.*|npm_.*|FONTCONFIG_.*|ANTHROPIC_API_KEY)$/;
Object.keys(process.env).filter((k) => !KEEP.test(k)).forEach((k) => delete process.env[k]);
const express = require("express");
const app = express();
app.get("/health", (req, res) => res.json({ ok: true }));
require("./writerRun")(app, express);
app.listen(process.env.PORT || 3000, () => console.log("writer test server listening"));
