// The reader's own searches, run in the browser: the profile-driven sources the
// shared feed leaves out (browser/reader_feed.py drops `profile_driven` specs
// and the watched-author search). The requests, budgets, retries and parsing
// follow the brew's adapters (ingest/pubmed.py, ingest/openalex.py), and the
// results become feed-shaped records (reader_feed._record) that join the
// shared feed as the brew's own pool would: one URL dedupe, the same copy
// groups, title and version peers (dedupe.py).
//
// Nothing here stores or sends anything except the searches themselves: the
// reader's interest phrases (to PubMed and OpenAlex) and watched author names
// (to OpenAlex). The only contact address sent is a source's configured
// `polite_email` (config/sources.yaml, a placeholder), exactly as the brew does.
import { fold } from "./profile.mjs";
import { FEED_MAX_DAYS } from "./digest.mjs";

const DAY = 86400000;
const HOUR = 3600000;
export const FEED_SECTIONS = Object.freeze(["research", "industry", "ai", "regulatory", "world"]);
const FUTURE_SKEW = DAY; // reader_feed.FUTURE_SKEW

// ---- Python text semantics ------------------------------------------------------

// Python's \b, \w and [\W_] are Unicode-aware; JavaScript's are ASCII-only.
const WORD = "[\\p{L}\\p{N}_]";
const BOUNDARY = `(?:(?<=${WORD})(?!${WORD})|(?<!${WORD})(?=${WORD}))`;
const rx = (source, flags = "") => new RegExp(source.replaceAll("\\b", BOUNDARY), `${flags}u`);
const NON_ALNUM = /[^\p{L}\p{N}]+/gu; // [\W_]+
const LETTER_RUNS = /[\p{L}\p{Nl}\p{No}]+/gu; // [^\W\d_]+
const casefold = (s) => fold(String(s));
const isUpper = (w) => w !== w.toLowerCase() && w === w.toUpperCase();
const cpLength = (s) => [...s].length;
const str = (v) => (typeof v === "string" ? v : "");
const isDict = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
// Python truthiness of a decoded JSON value.
const truthy = (v) => (Array.isArray(v) ? v.length > 0 : isDict(v) ? Object.keys(v).length > 0 : Boolean(v));

// Python compares strings by code point.
export function compareStrings(a, b) {
  const x = [...a], y = [...b];
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const d = x[i].codePointAt(0) - y[i].codePointAt(0);
    if (d) return d;
  }
  return x.length - y.length;
}
const compareTuples = (a, b) => {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const d = typeof a[i] === "number" ? a[i] - b[i] : compareStrings(a[i], b[i]);
    if (d) return d;
  }
  return a.length - b.length;
};
const unique = (values) => [...new Set(values)];

// datetime.isoformat() of a UTC instant.
export function pyIso(ms) {
  if (ms == null) return null;
  const iso = new Date(ms).toISOString();
  const millis = iso.slice(20, 23);
  return `${iso.slice(0, 19)}${millis === "000" ? "" : `.${millis}000`}+00:00`;
}
const round6 = (x) => Number(Number(x).toFixed(6));

// urllib.parse.unquote: %XX runs decoded as UTF-8, bad bytes replaced.
const decoder = new TextDecoder("utf-8", { fatal: false });
export function unquote(s) {
  if (!s.includes("%")) return s;
  return s.replace(/(?:%[0-9a-fA-F]{2})+/g, (run) =>
    decoder.decode(Uint8Array.from(run.slice(1).split("%"), (h) => parseInt(h, 16))));
}

const ALWAYS_SAFE = /[A-Za-z0-9_.\-~]/;
function quote(s, safe = "/") {
  let out = "";
  for (const ch of s) {
    if (ch.length === 1 && (ALWAYS_SAFE.test(ch) || safe.includes(ch))) { out += ch; continue; }
    for (const byte of new TextEncoder().encode(ch)) out += `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return out;
}
const quotePlus = (s) => (s.includes(" ") ? quote(s, " ").replaceAll(" ", "+") : quote(s, ""));

const USES_NETLOC = new Set(["", "ftp", "http", "gopher", "nntp", "telnet", "imap", "wais", "file", "mms",
  "https", "shttp", "snews", "prospero", "rtsp", "rtsps", "rtspu", "rsync", "svn", "svn+ssh", "sftp", "nfs",
  "git", "git+ssh", "ws", "wss", "itms-services"]);
const USES_PARAMS = new Set(["", "ftp", "hdl", "prospero", "http", "imap", "https", "shttp", "rtsp", "rtsps",
  "rtspu", "sip", "sips", "mms", "sftp", "tel"]);

// urllib.parse.urlsplit / urlunsplit (Python 3.12), without its IPv6 checks.
export function urlsplit(url) {
  url = url.replace(/^[\x00-\x20]+/, "").replace(/[\t\r\n]/g, "");
  let scheme = "", netloc = "", query = "", fragment = "";
  const colon = url.indexOf(":");
  if (colon > 0 && /^[A-Za-z][A-Za-z0-9+\-.]*$/.test(url.slice(0, colon))) {
    scheme = url.slice(0, colon).toLowerCase();
    url = url.slice(colon + 1);
  }
  if (url.startsWith("//")) {
    let end = url.length;
    for (const c of "/?#") { const j = url.indexOf(c, 2); if (j >= 0 && j < end) end = j; }
    netloc = url.slice(2, end);
    url = url.slice(end);
  }
  const hash = url.indexOf("#");
  if (hash >= 0) { fragment = url.slice(hash + 1); url = url.slice(0, hash); }
  const q = url.indexOf("?");
  if (q >= 0) { query = url.slice(q + 1); url = url.slice(0, q); }
  return { scheme, netloc, path: url, query, fragment };
}

export function hostname(netloc) {
  let host = netloc.slice(netloc.lastIndexOf("@") + 1);
  if (host.startsWith("[")) host = host.slice(1, host.indexOf("]") >= 0 ? host.indexOf("]") : undefined);
  else if (host.includes(":")) host = host.slice(0, host.indexOf(":"));
  return host ? host.toLowerCase() : null;
}

function urlunsplit({ scheme, netloc, path, query, fragment }) {
  let url = path;
  if (netloc) {
    if (url && !url.startsWith("/")) url = `/${url}`;
    url = `//${netloc}${url}`;
  } else if (url.startsWith("//")) url = `//${url}`;
  else if (scheme && USES_NETLOC.has(scheme) && (!url || url.startsWith("/"))) url = `//${url}`;
  if (scheme) url = `${scheme}:${url}`;
  if (query) url += `?${query}`;
  if (fragment) url += `#${fragment}`;
  return url;
}

function urlparse(url) {
  const parts = urlsplit(url);
  let params = "";
  if (USES_PARAMS.has(parts.scheme) && parts.path.includes(";")) {
    const slash = parts.path.lastIndexOf("/");
    const i = parts.path.indexOf(";", slash >= 0 ? slash : 0);
    if (i >= 0) { params = parts.path.slice(i + 1); parts.path = parts.path.slice(0, i); }
  }
  return { ...parts, params };
}
const urlunparse = (p) => urlunsplit({ ...p, path: p.params ? `${p.path};${p.params}` : p.path });

const rstripSlash = (s) => s.replace(/\/+$/, "");
const RSS_TRACKING = new Set(["utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content"]);
const TRACKING = new Set(["fbclid", "gclid", "mc_cid", "mc_eid"]);

// dedupe.canonicalize_url
export function canonicalizeUrl(url) {
  if (!url) return url;
  if (url.includes("#")) url = urlunparse({ ...urlparse(url), fragment: "" });
  const parsed = urlparse(url);
  parsed.netloc = parsed.netloc.toLowerCase();
  if (parsed.query) {
    parsed.query = parsed.query.split("&")
      .filter((kv) => kv && !RSS_TRACKING.has(kv.split("=")[0].toLowerCase())).join("&");
  }
  return rstripSlash(urlunparse(parsed));
}

function parseQsl(query) {
  const out = [];
  for (const part of query.split("&")) {
    if (!part) continue;
    const eq = part.indexOf("=");
    const [name, value] = eq >= 0 ? [part.slice(0, eq), part.slice(eq + 1)] : [part, ""];
    out.push([unquote(name.replaceAll("+", " ")), unquote(value.replaceAll("+", " "))]);
  }
  return out;
}

const normalizedUrls = new Map();
// dedupe._normalized_url
export function normalizedUrl(url) {
  if (normalizedUrls.has(url)) return normalizedUrls.get(url);
  let out;
  const canon = canonicalizeUrl(url);
  if (!canon) out = "";
  else {
    const parsed = urlparse(canon);
    if (!parsed.scheme || !parsed.netloc) out = rstripSlash(canon);
    else {
      const query = parseQsl(parsed.query)
        .filter(([k]) => !k.toLowerCase().startsWith("utm_") && !TRACKING.has(k.toLowerCase()))
        .sort(compareTuples).map(([k, v]) => `${quotePlus(k)}=${quotePlus(v)}`).join("&");
      const path = quote(unquote(parsed.path), "/:@");
      out = rstripSlash(urlunparse({ scheme: parsed.scheme.toLowerCase(),
        netloc: parsed.netloc.toLowerCase().replace(/^www\./, ""), path: rstripSlash(path) || "/",
        params: "", query, fragment: "" }));
    }
  }
  if (normalizedUrls.size > 1 << 15) normalizedUrls.clear();
  normalizedUrls.set(url, out);
  return out;
}

// ---- DOIs and publication labels (publications.py) -------------------------

const DOI_FULL = /^10\.\d{4,9}\/[^\s<>"?#]+$/i;

export function canonicalDoi(raw) { // dedupe._canonical_doi
  if (!raw) return "";
  return raw.trim().replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, "").replace(/^doi:\s*/i, "").toLowerCase();
}

export function normalizeDoi(value) {
  if (typeof value !== "string") return null;
  value = unquote(value.trim());
  if (/^https?:\/\//i.test(value)) {
    const parts = urlsplit(value);
    if (!["doi.org", "dx.doi.org"].includes(hostname(parts.netloc))) return null;
    value = parts.path.replace(/^\/+/, "");
  }
  value = value.replace(/^doi:\s*/i, "").replace(/[.,;]+$/, "");
  const count = (c) => value.split(c).length - 1;
  while (value.endsWith(")") && count(")") > count("(")) value = value.slice(0, -1);
  return DOI_FULL.test(value) ? value.toLowerCase() : null;
}

const ARTICLE_PATH = /^(?:doi\/(?:abs\/|full\/|pdf\/|epdf\/)?|articles?\/|content\/|(?:[\p{L}\p{N}_-]+\/)?(?:abstract|pdf)\/)?(10\.\d{4,9}\/.+)$/iu;

export function articleDoi(value) {
  if (typeof value !== "string") return null;
  const direct = normalizeDoi(value);
  if (direct || !/^https?:\/\//i.test(value)) return direct;
  const parts = urlsplit(value);
  const host = hostname(parts.netloc);
  if (!host) return null;
  const path = unquote(parts.path).replace(/^\/+|\/+$/g, "");
  const article = ARTICLE_PATH.exec(path);
  if (article) return normalizeDoi(article[1]);
  if (host === "nature.com" || host === "www.nature.com") {
    const nature = /^articles\/([a-z0-9]+-[0-9]+-[0-9]+-[\da-z]+)$/i.exec(path);
    if (nature) return normalizeDoi(`10.1038/${nature[1]}`);
  }
  if (host === "journals.plos.org" && /^[\p{L}\p{N}_-]+\/article$/u.test(path)) {
    const ids = parseQsl(parts.query).filter(([k]) => k === "id").map(([, v]) => v).filter(Boolean);
    if (ids.length === 1) return normalizeDoi(ids[0]);
  }
  return null;
}

const extractDoi = (...values) => {
  for (const value of values) { const doi = articleDoi(value); if (doi) return doi; }
  return null;
};

export function openAccessLocation(value) {
  if (!isDict(value) || value.is_oa !== true) return null;
  let url = value.landing_page_url;
  if (typeof url !== "string" || url.length > 8000) return null;
  url = url.trim();
  if (url.includes("\\") || /[\s\x00-\x1f]/u.test(url)) return null;
  const parts = urlsplit(url);
  const host = hostname(parts.netloc);
  const userinfo = parts.netloc.includes("@");
  const port = parts.netloc.slice(parts.netloc.lastIndexOf("@") + 1).replace(/^\[[^\]]*\]/, "").split(":")[1];
  if (!["http", "https"].includes(parts.scheme) || !host || userinfo
      || (port !== undefined && port !== "" && !(/^\d+$/.test(port) && +port <= 65535))) return null;
  const location = { is_oa: true, landing_page_url: url };
  if (["submittedVersion", "acceptedVersion", "publishedVersion"].includes(value.version)) location.version = value.version;
  return location;
}

const LABELS = {
  "news and views": "News & Views", "news & views": "News & Views",
  "research highlight": "Research Highlight", "research highlights": "Research Highlight",
  perspective: "Perspective", review: "Review", "systematic review": "Review",
  "meta-analysis": "Review", "meta analysis": "Review",
  commentary: "Commentary", comment: "Commentary", editorial: "Editorial",
  news: "News", "research article": "Research article", preprint: "Preprint",
  protocol: "Protocol", primer: "Primer", letter: "Letter",
};
const COMMENTARY_LABELS = new Set(["News & Views", "Research Highlight", "Perspective", "Commentary",
  "Editorial", "News", "Review"]);
const RELATION_NAMES = ["is-commentary-on", "is-review-of"];
const squash = (s) => casefold(s).split(/\s+/u).filter(Boolean).join(" ");
const listOf = (v) => (Array.isArray(v) ? v : []);

export function retractionLabel(row) {
  const metadata = row.metadata;
  const raw = metadata.publication_types ?? [];
  const values = Array.isArray(raw) ? raw : [raw];
  const kinds = new Set([...values, metadata.work_type ?? "", metadata.preprint_type ?? ""]
    .filter((v) => typeof v === "string").map(squash));
  if (kinds.has("withdrawn")) return "Withdrawn";
  if (metadata.is_retracted === true || kinds.has("retracted publication")) return "Retracted";
  if (["retraction", "retraction notice", "retraction of publication"].some((k) => kinds.has(k))) return "Retraction notice";
  return null;
}

export function publicationLabel(row) {
  const status = retractionLabel(row);
  if (status) return status;
  const metadata = row.metadata;
  let values = metadata.publication_types ?? [];
  if (typeof values === "string") values = [values];
  if (!Array.isArray(values)) values = [];
  const labels = new Set([...values, metadata.work_type ?? ""].filter((v) => typeof v === "string")
    .map((v) => LABELS[squash(v)]));
  for (const label of ["News & Views", "Research Highlight", "Perspective", "Review", "Commentary", "Editorial",
    "News", "Protocol", "Primer", "Letter", "Research article", "Preprint"]) if (labels.has(label)) return label;
  const host = hostname(urlsplit(str(row.url)).netloc);
  if (["arxiv.org", "www.arxiv.org", "biorxiv.org", "www.biorxiv.org", "medrxiv.org", "www.medrxiv.org"].includes(host)) {
    return "Preprint";
  }
  if (["preprint_type", "preprint_version"].some((k) => String(metadata[k] ?? "").trim())) return "Preprint";
  return "Publication";
}

function relationTargets(metadata, names = RELATION_NAMES) {
  const values = [];
  const relation = metadata.relation;
  if (isDict(relation)) {
    for (const name of names) {
      for (const e of listOf(relation[name])) if (isDict(e) && (e["id-type"] ?? "doi") === "doi") values.push(e.id);
    }
  }
  return values;
}

function companionTargetDois(row) {
  const metadata = row.metadata;
  const values = [metadata.companion_of_doi, ...listOf(metadata.companion_of_dois), ...relationTargets(metadata)];
  return new Set(values.map(normalizeDoi).filter(Boolean));
}

function explicitRelationTargets(metadata, names = RELATION_NAMES) {
  const values = relationTargets(metadata, names);
  for (const e of listOf(metadata.companion_relation_evidence)) {
    if (isDict(e) && names.includes(e.rel)) values.push(e.doi);
  }
  return new Set(values.map(normalizeDoi).filter(Boolean));
}

// A feed record lacks its external id; its own DOI is in its identity.
function identityDois(row) {
  const dois = new Set([row.metadata.doi, row.external_id, row.url].map(articleDoi).filter(Boolean));
  if (row.ownDoi) dois.add(row.ownDoi);
  return dois;
}

export function isCompanion(row) {
  const label = publicationLabel(row);
  const own = identityDois(row);
  const targets = [...companionTargetDois(row)].filter((d) => !own.has(d));
  if (!COMMENTARY_LABELS.has(label) || !targets.length) return false;
  if (label !== "Review") return true;
  const explicit = explicitRelationTargets(row.metadata);
  return targets.some((d) => explicit.has(d));
}

function companionMetadata(row) {
  const own = identityDois(row);
  let targets = [...companionTargetDois(row)].filter((d) => !own.has(d));
  if (!targets.length) return {};
  if (publicationLabel(row) === "Review") {
    const explicit = explicitRelationTargets(row.metadata);
    targets = targets.filter((d) => explicit.has(d));
    if (!targets.length) return {};
  }
  const reviews = explicitRelationTargets(row.metadata, ["is-review-of"]);
  targets.sort(compareStrings);
  return { companion_of_dois: targets, companion_relation_evidence: targets.map((doi) =>
    ({ rel: reviews.has(doi) ? "is-review-of" : "is-commentary-on", doi })) };
}

// ---- Source quality and paper facts (rank/source_quality.py, paper_facts.py) --

const TOP_TIER = ["nature", "science", "cell", "nejm", "the lancet"];
const HIGH_TIER = ["nature biotechnology", "nature methods", "nature medicine", "nature nanotechnology",
  "nature materials", "nature chemistry", "nature physics", "nature photonics", "nature catalysis",
  "nature energy", "nature sustainability", "science translational medicine", "science immunology",
  "science robotics", "cell host and microbe", "cell stem cell", "cell metabolism", "cancer cell", "immunity",
  "neuron", "molecular cell", "pnas", "nucleic acids research", "acs nano", "nano letters",
  "journal of the american chemical society"];
const STRONG_TIER = ["nature communications", "nature reviews drug discovery", "nature reviews chemistry",
  "nature reviews materials", "nature reviews genetics", "nature reviews cancer", "nature reviews microbiology",
  "science advances", "science signaling", "cell reports", "cell chemical biology", "cell systems", "cell genomics",
  "med (cell press)", "chem (cell press)", "jacs", "jacs au", "acs catalysis", "acs central science",
  "acs chemical biology", "chemistry of materials", "chemical science", "chem. soc. rev.",
  "energy and environmental science", "angew. chem. int. ed.", "angewandte chemie",
  "angewandte chemie international edition", "advanced materials", "physical review letters",
  "journal of machine learning research", "advanced functional materials", "advanced science", "small (wiley)"];
const normalizeVenue = (value) => casefold(value).replaceAll("&", " and ").replaceAll(".", "")
  .split(/\s+/u).filter(Boolean).join(" ");
const VENUE_ALIASES = {
  small: "small (wiley)", "small (weinheim an der bergstrasse, germany)": "small (wiley)",
  "advanced materials (deerfield beach, fla)": "advanced materials",
  "advanced science (weinheim, baden-wurttemberg, germany)": "advanced science",
  "advanced science (weinheim, baden-württemberg, germany)": "advanced science",
  "adv sci (weinh)": "advanced science",
  "angewandte chemie (international ed in english)": "angewandte chemie international edition",
  "phys rev lett": "physical review letters", jmlr: "journal of machine learning research",
  "chemical society reviews": "chem soc rev", "proceedings of the national academy of sciences": "pnas",
  "proceedings of the national academy of sciences of the united states of america": "pnas",
  "new england journal of medicine": "nejm", "the new england journal of medicine": "nejm",
};
const VENUE_TIERS = new Map();
for (const [tier, names] of [["top", TOP_TIER], ["high", HIGH_TIER], ["strong", STRONG_TIER]]) {
  for (const name of names) VENUE_TIERS.set(normalizeVenue(name), tier);
}
const HIGH_VOLUME = new Set(["scientific reports", "plos one", "heliyon", "cureus", "peerj", "f1000research",
  "royal society open science", "sage open", "ieee access", "bmj open", "acs omega", "rsc advances",
  "international journal of molecular sciences", "molecules", "sensors", "materials", "applied sciences",
  "sustainability", "nutrients", "cancers", "cells", "biomedicines", "polymers", "nanomaterials", "energies",
  "pharmaceutics", "pharmaceuticals", "journal of clinical medicine", "remote sensing", "electronics",
  "mathematics", "international journal of environmental research and public health", "animals", "plants",
  "foods", "diagnostics", "antioxidants", "microorganisms", "life", "processes", "water", "agronomy", "viruses",
  "biomolecules"]);
const NOT_FRONTIERS = new Set(["frontiers in neuroendocrinology", "frontiers in ecology and the environment"]);

const isHighVolumeJournal = (name) => {
  const title = normalizeVenue(name).replace(/\s*\([^)]*\)$/u, "");
  return HIGH_VOLUME.has(title) || (title.startsWith("frontiers in ") && !NOT_FRONTIERS.has(title));
};
const knownVenueTier = (value) => {
  const normalized = normalizeVenue(value);
  return VENUE_TIERS.get(VENUE_ALIASES[normalized] ?? normalized) ?? null;
};
// source_quality.recognized_research_venue
export const recognizedResearchVenue = (venue) => (venue && knownVenueTier(venue) !== null ? venue : null);

const REPOSITORY_PATTERNS = ["biorxiv", "medrxiv", "arxiv", "openalex", "pubmed"];
const PREPRINT_SERVER_PATTERNS = ["arxiv", "biorxiv", "medrxiv", "chemrxiv", "ssrn", "research square",
  "researchsquare", "preprints.org", "osf preprints", "authorea"];
const CREDIBLE_NEWS_PATTERNS = ["stat news", "endpoints", "fiercebiotech", "genetic engineering",
  "biopharma dive", "bbc", "al jazeera", "mit technology review"];
const HIGH_NOVELTY_TERMS = ["first-in-class", "first in class", "breakthrough", "pivotal phase 3", "phase 3",
  "phase iii", "approved", "approval", "survival benefit", "clinically meaningful", "practice-changing",
  "landmark", "curative", "resolved structure", "de novo", "single-cell atlas", "first demonstration",
  "record efficiency", "unprecedented", "orders of magnitude", "first realization", "long-sought"];
const MODERATE_NOVELTY_TERMS = ["clinical trial", "trial results", "efficacy", "safety", "fda", "ema", "crispr",
  "base editing", "prime editing", "rna therapy", "gene therapy", "drug discovery", "new mechanism", "novel"];
const PROMOTIONAL_TERMS = ["sponsored", "sponsored content", "webinar", "white paper", "whitepaper",
  "partner content", "advertorial", "commercial launch", "product launch", "available now", "showcase", "booth",
  "register now", "pleased to announce", "today announced", "announces the launch", "ai discovery platform"];
const ACCESS_FRICTION_TERMS = ["sign up", "signup", "log in", "login", "subscribe", "subscription required",
  "requires subscription", "member-only", "members only", "membership required", "purchase access"];
const CONTENT_TYPE_TERMS = [
  ["editorial", ["editorial", "opinion", "viewpoint", "perspective", "news and views", "news & views"]],
  ["commentary", ["commentary", "correspondence", "letter to the editor", "research highlight", "research highlights"]],
  ["podcast", ["podcast"]],
  ["review", ["review", "primer", "overview"]],
  ["clinical", ["clinical trial", "trial results", "phase 3", "phase iii", "approval", "approved"]],
  ["method", ["method", "methods", "protocol", "platform", "assay"]],
  ["dataset", ["dataset", "atlas"]],
  ["structure", ["structure", "cryo-em"]],
];
const escapeRx = (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
const anyTerm = (terms) => `(?:${terms.map(escapeRx).join("|")})`;
const GENRE_TITLE_PREFIX = CONTENT_TYPE_TERMS.slice(0, 4).map(([label, terms]) =>
  [label, rx(`^(?:a\\s+)?${anyTerm(terms)}(?:\\s*[:—–-]|\\s+(?:of|on)\\b|\\s*$)`, "i")]);
const TOPIC_WORDS = CONTENT_TYPE_TERMS.slice(4).map(([label, terms]) => [label, rx(`\\b${anyTerm(terms)}\\b`)]);
const METHOD_OR_RESULT_TERMS = ["method", "methods", "protocol", "platform", "screen", "assay", "dataset",
  "atlas", "structure", "cryo-em", "single-cell", "approved", "approval", "efficacy", "survival", "mechanism"];
const SKIP_PATTERNS = [
  rx("^\\s*issue\\s+(?:publication\\s+information|editorial\\s+masthead)\\s*$", "i"),
  rx("^\\s*introducing\\s+our\\s+authors\\s*$", "i"), rx("\\bfront\\s+cover\\b", "i"),
  rx("\\binside\\s+cover\\b", "i"), rx("\\bback\\s+cover\\b", "i"),
  rx("\\bcover\\s+(picture|image|profile|feature|art|story)\\b", "i"),
];
const NON_RESEARCH_TITLE_PATTERNS = [
  "^\\s*author\\s+correction\\b", "^\\s*correction(?:\\s+to\\b|\\s*[:.]|\\s*$)", "^\\s*publisher\\s+correction\\b",
  "^\\s*erratum\\b", "^\\s*retraction(\\s+note)?\\b", "^\\s*addendum\\b", "^\\s*editorial\\b[:.]?",
  "\\bnews\\s*(&|and)\\s*views\\b", "\\bresearch\\s+highlights?\\b", "\\bnews\\s+(feature|in\\s+brief|round[\\s-]?up)\\b",
  "\\bnews\\s+from\\s+around\\s+the\\s+world\\b", "^\\s*in\\s+this\\s+issue\\b",
  "^\\s*(this\\s+(week|month)\\s+in|the\\s+week\\s+in)\\b",
  "^\\s*(technology\\s+feature|toolbox|outlook|the\\s+last\\s+word)\\b", "\\bpodcast\\b", "\\bhow\\s+do\\s+i\\b",
  "\\bfuture[\\s-]?proof\\b", "\\bjob\\s+interviews?\\b", "\\bmentorship\\b", "\\brecipe\\s+for\\s+success\\b",
  "\\bwork[\\s–-]life\\b", "\\ba\\s+day\\s+in\\s+the\\s+life\\b",
  "\\bhow\\s+to\\s+(write|get|land|choose|ace|survive|balance|manage|make|build|network|negotiate)\\b.*"
    + "\\b(job|career|cv|r[eé]sum[eé]|manuscript|paper|research|lab|grant|postdoc|ph\\.?d|supervisor|mentor)\\b",
  "\\b(criminal|smuggling|fraud)\\s+charges\\b", "\\b(political|public)\\s+(uproar|outcry|backlash)\\b",
  "\\bindicted\\b",
].map((source) => rx(source, "i"));
const OPINION_SELF_DESCRIPTION = rx(
  "(?:^|(?<=[.!?])\\s+)(?<description>In\\s+this\\s+opinion\\s+(?:article|piece),\\s+we\\b)", "i");
const OPINION_FULL = rx("^(?:(?:^|(?<=[.!?])\\s+)(?<description>In\\s+this\\s+opinion\\s+(?:article|piece),\\s+we\\b))$", "i");
const QUOTED_PASSAGE = rx(`"[^"]*"|“[^”]*”|‘[^’]*’|(?<!${WORD})'[^']*'(?!${WORD})`, "gs");
const MAGAZINE_DOI = /^10\.1038\/(d\d{5})-/i;
const SPRINGER_ARTICLE_DOI = /^10\.1038\/s\d/i;
const UPLOAD_REPOSITORY_DOI = /^10\.(?:5281\/zenodo|6084\/m9\.figshare)\./i;
const ARXIV_WORD = rx("\\barxiv\\b", "i");
const ARXIV_CS = rx("\\barxiv[\\s:_\\-]*cs[\\s:./\\-]", "i");
const REVIEW_WORD = rx("\\breview\\b");
const NON_RESEARCH_TYPES = new Set(["editorial", "news", "comment", "commentary", "correction", "erratum",
  "published erratum", "retraction", "retracted publication", "retraction of publication", "retraction notice",
  "expression of concern", "news and views", "news & views", "opinion", "research highlight",
  "research highlights", "paratext"]);
const GENRES = new Set([...CONTENT_TYPE_TERMS.slice(0, 4).flatMap(([, terms]) => terms),
  "systematic review", "meta-analysis", "research article", "preprint"]);
const TITLE_BLOCKLIST = rx("^(?:volume\\s+\\d|issue\\s+\\d|editorial\\b|correspondence\\b|erratum\\b|"
  + "in\\s+this\\s+issue|table\\s+of\\s+contents|show\\s+hn:|ask\\s+hn:|sponsored:?|webinar:|save\\s+the\\s+date)", "i");
const JOURNAL_ISSUE_SUFFIX = rx("\\s*\\((?:adv\\.?\\s*mater\\.?|small|angew\\.?\\s*chem\\.?|chem\\.?\\s*sci\\.?|"
  + "jacs|acs\\s*nano|nano\\s*lett\\.?|science|nature)[^)]*\\b\\d{1,3}/\\d{4}\\)$", "i");
const LOW_RESEARCH_PRESTIGE = 0.50;
const clip = (v, lo = 0, hi = 1) => Math.max(lo, Math.min(hi, v));
const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const pushUnique = (list, record) => { if (!list.some((r) => sameJson(r, record))) list.push(record); };

function opinionSentence(abstract) {
  const match = OPINION_SELF_DESCRIPTION.exec(abstract.replace(QUOTED_PASSAGE, " "));
  return match ? match.groups.description : null;
}

const signalCache = new Map();
function textSignals(title, abstract) {
  const cacheKey = `${title}\u0000${abstract}`;
  if (signalCache.has(cacheKey)) return signalCache.get(cacheKey);
  const text = `${title} ${abstract}`.trim();
  const lc = text.toLowerCase();
  const count = (terms) => terms.filter((term) => lc.includes(term)).length;
  const signals = {
    empty: !lc, skipPattern: SKIP_PATTERNS.some((p) => p.test(text)),
    methodOrResult: METHOD_OR_RESULT_TERMS.some((t) => lc.includes(t)), hasDigit: /\p{Nd}/u.test(lc),
    high: count(HIGH_NOVELTY_TERMS), moderate: count(MODERATE_NOVELTY_TERMS),
    topicWord: TOPIC_WORDS.find(([, p]) => p.test(lc))?.[0] ?? null,
    promotional: count(PROMOTIONAL_TERMS), access: count(ACCESS_FRICTION_TERMS),
  };
  if (signalCache.size > 1 << 15) signalCache.clear();
  signalCache.set(cacheKey, signals);
  return signals;
}

const tierPrestige = (tier, section) => {
  if (!tier) return null;
  const t = tier.toLowerCase().trim();
  if (t === "top" || t === "elite") return 0.98;
  if (t === "high" || t === "flagship") return 0.88;
  if (t === "strong" || t === "reputable") return 0.74;
  if (t === "repository" || t === "preprint") return 0.55;
  if (t === "aggregator") return 0.34;
  if (t === "trusted-news") return 0.72;
  if (t === "news") return 0.58;
  if (t === "self-published") return 0.42;
  if (t === "low") return 0.35;
  return section === "research" ? 0.42 : 0.58;
};
const quality = (prestige, tier, impactFloor = null, promoRisk = 0, paywalled = false) =>
  ({ prestige, tier, impactFloor, promoRisk, paywalled });

// The source rules of one configuration: `specs` are the configured sources
// (name, kind, section, category, quality_tier, prestige_score, impact_floor,
// promo_risk, paywalled), as config/sources.yaml lists them.
export function sourceRules(specs = []) {
  const configured = new Map(specs.map((spec) => [String(spec.name).toLowerCase(), spec]));

  const isArxivCs = (source) => {
    if (ARXIV_CS.test(source)) return true;
    const spec = configured.get(source.toLowerCase());
    return Boolean(spec && String(spec.kind || "").trim().toLowerCase() === "arxiv"
      && String(spec.category || "").trim().toLowerCase().startsWith("cs."));
  };

  function byName(sourceLc, sectionLc) {
    if (sectionLc === "research") {
      if (sourceLc.includes("openalex")) return quality(0.34, "aggregator");
      if (isArxivCs(sourceLc)) return quality(0.56, "repository");
      const tier = knownVenueTier(sourceLc);
      if (tier === "top") return quality(0.99, "top", 7.0);
      if (tier === "high") return quality(0.90, "high", 7.0);
      if (tier === "strong") return quality(0.76, "strong", 7.0);
      if ([...REPOSITORY_PATTERNS, ...PREPRINT_SERVER_PATTERNS].some((p) => sourceLc.includes(p))) {
        return quality(0.56, "repository");
      }
      return quality(0.42, "unknown");
    }
    if (CREDIBLE_NEWS_PATTERNS.some((p) => sourceLc.includes(p))) return quality(0.72, "trusted-news");
    if (sourceLc.includes("press release") || sourceLc.includes("company")) return quality(0.42, "self-published", null, 0.35);
    return quality(0.58, "news");
  }

  function sourceQuality(source, section) {
    const sourceLc = source.toLowerCase().trim(), sectionLc = section.toLowerCase().trim();
    const spec = configured.get(sourceLc);
    if (!spec) return byName(sourceLc, sectionLc);
    let prestige = spec.prestige_score ?? null;
    if (prestige === null) prestige = tierPrestige(spec.quality_tier, sectionLc);
    const inferred = byName(sourceLc, sectionLc);
    return quality(clip(prestige ?? inferred.prestige), spec.quality_tier || inferred.tier,
      spec.impact_floor ?? inferred.impactFloor, clip(spec.promo_risk ?? inferred.promoRisk), Boolean(spec.paywalled));
  }

  const section = (row) => str(row.section);
  const displaySource = (row) => str(row.metadata.venue).trim() || str(row.source);
  const qualitySource = (row) => {
    const lc = str(row.source).toLowerCase();
    return section(row).toLowerCase() === "research" && (lc.includes("pubmed") || lc.includes("openalex"))
      ? displaySource(row) : str(row.source);
  };
  const signals = (row) => textSignals(str(row.title), str(row.abstract));
  const rowDoi = (row) => normalizeDoi(row.metadata.doi) || articleDoi(row.url ?? null);
  const repositoryUpload = (row, venueLc) => venueLc.includes("zenodo") || venueLc.includes("figshare")
    || Boolean(rowDoi(row) && UPLOAD_REPOSITORY_DOI.test(rowDoi(row)));

  function provenance(metadata, declared) {
    const raw = metadata.publication_type_evidence ?? [];
    if (!Array.isArray(raw)) return [];
    const out = [];
    const aliases = { "news and views": "news", "news & views": "news" };
    const has = (v) => declared.has(v) || declared.has(aliases[v]);
    for (const record of raw) {
      if (!isDict(record)) continue;
      const { field, value } = record;
      if (field === "abstract_self_description" && typeof value === "string") {
        if (declared.has("opinion") && OPINION_FULL.test(value)) pushUnique(out, { field, value });
        continue;
      }
      if (typeof field === "string" && ["europepmc_pub_type", "crossref_type"].includes(field) && typeof value === "string") {
        const normalized = casefold(value).replaceAll("-", " ").split(/\s+/u).filter(Boolean).join(" ");
        const { source } = record;
        const url = record.url ?? "";
        const trusted = (field === "europepmc_pub_type" && source === "Europe PMC" && typeof url === "string"
          && url.startsWith("https://europepmc.org/article/")) || (field === "crossref_type" && source === "Crossref"
          && typeof url === "string" && url.startsWith("https://api.crossref.org/works/"));
        if (trusted && has(normalized)) pushUnique(out, { field, value, source, url });
        continue;
      }
      if (!["dc_type", "prism_genre", "prism_section"].includes(field) || typeof value !== "string") continue;
      if (has(squash(value))) pushUnique(out, { field, value });
    }
    return out;
  }

  function exclusionMetadata(row) {
    if (section(row).toLowerCase() !== "research") return {};
    const metadata = row.metadata;
    const evidence = {};
    if (metadata.is_retracted === true) evidence.is_retracted = true;
    const declared = [...listOf(metadata.publication_types), metadata.work_type ?? ""];
    let rejected = unique(declared.filter((v) => typeof v === "string").map((v) => casefold(v.trim()))
      .filter((v) => NON_RESEARCH_TYPES.has(v))).sort(compareStrings);
    const description = opinionSentence(str(row.abstract).trim());
    if (description && !rejected.includes("opinion")) rejected = [...rejected, "opinion"].sort(compareStrings);
    const magazine = MAGAZINE_DOI.exec(rowDoi(row) || "");
    const prefix = magazine ? `10.1038/${casefold(magazine[1])}` : null;
    if (prefix && !rejected.includes("news")) rejected = [...rejected, "news"].sort(compareStrings);
    if (rejected.length) {
      evidence.publication_types = rejected;
      const records = provenance(metadata, new Set(rejected));
      if (description) pushUnique(records, { field: "abstract_self_description", value: description });
      if (prefix) pushUnique(records, { field: "doi_prefix", value: prefix });
      if (records.length) evidence.publication_type_evidence = records;
    }
    return evidence;
  }

  function publicationMetadata(row) { // research_publication_metadata
    const evidence = exclusionMetadata(row);
    if (section(row).toLowerCase() !== "research") return evidence;
    const metadata = row.metadata;
    const types = new Set(evidence.publication_types || []);
    for (const value of [...listOf(metadata.publication_types), metadata.work_type ?? ""]) {
      if (typeof value === "string" && GENRES.has(casefold(value.trim()))) types.add(casefold(value.trim()));
    }
    if (types.size) {
      evidence.publication_types = [...types].sort(compareStrings);
      const records = provenance(metadata, types);
      if (records.length) {
        evidence.publication_type_evidence ??= [];
        for (const record of records) pushUnique(evidence.publication_type_evidence, record);
      }
    }
    return evidence;
  }

  function isNonResearch(row) {
    if (section(row).toLowerCase() !== "research") return false;
    if (Object.keys(exclusionMetadata(row)).length) return true;
    if (!str(row.authors).trim() && SPRINGER_ARTICLE_DOI.test(rowDoi(row) || "")) return true;
    const title = str(row.title).trim();
    return Boolean(title) && NON_RESEARCH_TITLE_PATTERNS.some((p) => p.test(title));
  }

  function sourceBucket(row) {
    const source = str(row.source), sourceLc = source.toLowerCase();
    const sectionLc = section(row).toLowerCase();
    if (sectionLc !== "research") return sectionLc || "other";
    const aggregator = sourceLc.includes("openalex") || sourceLc.includes("pubmed");
    let venue = aggregator ? displaySource(row) : "";
    if (venue === source) venue = "";
    const qs = venue || source, qsLc = qs.toLowerCase();
    if (isArxivCs(qsLc)) return "arxiv_cs";
    if (ARXIV_WORD.test(qsLc)) return "arxiv_other";
    if (qsLc.includes("biorxiv") || qsLc.includes("medrxiv")) return "bio_med_preprint";
    if (PREPRINT_SERVER_PATTERNS.some((p) => qsLc.includes(p))) return "preprint_other";
    const kind = String(configured.get(sourceLc)?.kind || "").trim().toLowerCase();
    if (kind === "arxiv") return "arxiv_other";
    if (kind === "biorxiv" || kind === "medrxiv") return "bio_med_preprint";
    if (repositoryUpload(row, qsLc)) return "unknown_journal";
    const metadata = row.metadata;
    if ([...listOf(metadata.publication_types), metadata.work_type ?? ""]
      .some((v) => typeof v === "string" && casefold(v.trim()) === "preprint")) return "preprint_other";
    if (aggregator && !venue) return "unknown_journal";
    const q = sourceQuality(qs, sectionLc);
    if (["top", "high", "strong"].includes(q.tier)) return "published_journal";
    if (q.tier === "repository" || q.tier === "preprint") return "preprint_other";
    if (q.tier === "unknown") return "unknown_journal";
    if (q.prestige < LOW_RESEARCH_PRESTIGE) return "low_impact_journal";
    return "other_research";
  }

  const isPreprint = (row) => ["arxiv_cs", "arxiv_other", "bio_med_preprint", "preprint_other"].includes(sourceBucket(row));
  const isPublished = (row) => sourceBucket(row) === "published_journal";
  const isHighQuality = (row) => section(row).toLowerCase() === "research" && isPublished(row)
    && ["top", "high", "strong"].includes(sourceQuality(qualitySource(row), "research").tier);

  function isUnlisted(row) {
    if (sourceBucket(row) !== "unknown_journal") return false;
    const source = str(row.source), lc = source.toLowerCase();
    let venue = source;
    if (lc.includes("openalex") || lc.includes("pubmed")) {
      venue = displaySource(row);
      if (!venue || venue === source) return false;
    }
    if (isHighVolumeJournal(venue)) return false;
    return !repositoryUpload(row, venue.toLowerCase());
  }

  function diversityKey(row) {
    const source = qualitySource(row);
    const normalized = normalizeVenue(source);
    if (knownVenueTier(source) !== null) {
      if (normalized === "angew chem int ed") return "angewandte chemie international edition";
      return VENUE_ALIASES[normalized] ?? normalized;
    }
    if (source !== str(row.source) && isUnlisted(row)) return normalized;
    return str(row.source).trim().toLowerCase();
  }

  function novelty(row) {
    const s = signals(row);
    if (s.empty) return 0;
    let high = Math.min(0.75, s.high * 0.24);
    if (s.high > 0 && !(s.methodOrResult || s.hasDigit)) high *= 0.5;
    let score = high + Math.min(0.35, s.moderate * 0.08);
    if ((str(row.source).toLowerCase().includes("review") || REVIEW_WORD.test(str(row.title).toLowerCase()))
        && s.high === 0) score -= 0.12;
    return clip(score);
  }

  function promotional(row) {
    const s = signals(row);
    const q = sourceQuality(qualitySource(row), section(row));
    if (s.empty) return clip(q.promoRisk);
    return clip(Math.min(0.75, s.promotional * 0.22) + Math.min(0.35, s.access * 0.14) + q.promoRisk);
  }

  function contentType(row) {
    const metadata = row.metadata;
    const declared = new Set([...listOf(metadata.publication_types), metadata.work_type ?? ""]
      .filter((v) => typeof v === "string").map((v) => casefold(v.trim())));
    if (opinionSentence(str(row.abstract).trim())) return "editorial";
    for (const [label, terms] of CONTENT_TYPE_TERMS.slice(0, 4)) {
      if (terms.some((t) => declared.has(t)) || (label === "commentary" && declared.has("comment"))) return label;
    }
    if (declared.has("systematic review") || declared.has("meta-analysis")) return "review";
    const title = str(row.title).trim();
    if (!["article", "journal article", "research article"].some((t) => declared.has(t))) {
      for (const [label, pattern] of GENRE_TITLE_PREFIX) if (pattern.test(title)) return label;
    }
    return signals(row).topicWord || (section(row).toLowerCase() === "research" ? "research" : "article");
  }

  function shouldSkip(row) {
    if (isCompanion(row)) return true;
    const title = str(row.title).trim();
    if (!title) return true;
    if (section(row).toLowerCase() === "research") {
      const lc = title.toLowerCase();
      if (["issue publication information", "issue editorial masthead", "introducing our authors"].includes(lc)) return true;
      if (signals(row).skipPattern || isNonResearch(row)) return true;
      const commentary = ["editorial", "commentary", "podcast"].includes(contentType(row));
      if (commentary && !(novelty(row) >= 0.24 || signals(row).methodOrResult)) return true;
    }
    return false;
  }

  function venueCredit(row) {
    if (section(row).toLowerCase() !== "research" || sourceBucket(row) !== "published_journal") return 0;
    const q = sourceQuality(qualitySource(row), "research");
    if (!["top", "high", "strong"].includes(q.tier)) return 0;
    return 0.10 * Math.max(q.prestige - LOW_RESEARCH_PRESTIGE, 0);
  }

  function paperFacts(row) {
    const sectionLc = section(row).toLowerCase();
    const q = sourceQuality(qualitySource(row), sectionLc);
    return {
      section: sectionLc, bucket: sectionLc === "research" ? sourceBucket(row) : "",
      prestige: round6(q.prestige), tier: q.tier || "", paywalled: Boolean(q.paywalled),
      novelty: round6(novelty(row)), promo: round6(promotional(row)), label: publicationLabel(row) || "",
      preprint: isPreprint(row), ctype: contentType(row), published_at: pyIso(row.published_at),
      date_known: !["updated", "fetched"].includes(row.metadata.publication_date_source),
      skip: shouldSkip(row), venue_credit: round6(venueCredit(row)), published: isPublished(row),
      high_quality: isHighQuality(row), low_impact: sourceBucket(row) === "low_impact_journal",
      unlisted: isUnlisted(row), source_key: diversityKey(row),
    };
  }

  // pipeline._quality_gate for one row: its audit reason, or null when it passes
  function qualityReason(row) {
    const title = str(row.title).trim(), abstract = str(row.abstract).trim();
    const high = isHighQuality(row);
    const official = ["opportunities", "events"].includes(section(row).toLowerCase());
    if (cpLength(title) < 15 && !high && !official) return "short title";
    if (TITLE_BLOCKLIST.test(title)) return "metadata or low-information title";
    if (shouldSkip(row)) return "low-information commentary or cover item";
    if (section(row).toLowerCase() === "research" && cpLength(abstract) < 30 && !high) {
      return "thin abstract from non-protected source";
    }
    return null;
  }
  const qualityOk = (row) => qualityReason(row) === null;

  // dedupe._candidate_representative_score
  function representativeScore(row) {
    const bonus = { published_journal: 0.24, published_database: 0.14, other_research: 0.08, bio_med_preprint: 0.02,
      arxiv_other: 0.02, preprint_other: 0.02, arxiv_cs: 0.01, aggregator: -0.12 }[sourceBucket(row)] ?? 0;
    const sourceScore = sourceQuality(str(row.source), section(row)).prestige + bonus;
    const url = str(row.url).toLowerCase();
    return sourceScore + Math.min(0.16, cpLength(str(row.abstract).trim()) / 2400)
      + Math.min(0.04, cpLength(str(row.title).trim()) / 2500)
      + (url.includes("doi.org") || url.includes("pubmed") ? 0.04 : 0)
      - (JOURNAL_ISSUE_SUFFIX.test(str(row.title)) ? 0.02 : 0);
  }

  return { sourceQuality, sourceBucket, isPreprint, shouldSkip, paperFacts, qualityOk, qualityReason, representativeScore,
    publicationMetadata, displaySource };
}

// ---- Identity and duplicate copies (dedupe.py) ------------------------------

const ARXIV_ID = /^(?:arxiv:)?((?:\d{4}\.\d{4,5})|(?:[a-z-]+(?:\.[A-Z]{2})?\/\d{7}))(?:v\d+)?$/i;
const DURABLE = ["doi:", "pmid:", "arxiv:", "url:"];
const isDurable = (key) => DURABLE.some((p) => key.startsWith(p));
const normalizedTitleKey = (title) => casefold(title.trim().replace(JOURNAL_ISSUE_SUFFIX, ""))
  .replace(NON_ALNUM, " ").trim();
const eventSuffix = (row) => (["opportunities", "events"].includes(row.section) && row.metadata.record_type === "event"
  && row.metadata.event_start ? `@${row.metadata.event_start}` : "");

function extractPmid(url, externalId, source) {
  const match = /pubmed\.ncbi\.nlm\.nih\.gov\/(\d+)/i.exec(url);
  if (match) return match[1];
  return source.includes("pubmed") && /^\p{Nd}+$/u.test(externalId) ? externalId : null;
}

export function extractArxivId(url, externalId, source) {
  const values = [];
  const parsed = urlparse(unquote(url || ""));
  const host = hostname(parsed.netloc) || "";
  if (host === "arxiv.org" || host.endsWith(".arxiv.org")) {
    const match = /^\/(?:abs|pdf)\/(.+?)(?:\.pdf)?\/?$/.exec(parsed.path);
    if (match) values.push(match[1]);
  }
  if (source.includes("arxiv")) values.push(externalId);
  for (const value of values) {
    const match = ARXIV_ID.exec(unquote(value || "").trim());
    if (match) return match[1].toLowerCase();
  }
  return null;
}

function titleDayKeys(row) {
  const when = row.published_at ?? row.fetched_at;
  if (when == null) return [];
  const normalized = normalizedTitleKey(str(row.title)).replace(/\s+/gu, " ");
  if (cpLength(normalized) < 12) return [];
  const bucket = Math.floor(Math.floor(when / 1000) / 43200);
  return [`title_day:t12h:${bucket}:${normalized}`, `title_day:t12h:${bucket - 1}:${normalized}`];
}

// dedupe.candidate_identity_keys. A feed record carries its durable keys
// (`identity`) instead of its external id; they are reused as they are.
export function identityKeys(row, links = true) {
  const keys = [];
  const md = row.metadata;
  const link = links && typeof md.published_doi === "string" ? extractDoi(md.published_doi) : null;
  if (row.baseKeys) {
    if (row.ownDoi) keys.push(`doi:${row.ownDoi}`);
    if (link && !keys.includes(`doi:${link}`)) keys.push(`doi:${link}`);
    keys.push(...row.baseKeys);
  } else {
    const url = str(row.url), ext = str(row.external_id), source = str(row.source).toLowerCase();
    const doi = extractDoi(md.doi ? String(md.doi) : "", ext, url);
    if (doi) keys.push(`doi:${doi}`);
    if (link && !keys.includes(`doi:${link}`)) keys.push(`doi:${link}`);
    const pmid = extractPmid(url, ext, source);
    if (pmid) keys.push(`pmid:${pmid}`);
    const arxiv = extractArxivId(url, ext, source);
    if (arxiv) keys.push(`arxiv:${arxiv}`);
    const normalized = normalizedUrl(url);
    if (normalized) keys.push(`url:${normalized}${eventSuffix(row)}`);
    if (["opportunities", "events"].includes(row.section)) {
      if (md.record_type === "event") {
        const start = String(md.event_start || ""), name = normalizedTitleKey(str(row.title));
        if (start && name) keys.push(`event:${name}:${start}`);
      } else {
        const official = String(md.official_id || "").trim().toUpperCase();
        if (official) keys.push(`opportunity:${official}`);
      }
    }
  }
  keys.push(...titleDayKeys(row));
  return keys;
}

export const addressKey = (row) => {
  const canon = canonicalizeUrl(str(row.url));
  return canon ? canon + eventSuffix(row) : "";
};

export function versionTitleKey(row) {
  if (casefold(str(row.section)) !== "research") return "";
  const title = normalizedTitleKey(str(row.title));
  return cpLength(title) >= 40 && new Set(title.split(" ")).size >= 6 ? title : "";
}

const AUTHOR_FILLER = new Set(["et", "al", "and", "the", "others", "colleagues", "coworkers", "co", "workers",
  "group", "team", "for", "on", "behalf", "of"]);

function authorList(row) {
  const text = str(row.authors).replace(rx("\\bet\\s+al\\b\\.?", "gi"), "");
  const parts = text.split(text.includes(";") ? /;|\s+(?:and|&)\s+/u : /,|\s+(?:and|&)\s+/u);
  const authors = [];
  for (const part of parts) {
    const words = new Set(), initials = new Set();
    for (const word of part.match(LETTER_RUNS) || []) {
      if (cpLength(word) === 1 || (isUpper(word) && cpLength(word) <= 3)) for (const c of casefold(word)) initials.add(c);
      else if (!AUTHOR_FILLER.has(casefold(word))) words.add(casefold(word));
    }
    if (words.size) authors.push([words, initials]);
    else if (initials.size && authors.length && !text.includes(";")) {
      const last = authors[authors.length - 1];
      authors[authors.length - 1] = [last[0], new Set([...last[1], ...initials])];
    }
  }
  return authors;
}

const first = (word) => [...word][0];
function sameAuthor(a, b) {
  const shared = [...a[0]].filter((w) => b[0].has(w));
  if (!shared.length) return false;
  const rest = (x) => [[...x[0]].filter((w) => !shared.includes(w)), x[1], x[0]];
  const covered = ([words, initials], [, otherInitials, otherWords]) => {
    const letters = new Set([...[...otherWords].filter((w) => !shared.includes(w)).map(first), ...otherInitials]);
    return words.every((w) => otherInitials.has(first(w))) && [...initials].every((c) => letters.has(c));
  };
  const ra = rest(a), rb = rest(b);
  return covered(ra, rb) || covered(rb, ra);
}
const shareAuthor = (left, right) => left.some((a) => right.some((b) => sameAuthor(a, b)));

const ANGEWANDTE = /^10\.1002\/an[gi]e\./;
const angewandteTwins = (a, b) => ANGEWANDTE.test(a) && ANGEWANDTE.test(b)
  && a.replace(ANGEWANDTE, "") === b.replace(ANGEWANDTE, "");
const ownDoiOf = (keys) => keys.find((k) => k.startsWith("doi:"))?.slice(4) ?? "";

function deadlineRecordsDiffer(a, b) {
  const sections = ["opportunities", "events"];
  if (!sections.includes(a.section) || !sections.includes(b.section)) return false;
  return ["official_id", "event_start"].some((field) => {
    const left = String(a.metadata[field] || "").trim().toUpperCase();
    const right = String(b.metadata[field] || "").trim().toUpperCase();
    return left && right && left !== right;
  });
}

function signaturesOf(raw) {
  let parts = raw.includes(";") ? raw.split(";") : raw.split(",");
  if (parts.length === 2 && /^[A-Z.\s]+$/.test(parts[1].trim())) parts = [raw];
  const result = [];
  for (const part of parts) {
    const words = part.match(LETTER_RUNS) || [];
    if (words.length < 2) return [];
    let surname, given;
    if (part.includes(",")) {
      const comma = part.indexOf(",");
      surname = casefold(part.slice(0, comma)).replace(NON_ALNUM, "").replaceAll("_", "");
      given = part.slice(comma + 1).match(LETTER_RUNS) || [];
    } else if (isUpper(words.at(-1)) && cpLength(words.at(-1)) <= 4) {
      surname = casefold(words.slice(0, -1).join(""));
      given = [words.at(-1)];
    } else {
      surname = casefold(words.at(-1));
      given = words.slice(0, -1);
    }
    if (!surname || !given.length) return [];
    const initials = given.map((w) => (isUpper(w) && cpLength(w) <= 4 ? casefold(w) : casefold(first(w)))).join("");
    const firstName = cpLength(given[0]) > 1 && !isUpper(given[0]) ? casefold(given[0]) : "";
    result.push([surname, initials, firstName]);
  }
  return result;
}

const cloneRow = (row) => ({ ...row, metadata: structuredClone(row.metadata) });

export function dedupeRules(rules) {
  const { isPreprint, shouldSkip, representativeScore: rep } = rules;

  function titleCopyEvidence(it, keys, group) {
    const doi = ownDoiOf(keys), authors = authorList(it);
    let evidence = 1;
    for (const other of group) {
      if (deadlineRecordsDiffer(it, other)) return 0;
      const otherDoi = ownDoiOf(identityKeys(other, false));
      const otherAuthors = authorList(other);
      if (authors.length && otherAuthors.length) {
        if (!shareAuthor(authors, otherAuthors)) return 0;
        evidence = 2;
      }
      if (doi && otherDoi && doi !== otherDoi && !angewandteTwins(doi, otherDoi)
          && !(authors.length && otherAuthors.length && sameAuthor(authors[0], otherAuthors[0]))) return 0;
    }
    return evidence;
  }

  function arePublicationVersions(left, right) {
    const title = versionTitleKey(left);
    if (!title || title !== versionTitleKey(right)) return false;
    if (isPreprint(left) === isPreprint(right) || shouldSkip(left) || shouldSkip(right)) return false;
    const authors = [left, right].map((r) => casefold(str(r.authors)).replace(NON_ALNUM, "").replaceAll("_", ""));
    if (!authors[0] || !authors[1] || authors[0] === authors[1]) return true;
    const [a, b] = [left, right].map((r) => signaturesOf(str(r.authors)));
    if (!a.length || !b.length || a.length !== b.length) return false;
    return a.every((x, i) => x[0] === b[i][0] && x[1] === b[i][1] && !(x[2] && b[i][2] && x[2] !== b[i][2]));
  }

  const durableKeys = (row) => new Set(identityKeys(row, false).filter(isDurable));
  const declaredPublished = (row) => (typeof row.metadata.published_doi === "string"
    ? extractDoi(row.metadata.published_doi) : null);
  const rowId = (row) => (typeof row.id === "number" ? row.id : null);

  function versionRelation(left, right) {
    if (left === right || [left, right].some((r) => casefold(str(r.section)) !== "research")) return null;
    const dl = durableKeys(left), dr = durableKeys(right);
    if ([...dl].some((k) => dr.has(k))) return null;
    const pair = [rowId(left), rowId(right)].filter((id) => id !== null).sort((a, b) => a - b);
    let evidence = null;
    for (const [declarer, target] of [[left, right], [right, left]]) {
      const published = declaredPublished(declarer);
      if (published && durableKeys(target).has(`doi:${published}`)) {
        evidence = { relation: "published_doi", field: "metadata.published_doi", value: published,
          declared_by_item_id: rowId(declarer), declared_by_source: str(declarer.source) };
        break;
      }
    }
    if (!evidence) {
      const published = declaredPublished(left);
      if (published && published === declaredPublished(right)) {
        evidence = { relation: "shared_published_doi", field: "metadata.published_doi", value: published };
      }
    }
    if (!evidence && arePublicationVersions(left, right)) {
      evidence = { relation: "same_title_authors", field: "title+authors", value: versionTitleKey(left) };
    }
    if (!evidence || shouldSkip(left) || shouldSkip(right)) return null;
    return { ...evidence, between_item_ids: pair };
  }

  function versionLink(row, evidence = {}) {
    const { relation = "same_identifier", ...rest } = evidence;
    return {
      item_id: rowId(row), label: "", source: str(row.source), venue: rules.displaySource(row),
      doi: extractDoi(row.metadata.doi ? String(row.metadata.doi) : "", str(row.external_id), str(row.url))
        ?? row.ownDoi ?? null,
      url: str(row.url), is_preprint: isPreprint(row), publication_label: publicationLabel(row),
      retraction: retractionLabel(row), relation, evidence: rest,
    };
  }

  function attachVersionLinks(row, links) {
    const metadata = { ...row.metadata };
    const merged = Array.isArray(metadata.publication_versions) ? metadata.publication_versions.filter(isDict) : [];
    const marker = (l) => JSON.stringify([l.item_id ?? null, l.doi ?? null, l.url ?? null]);
    const seen = new Set(merged.map(marker));
    for (const l of links) if (!seen.has(marker(l))) { seen.add(marker(l)); merged.push(l); }
    metadata.publication_versions = merged;
    row.metadata = metadata;
  }

  function mergeRecordCopies(items) {
    const keyToIndex = new Map(), deleted = [], out = [], members = [];
    for (const it of items) {
      const keys = identityKeys(it, false);
      const matchedKeys = new Map();
      for (const k of keys) for (const i of keyToIndex.get(k) || []) {
        if (!deleted[i]) { if (!matchedKeys.has(i)) matchedKeys.set(i, []); matchedKeys.get(i).push(k); }
      }
      let matched = [...matchedKeys].filter(([, shared]) => !shared.every((k) => k.startsWith("title_day:"))).map(([i]) => i);
      if (!matched.length) {
        let best = null;
        for (const i of matchedKeys.keys()) {
          if (isPreprint(it) !== isPreprint(out[i])) continue;
          const match = [titleCopyEvidence(it, keys, members[i]), -i];
          if (match[0] && (!best || match[0] > best[0] || (match[0] === best[0] && match[1] > best[1]))) best = match;
        }
        matched = best ? [-best[1]] : [];
      }
      if (!matched.length) {
        const idx = out.length;
        out.push(it); members.push([it]); deleted.push(false);
        for (const key of keys) { if (!keyToIndex.has(key)) keyToIndex.set(key, []); keyToIndex.get(key).push(idx); }
        continue;
      }
      const idx = matched[0];
      members[idx].push(it);
      for (const extra of matched.slice(1)) {
        if (rep(out[extra]) > rep(out[idx])) out[idx] = out[extra];
        members[idx].push(...members[extra]);
        deleted[extra] = true;
        for (const [k, slots] of keyToIndex) if (slots.includes(extra)) keyToIndex.set(k, unique(slots.map((v) => (v === extra ? idx : v))));
      }
      if (rep(it) > rep(out[idx])) out[idx] = it;
      for (const key of keys) {
        if (!keyToIndex.has(key)) keyToIndex.set(key, []);
        if (!keyToIndex.get(key).includes(idx)) keyToIndex.get(key).push(idx);
      }
    }
    return out.map((item, i) => [item, members[i], deleted[i]]).filter(([, , d]) => !d).map(([item, group]) => [item, group]);
  }

  const abstractChars = (row) => cpLength(str(row.abstract).trim());
  function versionRepresentative(current, incoming) {
    const best = rep(incoming) > rep(current) ? incoming : current;
    const other = best === current ? incoming : current;
    return abstractChars(best) < Math.min(200, abstractChars(other) / 2) ? other : best;
  }

  function mergePublicationVersions(slots) {
    const reps = [], groups = [], versions = [];
    const index = new Map();
    const indexKeys = (members, repRow) => {
      const keys = new Set();
      const title = versionTitleKey(repRow);
      if (title) keys.add(`title:${title}`);
      for (const m of members) {
        for (const k of durableKeys(m)) keys.add(k);
        const published = declaredPublished(m);
        if (published) keys.add(`doi:${published}`);
      }
      return keys;
    };
    const add = (slot, members, repRow) => {
      for (const key of indexKeys(members, repRow)) {
        if (!index.has(key)) index.set(key, []);
        if (!index.get(key).includes(slot)) index.get(key).push(slot);
      }
    };
    for (const [repRow, members] of slots) {
      const candidates = [...new Set([...indexKeys(members, repRow)].flatMap((k) => index.get(k) || []))].sort((a, b) => a - b);
      let match = null;
      for (const slot of candidates) {
        let found = null;
        outer: for (const left of members) for (const right of groups[slot]) {
          found = versionRelation(left, right);
          if (found) break outer;
        }
        if (found) { match = [slot, found]; break; }
      }
      if (!match) {
        add(reps.length, members, repRow);
        reps.push(repRow); groups.push([...members]); versions.push([[repRow, {}]]);
        continue;
      }
      const [slot, evidence] = match;
      if (!Object.keys(versions[slot][0][1]).length) versions[slot][0] = [versions[slot][0][0], evidence];
      versions[slot].push([repRow, evidence]);
      groups[slot].push(...members);
      reps[slot] = versionRepresentative(reps[slot], repRow);
      add(slot, members, repRow);
    }
    reps.forEach((survivor, i) => {
      const links = versions[i].filter(([v]) => v !== survivor).map(([v, e]) => versionLink(v, e));
      if (links.length) attachVersionLinks(survivor, links);
    });
    return reps;
  }

  function preservePreprintLinks(items) {
    const groups = new Map();
    for (const item of items) {
      if (item.section !== "research" || !isPreprint(item)) continue;
      const url = str(item.url), external = str(item.external_id);
      const arxiv = extractArxivId(url, external, str(item.source).toLowerCase());
      const doi = arxiv ? null : (extractDoi(String(item.metadata.doi || ""), external, url) ?? item.ownDoi ?? null);
      const key = arxiv ? `arxiv:${arxiv}` : doi ? `doi:${doi}` : `url:${normalizedUrl(url)}`;
      if (key === "url:") continue;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(item);
    }
    for (const group of groups.values()) {
      const links = new Set(group.filter((it) => typeof it.metadata.published_doi === "string")
        .map((it) => canonicalDoi(it.metadata.published_doi)).filter((l) => /^10\.\d{4,9}\/\S+$/.test(l)));
      if (links.size !== 1) continue;
      const link = [...links][0];
      for (const item of group) if (!item.metadata.published_doi) item.metadata = { ...item.metadata, published_doi: link };
    }
  }

  function preserveExclusions(items) {
    if (!items.some((it) => Object.keys(rules.publicationMetadata(it)).length
      || Object.keys(companionMetadata(it)).length || truthy(it.metadata.best_oa_location))) return;
    const parent = items.map((_, i) => i);
    const find = (i) => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
    const byKey = new Map();
    items.forEach((item, i) => {
      for (const key of identityKeys(item, false)) {
        if (!isDurable(key)) continue;
        if (byKey.has(key)) parent[find(i)] = find(byKey.get(key)); else byKey.set(key, i);
      }
    });
    const shared = new Map();
    items.forEach((item, i) => {
      const companion = companionMetadata(item);
      const evidence = { ...rules.publicationMetadata(item), ...companion };
      const location = openAccessLocation(item.metadata.best_oa_location);
      if (location) evidence.best_oa_location = location;
      if (Object.keys(companion).length && retractionLabel(item) !== null) evidence.is_retracted = true;
      if (isCompanion(item)) {
        evidence.publication_types = [...new Set([...(evidence.publication_types || []), casefold(publicationLabel(item))])]
          .sort(compareStrings);
      }
      if (!Object.keys(evidence).length) return;
      const root = find(i);
      if (!shared.has(root)) shared.set(root, { companion_of_dois: new Set(), companion_relation_evidence: [],
        publication_types: new Set(), publication_type_evidence: [] });
      const s = shared.get(root);
      if ("best_oa_location" in evidence && !("best_oa_location" in s)) s.best_oa_location = evidence.best_oa_location;
      for (const doi of evidence.companion_of_dois || []) s.companion_of_dois.add(doi);
      for (const r of evidence.companion_relation_evidence || []) pushUnique(s.companion_relation_evidence, r);
      if (evidence.is_retracted === true) s.is_retracted = true;
      for (const t of evidence.publication_types || []) s.publication_types.add(t);
      for (const r of evidence.publication_type_evidence || []) pushUnique(s.publication_type_evidence, r);
    });
    items.forEach((item, i) => {
      const s = shared.get(find(i));
      if (!s) return;
      const metadata = { ...item.metadata };
      if ("best_oa_location" in s && !openAccessLocation(metadata.best_oa_location)) metadata.best_oa_location = s.best_oa_location;
      if (s.companion_of_dois.size) {
        metadata.companion_of_dois = [...s.companion_of_dois].sort(compareStrings);
        const prior = Array.isArray(metadata.companion_relation_evidence) ? [...metadata.companion_relation_evidence] : [];
        metadata.companion_relation_evidence = [...prior,
          ...s.companion_relation_evidence.filter((r) => !prior.some((p) => sameJson(p, r)))];
      }
      if (s.is_retracted === true) metadata.is_retracted = true;
      if (s.publication_types.size) {
        const current = listOf(metadata.publication_types).filter((v) => typeof v === "string");
        const known = new Set(current.map((v) => casefold(v.trim())));
        metadata.publication_types = [...current, ...[...s.publication_types].filter((t) => !known.has(t)).sort(compareStrings)];
      }
      if (s.publication_type_evidence.length) {
        const prior = Array.isArray(metadata.publication_type_evidence) ? [...metadata.publication_type_evidence] : [];
        for (const r of s.publication_type_evidence) pushUnique(prior, r);
        metadata.publication_type_evidence = prior;
      }
      item.metadata = metadata;
    });
  }

  // dedupe.dedupe_ranking_candidates
  function dedupeCandidates(items) {
    preservePreprintLinks(items);
    preserveExclusions(items);
    return mergePublicationVersions(mergeRecordCopies(items));
  }

  return { titleCopyEvidence, arePublicationVersions, dedupeCandidates, preservePreprintLinks, preserveExclusions };
}

// ---- Feed-shaped records (browser/reader_feed.py) ---------------------------

// rank/embedding_cache.item_text: the text a paper's vector is made from.
export function itemText(row) {
  const title = str(row.title).trim(), abstract = str(row.abstract).trim();
  return abstract ? `${title}. ${abstract}` : title;
}

async function sha256Hex(text) {
  const digest = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}
// reader_feed.item_key: stable across builds, from the source and its own id.
export const itemKey = async (source, externalId) => (await sha256Hex(`${source}\n${externalId}`)).slice(0, 20);

const preprintVersion = (metadata) => (/^\d+$/.test(String(metadata.preprint_version || ""))
  ? Number(metadata.preprint_version) : 0);
const stripLinks = (metadata) => {
  const copy = structuredClone(metadata || {});
  delete copy.publication_versions;
  return copy;
};
const SECTION_SET = new Set(FEED_SECTIONS);

function makeRecord(rules, row, deduped, base) {
  return {
    ...base,
    key: row.key, seq: row.id, section: str(row.section), source: str(row.source), title: str(row.title),
    abstract: str(row.abstract), authors: str(row.authors), url: str(row.url), published_at: pyIso(row.published_at),
    first_seen: base.first_seen, window_date: base.window_date, metadata: structuredClone(deduped.metadata),
    facts: rules.paperFacts(deduped), bucket: rules.sourceBucket(deduped), quality_ok: rules.qualityOk(deduped),
    quality_reason: rules.qualityReason(deduped),
    identity: identityKeys(row).filter((k) => !k.startsWith("title_day:")),
    rep_score: round6(rules.representativeScore(deduped)), vector: base.vector ?? null,
  };
}

// Search results as the brew stores them: one row per source and id, in the
// fetch order, inside the feed's window. Each record's `seq` places it among the
// feed's rows as the brew's row id would: after the rows of every source
// configured before its own (`seq_after` of its spec).
// Funding and event rows (funding-sources.mjs) date from this fetch, as the
// feed's do (reader_feed.window_date); recordFields(item) adds the feed's
// per-item fields (call, source_regions, spec).
const DEADLINE_SET = new Set(["opportunities", "events"]);
export async function personalRecords(items, { now, specs = [], embedPassages, seqAfter = 1e9, recordFields = null }) {
  const rules = sourceRules(specs);
  const after = new Map(specs.map((spec) => [spec.name, spec.seq_after ?? seqAfter]));
  const seen = new Set();
  const rows = [];
  for (const item of items) {
    const id = `${item.source}\n${item.external_id}`;
    if (seen.has(id) && !preprintVersion(item.metadata || {})) continue;
    seen.add(id);
    const deadline = DEADLINE_SET.has(item.section);
    const when = deadline ? now : item.published_at ?? now;
    if (!deadline && (!SECTION_SET.has(item.section) || when < now - FEED_MAX_DAYS * DAY
        || (item.published_at != null && item.published_at > now + FUTURE_SKEW))) continue;
    rows.push({ ...item, abstract: Array.from(str(item.abstract)).slice(0, 16000).join(""),
      metadata: structuredClone(item.metadata || {}), fetched_at: now, window: when,
      after: after.get(item.spec) ?? seqAfter });
  }
  const clusters = new Map();
  for (const row of rows) clusters.set(row.after, (clusters.get(row.after) || 0) + 1);
  const used = new Map();
  for (const row of rows) {
    const k = (used.get(row.after) || 0) + 1;
    used.set(row.after, k);
    row.id = row.after + k / (clusters.get(row.after) + 1);
    row.key = await itemKey(row.source, row.external_id);
  }
  const vectors = rows.length ? await embedPassages(rows.map(itemText), rows) : [];
  const copies = rows.map(cloneRow);
  const d = dedupeRules(rules);
  d.preservePreprintLinks(copies);
  d.preserveExclusions(copies);
  return rows.map((row, i) => makeRecord(rules, row, copies[i], {
    ...(recordFields ? recordFields(row) : {}),
    external_id: row.external_id, first_seen: pyIso(now), window_date: pyIso(row.window), vector: vectors[i] ?? null,
  }));
}

function feedRow(record) {
  const metadata = stripLinks(record.metadata);
  const link = typeof metadata.published_doi === "string" ? extractDoi(metadata.published_doi) : null;
  const identity = record.identity || [];
  let ownDoi = null;
  if (identity[0]?.startsWith("doi:")) {
    const candidate = identity[0].slice(4);
    if (candidate !== link || extractDoi(String(metadata.doi || ""), str(record.url)) === link) ownDoi = candidate;
  }
  const baseKeys = identity.filter((k) => !(k.startsWith("doi:") && (k === `doi:${ownDoi}` || k === `doi:${link}`)));
  return { key: record.key, id: record.seq, source: record.source, section: record.section, title: record.title,
    abstract: record.abstract, authors: record.authors, url: record.url,
    published_at: record.published_at ? Date.parse(record.published_at) : null,
    fetched_at: Date.parse(record.first_seen), window: Date.parse(record.window_date),
    metadata, baseKeys, ownDoi, record, personal: false };
}

const personalRow = (record) => ({ key: record.key, id: record.seq, source: record.source, section: record.section,
  title: record.title, abstract: record.abstract, authors: record.authors, url: record.url,
  external_id: record.external_id, published_at: record.published_at ? Date.parse(record.published_at) : null,
  fetched_at: Date.parse(record.first_seen), window: Date.parse(record.window_date),
  metadata: stripLinks(record.metadata), record, personal: true });

function components(rows, keys) {
  const parent = rows.map((_, i) => i);
  const find = (i) => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
  const owner = new Map();
  rows.forEach((row, i) => {
    const all = [...keys[i]];
    const title = versionTitleKey(row);
    if (title) all.push(`version_title:${title}`);
    for (const key of all) {
      if (owner.has(key)) parent[find(i)] = find(owner.get(key)); else owner.set(key, i);
    }
  });
  const groups = new Map();
  rows.forEach((_, i) => { const root = find(i); if (!groups.has(root)) groups.set(root, []); groups.get(root).push(i); });
  return [...groups.values()];
}

const LINK_FIELDS = ["source", "venue", "doi", "url", "is_preprint", "publication_label", "retraction", "relation"];
const readerLink = (link, keyById) => ({ key: keyById.get(link.item_id) ?? null,
  ...Object.fromEntries(LINK_FIELDS.map((field) => [field, link[field] ?? null])) });

// The reader's search results joined to the shared feed as one brew pool: the
// copies dedupe joins (shared DOI/PMID/arXiv ID/address or a same-day title,
// and preprint/journal versions), which copy each window keeps, the address
// copies a brew stores once, and title and version peers. Feed records that
// gain a copy are rebuilt from the copy dedupe keeps; the rest are unchanged.
// `feed.source_specs` (or `specs`) are the configured sources; the optional
// `feed.companion_keys` list durable keys of linked commentaries.
export function mergePersonal(feed, personal, { specs = feed.source_specs || [] } = {}) {
  const rules = sourceRules(specs);
  const d = dedupeRules(rules);
  const feedKeys = new Set(feed.items.map((item) => item.key));
  const feedRows = feed.items.map(feedRow);
  const personalRows = [];
  for (const record of personal) {
    if (feedKeys.has(record.key)) continue; // the feed's copy is this very row
    feedKeys.add(record.key);
    personalRows.push(personalRow(record));
  }
  if (!personalRows.length) return feed;

  // dedupe_by_url shares explicit publication evidence across every copy fetched.
  const before = feedRows.map((row) => JSON.stringify(row.metadata));
  const fetched = [...feedRows, ...personalRows].sort((a, b) => a.id - b.id);
  d.preservePreprintLinks(fetched);
  d.preserveExclusions(fetched);
  const dirty = new Set(feedRows.filter((row, i) => JSON.stringify(row.metadata) !== before[i]));

  // store.exclude_publication_companions, then recent_items() order.
  const companionKeys = new Set(feed.companion_keys || []);
  const kept = personalRows.filter((row) => !isCompanion(row)
    && !identityKeys(row).some((k) => isDurable(k) && companionKeys.has(k)));
  const timeOf = (row) => row.published_at ?? row.window;
  const rows = [...feedRows, ...kept].sort((a, b) => timeOf(b) - timeOf(a) || a.id - b.id);
  const keys = rows.map((row) => identityKeys(row));

  const groups = { ...(feed.groups || {}) };
  const keyById = new Map(rows.map((row) => [row.id, row.key]));
  let next = 0;
  const groupName = () => { while (`p${next}` in groups) next += 1; return `p${next}`; };
  const records = rows.map((row) => (row.personal ? null : { ...row.record }));
  // A component is rebuilt when it holds a search result or a feed row whose
  // evidence changed, and so is every feed group it touches.
  const parts = components(rows, keys);
  const touched = new Set();
  for (const members of parts) {
    if (members.some((i) => rows[i].personal || dirty.has(rows[i]))) {
      for (const i of members) if (records[i]?.group) touched.add(records[i].group);
    }
  }
  for (const members of parts) {
    if (!members.some((i) => rows[i].personal || dirty.has(rows[i]) || touched.has(records[i]?.group))) continue;
    for (const i of members) if (records[i]?.group) delete groups[records[i].group];
    const thresholds = [...new Set(members.map((i) => rows[i].window))].sort((a, b) => b - a);
    const survivors = thresholds.map((threshold) => {
      const subset = members.filter((i) => rows[i].window >= threshold);
      const copies = subset.map((i) => cloneRow(rows[i]));
      const origin = new Map(copies.map((copy, j) => [copy, subset[j]]));
      return [threshold, d.dedupeCandidates(copies).map((copy) => [origin.get(copy), copy])];
    });
    const full = new Map(survivors.at(-1)[1]);
    const anyKept = new Map(survivors.flatMap(([, kept]) => kept));
    for (const i of members) {
      const row = rows[i];
      const deduped = full.get(i) ?? anyKept.get(i) ?? row;
      const base = { ...row.record };
      delete base.group;
      records[i] = makeRecord(rules, row, deduped, base);
    }
    if (members.length > 1) {
      const name = groupName();
      for (const i of members) records[i].group = name;
      groups[name] = {
        members: members.map((i) => [records[i].key, records[i].window_date]),
        survivors: survivors.map(([threshold, kept]) => {
          const entry = [pyIso(threshold), kept.map(([i]) => records[i].key)];
          // reader_feed._reader_links: each kept copy's version links in this window.
          const links = {};
          for (const [i, copy] of kept) {
            const found = Array.isArray(copy.metadata?.publication_versions)
              ? copy.metadata.publication_versions.filter(isDict) : [];
            if (found.length) links[records[i].key] = found.map((link) => readerLink(link, keyById));
          }
          if (Object.keys(links).length) entry.push(links);
          return entry;
        }),
      };
    }
  }

  // Same-day title copies and preprint/journal versions (reader_feed._peers),
  // for every pair that includes a search result.
  const byTitle = new Map(), byVersion = new Map();
  rows.forEach((row, i) => {
    for (const key of keys[i]) if (key.startsWith("title_day:")) {
      if (!byTitle.has(key)) byTitle.set(key, []);
      byTitle.get(key).push(i);
    }
    const name = versionTitleKey(row);
    if (name) { if (!byVersion.has(name)) byVersion.set(name, []); byVersion.get(name).push(i); }
  });
  const titlePeers = rows.map(() => new Set()), versionPeers = rows.map(() => new Set());
  rows.forEach((row, i) => {
    for (const key of keys[i]) for (const other of byTitle.get(key) || []) {
      if (other !== i && (row.personal || rows[other].personal)
          && d.titleCopyEvidence(row, keys[i], [rows[other]])) titlePeers[i].add(other);
    }
  });
  for (const members of byVersion.values()) for (const i of members) for (const other of members) {
    if (other !== i && (rows[i].personal || rows[other].personal)
        && d.arePublicationVersions(rows[i], rows[other])) versionPeers[i].add(other);
  }
  const addresses = rows.map(addressKey);
  const counts = new Map(), personalAddresses = new Set();
  addresses.forEach((a, i) => {
    if (!a) return;
    counts.set(a, (counts.get(a) || 0) + 1);
    if (rows[i].personal) personalAddresses.add(a);
  });
  records.forEach((record, i) => {
    const address = addresses[i];
    if (address && counts.get(address) > 1 && (rows[i].personal || personalAddresses.has(address))) record.address = address;
    for (const [field, peers] of [["title_peers", titlePeers], ["version_peers", versionPeers]]) {
      const keysOf = new Set([...(record[field] || []), ...[...peers[i]].map((j) => records[j].key)]);
      if (keysOf.size) record[field] = [...keysOf].sort(compareStrings);
    }
  });
  return { ...feed, items: records, groups };
}

// ---- Profile search terms (ingest/_terms.py) -----------------------------------

export function profileSearchTermGroups(profile, maxTerms = 32, { canonicalOrder = false, includeAliases = true } = {}) {
  const canonical = profile.canonical_facets || {};
  const keywords = [...(profile.keywords || [])];
  const extras = [];
  for (const [label, spec] of Object.entries(canonical)) {
    if (!keywords.some((term) => casefold(String(term)) === casefold(label))) keywords.push(label);
    extras.push(...((spec || {}).aliases || []).slice(0, 3));
  }
  const seen = new Set();
  const groups = [[...keywords, ...(includeAliases ? extras : [])], profile.context_keywords || []].map((raw) => {
    const terms = raw.map((kw) => String(kw).trim());
    if (canonicalOrder) terms.sort((a, b) => compareStrings(casefold(a), casefold(b)) || compareStrings(a, b));
    const distinct = [];
    for (const term of terms) {
      if (term && !seen.has(casefold(term))) { seen.add(casefold(term)); distinct.push(term); }
    }
    return distinct;
  });
  const [core, context] = groups;
  return [core, context.slice(0, Math.max(0, maxTerms - core.length))];
}

export function watchedAuthorNames(profile, maxAuthors = 25) {
  return (profile.authors_of_interest || []).map((a) => String(a).trim()).filter(Boolean).slice(0, maxAuthors);
}

// ---- Requests: the brew's retry rule (tenacity in ingest/_retry.py) ------------

// Up to three attempts; a timeout, network error, 408, 429 or 5xx waits 2 s and
// tries again, any other refusal fails at once.
const RETRY_ATTEMPTS = 3;
const retryWaitMs = (attempt) => Math.min(10, Math.max(2, 2 ** (attempt - 1))) * 1000;
const query = (params) => new URLSearchParams(Object.entries(params)).toString();
const floorDiv = (a, b) => Math.floor(a / b);

function failure(message, fetchedCount = 0) {
  const error = new Error(message);
  error.fetchedCount = fetchedCount;
  return error;
}

async function httpText(ctx, url, headers) {
  const openAlex = url.startsWith("https://api.openalex.org/");
  const key = openAlex && ctx.openAlex.key;
  if (openAlex && ctx.openAlex.invalid) throw new Error("OpenAlex rejected the API key");
  if (openAlex && ctx.openAlex.blocked) throw new Error("OpenAlex rate limit (429)");
  let status, text, retryAfter;
  try {
    const signal = ctx.timeoutMs && globalThis.AbortSignal?.timeout ? AbortSignal.timeout(ctx.timeoutMs) : undefined;
    const response = await ctx.fetch(url, key
      ? { headers: { ...headers, Authorization: `Bearer ${key}` }, signal, redirect: "error" }
      : { headers, signal });
    status = response.status;
    if (key && (status === 401 || status === 403)) ctx.openAlex.invalid = true;
    if (openAlex && status === 429) retryAfter = response.headers?.get("Retry-After");
    text = await response.text();
  } catch (error) {
    const transport = new Error(key ? "OpenAlex request failed" : `${error?.name || "Error"}: ${error?.message || error}`);
    transport.transient = true;
    throw transport;
  }
  if (!(status >= 200 && status < 300)) {
    const refused = new Error(`HTTPStatusError: ${status} for ${url}`);
    refused.transient = status === 408 || status === 429 || (status >= 500 && status < 600);
    if (retryAfter) {
      const delay = /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - Date.now();
      if (delay > 0) refused.retryAfter = delay;
    }
    throw refused;
  }
  return text;
}

async function withRetry(ctx, attempt) {
  for (let n = 1; ; n++) {
    try {
      return await attempt();
    } catch (error) {
      if (!error?.transient) throw error;
      const delay = error.retryAfter ?? retryWaitMs(n);
      if (error.retryAfter) {
        // Topics and watched authors share a quota. Never send a second
        // search during a cooldown too long to wait out in this Brew.
        if (n >= RETRY_ATTEMPTS || delay > ctx.openAlex.remaining) {
          ctx.openAlex.blocked = true;
          throw error;
        }
        ctx.openAlex.remaining -= delay;
        ctx.onRateLimit?.(delay);
      }
      if (n >= RETRY_ATTEMPTS) throw new Error(`RetryError: ${error.message}`);
      await ctx.sleep(delay);
    }
  }
}

const getJson = (ctx, url, params, headers) =>
  withRetry(ctx, async () => JSON.parse(await httpText(ctx, `${url}?${query(params)}`, headers)));

const utcDay = (ms) => new Date(ms).toISOString().slice(0, 10);
const addDays = (day, n) => utcDay(Date.parse(`${day}T00:00:00Z`) + n * DAY);

// ---- A small XML reader for PubMed's efetch (well-formed XML only) ---------------

const XML_ENTITIES = { lt: "<", gt: ">", amp: "&", quot: "\"", apos: "'" };
const decodeXml = (text) => text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[A-Za-z][\w.-]*);/g, (_, name) => {
  if (name[0] === "#") return String.fromCodePoint(name[1] === "x" ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10));
  if (!(name in XML_ENTITIES)) throw new Error(`undefined entity &${name};`);
  return XML_ENTITIES[name];
});

export function parseXml(source) {
  const text = source.replace(/\r\n?/g, "\n");
  const root = { tag: null, attrs: {}, content: [] };
  const stack = [root];
  let i = 0;
  while (i < text.length) {
    const lt = text.indexOf("<", i);
    const chunk = text.slice(i, lt < 0 ? text.length : lt);
    if (chunk) {
      if (chunk.includes("&") || stack.length > 1) stack.at(-1).content.push(decodeXml(chunk));
      else if (chunk.trim()) throw new Error("text outside the root element");
    }
    if (lt < 0) break;
    if (text.startsWith("<?", lt)) { i = text.indexOf("?>", lt) + 2; if (i < 2) throw new Error("bad PI"); continue; }
    if (text.startsWith("<!--", lt)) { i = text.indexOf("-->", lt) + 3; if (i < 3) throw new Error("bad comment"); continue; }
    if (text.startsWith("<![CDATA[", lt)) {
      const end = text.indexOf("]]>", lt);
      if (end < 0 || stack.length < 2) throw new Error("bad CDATA");
      stack.at(-1).content.push(text.slice(lt + 9, end));
      i = end + 3;
      continue;
    }
    if (text.startsWith("<!DOCTYPE", lt)) {
      const end = text.indexOf(">", lt);
      if (end < 0 || text.slice(lt, end).includes("[")) throw new Error("DTD subsets are not read");
      i = end + 1;
      continue;
    }
    const close = /^<\/([^\s>]+)\s*>/.exec(text.slice(lt, lt + 300));
    if (close) {
      const open = stack.pop();
      if (!open || open.tag !== close[1] || !stack.length) throw new Error("mismatched tag");
      i = lt + close[0].length;
      continue;
    }
    const tag = /^<([A-Za-z_:][\w:.-]*)((?:\s+[A-Za-z_:][\w:.-]*\s*=\s*(?:"[^"<]*"|'[^'<]*'))*)\s*(\/?)>/.exec(text.slice(lt));
    if (!tag) throw new Error("malformed tag");
    const attrs = {};
    for (const [, name, dq, sq] of tag[2].matchAll(/([A-Za-z_:][\w:.-]*)\s*=\s*(?:"([^"<]*)"|'([^'<]*)')/g)) {
      attrs[name] = decodeXml(dq ?? sq).replace(/[\n\t]/g, " ");
    }
    const element = { tag: tag[1], attrs, content: [] };
    if (stack.length === 1 && root.content.some((c) => typeof c !== "string")) throw new Error("two root elements");
    stack.at(-1).content.push(element);
    if (!tag[3]) stack.push(element);
    i = lt + tag[0].length;
  }
  if (stack.length !== 1) throw new Error("unclosed element");
  const top = root.content.find((c) => typeof c !== "string");
  if (!top) throw new Error("no element found");
  return top;
}

const elements = (el) => el.content.filter((c) => typeof c !== "string");
const children = (el, tag) => elements(el).filter((c) => c.tag === tag);
function* descendants(el) {
  for (const c of elements(el)) { yield c; yield* descendants(c); }
}
const allDescendants = (el, tag) => [...descendants(el)].filter((c) => c.tag === tag);
const leadText = (el) => (typeof el.content[0] === "string" ? el.content[0] : "");
const allText = (el) => el.content.map((c) => (typeof c === "string" ? c : allText(c))).join("");
const childPath = (el, tags) => tags.reduce((found, tag) => found.flatMap((e) => children(e, tag)), [el]);
const findText = (el, tag) => { const c = children(el, tag)[0]; return c ? leadText(c) : null; };

// ---- PubMed (ingest/pubmed.py) ---------------------------------------------------

const PUBMED = "https://eutils.ncbi.nlm.nih.gov/entrez/eutils";
const PUBMED_HEADERS = Object.freeze({ "User-Agent": "dailydigest/0.1" });
const PUBMED_SLEEP_MS = 340; // NCBI allows three requests a second without a key
const PUBMED_RETMAX = 200, PUBMED_MAX_ITEMS = 100, PUBMED_MIN_PRECISE = 3;
const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const INTEGER = /^\s*[+-]?\d+\s*$/;

function pubmedDate(art, now) {
  const today = Date.parse(`${utcDay(now)}T00:00:00Z`);
  const history = childPath(art, ["PubmedData", "History", "PubMedPubDate"]);
  const status = (value) => history.filter((e) => e.attrs.PubStatus === value);
  const candidates = [
    ...childPath(art, ["MedlineCitation", "Article", "ArticleDate"]).filter((e) => e.attrs.DateType === "Electronic"),
    ...status("epublish"), ...status("aheadofprint"),
    ...childPath(art, ["MedlineCitation", "Article", "Journal", "JournalIssue", "PubDate"]), ...status("ppublish"),
  ];
  for (const element of candidates) {
    const [year, month, day] = ["Year", "Month", "Day"].map((f) => findText(element, f) || "");
    if (!year || !month || !day) continue;
    const m = /^\p{Nd}+$/u.test(month) ? Number(month) : MONTHS[month.toLowerCase().slice(0, 3)];
    if (!m || !INTEGER.test(year) || !INTEGER.test(day)) continue;
    const y = Number(year), d = Number(day);
    const value = Date.UTC(y, m - 1, d, 12);
    const check = new Date(value);
    if (y < 1 || y > 9999 || check.getUTCFullYear() !== y || check.getUTCMonth() !== m - 1 || check.getUTCDate() !== d) continue;
    if (value - 12 * HOUR <= today) return value;
  }
  return null;
}

function pubmedArticle(art, spec, now) {
  const pmidEl = allDescendants(art, "PMID")[0];
  const pmid = pmidEl ? leadText(pmidEl).trim() : "";
  if (!pmid) return null;
  const titleEl = allDescendants(art, "ArticleTitle")[0];
  const title = titleEl ? allText(titleEl).trim() : "";
  if (!title) return null;
  const abstractParts = [];
  for (const abstract of allDescendants(art, "Abstract")) for (const ab of children(abstract, "AbstractText")) {
    const text = allText(ab).trim();
    if (!text) continue;
    const label = ab.attrs.Label;
    abstractParts.push(label ? `${label}: ${text}` : text);
  }
  const authors = [];
  for (const au of allDescendants(art, "Author")) {
    const name = (findText(au, "CollectiveName") || "") || `${findText(au, "LastName") || ""} ${findText(au, "Initials") || ""}`.trim();
    if (name) authors.push(name);
  }
  const journal = allDescendants(art, "Journal").flatMap((j) => children(j, "Title"))[0];
  const venue = (journal ? leadText(journal) : "").trim();
  const types = unique(childPath(art, ["MedlineCitation", "Article", "PublicationTypeList", "PublicationType"])
    .map((e) => allText(e).trim()).filter(Boolean));
  const relations = new Set(childPath(art, ["MedlineCitation", "CommentsCorrectionsList", "CommentsCorrections"])
    .map((e) => e.attrs.RefType));
  if (relations.has("RetractionOf") && !types.includes("Retraction of Publication")) types.push("Retraction of Publication");
  const metadata = {};
  if (venue) metadata.venue = venue;
  let doi = "";
  for (const id of childPath(art, ["PubmedData", "ArticleIdList", "ArticleId"])) {
    if (String(id.attrs.IdType || "").toLowerCase() === "doi") { doi = leadText(id).trim().toLowerCase(); if (doi) break; }
  }
  if (!doi) {
    for (const id of allDescendants(art, "ELocationID")) {
      if (String(id.attrs.EIdType || "").toLowerCase() === "doi") { doi = leadText(id).trim().toLowerCase(); if (doi) break; }
    }
  }
  if (doi) metadata.doi = doi;
  if (types.length) metadata.publication_types = types;
  if (relations.has("RetractionIn") || relations.has("RetractedandRepublishedIn")
      || types.some((v) => casefold(v) === "retracted publication")) metadata.is_retracted = true;
  const published = pubmedDate(art, now);
  if (published !== null) {
    metadata.publication_date_source = "published";
    metadata.publication_date_precision = "day";
  }
  return { source: spec.name, section: spec.section || "research", external_id: pmid,
    url: `https://pubmed.ncbi.nlm.nih.gov/${pmid}/`, title, abstract: abstractParts.join(" "),
    authors: authors.join(", "), published_at: published, metadata };
}

// One PubMed search: esearch for ids, a polite pause, efetch for the records.
async function pubmedSearch(ctx, spec, days, term, { retmax = PUBMED_RETMAX, maxItems = PUBMED_MAX_ITEMS } = {}) {
  if (!term) return { items: [], fetchedCount: 0 };
  const email = spec.polite_email ? { email: spec.polite_email } : {};
  let ids = [], xml;
  try {
    const result = await withRetry(ctx, async () => {
      const data = JSON.parse(await httpText(ctx, `${PUBMED}/esearch.fcgi?${query({ tool: "dailydigest", db: "pubmed",
        term, retmode: "json", datetype: "pdat", reldate: String(Math.max(1, days)), retmax: String(retmax),
        sort: "pub date", ...email })}`, PUBMED_HEADERS));
      const found = isDict(data) ? data.esearchresult : null;
      if (!isDict(found) || !Array.isArray(found.idlist)) throw new Error("Invalid PubMed search response");
      if (truthy(found.ERROR) || truthy(found.errorlist) || truthy(data.error)) throw new Error("PubMed search reported an error");
      if (found.count != null && !INTEGER.test(String(found.count))) throw new Error(`invalid count ${found.count}`);
      return found;
    });
    ids = result.idlist;
    if (!ids.length) {
      if (result.count != null && Number(result.count)) throw new Error("PubMed returned no IDs for a nonempty result count");
      return { items: [], fetchedCount: 0 };
    }
    await ctx.sleep(PUBMED_SLEEP_MS);
    xml = await withRetry(ctx, () => httpText(ctx, `${PUBMED}/efetch.fcgi?${query({ tool: "dailydigest", db: "pubmed",
      id: ids.join(","), rettype: "abstract", retmode: "xml", ...email })}`, PUBMED_HEADERS));
  } catch (error) {
    throw failure(`${spec.name} fetch failed: ${error.message}`.slice(0, 400), ids.length);
  }
  if (!xml) throw failure(`${spec.name} returned empty PubMed XML for nonempty search`, ids.length);
  let root;
  try { root = parseXml(xml); } catch { throw failure(`${spec.name} returned invalid PubMed XML`, ids.length); }
  if (root.tag !== "PubmedArticleSet" || allDescendants(root, "ERROR").length) {
    throw failure(`${spec.name} returned an invalid PubMed article response`, ids.length);
  }
  const articles = allDescendants(root, "PubmedArticle");
  if (!articles.length) throw failure(`${spec.name} returned no PubMed articles for nonempty search`, ids.length);
  const items = [];
  for (const art of articles) {
    let item = null;
    try { item = pubmedArticle(art, spec, ctx.now); } catch { item = null; }
    if (item) items.push(item);
    if (items.length >= maxItems) break;
  }
  if (!items.length) throw failure(`${spec.name} returned no usable PubMed articles for nonempty search`, ids.length);
  return { items, fetchedCount: ids.length };
}

const pubmedPhraseQuery = (term, aliases) => `(${unique([term, ...aliases.slice(0, 3)].filter((p) => p.trim())
  .map((p) => `"${p.replaceAll("\"", "")}"[tiab]`)).join(" OR ")})`;

function pubmedFallbackQuery(term, precise) {
  const words = unique(casefold(term).match(/[\p{L}\p{N}]+(?:[-'][\p{L}\p{N}]+)*/gu) || []);
  if (!words.length || (words.length === 1 && cpLength(words[0]) < 5)) return null;
  return `(${words.map((w) => `${cpLength(w) >= 5 ? `${w}*` : w}[tiab]`).join(" AND ")}) NOT ${precise}`;
}

// Each interest is searched on its own; core interests share the result budget
// before context terms get theirs (PubMedSource.fetch, profile-driven).
async function fetchPubMed(ctx, spec, days, profile) {
  if (spec.profile_driven) {
    const [core, context] = profileSearchTermGroups(profile, 12, { canonicalOrder: true, includeAliases: false });
    const canonical = Object.entries(profile.canonical_facets || {});
    const terms = [...core, ...context];
    if (terms.length) {
      const out = [], seen = new Set();
      let remaining = PUBMED_MAX_ITEMS, failures = 0, attempted = 0, coreAttempted = 0, coreFailures = 0;
      const contextBudget = core.length ? Math.min(20, context.length * 5) : 0;
      for (const [index, term] of terms.entries()) {
        const isCore = index < core.length;
        if (index) await ctx.sleep(PUBMED_SLEEP_MS);
        const left = (isCore ? core.length : terms.length) - index;
        const cap = floorDiv((isCore ? remaining - contextBudget : remaining) + left - 1, left);
        if (!cap) continue;
        const facet = canonical.find(([name]) => casefold(name) === casefold(term))?.[1];
        const phrase = pubmedPhraseQuery(term, (facet || {}).aliases || []);
        attempted += 1;
        if (isCore) coreAttempted += 1;
        let fetched = [], raw = 0, failed = false;
        try {
          ({ items: fetched, fetchedCount: raw } = await pubmedSearch(ctx, spec, days, phrase, { retmax: cap, maxItems: cap }));
        } catch (error) {
          ctx.partial = true;
          failed = true;
          failures += 1;
          if (isCore) coreFailures += 1;
          raw = error.fetchedCount || 0;
        }
        const room = cap - Math.max(fetched.length, raw);
        const fallback = pubmedFallbackQuery(term, phrase);
        if (!failed && fetched.length < Math.min(PUBMED_MIN_PRECISE, cap) && room > 0 && fallback) {
          await ctx.sleep(PUBMED_SLEEP_MS);
          try {
            fetched = [...fetched, ...(await pubmedSearch(ctx, spec, days, fallback, { retmax: room, maxItems: room })).items];
          } catch { ctx.partial = true; }
        }
        remaining -= cap;
        for (const item of fetched) if (!seen.has(item.external_id)) { seen.add(item.external_id); out.push(item); }
      }
      if (coreAttempted && coreFailures === coreAttempted) throw new Error(`${spec.name}: all core profile searches failed`);
      if (attempted && failures === attempted) throw new Error(`${spec.name}: all profile searches failed`);
      return out;
    }
  }
  return (await pubmedSearch(ctx, spec, days, spec.query || "")).items;
}

// ---- OpenAlex (ingest/openalex.py) -----------------------------------------------

const OPENALEX_WORKS = "https://api.openalex.org/works";
const OPENALEX_AUTHORS = "https://api.openalex.org/authors";
const CROSSREF_ACS = "https://api.crossref.org/prefixes/10.1021/works";
const PER_PAGE = 25, PROFILE_MAX_TERMS = 12, PROFILE_PER_TERM = 20, PROFILE_MAX_ITEMS = 180;
const AUTHORS_MAX = 25, AUTHOR_WORKS_MAX = 120;
const openAlexHeaders = (spec) => ({ "User-Agent": spec.polite_email ? `dailydigest/0.1 (mailto:${spec.polite_email})` : "dailydigest/0.1" });

const NAMED_ENTITIES = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " ", ndash: "–", mdash: "—",
  lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", hellip: "…", deg: "°", plusmn: "±", times: "×", micro: "µ",
  alpha: "α", beta: "β", gamma: "γ", delta: "δ", kappa: "κ", lambda: "λ", mu: "μ", pi: "π", sigma: "σ", omega: "ω" };
const htmlUnescape = (s) => s.replace(/&(#[xX][0-9a-fA-F]+|#\d+|[A-Za-z][A-Za-z0-9]*);/g, (whole, name) => {
  if (name[0] === "#") {
    const code = /^#[xX]/.test(name) ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : "�";
  }
  return NAMED_ENTITIES[name] ?? whole;
});
const plainTitle = (value) => htmlUnescape(String(value || "").replace(/<[^>]+>/g, " ")).replace(/\s+/gu, " ").trim();

// Pages can check the usual four-day window once for all readers. Never
// include search terms or individual DOIs in this request.
export async function publicAcsTitles(now, fetcher = fetch) {
  const day = utcDay(now);
  const titles = await acsListing({ fetch: fetcher, timeoutMs: 30000,
    sleep: ms => new Promise(resolve => setTimeout(resolve, ms)) }, addDays(day, -4), day, "");
  return { day, titles: Object.fromEntries(titles) };
}

// OpenAlex sometimes collapses ACS title markup; one Crossref listing per
// window repairs it (openalex._repair_acs_title). A failed load is not retried
// during the same searches.
async function acsListing(ctx, start, end, email) {
  const params = { filter: `from-pub-date:${start},until-pub-date:${end}`, select: "DOI,title", rows: "1000",
    sort: "published", order: "desc", ...(email ? { mailto: email } : {}) };
  const headers = { "User-Agent": `dailydigest/0.1${email ? ` (mailto:${email})` : ""}` };
  const payload = await getJson(ctx, CROSSREF_ACS, params, headers);
  if (!isDict(payload)) throw new Error("invalid Crossref response");
  const titles = new Map();
  const message = truthy(payload.message) ? payload.message : {};
  for (const item of (isDict(message) && truthy(message.items) ? message.items : [])) {
    const itemDoi = canonicalDoi(String(item.DOI || ""));
    const raw = Array.isArray(item.title) && item.title.length ? item.title[0] : "";
    const clean = plainTitle(String(raw));
    if (itemDoi && clean) titles.set(itemDoi, clean);
  }
  return titles;
}

// One listing can cover several OpenAlex sources. Always finish title
// repair before storing the papers, even when inference starts early.
export async function applyAcsTitles(items, listings) {
  let changed = false;
  for (const item of items) {
    if (!listings.has(item.spec) || !item.metadata?.doi?.startsWith("10.1021/")) continue;
    const title = (await listings.get(item.spec))?.get(item.metadata.doi);
    if (title && title !== item.title) {
      item.title = title;
      changed = true;
    }
  }
  return changed;
}

function reconstructAbstract(inverted) {
  if (!truthy(inverted)) return "";
  const positions = [];
  for (const [word, idxs] of Object.entries(inverted)) for (const i of idxs) positions.push([i, word]);
  positions.sort(compareTuples);
  return positions.map(([, w]) => w).join(" ");
}

function openAlexDate(value) {
  if (!value) return null;
  const day = String(value).split("T")[0];
  const match = /^(\d{4})-?(\d{2})-?(\d{2})$/.exec(day);
  if (!match) return null;
  const [y, m, d] = match.slice(1).map(Number);
  const ms = Date.UTC(y, m - 1, d, 12);
  const check = new Date(ms);
  return y >= 1 && check.getUTCMonth() === m - 1 && check.getUTCDate() === d && check.getUTCFullYear() === y ? ms : null;
}

async function sha1Hex(text) {
  const digest = await globalThis.crypto.subtle.digest("SHA-1", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

// OpenAlexSource._fetch_works, cursor paging. Returns the parsed works and the
// raw count of results read (which spends a search's budget).
async function fetchWorks(ctx, spec, days, headers, { cap, search = "", extraFilter = "", upgradeVenue = false, maxPages = 15 }) {
  const today = utcDay(ctx.now);
  const start = addDays(today, -Math.max(1, days));
  const types = String(spec.openalex_types || "article").trim();
  let filter = `from_publication_date:${start},to_publication_date:${today},type:${types}`;
  if (extraFilter) filter += `,${extraFilter}`;
  const params = { filter, "per-page": String(Math.min(PER_PAGE, cap)), sort: "publication_date:desc", cursor: "*" };
  if (search) {
    params[spec.profile_driven ? "search.title_abstract_keywords" : "search"] = search;
    if (spec.profile_driven) params.sort = "relevance_score:desc";
  }
  const out = [], seenCursors = new Set(["*"]);
  let pages = 0, fetchedCount = 0, total = null;
  while (out.length < cap && pages < maxPages) {
    params["per-page"] = String(Math.min(PER_PAGE, cap - out.length));
    let payload;
    try {
      payload = await getJson(ctx, OPENALEX_WORKS, params, headers);
    } catch (error) {
      throw failure(`${spec.name} fetch failed: ${error.message}`.slice(0, 400), fetchedCount);
    }
    if (!isDict(payload) || !Array.isArray(payload.results)) throw failure(`${spec.name} returned an invalid OpenAlex response`, fetchedCount);
    const results = payload.results;
    fetchedCount += results.length;
    const meta = truthy(payload.meta) ? payload.meta : {};
    if (!isDict(meta) || results.some((w) => !isDict(w))) throw failure(`${spec.name} returned an invalid OpenAlex response`, fetchedCount);
    if (Number.isInteger(meta.count)) total = meta.count;
    if (!results.length) {
      if (total !== null && total > fetchedCount) throw failure(`${spec.name} returned an unexpectedly empty OpenAlex page`, fetchedCount);
      break;
    }
    for (const work of results) {
      if (out.length >= cap) break;
      const title = String(work.title || work.display_name || "").trim();
      if (!title) continue;
      const bareDoi = canonicalDoi(work.doi || "");
      const location = truthy(work.primary_location) ? work.primary_location : {};
      let url = work.doi || location.landing_page_url || "";
      const openalexId = work.id || "";
      if (!url && openalexId) url = openalexId.startsWith("http") ? openalexId : `https://openalex.org/${openalexId}`;
      if (!url) continue;
      const ext = bareDoi || openalexId || (await sha1Hex(url)).slice(0, 16);
      if (bareDoi.startsWith("10.1021/")) {
        const email = spec.polite_email || "";
        // A published title can confirm a match, never overwrite a paper.
        // On any miss, check the original listing for the whole source.
        let known;
        if (!ctx.acsTitles.has(email) && days === 4 && ctx.loadAcs) {
          ctx.openAlex.listing ??= Promise.resolve().then(ctx.loadAcs).catch(() => null);
          known = await ctx.openAlex.listing;
        }
        if (known?.day !== today || known.titles?.[bareDoi] !== title) {
          if (!ctx.acsTitles.has(email)) ctx.acsTitles.set(email, acsListing(ctx, start, today, email).catch(() => null));
          ctx.listings.set(spec.name, ctx.acsTitles.get(email));
        }
      }
      const authors = (work.authorships || []).map((a) => (truthy(a.author) ? a.author : {}).display_name)
        .filter((name) => truthy(name)).join(", ");
      const venue = (truthy(location.source) ? location.source : {}).display_name || "";
      const source = (upgradeVenue && venue && recognizedResearchVenue(venue)) || spec.name;
      const metadata = {};
      if (venue) metadata.venue = venue;
      if (bareDoi) metadata.doi = bareDoi;
      if (typeof work.type === "string" && work.type.trim()) metadata.work_type = work.type.trim();
      if (typeof work.is_retracted === "boolean") metadata.is_retracted = work.is_retracted;
      const open = openAccessLocation(work.best_oa_location);
      if (open) metadata.best_oa_location = open;
      out.push({ source, section: spec.section || "research", external_id: String(ext), url, title,
        abstract: reconstructAbstract(work.abstract_inverted_index), authors,
        published_at: openAlexDate(work.publication_date), metadata });
    }
    pages += 1;
    const next = meta.next_cursor;
    if (out.length >= cap || !next || seenCursors.has(next)) break;
    seenCursors.add(next);
    params.cursor = next;
  }
  return { items: out, fetchedCount };
}

// OpenAlexSource.fetch, profile-driven: one relevance-sorted page per interest,
// core interests first, explicit aliases in their own search when the budget
// leaves room.
async function fetchOpenAlexTopics(ctx, spec, days, profile) {
  const headers = openAlexHeaders(spec);
  if (!spec.profile_driven) return (await fetchWorks(ctx, spec, days, headers, { cap: 100, search: spec.query || "" })).items;
  let [core, context] = profileSearchTermGroups(profile, PROFILE_MAX_TERMS, { canonicalOrder: true, includeAliases: false });
  const aliases = new Map(Object.entries(profile.canonical_facets || {})
    .map(([name, facet]) => [casefold(name), ((facet || {}).aliases || []).slice(0, 3)]));
  if (!core.length && !context.length && spec.query) core = [spec.query];
  const terms = [...core, ...context];
  const requestBudget = Math.max(PROFILE_MAX_TERMS, core.length);
  if (core.length > PROFILE_MAX_ITEMS) {
    throw new Error(`${spec.name}: ${core.length} core queries exceed the ${PROFILE_MAX_ITEMS}-item retrieval budget`);
  }
  const aliasQueries = new Map();
  for (const term of core) {
    const phrases = [], seenAliases = new Set([casefold(term)]);
    for (let alias of aliases.get(casefold(term)) || []) {
      alias = String(alias).trim();
      if (alias && !seenAliases.has(casefold(alias))) { phrases.push(alias); seenAliases.add(casefold(alias)); }
    }
    if (phrases.length) aliasQueries.set(term, phrases.map((p) => JSON.stringify(p)).join(" OR "));
  }
  const spareRequests = requestBudget - terms.length;
  const spareItems = Math.max(0, PROFILE_MAX_ITEMS - terms.length * PROFILE_PER_TERM);
  const splitSlots = Math.max(0, Math.min(spareRequests, floorDiv(spareItems, PROFILE_PER_TERM)));
  const split = new Set([...aliasQueries.keys()].slice(0, splitSlots));
  const out = [], seen = new Set();
  let remaining = PROFILE_MAX_ITEMS, attempted = 0, failures = 0, coreAttempted = 0, coreFailures = 0;
  const keep = (items) => { for (const item of items) if (!seen.has(item.external_id)) { seen.add(item.external_id); out.push(item); } };
  for (const [index, term] of terms.entries()) {
    const isCore = index < core.length;
    const left = (isCore ? core.length : terms.length) - index;
    let cap = Math.min(PROFILE_PER_TERM, floorDiv(remaining, left));
    if (remaining % left) cap = Math.min(PROFILE_PER_TERM, cap + 1);
    if (!cap) continue;
    const combined = aliasQueries.has(term) && !split.has(term);
    const search = combined ? `((${term}) OR ${aliasQueries.get(term)})` : term;
    attempted += 1;
    if (isCore) coreAttempted += 1;
    let fetched = [], raw = 0;
    try {
      ({ items: fetched, fetchedCount: raw } = await fetchWorks(ctx, spec, days, headers, { cap, search, upgradeVenue: true, maxPages: 1 }));
    } catch (error) {
      ctx.partial = true;
      failures += 1;
      if (isCore) coreFailures += 1;
      raw = error.fetchedCount || 0;
    }
    remaining -= Math.min(cap, raw);
    keep(fetched);
  }
  if (coreAttempted && coreFailures === coreAttempted) throw new Error(`${spec.name}: all core profile searches failed`);
  if (attempted && failures === attempted) throw new Error(`${spec.name}: all profile searches failed`);
  for (const term of core) {
    if (!split.has(term)) continue;
    const cap = Math.min(PROFILE_PER_TERM, remaining);
    if (!cap || attempted >= requestBudget) continue;
    attempted += 1;
    let fetched = [], raw = 0;
    try {
      ({ items: fetched, fetchedCount: raw } = await fetchWorks(ctx, spec, days, headers,
        { cap, search: aliasQueries.get(term), upgradeVenue: true, maxPages: 1 }));
    } catch (error) {
      ctx.partial = true;
      raw = error.fetchedCount || 0;
    }
    remaining -= Math.min(cap, raw);
    keep(fetched);
  }
  return out;
}

const nameKey = (name) => casefold(name).replace(NON_ALNUM, " ").trim();

// OpenAlexAuthorsSource: a watched name counts only when one exact match is
// certain; then one works search covers every resolved author.
async function fetchOpenAlexAuthors(ctx, spec, days, profile) {
  const names = watchedAuthorNames(profile, AUTHORS_MAX);
  if (!names.length) return [];
  const headers = openAlexHeaders(spec);
  const ids = [];
  for (const name of names) {
    try {
      const payload = await getJson(ctx, OPENALEX_AUTHORS, { search: name, "per-page": "5" }, headers);
      if (!isDict(payload) || !Array.isArray(payload.results)) throw new Error("Invalid OpenAlex author response");
      const results = payload.results;
      if (!results.length) continue;
      const matches = results.filter((r) => isDict(r) && nameKey(String(r.display_name || "")) === nameKey(name));
      const total = (truthy(payload.meta) ? payload.meta : {}).count;
      if (matches.length > 1 || results.length >= 5 || (Number.isInteger(total) && total > results.length)) continue;
      if (!matches.length) continue;
      const id = String(matches[0].id || "").replace(/\/+$/, "").split("/").at(-1);
      if (!id) throw new Error("OpenAlex author match has no id");
      ids.push(id);
    } catch {
      ctx.partial = true;
    }
  }
  ctx.authorChecks = { requested: names.length, matched: ids.length };
  if (!ids.length) {
    if (ctx.partial) throw new Error(`${spec.name}: author resolution failed; no author works query possible`);
    return [];
  }
  return (await fetchWorks(ctx, spec, days, headers, { cap: AUTHOR_WORKS_MAX, extraFilter: `author.id:${ids.join("|")}` })).items;
}

// ---- The reader's searches -------------------------------------------------------------

const ADAPTERS = { pubmed: fetchPubMed, openalex: fetchOpenAlexTopics, openalex_authors: fetchOpenAlexAuthors };

// The configured sources the shared feed cannot carry: searches driven by the
// reader's profile and the watched-author search.
export const isPersonalSource = (spec) => !spec.local_only && FEED_SECTIONS.includes(spec.section || "research")
  && ((spec.profile_driven && ["pubmed", "openalex"].includes(spec.kind)) || spec.kind === "openalex_authors");

// Independent providers may overlap. OpenAlex authors and topics share
// one request sequence. Restore configured order before dedupe and ranking.
export async function byProvider(specs, run) {
  const groups = new Map();
  for (const spec of specs) {
    const provider = spec.kind === "openalex_authors" ? "openalex" : spec.kind;
    if (!groups.has(provider)) groups.set(provider, []);
    groups.get(provider).push(spec);
  }
  const results = await Promise.all([...groups.values()].map(run));
  const order = new Map(specs.map((s, i) => [s.name, i]));
  return {
    items: results.flatMap(r => r.items).sort((a, b) => order.get(a.spec) - order.get(b.spec)),
    stats: results.flatMap(r => r.stats).sort((a, b) => order.get(a.source) - order.get(b.source)),
  };
}

export function searchByProvider(options) {
  return byProvider(options.specs.filter(isPersonalSource), group => runPersonalSearches({ ...options, specs: group }));
}

// Runs the reader's searches one after another, as the brew does for one
// upstream. `fetch(url, init)` must return a Response-like {status, text()};
// `sleep(ms)` waits. Returns the results in configured order, each tagged with
// its source spec, and one status per source.
export async function runPersonalSearches({ profile, specs, days, now, fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  timeoutMs = 20000, listings = null, loadAcs, onRateLimit, openAlexKey }) {
  const openAlex = { remaining: 60000, blocked: false, key: openAlexKey };
  const shared = { fetch, sleep, now, timeoutMs, openAlex, onRateLimit, loadAcs,
    acsTitles: new Map(), listings: listings ?? new Map() };
  const items = [], stats = [];
  for (const spec of specs.filter(isPersonalSource)) {
    const ctx = { ...shared, partial: false };
    try {
      const found = await ADAPTERS[spec.kind](ctx, spec, days, profile);
      for (const item of found) items.push({ ...item, spec: spec.name });
      stats.push({ source: spec.name, ok: true, items: found.length, error: null,
        partial: ctx.partial, authorChecks: ctx.authorChecks });
    } catch (error) {
      stats.push({ source: spec.name, ok: false, items: 0, error: String(error?.message || error).slice(0, 200) });
    }
    if (openAlex.invalid && spec.kind.startsWith("openalex")) stats.at(-1).keyRejected = true;
    if (openAlex.blocked && (ctx.partial || !stats.at(-1).ok) && spec.kind.startsWith("openalex")) stats.at(-1).rateLimited = true;
  }
  if (!listings) await applyAcsTitles(items, shared.listings);
  return { items, stats };
}

// pipeline.ingest_all stops a brew whose every profile-driven research search
// failed, so generic feeds never replace a personalized digest.
export function personalCoverageError(specs, stats) {
  if (stats.some(s => s.keyRejected)) {
    return "OpenAlex rejected the API key. Replace or remove it in Settings. Your saved digest is unchanged.";
  }
  if (stats.some(s => s.rateLimited)) {
    return "OpenAlex is still rate limiting searches (HTTP 429). Try again later. Your saved digest is unchanged.";
  }
  const personalized = new Set(specs.filter((s) => isPersonalSource(s) && s.profile_driven
    && (s.section || "research") === "research").map((s) => s.name));
  if (!personalized.size || stats.some((s) => s.ok && personalized.has(s.source))) return null;
  return "Personalized research source coverage is degraded: every configured profile-driven research provider "
    + "failed. Brew stopped so generic feeds do not replace the current personalized digest. "
    + "Check source health and retry.";
}
