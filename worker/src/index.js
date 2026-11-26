// Purple Bear API Worker — kids' shoes
// Public:   GET  /api/bags          → { bags, settings }
//           GET  /img/:name         → image binary
// Admin:    POST /api/bulk          → replace { bags, settings }
//           POST /api/image         → upload image → { path }
//           POST /api/buyer         → forward buyer to GHL

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
  "Access-Control-Max-Age": "86400",
};

const json = (data, status = 200, extra = {}) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json", ...CORS, ...extra } });

const isAuthed = (req, env) => {
  const auth = req.headers.get("Authorization") || "";
  if (!auth.startsWith("Bearer ")) return false;
  return env.ADMIN_TOKEN && auth.slice(7).trim() === env.ADMIN_TOKEN.trim();
};

// Master token = billing/agency only. Controls the suspend flag. The shop's
// ADMIN_TOKEN can NOT flip suspend, so the owner can't reactivate themselves.
const isMaster = (req, env) => {
  const auth = req.headers.get("Authorization") || "";
  if (!auth.startsWith("Bearer ")) return false;
  return env.MASTER_TOKEN && auth.slice(7).trim() === env.MASTER_TOKEN.trim();
};

// When the store is suspended (billing kill-switch), the owner keeps READ access
// to the admin but every WRITE is frozen. MASTER (agency) can still write so the
// store can be maintained while suspended. Returns a 403 Response when the caller
// is blocked, or null when the write may proceed. Authoritative gate: the admin
// UI also blocks these, but this is the real lock the owner can't bypass.
//
// Two orthogonal KV keys drive the billing pause. One says which bucket the
// shop belongs to, the other is how hard we are squeezing.
//
//   suspended    PAUSE LEVEL — "0"/absent = active
//                  "1"     FULL pause: public storefront goes offline.
//                  "admin" PARTIAL pause: storefront stays 100% live, buyers see
//                          nothing, only the owner's admin is frozen.
//   suspend_mode WHO the shop is (sticky, survives a restore so it only has to be
//                set once) — "prospect" (default) or "client". Controls the
//                OVERLAY COPY on a full pause: a prospect gets the one-off
//                win-back pitch, a client gets neutral "temporarily offline"
//                wording with no mention of billing.
//
// Admin WRITES are frozen at BOTH levels — that is the actual leverage. The level
// only decides whether her buyers are affected.
const SUSPEND_LEVELS = ["1", "admin"];
// ---- Paid? Paste the M-Pesa message (2026-11-26) ----
// The owner pastes the M-Pesa message for our bill in the admin. It is sent to the agency CRM, which
// reads it (paid to the right number, recent, a code never used before) and answers. While a good one
// waits for a yes or no, KV "pay_claim" = { code, amount, at } and the admin is open again whatever
// "suspended" says. The answer is fetched on the owner's next admin load: yes clears the lock and the
// reminder; no drops the claim, so the lock is back, and "pay_rejected" names the code for the banner.
// Needs the SHOP_PAY_KEY secret (the same value on the CRM Worker). Never in "data": it is our bill.
const PAY_SLUG = "purple-bear";
const payHook = (env) => (env.PAY_HOOK || "https://agency.essenceautomations.com/hook/shop-pay/").replace(/\/+$/, "/") + PAY_SLUG;
const payKey = (env) => "Bearer " + String(env.SHOP_PAY_KEY || "").trim();
async function payClaimSync(env) {
  let c = null;
  try { c = JSON.parse((await env.BAGS.get("pay_claim")) || "null"); } catch { c = null; }
  if (!c || !c.code) return null;
  try {
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 4000);
    const r = await fetch(payHook(env) + "/" + encodeURIComponent(c.code), { headers: { Authorization: payKey(env) }, signal: ctl.signal });
    clearTimeout(t);
    const j = r.ok ? await r.json() : null;
    if (j && j.status === "confirmed") {
      await env.BAGS.put("suspended", "0");
      for (const k of ["suspend_due", "suspend_owed", "billing_notice", "pay_claim", "pay_rejected"]) await env.BAGS.delete(k);
      return null;
    }
    if (j && (j.status === "rejected" || j.status === "unknown")) {
      await env.BAGS.delete("pay_claim");
      await env.BAGS.put("pay_rejected", c.code);
      return null;
    }
  } catch { /* the CRM did not answer: leave it as it is and ask again next time */ }
  return c;
}
const suspendBlock = async (req, env) => {
  if (isMaster(req, env)) return null;
  if (SUSPEND_LEVELS.includes(await env.BAGS.get("suspended")) && !(await env.BAGS.get("pay_claim"))) {
    return json({ error: "account suspended; contact billing to restore the store" }, 403);
  }
  return null;
};

// SHA-256 hex helper for the owner password flow (Web Crypto, available in
// Workers). Used by /api/check-password and /api/set-password.
async function sha256Hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
}

const b64ToBytes = b64 => {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
};

// Decode HTML entities IG slathers across og:description and the embed Caption
// div. Named entities + decimal (&#064;) + hex (&#x40;). Per CATALOG-STANDARDS
// "Instagram quick-add — Caption pre-processing" rules. Mostly cosmetic for
// ryker (new-stock model, no @<price> parser) but keeps descriptions clean.
const decodeEntities = (s) => (s || "")
  .replace(/&amp;/g, "&")
  .replace(/&quot;/g, '"')
  .replace(/&#39;/g, "'")
  .replace(/&apos;/g, "'")
  .replace(/&lt;/g, "<")
  .replace(/&gt;/g, ">")
  .replace(/&nbsp;/g, " ")
  .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(parseInt(n, 10)))
  .replace(/&#x([0-9a-fA-F]+);/g, (_, n) => String.fromCharCode(parseInt(n, 16)));

// ---- Caption → brand/category heuristics for IG bulk-sync ----
// Purple Bear sells KIDS' SHOES. Order matters:
// specific models before generic brand fallbacks; brands before generic types.
// Purple Bear sells KIDS' SHOES. Brand/style keyword → (display name, category).
// Specific models/brands first, generic style words last. Kenya context: Bata +
// Toughees own the school-shoe market; Crocs are their own category.
const SHOE_BRANDS = [
  // Sneakers / trainers
  ["nike air force",   "Nike Air Force",   "Sneakers"],
  ["air force",        "Nike Air Force",   "Sneakers"],
  ["air max",          "Nike Air Max",     "Sneakers"],
  ["jordan",           "Jordan",           "Sneakers"],
  ["nike",             "Nike",             "Sneakers"],
  ["adidas",           "Adidas",           "Sneakers"],
  ["puma",             "Puma",             "Sneakers"],
  ["skechers",         "Skechers",         "Sneakers"],
  ["new balance",      "New Balance",      "Sneakers"],
  [/\bnb\b/,           "New Balance",      "Sneakers"],
  ["reebok",           "Reebok",           "Sneakers"],
  ["fila",             "Fila",             "Sneakers"],
  ["vans",             "Vans",             "Sneakers"],
  ["converse",         "Converse",         "Sneakers"],
  ["light up",         null,               "Sneakers"],   // light-up kids sneakers
  ["lightup",          null,               "Sneakers"],
  // School shoes — Bata/Toughees/Clarks dominate the KE school market
  ["toughees",         "Toughees",         "School Shoes"],
  ["bata",             "Bata",             "School Shoes"],
  ["clarks",           "Clarks",           "School Shoes"],
  // Crocs / clogs (own category)
  ["crocs",            "Crocs",            "Crocs"],
  [/\bcroc\b/,         "Crocs",            "Crocs"],
  ["clog",             null,               "Crocs"],
  // Boots
  ["timberland",       "Timberland",       "Boots"],
  ["chelsea boot",     null,               "Boots"],
  // Generic style fallbacks (no brand) → kids categories
  ["school shoe",      null,               "School Shoes"],
  ["sneaker",          null,               "Sneakers"],
  ["trainer",          null,               "Sneakers"],
  ["canvas",           null,               "Sneakers"],
  ["rubber shoe",      null,               "Sneakers"],
  ["gladiator",        null,               "Sandals"],
  ["open shoe",        null,               "Sandals"],
  [/\bsandals?\b/,     null,               "Sandals"],
  [/\bboots?\b/,       null,               "Boots"],
  ["slides",           null,               "Slides"],
  [/\bslide\b/,        null,               "Slides"],
  ["slipper",          null,               "Slides"],
  ["flip flop",        null,               "Slides"],
  ["loafer",           null,               "Loafers"],
  ["moccasin",         null,               "Loafers"],
  ["mary jane",        null,               "Loafers"],
  ["doll shoe",        null,               "Loafers"],
  ["ballet",           null,               "Loafers"],
  // Generic "shoes" last — kids default is Sneakers (most common item)
  [/\bshoes?\b/,       null,               "Sneakers"],
];

function deriveBrand(caption) {
  let text = (caption || "").toLowerCase().trim();
  // NOTE: no leading-"username " strip here — feed-API captions have no handle
  // prefix, so stripping the first word would eat the real product word.
  const padded = " " + text + " ";
  for (const [key, name, cat] of SHOE_BRANDS) {
    if (key instanceof RegExp) {
      if (key.test(padded)) return [name, cat];
    } else if (padded.includes(key)) {
      return [name, cat];
    }
  }
  return [null, null];
}

// Ryker is NEW-STOCK — captions like "Sizes M, L, XL" or "S/M/L/XL" mean the
// owner has stock in each of those sizes. Default qty=1 per detected size;
// owner adjusts in admin. Returns { name, category, stock: { sz: qty }, description }.
// Pull a price out of a caption — ONLY when it's unambiguous, so the auto-sync
// never puts a WRONG number on the live shop. We trust a number only if it sits
// next to a money marker (Ksh / KES / @ / trailing /= /-) or a "k" thousands
// suffix, or after price/bei/now. A bare number with no marker (could be a size,
// phone, quantity) is ignored — those posts land blank ("Price on request"),
// which is the ONLY time we show no price (owner's rule, 2026-06-16). Returns an
// integer KES amount, or 0 when the caption carries no clear price.
function parsePriceFromCaption(caption) {
  const text = (caption || "").replace(/\s+/g, " ").trim();
  if (!text) return 0;
  const cands = [];
  const push = (raw, mult, index) => {
    if (raw == null) return;
    const n = Math.round(parseFloat(String(raw).replace(/,/g, "")) * (mult || 1));
    // Sane Nairobi fashion range — rejects misread sizes/quantities/years.
    if (Number.isFinite(n) && n >= 100 && n <= 1000000) cands.push({ n, index });
  };
  let m, re;
  // Ksh / Kshs / KES + number (+ optional k)
  re = /(?:ksh?s?|kes)\s*\.?\s*([\d,]+(?:\.\d+)?)\s*(k)?/gi;
  while ((m = re.exec(text))) push(m[1], m[2] ? 1000 : 1, m.index);
  // @ + number (+ optional k) — "@1200", "@1.2k"
  re = /@\s*([\d,]+(?:\.\d+)?)\s*(k)?/gi;
  while ((m = re.exec(text))) push(m[1], m[2] ? 1000 : 1, m.index);
  // number + trailing /= or /-  — "1800/=", "1,500/-"
  re = /([\d,]+(?:\.\d+)?)\s*\/[=\-]/gi;
  while ((m = re.exec(text))) push(m[1], 1, m.index);
  // price/bei/now/going for + number
  re = /(?:price|bei|now|going for)\s*:?\s*(?:ksh?s?\s*)?([\d,]+(?:\.\d+)?)\s*(k)?/gi;
  while ((m = re.exec(text))) push(m[1], m[2] ? 1000 : 1, m.index);
  // standalone thousands suffix — "1.8k", "15k" — unless right after a size word
  re = /(?:^|[^a-z0-9.])(\d{1,3}(?:\.\d+)?)\s*k\b/gi;
  while ((m = re.exec(text))) {
    const before = text.slice(Math.max(0, m.index - 6), m.index).toLowerCase();
    if (/siz|sz/.test(before)) continue;
    push(m[1], 1000, m.index);
  }
  if (!cands.length) return 0;
  // First clearly-marked price by position — captions state the price once;
  // the owner edits the rare "was X now Y" case in admin.
  cands.sort((a, b) => a.index - b.index);
  return cands[0].n;
}

// Build a public product description from an IG caption. Keep the descriptive
// text the owner wrote, but strip the parts that don't belong on the storefront:
// hashtags, the price (it has its own field — prices must NOT appear in the
// description), contact/CTA tails, and SOLD flags. Em/en dashes go to commas per
// the copy standard. Falls back to the canned line when nothing useful survives.
// Do NOT strip a leading word as an "IG handle" here — feed-API captions have no
// handle prefix, so that strip eats the first real product word.
const DEFAULT_DESC = "Quality kids' shoes, hand-picked. Photographed exactly as it is. Pick a size below to enquire.";
function captionToDescription(caption) {
  let t = (caption || "").replace(/\r/g, "").trim();
  if (!t) return DEFAULT_DESC;
  t = t.split(/whastup|whatsapp|wa\.me|dm to order|dm to buy|inbox|order now|0\d{8,9}|\+?254\d{6,}/i)[0];
  t = t
    .replace(/#[^\s#]+/g, "")
    .replace(/\d[\d,]*(?:\.\d+)?\s*\/[=\-]/g, "")                      // 4500/= 4500/-
    .replace(/(?:ksh?s?\.?|kes)\s*\.?\s*\d[\d,]*(?:\.\d+)?\s*k?\b/gi, "") // Ksh 4500 / KES4500
    .replace(/@\s*\d[\d,]*(?:\.\d+)?\s*k?\b/gi, "")                    // @4500
    .replace(/\b(?:price|bei|now|going for)\s*:?\s*(?:ksh?s?\s*)?\d[\d,]*\s*k?\b/gi, "")
    .replace(/\s*\/[=\-]/g, "")                                        // orphan /= /-
    .replace(/\s*@(?!\w)/g, "")                                        // orphan @
    .replace(/\bsold(?:\s*out)?\b/gi, "")
    .replace(/\s*[—–]\s*/g, ", ")
    .replace(/[•|]+/g, " ")
    .replace(/\s+([.,!?])/g, "$1")
    .replace(/\s{2,}/g, " ")
    .replace(/^[\s.,\-:;]+|[\s.,\-:;]+$/g, "")
    .trim();
  return t.length >= 8 ? t : DEFAULT_DESC;
}

function parseCaptionForBag(caption) {
  const text = (caption || "").trim();
  const lower = text.toLowerCase();
  let [brand, category] = deriveBrand(caption);
  // Name + description from the price-stripped caption, so no "@1750/=" ever
  // lands in the NAME (the fallback used to take the raw caption clause).
  const desc = captionToDescription(caption);
  const hasCaption = desc !== DEFAULT_DESC;
  let name, description;
  if (brand) {
    name = brand;
    description = hasCaption ? desc : DEFAULT_DESC;
  } else if (hasCaption) {
    // No brand — the descriptor is the name (first clause, Title Case); the rest
    // becomes the description, falling back to the canned line when there's none.
    const head = (desc.split(/[.!?\n]|,(?=\s)/)[0] || "").trim();
    name = (head || desc).slice(0, 70).replace(/\b\w/g, c => c.toUpperCase());
    const rest = desc.slice(head.length).replace(/^[\s.,!?]+/, "").trim();
    description = rest.length >= 10 ? rest : DEFAULT_DESC;
  } else {
    name = "New Item";
    description = DEFAULT_DESC;
  }

  const stock = {};

  // --- Kids EU shoe sizes (~16-39) ---
  // Captions: "size 25", "EU 25", "#27", "sizes 22-27", "23/24/25", "20 to 30".
  // Strip clearly-non-size numbers first (%, ages, times) to cut false positives.
  const sizeText = " " + lower
    .replace(/\d+\s*%/g, " ")
    .replace(/\d+\s*(?:years?|yrs?|months?|mo|hrs?|hours?|days?)\b/g, " ")
    .replace(/[,/|·]+/g, " ")
    .replace(/\s+/g, " ") + " ";
  const addSize = (n) => { if (n >= 16 && n <= 39) stock[String(n)] = 1; };
  let m;
  // Ranges first: "22-27", "22 to 27", "22 – 27" → every size in the span.
  const consumed = [];
  const rangeRe = /(?<![0-9])(\d{2})\s*(?:-|–|to)\s*(\d{2})(?![0-9])/g;
  while ((m = rangeRe.exec(sizeText)) !== null) {
    const a = parseInt(m[1], 10), b = parseInt(m[2], 10);
    if (a >= 16 && b <= 39 && b >= a && b - a <= 24) {
      for (let n = a; n <= b; n++) addSize(n);
      consumed.push([m.index, m.index + m[0].length]);
    }
  }
  // Standalone two-digit sizes not already inside a parsed range.
  const numRe = /(?<![0-9])(\d{2})(?![0-9])/g;
  while ((m = numRe.exec(sizeText)) !== null) {
    if (consumed.some(([s, e]) => m.index >= s && m.index < e)) continue;
    addSize(parseInt(m[1], 10));
  }

  // Default to One Size only if literally nothing matched. Owner edits in admin.
  if (!Object.keys(stock).length) stock["One Size"] = 1;

  return {
    name: name || "New Item",
    category: category || null,
    stock,
    price: parsePriceFromCaption(caption),
    description,
  };
}

// Is this caption plausibly a product post?
function looksLikeProduct(caption) {
  if (!caption) return false;
  const lower = caption.toLowerCase();
  // Size signal (kids EU shoe size: "size 25", "eu 25", "#27", or a range)
  if (/\b(?:size|sizes|eu)\s*[:\-]?\s*\d{2}\b/i.test(lower)) return true;
  if (/#\s*\d{2}\b/.test(lower)) return true;
  if (/(?<![0-9])\d{2}\s*(?:-|–|to)\s*\d{2}(?![0-9])/.test(lower)) return true;
  for (const [key] of SHOE_BRANDS) {
    if (key instanceof RegExp ? key.test(lower) : lower.includes(key)) return true;
  }
  return false;
}

// ---- IG response normalisers (module-level so endpoints share them) ----
function extractFromTimelineNode(node) {
  const shortcode = node.shortcode || node.code;
  let imageUrls = [];
  const children = node.edge_sidecar_to_children?.edges || [];
  if (children.length) {
    imageUrls = children.map(({ node: c }) => c.display_url || c.image_versions2?.candidates?.[0]?.url).filter(Boolean);
  } else if (node.display_url) {
    imageUrls = [node.display_url];
  } else if (node.image_versions2?.candidates?.length) {
    imageUrls = [node.image_versions2.candidates[0].url];
  }
  const caption = node.edge_media_to_caption?.edges?.[0]?.node?.text || node.caption?.text || "";
  return {
    shortcode,
    imageUrl: imageUrls[0],
    imageUrls,
    caption,
    isCarousel: imageUrls.length > 1,
    postUrl: `https://www.instagram.com/p/${shortcode}/`,
    takenAt: node.taken_at_timestamp ? new Date(node.taken_at_timestamp * 1000).toISOString() : (node.taken_at ? new Date(node.taken_at * 1000).toISOString() : null),
  };
}

function extractFromFeedItem(m) {
  const carousel = m.carousel_media || [];
  let imageUrls = [];
  if (carousel.length) {
    imageUrls = carousel.map(c => c.image_versions2?.candidates?.[0]?.url).filter(Boolean);
  } else if (m.image_versions2?.candidates?.length) {
    imageUrls = [m.image_versions2.candidates[0].url];
  }
  const shortcode = m.code;
  const caption = m.caption?.text || "";
  return {
    shortcode,
    imageUrl: imageUrls[0],
    imageUrls,
    caption,
    isCarousel: imageUrls.length > 1,
    postUrl: `https://www.instagram.com/p/${shortcode}/`,
    takenAt: m.taken_at ? new Date(m.taken_at * 1000).toISOString() : null,
  };
}

// ---- Instagram access, post-September-2026 ----
// On 2026-09-01 Instagram switched every logged-out API path to require_login
// ("igweb_rollout": true). Verified from Cloudflare egress AND from a Kenyan
// residential IP: web_profile_info, graphql/query and /api/v1/feed/user all
// answer 401 "Please wait a few minutes before you try again." Public mirrors
// (imginn, picuki, pixwox, rsshub) are behind Cloudflare challenges or serve no
// post data. So anonymous scraping is dead everywhere, not just on our IPs.
//
// fetchIgFeed therefore tries the direct path first (free, and instantly picked
// back up if Meta ever reopens it) and falls back to Apify, which runs
// logged-in scrapers behind residential proxies. Apify only engages when the
// APIFY_TOKEN secret is set, so a shop without the secret behaves exactly as
// before. The permanent fix is the official Graph API, which needs the shop
// owner to grant partner access to our Meta business.
const IG_USERNAME = "purple_bearke";
const APIFY_ACTOR = "apify~instagram-post-scraper";

// COST: Apify bills per post returned (~$0.0023 each). Without newerThan, every
// tap re-bought the same 50 posts (~Ksh 15). With it, a tap that finds nothing
// new returns nothing and costs nothing; new posts cost about Ksh 0.30 each.
const APIFY_MAX_USD_PER_CALL = 0.10;
// Instagram checks are capped at IG_CHECKS_PER_DAY per shop per Nairobi day
// (Joel, 2026-10-07: "maximum 2"). Every Apify pull counts as one check, each is
// also capped at APIFY_MAX_USD_PER_CALL, so the worst case is $0.20 a shop a day.
// The admin reads /api/ig-checks to tell the owner how many she has left.
const IG_CHECKS_PER_DAY = 2;
async function igChecksUsed(env) {
  const day = new Date(Date.now() + 3 * 3600 * 1000).toISOString().slice(0, 10);
  const key = `apify_calls:${day}`;
  const used = env?.BAGS ? parseInt((await env.BAGS.get(key)) || "0", 10) : 0;
  return { key, used };
}
async function apifyCallAllowed(env) {
  if (!env?.BAGS) return true;
  const { key, used } = await igChecksUsed(env);
  if (used >= IG_CHECKS_PER_DAY) return false;
  await env.BAGS.put(key, String(used + 1), { expirationTtl: 2 * 86400 });
  return true;
}
async function fetchIgFeedViaApify(env, { username, count = 24, newerThan = "" } = {}) {
  const user = username || IG_USERNAME;
  if (!env?.APIFY_TOKEN || !user) return null;
  if (!(await apifyCallAllowed(env))) return { error: `You have used today's ${IG_CHECKS_PER_DAY} Instagram checks. Try again tomorrow.` };
  let res, data;
  try {
    res = await fetch(
      `https://api.apify.com/v2/acts/${APIFY_ACTOR}/run-sync-get-dataset-items?token=${env.APIFY_TOKEN}&timeout=120&maxTotalChargeUsd=${APIFY_MAX_USD_PER_CALL}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(Object.assign(
          { username: [user], resultsLimit: count, skipPinnedPosts: true },
          newerThan ? { onlyPostsNewerThan: newerThan } : {}
        )),
      }
    );
    data = await res.json();
  } catch (e) {
    return { error: `apify: ${String(e).slice(0, 120)}` };
  }
  // Apify reports quota/actor problems as an object, success as an array.
  if (!Array.isArray(data)) {
    return { error: `apify: ${data?.error?.message || `http ${res.status}`}` };
  }
  const items = data.map(post => {
    const kids = Array.isArray(post.childPosts) ? post.childPosts : [];
    const imageUrls = (kids.length
      ? kids.map(c => c.displayUrl || c.imageUrl)
      : [post.displayUrl || post.imageUrl]).filter(Boolean);
    const shortcode = post.shortCode || post.shortcode ||
      (String(post.url || "").match(/\/p\/([^/?]+)/) || [])[1];
    return {
      shortcode,
      imageUrl: imageUrls[0],
      imageUrls,
      caption: post.caption || "",
      isCarousel: imageUrls.length > 1,
      postUrl: shortcode ? `https://www.instagram.com/p/${shortcode}/` : (post.url || ""),
      takenAt: post.timestamp || null,
    };
  }).filter(it => it.shortcode && it.imageUrl)
    // Apify's actor does not guarantee newest-first: a 3-post pull and a 12-post
    // pull returned different posts first. Everything downstream (the review
    // list, and catalog order, which IS the shop's "Featured" order) assumes
    // Instagram order, so sort it here once rather than at every caller.
    .sort((a, b) => String(b.takenAt || "").localeCompare(String(a.takenAt || "")));
  // "Nothing newer than your last post" is a normal answer, not a failure.
  if (!items.length) return newerThan
    ? { profile: { id: null, username: user }, items: [], count: 0, more_available: false, next_max_id: null, via: "apify" }
    : { error: "apify: no posts returned" };
  return {
    profile: { id: null, username: user },
    items,
    count: items.length,
    more_available: false,
    next_max_id: null,
    via: "apify",
  };
}

// Public entry point every caller uses: direct first, Apify as the fallback.
// Paging (maxId) only exists on the direct path, so a paged request never
// falls back — it would silently restart from the newest post.
async function fetchIgFeed(opts = {}, env) {
  const direct = await fetchIgFeedDirect(opts);
  if (direct && !direct.error && direct.items?.length) return direct;
  if (opts.maxId) return direct;
  const viaApify = await fetchIgFeedViaApify(env, { username: opts.username, count: opts.count || 24, newerThan: opts.newerThan || "" });
  if (viaApify && !viaApify.error && (viaApify.items?.length || opts.newerThan)) return viaApify;
  // Keep the original failure visible; append the fallback's if it also failed.
  const first = direct?.error || "no posts";
  return { ...(direct || {}), error: viaApify?.error ? `${first} | ${viaApify.error}` : first };
}

// 3-tier IG feed pull: embedded timeline → GraphQL pagination → /api/v1/feed/user/.
// Always prefer user_id over username — username triggers a rate-limited profile call.
async function fetchIgFeedDirect({ username, userId: directUserId, count = 50, maxId = "" } = {}) {
  const headers = {
    "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 14_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/14.0 Mobile/15E148 Safari/604.1",
    "X-IG-App-ID": "936619743392459",
    "Accept": "*/*",
    "Accept-Language": "en-US,en;q=0.9",
    "Referer": `https://www.instagram.com/${username || ""}/`,
  };
  let userId, user = null, profile = null;
  if (directUserId) {
    userId = directUserId;
    profile = { id: userId, username: username || null };
  } else {
    const pRes = await fetch(`https://www.instagram.com/api/v1/users/web_profile_info/?username=${encodeURIComponent(username)}`, { headers });
    if (!pRes.ok) return { error: `profile lookup ${pRes.status}` };
    const pData = await pRes.json();
    user = pData?.data?.user;
    if (!user?.id) return { error: "user id not found" };
    userId = user.id;
    profile = {
      id: userId,
      username: user.username,
      fullName: user.full_name,
      biography: user.biography,
      profilePicUrl: user.profile_pic_url_hd || user.profile_pic_url,
      followers: user.edge_followed_by?.count,
    };
  }
  const qsTail = `?count=${count}${maxId ? `&max_id=${encodeURIComponent(maxId)}` : ""}`;
  let items = [];
  let moreAvailable = false;
  let nextMaxId = null;
  const embedded = user?.edge_owner_to_timeline_media;
  if (!maxId && embedded?.edges?.length) {
    items = embedded.edges.map(({ node }) => extractFromTimelineNode(node)).filter(it => it.imageUrl);
    moreAvailable = !!embedded.page_info?.has_next_page;
    nextMaxId = embedded.page_info?.end_cursor || null;
  }
  if (items.length < count && (maxId || moreAvailable || directUserId)) {
    const cursor = maxId || nextMaxId;
    const variables = encodeURIComponent(JSON.stringify({ id: userId, first: count, after: cursor || null }));
    const gqlRes = await fetch(`https://www.instagram.com/graphql/query/?query_hash=003056d32c2554def87228bc3fd9668a&variables=${variables}`, { headers });
    if (gqlRes.ok) {
      const gData = await gqlRes.json();
      const media = gData?.data?.user?.edge_owner_to_timeline_media;
      if (media?.edges?.length) {
        items = items.concat(media.edges.map(({ node }) => extractFromTimelineNode(node)).filter(it => it.imageUrl));
        moreAvailable = !!media.page_info?.has_next_page;
        nextMaxId = media.page_info?.end_cursor || null;
      }
    }
  }
  if (!items.length) {
    let fRes = await fetch(`https://www.instagram.com/api/v1/feed/user/${userId}/${qsTail}`, { headers });
    if (!fRes.ok) fRes = await fetch(`https://i.instagram.com/api/v1/feed/user/${userId}/${qsTail}`, { headers });
    if (!fRes.ok) return { error: `feed fetch ${fRes.status}`, profile };
    const fData = await fRes.json();
    items = (fData.items || []).map(extractFromFeedItem).filter(it => it.imageUrl);
    moreAvailable = !!fData.more_available;
    nextMaxId = fData.next_max_id || null;
  }
  return { profile, items, count: items.length, more_available: moreAvailable, next_max_id: nextMaxId };
}

// Base64-encode a Uint8Array in chunks (avoids call-stack overflow on large images).
function arrayToB64(buf) {
  let s = "";
  const CHUNK = 8192;
  for (let i = 0; i < buf.length; i += CHUNK) {
    s += String.fromCharCode(...buf.subarray(i, i + CHUNK));
  }
  return btoa(s);
}

// Vision-model classifier — Llama 3.2 11B Vision sees the photo so it can
// distinguish polos vs t-shirts vs shirts, sneakers vs boots vs formal shoes.
// Returns { is_product, name, category, reason, via } or { _debug } on failure.
async function classifyPostWithVision(env, caption, imageUrl) {
  if (!env.AI || !imageUrl) return null;
  try {
    const imgRes = await fetch(imageUrl);
    if (!imgRes.ok) return { _debug: `img fetch ${imgRes.status}` };
    const imgBytes = new Uint8Array(await imgRes.arrayBuffer());
    const trimmed = (caption || "").replace(/\s+/g, " ").slice(0, 400);
    const prompt = `You sort Instagram posts from Purple Bear — a Nairobi shop selling KIDS' SHOES (babies, toddlers, children). You're given ONE photo + ONE caption. Decide:
1. Is this a single product (one specific pair or stocked style) for sale? (is_product true|false)
2. What brand / style is it? (name — short, e.g. "Nike Air Force", "Bata School Shoes", or "New Pair" if unknown)
3. What category? Pick EXACTLY one from this list — never invent another:
   Sneakers, Sandals, School Shoes, Doll Shoes, Boots, Crocs, Slides, Loafers

Category guide (look carefully — this is the hardest call):
- Sneakers: casual athletic / lifestyle shoes — trainers, canvas, Air Force, Jordan, Adidas, Puma, light-up shoes, rubber shoes. Also infant / first-walker / soft-bootie shoes.
- Sandals: open shoes with straps, gladiators, summer sandals, sport sandals.
- School Shoes: plain black/brown formal closed school shoes (Bata, Toughees, Clarks), plain all-black sports school shoes.
- Doll Shoes: girls' party / doll shoes — mary-janes, ballet flats, patent flats, shoes with bows, glitter or pearl straps. The dressy closed shoe a girl wears to a party.
- Boots: ankle-high or taller — chelsea boots, winter boots, Timberland-style.
- Crocs: rubber clogs with holes (Crocs and lookalikes).
- Slides: backless slip-on slides, slippers, flip-flops, pool sliders.
- Loafers: slip-on moccasins and driving shoes (closed, no laces, no bow) — the boy's smart slip-on.

This shop ONLY sells kids' shoes. If the photo shows clothing, a bag, an adult-only shoe, or anything that isn't children's footwear, set is_product=false. (Sandals and slides ARE valid here — they're kids' footwear.)

is_product=false ONLY for: shop intros, marketing banners, owner photos, restock teasers, holiday greetings, "DM us" announcements without a specific item.

Caption: """${trimmed}"""

4. Who is it for? (gender) "boy", "girl", or "unisex". Pink, bows, glitter, pearls, lilac, floral, ballet/doll/mary-jane styles, Frozen/princess themes = girl. Marvel/Spider-Man/cars, rugged navy or blue sport sandals, dark boyish colours = boy. Plain white/cream/grey/black trainers that either could wear = unisex. Doll Shoes are always girl.

Reply with strict minified JSON, no prose, no code fences:
{"is_product":true|false,"name":"<brand+style or New Pair>","category":"<exactly one from the list>","gender":"boy|girl|unisex","reason":"<3-6 words>"}`;
    const result = await env.AI.run("@cf/meta/llama-3.2-11b-vision-instruct", {
      prompt,
      image: Array.from(imgBytes),
      max_tokens: 220,
      temperature: 0.1,
    });
    let parsed = null;
    if (result?.response && typeof result.response === "object") {
      parsed = result.response;
    } else {
      let text = "";
      if (typeof result?.response === "string") text = result.response;
      else if (typeof result?.description === "string") text = result.description;
      else if (typeof result === "string") text = result;
      text = text.trim();
      if (text) {
        const cleaned = text.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/i, "").trim();
        const m = cleaned.match(/\{[\s\S]*\}/);
        if (m) {
          try { parsed = JSON.parse(m[0]); } catch (_) {}
        }
      }
    }
    if (!parsed) return { _debug: "could not parse vision output", raw: JSON.stringify(result).slice(0, 400) };
    return {
      is_product: !!(parsed.is_product ?? parsed.is_shoe ?? parsed.is_item),
      name: parsed.name || null,
      category: parsed.category || null,
      reason: parsed.reason || "",
      via: "vision",
    };
  } catch (err) {
    return { _debug: `vision throw: ${err.message}` };
  }
}

// Text-only LLM classifier — fallback when vision call fails. Best for decoding
// caption shorthand (brand names) when the photo can't carry the call.
async function classifyPostWithAi(env, caption) {
  if (!env.AI || !caption) return null;
  const trimmed = caption.replace(/\s+/g, " ").slice(0, 400);
  const prompt = `You sort Instagram posts from Purple Bear — a Nairobi shop selling KIDS' SHOES (babies, toddlers, children). Each post is either ONE specific pair/style for sale, OR a non-product post.

Reply with strict minified JSON only, no prose, no code fences.

Schema:
{"is_product": true|false, "name": "<short brand + style OR generic descriptor>", "category": "<exactly one of: Sneakers, Sandals, School Shoes, Doll Shoes, Boots, Crocs, Slides, Loafers>", "gender": "boy|girl|unisex", "reason": "<3-6 words>"}

This shop ONLY sells kids' shoes — never output a clothing/bag category. Sandals and Slides ARE valid (kids' footwear).

Rules:
- is_product = true when the caption mentions a kids' shoe and a size signal ("size 25", "EU 27", "#23", "sizes 22-27") OR a known brand/style.
- is_product = false for shop intros, owner photos, marketing banners, holiday greetings, generic "DM us" announcements with no specific product.
- Decode shorthand/brands: "AF1" → Nike Air Force; "Bata"/"Toughees" → School Shoes; "NB" → New Balance.
- name MUST be brand+style when known. Strip prices, sizes, phone numbers, hashtags. If brand unknown but type clear, name = generic descriptor (e.g. "Light-up Sneakers", "Velcro School Shoes"). If truly unknown, name = "New Pair".
- category: match to the EXACT list. Plain black/brown formal closed school shoes → School Shoes. Girls' party flats, mary-janes, ballet flats, shoes with bows/glitter/pearls → Doll Shoes. Boys' slip-on moccasins/driving shoes (no bow) → Loafers. Rubber clogs with holes → Crocs. Backless slip-on slides/slippers → Slides. Infant/first-walker → Sneakers. Generic "shoes" with no clear type → Sneakers.

Caption: """${trimmed}"""`;
  try {
    const result = await env.AI.run("@cf/meta/llama-3.1-8b-instruct", {
      messages: [{ role: "user", content: prompt }],
      temperature: 0.1,
      max_tokens: 160,
    });
    const text = (result?.response || "").trim();
    const cleaned = text.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/i, "").trim();
    const m = cleaned.match(/\{[\s\S]*\}/);
    if (!m) return null;
    const parsed = JSON.parse(m[0]);
    return {
      is_product: !!(parsed.is_product ?? parsed.is_shoe ?? parsed.is_item),
      name: parsed.name || null,
      category: parsed.category || null,
      reason: parsed.reason || "",
    };
  } catch (_) {
    return null;
  }
}

// Ryker stocks men's clothing + footwear only. Coerce any AI-suggested category
// that's outside the allowed list to either the closest legal option or null.
const SHOE_CATEGORIES = new Set([
  "Sneakers","Sandals","School Shoes","Doll Shoes","Boots","Crocs","Slides","Loafers",
]);
function coerceCategory(c) {
  if (!c) return null;
  const raw = String(c).trim();
  if (SHOE_CATEGORIES.has(raw)) return raw;
  const lower = raw.toLowerCase();
  // Drop anything that isn't kids footwear (clothing, bags, adult-only styles).
  if (/^(cross\s*body|tote|clutch|hobo|bags?|handbags?|purse|tshirts?|tees?|shirts?|polos?|jeans?|shorts?|joggers?|tracksuits?|hoodies?|jackets?|suits?|caps?|hats?|dress(?:es)?|skirts?|trousers?|pants?|heels?|stilettos?|wedges?|pumps?)$/i.test(lower)) return null;
  if (/^(sneakers?|trainers?|canvas|rubber\s*shoes?)$/i.test(lower)) return "Sneakers";
  if (/^(sandals?|open\s*shoes?|gladiators?)$/i.test(lower)) return "Sandals";
  if (/^(school\s*shoes?|school)$/i.test(lower)) return "School Shoes";
  if (/^boots?$/i.test(lower)) return "Boots";
  if (/^(crocs?|clogs?)$/i.test(lower)) return "Crocs";
  if (/^(slides?|slippers?|flip[\s\-]?flops?)$/i.test(lower)) return "Slides";
  if (/^(mary\s*janes?|doll\s*shoes?|ballet(?:\s*flats?)?|flats?|party\s*shoes?|dress\s*shoes?)$/i.test(lower)) return "Doll Shoes";
  if (/^(loafers?|moccasins?|formal)$/i.test(lower)) return "Loafers";
  if (/^(baby\s*shoes?|first\s*walkers?|pre[\s\-]?walkers?|booties?|bootie|crib\s*shoes?|infant|newborn)$/i.test(lower)) return "Sneakers";
  // Generic "shoes" → Sneakers (the most common kids item); else null so owner picks.
  if (/^shoes?$/i.test(lower)) return "Sneakers";
  return null;
}

// Normalise an AI/admin gender value to 'boy' | 'girl' | null (null = unknown).
function coerceGender(g) {
  const v = String(g || "").trim().toLowerCase();
  if (v === "boy" || v === "boys") return "boy";
  if (v === "girl" || v === "girls") return "girl";
  return null;
}
// Last-resort gender guess from caption/name keywords + category. Returns
// 'boy' | 'girl' | 'unisex'. Doll Shoes are girls' party shoes by definition.
function guessGenderFromText(text, category) {
  const t = String(text || "").toLowerCase();
  if (category === "Doll Shoes") return "girl";
  if (/\b(girl|girls|girlie|girlies|princess|doll|ballet|mary\s*jane|sparkle|glitter|floral|bow|pearl)\b/.test(t)) return "girl";
  if (/\b(boy|boys|marvel|spider\s*man|spiderman|avengers|cars?)\b/.test(t)) return "boy";
  return "unisex";
}

// ---- Daily closing report (WhatsApp via WaSender) ----
// Once a day the scheduled() cron reads the day's sales + insights from KV,
// builds a plain-language summary, and WhatsApps it to the owner. Config lives
// in its OWN KV key "reportcfg" = { phone, enabled } — never in "data" (which
// is public via /api/bags). WaSender token is a worker secret WASENDER_TOKEN.
const SHOP_NAME = "Purple Bear";              // per-fork: shop's display name
const EAT_OFFSET_MS = 3 * 60 * 60 * 1000;      // Africa/Nairobi = UTC+3, no DST

// EAT calendar date (YYYY-MM-DD) for an epoch-ms instant
const eatDateKey = (ms) => new Date(ms + EAT_OFFSET_MS).toISOString().slice(0, 10);
const fmtKshReport = (n) => "Ksh " + Number(n || 0).toLocaleString("en-US");

// WaSender wants a bare MSISDN. Storage may be 07.., 7.., +254.., 254..
function waNormPhone(p) {
  let d = String(p || "").replace(/\D/g, "");
  if (d.startsWith("0")) d = "254" + d.slice(1);
  else if (d.startsWith("7") || d.startsWith("1")) d = "254" + d;
  return d;
}

// Build the owner's report text for "today" (EAT) from the data + stats blobs.
function buildDailyReport(data, stats, nowMs) {
  const today = eatDateKey(nowMs);
  const bags = Array.isArray(data.bags) ? data.bags : [];
  let count = 0, units = 0, revenue = 0, cash = 0, mpesa = 0;
  const perItem = {};
  for (const b of bags) {
    for (const s of (b.sales || [])) {
      if (!s || !s.soldAt || eatDateKey(Date.parse(s.soldAt)) !== today) continue;
      const qty = Number(s.qty) || 1;
      const amt = (Number(s.salePrice) || 0) * qty;
      count++; units += qty; revenue += amt;
      if (s.paymentMethod === "mpesa") mpesa += amt; else cash += amt;
      perItem[b.name] = (perItem[b.name] || 0) + qty;
    }
  }
  const low = [];
  for (const b of bags) {
    const st = b.stock && typeof b.stock === "object" ? b.stock : null;
    if (!st || !Object.keys(st).length) continue;
    const total = Object.values(st).reduce((a, n) => a + (Number(n) || 0), 0);
    if (total >= 1 && total <= 3) low.push(`${b.name} (${total} left)`);
  }
  const topItems = Object.entries(perItem).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([n, q]) => `${n} x${q}`);
  const noRes = (stats && stats.searchNoResults) || {};
  const wanted = Object.entries(noRes).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k]) => k);

  const L = [`*${SHOP_NAME} — today's report*`, today, ""];
  if (count === 0) {
    L.push("No sales recorded today yet.");
  } else {
    L.push(`🧾 ${count} ${count === 1 ? "sale" : "sales"} · ${units} ${units === 1 ? "item" : "items"}`);
    L.push(`💰 ${fmtKshReport(revenue)}`);
    L.push(`   💵 Cash ${fmtKshReport(cash)} · 📱 M-Pesa ${fmtKshReport(mpesa)}`);
    if (topItems.length) L.push(`🔥 Top: ${topItems.join(", ")}`);
  }
  if (low.length) { L.push(""); L.push(`📦 Low stock: ${low.slice(0, 5).join(", ")}`); }
  if (wanted.length) { L.push(""); L.push(`🔎 Searched but not found: ${wanted.join(", ")}`); }
  return L.join("\n");
}

async function sendViaWaSender(env, phone, text) {
  const token = (env.WASENDER_TOKEN || "").trim();
  if (!token) return { ok: false, error: "WASENDER_TOKEN not set" };
  const to = waNormPhone(phone);
  if (!to) return { ok: false, error: "no phone" };
  try {
    const r = await fetch("https://wasenderapi.com/api/send-message", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Authorization": `Bearer ${token}` },
      body: JSON.stringify({ to, text }),
    });
    const body = await r.text().catch(() => "");
    return { ok: r.ok, status: r.status, body: body.slice(0, 300) };
  } catch (e) { return { ok: false, error: e.message }; }
}

async function runDailyReport(env, force) {
  let cfg;
  try { cfg = JSON.parse(await env.BAGS.get("reportcfg")) || {}; } catch { cfg = {}; }
  if (!force && !cfg.enabled) return { ok: false, skipped: "disabled" };
  if (!cfg.phone) return { ok: false, skipped: "no phone" };
  let data, stats;
  try { data = JSON.parse(await env.BAGS.get("data")) || {}; } catch { data = {}; }
  try { stats = JSON.parse(await env.BAGS.get("stats")) || {}; } catch { stats = {}; }
  return await sendViaWaSender(env, cfg.phone, buildDailyReport(data, stats, Date.now()));
}

// ---- IG auto-sync (cron) ----
// Same pipeline as the admin's "Check for new posts" widget, minus the human
// review step: fetch the feed, AI-classify (heuristic + vision + text), parse
// name/category/sizes from the caption, download the cover image into KV,
// prepend to the catalog. Runs twice a day (afternoon + evening waves — owners
// post during the day, so a morning-only sync would mostly catch yesterday's
// posts); the owner can still edit/delete from the admin.
// 3k+ tier feature (owner directive 2026-06-12). Cap 20/run on Workers Paid
// (~112 of ~1,000 subrequests) — the cap keeps IG fetch volume gentle.
// Kill switch: KV key `autosync` = {"enabled":false}. Suspended shops skip.
// Stagger offset: :10 past the wave hour (Iman holds :00 [disabled],
// ThriftLux :20) — IG rate-limits by source IP and the fleet shares
// Cloudflare egress IPs, so shops must not all fetch at the same second.
const IG_AUTOSYNC_USER_ID = "42076928572"; // @purple_bearke (re-enabled at owner request 2026-09-09)
const API_ORIGIN = "https://purplebear-api.stawisystems.workers.dev";
const AUTOSYNC_MAX_ITEMS = 20;

async function runIgAutoSync(env) {
  if (SUSPEND_LEVELS.includes(await env.BAGS.get("suspended"))) return { ok: false, skipped: "suspended" };
  let cfg;
  try { cfg = JSON.parse(await env.BAGS.get("autosync")) || {}; } catch { cfg = {}; }
  if (cfg.enabled === false) return { ok: false, skipped: "disabled" };

  const existingRaw = await env.BAGS.get("data");
  const data = existingRaw ? JSON.parse(existingRaw) : { bags: [], settings: {} };
  const existingIds = new Set((data.bags || []).map(b => b.id));
  // Permanent "already pulled" ledger — the tombstone the in-catalog check can't
  // be. An item synced once stays here even after the owner DELETES it, so the
  // cron never resurrects deleted items (the bug Joyce hit twice, 2026-06-16).
  const ledgerRaw = await env.BAGS.get("ig_synced_codes");
  const syncedCodes = new Set(ledgerRaw ? JSON.parse(ledgerRaw) : []);

  const feed = await fetchIgFeed({ userId: IG_AUTOSYNC_USER_ID, count: 24 }, env);
  if (!feed.items) return { ok: false, error: feed.error || "feed empty" };

  // A few extra candidates beyond the cap so non-product posts don't eat the run.
  const fresh = feed.items
    .filter(it => it.imageUrl && it.shortcode && !existingIds.has(`ig_${it.shortcode}`) && !syncedCodes.has(it.shortcode))
    .slice(0, AUTOSYNC_MAX_ITEMS + 3);

  const newBags = [];
  const skipped = [];
  for (const it of fresh) {
    if (newBags.length >= AUTOSYNC_MAX_ITEMS) break;
    const heuristic = looksLikeProduct(it.caption);
    const [vision, text] = await Promise.all([
      classifyPostWithVision(env, it.caption, it.imageUrl),
      classifyPostWithAi(env, it.caption),
    ]);
    const visionOk = vision && !vision._debug;
    const isProduct = heuristic || (visionOk && vision.is_product) || (text && text.is_product);
    if (!isProduct) { skipped.push({ shortcode: it.shortcode, reason: "not a product" }); continue; }

    // Same name/category resolution order as /api/ig-discover.
    const sug = parseCaptionForBag(it.caption);
    const looksLikeFragment = (n) => !n || /^(size|sizes|tn|hh|nb)$/i.test(String(n).trim());
    let name = sug.name;
    if (text?.is_product && !looksLikeFragment(text.name) && text.name !== "New Item") {
      name = text.name.trim();
    } else if (visionOk && vision.is_product && !looksLikeFragment(vision.name) && vision.name !== "New Item") {
      name = vision.name.trim();
    }
    let category = coerceCategory(sug.category);
    if (visionOk && vision.is_product && vision.category) {
      const c = coerceCategory(vision.category);
      if (c) category = c;
    } else if (text?.is_product && text.category) {
      const c = coerceCategory(text.category);
      if (c) category = c;
    }
    if (!category) category = "Sneakers";

    // Gender: prefer vision, then text classifier, then caption keywords.
    let gender = coerceGender(visionOk && vision.is_product ? vision.gender : null)
      || coerceGender(text?.is_product ? text.gender : null)
      || guessGenderFromText(`${name} ${it.caption || ""}`, category);

    // Cover image only on auto-sync; the owner can add carousel extras from
    // the admin's edit form whenever they want.
    try {
      const r = await fetch(it.imageUrl);
      if (!r.ok) throw new Error(`image fetch ${r.status}`);
      const b64 = arrayToB64(new Uint8Array(await r.arrayBuffer()));
      const fname = `item_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.jpg`;
      await env.BAGS.put(`img:${fname}`, b64);
      await env.BAGS.put(`mime:${fname}`, "image/jpeg");

      const stock = Object.keys(sug.stock || {}).length ? sug.stock : { "One Size": 1 };
      const bag = {
        id: `ig_${it.shortcode}`,
        name: (name || "New Item").slice(0, 80),
        category,
        gender,
        description: sug.description,
        price: sug.price || 0, // parsed from caption; 0 (blank) only when no price posted
        stock,
        sales: [],
        image: `${API_ORIGIN}/img/${fname}`,
        createdAt: it.takenAt || new Date().toISOString(),
        instagramUrl: `https://www.instagram.com/p/${it.shortcode}/`,
        autoSynced: true,
      };
      newBags.push(bag);
      existingIds.add(bag.id);
    } catch (e) {
      skipped.push({ shortcode: it.shortcode, reason: e.message });
    }
  }

  if (newBags.length) {
    data.bags = newBags.concat(data.bags);
    await env.BAGS.put("data", JSON.stringify(data));
    // Tombstone every committed shortcode so deleting it later can't bring it back.
    for (const b of newBags) syncedCodes.add(b.id.slice(3));
    await env.BAGS.put("ig_synced_codes", JSON.stringify([...syncedCodes]));
  }
  return { ok: true, added: newBags.length, names: newBags.map(b => b.name), skipped };
}

export default {
  // Cloudflare Cron Triggers (see wrangler.toml [triggers]).
  //   "0 17 * * *" (20:00 EAT) → daily WhatsApp report (no-ops unless enabled)
  //   any other cron → IG auto-sync (afternoon + evening waves)
  async scheduled(event, env, ctx) {
    if (event.cron === "0 17 * * *") {
      ctx.waitUntil(runDailyReport(env, false));
      return;
    }
    ctx.waitUntil(runIgAutoSync(env));
  },

  async fetch(request, env) {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });

    const url = new URL(request.url);
    const path = url.pathname;

    // Public: catalog data
    if (request.method === "GET" && path === "/api/bags") {
      const raw = await env.BAGS.get("data");
      const data = raw ? JSON.parse(raw) : { bags: [], settings: {} };
      // Billing kill-switch: stored in its own KV key so the owner's admin
      // publishes (which only write "data") can never clear it. `suspended` is
      // true in BOTH paused states (so the admin write-locks either way);
      // `suspendLevel` tells the PUBLIC site whether to go dark ("full") or stay
      // live ("admin"). Null when active.
      // A pasted payment still being checked: fetch the answer (the admin only), and until there is
      // one the shop counts as not suspended.
      const _claim = isAuthed(request, env) ? await payClaimSync(env) : JSON.parse((await env.BAGS.get("pay_claim")) || "null");
      const _sus = _claim ? "0" : await env.BAGS.get("suspended");
      data.suspended = SUSPEND_LEVELS.includes(_sus);
      data.suspendLevel = _sus === "admin" ? "admin" : (_sus === "1" ? "full" : null);
      data.suspendDue = SUSPEND_LEVELS.includes(_sus) ? ((await env.BAGS.get("suspend_due")) || null) : null;
      data.suspendOwed = SUSPEND_LEVELS.includes(_sus) ? (Number(await env.BAGS.get("suspend_owed")) || null) : null;
      // "client" (paid lapse) -> neutral offline page; "prospect" (default) -> win-back pitch.
      data.suspend_mode = (await env.BAGS.get("suspend_mode")) || "prospect";
      // PRIVACY: strip buyer PII (sales[].buyerName/buyerPhone/notes, soldTo) for
      // unauthed callers. The storefront only reads sold/price/salePrice/sales.length,
      // never buyer details. The admin sends a Bearer token and gets the full data.
      const admin = isAuthed(request, env);
      // What the owner owes us is theirs to see, not their customers'.
      if (!admin) { delete data.suspendDue; delete data.suspendOwed; }
      else {
        data.billingNotice = JSON.parse((await env.BAGS.get("billing_notice")) || "null");
        data.payClaim = _claim ? { code: _claim.code, amount: _claim.amount } : null;
        data.payRejected = (await env.BAGS.get("pay_rejected")) || null;
      }
      if (!admin && Array.isArray(data.bags)) {
        data.bags = data.bags.map(b => {
          if (!b || typeof b !== "object") return b;
          let nb = b;
          if ("soldTo" in nb) { const { soldTo, ...r } = nb; nb = r; }
          if (Array.isArray(nb.sales)) nb = { ...nb, sales: nb.sales.map(s => {
            if (!s || typeof s !== "object") return s;
            const { buyerName, buyerPhone, notes, name, phone, buyer, ...keep } = s;
            return keep;
          }) };
          return nb;
        });
      }
      // The manually-added clients list is owner-only CRM data (names + phones) —
      // never expose it publicly. Admin (Bearer) keeps it for the Clients tab.
      if (!admin && data.clients) delete data.clients;
      // Expenses are the owner's private books (ad spend, costs) — never public.
      if (!admin && data.expenses) delete data.expenses;
      // "Asked for" log (what customers wanted and the shop didn't have) is the
      // owner's buying notes, never public.
      if (!admin && data.demand) delete data.demand;
      // Loyalty redemptions carry customer names and phone numbers. The public
      // site never reads them; strip them so the first redemption can't leak.
      if (!admin && data.settings && data.settings.loyalty && Array.isArray(data.settings.loyalty.redemptions)) {
        data.settings = { ...data.settings, loyalty: { ...data.settings.loyalty, redemptions: [] } };
      }
      return json(data, 200, admin ? { "Cache-Control": "no-store" } : { "Cache-Control": "public, max-age=10" });
    }

    // Billing only: the client's next due date and amount, pushed by the billing
    // dashboard whenever they change. The admin counts down to a reminder from 2
    // days out. Separate from the kill-switch, which this never touches.
    // The owner's own "I have paid": never blocked by the lock, since it is how the lock is lifted.
    if (request.method === "POST" && path === "/api/pay-claim") {
      if (!isAuthed(request, env)) return json({ error: "unauthorized" }, 401);
      if (!String(env.SHOP_PAY_KEY || "").trim()) return json({ error: "Please send the M-Pesa message to Joel on WhatsApp: 0720 615 606." }, 503);
      let pb; try { pb = await request.json(); } catch { pb = {}; }
      let r, j;
      try {
        r = await fetch(payHook(env), { method: "POST", headers: { Authorization: payKey(env), "Content-Type": "application/json" }, body: JSON.stringify({ text: String(pb.text || "").slice(0, 2000) }) });
        j = await r.json();
      } catch { return json({ error: "We could not check that just now. Please try again in a minute, or send the message to Joel on WhatsApp." }, 502); }
      if (!r.ok || !j || !j.ok) return json({ error: (j && j.error && r.status !== 404) ? j.error : "We could not check that just now. Please try again in a minute, or send the message to Joel on WhatsApp." }, r.status === 400 ? 400 : 502);
      if (j.covers) {
        await env.BAGS.put("pay_claim", JSON.stringify({ code: j.code, amount: j.amount, at: new Date().toISOString() }));
        await env.BAGS.delete("pay_rejected");
      }
      return json({ ok: true, covers: !!j.covers, need: j.need || null });
    }

    if (request.method === "POST" && path === "/api/billing-notice") {
      if (!isMaster(request, env)) return json({ error: "unauthorized" }, 401);
      let nb;
      try { nb = await request.json(); } catch { return json({ error: "invalid json" }, 400); }
      if (/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(String(nb.due || ""))) {
        await env.BAGS.put("billing_notice", JSON.stringify({ due: nb.due, amount: Math.round(Number(nb.amount) || 0) }));
      } else {
        await env.BAGS.delete("billing_notice");
      }
      return json({ ok: true });
    }

    // Billing only: flip the suspend flag. Authed by MASTER_TOKEN (not the shop admin token).
    // body.mode  ("client"|"prospect") — WHO the shop is. Stored in its own key
    //   ONLY when present, so a bare {suspended:false} restore never wipes it.
    // body.level ("admin"|"full") — how hard. "admin" keeps the storefront live
    //   and freezes only the admin; default "full" takes the shop offline.
    //   `mode:"admin"` is also accepted as a level for callers written against
    //   the earlier shape.
    if (request.method === "POST" && path === "/api/suspend") {
      if (!isMaster(request, env)) return json({ error: "unauthorized" }, 401);
      let body;
      try { body = await request.json(); } catch { return json({ error: "invalid json" }, 400); }
      // Remember which overlay to show. Only set on an explicit pause (mode present),
      // so a bare restore doesn't wipe it.
      if (body.mode === "client" || body.mode === "prospect") {
        await env.BAGS.put("suspend_mode", body.mode);
      }
      const suspended = !!body.suspended;
      const adminOnly = body.level === "admin" || body.mode === "admin";
      // The billing due date the owner missed, shown on their admin banner. Only
      // written by a pause that carries one; a restore always clears it.
      if (!suspended) await env.BAGS.delete("suspend_due");
      else if (/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(String(body.due || ""))) await env.BAGS.put("suspend_due", body.due);
      if (!suspended) await env.BAGS.delete("suspend_owed");
      else if (Number(body.owed) > 0) await env.BAGS.put("suspend_owed", String(Math.round(Number(body.owed))));
      await env.BAGS.put("suspended", suspended ? (adminOnly ? "admin" : "1") : "0");
      const mode = (await env.BAGS.get("suspend_mode")) || "prospect";
      return json({ ok: true, suspended, level: suspended ? (adminOnly ? "admin" : "full") : null, mode });
    }

    // Public: serve images
    const imgMatch = path.match(/^\/img\/(.+)$/);
    if (request.method === "GET" && imgMatch) {
      const name = decodeURIComponent(imgMatch[1]);
      const b64 = await env.BAGS.get(`img:${name}`);
      if (!b64) return new Response("Not found", { status: 404, headers: CORS });
      const mime = (await env.BAGS.get(`mime:${name}`)) || "image/jpeg";
      return new Response(b64ToBytes(b64), {
        status: 200,
        headers: { "Content-Type": mime, "Cache-Control": "public, max-age=31536000, immutable", ...CORS },
      });
    }

    // Per-item share page for WhatsApp/social link previews. The catalog Enquire
    // link ends with `${API_BASE}/p/<id>`; WhatsApp crawls this HTML, reads the OG
    // tags, and renders a preview card with the product photo + name + price.
    // A bare image URL doesn't preview reliably; an OG-tagged page always does.
    if (request.method === "GET" && path.startsWith("/p/")) {
      const SITE = "https://purplebear.essenceautomations.com";
      const esc = (s) => String(s || "").replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
      const id = decodeURIComponent(path.slice(3));
      const raw = await env.BAGS.get("data");
      const bags = raw ? (JSON.parse(raw).bags || []) : [];
      const item = bags.find(b => b.id === id);
      if (!item) return Response.redirect(SITE + "/#shop", 302);
      const img = item.image || (item.images && item.images[0]) || `${SITE}/images/og-image.jpg`;
      const mime = /\.png$/i.test(img) ? "image/png" : /\.webp$/i.test(img) ? "image/webp" : "image/jpeg";
      const price = item.price > 0 ? ` · Ksh ${Number(item.price).toLocaleString("en-US")}` : "";
      const title = esc(item.name + price);
      const desc = esc((item.description || "Quality kids' shoes in Nairobi. Tap to view and enquire on WhatsApp.").slice(0, 160));
      const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta property="og:type" content="product">
<meta property="og:site_name" content="Purple Bear">
<meta property="og:title" content="${title}">
<meta property="og:description" content="${desc}">
<meta property="og:image" content="${esc(img)}">
<meta property="og:image:secure_url" content="${esc(img)}">
<meta property="og:image:type" content="${mime}">
<meta property="og:image:width" content="1080">
<meta property="og:image:height" content="1080">
<meta property="og:url" content="${SITE}/#shop">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${title}">
<meta name="twitter:image" content="${esc(img)}">
<title>${title} · Purple Bear</title>
<meta http-equiv="refresh" content="0; url=${SITE}/#shop">
</head><body style="font-family:system-ui;background:#5b2a86;color:#ffffff;text-align:center;padding:40px">Opening Purple Bear…</body></html>`;
      return new Response(html, { status: 200, headers: { "Content-Type": "text/html; charset=utf-8", ...CORS } });
    }

    if (path === "/api/health") return json({ ok: true, time: new Date().toISOString() });

    // Owner password — check via worker so the same flow works on every device.
    // Owner password stored as SHA-256 hex in KV "adminpass"; empty KV → fall
    // back to FALLBACK_OWNER_PASSWORD so a fresh install can sign in. Master
    // logins (MASTER_PASSWORD / MASTER_TOKEN) ALWAYS work for agency recovery.
    if (request.method === "POST" && path === "/api/check-password") {
      let body;
      try { body = await request.json(); } catch { return json({ error: "invalid json" }, 400); }
      const pw = String(body.password || "");
      if (!pw) return json({ ok: false, source: null });
      const mp = (env.MASTER_PASSWORD || "").trim();
      const mt = (env.MASTER_TOKEN || "").trim();
      if ((mp && pw === mp) || (mt && pw === mt)) return json({ ok: true, source: "master" });
      const hashHex = await sha256Hex(pw);
      const stored = await env.BAGS.get("adminpass");
      const FALLBACK_OWNER_PASSWORD = "purplebear25";
      const ownerOk = stored ? (stored === hashHex) : (pw === FALLBACK_OWNER_PASSWORD);
      if (ownerOk) return json({ ok: true, source: "owner" });
      // Assistant (staff) login — limited role, set by the owner. Can sell and
      // manage stock but the admin UI hides money/report views for this role.
      const staff = await env.BAGS.get("staffpass");
      if (staff && staff === hashHex) return json({ ok: true, source: "assistant" });
      return json({ ok: false, source: null });
    }

    if (request.method === "POST" && path === "/api/set-password") {
      let body;
      try { body = await request.json(); } catch { return json({ error: "invalid json" }, 400); }
      const current = String(body.current || "");
      const next = String(body.next || "");
      if (!next || next.length < 8) return json({ error: "new password must be at least 8 characters" }, 400);
      const mp = (env.MASTER_PASSWORD || "").trim();
      const mt = (env.MASTER_TOKEN || "").trim();
      let ok = (mp && current === mp) || (mt && current === mt);
      if (!ok) {
        const stored = await env.BAGS.get("adminpass");
        const curHash = await sha256Hex(current);
        if (stored) ok = stored === curHash;
        else ok = current === "purplebear25";
      }
      if (!ok) return json({ error: "current password is wrong" }, 401);
      await env.BAGS.put("adminpass", await sha256Hex(next));
      return json({ ok: true });
    }

    // Set (or remove) the assistant/staff password. OWNER-authenticated: `current`
    // must be a valid owner or master password. Empty `next` removes staff login.
    if (request.method === "POST" && path === "/api/set-staff-password") {
      let body;
      try { body = await request.json(); } catch { return json({ error: "invalid json" }, 400); }
      const current = String(body.current || "");
      const next = String(body.next || "");
      const mp = (env.MASTER_PASSWORD || "").trim();
      const mt = (env.MASTER_TOKEN || "").trim();
      let ok = (mp && current === mp) || (mt && current === mt);
      if (!ok) {
        const stored = await env.BAGS.get("adminpass");
        const curHash = await sha256Hex(current);
        ok = stored ? stored === curHash : current === "purplebear25";
      }
      if (!ok) return json({ error: "current password is wrong" }, 401);
      if (!next) { await env.BAGS.delete("staffpass"); return json({ ok: true, removed: true }); }
      if (next.length < 4) return json({ error: "staff password must be at least 4 characters" }, 400);
      await env.BAGS.put("staffpass", await sha256Hex(next));
      return json({ ok: true });
    }

    // Buyer → GHL proxy. NEUTRALISED on this fork: Purple Bear has no GHL form yet,
    // so we ack WITHOUT forwarding — otherwise buyers would land in another client's
    // CRM (privacy). The admin still records every buyer + sale to KV, so nothing is
    // lost. Wire a real locationId/formId here once Purple Bear has their own GHL form.
    if (request.method === "POST" && path === "/api/buyer") {
      return json({ ok: true, forwarded: false });
    }

    // ---- Insights: site-wide event tracking (aggregated in KV) ----
    // Public visitors POST events here; the admin reads the aggregate back.
    // Unlike the old per-browser localStorage counters, this sums every
    // visitor on every device into one shared tally under the "stats" key.
    const TRACK_METRICS = new Set(["itemViews", "itemEnquiries", "itemWishlist", "itemIgClicks", "searchNoResults"]);
    if (request.method === "POST" && path === "/api/track") {
      let body;
      try { body = await request.json(); } catch { return json({ error: "invalid json" }, 400); }
      const metric = String(body.metric || "");
      const key = String(body.key || "").slice(0, 80).trim();
      if (!TRACK_METRICS.has(metric) || !key) return json({ error: "bad metric/key" }, 400);
      // KV read-modify-write. Low-traffic shop, so the occasional lost
      // concurrent increment is acceptable; KV has no atomic counter.
      let stats;
      try { stats = JSON.parse(await env.BAGS.get("stats")) || {}; } catch { stats = {}; }
      stats[metric] = stats[metric] || {};
      // Cap free-text search keys so a bot can't bloat the blob unbounded.
      if (metric === "searchNoResults" && !(key in stats[metric]) && Object.keys(stats[metric]).length >= 800) {
        return json({ ok: true, capped: true });
      }
      stats[metric][key] = (stats[metric][key] || 0) + 1;
      stats._lastUpdated = new Date().toISOString();
      await env.BAGS.put("stats", JSON.stringify(stats));
      return json({ ok: true });
    }

    // Admin: read aggregated site-wide insights
    if (request.method === "GET" && path === "/api/insights") {
      if (!isAuthed(request, env)) return json({ error: "unauthorized" }, 401);
      let stats;
      try { stats = JSON.parse(await env.BAGS.get("stats")) || {}; } catch { stats = {}; }
      return json(stats);
    }

    // Admin: reset aggregated insights (clears the shop-wide tally)
    if (request.method === "POST" && path === "/api/insights-reset") {
      if (!isAuthed(request, env)) return json({ error: "unauthorized" }, 401);
      const blocked = await suspendBlock(request, env); if (blocked) return blocked;
      await env.BAGS.put("stats", JSON.stringify({ _lastUpdated: new Date().toISOString() }));
      return json({ ok: true });
    }

    // Daily report config — owner sets their phone + on/off. Stored in its own
    // KV key (NOT "data"), so it's never exposed by the public /api/bags.
    if (path === "/api/report-config") {
      if (!isAuthed(request, env)) return json({ error: "unauthorized" }, 401);
      if (request.method === "GET") {
        let cfg; try { cfg = JSON.parse(await env.BAGS.get("reportcfg")) || {}; } catch { cfg = {}; }
        return json({ phone: cfg.phone || "", enabled: !!cfg.enabled });
      }
      if (request.method === "POST") {
        const blocked = await suspendBlock(request, env); if (blocked) return blocked;
        let body; try { body = await request.json(); } catch { return json({ error: "invalid json" }, 400); }
        const cfg = { phone: String(body.phone || "").trim(), enabled: !!body.enabled };
        await env.BAGS.put("reportcfg", JSON.stringify(cfg));
        return json({ ok: true, ...cfg });
      }
    }

    // Admin/agency: run the IG auto-sync on demand (same code the morning cron runs).
    if (request.method === "POST" && path === "/api/autosync-run") {
      if (!isAuthed(request, env) && !isMaster(request, env)) return json({ error: "unauthorized" }, 401);
      const blocked = await suspendBlock(request, env); if (blocked) return blocked;
      const res = await runIgAutoSync(env);
      return json(res, res.ok ? 200 : 400);
    }

    // Owner-triggered "send a test report right now" (also used to preview copy).
    if (request.method === "POST" && path === "/api/report-test") {
      if (!isAuthed(request, env)) return json({ error: "unauthorized" }, 401);
      const blocked = await suspendBlock(request, env); if (blocked) return blocked;
      const res = await runDailyReport(env, true);
      return json(res, res.ok ? 200 : 400);
    }

    // Admin: replace all data
    if (request.method === "POST" && path === "/api/bulk") {
      if (!isAuthed(request, env)) return json({ error: "unauthorized" }, 401);
      const blocked = await suspendBlock(request, env); if (blocked) return blocked;
      let body;
      try { body = await request.json(); } catch { return json({ error: "invalid json" }, 400); }
      if (!Array.isArray(body.bags)) return json({ error: "bags must be array" }, 400);
      const payload = {
        bags: body.bags,
        settings: body.settings || {},
      };
      if (Array.isArray(body.sets)) payload.sets = body.sets;
      if (Array.isArray(body.clients)) payload.clients = body.clients;
      // Operating expenses (ad spend, packaging, etc.) — admin-only records ledger.
      if (Array.isArray(body.expenses)) payload.expenses = body.expenses;
      // "Asked for" log. An admin tab opened before this key existed saves
      // without it, so keep what is stored rather than wiping it.
      if (Array.isArray(body.demand)) payload.demand = body.demand;
      else {
        try {
          const prev = JSON.parse((await env.BAGS.get("data")) || "{}");
          if (Array.isArray(prev.demand)) payload.demand = prev.demand;
        } catch (_) {}
      }
      await env.BAGS.put("data", JSON.stringify(payload));
      return json({ ok: true, count: body.bags.length, sets: payload.sets?.length || 0 });
    }

    // Admin: upload image
    if (request.method === "POST" && path === "/api/image") {
      if (!isAuthed(request, env)) return json({ error: "unauthorized" }, 401);
      const blocked = await suspendBlock(request, env); if (blocked) return blocked;
      let body;
      try { body = await request.json(); } catch { return json({ error: "invalid json" }, 400); }
      const { base64, ext } = body;
      if (!base64) return json({ error: "base64 required" }, 400);
      const safeExt = (ext || "jpg").toLowerCase().replace(/[^a-z0-9]/g, "");
      const name = `item_${Date.now()}.${safeExt}`;
      const mime = safeExt === "png" ? "image/png" : safeExt === "webp" ? "image/webp" : "image/jpeg";
      await env.BAGS.put(`img:${name}`, base64);
      await env.BAGS.put(`mime:${name}`, mime);
      return json({ path: `/img/${name}`, name });
    }

    // ---- IG quick-add: server-side fetch of an Instagram public post ----
    // Lets the admin paste an IG URL and auto-fill the form (name, image, caption).
    // We can't fetch IG from a browser due to CORS; the Worker is server-side so it can.
    if (request.method === "GET" && path === "/api/ig-fetch") {
      const igUrl = url.searchParams.get("url");
      if (!igUrl) return json({ error: "url required" }, 400);

      // Accept all IG public URL shapes that carry a shortcode:
      //   /p/<code>/         photo posts
      //   /reel/<code>/      single reel
      //   /reels/<code>/     plural — some share sheets emit this
      //   /tv/<code>/        IGTV
      //   /share/reel/<code>/, /share/p/<code>/   share-sheet shortlinks
      const m = igUrl.match(/instagram\.com\/(?:share\/)?(?:p|reel|reels|tv)\/([A-Za-z0-9_-]+)/i);
      if (!m) return json({ error: "not an Instagram post URL" }, 400);
      const code = m[1];

      const headers = {
        "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
        "Accept-Encoding": "gzip, deflate, br",
        "Cache-Control": "max-age=0",
        "Sec-Ch-Ua": '"Chromium";v="124", "Google Chrome";v="124"',
        "Sec-Ch-Ua-Mobile": "?0",
        "Sec-Ch-Ua-Platform": '"macOS"',
        "Sec-Fetch-Dest": "document",
        "Sec-Fetch-Mode": "navigate",
        "Sec-Fetch-Site": "none",
        "Upgrade-Insecure-Requests": "1",
      };

      try {
        let caption = "", imageUrl = "", imageUrls = [];

        // Try the embed page first (designed to be embeddable, more bot-friendly)
        const embedRes = await fetch(`https://www.instagram.com/p/${code}/embed/captioned/`, { headers });
        if (embedRes.ok) {
          const html = await embedRes.text();
          const img = html.match(/<img[^>]+class=["'][^"']*EmbeddedMediaImage[^"']*["'][^>]+src=["']([^"']+)["']/i)
            || html.match(/<meta\s+property=["']og:image["']\s+content=["']([^"']+)["']/i);
          if (img) imageUrl = img[1].replace(/&amp;/g, "&");
          const capDiv = html.match(/<div[^>]+class=["'][^"']*Caption[^"']*["'][^>]*>([\s\S]*?)<\/div>/i);
          if (capDiv) caption = decodeEntities(capDiv[1].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim());
          if (!caption) {
            const desc = html.match(/<meta\s+property=["']og:description["']\s+content=["']([^"']+)["']/i);
            if (desc) caption = decodeEntities(desc[1]);
          }
        }

        // Try the GraphQL-ish JSON endpoint for the full post data (gives all carousel images)
        // This URL works for some public posts — IG has been gradually restricting it.
        try {
          const jsonRes = await fetch(`https://www.instagram.com/p/${code}/?__a=1&__d=dis`, {
            headers: { ...headers, "X-IG-App-ID": "936619743392459" },
          });
          if (jsonRes.ok) {
            const text = await jsonRes.text();
            if (text.trim().startsWith("{")) {
              const data = JSON.parse(text);
              const media = data?.graphql?.shortcode_media || data?.items?.[0] || data?.shortcode_media;
              if (media) {
                // Carousel — sidecar children each have image_versions2 / display_url
                const children = media.edge_sidecar_to_children?.edges?.map(e => e.node) || media.carousel_media || [];
                if (children.length) {
                  imageUrls = children.map(c =>
                    c.display_url
                    || c.image_versions2?.candidates?.[0]?.url
                  ).filter(Boolean);
                }
                // Single-image post — display_url
                if (!imageUrls.length) {
                  const single = media.display_url || media.image_versions2?.candidates?.[0]?.url;
                  if (single) imageUrls = [single];
                }
                // Caption
                if (!caption) {
                  const cap = media.edge_media_to_caption?.edges?.[0]?.node?.text
                    || media.caption?.text;
                  if (cap) caption = cap;
                }
              }
            }
          }
        } catch (_) { /* fall through to whatever we got from embed */ }

        // Final fallback: the public post page OG tags
        if (!imageUrl && !imageUrls.length) {
          const pageRes = await fetch(`https://www.instagram.com/p/${code}/`, { headers });
          if (pageRes.ok) {
            const html = await pageRes.text();
            const img = html.match(/<meta\s+property=["']og:image["']\s+content=["']([^"']+)["']/i);
            const desc = html.match(/<meta\s+property=["']og:description["']\s+content=["']([^"']+)["']/i);
            if (img) imageUrl = img[1].replace(/&amp;/g, "&");
            if (desc && !caption) {
              caption = decodeEntities(desc[1]);
              const m1 = caption.match(/^"(.+)"\s*-\s*@/s);
              if (m1) caption = m1[1];
            }
          }
        }

        // Normalize: prefer the JSON-derived list (full carousel) over the single embed cover
        if (!imageUrls.length && imageUrl) imageUrls = [imageUrl];
        if (!imageUrls.length) return json({ error: "Instagram blocked the request. Paste images manually instead." }, 502);

        return json({
          code,
          imageUrl: imageUrls[0],
          imageUrls,
          caption,
          postUrl: `https://www.instagram.com/p/${code}/`,
          isCarousel: imageUrls.length > 1,
        });
      } catch (err) {
        return json({ error: err.message }, 502);
      }
    }

    // ---- IG image proxy: pipe an IG CDN image through the worker so the admin
    //      can download it without hitting CORS (IG CDN doesn't send ACAO).
    if (request.method === "GET" && path === "/api/ig-proxy") {
      const target = url.searchParams.get("url");
      if (!target) return json({ error: "url required" }, 400);
      try {
        const u = new URL(target);
        if (!/cdninstagram\.com$|fbcdn\.net$/.test(u.hostname)) {
          return json({ error: "host not allowed" }, 400);
        }
        const res = await fetch(target, {
          headers: {
            "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
            "Referer": "https://www.instagram.com/",
          },
        });
        if (!res.ok) return json({ error: `upstream ${res.status}` }, 502);
        return new Response(res.body, {
          headers: {
            "Content-Type": res.headers.get("Content-Type") || "image/jpeg",
            "Cache-Control": "public, max-age=3600",
            "Access-Control-Allow-Origin": "*",
          },
        });
      } catch (err) {
        return json({ error: err.message }, 502);
      }
    }

    // ---- IG feed: server-side profile-feed pull ----
    // GET /api/ig-feed?username=...&user_id=...&count=50&max_id=...
    if (request.method === "GET" && path === "/api/ig-feed") {
      const username = url.searchParams.get("username");
      const count = Math.min(parseInt(url.searchParams.get("count") || "50", 10), 100);
      const maxId = url.searchParams.get("max_id") || "";
      const directUserId = url.searchParams.get("user_id") || "";
      if (!username && !directUserId) return json({ error: "username or user_id required" }, 400);
      try {
        const result = await fetchIgFeed({ username, userId: directUserId, count, maxId }, env);
        return json(result, result.error ? 502 : 200);
      } catch (err) {
        return json({ error: err.message }, 502);
      }
    }

    // One-time Llama vision license acceptance. CF Workers AI requires
    // calling the model with prompt='agree' once to accept the EULA before
    // any further inference works.
    if (request.method === "GET" && path === "/api/ig-accept-license") {
      if (!isAuthed(request, env)) return json({ error: "unauthorized" }, 401);
      try {
        const r = await env.AI.run("@cf/meta/llama-3.2-11b-vision-instruct", { prompt: "agree", max_tokens: 8 });
        return json({ ok: true, response: r });
      } catch (err) {
        return json({ error: err.message }, 502);
      }
    }

    // Debug: classify a single IG shortcode through both vision + text models.
    // GET /api/ig-classify?shortcode=...&caption=... (caption optional, admin auth)
    if (request.method === "GET" && path === "/api/ig-classify") {
      if (!isAuthed(request, env)) return json({ error: "unauthorized" }, 401);
      const sc = url.searchParams.get("shortcode");
      const capOverride = url.searchParams.get("caption");
      const userIdQ = url.searchParams.get("user_id") || "47659611317";
      if (!sc) return json({ error: "shortcode required" }, 400);
      try {
        const feed = await fetchIgFeed({ userId: userIdQ, count: 50 }, env);
        const found = (feed.items || []).find(i => i.shortcode === sc);
        const imageUrl = found?.imageUrl || null;
        const caption = capOverride || found?.caption || "";
        const vision = await classifyPostWithVision(env, caption, imageUrl);
        const text = await classifyPostWithAi(env, caption);
        const heuristic = parseCaptionForBag(caption);
        return json({ shortcode: sc, caption, imageUrl, vision, text_only: text, heuristic });
      } catch (err) {
        return json({ error: err.message }, 502);
      }
    }

    // ---- IG sync: discover new posts (admin preview) ----
    // GET /api/ig-discover?user_id=...&limit=20  (or username=...)
    // Returns up to `limit` posts whose ig_<shortcode> isn't already in the
    // catalog, each with a suggested name/category/stock from the hybrid
    // vision + text + heuristic classifier. No images downloaded yet.
    // How many Instagram checks the owner has left today (admin notice).
    if (request.method === "GET" && path === "/api/ig-checks") {
      if (!isAuthed(request, env)) return json({ error: "unauthorized" }, 401);
      const { used } = await igChecksUsed(env);
      return json({ limit: IG_CHECKS_PER_DAY, used, left: Math.max(0, IG_CHECKS_PER_DAY - used) });
    }

    if (request.method === "GET" && path === "/api/ig-discover") {
      if (!isAuthed(request, env)) return json({ error: "unauthorized" }, 401);
      if (env.APIFY_TOKEN && (await igChecksUsed(env)).used >= IG_CHECKS_PER_DAY) {
        return json({ error: `You have used today's ${IG_CHECKS_PER_DAY} Instagram checks. Try again tomorrow.`, checksLeft: 0, checksPerDay: IG_CHECKS_PER_DAY }, 429);
      }
      const username = url.searchParams.get("username");
      const directUserId = url.searchParams.get("user_id");
      const limit = Math.min(parseInt(url.searchParams.get("limit") || "20", 10), 50);
      const maxId = url.searchParams.get("max_id") || "";
      if (!username && !directUserId) return json({ error: "username or user_id required" }, 400);

      try {
        const existingRaw = await env.BAGS.get("data");
        const existing = existingRaw ? JSON.parse(existingRaw) : { bags: [] };
        const existingIds = new Set((existing.bags || []).map(b => b.id));
        // Hide posts already pulled once (even if since deleted) so the widget
        // shows only genuinely-new posts, never re-surfaces what the owner removed.
        const ledgerRaw = await env.BAGS.get("ig_synced_codes");
        const syncedCodes = new Set(ledgerRaw ? JSON.parse(ledgerRaw) : []);

        // Newest Instagram post this shop has already seen: the later of the newest
        // IG item in the catalog and the newest post the last check returned (KV
        // ig_newest_seen). Only posts after it are fetched, so the owner never pays
        // Apify twice for the same post, including ones she chose not to add.
        const newestIg = [
          ...(existing.bags || []).filter(b => b.instagramUrl || String(b.id || "").startsWith("ig_")).map(b => b.createdAt || ""),
          (await env.BAGS.get("ig_newest_seen")) || "",
        ].sort().pop() || "";
        const newerThan = newestIg && !maxId ? new Date(new Date(newestIg).getTime() + 1000).toISOString() : "";
        const feedData = await fetchIgFeed({ username, userId: directUserId, count: newerThan ? 20 : 50, maxId, newerThan }, env);
        if (!feedData.items) return json({ error: feedData.error || "feed empty" }, 502);
        const newestSeen = feedData.items.map(it => it.takenAt || "").sort().pop();
        if (newestSeen && newestSeen > newestIg) await env.BAGS.put("ig_newest_seen", newestSeen);

        const fresh = feedData.items.filter(it => !existingIds.has(`ig_${it.shortcode}`) && !syncedCodes.has(it.shortcode)).slice(0, limit * 2);
        const classified = await Promise.all(fresh.map(async (it) => {
          const heuristic = looksLikeProduct(it.caption);
          const [vision, text] = await Promise.all([
            classifyPostWithVision(env, it.caption, it.imageUrl),
            classifyPostWithAi(env, it.caption),
          ]);
          const visionOk = vision && !vision._debug;
          const isProduct = heuristic || (visionOk && vision.is_product) || (text && text.is_product);
          if (!isProduct) return null;
          const heuristicSuggestion = parseCaptionForBag(it.caption);

          // Name: text LLM is best at brand shorthand. Strip caption-fragment
          // names like bare "Size" or "Polo" if they slip through.
          const looksLikeFragment = (n) => !n || /^(size|sizes|tn|hh|nb)$/i.test(String(n).trim());
          let name = heuristicSuggestion.name;
          if (text?.is_product && !looksLikeFragment(text.name) && text.name !== "New Item") {
            name = text.name.trim();
          } else if (visionOk && vision.is_product && !looksLikeFragment(vision.name) && vision.name !== "New Item") {
            name = vision.name.trim();
          } else if (visionOk && vision.is_product && vision.name === "New Item") {
            name = "New Item";
          }

          // Category: vision wins (it sees the photo — best at polos vs tshirts
          // vs shirts). Text LLM second. Heuristic last. Coerce through the
          // allowed-categories whitelist so we never publish a phantom filter.
          let category = coerceCategory(heuristicSuggestion.category);
          if (visionOk && vision.is_product && vision.category) {
            const c = coerceCategory(vision.category);
            if (c) category = c;
          } else if (text?.is_product && text.category) {
            const c = coerceCategory(text.category);
            if (c) category = c;
          }
          if (!category) category = "Sneakers"; // safest default for kids shoes if all signals failed

          const gender = coerceGender(visionOk && vision.is_product ? vision.gender : null)
            || coerceGender(text?.is_product ? text.gender : null)
            || guessGenderFromText(`${name} ${it.caption || ""}`, category);

          const reason = visionOk ? vision.reason : (text?.reason || (heuristic ? "matched product heuristic" : ""));
          let classifier = "heuristic";
          if (visionOk && text) classifier = "vision+text";
          else if (visionOk) classifier = "vision";
          else if (text) classifier = "text";

          return {
            ...it,
            suggested: {
              name,
              category,
              gender,
              stock: heuristicSuggestion.stock,
              price: heuristicSuggestion.price,
              description: heuristicSuggestion.description,
            },
            ai_reason: reason,
            classifier,
          };
        }));
        const candidates = classified.filter(Boolean).slice(0, limit);

        return json({
          count: candidates.length,
          scanned: fresh.length,
          items: candidates,
          profile: feedData.profile,
          ai_enabled: !!env.AI,
          more_available: feedData.more_available,
          next_max_id: feedData.next_max_id,
        });
      } catch (err) {
        return json({ error: err.message }, 502);
      }
    }

    // ---- IG sync: commit approved posts ----
    // POST /api/ig-sync (auth) body: { items: [{ shortcode, name, category, stock, description, imageUrls, takenAt }] }
    // Downloads each item's images directly from IG CDN, uploads to KV, and
    // prepends new-stock bag objects to the catalog. Ryker schema:
    //   { id: 'ig_<shortcode>', name, category, description, price: 0,
    //     stock: { sz: qty, ... }, sales: [], image, images?, createdAt,
    //     instagramUrl }
    if (request.method === "POST" && path === "/api/ig-sync") {
      if (!isAuthed(request, env)) return json({ error: "unauthorized" }, 401);
      const blocked = await suspendBlock(request, env); if (blocked) return blocked;
      let body;
      try { body = await request.json(); } catch { return json({ error: "invalid json" }, 400); }
      const items = Array.isArray(body.items) ? body.items : [];
      if (!items.length) return json({ error: "items required" }, 400);

      const existingRaw = await env.BAGS.get("data");
      const data = existingRaw ? JSON.parse(existingRaw) : { bags: [], settings: {} };
      const existingIds = new Set(data.bags.map(b => b.id));
      const existingIgUrls = new Set(data.bags.map(b => b.instagramUrl).filter(Boolean));
      const ledgerRaw = await env.BAGS.get("ig_synced_codes");
      const syncedCodes = new Set(ledgerRaw ? JSON.parse(ledgerRaw) : []);

      const added = [];
      const errors = [];
      const newBags = [];

      for (const it of items) {
        const id = `ig_${it.shortcode}`;
        const igUrl = `https://www.instagram.com/p/${it.shortcode}/`;
        if (existingIds.has(id) || syncedCodes.has(it.shortcode) || existingIgUrls.has(igUrl)) { errors.push({ shortcode: it.shortcode, reason: "already synced" }); continue; }
        const urls = (it.imageUrls || []).slice(0, 4);
        if (!urls.length) { errors.push({ shortcode: it.shortcode, reason: "no images" }); continue; }
        const uploaded = [];
        for (const u of urls) {
          try {
            const r = await fetch(u);
            if (!r.ok) throw new Error(`fetch ${r.status}`);
            const buf = new Uint8Array(await r.arrayBuffer());
            const b64 = arrayToB64(buf);
            const name = `item_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.jpg`;
            await env.BAGS.put(`img:${name}`, b64);
            await env.BAGS.put(`mime:${name}`, "image/jpeg");
            uploaded.push(`${url.origin}/img/${name}`);
          } catch (e) {
            errors.push({ shortcode: it.shortcode, reason: `image fetch: ${e.message}` });
          }
        }
        if (!uploaded.length) continue;

        // Normalise stock — strip any sizes the admin set to 0 or null, default
        // to { "One Size": 1 } if nothing valid came through.
        let stock = {};
        if (it.stock && typeof it.stock === "object") {
          for (const [k, v] of Object.entries(it.stock)) {
            const n = parseInt(v, 10);
            if (!isNaN(n) && n > 0) stock[k] = n;
          }
        }
        if (!Object.keys(stock).length) stock["One Size"] = 1;

        const category = coerceCategory(it.category) || "Sneakers";
        const gender = ["boy", "girl"].includes(String(it.gender || "").toLowerCase()) ? it.gender.toLowerCase() : "unisex";

        const bag = {
          id,
          name: (it.name || "New Item").slice(0, 80),
          category,
          gender,
          description: it.description || "Quality kids' shoes, hand-picked. Photographed exactly as it is. Pick a size below to enquire.",
          price: Number(it.price) > 0 ? Number(it.price) : 0, // owner-confirmed or caption-parsed
          stock,
          sales: [],
          image: uploaded[0],
          createdAt: it.takenAt || new Date().toISOString(),
          instagramUrl: `https://www.instagram.com/p/${it.shortcode}/`,
        };
        if (uploaded.length > 1) bag.images = uploaded;
        newBags.push(bag);
        added.push({ shortcode: it.shortcode, id });
        existingIds.add(id);
      }

      // Newest first — prepend to the catalog
      // Newest post first, whatever order the owner happened to tick them in.
      // Catalog array order is the shop's Featured order, so this is what she sees.
      newBags.sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
      data.bags = newBags.concat(data.bags);
      await env.BAGS.put("data", JSON.stringify(data));
      for (const it of items) syncedCodes.add(it.shortcode);
      await env.BAGS.put("ig_synced_codes", JSON.stringify([...syncedCodes]));
      return json({ ok: true, added: added.length, errors, items: added });
    }

    return json({ error: "not found" }, 404);
  },
};
