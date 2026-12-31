// AI Motion preset scenes (demo build). No network: the second image and vision calls are stubbed.
const test = require("node:test");
const assert = require("node:assert");
const P = require("../src/lib/presetScene");
const { DEMO_MOTION_TEMPLATES } = require("../src/lib/klingMotion");

const job = { demoMotion: true };
const frame = { remoteImageUrl: "https://x/photo.jpg", roomType: "kitchen", localPath: "/tmp/p.jpg" };

test("the closing transitions take turns, Flash Pop included, with no downward curtain", () => {
  assert.strictEqual(Object.keys(DEMO_MOTION_TEMPLATES).length, 16);
  assert.deepStrictEqual([0, 1, 2, 3, 4].map(P.shutterFor), ["iris", "side", "two_blade", "flash", "iris"]);
});

test("only demo jobs get preset scenes, standalone or as a Room Reveal continuation", () => {
  const standalone = { useAiMotion: true, klingMotionPreset: "crane_up" };
  const reveal = { useRevealEffect: true, revealEngine: "kling", endMotion: "orbit_arc" };
  assert.strictEqual(P.presetFor(job, standalone), "crane_up");
  assert.strictEqual(P.presetFor(job, reveal), "orbit_arc");
  assert.strictEqual(P.presetFor({}, standalone), null);
  assert.strictEqual(P.presetFor(job, { useAiMotion: true, klingMotionPreset: "day_to_twilight" }), null);
  assert.strictEqual(P.presetFor(job, { useRevealEffect: true, revealEngine: "ken_burns", endMotion: "push_in" }), null);
});

test("narration padding lengthens the scene, not the clip", async () => {
  const padded = { ...frame, introOutroPaddingSeconds: 17, narrationClipPaddingSeconds: 0.8 };
  assert.strictEqual(P.sceneSeconds(frame), 7);
  assert.strictEqual(Math.round(P.sceneSeconds(padded) * 10) / 10, 24.8);
  assert.strictEqual((await P.clipRequest("crane_up", padded)).durationSeconds, 3);
});

test("two-image motions place the Flare frame at the right end", async () => {
  const made = async () => "https://x/flare.png";
  const rack = await P.clipRequest("rack_focus", frame, made);
  assert.deepStrictEqual([rack.imageUrl, rack.endImageUrl], ["https://x/flare.png", frame.remoteImageUrl]);
  for (const preset of ["orbit_arc", "pan_zoom_reveal"]) {
    const r = await P.clipRequest(preset, frame, made);
    assert.deepStrictEqual([r.imageUrl, r.endImageUrl], [frame.remoteImageUrl, "https://x/flare.png"]);
  }
  const single = await P.clipRequest("cinematic_push", frame, async () => assert.fail("no second image"));
  assert.strictEqual(single.endImageUrl, undefined);
});

test("the plan carries Room Reveal, badge and shutter", () => {
  const pair = { ...frame, useRevealEffect: true, isBeforeAfter: true, beforeLocalPath: "/tmp/b.jpg", revealPreset: "luxury_drift", badgePngPath: "/tmp/x.png" };
  const s = P.scenePlan({ preset: "orbit_arc", frame: pair, clipPath: "/tmp/c.mp4", cleanMode: true, isLast: false }).scenes[0];
  assert.deepStrictEqual([s.style, s.reveal, s.disclosure, s.shutter, s.shutter_out], ["ai_zoom", "bloom", "enhanced_recomposed", "iris", true]);
  const plain = P.scenePlan({ preset: "crane_up", frame, clipPath: null, cleanMode: true, isLast: true }).scenes[0];
  assert.deepStrictEqual([plain.style, plain.reveal, plain.disclosure, plain.shutter_out], ["kb_zoom", null, "none", false]);
});

test("the second image is requested with the shared secret and awaited", async () => {
  const calls = [];
  let heads = 0;
  const fetchImpl = async (url, opts) => {
    calls.push([url, opts]);
    return { ok: opts.method === "POST" || ++heads > 1, status: 202 };
  };
  const env = { VIDEO_WEBHOOK_URL: "https://site.test/.netlify/functions/video-notify", RAILWAY_SECRET: "s", S3_BUCKET_NAME: "b", S3_REGION: "r" };
  const url = await P.secondImage("rack_focus", frame.remoteImageUrl, { fetchImpl, env, pollMs: 1 });
  assert.strictEqual(calls[0][0], "https://site.test/.netlify/functions/motion-angle-background");
  assert.strictEqual(calls[0][1].headers["x-railway-secret"], "s");
  assert.match(url, /smart-stage-finals\/motion-angles\/[0-9a-f]{32}\.png$/);
});

test("a near-cut after the shutter leaves each scene on screen as long as before", () => {
  const narrated = { sceneBaseSeconds: 7, narrationClipPaddingSeconds: 0.8 };
  assert.strictEqual(P.clipSeconds(narrated, false), 7.3); // 7.2 on screen
  assert.strictEqual(P.clipSeconds({}, false), 6.5);
  assert.strictEqual(P.clipSeconds({}, true), 7);
  assert.strictEqual(Math.round(P.verticalSeconds(narrated, false) * 10) / 10, 7.8);
});

test("the join is a near-cut only where a demo scene asks for it", () => {
  const { computeClipTimeline } = require("../src/lib/assemble");
  assert.deepStrictEqual(computeClipTimeline([6, 6, 6]).map((t) => Math.round(t.startTime * 10) / 10), [0, 5.4, 10.8]);
  assert.deepStrictEqual(computeClipTimeline([6, 6, 6], [true]).map((t) => Math.round(t.startTime * 10) / 10), [0, 5.9, 11.3]);
});

test("demo scene lengths reproduce the Crete Island storyboard", () => {
  const f = (roomType, more = {}) => ({ roomType, ...more });
  const hero = () => f("kitchen", { isHeroShot: true, durationSeconds: 4 }); // the builder still sends 4
  const reveal = { useRevealEffect: true, isBeforeAfter: true, beforeLocalPath: "before.jpg", revealPreset: "classic_reveal" };
  const frames = [f("exterior"), f("living", { useAiMotion: true }), hero(), f("kitchen"), hero(), f("dining"), hero(),
    f("bedroom"), f("bedroom"), f("bathroom"), f("flex", reveal), f("default"), f("flex", reveal), f("exterior", { useAiMotion: true }), f("exterior")];
  P.setSceneLengths({ demoMotion: true }, frames);
  assert.deepStrictEqual(frames.map((x) => x.sceneBaseSeconds || x.durationSeconds), [7, 7, 5, 6, 5, 7, 5, 7, 5, 6, 7, 5, 7, 7, 7]);
  assert.ok(frames.every((x) => x.sceneStyle === undefined));
  const live = [f("kitchen")];
  P.setSceneLengths({}, live);
  assert.deepStrictEqual(live, [f("kitchen")]);
});

test("a demo render keeps the motion shown on screen, including reveals", () => {
  const frames = [
    { roomType: "kitchen", motionPreset: "push_pan_left" },
    { roomType: "living", motionPreset: "static" },
    { roomType: "flex", motionPreset: "pan_right", endMotion: "float_pull_back", revealPreset: "classic_reveal", useRevealEffect: true, isBeforeAfter: true, beforeLocalPath: "b.jpg" },
    { roomType: "exterior", isHeroShot: true, motionPreset: "soft_push_float_diagonal" },
  ];
  P.setSceneLengths({ demoMotion: true }, frames);
  assert.deepStrictEqual(frames.map((x) => [x.motionPreset, x.endMotion, x.sceneStyle]), [
    ["push_pan_left", undefined, undefined], ["static", undefined, undefined],
    ["pan_right", "float_pull_back", undefined], ["soft_push_float_diagonal", undefined, undefined]]);
});

test("a selected scene style is the one that renders, and only a Room Reveal shows the Original", () => {
  const pairPhoto = { isBeforeAfter: true, beforeLocalPath: "b.jpg", localPath: "a.jpg" };
  const demo = { demoMotion: true };
  assert.strictEqual(P.styleFor(demo, { motionPreset: "feature_four" }), "feature_four");
  assert.strictEqual(P.styleFor(demo, { ...pairPhoto, useRevealEffect: true, revealPreset: "half_half" }), "half_half");
  assert.strictEqual(P.styleFor(demo, { ...pairPhoto, motionPreset: "half_half" }), null); // needs Room Reveal
  assert.strictEqual(P.styleFor(demo, { motionPreset: "push_pan_left" }), null);
  assert.strictEqual(P.styleFor({}, { motionPreset: "feature_four" }), null); // live
  const standard = P.scenePlan({ frame: { ...pairPhoto, sceneStyle: "split_open" }, isLast: false }).scenes[0];
  assert.deepStrictEqual([standard.style, standard.original], ["split_open", null]);
  const reveal = P.scenePlan({ frame: { ...pairPhoto, useRevealEffect: true, revealPreset: "split_open", sceneStyle: "split_open" }, isLast: false }).scenes[0];
  assert.deepStrictEqual([reveal.original, reveal.reveal], ["b.jpg", null]); // the style's own wipe
});

test("AI scenes end on a calm zoom with a different transition each time, and an AI Room Reveal runs 9 s", () => {
  const P = require("../src/lib/presetScene");
  const job = { demoMotion: true };
  const single = { useAiMotion: true, klingMotionPreset: "cinematic_push", roomType: "living" };
  const reveal = { useRevealEffect: true, isBeforeAfter: true, beforeLocalPath: "b.png", revealEngine: "kling", endMotion: "cinematic_push",
    revealPreset: "classic_reveal", motionPreset: "feature_four", roomType: "living" };
  P.setSceneLengths(job, [single, reveal]);
  assert.deepStrictEqual([single.sceneBaseSeconds, reveal.sceneBaseSeconds], [7, 9]);
  const scenes = [0, 1, 2, 3].map((turn) => P.scenePlan({ preset: "cinematic_push", frame: reveal, clipPath: "c.mp4", turn }).scenes[0]);
  assert.strictEqual(new Set(scenes.map((s) => s.handover)).size, 4);
  assert.ok(scenes.every((s) => s.calm_zoom === 1.6 && s.style === "ai_zoom" && s.reveal === "right_left"));
});

test("a Scene Style after an AI movement gets its full length, single and Room Reveal", () => {
  const job = { demoMotion: true };
  const single = { useAiMotion: true, klingMotionPreset: "cinematic_push", continuationPreset: "split_open", roomType: "living" };
  const reveal = { useRevealEffect: true, isBeforeAfter: true, beforeLocalPath: "b.png", revealEngine: "kling", endMotion: "cinematic_push",
    revealPreset: "classic_reveal", continuationPreset: "wipe_zoom", roomType: "living" };
  P.setSceneLengths(job, [single, reveal]);
  assert.deepStrictEqual([single.sceneBaseSeconds, reveal.sceneBaseSeconds], [10.5, 10.6]);
  const s = P.scenePlan({ preset: "cinematic_push", frame: single, clipPath: "c.mp4" }).scenes[0];
  assert.deepStrictEqual([s.style, s.style_after_clip, s.calm_zoom], ["split_open", true, null]);
});

test("labels: AI clip is Digitally Enhanced, Flare adds Recomposed, camera moves on a camera-ready photo carry none", () => {
  const ready = { ...frame, badgeType: "none" };
  const label = (preset, clipPath) => P.scenePlan({ preset, frame: ready, clipPath, cleanMode: true }).scenes[0].disclosure;
  assert.strictEqual(label("cinematic_push", "/tmp/c.mp4"), "enhanced");
  assert.strictEqual(label("pull_back_wide", "/tmp/c.mp4"), "enhanced"); // 94% crop second image, no Flare
  assert.strictEqual(label("orbit_arc", "/tmp/c.mp4"), "enhanced_recomposed");
  assert.strictEqual(label(null, null), "none");
  assert.match(P.aiClipBadge(job, ready, true), /digitally_enhanced\.png$/);
  assert.strictEqual(P.aiClipBadge({}, ready, true), null); // live renders are unchanged
  assert.strictEqual(P.aiClipBadge({}, { badgePngPath: "/tmp/x.png" }, true), "/tmp/x.png");
});

test("a Scene Style on a single photo runs the style's own length", () => {
  const frames = [{ roomType: "exterior" }, { roomType: "default", motionPreset: "kb_zoom" }, { roomType: "default", motionPreset: "bloom" }, { roomType: "default" }];
  P.setSceneLengths({ demoMotion: true }, frames);
  assert.deepEqual(frames.slice(1, 3).map(f => f.durationSeconds), [7, 6]);
});
