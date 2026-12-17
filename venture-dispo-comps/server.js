// Venture Dispo comps proxy: keeps the Bricked API key off the website.
// GET /comps?address=&city=&state=&zip=&sqft=&beds=&baths=&propertyType=&months=12&radius=3
// -> { comps:[{address,price,sqft,soldDate,distance,beds,baths,propertyType,status,selected}], brickedArv, shareLink }
const http = require("http");

const KEY = process.env.BRICKED_API_KEY || "";
const PORT = process.env.PORT || 10000;
const ORIGINS = (process.env.ALLOWED_ORIGINS ||
  "https://venturedispo.com,https://www.venturedispo.com,https://jv.venturepropertyoffers.com")
  .split(",").map(s => s.trim()).filter(Boolean);
const CACHE_DAYS = Number(process.env.CACHE_DAYS || 30);
const PER_IP_PER_HOUR = Number(process.env.PER_IP_PER_HOUR || 15);
const PER_DAY = Number(process.env.PER_DAY || 150);

const cache = new Map();   // key -> {t, body}
const ipHits = new Map();  // ip -> [timestamps]
let day = new Date().toISOString().slice(0, 10), dayCount = 0;

// Site labels (must match the "Property type" dropdown on venturedispo.com)
const LAND_USE = {
  singleFamily: "Single Family", duplex: "Duplex", multiFamily2to4: "Multi-family",
  multiFamily5plus: "Multifamily 5+", apartments: "Multifamily 5+", townhouse: "Condo/Townhome",
  mobile: "Mobile/Manufactured", vacantResidential: "Land", vacantLand: "Land"
};
function siteTypeToLandUse(t) {
  t = String(t || "").toLowerCase();
  if (t.includes("duplex")) return "duplex";
  if (t.includes("triplex") || t.includes("fourplex") || t.includes("quad")) return "multiFamily2to4";
  if (t.includes("5+") || t.includes("apartment")) return "multiFamily5plus";
  if (t.includes("condo") || t.includes("town")) return "townhouse";
  if (t.includes("mobile") || t.includes("manufact")) return "mobile";
  if (t.includes("single")) return "singleFamily";
  return "";
}
function compType(c, subjectLabel) {
  const raw = String((c.landLocation && (c.landLocation.landUse || c.landLocation.propertyClass)) || "").toLowerCase();
  if (!raw) return subjectLabel;
  if (raw.includes("duplex") || raw.includes("2 unit") || raw.includes("two family")) return "Duplex";
  if (raw.includes("triplex") || raw.includes("3 unit") || raw.includes("three family")) return "Triplex";
  if (raw.includes("quad") || raw.includes("fourplex") || raw.includes("4 unit")) return "Fourplex";
  if (raw.includes("condo") || raw.includes("town")) return "Condo/Townhome";
  if (raw.includes("mobile") || raw.includes("manufact")) return "Mobile/Manufactured";
  if (raw.includes("apartment") || raw.includes("5+") || raw.includes("5 or more")) return "Multifamily 5+";
  if (raw.includes("single") || raw.includes("sfr") || raw.includes("residential")) return "Single Family";
  if (raw.includes("multi")) return subjectLabel === "Single Family" ? "Multi-family" : subjectLabel;
  return subjectLabel;
}
function miles(a1, o1, a2, o2) {
  if ([a1, o1, a2, o2].some(v => typeof v !== "number")) return null;
  const R = 3958.8, r = x => x * Math.PI / 180;
  const d = Math.sin(r(a2 - a1) / 2) ** 2 + Math.cos(r(a1)) * Math.cos(r(a2)) * Math.sin(r(o2 - o1) / 2) ** 2;
  return Math.round(2 * R * Math.asin(Math.sqrt(d)) * 100) / 100;
}
function iso(ms) { if (!ms) return ""; const d = new Date(Number(ms)); return isNaN(d) ? "" : d.toISOString().slice(0, 10); }

function send(res, code, obj, origin) {
  const h = { "Content-Type": "application/json", "Cache-Control": "no-store" };
  if (origin) { h["Access-Control-Allow-Origin"] = origin; h["Vary"] = "Origin"; }
  res.writeHead(code, h); res.end(JSON.stringify(obj));
}

// Real market sale only: MLS "Sold" first, else a public-record deed that is an arm's-length sale.
const BAD_DEED = /quit|affidavit|sheriff|beneficiar|transfer on death|certificate|foreclos|tax deed|death|trustee|executor|fiduciary|deed in lieu|correction|gift|survivor/i;
function realSale(c, cutoffMs) {
  const m = c.mls || {};
  const sold = [];
  (m.historicListings || []).forEach(x => { if (/^(sold|closed)$/i.test(String(x.status || "")) && x.amount > 0) sold.push({ price: x.amount, date: x.listingDate, how: "MLS sold" }); });
  if (!(m.historicListings || []).length && /^(sold|closed)$/i.test(String(m.status || "")) && m.amount > 0 && m.listingDate) sold.push({ price: m.amount, date: m.listingDate, how: "MLS sold" });
  const mlsBest = sold.filter(x => x.date && Number(x.date) >= cutoffMs).sort((a, b) => b.date - a.date)[0];
  const tx = ((c.ownership || {}).transactions || [])
    .map(t => ({ price: t.saleAmount != null ? t.saleAmount : t.amount, date: t.saleDate, doc: t.documentType || t.transactionType || "" }))
    .filter(t => t.price > 1000 && t.date && Number(t.date) >= cutoffMs && !BAD_DEED.test(t.doc))
    .sort((a, b) => b.date - a.date)[0];
  const txBest = tx ? { price: tx.price, date: tx.date, how: tx.doc || "public record" } : null;
  if (mlsBest && txBest) return Number(txBest.date) > Number(mlsBest.date) + 30 * 864e5 ? txBest : mlsBest;
  return mlsBest || txBest;
}

http.createServer(async (req, res) => {
  const u = new URL(req.url, "http://x");
  const origin = req.headers.origin && ORIGINS.includes(req.headers.origin) ? req.headers.origin : "";
  if (req.method === "OPTIONS") { res.writeHead(204, origin ? { "Access-Control-Allow-Origin": origin, "Access-Control-Allow-Methods": "GET" } : {}); return res.end(); }
  if (u.pathname === "/healthz") return send(res, 200, { ok: true, keySet: !!KEY });
  if (u.pathname === "/img") {
    // Photo pass-through for the CMA PDF: Bricked images only, with CORS so the page can draw them.
    let t; try { t = new URL(u.searchParams.get("u") || ""); } catch (e) { return send(res, 400, { error: "bad url" }, origin); }
    if (t.protocol !== "https:" || t.hostname !== "images.bricked.ai") return send(res, 400, { error: "host not allowed" }, origin);
    try {
      const r = await fetch(t.href, { redirect: "follow" });
      const ct = r.headers.get("content-type") || "";
      if (!r.ok || !/^image\//.test(ct)) return send(res, 502, { error: "image unavailable" }, origin);
      const buf = Buffer.from(await r.arrayBuffer());
      const h = { "Content-Type": ct, "Cache-Control": "public, max-age=86400", "Access-Control-Allow-Origin": origin || "*" };
      res.writeHead(200, h); return res.end(buf);
    } catch (e) { return send(res, 502, { error: "image unavailable" }, origin); }
  }
  if (u.pathname !== "/comps") return send(res, 404, { error: "not found" }, origin);
  if (!origin) return send(res, 403, { error: "origin not allowed" });
  if (!KEY) return send(res, 503, { error: "comps not configured" }, origin);

  const q = Object.fromEntries(u.searchParams);
  const subject = [q.address, q.city, [q.state, q.zip].filter(Boolean).join(" ")].filter(Boolean).join(", ").trim();
  if (!q.address || !q.city || !q.state) return send(res, 400, { error: "address, city and state are required" }, origin);
  const sqft = parseInt(q.sqft, 10), beds = parseInt(q.beds, 10), baths = Math.round(parseFloat(q.baths) * 2) / 2;
  const landUse = siteTypeToLandUse(q.propertyType);
  const subjectLabel = q.propertyType || "Single Family";
  const months = [3, 6, 12, 18, 24, 36].includes(Number(q.months)) ? Number(q.months) : 12;
  const radius = Math.min(Math.max(Number(q.radius) || 3, 0.5), 5);

  const ck = [String(q.repairs || "").trim().toLowerCase().slice(0, 400), subject.toLowerCase().replace(/\s+/g, " "), sqft, beds, baths, landUse, months, radius].join("|");
  const hit = cache.get(ck);
  if (hit && Date.now() - hit.t < CACHE_DAYS * 864e5) return send(res, 200, hit.body, origin);

  // Limits so a public page can't burn through Bricked credits
  const ip = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",")[0].trim();
  const now = Date.now(), hits = (ipHits.get(ip) || []).filter(t => now - t < 36e5);
  if (hits.length >= PER_IP_PER_HOUR) return send(res, 429, { error: "Too many comp requests. Try again in an hour." }, origin);
  const today = new Date().toISOString().slice(0, 10); if (today !== day) { day = today; dayCount = 0; }
  if (dayCount >= PER_DAY) return send(res, 429, { error: "Daily comp limit reached. Try again tomorrow." }, origin);
  hits.push(now); ipHits.set(ip, hits); dayCount++;

  const p = new URLSearchParams({ address: subject, propertyStatus: "mls_sold,public_record", timeframe: String(months), searchRadiusMiles: String(radius) });
  if (sqft > 0) p.set("squareFeet", String(sqft));
  if (beds > 0) p.set("bedrooms", String(beds));
  if (baths >= 0.5) p.set("bathrooms", String(baths));
  if (landUse) p.set("landUse", landUse);
  const repText = String(q.repairs || "").trim().slice(0, 400);
  if (repText) p.set("repairs", repText);

  try {
    const r = await fetch("https://api.bricked.ai/v1/property/create?" + p, { headers: { "x-api-key": KEY } });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) { console.log("bricked", r.status, data && data.error); return send(res, r.status === 400 || r.status === 404 ? 200 : 502, { comps: [], error: data.error || "comp lookup failed" }, origin); }
    const s = data.property || {};
    let comps = (data.comps || [])
      .filter(c => !c.compType || String(c.compType).toLowerCase() === "arv")
      .map(c => {
        const d = c.details || {}, a = c.address || {};
        const sale = realSale(c, Date.now() - months * 30.44 * 864e5);
        const price = sale ? sale.price : null;
        return {
          address: a.fullAddress || [a.streetNumber, a.streetName, a.streetSuffix].filter(Boolean).join(" "),
          price: price || null, sqft: d.squareFeet || null, soldDate: sale ? iso(sale.date) : "", saleType: sale ? sale.how : "",
          distance: miles(s.latitude, s.longitude, c.latitude, c.longitude),
          beds: d.bedrooms || null, baths: d.bathrooms || null,
          propertyType: compType(c, subjectLabel), status: "Sold", selected: !!c.selected,
          yearBuilt: d.yearBuilt || null,
          garageType: d.garageType || null, garageSqft: d.garageSquareFeet || null,
          crosses: (() => { const g = c.geo_context_relative_to_subject || {}; return ["highway", "river", "railroad"].filter(k => g["crosses_" + k]); })(),
          renoScore: c.renovation_score != null ? c.renovation_score : null, renoConf: c.renovation_confidence != null ? c.renovation_confidence : null,
          photo: (c.images || [])[0] || null,
          daysOnMarket: (c.mls && c.mls.daysOnMarket != null) ? c.mls.daysOnMarket : (d.daysOnMarket != null ? d.daysOnMarket : null)
        };
      })
      .filter(c => c.price && c.sqft);
    // Drop obvious data errors: $/sq ft more than 4x the median of the set.
    const pps = comps.map(c => c.price / c.sqft).sort((a, b) => a - b);
    const med = pps.length ? pps[Math.floor(pps.length / 2)] : 0;
    for (let i = comps.length - 1; i >= 0; i--) if (med && comps[i].price / comps[i].sqft > med * 4) { console.log("outlier dropped", comps[i].address, comps[i].price); comps.splice(i, 1); }
    const sd = s.details || {};
    const subj = { sqft: sd.squareFeet || null, beds: sd.bedrooms || null, baths: sd.bathrooms || null, yearBuilt: sd.yearBuilt || null, garageType: sd.garageType || null, garageSqft: sd.garageSquareFeet || null, rent: sd.rentEstimate || null, condition: sd.condition_label || null, conditionRating: sd.condition_rating || null, photo: (s.images || data.images || [])[0] || null, asIsValue: data.cmv ? Math.round(data.cmv) : null };
    const body = { comps, subject: subj, repairs: repText ? (data.repairs || []).map(r => ({ item: r.repair, note: r.description, cost: r.cost })) : [], totalRepairCost: repText ? (data.totalRepairCost || null) : null, brickedArv: data.arv || null, shareLink: data.shareLink || null };
    cache.set(ck, { t: Date.now(), body });
    // Also save under the subject's own public-record details, so pulling comps right after autofill is free.
    if (!repText && (subj.sqft || subj.beds || subj.baths)) {
      const ck2 = ["", subject.toLowerCase().replace(/\s+/g, " "), parseInt(subj.sqft, 10), parseInt(subj.beds, 10), Math.round(parseFloat(subj.baths) * 2) / 2, landUse, months, radius].join("|");
      cache.set(ck2, { t: Date.now(), body });
    }
    console.log("comps", subject, comps.length);
    send(res, 200, body, origin);
  } catch (e) {
    console.log("error", e.message);
    send(res, 502, { comps: [], error: "comp lookup failed" }, origin);
  }
}).listen(PORT, () => console.log("venture-dispo-comps on", PORT));
