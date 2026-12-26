// narrationGen.js — Footage-grounded, timestamp-synced narration.
//
// REPLACES the Netlify-side generate-narration-background.js model
// entirely (that file generated ONE continuous script from room LABELS
// alone, before any rendering happened — Claude never saw the actual
// footage, and the script had no real relationship to clip timing beyond
// a rough duration estimate). Sam's explicit direction (July 14, 2026):
// generic voiceover isn't worth shipping — narration needs to genuinely
// reflect what's in the footage, tastefully, not as a mechanical
// second-by-second description.
//
// This runs HERE, in Railway, AFTER motion clips are rendered — not in
// Netlify before rendering — because it needs two things that don't
// exist until then: the real rendered footage to look at, and each
// clip's real position/duration in the final timeline (computeClipTimeline
// in assemble.js). One Claude vision call sees one representative frame
// per room (assemble.js's extractMidpointFrame) and writes a script
// broken into per-room segments; each segment gets its own ElevenLabs
// call and its own real timestamp; assemble.js's mixAudio places each
// at its correct position instead of playing one track from t=0.

const https = require("https");
const fs = require("fs");
const path = require("path");
const { probeDuration, NARRATION_END_BUFFER_SECONDS } = require("./assemble");

// CORRECTED to 130 (July 18, 2026 — Sam caught a real reasoning error:
// budgeting off the pace FLOOR (115) was the wrong fix. Removing speed
// correction means duration padding and the word ceiling both need to
// agree with EACH OTHER, not each separately hedge against worst case —
// stacking two conservative assumptions doesn't add safety, it just
// creates large unintended dead air. Verified against a real script:
// segment 5 (14 words, base duration only, no extra padding) landed
// almost exactly on target — proof the base per-room durations were
// already reasonably calibrated. The problem was specifically the
// intro/outro EXTRA padding (see renderPipeline.js), sized off 115 wpm
// instead of something close to real observed average pace (~150 wpm
// this session). 130 is a deliberate middle: a little under true average
// (so a script at the ceiling still tends to finish with a small natural
// margin, since real delivery usually runs faster than 130), but not the
// pessimistic floor that was manufacturing multi-second gaps.
const SPEAKING_RATE_WORDS_PER_MINUTE = 130;
const MIN_SEGMENT_WORDS = 6; // even a 3-second bathroom shot gets a real sentence, not one word
// NEW (Hero Shot B-Roll tagging) — a standalone hero shot segment (no
// parent room frame in this batch to merge into — see autoSelect.js's
// applyHeroShotGrouping) is a short detail cutaway, not a room. The normal
// duration-scaled wordBudgetForSegment() would hand it ~9 words at its 4s
// clip length, and MIN_SEGMENT_WORDS's floor of 6 doesn't tighten that
// down either — neither lands in Sam's 5-7 word spec, so this is a
// separate, explicit range for this one case rather than a tweak to the
// general-purpose room budget.
const HERO_SHOT_MIN_WORDS = 5;
const HERO_SHOT_MAX_WORDS = 7;

// NEW (Sam's request — Kling CTA carve-out) — mirrors klingMotion.js's
// KLING_MOTION_TEMPLATES keys for the day/twilight/timelapse family
// exactly (the only Kling presets still reachable on exterior frames as of
// July 18, 2026's scope restriction — see that file's header). These are
// the ONLY case where a clip's real rendered duration is deterministic
// and known in advance, independent of anything narrationGen.js computes:
// renderPipeline.js pads the last clip by NARRATION_OUTRO_PADDING_SECONDS
// (17s) on top of the exterior base (6s) = 23s requested, but
// klingMotion.js's generateKlingClip() hard-clamps to Kling's own 3-15s
// API ceiling — so the real clip is ALWAYS exactly 15s when this preset
// lands on the last frame with narration on, never anything else. Word
// budgets elsewhere in this file already end up correct regardless
// (they're computed from probeDuration() on the real rendered file, after
// the clamp already happened) — this constant exists so the PROMPT can
// say so explicitly and deliberately ("describe the scene, land the CTA,
// you have exactly 15s") instead of Claude inferring purpose from generic
// budget math after the fact.
const KLING_TIMELAPSE_PRESETS = new Set([
  "day_to_twilight_timelapse",
  "twilight_to_day_timelapse",
  "twilight_night_day_timelapse",
]);
const KLING_CTA_CAPPED_DURATION_SECONDS = 15;
// MIN_SPEED/MAX_SPEED removed (July 18, 2026) — were only ever used by
// the now-removed speed-correction call, confirmed permanently inert on
// eleven_v3. generateSegmentAudio() below still accepts an optional
// `speed` param, unused for now, in case a future model swap actually
// supports it — but nothing in this file passes one anymore.
const MAX_FRAMES_PER_GROUP = 4; // cap on how many representative stills go to one vision call per group
// NEW (Sam's feedback — "there is never a breath between clips"): segments
// were timed to fit right up to the instant the NEXT one starts, with zero
// deliberate silence built in. Subtracting this from the available window
// (below) guarantees real, audible breathing room between rooms instead of
// narration butting up against itself.
const SEGMENT_BREATHING_ROOM_SECONDS = 0.5;

function wordBudgetForSegment(durationSeconds) {
  // Slightly tighter than the whole-video version this replaces (no
  // separate end-buffer subtraction needed per segment — mixAudio's
  // overall NARRATION_END_BUFFER_SECONDS backstop still guards the very
  // end of the whole video; individual segments just need to roughly fit
  // their own clip).
  const words = Math.round((durationSeconds / 60) * SPEAKING_RATE_WORDS_PER_MINUTE);
  return Math.max(MIN_SEGMENT_WORDS, words);
}

// Room-type tags where a listing having MULTIPLE distinct instances is
// common — unlike "Kitchen" or "Primary Bedroom," which are typically
// singular per listing. CONFIRMED REAL BUG (Sam's feedback, a genuine
// 4-bedroom listing): 3 secondary bedrooms all tagged generic "Bedroom"
// (only the primary gets its own distinct tag in the UI — see
// ROOM_TYPES in build-video-demo.html) got merged into one narrated
// group when shot back-to-back, since groupContiguousByRoom had no way
// to tell "3 angles of 1 bedroom" apart from "1 angle each of 3
// different bedrooms" — both look identical as contiguous same-label
// runs. Disambiguating by occurrence order below fixes it for the
// common case (one photo per room) at the cost of over-splitting the
// rarer case (someone genuinely shoots multiple angles of the SAME
// secondary bedroom) — a soft failure (slightly more, smaller segments)
// that's clearly preferable to the hard failure this replaces
// (confidently wrong/skipped room content).
const REUSABLE_ROOM_TYPES = new Set(["Bedroom", "Bathroom", "Office", "Flex Room", "Other"]);

function disambiguateRoomLabels(localFrames) {
  const seenCounts = {};
  return localFrames.map((frame) => {
    const raw = frame.roomLabel || frame.roomType || "this room";
    if (!REUSABLE_ROOM_TYPES.has(raw)) return raw;
    seenCounts[raw] = (seenCounts[raw] || 0) + 1;
    return seenCounts[raw] === 1 ? raw : `${raw} ${seenCounts[raw]}`;
  });
}

// ── GROUP CONTIGUOUS CLIPS BY ROOM ───────────────────────────────────────
// REPLACES strict 1:1 segment-per-clip mapping (the root cause of the
// fragmentation Sam flagged after hearing real output — a 3-4.5s clip
// only budgets ~10 words, not enough for a complete thought even with
// speed correction working correctly). Users naturally order multiple
// angles/crops of the same room back-to-back — video_job_frames already
// carries room_label per clip, so a contiguous run of matching labels is
// a free, reliable grouping boundary. A run of length 1 just becomes a
// single-clip group, handled identically to a multi-clip one — no special
// case needed anywhere downstream.
//
// localFrames: the same array renderPipeline.js already has (room_label
// per frame). framePaths/timeline: parallel arrays, same length/order,
// already produced by extractMidpointFrame + computeClipTimeline.
//
// Returns: [{ index, roomLabel, framePaths: [...], startTime, duration }]
// — same shape generateSegmentedScript/generateNarration already expect,
// except framePath (singular) is now framePaths (array).
function groupContiguousByRoom(localFrames, framePaths, timeline) {
  const disambiguatedLabels = disambiguateRoomLabels(localFrames);
  const groups = [];
  for (let i = 0; i < localFrames.length; i++) {
    const roomLabel = disambiguatedLabels[i];
    const prior = groups[groups.length - 1];
    if (prior && prior.roomLabel === roomLabel) {
      prior.framePaths.push(framePaths[i]);
      // NEW (Hero Shot B-Roll tagging) — AND across every frame that
      // merges into this group. A hero shot merged with its parent room's
      // own (non-hero) frame is no longer "standalone" — it's part of a
      // real room segment and should use the normal duration-scaled
      // budget below, not the tighter standalone ceiling. Only a group
      // made ENTIRELY of hero-shot frames (no parent present in this
      // batch — see autoSelect.js's applyHeroShotGrouping) stays flagged.
      prior.isHeroShot = prior.isHeroShot && !!localFrames[i].isHeroShot;
      // Group duration = span from the group's own start to the end of
      // its own last clip (used for the word-budget prompt below). This
      // is deliberately NOT the same as availableWindow (computed later
      // in generateNarration from consecutive groups' real startTimes) —
      // that one accounts for how much real silence exists before the
      // NEXT group starts talking, which is what actually gates whether
      // a too-long read needs speed correction.
      prior.duration = (timeline[i].startTime + timeline[i].duration) - prior.startTime;
    } else {
      groups.push({
        roomLabel,
        framePaths: [framePaths[i]],
        startTime: timeline[i].startTime,
        duration: timeline[i].duration,
        isHeroShot: !!localFrames[i].isHeroShot,
      });
    }
  }

  // FIX (Sam's feedback, real render — outro cut off mid-sentence after
  // "schedule your Priv..."): mixAudio's NARRATION_END_BUFFER_SECONDS
  // hard-trims the ENTIRE narration track 2s before the video's real
  // end, regardless of what any individual segment needed. The final
  // group's word budget was being calculated against its full padded
  // clip duration, with no awareness that buffer eats back into exactly
  // the room the intro/outro padding was meant to create — so the CTA
  // script routinely got written long enough to need time that the
  // buffer then hard-cuts. Subtracting the buffer here means the LAST
  // group's script is written to what will actually survive to air,
  // not what fits before a truncation nobody told it about.
  if (groups.length > 0) {
    const lastGroup = groups[groups.length - 1];
    lastGroup.duration = Math.max(1, lastGroup.duration - NARRATION_END_BUFFER_SECONDS);

    // NEW (Sam's request — Kling CTA carve-out). Only meaningful on the
    // true final group, since renderPipeline.js's outro padding (and
    // therefore Kling's 15s clamp) only ever applies to the LAST frame in
    // the whole video, never an earlier one — a Kling timelapse preset
    // used mid-video would just get its ordinary unpadded duration, no
    // cap in play, nothing to flag.
    const veryLastFrame = localFrames[localFrames.length - 1];
    lastGroup.isKlingCtaCapped = !!(
      veryLastFrame &&
      KLING_TIMELAPSE_PRESETS.has(veryLastFrame.klingMotionPreset)
    );
  }

  // Cap representative frames per group — a 5-angle primary bedroom
  // shouldn't send 5 full images to one vision call. Keep first, last,
  // and evenly spaced frames in between for real angle coverage rather
  // than just the first N in sequence.
  groups.forEach((g) => {
    if (g.framePaths.length > MAX_FRAMES_PER_GROUP) {
      const step = (g.framePaths.length - 1) / (MAX_FRAMES_PER_GROUP - 1);
      const keepIndices = [...new Set(
        Array.from({ length: MAX_FRAMES_PER_GROUP }, (_, k) => Math.round(k * step))
      )];
      g.framePaths = keepIndices.map((idx) => g.framePaths[idx]);
    }
  });

  // FIX (July 18, 2026 — real render, Sam's report: narration routinely
  // ran over even on ordinary mid-video segments, not just the outro; and
  // "there's supposed to be a breathing pause between clips" wasn't
  // actually happening). Root cause, confirmed against assemble.js's real
  // numbers: this function was handing generateSegmentedScript's word-
  // budget PROMPT the group's raw `duration` (for a single-clip group,
  // just that clip's own rendered length) — but the ENFORCEMENT check in
  // generateNarration() below computed something ELSE: the real gap to
  // the NEXT group's startTime, minus SEGMENT_BREATHING_ROOM_SECONDS.
  // Those two numbers were never the same number. computeClipTimeline()
  // in assemble.js spaces consecutive clips CROSSFADE_DURATION (0.6s)
  // apart specifically BECAUSE of the crossfade overlap — so the real gap
  // between one segment's start and the next is always 0.6s tighter than
  // a clip's raw duration, before SEGMENT_BREATHING_ROOM_SECONDS (0.5s)
  // is even subtracted on top. That's up to 1.1s of real-world tightening
  // the word budget never saw — Claude was routinely told it had ~1s more
  // room than it actually got, wrote to that generous budget, and then
  // got cut off against the real one. Computing availableWindow ONCE here
  // — the same value used for both the prompt AND the correction check
  // below — makes the two impossible to disagree again.
  groups.forEach((g, i) => {
    const nextStart = i < groups.length - 1 ? groups[i + 1].startTime : null;
    g.availableWindow = Math.max(1, (nextStart !== null ? nextStart - g.startTime : g.duration) - SEGMENT_BREATHING_ROOM_SECONDS);
  });

  return groups.map((g, i) => ({ index: i, ...g }));
}

// ── WORD-CEILING ENFORCEMENT ─────────────────────────────────────────────
// NEW (this session — real render evidence: Claude was NOT respecting its
// own stated word ceiling, despite extremely explicit prompt language
// ("HARD CEILING, not a suggestion... the single most important
// constraint"). Measured against a real render: every non-final segment
// ran 115-160% of its stated target; the final segment ran 145%. This is
// the SAME category of failure this file already fixed twice before (the
// address token Claude just didn't use; the JSON-array preamble Claude
// added despite being told not to) — same lesson: stop depending on
// instruction compliance for anything that must be exactly right, enforce
// it in code instead. eleven_v3 has no speed correction (see below), so
// word count is the ONLY lever left to guarantee a segment fits its
// window — this has to actually hold, not just be asked for.
//
// Trims to the last sentence-ending punctuation within the budget when
// there is one reasonably close to the cutoff (so a trim still reads as
// a complete thought), otherwise hard-trims to the word count and adds a
// period — better than mid-word ElevenLabs audio truncation either way,
// but a sentence-boundary trim sounds like a deliberate edit rather than
// a cutoff.
// Trailing function words that should never be the last word of a
// mechanically-trimmed segment — confirmed from real render evidence
// (the loft segment landed on "...with its own window and.", earlier
// renders landed on "...to the." and "...with natural."). Stranding one
// of these at the end reads as an obviously broken cutoff even when the
// word count and punctuation rules above are otherwise satisfied; backing
// up past it to the last real content word reads as an intentional,
// if abrupt, ending instead.
const TRAILING_STOPWORDS = new Set([
  "a", "an", "the", "and", "or", "but", "to", "with", "in", "on", "at",
  "for", "from", "of", "near", "through", "into", "onto", "over", "under",
  "between", "toward", "towards", "beside", "above", "below", "by", "as",
]);

function stripTrailingStopwords(text) {
  const words = text.replace(/[.!?]+$/, "").trim().split(/\s+/).filter(Boolean);
  while (words.length > 1 && TRAILING_STOPWORDS.has(words[words.length - 1].toLowerCase())) {
    words.pop();
  }
  const rejoined = words.join(" ");
  return /[.!?]$/.test(rejoined) ? rejoined : rejoined + ".";
}

function enforceWordCeiling(text, maxWords) {
  if (!text) return text;
  const words = text.trim().split(/\s+/).filter(Boolean);
  if (words.length <= maxWords) return text.trim();

  // NEW (this session — Sam's explicit direction after a real render: "31
  // words is definitely 2 clips [worth of content] — Claude needs to
  // attempt reframing before chopping at a '.' or ','. The other option
  // is [fast-pace]."). Before EVER cutting content, try keeping the
  // WHOLE script — tagged for brisker delivery — as long as it's only
  // modestly over budget. A multi-photo group that wrote a genuinely
  // fuller two-sentence script (one clip's worth each) losing the entire
  // second sentence to a mechanical trim is a worse outcome than both
  // surviving at a slightly quicker pace. Same caveat as the CTA's tag:
  // this is a directorial suggestion to Eleven v3, not a guaranteed
  // speedup — the [narration wpm] log below shows whether it's actually
  // landing faster on the real voice; if it isn't, this multiplier should
  // come back down rather than staying at 1.35x.
  if (words.length <= Math.floor(maxWords * PACE_TAG_BUDGET_MULTIPLIER)) {
    console.log(`[narration] Segment (${words.length} words) exceeds its ${maxWords}-word budget but fits within the ${PACE_TAG_BUDGET_MULTIPLIER}x pace-tag allowance — tagging ${SEGMENT_PACE_TAG} instead of trimming content.`);
    return `${SEGMENT_PACE_TAG} ${text.trim()}`;
  }

  let trimmed = words.slice(0, maxWords).join(" ");

  // FIX (this session — real render: "At the far end." played as its own
  // segment, a grammatically complete-LOOKING but semantically empty
  // fragment — a dependent clause punctuated like a full sentence). OLD
  // behavior only used a real sentence-ending period if it fell past the
  // halfway point of the trimmed slice — meaning a short-but-COMPLETE
  // first sentence lost out to a comma-boundary cut of a second,
  // INCOMPLETE sentence, exactly backwards. A genuinely complete sentence
  // shorter than the target is a fine outcome (this codebase's own
  // established philosophy: a short segment is just a beat of natural
  // silence, not a defect) and should always be preferred over a
  // fragment dressed up with a trailing period. Now gated on real content
  // surviving (MIN_SEGMENT_WORDS), not on where the period happens to
  // fall.
  const lastPunctIdx = Math.max(trimmed.lastIndexOf("."), trimmed.lastIndexOf("!"), trimmed.lastIndexOf("?"));
  if (lastPunctIdx > -1) {
    const periodCut = trimmed.slice(0, lastPunctIdx + 1);
    if (periodCut.split(/\s+/).filter(Boolean).length >= MIN_SEGMENT_WORDS) {
      return periodCut;
    }
  }
  // No usable sentence-ending punctuation within budget (either none
  // exists, or the only one found was too short to be a real sentence).
  // Back up to the last comma instead, so the cut lands on a natural
  // pause rather than mid-phrase.
  //
  // FIX (this session) — require the same MIN_SEGMENT_WORDS floor here
  // too, not just a minimum CHARACTER length. "At the far end," passed
  // the old character-length check but is a dependent clause with no
  // verb of its own; stripTrailingStopwords then adds a period, turning
  // it into a sentence-shaped non-sequitur. Below the word floor, fall
  // through to the raw cutoff instead of accepting a short, plausible-
  // looking-but-empty phrase.
  const lastCommaIdx = trimmed.lastIndexOf(",");
  if (lastCommaIdx > trimmed.length * 0.4) {
    const clean = stripTrailingStopwords(trimmed.slice(0, lastCommaIdx));
    if (clean.split(/\s+/).filter(Boolean).length >= MIN_SEGMENT_WORDS) return clean;
  }
  return stripTrailingStopwords(trimmed);
}

// FIX (this session — real render evidence: script was "The home glows
// beautifully at dusk. This is 234 Bent Tree Ct." — address spoken, then
// silence, on a 14s clip with real time to spare). Root cause was this
// function's own prior design: when the CTA had no clean sentence/comma
// boundary within its trimmed budget, it dropped the line ENTIRELY rather
// than risk a fragment — "no CTA" was being treated as better than a
// slightly-awkward CTA. Real evidence says the opposite: a 14s clip
// landing completely silent after the address is a much more noticeable
// defect than a CTA that reads a little quickly. Sam's fix (July 23,
// 2026): before ever trimming or dropping, try keeping the CTA WHOLE and
// asking Eleven v3 to deliver it faster via an inline audio tag instead —
// v3 supports directorial tags like [rushed]/[fast-paced]/[rapid-fire]
// (NOT a `speed` API param — confirmed elsewhere in this file that speed
// does nothing on v3; this is a text-embedded delivery cue the model
// interprets, not a hard timing guarantee). Only falls through to
// trim/drop logic if the CTA is too long even for a generously tagged
// budget.
//
// CLOSING_PACE_TAG / PACE_TAG_BUDGET_MULTIPLIER are deliberately
// conservative: a tag is a suggestion to the model, not a guaranteed
// speedup, and ElevenLabs' own docs note Professional Voice Clones (the
// voice this codebase uses) aren't fully optimized for v3 yet — so this
// should be watched against real measured-wpm logs (see [narration wpm]
// below) before trusting it for a bigger multiplier. 1.35x is intentionally
// modest: enough to rescue a CTA that's only somewhat over budget, not a
// license to write arbitrarily long closings.
// Combined tag, not just a pace cue alone (Sam's addition) — v3 supports
// layering multiple delivery tags together (documented pattern: e.g.
// "[frustrated] ... [interjecting]"). [fast-paced] alone risks the CTA
// sounding thin/hurried once sped up; pairing it with [confident] keeps
// the assured, inviting tone while still buying back real time. Space-
// separated bracket tags, both applied as a prefix to the line.
const CLOSING_PACE_TAG = process.env.CLOSING_PACE_TAG || "[fast-paced] [confident]";
const PACE_TAG_BUDGET_MULTIPLIER = 1.35;
// NEW (this session — Sam's explicit direction: a 2-clip multi-photo
// group that wrote a genuinely fuller script, only to have it collapse
// to a fragment of itself via mechanical trimming, is a worse outcome
// than a slightly brisker delivery that keeps both real observations.
// Reuses the same pace-tag rescue already proven for the CTA, generalized
// to ordinary segments — see enforceWordCeiling below. Separate env var
// from CLOSING_PACE_TAG since room narration doesn't need "[confident]"
// the way a sales CTA does.
const SEGMENT_PACE_TAG = process.env.SEGMENT_PACE_TAG || "[fast-paced]";
// Absolute last resort — used only when Claude's own CTA can't be
// salvaged even with the pace tag AND has no clean trim boundary. A real,
// generic CTA beats dead air every time; this is intentionally short so
// it fits almost any remaining window.
const FALLBACK_CLOSING_LINE = process.env.FALLBACK_CLOSING_LINE || "Reach out today to schedule your private showing.";

function enforceClosingWordCeiling(text, maxWords) {
  if (!text) return text;
  const words = text.trim().split(/\s+/).filter(Boolean);
  if (words.length <= maxWords) return text.trim();

  // NEW — try the whole line, tagged for faster delivery, before trimming
  // anything. Real timing isn't guaranteed by the tag, so this is capped
  // at a modest multiplier rather than treated as truly unlimited room.
  if (words.length <= Math.floor(maxWords * PACE_TAG_BUDGET_MULTIPLIER)) {
    console.log(`[narration] Closing/CTA (${words.length} words) exceeds its ${maxWords}-word budget but fits within the ${PACE_TAG_BUDGET_MULTIPLIER}x pace-tag allowance — tagging ${CLOSING_PACE_TAG} instead of trimming.`);
    return `${CLOSING_PACE_TAG} ${text.trim()}`;
  }

  const trimmed = words.slice(0, maxWords).join(" ");
  const lastPunctIdx = Math.max(trimmed.lastIndexOf("."), trimmed.lastIndexOf("!"), trimmed.lastIndexOf("?"));
  if (lastPunctIdx > trimmed.length * 0.5) {
    return `${CLOSING_PACE_TAG} ${trimmed.slice(0, lastPunctIdx + 1)}`;
  }
  const lastCommaIdx = trimmed.lastIndexOf(",");
  if (lastCommaIdx > trimmed.length * 0.4) {
    const clean = stripTrailingStopwords(trimmed.slice(0, lastCommaIdx));
    // Require a real amount of content survived the trim (not just "This
    // home,") — otherwise this is barely better than the raw fallback.
    if (clean.split(/\s+/).filter(Boolean).length >= 4) return `${CLOSING_PACE_TAG} ${clean}`;
  }
  // CHANGED (this session) — previously dropped to "" here. Real evidence
  // shows that produces a fully silent outro on a clip with real time to
  // spare, which is worse than a generic-but-real CTA. Falls back to a
  // fixed line instead of dead air; only reachable when even the pace-tag
  // allowance and a clean-boundary trim both failed.
  console.log(`[narration] Closing/CTA line had no clean boundary within its ${maxWords}-word budget even with the pace-tag allowance — using the fixed fallback CTA rather than leaving the outro silent.`);
  return `${CLOSING_PACE_TAG} ${FALLBACK_CLOSING_LINE}`;
}

function enforceCombinedWordCeiling(text, closing, maxWords) {
  const textWords = (text || "").trim().split(/\s+/).filter(Boolean).length;
  const closingWords = (closing || "").trim().split(/\s+/).filter(Boolean).length;
  const total = textWords + closingWords;
  if (total <= maxWords) return { text, closing };

  const excess = total - maxWords;
  if (closingWords >= excess) {
    return { text, closing: enforceClosingWordCeiling(closing, closingWords - excess) };
  }
  // Trimming closing alone isn't enough — trim text too, but still run
  // the closing through enforceClosingWordCeiling (pace tag / fallback
  // line) rather than dropping it outright, for the same reason as above:
  // a CTA that needs both fields squeezed is still better delivered than
  // silent.
  return {
    text: enforceWordCeiling(text, Math.max(3, textWords - (excess - closingWords))),
    closing: enforceClosingWordCeiling(closing, Math.max(4, closingWords - excess)),
  };
}


// segments: [{ index, roomLabel, framePaths: [...], duration }] — one or
// more representative frames per segment (see groupContiguousByRoom).
// Returns: [{ index, text }] in the same order.
function generateSegmentedScript(address, segments, apiKey) {
  return new Promise((resolve, reject) => {
    // REBUILT (July 20, 2026 — real evidence the placeholder-token
    // version wasn't good enough either): the previous fix asked Claude
    // to write a literal {{ADDRESS}} token instead of the real address.
    // A real render showed Claude just... didn't use it — wrote the full,
    // correct street address directly into the sentence anyway, token
    // never appearing anywhere in the output. That's the SECOND
    // instruction-compliance approach to fail against real evidence (the
    // first was "cut the room detail if it doesn't fit," which also
    // didn't hold). Removing the dependency on compliance entirely this
    // time, not trying a third wording: the final group's response now
    // has TWO separate fields — "text" (room/exterior detail only) and
    // "closing" (the CTA only) — and BOTH are explicitly told to contain
    // NO address/location content whatsoever. The real address is
    // inserted as our own fixed, deterministic sentence BETWEEN them in
    // code, after generation (see the resolve() call below) — there's
    // nothing left for Claude to get right or wrong about it, because
    // it's never asked to touch it at all, not even via a token.
    // CHANGED (this session — Sam's request: the CTA should only ever say
    // the street address, never city or state). Splits on the first comma
    // — every address seen in this codebase so far follows "123 Street,
    // City, State" formatting, so the street portion is reliably
    // everything before that first comma. Also directly helps the CTA's
    // real timing problem (see NARRATION_OUTRO_PADDING_SECONDS in
    // renderPipeline.js and the CTA-specific pace note below): a shorter
    // fixed sentence means more of the segment's real budget is available
    // for Claude's own writing.
    const streetOnly = address ? address.split(",")[0].trim() : "";
    const addressSentence = streetOnly ? `This is ${streetOnly}.` : "";
    const addressWordCount = addressSentence ? addressSentence.split(/\s+/).filter(Boolean).length : 0;

    // NEW (this session) — computed once, used for BOTH the prompt text
    // below and the post-response enforcement further down. Previously
    // this was inline in the segmentDescriptions .map() only, with no way
    // to check Claude's actual output against it afterward — the prompt
    // said "hard ceiling" but nothing ever verified that ceiling was
    // respected. See enforceWordCeiling's own comment for why that
    // mattered (real render evidence: it wasn't).
    // NEW (this session — real evidence across multiple renders): the
    // final/CTA segment consistently measures a SLOWER real spoken pace
    // than ordinary room narration — 115-124 wpm vs 140-165 for typical
    // descriptive segments, every time, not a one-off. This makes sense:
    // it's the one segment with a street number, an address, and other
    // numbers/proper nouns, which TTS models generally speak more
    // deliberately than casual descriptive prose. Budgeting it at the
    // same 130wpm as everything else was mathematically correct (the
    // enforcement hit its target exactly) but still overran, because the
    // ASSUMPTION itself didn't match this segment's real content type.
    // Confirmed on a real render: 29 words at the general 130wpm rate
    // "should" take 13.4s: it actually took 15.07s — matches 115wpm
    // almost exactly. This is content-aware, not a blanket rate change —
    // ordinary segments keep the real observed ~140-165wpm average
    // headroom SPEAKING_RATE_WORDS_PER_MINUTE(130) already reflects.
    const CTA_SPEAKING_RATE_WORDS_PER_MINUTE = 115;
    const wordTargets = segments.map((s, i) => {
      const isFinal = i === segments.length - 1;
      // NEW (Hero Shot B-Roll tagging) — a standalone hero-shot-only group
      // (isHeroShot survives groupContiguousByRoom's AND-reduction only
      // when no parent room frame merged in) gets the tight 5-7 word
      // ceiling regardless of its actual clip duration, overriding the
      // normal duration-scaled/final-segment logic below. A hero shot that
      // DID merge into its parent's group never reaches this branch —
      // isHeroShot is false on that group, so it's just normal room
      // narration with more frames, no special treatment needed.
      if (s.isHeroShot) return HERO_SHOT_MAX_WORDS;
      const rawWordTarget = isFinal
        ? Math.max(MIN_SEGMENT_WORDS, Math.round((s.availableWindow / 60) * CTA_SPEAKING_RATE_WORDS_PER_MINUTE))
        : wordBudgetForSegment(s.availableWindow);
      return isFinal ? Math.max(10, rawWordTarget - addressWordCount) : rawWordTarget;
    });

    const segmentDescriptions = segments
      .map((s, i) => {
        const marker = segments.length === 1
          ? " — THIS IS BOTH THE OPENING AND CLOSING GROUP (the only group in this video)"
          : i === 0 ? " — THIS IS THE OPENING GROUP" : (i === segments.length - 1 ? " — THIS IS THE CLOSING GROUP" : "");
        const isFinal = i === segments.length - 1;
        const wordTarget = wordTargets[i];
        const targetNote = s.isKlingCtaCapped
          ? `this is a Kling Time-Lapse closing clip — the rendered video is HARD-CAPPED at exactly ${KLING_CTA_CAPPED_DURATION_SECONDS}s regardless of anything else, no exceptions. Describe the exterior scene briefly and land the call-to-action within that fixed window — target ${wordTarget} words max combined across "text" and "closing" (address sentence inserted afterward, already accounted for, don't write about it). Don't write toward more room than this — it does not exist.`
          : s.isHeroShot
          ? `this is a short B-roll detail cutaway, not a full room — target ${HERO_SHOT_MIN_WORDS}-${HERO_SHOT_MAX_WORDS} words, one short phrase naming the specific feature shown, not a full room description`
          : isFinal
          ? `target ${wordTarget} words max combined across "text" and "closing" (a separate fixed address sentence gets inserted between them afterward — already accounted for, don't write about it)`
          : `target ${wordTarget} words max`;
        const photoNote = s.framePaths.length > 1 ? ` — MULTI-PHOTO GROUP (${s.framePaths.length} angles of this same space) — this is a bigger target for a real reason, write two or three sentences covering different real aspects of it, not one terse line` : "";
        return `Group ${i + 1}: "${s.roomLabel}"${marker} — ${s.framePaths.length} frame(s) shown for this group${photoNote} — ${targetNote} (this group has about ${s.availableWindow.toFixed(1)}s of real speaking room before the next group starts).`;
      })
      .join("\n");

    const promptText = `You are writing narration for a real estate video tour. You are shown one or more still frames per group, grouped in the order they appear in the video.

IMPORTANT: frames are grouped because they were tagged with the same room-type label (e.g. "Bathroom") and appear consecutively. Most of the time that means they genuinely ARE the same physical room shown from different angles or crops — but room-type tags don't guarantee that. Occasionally a group will actually contain two distinct rooms of the same type placed back-to-back (e.g. a primary bath, then a guest bath). Look at what's actually different across the frames in each group and judge for yourself:
- If they're clearly the same space (same fixtures, same finishes, same layout from a different angle) — narrate it as one continuous room description, as usual.
- If they're clearly DIFFERENT rooms that just share a type — say so distinctly in the narration (e.g. "...and down the hall, a second full bath offers..."), don't blend two different rooms into one generic description as if they were one.

Address: ${address || "this property"} (for your own context only — see the FINAL group rule below for exactly how/whether to reference this; do not assume every group should mention it)

${segmentDescriptions}

IMPORTANT — exterior accuracy: for any group whose room label suggests an EXTERIOR shot (exterior, yard, backyard, front yard, pool, patio, curb appeal), be cautious about ONE specific thing: this platform sometimes adds outdoor furniture/staging (a firepit, patio dining set, planters) or enhances landscaping (fresh lawn, trimmed hedges, seasonal flowers) that may not reflect the property's real, permanent condition. Do NOT describe added outdoor furniture or specific landscaping details (lawn condition, plantings, hedges) as if they're confirmed, permanent features of the property. Time of day and lighting (golden hour warmth, twilight glow) ARE safe to describe normally — that's just atmosphere, not a factual claim about the property itself. Stick to the home's own architectural features (roofline, siding material, window style) plus safe lighting/mood description; just avoid asserting specific outdoor furnishings or landscaping as real. Interior rooms don't need this caution; describe what you actually see in interiors normally.

Write ONE narration segment per GROUP (not per frame) — but how MUCH you write should scale with that group's own word target above, not be the same terse length regardless of group size. A group made of several photos of the same space (a multi-angle primary suite, a multi-room open-plan area) has a bigger combined word target for a real reason — the viewer spends more time there, and it deserves a fuller description covering more of what actually makes that space work, not the same single one-liner a quick single-photo shot gets. Leaving most of a large group's available time as silence just to stay brief is not the goal here; using the time you're actually given to say more about a space that earned more coverage is.
- A single-photo group with a small word target (roughly 10-15 words): ONE sentence, one specific detail, exactly as before.
- A multi-photo group with a meaningfully larger word target (roughly 20+ words): write TWO to THREE sentences covering genuinely different aspects of the space — not padding the same observation with filler, but naming two or three distinct real things worth mentioning (e.g. the sightline AND a standout finish AND how the space connects to what's next), the way someone giving an unhurried, attentive tour of a space they lingered in would actually talk about it.
- IMPORTANT — when a space appears as a multi-photo group (two, sometimes three photos of the same room or area), that is not incidental: the client chose to showcase THAT specific space more than the others. Treat it as a deliberate spotlight, not a technical curiosity to smooth over. When the extra photos are genuinely just different angles of the SAME view with nothing new to observe (not every multi-photo group has three distinct things to say): do NOT invent a second or third "aspect" that isn't really there just to hit a sentence count, and do NOT default to a short, vague, generic line either — that wastes the real time this room earned by being chosen for extra coverage. Instead, go DEEPER on the one real, specific, worthwhile feature or benefit the space does offer — the kind of detail an attentive tour guide would actually elaborate on when they lingered somewhere the client clearly wanted highlighted (why the layout works, what makes the finish or the light or the proportions genuinely good) — and use close to the full word target saying that well, rather than settling for a thin summary. A merged group's narration should feel like it filled the time this room earned, through depth on something real if not through breadth across several things — this room was chosen to stand out, so the narration should make it stand out.
Regardless of length: pick real, grounded observations — not a list, not room type plus finishes plus layout plus a value statement. Grounded observations (a material, a light quality, a standout feature) said naturally, not an inventory of the room. Say the room's name once when you start describing it — don't re-announce it for every frame that's clearly still the same space — but if the group turns out to span more than one real room (see above), make sure narration reflects that rather than silently describing only one of them.
- When a group's label is a generic/umbrella term (e.g. "Open Plan," "Living Area") rather than a specific single room, and the frames actually show multiple RECOGNIZABLE distinct areas (a kitchen island, a dining table, a living room seating arrangement) — name each recognizable area you can actually identify, one clause per area, rather than writing one blended impression that never differentiates them (e.g. "a waterfall-edge island anchors the kitchen, an adjacent dining nook catches morning light, and the living area opens beyond it" — not "the open-plan space features great finishes and natural light throughout"). This is what makes multi-room umbrella groups read as covering genuinely different spaces instead of one vague impression stretched across three photos.

This is NOT a mechanical, second-by-second description of each image, and it is NOT a features list — it should read like someone who toured the home and mentioned what was actually worth noting about each room in passing, tastefully, in a warm, professional, conversational tone. The segments together should feel like one continuous, cohesive walkthrough — each one can build on the last — not a series of disconnected blurbs.

Rules:
- Third person only (never "I" or "my listing").
- Never invent square footage, bedroom/bathroom counts, or amenities not visible in the photos.
- Sentence count scales with the word target given (see above) — a small target gets one sentence, a larger multi-photo target gets two or three. This is the single most important constraint either way: a segment that tries to cram more detail than its OWN target allows — regardless of how many sentences that takes — will not fit its window and will get cut off mid-sentence. Match your length to the number actually given, not to some other feeling from the photos.
- Each group's word target is a HARD CEILING, not a suggestion. There is no correction step after this — whatever you write plays at natural pace in exactly the time given. Going even slightly over means the audio gets cut off mid-word, which sounds like a broken, amateur edit. When in doubt, write UNDER the target, never over it — a slightly short segment just means a beat of natural silence, which is fine; an over-budget one is a real, audible defect.
- Vary how each segment opens. Do NOT start consecutive (or most) segments with the same phrase (e.g. "Here we have," "This room features") — that reads as a stutter when segments play back to back. Vary sentence structure across the whole script the way a real person naturally would, not a template being refilled per room.
- THE OPENING GROUP IS DIFFERENT FROM AN ORDINARY GROUP: a video needs a strong opening. It must (1) give one real, grounded observation about the room or exterior actually shown — same as any other group — combined naturally with (2) a brief, warm welcome that references the property's general LOCATION (city, or street + city informally — e.g. "Welcome to Main Street in Roseville," or "This beautiful Roseville home..."). Keep it informal and brief — do NOT recite the complete formal address (street number, city, state, zip) as if reading a mailing label here; that full, precise address belongs only at the close (see below), not here.
- THE FINAL GROUP HAS A DIFFERENT RESPONSE SHAPE FROM EVERY OTHER GROUP — instead of one "text" field, it needs TWO fields: {"index": N, "text": "...", "closing": "..."}. The CLOSING is the priority for this segment — it's the payoff of the entire video, not an equal partner with the room description. "text" = a BRIEF room/exterior mention, a few words at most (e.g. "The covered patio glows at twilight" is already enough — do not give this the same one-full-sentence treatment an ordinary group gets). "closing" = a strong, original call to action inviting a showing, and it should get the MAJORITY of this segment's word budget, not whatever's left over after a full room description. NEITHER field should mention the address, street name, city, state, or any part of the location — say NOTHING about where the property is in either field. The complete, exact address gets inserted automatically BETWEEN "text" and "closing" after you respond (a separate, fixed sentence you never see or write) — so the two fields you write will be read as: [your text] + [inserted address sentence] + [your closing], and need to flow naturally into that gap without referencing it directly. Combined word count for "text" + "closing" together must stay within this group's target above — and if anything has to give to make that fit, it should be "text" getting shorter, never "closing."
- For the CTA ("closing" field) specifically: do NOT write the literal phrase "schedule your private showing" (or close variants like "schedule your private tour/viewing") — that exact instruction already appears as on-screen text on the closing card that follows this segment, so saying it verbatim here is pure repetition. Write something that earns the invitation instead — a genuine, warm reason to come see it in person, in your own words, not the boilerplate line the viewer is about to read anyway.
- If the FINAL group's image looks like a branded closing card rather than an ordinary room/exterior photo — visible overlaid text (an address, a tagline), a darkened or gradient-scrimmed background rather than a naturally-lit room — do NOT describe it as if it were a normal room in the "text" field, and do NOT read the on-screen text aloud verbatim like you're narrating a sign. Instead, "text" can be a brief, natural transition line (no address, no room description) and "closing" the original CTA — the inserted address sentence between them still applies exactly the same way.
- Return ONLY a JSON array, nothing else — no markdown fences, no prose before or after. Every entry except the final group uses {"index": N, "text": "..."}; the final group entry uses {"index": N, "text": "...", "closing": "..."} as described above. Exactly ${segments.length} entries, one per group, in the order shown.`;

    const content = [{ type: "text", text: promptText }];
    // FIX (this session — real render evidence: Claude's returned array
    // came back one entry short of the group count, cascading a
    // misalignment where a later group's narration played during an
    // earlier group's clip, and the true final group got no narration at
    // all). Root cause: every image from every group used to be pushed
    // into ONE flat, undifferentiated sequence, with group boundaries
    // existing ONLY in the text description above (frame counts per
    // group) — Claude had to correctly COUNT through a long unlabeled
    // image stream to know which images belonged to which group, with no
    // structural reinforcement at all. With several similar-looking
    // consecutive images (e.g. two bedroom angles, then a bath, then a
    // closet), miscounting by even one image is exactly the kind of thing
    // that produces a merged/skipped group. Now each group's images are
    // preceded by their own explicit text marker, so group membership is
    // structural — never dependent on Claude counting correctly through
    // an undifferentiated blob.
    segments.forEach((s, i) => {
      content.push({
        type: "text",
        text: `--- Images for Group ${i + 1}: "${s.roomLabel}" (${s.framePaths.length} frame(s)) ---`,
      });
      s.framePaths.forEach((framePath) => {
        const imageData = fs.readFileSync(framePath).toString("base64");
        content.push({
          type: "image",
          source: { type: "base64", media_type: "image/jpeg", data: imageData },
        });
      });
    });

    const bodyStr = JSON.stringify({
      model: "claude-sonnet-4-6",
      max_tokens: 2000,
      messages: [{ role: "user", content }],
    });

    const req = https.request({
      hostname: "api.anthropic.com",
      path: "/v1/messages",
      method: "POST",
      headers: {
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(bodyStr),
      },
    }, (res) => {
      let data = "";
      res.on("data", (c) => (data += c));
      res.on("end", async () => {
        try {
          const parsed = JSON.parse(data);
          const text = parsed?.content?.find((b) => b.type === "text")?.text;
          if (!text) return reject(new Error(`Claude returned no script text: ${data.slice(0, 300)}`));
          // Strip markdown fences defensively — the prompt explicitly
          // forbids them, but models occasionally add them anyway.
          const cleaned = text.trim().replace(/^```(json)?/i, "").replace(/```$/, "").trim();
          // FIX (July 21, 2026 — real render failure): a real response came
          // back with a full reasoning preamble BEFORE the JSON array
          // ("Looking at the frames carefully:\n\n- Group 1: ... Group 2:
          // ..."), despite the prompt's explicit "Return ONLY a JSON array,
          // nothing else — no prose before or after." JSON.parse(cleaned)
          // failed immediately ("Unexpected token L... at position 0") since
          // `cleaned` started with "Looking", not "[". This is the SAME
          // category of problem this file has hit twice before (the address
          // token and the "cut room detail" instruction-compliance
          // failures) — asking Claude to comply with a strict output shape
          // isn't reliable, so stop depending on it entirely rather than
          // trying a differently-worded instruction a third time. Instead
          // of assuming `cleaned` IS the array, find the JSON array
          // EMBEDDED in it — from the first "[" to the last "]" — and parse
          // only that substring. This works whether Claude adds prose
          // before, after, both, or neither.
          const arrayStart = cleaned.indexOf("[");
          const arrayEnd = cleaned.lastIndexOf("]");
          if (arrayStart === -1 || arrayEnd === -1 || arrayEnd < arrayStart) {
            throw new Error(`No JSON array found in Claude's response. Raw: ${cleaned.slice(0, 500)}`);
          }
          const jsonSlice = cleaned.slice(arrayStart, arrayEnd + 1);
          const segmentsOut = JSON.parse(jsonSlice);
          if (!Array.isArray(segmentsOut)) throw new Error("Claude's response was not a JSON array");
          // REBUILT (July 20, 2026) — no more token substitution (the
          // previous approach Claude simply didn't use, writing the real
          // address directly instead — confirmed on a real render). The
          // final segment now arrives as separate "text"/"closing" fields
          // that never contained any address content in the first place
          // (nothing to substitute, nothing to strip) — this just joins
          // them with our own fixed, always-correct address sentence
          // built earlier in this function. Every other segment is
          // untouched, using its "text" field exactly as before.
          // NEW (this session) — enforce the word ceiling Claude was told
          // to respect but consistently didn't (see enforceWordCeiling's
          // header comment for the real evidence). Matches by ARRAY
          // POSITION against wordTargets, computed above from the same
          // segments/availableWindow data the prompt itself used — same
          // position-based-matching convention generateNarration() below
          // already uses for the equivalent reason (never trust a model
          // to correctly echo back an index we handed it).
          //
          // Two layers: first, ONE targeted retry call asking for a real
          // rewrite of just the over-budget segments (better output when
          // it works — preserves grammar instead of chopping a sentence
          // mid-clause). Then mechanical enforceWordCeiling/
          // enforceCombinedWordCeiling runs regardless, on whatever came
          // out of that, as the actual guarantee — the retry is a quality
          // improvement attempt, never the thing the timing constraint
          // depends on holding.
          const overBudgetIndices = [];
          const overBudgetPayload = [];
          segmentsOut.forEach((entry, i) => {
            const maxWords = wordTargets[i];
            if (maxWords === undefined) return;
            const textWords = (entry.text || "").trim().split(/\s+/).filter(Boolean).length;
            const closingWords = typeof entry.closing === "string" ? entry.closing.trim().split(/\s+/).filter(Boolean).length : 0;
            if (textWords + closingWords > maxWords) {
              overBudgetIndices.push(i);
              overBudgetPayload.push({ text: entry.text, closing: entry.closing, maxWords });
            }
          });

          if (overBudgetIndices.length > 0) {
            const rewritten = await regenerateOverBudgetSegments(overBudgetPayload, apiKey);
            // NEW (this session — real gap: a real render showed trimmed-
            // looking output with no way to tell from the logs whether the
            // retry rewrite had engaged at all, or whether every one of
            // these segments fell straight through to mechanical trimming
            // instead. This log line is what was missing — success was
            // silent before, only failure logged anything.
            console.log(
              rewritten
                ? `[narration retry] ${overBudgetIndices.length} over-budget segment(s) (positions: ${overBudgetIndices.join(", ")}) got a rewrite from the retry pass.`
                : `[narration retry] ${overBudgetIndices.length} over-budget segment(s) (positions: ${overBudgetIndices.join(", ")}) — retry did not return usable results, falling through to mechanical trimming for all of them.`
            );
            if (rewritten) {
              overBudgetIndices.forEach((idx, j) => {
                segmentsOut[idx].text = rewritten[j].text;
                if (typeof segmentsOut[idx].closing === "string" && typeof rewritten[j].closing === "string") {
                  segmentsOut[idx].closing = rewritten[j].closing;
                }
              });
            }
          }

          segmentsOut.forEach((entry, i) => {
            const maxWords = wordTargets[i];
            if (maxWords === undefined) return; // more entries than segments sent — shouldn't happen, but not this function's problem to solve
            const before = (entry.text || "") + (entry.closing || "");
            if (typeof entry.closing === "string") {
              const { text, closing } = enforceCombinedWordCeiling(entry.text, entry.closing, maxWords);
              entry.text = text;
              entry.closing = closing;
            } else if (typeof entry.text === "string") {
              entry.text = enforceWordCeiling(entry.text, maxWords);
            }
            const after = (entry.text || "") + (entry.closing || "");
            // NEW (this session) — the other missing piece: even after a
            // successful retry, this mechanical pass still runs as the
            // final guarantee, and could silently cut the rewrite too if
            // it also came back over budget. Only logs when this pass
            // actually changed something, so a normal, in-budget segment
            // stays quiet in the logs.
            if (before !== after) {
              console.log(`[narration mechanical trim] position ${i}: mechanical enforcement cut this segment's text (target ${maxWords} words) — this ran even after any retry attempt, as the final guarantee.`);
            }
          });

          if (segmentsOut.length > 0) {
            const last = segmentsOut[segmentsOut.length - 1];
            if (typeof last.closing === "string") {
              const detail = (last.text || "").trim();
              const closing = last.closing.trim();
              last.text = [detail, addressSentence, closing].filter(Boolean).join(" ");
              delete last.closing;
            }
          }
          resolve(segmentsOut);
        } catch (e) {
          reject(new Error(`Claude segmented-script response parse error: ${e.message}. Raw: ${data.slice(0, 500)}`));
        }
      });
    });
    req.on("error", reject);
    req.write(bodyStr);
    req.end();
  });
}

// One retry attempt for segments that came back over their word budget —
// tries to preserve grammar/tone by asking for a genuine rewrite rather
// than a mechanical truncation, which is the better outcome when it
// works. Batches every over-budget segment into ONE follow-up call
// (not one call per segment) to keep latency/cost bounded regardless of
// how many segments overshot. If this call fails outright (network,
// parse error, anything), the caller's own mechanical enforcement still
// runs afterward regardless — this is a quality improvement attempt, not
// a dependency the timing guarantee relies on.
function regenerateOverBudgetSegments(overBudget, apiKey) {
  return new Promise((resolve) => {
    const listText = overBudget.map((o, i) =>
      `${i + 1}. (target ${o.maxWords} words max) Original: "${o.closing !== undefined ? `${o.text} [CLOSING:] ${o.closing}` : o.text}"`
    ).join("\n");

    const promptText = `Each of these narration lines came in over its word budget. Rewrite each one to fit — this is a HARD ceiling, not a target to approach: count your words before responding, and the rewrite must be AT OR UNDER the number given, no exceptions.

Reframe the content to fit, don't just delete words from the end of what you already wrote — if the original covers two distinct observations (e.g. two different clips' worth of detail), keep both but say each one more economically; cutting one of them entirely is only acceptable if there is truly no way to fit both, even briefly, within the ceiling. Preserve complete sentences and the original meaning/tone/specific detail — just tighter.

${listText}

Return ONLY a JSON array, nothing else — no markdown fences, no prose before or after. Exactly ${overBudget.length} entries, in the same order shown, one per line above. Each entry: {"text": "..."} normally, or {"text": "...", "closing": "..."} for any line that had a [CLOSING:] part — keep that same two-field shape, don't merge them.`;

    const bodyStr = JSON.stringify({
      model: "claude-sonnet-4-6",
      max_tokens: 1000,
      messages: [{ role: "user", content: [{ type: "text", text: promptText }] }],
    });

    const req = https.request({
      hostname: "api.anthropic.com",
      path: "/v1/messages",
      method: "POST",
      headers: {
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(bodyStr),
      },
    }, (res) => {
      let data = "";
      res.on("data", (c) => (data += c));
      res.on("end", () => {
        try {
          const parsed = JSON.parse(data);
          const text = parsed?.content?.find((b) => b.type === "text")?.text || "";
          const cleaned = text.trim().replace(/^```(json)?/i, "").replace(/```$/, "").trim();
          const start = cleaned.indexOf("[");
          const end = cleaned.lastIndexOf("]");
          if (start === -1 || end === -1) throw new Error("no JSON array in retry response");
          const rewritten = JSON.parse(cleaned.slice(start, end + 1));
          if (!Array.isArray(rewritten) || rewritten.length !== overBudget.length) throw new Error("retry response shape mismatch");
          resolve(rewritten);
        } catch (e) {
          console.error(`[narration retry] Rewrite attempt failed (${e.message}) — falling back to mechanical trim for these segments.`);
          resolve(null);
        }
      });
    });
    req.on("error", (e) => {
      console.error(`[narration retry] Request failed (${e.message}) — falling back to mechanical trim for these segments.`);
      resolve(null);
    });
    req.write(bodyStr);
    req.end();
  });
}


// speed is optional — omitted on the first attempt (ElevenLabs' own
// default, 1.0). See generateNarration's correction pass below for when
// a second call with an adjusted speed is actually needed.
function generateSegmentAudio(text, voiceId, apiKey, speed) {
  return new Promise((resolve, reject) => {
    const bodyStr = JSON.stringify({
      text,
      model_id: "eleven_v3",
      ...(speed ? { voice_settings: { speed } } : {}),
    });
    const req = https.request({
      hostname: "api.elevenlabs.io",
      path: `/v1/text-to-speech/${voiceId}`,
      method: "POST",
      headers: {
        "xi-api-key": apiKey,
        "Content-Type": "application/json",
        "Accept": "audio/mpeg",
        "Content-Length": Buffer.byteLength(bodyStr),
      },
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        if (res.statusCode !== 200) {
          return reject(new Error(`ElevenLabs error (status ${res.statusCode}): ${Buffer.concat(chunks).toString("utf8").slice(0, 300)}`));
        }
        resolve(Buffer.concat(chunks));
      });
    });
    req.on("error", reject);
    req.write(bodyStr);
    req.end();
  });
}

// ── ORCHESTRATOR ──────────────────────────────────────────────────────
// timelineSegments: [{ index, roomLabel, framePaths, duration, startTime }]
// Returns: { segments: [{ audioPath, startTime, duration, text }], fullScript: string }
// `duration` in the returned segments is the REAL rendered audio length
// (after any speed correction), NOT the target clip duration — assemble.js
// needs the real value to fade/cap each segment correctly; using the
// target duration there was the exact bug that motivated this fix (a
// segment that ran long would get faded out too early, cutting off
// speech, before ever reaching the separate overlap problem).
//
// Throws on any failure — caller (renderPipeline.js) treats a narration
// failure as non-fatal to the video itself, same principle as Kling
// falling back to Ken Burns rather than failing the whole job.
async function generateNarration({ address, timelineSegments, voiceId, workDir, anthropicKey, elevenLabsKey }) {
  const scriptSegments = await generateSegmentedScript(address, timelineSegments, anthropicKey);

  // FIX (July 20, 2026 — real render, COMPLETE narration failure: first
  // clip silent, clip 1's script spoken over clip 2, CTA never attempted).
  // Root cause: generateSegmentedScript's prompt labels groups for Claude
  // as "Group 1", "Group 2", ... (1-based, for human readability) but never
  // states what numeric convention the JSON "index" field should use.
  // Claude naturally mirrored the 1-based labels it was shown, while
  // seg.index here is 0-based (assigned by groupContiguousByRoom's
  // .map((g, i) => ({ index: i, ...g }))). Matching by that value
  // (scriptSegments.find(s => s.index === seg.index)) meant: seg.index=0
  // never matched anything (Claude wrote index:1 for the first group) →
  // silently skipped, no narration on the real first clip. seg.index=1
  // matched Claude's index:1 entry — but that entry's TEXT was written
  // for "Group 1" (the actual first room) → the real second clip spoke
  // the first room's narration. The true final group (index N-1, the one
  // carrying the "closing" CTA field) never matched either, for the same
  // reason, so the CTA silently vanished too. Same fix already proven for
  // the address-token problem on July 20: stop depending on Claude
  // returning a specific numeric convention we never actually specified —
  // match by ARRAY POSITION instead, which is correct by construction
  // (generateSegmentedScript's own prompt requires "Exactly N entries, one
  // per group, in the order shown").
  if (scriptSegments.length !== timelineSegments.length) {
    console.error(
      `[NARRATION MISMATCH] Claude returned ${scriptSegments.length} script segments, ` +
      `expected ${timelineSegments.length} (one per group). Matching by position — ` +
      `any group beyond the shorter length will have no narration this render.`
    );
  }

  const results = [];
  for (let i = 0; i < timelineSegments.length; i++) {
    const seg = timelineSegments[i];
    const scriptEntry = scriptSegments[i]; // position-based match — NOT scriptSegments.find(s => s.index === seg.index)
    if (!scriptEntry || !scriptEntry.text) {
      // LOUD now (was a bare `continue` with zero logging before) — a
      // missing segment used to vanish with no trace anywhere in the
      // logs, which is exactly why this bug took this long to pin down.
      console.error(
        `[NARRATION SEGMENT MISSING] position ${i} (roomLabel: "${seg.roomLabel}", ` +
        `startTime: ${seg.startTime}s) has no usable script text — this clip will play with no narration.`
      );
      continue;
    }

    // FIX (July 18, 2026) — this used to recompute availableWindow here,
    // independently from what generateSegmentedScript's prompt was told.
    // Now reads seg.availableWindow, set once in groupContiguousByRoom —
    // the exact same number the word-budget prompt targeted. See that
    // function's comment for the full diagnosis (a real render where
    // narration routinely overran, confirmed against assemble.js's
    // CROSSFADE_DURATION/SEGMENT_BREATHING_ROOM_SECONDS math).
    const availableWindow = seg.availableWindow;

    let audioBuffer = await generateSegmentAudio(scriptEntry.text, voiceId, elevenLabsKey);
    let audioPath = path.join(workDir, `narration_seg_${seg.index}.mp3`);
    fs.writeFileSync(audioPath, audioBuffer);
    let realDuration = await probeDuration(audioPath);

    // REMOVED (July 18, 2026) — this used to regenerate at a corrected
    // ElevenLabs `speed` value when a segment ran over its window.
    // Confirmed via ElevenLabs' own docs ("Speed is not available for the
    // Eleven v3 model.") plus a real log showing speed=1.20 producing the
    // EXACT SAME duration as the uncorrected take: this call has never
    // once actually shortened anything on eleven_v3, the model this
    // codebase uses and Sam has explicitly chosen to keep for its
    // expressiveness. It was burning a second ElevenLabs API call and
    // real latency per overrun segment for zero effect. There is now NO
    // correction step — SPEAKING_RATE_WORDS_PER_MINUTE (lowered to the
    // observed pace floor for exactly this reason) and the per-segment
    // padding are the entire defense against overrun. This log line is
    // what's left: an honest signal that the budget itself needs
    // attention if it ever fires, not a claim that anything was fixed.
    if (realDuration > seg.availableWindow) {
      console.error(
        `[NARRATION OVERRUN — NO CORRECTION AVAILABLE] segment ${seg.index}: ${realDuration.toFixed(2)}s ` +
        `ran over its ${seg.availableWindow.toFixed(2)}s window. eleven_v3 does not support speed correction, ` +
        `so this segment will play past its window uncorrected. If this fires often, the word budget ` +
        `(SPEAKING_RATE_WORDS_PER_MINUTE) is still too generous for this voice/content, not a one-off.`
      );
    }

    // NEW (Sam's question — is one voice's pace better matched than the
    // other, and what's the actual wpm): ElevenLabs has no direct wpm
    // setting, only a speed MULTIPLIER on top of each voice's own
    // inherent pace (baked in from its training audio) — so different
    // voices genuinely can sound faster/slower at the identical speed
    // value. Rather than guess, log the REAL measured wpm per segment —
    // actual word count over actual final audio duration, correcting for
    // the speed multiplier already applied — so real data accumulates
    // across renders instead of a one-off estimate.
    const wordCount = scriptEntry.text.trim().split(/\s+/).length;
    const measuredWpm = (wordCount / realDuration) * 60;
    console.log(`[narration wpm] segment ${seg.index}: voiceId=${voiceId} words=${wordCount} duration=${realDuration.toFixed(2)}s → ${measuredWpm.toFixed(0)} wpm`);

    results.push({ audioPath, startTime: seg.startTime, duration: realDuration, availableWindow, text: scriptEntry.text });
  }

  return {
    segments: results,
    fullScript: results.map((r) => r.text).join(" "),
  };
}

module.exports = { generateNarration, wordBudgetForSegment, groupContiguousByRoom, generateSegmentedScript };
