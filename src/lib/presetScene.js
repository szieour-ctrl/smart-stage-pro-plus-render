// AI Motion preset scenes (demo build, Dec 30, 2026): a 3 s Kling clip inside a 7 s choreographed scene
// (Room Reveal when there is an Original, camera ramp onto a feature, hold, shutter). Narration padding
// lengthens the scene, never the paid clip. Demo jobs only (job.demoMotion).
const crypto = require("crypto");
const sharp = require("sharp");
const { badgePathFor } = require("./badgeAssets");
const { DEMO_MOTION_TEMPLATES, generateKlingClip } = require("./klingMotion");
const { renderCinematicPlan } = require("./cinematicRender");
const { identifyFeatures } = require("./cinematicVision");

const SCENE_SECONDS = 7;
const AI_REVEAL_SECONDS = 9; // Sam, Dec 30: AI Room Reveal scenes run 9 s
const AI_WIPE_SECONDS = 2.1; // the Original holds 1.5 s, then wipes for 0.6 s
const AI_ZOOM_MAX = 1.6;     // the calm zoom after an AI clip, as in the sample Sam approved
const CLIP_SECONDS = 3;
const CROSSFADE = 0.6; // assemble.js's cross-fade between clips
const CUT = 0.1;       // assemble.js's join after a shutter

// Sam, Dec 31: the closing transition takes turns, Flash Pop included. The downward black curtain is out.
const SHUTTERS = ["iris", "side", "two_blade", "flash"];
const WIPES = { classic_reveal: "right_left", luxury_drift: "bloom", cinematic_reveal: "smooth_left" };
// Clip-to-photo transitions, taken in turn so neighboring AI scenes differ.
const HANDOVERS = ["zoom", "swipe", "defocus", "lift"];
const SECOND_IMAGE = new Set(["orbit_arc", "pan_zoom_reveal", "rack_focus"]);

// The preset this frame gets, or null when it renders the way it always has.
function presetFor(job, frame) {
  if (job.demoMotion !== true) return null;
  const motion = frame.useAiMotion ? frame.klingMotionPreset
    : (frame.useRevealEffect && frame.revealEngine === "kling" ? frame.endMotion : null);
  return motion && Object.prototype.hasOwnProperty.call(DEMO_MOTION_TEMPLATES, motion) ? motion : null;
}

const hasPair = (frame) => !!(frame.useRevealEffect && frame.isBeforeAfter && frame.beforeLocalPath);

// The scene style the subscriber's screen shows for this photo: the Room Reveal pick, else the motion pick.
function styleFor(job, frame) {
  if (job.demoMotion !== true) return null;
  const reveal = hasPair(frame);
  const key = reveal ? (frame.revealEngine !== "kling" && frame.revealPreset) : (!frame.useAiMotion && frame.motionPreset);
  if (!key || !Object.prototype.hasOwnProperty.call(STYLE_SECONDS, key)) return null;
  return key === "half_half" && !reveal ? null : key; // half and half needs a pair
}

// The scene style picked to play after an AI movement. It travels in continuationPreset, which AI Motion presets
// do not otherwise use (addContinuationMotion is false). Half and Half is a before-and-after wipe, so it is not offered.
function aiStyleFor(job, frame) {
  const key = frame.continuationPreset;
  if (!presetFor(job, frame) || frame.addContinuationMotion || key === "half_half") return null;
  return Object.prototype.hasOwnProperty.call(STYLE_SECONDS, key) ? key : null;
}

const sceneSeconds = (frame) =>
  (frame.sceneBaseSeconds || SCENE_SECONDS) + (frame.introOutroPaddingSeconds || 0) + (frame.narrationClipPaddingSeconds || 0);

// ── THE EIGHT PROTOTYPE STYLES (Sam's before-and-after sample, Dec 30) ──
// ai_zoom is the AI Motion scene. The rest serve every other demo scene, with their own wipe on a Room Reveal.
const STYLE_SECONDS = { kb_zoom: 7, feature_four: 7, split_open: 7, bloom: 6, half_half: 6, wipe_zoom: 5, diagonal_snap: 5 };
const shutterFor = (turn) => SHUTTERS[turn % SHUTTERS.length];

// ── SCENE LENGTHS (the Crete Island storyboard, Dec 30) ──
// Opening, closing, AI Motion and a main room's first view 7 s; kitchen and bath 6 s; a Room Reveal
// runs as long as its style;
// another view of the room just shown, utility spaces and Hero Shots 5 s.
const LONG_ROOMS = new Set(["exterior", "openplan", "living", "dining", "bedroom"]);
const SHORT_WIDE = new Set(["kitchen", "bathroom"]);
function setSceneLengths(job, frames) {
  if (job.demoMotion !== true) return;
  let previousRoom = null;
  frames.forEach((frame, i) => {
    const style = styleFor(job, frame);
    if (style) frame.sceneStyle = style;
    const aiStyle = aiStyleFor(job, frame);
    if (aiStyle) frame.aiStyle = aiStyle;
    if (frame.isHeroShot) { frame.sceneBaseSeconds = frame.durationSeconds = 5; return; }
    const reveal = !!(frame.useRevealEffect && frame.isBeforeAfter && frame.beforeLocalPath);
    const edge = i === 0 || i === frames.length - 1;
    const room = frame.roomType || "default";
    let seconds = 5;
    if (edge || reveal || frame.useAiMotion) seconds = SCENE_SECONDS;
    else if (room !== previousRoom && LONG_ROOMS.has(room)) seconds = 7;
    else if (room !== previousRoom && SHORT_WIDE.has(room)) seconds = 6;
    previousRoom = room;
    if (reveal && presetFor(job, frame)) seconds = AI_REVEAL_SECONDS;
    // A Scene Style runs its own length, so it moves at the speed it was designed for. Opening and closing scenes keep theirs.
    if (style && !edge && (reveal || !frame.useAiMotion)) seconds = STYLE_SECONDS[style];
    // AI clip, then the whole style at its normal speed (the 0.5 s is what the near-cut join takes off).
    if (aiStyle) seconds = CLIP_SECONDS + (reveal ? AI_WIPE_SECONDS : 0) + STYLE_SECONDS[aiStyle] + CROSSFADE - CUT;
    frame.sceneBaseSeconds = seconds;
    // Ken Burns scenes read durationSeconds. Transformations keep their own AI length.
    if (!reveal && !frame.useAiMotion) frame.durationSeconds = seconds;
  });
}

// A scene ends on its shutter and is joined by a near-cut, so it stays on screen as long as it did
// behind a cross-fade: narrated, base + 0.2 s; unnarrated, base. The last scene keeps its full length.
const clipSeconds = (frame, isLast) => {
  if (isLast) return sceneSeconds(frame);
  return Math.round((sceneSeconds(frame) - CROSSFADE + CUT) * 100) / 100;
};
// The 9:16 version still cross-fades, so it runs that much longer.
const verticalSeconds = (frame, isLast) => clipSeconds(frame, isLast) + (isLast ? 0 : CROSSFADE - CUT);

// ── SECOND FRAME (GPT Image 2.6 Flare, made by the Netlify background function) ──
async function secondImage(preset, imageUrl, {
  fetchImpl = fetch, env = process.env, pollMs = 5000, timeoutMs = 12 * 60 * 1000,
} = {}) {
  const site = new URL(env.VIDEO_WEBHOOK_URL).origin;
  const id = crypto.randomBytes(16).toString("hex");
  const res = await fetchImpl(`${site}/.netlify/functions/motion-angle-background`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-railway-secret": env.RAILWAY_SECRET },
    body: JSON.stringify({ id, preset, imageUrl }),
  });
  if (!res.ok) throw new Error(`second image request refused (${res.status})`);
  const url = `https://${env.S3_BUCKET_NAME}.s3.${env.S3_REGION}.amazonaws.com/smart-stage-finals/motion-angles/${id}.png`;
  for (const until = Date.now() + timeoutMs; Date.now() < until;) {
    await new Promise((r) => setTimeout(r, pollMs));
    if ((await fetchImpl(url, { method: "HEAD" })).ok) return url;
  }
  throw new Error("second image did not arrive in time");
}

// What Kling is asked for. Rack Focus starts on the soft image and ends on the photo;
// Orbit / Arc and Pan + Zoom start on the photo and end on the second angle.
async function clipRequest(preset, frame, make = secondImage) {
  const imageUrl = frame.remoteImageUrl;
  const request = {
    imageUrl, roomType: frame.roomType, isOpenPlan: frame.isOpenPlan, klingMotionPreset: preset,
    durationSeconds: CLIP_SECONDS, demoMotion: true,
  };
  if (!SECOND_IMAGE.has(preset)) return request;
  const made = await make(preset, imageUrl);
  return preset === "rack_focus"
    ? { ...request, imageUrl: made, endImageUrl: imageUrl }
    : { ...request, endImageUrl: made };
}

async function startClip(preset, frame, workDir) {
  return generateKlingClip(await clipRequest(preset, frame), workDir);
}

// ── FEATURES: what the camera ramps onto after the clip ──
function framing(box, width, height) {
  const [x, y, w, h] = box;
  const widest = Math.min(1, (height / width) * (16 / 9));
  const needed = Math.max(w, h * (height / width) * (16 / 9)) * 1.3;
  const zoom = Math.min(Math.max(widest / Math.max(needed, 1e-3), 1.15), 2.2);
  return [x + w / 2, y + h / 2, zoom];
}

// One vision call for all preset scenes. Without it the engine uses its own framings.
async function findFeatures(frames, apiKey, identify = identifyFeatures) {
  const found = new Map();
  if (!frames.length || !apiKey) return found;
  try {
    const seen = await identify({ photos: frames.map(({ i, frame }) => ({ id: String(i), image: frame.localPath })), apiKey });
    for (const { i, frame } of frames) {
      const answer = seen.find((s) => s.id === String(i));
      if (!answer || !answer.features.length) continue;
      const { width, height } = await sharp(frame.localPath).metadata();
      found.set(i, { features: answer.features.map((f) => framing(f.box, width, height)), light: answer.light });
    }
  } catch (err) {
    console.warn(`[presetScene] feature finding failed, using default framings: ${err.message}`);
  }
  return found;
}

function scenePlan({ preset, frame, clipPath, seen, cleanMode, isFirst, isLast, turn = 0, shutterTurn = 0, shutterIn = null }) {
  const pair = hasPair(frame); // the Original shows only when Room Reveal is selected
  const recomposed = !!clipPath && SECOND_IMAGE.has(preset);
  const style = frame.aiStyle || (clipPath ? "ai_zoom" : (frame.sceneStyle || "kb_zoom"));
  // AI scenes and Cinematic use the subscriber's wipe; Classic and Luxury keep the style's own.
  const ownWipe = !!frame.sceneStyle && frame.revealPreset !== "cinematic_reveal";
  // Sam, Dec 31: "Digitally Enhanced" = an AI image-to-video clip, camera-ready photos included;
  // "Recomposed" is added only when Flare made the second image (the 94% crop presets do not get it).
  // A camera-ready photo with camera moves only carries no label.
  // Without clean copies an enhanced photo already has its badge in the picture.
  const aiOnCameraReady = !!clipPath && frame.badgeType === "none";
  const disclosure = recomposed ? "enhanced_recomposed" : (aiOnCameraReady || (cleanMode && frame.badgePngPath) ? "enhanced" : "none");
  return {
    fps: 30, width: 1920, height: 1080,
    scenes: [{
      style,
      seconds: clipSeconds(frame, isLast),
      image: frame.localPath,
      original: pair ? frame.beforeLocalPath : null,
      clip: clipPath || null,
      disclosure,
      reveal: pair && !ownWipe ? (WIPES[frame.revealPreset] || WIPES.classic_reveal) : null,
      reveal_hold: pair ? 1.5 : null,
      original_tag: pair,
      // These clips do not begin on the plain photo, so no camera move runs ahead of them.
      open_on_clip: !!frame.aiStyle || preset === "rack_focus" || preset === "pull_back_wide",
      style_after_clip: !!(clipPath && frame.aiStyle), // the chosen style's own moves follow the clip
      calm_zoom: clipPath && !frame.aiStyle ? AI_ZOOM_MAX : null, // one slow zoom to the top feature, after whichever transition
      handover: HANDOVERS[turn % HANDOVERS.length],
      shutter: shutterFor(shutterTurn),
      shutter_in: shutterIn,
      shutter_out: !isLast,
      direction: isFirst ? 1 : -1,
      ...(seen || {}),
    }],
  };
}

async function renderScene(args, workDir, index, render = renderCinematicPlan) {
  const { path } = await render(scenePlan(args), workDir, `preset_scene_${index}.mp4`);
  return path;
}

// The label laid over an AI clip that plays outside the scene engine. Same rule as above.
function aiClipBadge(job, frame, cleanMode) {
  if (cleanMode && frame.badgePngPath) return frame.badgePngPath;
  return job.demoMotion === true && frame.badgeType === "none" ? badgePathFor("digitally_enhanced") : null;
}

module.exports = { aiClipBadge, aiStyleFor, styleFor, presetFor, sceneSeconds, clipSeconds, verticalSeconds, shutterFor, setSceneLengths, clipRequest, startClip, secondImage, findFeatures, framing, scenePlan, renderScene, SHUTTERS, WIPES, HANDOVERS, SECOND_IMAGE, STYLE_SECONDS };
