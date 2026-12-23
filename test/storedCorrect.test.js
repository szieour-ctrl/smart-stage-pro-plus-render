"use strict";
const test = require("node:test"), assert = require("node:assert");
const express = require("express"), http = require("http"), sharp = require("sharp");
const { createStoredCorrect, sign, verify, urlAllowed } = require("../src/lib/storedCorrect");

const SECRET = "s3cret";
const ID = "11111111-1111-1111-1111-111111111111";

async function setup(engine, extra = {}) {
  const files = new Map(), reports = [];
  const store = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const key = req.url.split("?")[0];
      if (req.method === "PUT") { files.set(key, Buffer.concat(chunks)); return res.end(); }
      if (key === "/callback") { reports.push({ headers: req.headers, raw: Buffer.concat(chunks).toString() }); res.statusCode = extra.callbackStatus ? extra.callbackStatus(reports.length) : 200; return res.end(); }
      res.end(files.get(key));
    });
  });
  await new Promise((r) => store.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${store.address().port}`;
  const app = express();
  const svc = createStoredCorrect({ correctOneImage: engine, secret: () => SECRET, storageHosts: ["127.0.0.1"], callbackHosts: ["127.0.0.1"], allowHttp: true, retryMs: [0, 5, 5], log: { error() {} } });
  svc.mount(app);
  const server = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
  const link = (name, type) => ({ url: `${base}/${name}`, type });
  const job = (over = {}) => ({ runId: ID, mimeType: "image/jpeg", sourceUrl: `${base}/source`, uploads: { result: link("result", "image/jpeg"), processing: link("proc", "image/jpeg"), thumb: link("thumb", "image/jpeg"), download: null }, ...over });
  const send = async (body, { ts = Date.now(), secret = SECRET, purpose = "dispatch" } = {}) => {
    const raw = JSON.stringify(body);
    const res = await fetch(`http://127.0.0.1:${server.address().port}/correct-stored`, { method: "POST", headers: { "content-type": "application/json", "x-sc-timestamp": String(ts), "x-sc-signature": sign(secret, purpose, ts, raw) }, body: raw });
    return { status: res.status, body: await res.json() };
  };
  const close = () => { server.close(); store.close(); };
  return { files, reports, svc, base, job, send, close, body: (jobs) => ({ jobs, callbackUrl: `${base}/callback` }) };
}
const picture = (format, width) => sharp({ create: { width, height: Math.round(width * 0.66), channels: 3, background: "#8899aa" } })[format]().toBuffer();
const same = async ({ imageBase64 }) => ({ status: "done", correctedBase64: imageBase64, modulesApplied: ["a"], level4QC: { ok: true } });

test("a signed job downloads the stored photo, runs the engine once, uploads and reports with a valid signature", async () => {
  const calls = [];
  const t = await setup(async (i, dir) => { calls.push({ ...i, dir }); return same(i); });
  const source = await picture("jpeg", 1200);
  t.files.set("/source", source);
  assert.deepEqual(await t.send(t.body([t.job()])), { status: 202, body: { accepted: 1 } });
  await t.svc.drain();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].mimeType, "image/jpeg");
  assert.ok(Buffer.from(calls[0].imageBase64, "base64").equals(source), "the engine gets the stored bytes");
  assert.ok(t.files.get("/result").equals(source));
  assert.ok(t.files.has("/thumb") && !t.files.has("/proc"), "no extra working copy when the result is already one");
  const rep = JSON.parse(t.reports[0].raw);
  assert.deepEqual([rep.ok, rep.width, rep.hasThumb, rep.hasProcessing, rep.hasDownload], [true, 1200, true, false, false]);
  assert.ok(verify(SECRET, "report", t.reports[0].headers, t.reports[0].raw));
  assert.ok(!verify(SECRET, "dispatch", t.reports[0].headers, t.reports[0].raw), "a report cannot be replayed as a job");
  await t.send(t.body([t.job()]));
  await t.svc.drain();
  assert.equal(calls.length, 1, "the same run is never processed twice");
  t.close();
});

test("a large PNG keeps its format and also gets a working copy and a JPG download", async () => {
  const t = await setup(same);
  t.files.set("/source", await picture("png", 3600));
  const job = t.job({ mimeType: "image/png" });
  job.uploads.result.type = "image/png";
  job.uploads.download = { url: `${t.base}/download`, type: "image/jpeg" };
  await t.send(t.body([job]));
  await t.svc.drain();
  assert.equal((await sharp(t.files.get("/result")).metadata()).format, "png");
  assert.equal((await sharp(t.files.get("/proc")).metadata()).width, 3000);
  const dl = await sharp(t.files.get("/download")).metadata();
  assert.deepEqual([dl.format, dl.width], ["jpeg", 3600]);
  t.close();
});

test("unsigned, mis-signed, stale and off-site requests are refused and nothing runs", async () => {
  let ran = 0;
  const t = await setup(async () => { ran++; return { status: "error", error: "x" }; });
  assert.equal((await t.send(t.body([t.job()]), { secret: "other" })).status, 401);
  assert.equal((await t.send(t.body([t.job()]), { purpose: "report" })).status, 401);
  assert.equal((await t.send(t.body([t.job()]), { ts: Date.now() - 10 * 60 * 1000 })).status, 401);
  assert.equal((await t.send(t.body([t.job({ sourceUrl: "https://evil.example/x" })]))).status, 400);
  assert.equal((await t.send({ jobs: [t.job()], callbackUrl: "https://evil.example/cb" })).status, 400);
  await t.svc.drain();
  assert.equal(ran, 0);
  assert.ok(urlAllowed("https://bucket.s3.us-west-2.amazonaws.com/k", [".amazonaws.com"]));
  assert.ok(!urlAllowed("https://amazonaws.com.evil.example/k", [".amazonaws.com"]));
  assert.ok(!urlAllowed("http://bucket.s3.amazonaws.com/k", [".amazonaws.com"]));
  t.close();
});

test("an engine error is reported, and a report is retried until it is taken", async () => {
  const t = await setup(async () => ({ status: "error", error: "engine said no" }), { callbackStatus: (n) => (n < 3 ? 503 : 200) });
  t.files.set("/source", await picture("jpeg", 200));
  await t.send(t.body([t.job()]));
  await t.svc.drain();
  assert.equal(t.reports.length, 3);
  assert.deepEqual(JSON.parse(t.reports[2].raw), { runId: ID, ok: false, error: "engine said no" });
  assert.ok(!t.files.has("/result"));
  t.close();
});
