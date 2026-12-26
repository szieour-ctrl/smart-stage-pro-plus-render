// Reuses an earlier run's per-scene photo analysis in place of looking at the photos again.
// Only a scene with its own original is reused: the saved "proven" list is what that original showed.
// Anything else is analyzed again, so an enhanced image is never evidence by itself.
const list = (v) => (Array.isArray(v) ? v : []);

// Saved entries that are observations of absence or the model's guess between two things.
const NOT_A_FEATURE = /^no\b|\bvisible in\b|\([^)]*\bor\b[^)]*\)/i;

// photos: as given to findEvidence. saved: [{ id, proven, enhancedOnly }].
function loadSaved({ photos, saved }) {
  const scenes = [];
  const missing = [];
  const dropped = [];
  for (const p of photos) {
    const s = list(saved).find((x) => x && String(x.id) === p.id);
    const kind = p.parent ? "parent" : p.root ? "root" : p.original ? "paired" : null;
    const features = [];
    for (const f of list(s && s.proven)) {
      if (NOT_A_FEATURE.test(f)) dropped.push({ scene: p.id, feature: f });
      else if (kind) features.push({ feature: f, status: "verified", basis: "lineage", cites: [`${p.id}:${kind}`] });
    }
    if (!kind || !features.length) missing.push(p.id);
    else scenes.push({ id: p.id, features, enhancedOnly: list(s.enhancedOnly), source: "reused" });
  }
  return { scenes, missing, dropped };
}

// Scene order follows photos. A newly analyzed scene replaces a reused one.
function mergeEvidence(photos, reused, fresh) {
  const scenes = photos.map((p) => {
    const found = list(fresh && fresh.scenes).find((x) => String(x.id) === p.id);
    return found ? { ...found, source: "new" } : list(reused.scenes).find((x) => String(x.id) === p.id);
  });
  return { scenes, conflicts: list(fresh && fresh.conflicts) };
}

module.exports = { loadSaved, mergeEvidence };
