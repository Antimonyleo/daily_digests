// Funding calls and events: the reader's opportunity profile, conservative
// eligibility and the card facts, as src/dailydigest/opportunities.py has them;
// and the per-reader source and call routing of pipeline.py (_call_section,
// _route_calls, _reader_sources). reader/fixtures/opportunities-golden.json pins
// both sides (tests/test_reader_opportunities.py).
//
// Eligibility is conservative: an unknown stays "needs verification", and only
// an official source's explicit applicant types for a US reader can make a call
// "Potentially eligible".

// Opportunity types listed as calls (in Events & Calls when it is on) rather
// than as research funding.
export const CALL_TYPES = new Set(["fellowship", "award", "prize", "travel_support"]);
export const DEADLINE_SECTIONS = new Set(["opportunities", "events"]);
// Source kinds read from files bundled with the app, with no network fetch.
export const BUNDLED_SOURCE_KINDS = new Set(["curated_calls", "curated_events"]);
export const PROFILE_PATH = "data/opportunities.yaml";

// ---- Python's view of JSON values ---------------------------------------------------

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const truthy = (v) => !(v == null || v === false || v === 0 || v === "" || (Array.isArray(v) && !v.length)
  || (isObject(v) && !Object.keys(v).length));
function pyStr(v) {
  if (v == null) return "None";
  if (v === true) return "True";
  if (v === false) return "False";
  if (Array.isArray(v)) return `[${v.map((x) => (typeof x === "string" ? `'${x}'` : pyStr(x))).join(", ")}]`;
  if (isObject(v)) return `{${Object.entries(v).map(([k, x]) => `'${k}': ${typeof x === "string" ? `'${x}'` : pyStr(x)}`).join(", ")}}`;
  return String(v);
}
// str(value or "")
const text = (v) => (truthy(v) ? pyStr(v) : "");
const casefold = (s) => s.toLowerCase().replace(/ß/g, "ss").replace(/ς/g, "σ");
// Python's str.strip() whitespace.
const strip = (s) => s.replace(/^[\s\x1c-\x1f\x85]+|[\s\x1c-\x1f\x85]+$/gu, "");
// Iterating a Python value: a string yields its characters, a mapping its keys.
const iterate = (v) => (typeof v === "string" ? [...v] : Array.isArray(v) ? v : isObject(v) ? Object.keys(v) : []);
// str.title(): a letter after a letter is lower case, any other letter upper case.
function title(s) {
  let out = "", prevCased = false;
  for (const ch of s) {
    const cased = ch.toLowerCase() !== ch.toUpperCase();
    out += cased ? (prevCased ? ch.toLowerCase() : ch.toUpperCase()) : ch;
    prevCased = cased;
  }
  return out;
}
const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// ---- Calendar dates (date.fromisoformat on the first ten characters) ----------------

function dayNumber(y, m, d) { // days from 1970-01-01, proleptic Gregorian
  y -= m <= 2 ? 1 : 0;
  const era = Math.floor(y / 400), yoe = y - era * 400;
  const doy = Math.floor((153 * (m + (m > 2 ? -3 : 9)) + 2) / 5) + d - 1;
  return era * 146097 + yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy - 719468;
}
const leap = (y) => y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
const monthDays = (y, m) => [31, leap(y) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1];

function calendarDay(y, m, d) {
  if (y < 1 || m < 1 || m > 12 || d < 1 || d > monthDays(y, m)) return null;
  return dayNumber(y, m, d);
}

function isoWeekDay(y, w, d) {
  const jan4 = dayNumber(y, 1, 4);
  const weekday = ((jan4 + 3) % 7 + 7) % 7 + 1; // 1970-01-01 was a Thursday
  const firstMonday = jan4 - (weekday - 1);
  const starts = ((dayNumber(y, 1, 1) + 3) % 7 + 7) % 7 + 1;
  const weeks = starts === 4 || (starts === 3 && leap(y)) ? 53 : 52;
  if (y < 1 || w < 1 || w > weeks || d < 1 || d > 7) return null;
  return firstMonday + (w - 1) * 7 + (d - 1);
}

// The ISO calendar day a value names, as a day number, or null.
export function isoDate(value) {
  const raw = strip(text(value)).slice(0, 10);
  let m;
  if ((m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw)) || (m = /^(\d{4})(\d{2})(\d{2})$/.exec(raw))) {
    return calendarDay(Number(m[1]), Number(m[2]), Number(m[3]));
  }
  if ((m = /^(\d{4})-W(\d{2})(?:-(\d))?$/.exec(raw)) || (m = /^(\d{4})W(\d{2})(\d)?$/.exec(raw))) {
    return isoWeekDay(Number(m[1]), Number(m[2]), m[3] == null ? 1 : Number(m[3]));
  }
  return null;
}

// "YYYY-MM-DD" (the reader's local date) as a day number.
function todayNumber(today) {
  const day = isoDate(today ?? localToday());
  if (day == null) throw new Error(`Not a calendar date: ${today}`);
  return day;
}
function localToday() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

// ---- The opportunity profile (OpportunityProfile, load_opportunity_profile) ---------

const TEXT_FIELDS = { description: [0, 4000], career_stage: [2, 120], institution_type: [2, 120], country: [2, 120],
  applicant_role: [2, 160], citizenship_or_residency: [0, 240] };
const REQUIRED = ["career_stage", "institution_type", "country", "applicant_role"];
const LIST_FIELDS = ["opportunity_types", "event_types", "event_regions", "event_formats"];
const TRUE_WORDS = new Set(["1", "on", "t", "true", "y", "yes"]);
const FALSE_WORDS = new Set(["0", "off", "f", "false", "n", "no"]);

function cleanList(value) {
  if (value == null) return [];
  if (typeof value === "string") value = value.split(",");
  if (!Array.isArray(value)) return [];
  return [...new Set(value.map((item) => strip(pyStr(item))).filter(Boolean))];
}

function laxBool(value, name) {
  if (typeof value === "boolean") return value;
  if (value === 0 || value === 1) return value === 1;
  if (typeof value === "string" && TRUE_WORDS.has(value.toLowerCase())) return true;
  if (typeof value === "string" && FALSE_WORDS.has(value.toLowerCase())) return false;
  throw new Error(`${name}: Input should be a valid boolean`);
}

function laxInt(value, name) {
  let n = null;
  if (typeof value === "boolean") n = value ? 1 : 0;
  else if (typeof value === "number" && Number.isInteger(value)) n = value;
  else if (typeof value === "string") {
    const s = strip(value);
    if (/^[+-]?\d+(?:_\d+)*(?:\.0*)?$/.test(s)) n = Number(s.replace(/_/g, "").replace(/\.0*$/, ""));
  }
  if (n == null) throw new Error(`${name}: Input should be a valid integer`);
  return n;
}

/**
 * The reader's opportunity profile, validated as OpportunityProfile is. `data`
 * is the mapping data/opportunities.yaml holds (settings.opportunityProfile).
 * Missing (null/undefined): throws as a missing file does; the brew stops.
 */
export function loadOpportunityProfile(data, path = PROFILE_PATH) {
  if (data == null) {
    throw Object.assign(new Error(`Opportunity profile not found: ${path}; complete opportunity setup first`),
      { kind: "invalid" });
  }
  if (!isObject(data)) {
    throw Object.assign(new Error(`Opportunity profile at ${path} must be a YAML mapping`), { kind: "invalid" });
  }
  try {
    const profile = {};
    for (const [field, [min, max]] of Object.entries(TEXT_FIELDS)) {
      if (!Object.hasOwn(data, field)) {
        if (REQUIRED.includes(field)) throw new Error(`${field}: Field required`);
        profile[field] = "";
        continue;
      }
      const value = strip(text(data[field]));
      const length = [...value].length;
      if (length < min || length > max) throw new Error(`${field}: length must be ${min}..${max}`);
      profile[field] = value;
    }
    for (const field of LIST_FIELDS) profile[field] = Object.hasOwn(data, field) ? cleanList(data[field]) : [];
    profile.requires_travel_support = Object.hasOwn(data, "requires_travel_support")
      ? laxBool(data.requires_travel_support, "requires_travel_support") : false;
    const lead = Object.hasOwn(data, "minimum_lead_days") ? laxInt(data.minimum_lead_days, "minimum_lead_days") : 7;
    if (lead < 0 || lead > 365) throw new Error("minimum_lead_days: must be 0..365");
    profile.minimum_lead_days = lead;
    return profile;
  } catch (error) {
    throw Object.assign(new Error(`Opportunity profile at ${path} is invalid: ${error.message}`), { kind: "invalid" });
  }
}

// ---- Countries and applicant regions --------------------------------------------------

const EU_MEMBERS = ["austria", "belgium", "bulgaria", "croatia", "cyprus", "czechia", "czech republic",
  "denmark", "estonia", "finland", "france", "germany", "greece", "hungary", "ireland",
  "italy", "latvia", "lithuania", "luxembourg", "malta", "netherlands", "poland",
  "portugal", "romania", "slovakia", "slovenia", "spain", "sweden"];
// Countries associated to Horizon Europe take part on the same terms as members.
const HORIZON_ASSOCIATED = ["albania", "armenia", "bosnia and herzegovina", "canada", "faroe islands", "georgia",
  "iceland", "israel", "kosovo", "moldova", "montenegro", "new zealand", "north macedonia",
  "norway", "serbia", "south korea", "republic of korea", "switzerland", "tunisia",
  "turkey", "türkiye", "ukraine", "united kingdom", "uk", "great britain", "england",
  "scotland", "wales", "northern ireland"];
const US_NAMES = ["us", "u.s.", "usa", "u.s.a.", "united states", "united states (us)", "united states of america", "america"];

const REGION_MARKERS = {
  "north america": ["united states", "u.s.", "usa", "canada", "mexico"],
  europe: ["europe", "heidelberg", ...EU_MEMBERS, "united kingdom", "uk", "england", "scotland",
    "wales", "switzerland", "norway", "iceland", "serbia", "ukraine", "turkey", "türkiye",
    "albania", "bosnia", "montenegro", "north macedonia", "moldova", "armenia"],
  asia: ["asia", "china", "japan", "korea", "india", "singapore", "taiwan", "hong kong",
    "thailand", "vietnam", "malaysia", "indonesia", "philippines", "bangladesh",
    "pakistan", "sri lanka", "nepal"],
  "middle east": ["israel", "saudi arabia", "united arab emirates", "qatar", "jordan", "lebanon", "iran"],
  "south america": ["brazil", "argentina", "chile", "colombia", "peru", "uruguay", "ecuador"],
  africa: ["africa", "egypt", "morocco", "tunisia", "kenya", "nigeria", "ghana", "ethiopia", "rwanda"],
  oceania: ["australia", "new zealand"],
};
const MARKER_PATTERNS = Object.fromEntries(Object.entries(REGION_MARKERS).map(([region, markers]) =>
  [region, markers.map((marker) => new RegExp(`(?<![\\p{L}\\p{N}_.])${escapeRegExp(marker)}(?![\\p{L}\\p{N}_])`, "u"))]));

const COUNTRY_CODES = {
  ...Object.fromEntries(US_NAMES.map((name) => [name, "us"])),
  austria: "at", belgium: "be", bulgaria: "bg", croatia: "hr", cyprus: "cy",
  czechia: "cz", "czech republic": "cz", denmark: "dk", estonia: "ee", finland: "fi",
  france: "fr", germany: "de", deutschland: "de", greece: "gr", hungary: "hu",
  ireland: "ie", italy: "it", latvia: "lv", lithuania: "lt", luxembourg: "lu",
  malta: "mt", netherlands: "nl", "the netherlands": "nl", holland: "nl", poland: "pl",
  portugal: "pt", romania: "ro", slovakia: "sk", slovenia: "si", spain: "es",
  sweden: "se", "united kingdom": "gb", uk: "gb", "u.k.": "gb", "great britain": "gb",
  britain: "gb", england: "gb", scotland: "gb", wales: "gb", "northern ireland": "gb",
  switzerland: "ch", norway: "no", iceland: "is", israel: "il", turkey: "tr",
  "türkiye": "tr", ukraine: "ua", serbia: "rs", albania: "al", armenia: "am",
  "bosnia and herzegovina": "ba", georgia: "ge", kosovo: "xk", moldova: "md",
  montenegro: "me", "north macedonia": "mk", "faroe islands": "fo", tunisia: "tn",
  canada: "ca", mexico: "mx", brazil: "br", argentina: "ar", chile: "cl",
  colombia: "co", peru: "pe", uruguay: "uy", japan: "jp", china: "cn",
  "people's republic of china": "cn", prc: "cn", "hong kong": "hk", taiwan: "tw",
  "south korea": "kr", korea: "kr", "republic of korea": "kr", singapore: "sg",
  india: "in", pakistan: "pk", bangladesh: "bd", thailand: "th", vietnam: "vn",
  "viet nam": "vn", malaysia: "my", indonesia: "id", philippines: "ph",
  australia: "au", "new zealand": "nz", "south africa": "za", egypt: "eg",
  morocco: "ma", kenya: "ke", nigeria: "ng", ghana: "gh", ethiopia: "et",
  rwanda: "rw", "saudi arabia": "sa", "united arab emirates": "ae", uae: "ae",
  qatar: "qa", jordan: "jo", lebanon: "lb", iran: "ir", russia: "ru",
};
const CODES = new Set(Object.values(COUNTRY_CODES));
const EU_CODES = new Set([...EU_MEMBERS, ...HORIZON_ASSOCIATED].filter((n) => n in COUNTRY_CODES).map((n) => COUNTRY_CODES[n]));
// Abbreviations are matched without their dots ("U.S." finds "us").
const COUNTRY_LOOKUP = new Map(Object.entries(COUNTRY_CODES).map(([name, code]) => [name.replace(/\./g, ""), code]));

export function countryCode(country) {
  const name = strip(casefold(text(country)).replace(/\./g, "")).replace(/\s+/gu, " ");
  if ([...name].length === 2 && /^\p{L}+$/u.test(name) && CODES.has(name)) return name;
  return COUNTRY_LOOKUP.get(name) ?? null;
}

// Applicant regions for a reader's country, or null when DailyDigest cannot place it.
export function fundingRegions(country) {
  const code = countryCode(country);
  if (code == null) return null;
  return EU_CODES.has(code) ? new Set([code, "eu"]) : new Set([code]);
}

// Whether a source or call listing these applicant regions suits the reader.
export function servesReader(applicantRegions, readerRegions) {
  const wanted = new Set(iterate(truthy(applicantRegions) ? applicantRegions : [])
    .filter((region) => strip(pyStr(region))).map((region) => casefold(pyStr(region))));
  if (!wanted.size || readerRegions == null || wanted.has("international")) return true;
  return [...wanted].some((region) => readerRegions.has(region));
}

// ---- Eligibility (assess_opportunity) --------------------------------------------------

const INSTITUTION_KINDS = ["university", "nonprofit", "company", "government", "individual"];
const TYPE_FAMILIES = {
  grant: ["grant", "cooperative agreement", "funding opportunity"],
  fellowship: ["fellowship", "scholarship", "training", "career development"],
  award: ["award", "prize"],
  "travel support": ["travel", "accessibility grant", "bursary"],
};

function applicantTagKind(tag) {
  if (tag.includes("other than institutions of higher education")) return "nonprofit";
  if (["higher education", "university", "college"].some((w) => tag.includes(w))) return "university";
  if (["government", "tribal", "housing authorit", "school district"].some((w) => tag.includes(w))) return null;
  if (tag.includes("nonprofit") || tag.includes("non-profit")) return "nonprofit";
  if (["small business", "for profit", "for-profit", "business"].some((w) => tag.includes(w))) return "company";
  if (tag.includes("individual")) return "individual";
  return null;
}

function selectedTypeMatches(selected, actual) {
  if (!selected.length || !truthy(actual)) return true;
  const normalized = casefold(pyStr(actual)).replace(/_/g, " ");
  for (const choice of selected) {
    const wanted = casefold(choice).replace(/_/g, " ");
    if (normalized.includes(wanted) || wanted.includes(normalized)) return true;
    for (const [family, members] of Object.entries(TYPE_FAMILIES)) {
      if (wanted === family && members.some((member) => normalized.includes(member))) return true;
    }
  }
  return false;
}

function regionMatches(selected, location) {
  if (!selected.length || !location) return true;
  const normalized = casefold(location);
  for (const choice of selected) {
    const wanted = casefold(choice).replace(/_/g, " ");
    if (wanted === "online") continue;
    if (normalized.includes(wanted)) return true;
    // Whole words only: "uk" must not match Fukuoka, nor "india" Indiana.
    if ((MARKER_PATTERNS[wanted] || []).some((pattern) => pattern.test(normalized))) return true;
  }
  return false;
}

// Only short affirmative clauses justify exclusion.
const DOMESTIC_ONLY = new RegExp(String.raw`(?:^|[.;]\s*)`
  + String.raw`(?:(?:applicants|applications|institutions|organizations|eligibility) (?:must be|are|is) )?`
  + String.raw`(?:domestic only|u\.s\. only|united states only)\s*(?:[.;]|(?=\n?$))`, "u");

const result = (actionable, eligibility, reason) => ({ actionable, eligibility, reason });

/**
 * Apply only explicit status, timing, type and institution constraints.
 * metadata: the item's metadata; profile: loadOpportunityProfile's result;
 * today: the reader's local date ("YYYY-MM-DD"). Returns {actionable,
 * eligibility: "likely" | "unknown" | "unlikely", reason}.
 */
export function assessOpportunity(metadata, profile, { today } = {}) {
  const md = isObject(metadata) ? metadata : {};
  const now = todayNumber(today);
  const status = casefold(text(md.status) || "unknown");
  if (["closed", "cancelled", "canceled", "archived"].includes(status)) return result(false, "unknown", `status is ${status}`);

  const sectionType = casefold(text(md.record_type) || "opportunity");
  const lead = profile.minimum_lead_days;
  const deadline = isoDate(md.deadline);
  if (deadline != null) {
    const daysLeft = deadline - now;
    if (daysLeft < 0) return result(false, "unknown", "deadline has passed");
    if (daysLeft < lead) return result(false, "unknown", `only ${daysLeft} days remain; below preferred lead time`);
  }
  // A stored notice can outlive its announcement.
  const expires = isoDate(md.expires);
  if (expires != null && expires < now) return result(false, "unknown", "announcement has expired");

  const isEvent = sectionType === "event";
  if (isEvent) {
    const start = isoDate(md.event_start);
    if (start != null) {
      const daysUntil = start - now;
      if (daysUntil < 0) return result(false, "unknown", "event has passed");
      if (daysUntil < lead) return result(false, "unknown", `only ${daysUntil} days remain; below preferred lead time`);
    }
  }

  const selectedTypes = isEvent ? profile.event_types : profile.opportunity_types;
  if (!selectedTypeMatches(selectedTypes, isEvent ? md.event_type : md.opportunity_type)) {
    return result(false, "unknown", "type is outside preferences");
  }
  if (isEvent) {
    if (!selectedTypeMatches(profile.event_formats, md.format)) return result(false, "unknown", "format is outside preferences");
    const location = text(md.location);
    if (md.format !== "online" && !regionMatches(profile.event_regions, location)) {
      return result(false, "unknown", "location is outside preferences");
    }
    return result(true, "unknown", "verify event requirements");
  }

  if (!servesReader(md.applicant_regions, fundingRegions(profile.country))) {
    return result(false, "unlikely", "open to applicants in other countries");
  }
  const country = countryCode(profile.country);
  const isUs = country === "us";
  const domesticOnly = DOMESTIC_ONLY.test(casefold(text(md.eligibility_description)));
  if (country != null && !isUs && domesticOnly) return result(false, "unlikely", "country is outside eligibility");

  const tags = iterate(truthy(md.eligibility_tags) ? md.eligibility_tags : [])
    .filter((tag) => strip(pyStr(tag))).map((tag) => casefold(pyStr(tag)));
  if (!tags.length) return result(true, "unknown", "verify official eligibility");

  const official = md.official === true;
  if (tags.some((tag) => tag.includes("unrestricted") || tag.includes("all applicant"))) {
    if (!isUs) return result(true, "unknown", "country eligibility needs review");
    if (official) return result(true, "likely", "call is open to broad applicant types");
    return result(true, "unknown", "verify eligibility on the official source");
  }
  // Grants.gov "Others (see text ...)"; not the "other than ..." in nonprofit types.
  if (tags.every((tag) => (tag.startsWith("other") && !tag.startsWith("other than")) || tag.includes("see text"))) {
    return result(true, "unknown", "official eligibility text needs review");
  }
  const institution = casefold(profile.institution_type);
  const kind = INSTITUTION_KINDS.find((key) => institution.includes(key)) ?? null;
  if (kind == null || kind === "government") return result(true, "unknown", "institution type needs review");
  if (tags.some((tag) => applicantTagKind(tag) === kind)) {
    // Applicant types do not establish country eligibility.
    if (!isUs) return result(true, "unknown", "country eligibility needs review");
    if (!official) return result(true, "unknown", "verify eligibility on the official source");
    return result(true, "likely", "institution type appears eligible");
  }
  if (tags.some((tag) => tag.includes("individual"))) return result(true, "unknown", "individual eligibility needs review");
  return result(false, "unlikely", "institution type is not listed");
}

// ---- Card facts (opportunity_display) --------------------------------------------------

const GENERIC_REASONS = new Set(["verify official eligibility", "verify event requirements", "Check official requirements",
  "verify eligibility on the official source"]);
const SYMBOLS = { USD: "$", GBP: "£", EUR: "€" };

// f"{value:,.0f}": round half to even, thousands separated by commas.
function grouped(value) {
  const n = Math.abs(value), whole = Math.floor(n), frac = n - whole;
  const rounded = frac > 0.5 || (frac === 0.5 && whole % 2 === 1) ? whole + 1 : whole;
  const digits = BigInt(rounded).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return (value < 0 || Object.is(value, -0) ? "-" : "") + digits;
}

/**
 * The compact card facts for a funding call or event, as web.py shows them:
 * {kind, status, deadline, amount, eligibility, eligibility_reason,
 * eligibility_note, event_dates, location, format, official}. profile may be
 * null ("needs verification" throughout); today defaults to this device's date.
 */
export function opportunityDisplay(metadata, profile = null, section = "", { today } = {}) {
  const md = isObject(metadata) ? metadata : {};
  const money = (value) => {
    if (typeof value !== "number" && typeof value !== "boolean") return "";
    const currency = text(md.currency).toUpperCase();
    const prefix = SYMBOLS[currency] || (currency ? `${currency} ` : "");
    return `${prefix}${grouped(Number(value))}`;
  };
  const min = money(md.amount_min), max = money(md.amount_max);
  const amount = min && max ? (min === max ? min : `${min}–${max}`)
    : max ? `Up to ${max}` : min ? `From ${min}` : "Amount not stated";
  const start = text(md.event_start), end = text(md.event_end);
  const eventDates = !end || end === start ? start : `${start}–${end}`;
  const assessment = profile ? assessOpportunity(md, profile, { today }) : null;
  const eligibility = assessment?.eligibility === "likely" ? "Potentially eligible" : "Eligibility needs verification";
  let deadline = text(md.deadline);
  if (!deadline && truthy(md.expires)) deadline = `See the announcement for due dates (expires ${pyStr(md.expires)})`;
  else if (!deadline && text(md.status) === "recurring") deadline = "Recurring call; see the official page for this round";
  const recordType = text(md.record_type);
  const reason = assessment ? assessment.reason : "Check official requirements";
  return {
    // Fellowship and award calls share Events & Calls with events but show funding facts.
    kind: ["event", "call"].includes(recordType) ? recordType : section === "events" ? "event" : "funding",
    status: title((text(md.status) || "unknown").replace(/_/g, " ")),
    deadline: deadline || "Not stated",
    amount,
    eligibility,
    eligibility_reason: reason,
    eligibility_note: GENERIC_REASONS.has(reason) ? "" : reason,
    event_dates: eventDates,
    location: text(md.location) || "Not stated",
    format: title(text(md.format).replace(/_/g, " ")),
    official: truthy(md.official) ? "Verified official source" : "Verify source",
  };
}

// The private profile text whose embedding nudges funding and events
// (pipeline._apply_opportunity_profile_relevance): embed it as a query.
export function opportunityContext(profile) {
  return [profile.career_stage, profile.institution_type, profile.country, profile.applicant_role,
    profile.opportunity_types.join(" "), profile.event_types.join(" "), profile.event_regions.join(" "),
    profile.event_formats.join(" ")].filter(Boolean).join(" ");
}

// ---- Sources and calls for one reader (pipeline._fetched_sources, _route_calls) ------

/**
 * Each source's section for this reader, or null when the brew would not fetch
 * it: a fellowship/award source (`calls`) fills Events & Calls when it is on,
 * else Funding; a switched-off section is not fetched; with the reader's
 * profile, funding sources for other countries are left out (_reader_sources).
 * specs: [{name, section, kind, calls, applicant_regions}];
 * enabled(section) -> bool. Returns Map name -> section | null.
 */
export function readerSourceSections(specs, enabled, profile = null) {
  const out = new Map();
  const live = [];
  for (const spec of specs) {
    let section = spec.section || "research";
    // The installed app's own sources (local_only): never fetched here.
    if (isAppOnly(spec)) { out.set(spec.name, null); continue; }
    if (spec.calls) section = ["events", "opportunities"].find((name) => enabled(name)) ?? null;
    if (section != null && !enabled(section)) section = null;
    out.set(spec.name, section);
    if (section != null) live.push(spec);
  }
  if (profile && live.some((spec) => truthy(spec.applicant_regions))) {
    const regions = fundingRegions(profile.country);
    for (const spec of live) if (!servesReader(spec.applicant_regions, regions)) out.set(spec.name, null);
  }
  return out;
}

// Sources the installed app fetches but a browser may not (local_only).
export const isAppOnly = (spec) => Boolean(spec?.local_only) || spec?.fetch === "local";
// Sources read from files bundled with the app; they never count as a provider that answered.
export const isBundled = (spec) => spec?.fetch === "bundled" || BUNDLED_SOURCE_KINDS.has(spec?.kind || "");

// Whether an item is a call: fellowships and awards list in Events & Calls
// when it is on. The feed marks the calls it routed (`call: true`).
export function isCall(item, spec) {
  const md = isObject(item.metadata) ? item.metadata : {};
  return DEADLINE_SECTIONS.has(item.section) && md.record_type !== "event"
    && (item.call === true || Boolean(spec?.calls)
      || CALL_TYPES.has(casefold(text(md.opportunity_type)).replace(/ /g, "_")));
}

// _route_calls for one item: a call moves to Events & Calls (or Funding) and is
// marked record_type "call". Other items are returned as they are.
export function routeCall(item, spec, eventsOn) {
  if (!isCall(item, spec)) return item;
  return { ...item, section: eventsOn ? "events" : "opportunities",
    metadata: { ...(isObject(item.metadata) ? item.metadata : {}), record_type: "call" } };
}
