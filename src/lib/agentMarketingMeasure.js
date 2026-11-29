"use strict";
// Measures Agent Marketing card text at its approved size, per export format (Nov 28, 2026). Used by SSP before it accepts a replacement overlay.
const cards = require("./agentMarketingCards");
const FORMAT_CANVAS = { "9x16": "portrait", "16x9": "landscape" };
const KINDS = ["opening", "expert", "closing"];
const clip = (t, n) => String(t == null ? "" : t).slice(0, n);

async function measureItems(body) {
  const formats = (Array.isArray(body.formats) ? body.formats : []).filter((f) => FORMAT_CANVAS[f]);
  const items = Array.isArray(body.items) ? body.items.slice(0, 12) : [];
  if (!formats.length || !items.length) throw Object.assign(new Error("formats and items are required"), { status: 400 });
  const out = [];
  for (const it of items) {
    if (!KINDS.includes(it && it.kind)) throw Object.assign(new Error("unknown card kind"), { status: 400 });
    const d = it.data || {};
    const data = {
      market: clip(d.market, 80), kind: clip(d.kind, 60), eyebrow: clip(d.eyebrow, 80), headline: Array.isArray(d.headline) ? d.headline.map((x) => clip(x, 120)) : clip(d.headline, 160),
      statement: clip(d.statement, 160), support: clip(d.support, 160), tagline: clip(d.tagline, 80), stars: Number(d.stars) || 0, agent: { name: clip(d.agentName || "Agent", 60) }, ...(it.presenter === true ? { presenter: true } : {}),
    };
    for (const f of formats) {
      const r = await cards.measureCard(it.kind, data, FORMAT_CANVAS[f]);
      out.push({ id: it.id, format: f, ...r });
    }
  }
  return out;
}
module.exports = { measureItems };
