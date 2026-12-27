// Funding calls the reader fetches from the browser: Grants.gov (search2 and
// fetchOpportunity), the NIH Guide and the EU Funding & Tenders portal. The
// requests, budgets, retries and parsing follow the brew's adapters
// (ingest/grants_gov.py, ingest/nih_guide.py, ingest/eu_funding.py), and the
// rows are the brew's ingest rows after pipeline._route_calls.
//
// What leaves the browser: the reader's research keywords (to Grants.gov and
// the NIH Guide, for the profile-driven sources), the shipped fellowship
// vocabulary, and the official ids of the calls found. Nothing else.
//
// The request shapes are CORS "simple" requests, as the brew's adapters send
// them: Grants.gov takes its JSON body as text/plain (its gateway refuses the
// preflight a JSON content type would need), the EU portal takes multipart
// parts, and the NIH Guide a plain GET. The caller strips the User-Agent
// (worker.searchFetch); browsers refuse to set it.
import { casefold } from "./text.mjs";
import { byProvider, compareStrings, profileSearchTermGroups, pyIso } from "./searches.mjs";

const DAY = 86400000;
export const FUNDING_KINDS = Object.freeze(["grants_gov", "nih_guide", "eu_funding"]);
export const DEADLINE_SECTIONS = Object.freeze(["opportunities", "events"]);
// opportunities.CALL_TYPES: fellowships and awards are calls.
export const CALL_TYPES = Object.freeze(["fellowship", "award", "prize", "travel_support"]);
const DEFAULT_LOOKAHEAD_DAYS = 180; // models.SourceSpec.lookahead_days
const ABSTRACT_MAX = 16000; // models.Item._cap_abstract
const USER_AGENT = "dailydigest/0.1";

// ---- Python value semantics ----------------------------------------------------

const isDict = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const truthy = (v) => (Array.isArray(v) ? v.length > 0 : isDict(v) ? Object.keys(v).length > 0 : Boolean(v));
const or = (...values) => values.find(truthy) ?? values[values.length - 1];
const pyType = (v) => (v == null ? "NoneType" : Array.isArray(v) ? "list" : typeof v === "string" ? "str"
  : typeof v === "boolean" ? "bool" : typeof v === "number" ? (Number.isInteger(v) ? "int" : "float") : "dict");

// An error as the brew reports it: "<Python exception name>: <message>".
class PyError extends Error {
  constructor(pyName, message) {
    super(message);
    this.pyName = pyName;
  }
  toString() { return `${this.pyName}: ${this.message}`; }
}
const describe = (error) => (error instanceof PyError ? error.toString()
  : `${error?.name || "Error"}: ${error?.message ?? error}`);
const cut = (text, n = 200) => Array.from(text).slice(0, n).join("");

// dict.get on a decoded JSON value; anything else raises as Python would.
function get(value, key) {
  if (!isDict(value)) throw new PyError("AttributeError", `'${pyType(value)}' object has no attribute 'get'`);
  return value[key];
}

// str() of a decoded JSON value.
function pyStr(v) {
  if (v == null) return "None";
  if (typeof v === "boolean") return v ? "True" : "False";
  if (typeof v === "string") return v;
  if (typeof v === "number") return String(v);
  return JSON.stringify(v);
}
const text = (v) => (truthy(v) ? pyStr(v) : ""); // str(value or "")

// Iterating a JSON value: a list, a string's characters or a dict's keys.
function iter(v) {
  if (Array.isArray(v)) return v;
  if (typeof v === "string") return [...v];
  if (isDict(v)) return Object.keys(v);
  throw new PyError("TypeError", `'${pyType(v)}' object is not iterable`);
}

// Python's whitespace (str.isspace, and \s in a str pattern).
const WS = [[0x9, 0xd], [0x1c, 0x20], [0x85], [0xa0], [0x1680], [0x2000, 0x200a], [0x2028, 0x2029], [0x202f], [0x205f],
  [0x3000]].map(([a, b]) => (b ? `\\u{${a.toString(16)}}-\\u{${b.toString(16)}}` : `\\u{${a.toString(16)}}`)).join("");
const WS_RUN = new RegExp(`[${WS}]+`, "gu");
const WS_EDGES = new RegExp(`^[${WS}]+|[${WS}]+$`, "gu");
const WS_CHAR = new RegExp(`^[${WS}]$`, "u");
export const pyStrip = (s) => s.replace(WS_EDGES, "");
const codepoints = (s, n) => Array.from(s).slice(0, n).join("");

// ---- html.unescape -------------------------------------------------------------

let entities = null;
function entityTable() {
  if (entities) return entities;
  entities = new Map();
  for (const entry of HTML5_ENTITIES.split(",")) {
    const [name, hex] = entry.split(":");
    entities.set(`${name};`, String.fromCodePoint(...hex.split(".").map((h) => parseInt(h, 16))));
  }
  for (const name of LEGACY_ENTITIES.split(",")) entities.set(name, entities.get(`${name};`));
  return entities;
}
const INVALID_CHARREFS = new Map([[0x00, "�"], [0x0d, "\r"], [0x80, "€"], [0x81, "\x81"], [0x82, "‚"],
  [0x83, "ƒ"], [0x84, "„"], [0x85, "…"], [0x86, "†"], [0x87, "‡"], [0x88, "ˆ"],
  [0x89, "‰"], [0x8a, "Š"], [0x8b, "‹"], [0x8c, "Œ"], [0x8d, "\x8d"], [0x8e, "Ž"],
  [0x8f, "\x8f"], [0x90, "\x90"], [0x91, "‘"], [0x92, "’"], [0x93, "“"], [0x94, "”"],
  [0x95, "•"], [0x96, "–"], [0x97, "—"], [0x98, "˜"], [0x99, "™"], [0x9a, "š"],
  [0x9b, "›"], [0x9c, "œ"], [0x9d, "\x9d"], [0x9e, "ž"], [0x9f, "Ÿ"]]);
function invalidCodepoint(n) {
  return (n >= 0x1 && n <= 0x8) || n === 0xb || (n >= 0xe && n <= 0x1f) || (n >= 0x7f && n <= 0x9f)
    || (n >= 0xfdd0 && n <= 0xfdef) || (n & 0xfffe) === 0xfffe;
}
const CHARREF = /&(#[0-9]+;?|#[xX][0-9a-fA-F]+;?|[^\t\n\f <&#;]{1,32};?)/gu;

export function htmlUnescape(s) {
  if (!s.includes("&")) return s;
  return s.replace(CHARREF, (_, ref) => {
    if (ref[0] === "#") {
      const hex = ref[1] === "x" || ref[1] === "X";
      const digits = ref.slice(hex ? 2 : 1).replace(/;+$/, "");
      const num = hex ? parseInt(digits, 16) : Number(digits);
      if (INVALID_CHARREFS.has(num)) return INVALID_CHARREFS.get(num);
      if ((num >= 0xd800 && num <= 0xdfff) || num > 0x10ffff) return "�";
      if (invalidCodepoint(num) && num <= 0x10ffff) return "";
      return String.fromCodePoint(num);
    }
    const table = entityTable();
    if (table.has(ref)) return table.get(ref);
    const chars = Array.from(ref);
    for (let x = chars.length - 1; x > 1; x--) {
      const prefix = chars.slice(0, x).join("");
      if (table.has(prefix)) return table.get(prefix) + chars.slice(x).join("");
    }
    return `&${ref}`;
  });
}

// grants_gov._plain_text and nih_guide._plain: tags out, entities decoded,
// whitespace collapsed.
export const plainText = (value) => pyStrip(htmlUnescape(text(value).replace(/<[^>]+>/g, " ")).replace(WS_RUN, " "));

// ---- Dates ---------------------------------------------------------------------

const leap = (y) => y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
const monthDays = (y, m) => [31, leap(y) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1];
const pad = (n, w) => String(n).padStart(w, "0");
const isoDay = ({ y, m, d }) => `${pad(y, 4)}-${pad(m, 2)}-${pad(d, 2)}`;
function daysFromCivil(y, m, d) { // days since 1970-01-01, proleptic Gregorian
  y -= m <= 2 ? 1 : 0;
  const era = Math.floor(y / 400), yoe = y - era * 400;
  const doy = Math.floor((153 * (m + (m > 2 ? -3 : 9)) + 2) / 5) + d - 1;
  return era * 146097 + yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy - 719468;
}
function civilFromDays(z) {
  z += 719468;
  const era = Math.floor(z / 146097), doe = z - era * 146097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153), d = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const m = mp + (mp < 10 ? 3 : -9);
  return { y: yoe + era * 400 + (m <= 2 ? 1 : 0), m, d };
}
const isoAddDays = (day, n) => isoDay(civilFromDays(daysFromCivil(+day.slice(0, 4), +day.slice(5, 7), +day.slice(8, 10)) + n));
const utcDay = (ms) => isoDay(civilFromDays(Math.floor(ms / DAY)));
// datetime.combine(day, midnight, UTC) as a UTC instant.
const dayMs = (day) => (day ? daysFromCivil(+day.slice(0, 4), +day.slice(5, 7), +day.slice(8, 10)) * DAY : null);

// nih_guide._date / eu_funding._date: a leading YYYY-MM-DD that is a real day.
export function isoPrefixDate(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(text(value));
  if (!match) return null;
  const [y, m, d] = match.slice(1).map(Number);
  return y >= 1 && m >= 1 && m <= 12 && d >= 1 && d <= monthDays(y, m) ? isoDay({ y, m, d }) : null;
}

// ---- dateutil.parser.parse(fuzzy=True, ignoretz=True), default parserinfo -------

class Fail extends Error {} // the IndexError/ValueError dateutil turns into "no date"
const fail = () => { throw new Fail(); };
const table = (groups) => new Map(groups.flatMap((names, i) => names.map((name) => [name, i])));
const JUMP = new Set([" ", ".", ",", ";", "-", "/", "'", "at", "on", "and", "ad", "m", "t", "of", "st", "nd", "rd", "th"]);
const WEEKDAYS = table([["mon", "monday"], ["tue", "tuesday"], ["wed", "wednesday"], ["thu", "thursday"],
  ["fri", "friday"], ["sat", "saturday"], ["sun", "sunday"]]);
const MONTHS = table([["jan", "january"], ["feb", "february"], ["mar", "march"], ["apr", "april"], ["may"],
  ["jun", "june"], ["jul", "july"], ["aug", "august"], ["sep", "sept", "september"], ["oct", "october"],
  ["nov", "november"], ["dec", "december"]]);
const HMS = table([["h", "hour", "hours"], ["m", "minute", "minutes"], ["s", "second", "seconds"]]);
const AMPM = table([["am", "a"], ["pm", "p"]]);
const UTCZONE = ["UTC", "GMT", "Z", "z"];
const lookup = (map, name) => (map.has(name.toLowerCase()) ? map.get(name.toLowerCase()) : null);
const jump = (name) => JUMP.has(name.toLowerCase());
const weekday = (name) => lookup(WEEKDAYS, name);
const monthOf = (name) => (lookup(MONTHS, name) === null ? null : lookup(MONTHS, name) + 1);
const hms = (name) => lookup(HMS, name);
const ampm = (name) => lookup(AMPM, name);
const pertain = (name) => name.toLowerCase() === "of";
const utczone = (name) => ["utc", "gmt", "z"].includes(name.toLowerCase());
const tzoffset = (name) => (["utc", "gmt", "z"].includes(name) ? 0 : null);
const isDigits = (s) => /^[0-9]+$/.test(s);
const isAlpha = (c) => /^\p{L}$/u.test(c);
// Python float() of a token, else null.
const pyFloat = (s) => (/^[+-]?(?:(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?|inf|infinity|nan)$/i.test(pyStrip(s))
  ? Number(pyStrip(s).replace(/^([+-]?)inf(inity)?$/i, "$1Infinity")) : null);
// Python Decimal() of a token that must be finite.
const decimal = (s) => (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(pyStrip(s)) ? Number(pyStrip(s)) : fail());
// Python int() of a string, or of a number (truncating).
const int = (v) => (typeof v === "number" ? Math.trunc(v) : /^[+-]?\d+(?:_\d+)*$/.test(pyStrip(v))
  ? Number(pyStrip(v).replaceAll("_", "")) : fail());
const at = (l, k) => (k < l.length ? l[k] : fail());

// _timelex.split
export function timelex(input) {
  const chars = [...input].filter((c) => c !== "\0");
  const isNum = (c) => c >= "0" && c <= "9";
  const out = [], stack = [];
  let pos = 0;
  for (;;) {
    if (stack.length) { out.push(stack.shift()); continue; }
    let seenLetters = false, token = null, state = null;
    while (pos < chars.length) {
      const c = chars[pos++];
      if (!state) {
        token = c;
        if (isAlpha(c)) state = "a";
        else if (isNum(c)) state = "0";
        else { if (WS_CHAR.test(c)) token = " "; break; }
      } else if (state === "a") {
        seenLetters = true;
        if (isAlpha(c)) token += c;
        else if (c === ".") { token += c; state = "a."; } else { pos--; break; }
      } else if (state === "0") {
        if (isNum(c)) token += c;
        else if (c === "." || (c === "," && token.length >= 2)) { token += c; state = "0."; } else { pos--; break; }
      } else if (state === "a.") {
        seenLetters = true;
        if (c === "." || isAlpha(c)) token += c;
        else if (isNum(c) && token.endsWith(".")) { token += c; state = "0."; } else { pos--; break; }
      } else if (state === "0.") {
        if (c === "." || isNum(c)) token += c;
        else if (isAlpha(c) && token.endsWith(".")) { token += c; state = "a."; } else { pos--; break; }
      }
    }
    if (token === null) return out;
    if ((state === "a." || state === "0.") && (seenLetters || token.split(".").length > 2 || /[.,]$/.test(token))) {
      const parts = token.split(/([.,])/);
      token = parts[0];
      for (const part of parts.slice(1)) if (part) stack.push(part);
    }
    if (state === "0." && !token.includes(".")) token = token.replaceAll(",", ".");
    out.push(token);
  }
}

class YMD {
  constructor() { this.values = []; this.century = false; this.d = null; this.m = null; this.y = null; }
  get length() { return this.values.length; }
  couldBeDay(value) {
    if (this.d !== null) return false;
    if (this.m === null) return value >= 1 && value <= 31;
    const month = this.values[this.m];
    return value >= 1 && value <= monthDays(this.y === null ? 2000 : this.values[this.y], month);
  }
  append(val, label = null) {
    if (typeof val === "string" ? isDigits(val) && val.length > 2 : val > 100) {
      this.century = true;
      if (label !== null && label !== "Y") fail();
      label = "Y";
    }
    this.values.push(int(val));
    const last = this.values.length - 1;
    if (label === "M") { if (this.m !== null) fail(); this.m = last; }
    else if (label === "D") { if (this.d !== null) fail(); this.d = last; }
    else if (label === "Y") { if (this.y !== null) fail(); this.y = last; }
  }
  resolve() {
    const v = this.values, n = v.length;
    const strids = Object.fromEntries([["y", this.y], ["m", this.m], ["d", this.d]].filter(([, i]) => i !== null));
    const count = Object.keys(strids).length;
    if ((n === count && n > 0) || (n === 3 && count === 2)) {
      if (n === 3 && count === 2) {
        const used = Object.values(strids);
        strids[["y", "m", "d"].find((k) => !(k in strids))] = [0, 1, 2].find((i) => !used.includes(i));
      }
      return [v[strids.y] ?? null, v[strids.m] ?? null, v[strids.d] ?? null];
    }
    let year = null, month = null, day = null;
    const mi = this.m;
    if (n > 3) fail();
    else if (n === 1 || (mi !== null && n === 2)) {
      let other;
      if (mi !== null) { month = v[mi]; other = v[(mi - 1 + n) % n]; } else other = v[0];
      if (n > 1 || mi === null) { if (other > 31) year = other; else day = other; }
    } else if (n === 2) {
      if (v[0] > 31) [year, month] = v;
      else if (v[1] > 31) [month, year] = v;
      else [month, day] = v;
    } else if (n === 3) {
      if (mi === 0) { if (v[1] > 31) [month, year, day] = v; else [month, day, year] = v; }
      else if (mi === 1) { if (v[0] > 31) [year, month, day] = v; else [day, month, year] = v; }
      else if (mi === 2) { if (v[1] > 31) [day, year, month] = v; else [year, day, month] = v; }
      else if (v[0] > 31 || this.y === 0) [year, month, day] = v;
      else if (v[0] > 12) [day, month, year] = v;
      else [month, day, year] = v;
    }
    return [year, month, day];
  }
}

const adjustAmpm = (hour, flag) => (hour < 12 && flag === 1 ? hour + 12 : hour === 12 && flag === 0 ? 0 : hour);
const couldBeTzname = (res, tzname, offset, token) => res.hour !== null && tzname === null && offset === null
  && [...token].length <= 5 && (/^[A-Z]+$/.test(token) || UTCZONE.includes(token));
function minSec(value) {
  const frac = value % 1;
  return [Math.trunc(value), frac ? Math.trunc(60 * frac) : null];
}
function parseMs(value) {
  if (!value.includes(".")) return [int(value), 0];
  const parts = value.split(".");
  if (parts.length !== 2) fail();
  return [int(parts[0]), int(parts[1].padEnd(6, "0").slice(0, 6))];
}
function findHmsIndex(idx, l) {
  const n = l.length;
  if (idx + 1 < n && hms(l[idx + 1]) !== null) return idx + 1;
  if (idx + 2 < n && l[idx + 1] === " " && hms(l[idx + 2]) !== null) return idx + 2;
  if (idx > 0 && hms(l[idx - 1]) !== null) return idx - 1;
  if (idx > 1 && idx === n - 1 && l[idx - 1] === " " && hms(l[idx - 2]) !== null) return idx - 2;
  return null;
}

function numericToken(l, idx, ymd, res) {
  const repr = l[idx], n = l.length;
  let value = decimal(repr);
  const len = repr.length;
  if (ymd.length === 3 && (len === 2 || len === 4) && res.hour === null
      && (idx + 1 >= n || (l[idx + 1] !== ":" && hms(l[idx + 1]) === null))) {
    res.hour = int(repr.slice(0, 2));
    if (len === 4) res.minute = int(repr.slice(2));
  } else if (len === 6 || (len > 6 && repr.indexOf(".") === 6)) {
    if (!ymd.length && !repr.includes(".")) {
      ymd.append(repr.slice(0, 2)); ymd.append(repr.slice(2, 4)); ymd.append(repr.slice(4));
    } else {
      res.hour = int(repr.slice(0, 2));
      res.minute = int(repr.slice(2, 4));
      [res.second, res.microsecond] = parseMs(repr.slice(4));
    }
  } else if (len === 8 || len === 12 || len === 14) {
    ymd.append(repr.slice(0, 4), "Y"); ymd.append(repr.slice(4, 6)); ymd.append(repr.slice(6, 8));
    if (len > 8) {
      res.hour = int(repr.slice(8, 10));
      res.minute = int(repr.slice(10, 12));
      if (len > 12) res.second = int(repr.slice(12));
    }
  } else if (findHmsIndex(idx, l) !== null) {
    const label = findHmsIndex(idx, l);
    let unit;
    if (label > idx) { unit = hms(l[label]); idx = label; } else unit = hms(l[label]) + 1;
    if (unit === 0) {
      res.hour = Math.trunc(value);
      if (value % 1) res.minute = Math.trunc(60 * (value % 1));
    } else if (unit === 1) [res.minute, res.second] = minSec(value);
    else if (unit === 2) [res.second, res.microsecond] = parseMs(repr);
  } else if (idx + 2 < n && l[idx + 1] === ":") {
    res.hour = Math.trunc(value);
    value = decimal(l[idx + 2]);
    [res.minute, res.second] = minSec(value);
    if (idx + 4 < n && l[idx + 3] === ":") {
      [res.second, res.microsecond] = parseMs(l[idx + 4]);
      idx += 2;
    }
    idx += 2;
  } else if (idx + 1 < n && ["-", "/", "."].includes(l[idx + 1])) {
    const sep = l[idx + 1];
    ymd.append(repr);
    if (idx + 2 < n && !jump(l[idx + 2])) {
      if (isDigits(l[idx + 2])) ymd.append(l[idx + 2]);
      else {
        const month = monthOf(l[idx + 2]);
        if (month === null) fail();
        ymd.append(month, "M");
      }
      if (idx + 3 < n && l[idx + 3] === sep) {
        const month = monthOf(at(l, idx + 4));
        if (month !== null) ymd.append(month, "M"); else ymd.append(l[idx + 4]);
        idx += 2;
      }
      idx += 1;
    }
    idx += 1;
  } else if (idx + 1 >= n || jump(l[idx + 1])) {
    if (idx + 2 < n && ampm(l[idx + 2]) !== null) {
      res.hour = adjustAmpm(Math.trunc(value), ampm(l[idx + 2]));
      idx += 1;
    } else ymd.append(value);
    idx += 1;
  } else if (ampm(l[idx + 1]) !== null && value >= 0 && value < 24) {
    res.hour = adjustAmpm(Math.trunc(value), ampm(l[idx + 1]));
    idx += 1;
  } else if (ymd.couldBeDay(value)) ymd.append(value);
  return idx;
}

// parser._parse with fuzzy=True: the fields found, or null where dateutil
// gives up (its ValueError/IndexError).
function parseFields(timestr, currentYear) {
  const res = { year: null, month: null, day: null, weekday: null, hour: null, minute: null, second: null,
    microsecond: null, tzname: null, tzoffset: null, ampm: null };
  const l = timelex(timestr), n = l.length, ymd = new YMD();
  try {
    for (let i = 0; i < n; i++) {
      const token = l[i];
      if (pyFloat(token) !== null) {
        i = numericToken(l, i, ymd, res);
      } else if (weekday(token) !== null) {
        res.weekday = weekday(token);
      } else if (monthOf(token) !== null) {
        ymd.append(monthOf(token), "M");
        if (i + 1 < n) {
          if (l[i + 1] === "-" || l[i + 1] === "/") {
            const sep = l[i + 1];
            ymd.append(at(l, i + 2));
            if (i + 3 < n && l[i + 3] === sep) { ymd.append(at(l, i + 4)); i += 2; }
            i += 2;
          } else if (i + 4 < n && l[i + 1] === " " && l[i + 3] === " " && pertain(l[i + 2])) {
            if (isDigits(l[i + 4])) {
              let year = int(l[i + 4]);
              year = convertYear(year, false, currentYear);
              ymd.append(String(year), "Y");
            }
            i += 4;
          }
        }
      } else if (ampm(token) !== null) {
        const flag = ampm(token);
        if (res.ampm === null && res.hour !== null && res.hour >= 0 && res.hour <= 12) {
          res.hour = adjustAmpm(res.hour, flag);
          res.ampm = flag;
        }
      } else if (couldBeTzname(res, res.tzname, res.tzoffset, token)) {
        res.tzname = token;
        res.tzoffset = tzoffset(token);
        if (i + 1 < n && (l[i + 1] === "+" || l[i + 1] === "-")) {
          l[i + 1] = l[i + 1] === "+" ? "-" : "+";
          res.tzoffset = null;
          if (utczone(res.tzname)) res.tzname = null;
        }
      } else if (res.hour !== null && (token === "+" || token === "-")) {
        const signal = token === "+" ? 1 : -1;
        const next = at(l, i + 1), len = [...next].length;
        let hourOffset, minOffset;
        if (len === 4) { hourOffset = int(next.slice(0, 2)); minOffset = int(next.slice(2)); }
        else if (i + 2 < n && l[i + 2] === ":") { hourOffset = int(next); minOffset = int(at(l, i + 3)); i += 2; }
        else if (len <= 2) { hourOffset = int(next.slice(0, 2)); minOffset = 0; }
        else fail();
        res.tzoffset = signal * (hourOffset * 3600 + minOffset * 60);
        if (i + 5 < n && jump(l[i + 2]) && l[i + 3] === "(" && l[i + 5] === ")" && [...l[i + 4]].length >= 3
            && couldBeTzname(res, res.tzname, null, l[i + 4])) {
          res.tzname = l[i + 4];
          i += 4;
        }
        i += 1;
      }
      // Anything else is skipped: fuzzy parsing.
    }
    [res.year, res.month, res.day] = ymd.resolve();
  } catch (error) {
    if (error instanceof Fail) return null;
    throw error;
  }
  if (res.year !== null) res.year = convertYear(res.year, ymd.century, currentYear);
  return res;
}

// parserinfo.convertyear: a two-digit year within 50 years of the current one.
function convertYear(year, centurySpecified, currentYear) {
  if (year < 100 && !centurySpecified) {
    year += Math.floor(currentYear / 100) * 100;
    if (year >= currentYear + 50) year -= 100;
    else if (year < currentYear - 50) year += 100;
  }
  return year;
}

// parser._build_naive (date part) with a default date; null where datetime
// would refuse the fields.
function buildDate(res, def) {
  const y = res.year ?? def.y, m = res.month ?? def.m, d = res.day ?? def.d;
  const valid = (v, lo, hi) => v === null || (v >= lo && v <= hi);
  if (!(y >= 1 && y <= 9999 && m >= 1 && m <= 12 && d >= 1 && d <= monthDays(y, m))
      || !valid(res.hour, 0, 23) || !valid(res.minute, 0, 59) || !valid(res.second, 0, 59)
      || !valid(res.microsecond, 0, 999999)) return null;
  let days = daysFromCivil(y, m, d);
  if (res.weekday !== null && !res.day) days += (res.weekday - ((days % 7 + 10) % 7) + 7) % 7;
  const out = civilFromDays(days);
  return out.y > 9999 ? null : isoDay(out);
}

// grants_gov._date: the one complete calendar date a text states, else null.
// Parsed with two unrelated defaults; a date that keeps either default's day,
// month or year was incomplete ("on the listed due date", "30 days prior").
// `currentYear` places two-digit years (dateutil uses the local clock's year).
export function statedDate(value, currentYear) {
  const raw = pyStrip(text(value));
  if (!raw) return null;
  const res = parseFields(raw, currentYear);
  if (res === null || Object.values(res).every((v) => v === null)) return null;
  const first = buildDate(res, { y: 1901, m: 1, d: 1 });
  const second = buildDate(res, { y: 1902, m: 2, d: 2 });
  return first !== null && first === second ? first : null;
}

// Match grants_gov._past_round without turning a list of dates into one deadline.
function pastRound(title, synopsis, year) {
  const text = plainText(synopsis.responseDateDesc);
  const updated = statedDate(synopsis.lastUpdatedDate || synopsis.postingDate, year);
  if (!updated || +updated.slice(0, 4) >= year || !/\b20[0-9]{2}\b/.test(title)) return false;
  if (/rolling|ongoing|any\s*time|each year|annually|until further notice|superseded|extended|reopen/i.test(text)) return false;
  const dates = text.match(/(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]* [0-9]{1,2}, 20[0-9]{2}\b/gi);
  return dates?.length >= 2 && (title + " " + text).match(/\b20[0-9]{2}\b/g).every(y => +y < year);
}

// ---- Requests: tenacity's rule (ingest/_retry.py) --------------------------------

// Up to three attempts; a timeout, network error, 408, 429 or 5xx waits 2 s and
// tries again, any other refusal fails at once. The last error is raised as
// itself (reraise=True).
const RETRY_ATTEMPTS = 3;
const retryWaitMs = (attempt) => Math.min(10, Math.max(2, 2 ** (attempt - 1))) * 1000;
const REASONS = { 400: "Bad Request", 401: "Unauthorized", 403: "Forbidden", 404: "Not Found", 405: "Method Not Allowed",
  408: "Request Timeout", 409: "Conflict", 410: "Gone", 413: "Request Entity Too Large", 415: "Unsupported Media Type",
  422: "Unprocessable Entity", 429: "Too Many Requests", 500: "Internal Server Error", 501: "Not Implemented",
  502: "Bad Gateway", 503: "Service Unavailable", 504: "Gateway Timeout" };

// urllib.parse.urlencode (quote_plus), as httpx writes a query.
const SAFE = /[A-Za-z0-9_.\-~]/;
function quotePlus(s) {
  let out = "";
  for (const ch of s) {
    if (ch === " ") out += "+";
    else if (ch.length === 1 && SAFE.test(ch)) out += ch;
    else for (const byte of new TextEncoder().encode(ch)) out += `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return out;
}
export const urlencode = (pairs) => pairs.map(([k, v]) => `${quotePlus(k)}=${quotePlus(v)}`).join("&");

// json.dumps with Python's default separators and ensure_ascii.
export function pyDumps(value) {
  if (value === null || value === undefined) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : value > 0 ? "Infinity" : value < 0 ? "-Infinity" : "NaN";
  if (typeof value === "string") {
    let out = "\"";
    for (let i = 0; i < value.length; i++) {
      const c = value[i], code = value.charCodeAt(i);
      out += c === "\"" ? "\\\"" : c === "\\" ? "\\\\" : c === "\n" ? "\\n" : c === "\r" ? "\\r" : c === "\t" ? "\\t"
        : c === "\b" ? "\\b" : c === "\f" ? "\\f" : code >= 0x20 && code <= 0x7e ? c : `\\u${code.toString(16).padStart(4, "0")}`;
    }
    return `${out}"`;
  }
  if (Array.isArray(value)) return `[${value.map(pyDumps).join(", ")}]`;
  return `{${Object.entries(value).map(([k, v]) => `${pyDumps(k)}: ${pyDumps(v)}`).join(", ")}}`;
}

async function attempt(ctx, url, init, timeoutMs) {
  let status, body;
  try {
    const signal = timeoutMs && globalThis.AbortSignal?.timeout ? AbortSignal.timeout(timeoutMs) : undefined;
    const response = await ctx.fetch(url, { ...init, signal });
    status = response.status;
    body = await response.text();
  } catch (error) {
    const timeout = error?.name === "TimeoutError" || error?.name === "AbortError";
    const transport = new PyError(timeout ? "ReadTimeout" : "ConnectError", String(error?.message ?? error));
    transport.transient = true;
    throw transport;
  }
  if (!(status >= 200 && status < 300)) {
    const kind = status < 200 ? "Informational response" : status < 400 ? "Redirect response"
      : status < 500 ? "Client error" : "Server error";
    const refused = new PyError("HTTPStatusError", `${kind} '${status} ${REASONS[status] ?? ""}' for url '${url}'\n`
      + `For more information check: https://developer.mozilla.org/en-US/docs/Web/HTTP/Status/${status}`);
    if (status === 429 && url === GRANTS_DETAIL_URL) ctx.grantDetails.limit = 1;
    refused.transient = status === 408 || status === 429 || (status >= 500 && status < 600);
    throw refused;
  }
  try {
    return JSON.parse(body);
  } catch (error) {
    throw new PyError("JSONDecodeError", error.message);
  }
}

// A failure slower than `slowMs` is final: the service is down, not busy.
async function requestJson(ctx, url, init, timeoutMs, slowMs = Infinity) {
  for (let n = 1; ; n++) {
    const started = Date.now();
    try {
      return await attempt(ctx, url, init, ctx.timeoutMs ?? timeoutMs);
    } catch (error) {
      if (!error?.transient || n >= RETRY_ATTEMPTS || Date.now() - started >= slowMs) throw error;
      await ctx.sleep(retryWaitMs(n));
    }
  }
}

// ---- Search terms ----------------------------------------------------------------

function searchTerms(spec, profile, maxTerms) {
  if (spec.profile_driven) {
    const [core, context] = profileSearchTermGroups(profile || {}, maxTerms);
    return [...core, ...context].slice(0, maxTerms);
  }
  return text(spec.query).split("|").map(pyStrip).filter(Boolean).slice(0, maxTerms);
}

const horizonOf = (spec, today) => isoAddDays(today, spec.lookahead_days ?? DEFAULT_LOOKAHEAD_DAYS);

// ---- Grants.gov (ingest/grants_gov.py) -------------------------------------------

export const GRANTS_SEARCH_URL = "https://api.grants.gov/v1/api/search2";
export const GRANTS_DETAIL_URL = "https://api.grants.gov/v1/api/fetchOpportunity";
const GRANTS = { maxTerms: 10, rowsPerTerm: 25, maxItems: 60, timeoutMs: 30000 };

// A JSON body sent as text/plain: a CORS simple request (the API's gateway
// refuses the preflight a JSON content type needs, OPTIONS returns 403).
const grantsPost = (ctx, url, payload) => requestJson(ctx, url, {
  method: "POST", body: pyDumps(payload),
  headers: { Accept: "application/json", "Content-Type": "text/plain;charset=UTF-8", "User-Agent": USER_AGENT },
}, GRANTS.timeoutMs);

function amount(value) {
  const digits = text(value).replace(/[^0-9.-]/g, "");
  if (!digits || !/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(digits)) return null;
  const number = Number(digits);
  return number === 0 ? 0 : number; // float("-0") is int 0
}
const slug = (value, fallback) => casefold(text(value)).replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || fallback;
const pyBool = (value) => (typeof value === "boolean" ? value : ["1", "true", "yes", "y"].includes(casefold(pyStrip(text(value)))));

// Refill free slots without waiting for a slow sibling. Preserve the search
// order in results. After a 429, drain in-flight reads before resuming serially.
async function grantDetails(ctx, spec, hits) {
  const { cache } = ctx.grantDetails;
  async function read(hit) {
    const id = hit.id == null ? "" : String(hit.id).trim();
    try {
      const detail = cache.get(id) ?? get(await grantsPost(ctx, GRANTS_DETAIL_URL, { opportunityId: hit.id ?? null }), "data");
      if (!isDict(detail) || !truthy(detail)) {
        throw new PyError("RuntimeError", `${spec.name} returned missing Grants.gov opportunity details`);
      }
      if (id) cache.set(id, detail);
      return { hit, detail };
    } catch (error) {
      if (!(error instanceof PyError) || error.pyName === "TypeError") throw error;
      return { hit, failure: cut(describe(error)) };
    }
  }
  const results = [];
  let next = 0;
  async function fill() {
    while (next < hits.length && ctx.grantDetails.limit > 1) {
      const i = next++;
      results[i] = await read(hits[i]);
    }
  }
  await Promise.all(Array.from({ length: ctx.grantDetails.limit }, fill));
  while (next < hits.length) results.push(await read(hits[next++]));
  return results;
}

async function fetchGrantsGov(ctx, spec, profile) {
  const terms = searchTerms(spec, profile, GRANTS.maxTerms);
  if (!terms.length) return { items: [] };
  const hits = new Map();
  for (const term of terms) {
    const payload = await grantsPost(ctx, GRANTS_SEARCH_URL, { rows: GRANTS.rowsPerTerm, keyword: term,
      oppStatuses: "forecasted|posted" });
    const data = get(payload, "data");
    if (!isDict(data) || !Array.isArray(data.oppHits)) {
      throw new PyError("RuntimeError", `${spec.name} returned invalid Grants.gov search results`);
    }
    for (const hit of data.oppHits) {
      const id = pyStrip(text(or(get(hit, "id"), get(hit, "number"), "")));
      if (id && !hits.has(id)) hits.set(id, hit);
      if (hits.size >= GRANTS.maxItems) break;
    }
    if (hits.size >= GRANTS.maxItems) break;
  }
  const today = utcDay(ctx.now), horizon = horizonOf(spec, today), year = +today.slice(0, 4);
  const date = (value) => statedDate(value, year);
  const items = [], failures = [];
  const diagnostic = { query: terms.join(" | "), attempted: true, returned_count: 0, total_available: hits.size,
    truncated: false, stop_reason: "exhausted", failure: null };
  ctx.diagnostics = { queries: [diagnostic], returned_count: 0 };
  const details = await grantDetails(ctx, spec, [...hits.values()]);
  for (const { hit, detail, failure } of details) {
    if (failure) {
      failures.push(failure);
      continue;
    }
    const hitDeadline = date(hit.closeDate);
    const synopsis = or(detail.synopsis, detail.forecast, {});
    // The search index may lag an extension: the current detail deadline wins.
    // Structured dates first; the free-text ones only when they state one date.
    let deadline = hitDeadline;
    for (const value of [get(synopsis, "responseDate"), synopsis.responseDateStr, synopsis.estApplicationResponseDate,
      synopsis.estApplicationResponseDateStr, synopsis.responseDateDesc, detail.originalDueDateDesc]) {
      const parsed = date(value);
      if (parsed !== null) { deadline = parsed; break; }
    }
    if (deadline !== null && !(today <= deadline && deadline <= horizon)) continue;
    // Match grants_gov.py: stale undated drafts can remain in the search index.
    const status = casefold(pyStr(or(hit.oppStatus, "posted")));
    if (deadline === null && status === "forecasted" && !truthy(detail.synopsis)) {
      const fiscal = String(synopsis.fiscalYear || "");
      const updated = date(synopsis.lastUpdatedDate);
      if (/^20[0-9]{2}$/.test(fiscal) && +fiscal < year && updated && +updated.slice(0, 4) < year
          && !synopsis.estSynopsisPostingDate && !synopsis.estSynopsisPostingDateStr) continue;
    }
    const number = pyStrip(pyStr(or(detail.opportunityNumber, hit.number, hit.id)));
    const title = pyStrip(text(or(detail.opportunityTitle, hit.title, "")));
    if (!number || !title) continue;
    if (deadline === null && status === "posted" && pastRound(title, synopsis, year)) continue;
    const agencyDetails = or(synopsis.agencyDetails, detail.agencyDetails, {});
    const agency = pyStrip(pyStr(or(get(agencyDetails, "agencyName"), synopsis.agencyName, hit.agencyName, hit.agency,
      "Grants.gov")));
    // Sorted: the API shuffles this list on every fetch (opportunity snapshots hash it).
    const descriptions = (key) => iter(or(synopsis[key], [])).map((row) => pyStrip(text(get(row, "description"))));
    const applicantTypes = [...new Set(descriptions("applicantTypes").filter(Boolean))].sort(compareStrings);
    const instruments = descriptions("fundingInstruments").filter(Boolean);
    const opens = date(hit.openDate);
    items.push({
      source: spec.name, section: spec.section, external_id: number,
      url: `https://www.grants.gov/search-results-detail/${pyStr(hit.id)}`, title,
      abstract: codepoints(plainText(or(synopsis.synopsisDesc, synopsis.forecastDesc)), ABSTRACT_MAX),
      authors: agency,
      published_at: dayMs(date(or(synopsis.postingDate, synopsis.postingDateStr, hit.openDate))),
      metadata: {
        opportunity_type: slug(instruments.length ? instruments[0] : "grant", "grant"),
        status: status === "forecasted" ? "forthcoming" : "open",
        official: true,
        verified_at: pyIso(ctx.now),
        funder: agency,
        open_date: opens,
        deadline,
        deadline_timezone: "",
        deadlines: deadline ? [{ type: "application", date: deadline, timezone: "" }] : [],
        amount_min: amount(synopsis.awardFloor),
        amount_max: amount(synopsis.awardCeiling),
        currency: "USD",
        eligibility: applicantTypes.join("; "),
        eligibility_tags: applicantTypes,
        eligibility_description: plainText(or(synopsis.applicantEligibilityDesc, synopsis.additionalInformationOnEligibility)),
        cost_sharing: pyBool("costSharing" in synopsis ? synopsis.costSharing : false),
        official_id: number,
      },
    });
  }
  if (failures.length) {
    // One unreadable detail must not discard every verified call; the read is partial.
    if (failures.length === hits.size) {
      throw new PyError("RuntimeError", `${spec.name} could not read any opportunity details: ${failures[0]}`);
    }
    Object.assign(diagnostic, { truncated: true, stop_reason: "failure",
      failure: `${failures.length} of ${hits.size} details unreadable; first: ${failures[0]}` });
  }
  diagnostic.returned_count = ctx.diagnostics.returned_count = items.length;
  return { items };
}

// ---- NIH Guide (ingest/nih_guide.py) ---------------------------------------------

export const NIH_SEARCH_URL = "https://search.grants.nih.gov/guide/api/data";
const NIH = { maxTerms: 8, rowsPerTerm: 15, maxItems: 60, timeoutMs: 30000 };
const FUNDING_DOCTYPES = new Set(["RFA", "PA", "PAR", "PAS"]);
const NIH_FOLDERS = { RFA: "rfa-files", PA: "pa-files", PAR: "pa-files", PAS: "pa-files" };
// Individual fellowships and career awards; K12 and T-series train through institutions.
const FELLOWSHIP_CODES = /^(?:F\d\d|K(?!12)\d\d|K99|R00)$/;

// The service rejects some parameter orders with HTTP 500; keep this one.
function nihSearch(ctx, term, rows, today) {
  const params = [["perpage", String(rows)], ["sort", "reldate:desc"], ["from", "0"], ["query", term],
    ["type", "active,activenosis"], ["parentic", "all"], ["primaryic", "all"], ["activitycodes", "all"],
    ["doctype", "all"], ["parentfoa", "all"], ["clinicaltrials", "all"], ["fields", "all"], ["spons", "true"],
    ["daterange", `01011991-${today.slice(5, 7)}${today.slice(8, 10)}${today.slice(0, 4)}`]];
  return requestJson(ctx, `${NIH_SEARCH_URL}?${urlencode(params)}`, {
    method: "GET", headers: { Accept: "application/json", "User-Agent": USER_AGENT },
  }, NIH.timeoutMs);
}

function nihItem(spec, number, source, today, horizon, now) {
  const title = plainText(source.title);
  const expires = isoPrefixDate(source.expdate);
  if (!title || expires === null || expires < today) return null;
  let receipt = isoPrefixDate(source.appreceiptdate);
  if (receipt !== null && receipt < today) receipt = null;
  const opens = isoPrefixDate(source.opendate);
  if ((receipt !== null && receipt > horizon) || (opens && opens > horizon)) return null;
  const doctype = text(source.doctype).toUpperCase();
  const filename = pyStrip(text(source.filename));
  const ggid = pyStrip(text(source.ggid));
  const ggidDigits = /^[0-9]+$/.test(ggid);
  let url;
  if (filename && filename.toLowerCase() !== "none") {
    url = `https://grants.nih.gov/grants/guide/${NIH_FOLDERS[doctype] ?? "pa-files"}/${filename}`;
  } else if (ggidDigits) {
    url = `https://www.grants.gov/search-results-detail/${ggid}`; // the same official record; dedupe merges them
  } else return null;
  const codes = iter(or(source.ac, [])).map((code) => pyStrip(pyStr(code))).filter(Boolean);
  const institute = pyStrip(pyStr(or(source.primaryIC, "NIH")));
  const released = isoPrefixDate(source.reldate);
  return {
    source: spec.name, section: spec.section, external_id: number, url, title,
    abstract: codepoints(plainText(source.purpose), 4000),
    authors: pyStrip(`NIH ${institute}`),
    published_at: dayMs(released),
    metadata: {
      opportunity_type: codes.some((code) => FELLOWSHIP_CODES.test(code)) ? "fellowship" : "grant",
      status: opens && opens > today ? "forthcoming" : "open",
      official: true,
      verified_at: pyIso(now),
      funder: `National Institutes of Health (${institute})`,
      activity_codes: codes,
      open_date: opens || null,
      // Most announcements take several due dates; only a single stated
      // receipt date is a deadline. Otherwise the expiry shows.
      deadline: receipt,
      expires,
      deadline_timezone: "",
      deadlines: receipt ? [{ type: "application", date: receipt, timezone: "" }] : [],
      currency: "USD",
      eligibility: "",
      eligibility_tags: [],
      eligibility_description: "",
      official_id: number,
      grants_gov_id: ggidDigits ? ggid : "",
    },
  };
}

async function fetchNihGuide(ctx, spec, profile) {
  const terms = searchTerms(spec, profile, NIH.maxTerms);
  if (!terms.length) return { items: [] };
  const today = utcDay(ctx.now), horizon = horizonOf(spec, today);
  const hits = new Map();
  for (const term of terms) {
    const payload = await nihSearch(ctx, term, NIH.rowsPerTerm, today);
    const rows = get(or(get(or(get(payload, "data"), {}), "hits"), {}), "hits");
    if (!Array.isArray(rows)) throw new PyError("RuntimeError", `${spec.name} returned an invalid NIH Guide response`);
    for (const row of rows) {
      const source = or(get(row, "_source"), {});
      const number = pyStrip(text(get(source, "docnum")));
      if (number && FUNDING_DOCTYPES.has(text(source.doctype).toUpperCase()) && !hits.has(number)) hits.set(number, source);
    }
    if (hits.size >= NIH.maxItems) break;
  }
  const out = [];
  for (const [number, source] of [...hits].slice(0, NIH.maxItems)) {
    const item = nihItem(spec, number, source, today, horizon, ctx.now);
    if (item) out.push(item);
  }
  return { items: out };
}

// ---- EU Funding & Tenders (ingest/eu_funding.py) ---------------------------------

export const EU_SEARCH_URL = "https://api.tech.ec.europa.eu/search-api/prod/rest/search";
const EU_TOPIC_URL = "https://ec.europa.eu/info/funding-tenders/opportunities/portal/screen/opportunities/topic-details/";
const EU = { maxPages: 12, pageSize: 100, timeoutMs: 40000, slowMs: 20000 };
const HORIZON_EUROPE = "43108390", MSCA = "43108473";
// Individual fellowships; MSCA doctoral networks and staff exchanges are institutional.
const FELLOWSHIP_TOPIC = /-PF-|fellowship/iu;
const EU_FIELDS = ["title", "identifier", "status", "deadlineDate", "startDate", "callIdentifier", "callTitle",
  "typesOfAction", "deadlineModel", "url"];

// Multipart JSON parts: a CORS simple request, so no preflight.
async function euSearch(ctx, page, programme, division) {
  if (ctx.euPortal?.down) throw ctx.euPortal.down;
  const must = [{ terms: { type: ["1"] } }, { terms: { status: ["31094501", "31094502"] } }];
  if (programme) must.push({ terms: { frameworkProgramme: [programme] } });
  if (division) must.push({ terms: { programmeDivision: [division] } });
  const form = new FormData();
  const part = (name, value) => form.append(name, new Blob([pyDumps(value)], { type: "application/json" }), "blob");
  part("query", { bool: { must } });
  part("languages", ["en"]);
  part("displayFields", EU_FIELDS);
  part("sort", { field: "sortStatus", order: "ASC" });
  const params = [["apiKey", "SEDIA"], ["text", "***"], ["pageSize", String(EU.pageSize)], ["pageNumber", String(page)]];
  const started = Date.now();
  try {
    return await requestJson(ctx, `${EU_SEARCH_URL}?${urlencode(params)}`, {
      method: "POST", body: form, headers: { Accept: "application/json", "User-Agent": USER_AGENT },
    }, EU.timeoutMs, ctx.background ? Infinity : EU.slowMs);
  } catch (error) {
    // The other EU search of this brew would wait just as long.
    if (ctx.euPortal && error?.transient && Date.now() - started >= EU.slowMs) ctx.euPortal.down = error;
    throw error;
  }
}

function first(metadata, key) {
  let value = get(metadata, key);
  if (Array.isArray(value)) value = value.length ? value[0] : "";
  return pyStrip(text(value));
}

function euType(title, action, identifier) {
  const all = casefold(`${title} ${action} ${identifier}`);
  if (all.includes("fellowship") || (all.includes("-msca-") && all.includes("-pf-"))) return "fellowship";
  if (all.includes("prize") || all.includes("award")) return "award";
  return "grant";
}

// Python int() of totalResults, or null where it raises.
function totalOf(payload) {
  const value = payload.totalResults;
  if (typeof value === "boolean") return Number(value);
  if (typeof value === "number") return Number.isFinite(value) ? Math.trunc(value) : null;
  if (typeof value === "string" && /^[+-]?\d+(?:_\d+)*$/.test(pyStrip(value))) return Number(pyStrip(value).replaceAll("_", ""));
  return null;
}

function euItem(spec, metadata, today, horizon, seen, now) {
  const identifier = first(metadata, "identifier"), title = first(metadata, "title");
  if (!identifier || !title || seen.has(identifier)) return null;
  const deadlines = iter(or(metadata.deadlineDate, [])).map(isoPrefixDate).filter((d) => d !== null).sort();
  const upcoming = deadlines.filter((d) => d >= today);
  if (!upcoming.length || upcoming[0] > horizon) return null;
  seen.add(identifier);
  const opens = isoPrefixDate(first(metadata, "startDate"));
  const action = first(metadata, "typesOfAction").replace(WS_RUN, " ");
  const call = first(metadata, "callTitle"), stage = first(metadata, "deadlineModel");
  let link = first(metadata, "url");
  if (!link.includes("/topic-details/")) link = `${EU_TOPIC_URL}${identifier}`;
  return {
    source: spec.name, section: spec.section, external_id: identifier, url: link, title,
    abstract: codepoints([call && `Call: ${call}`, action, stage].filter(Boolean).join(" · "), ABSTRACT_MAX),
    authors: "European Commission",
    published_at: dayMs(opens),
    metadata: {
      opportunity_type: euType(title, action, identifier),
      status: opens && opens > today ? "forthcoming" : "open",
      official: true,
      verified_at: pyIso(now),
      funder: "European Commission",
      programme: identifier.startsWith("HORIZON") || identifier.includes("ERC") ? "Horizon Europe" : "",
      open_date: opens,
      deadline: upcoming[0],
      deadline_timezone: "Europe/Brussels",
      deadlines: upcoming.map((date) => ({ type: deadlines.length > 1 ? "stage" : "application", date,
        timezone: "Europe/Brussels" })),
      currency: "EUR",
      // Country rules sit in each topic's conditions; they stay for review.
      eligibility: "",
      eligibility_tags: [],
      eligibility_description: "",
      official_id: identifier,
    },
  };
}

// Live queries also handle unknown totals and report partial reads at the page limit.
async function* euPages(ctx, programme, division) {
  for (let page = 1; page <= EU.maxPages; page++) {
    const payload = await euSearch(ctx, page, programme, division);
    const results = get(payload, "results");
    if (!Array.isArray(results)) throw new PyError("RuntimeError", "Invalid EU portal response");
    const total = totalOf(payload);
    const exhausted = !results.length || (total !== null && page * EU.pageSize >= total);
    yield { results, total, exhausted };
    if (exhausted) break;
  }
}

// These two queries have no profile inputs. Publish unfiltered metadata so the
// browser can still choose the next deadline and route calls at Brew time.
export async function publicEuListing(key, fetcher = fetch, collected = Date.now()) {
  // The portal can take over 40 s to return a full page. Only the background
  // build waits longer and retries slow failures. A brew has a reader waiting.
  const ctx = { fetch: fetcher, background: true, timeoutMs: 90000, sleep: ms => new Promise(resolve => setTimeout(resolve, ms)) };
  const read = page => euSearch(ctx, page, HORIZON_EUROPE, key === "msca" ? MSCA : "");
  const firstPage = await read(1);
  const total = totalOf(firstPage);
  if (total === null || total > EU.maxPages * EU.pageSize) throw new Error("Unknown or excessive EU portal total");
  const pages = [firstPage];
  // A slow page can retry while the other request moves on. Keep portal order.
  const count = Math.ceil(total / EU.pageSize);
  let next = 2;
  const collect = async () => {
    while (next <= count) {
      const n = next++;
      pages[n - 1] = await read(n);
    }
  };
  try { await Promise.all([collect(), collect()]); }
  finally { next = count + 1; } // Stop scheduling pages after a failed request.
  const results = pages.flatMap(page => {
    if (totalOf(page) !== total || !Array.isArray(page.results)) throw new Error("Inconsistent EU portal listing");
    return page.results.map(({ metadata }) => ({ metadata }));
  });
  const listing = { key, collected, total, results };
  if (!usableEuListing(listing, key, collected)) throw new Error("Incomplete EU portal listing");
  return listing;
}

// A failed refresh may reuse the last complete listing only for the remainder
// of its original 48 hours, as other sources do. Apply the same rule when the
// reader opens it. Deadlines are checked at Brew time.
export function usableEuListing(data, key, now) {
  if (data?.key !== key || !Number.isFinite(data.collected) || data.collected > now
      || now - data.collected > 2 * DAY || !Array.isArray(data.results) || data.results.length !== data.total) return false;
  const ids = new Set(data.results.map(row => isDict(row?.metadata) ? first(row.metadata, "identifier") : ""));
  return !ids.has("") && ids.size === data.total;
}

// The build publishes {key, down: time} when the portal failed every attempt and
// no listing is left. A brew then skips the same wait. Builds run about every
// eight hours, so an older marker says nothing about the portal now.
export const euPortalDown = (data, key, now) => data?.key === key && Number.isFinite(data.down)
  && data.down <= now && now - data.down <= DAY / 2;

async function euSnapshot(ctx, programme, division) {
  if (!ctx.loadEu || programme !== HORIZON_EUROPE) return null;
  const key = division ? "msca" : "horizon";
  let data = null;
  try { data = await ctx.loadEu(key); } catch { /* optional file unavailable, query the portal */ }
  if (usableEuListing(data, key, ctx.now)) return data;
  if (euPortalDown(data, key, ctx.now)) throw new PyError("ConnectError", "The EU portal did not answer the latest site build");
  return null;
}

// Every open or forthcoming topic, kept when a deadline falls in the horizon:
// the portal's status flag lags and its keyword search misses most topics.
async function fetchEuFunding(ctx, spec) {
  const programme = spec.query == null ? HORIZON_EUROPE : pyStrip(pyStr(spec.query));
  const fellowshipsOnly = casefold(text(spec.condition)) === "msca_fellowships";
  const division = fellowshipsOnly ? MSCA : "";
  const today = utcDay(ctx.now), horizon = horizonOf(spec, today);
  const seen = new Set(), out = [];
  const diagnostic = { query: division || programme, attempted: true, returned_count: 0, total_available: null,
    truncated: false, stop_reason: "exhausted", failure: null };
  ctx.diagnostics = { queries: [diagnostic], returned_count: 0 };
  const snapshot = await euSnapshot(ctx, programme, division);
  if (snapshot) ctx.fetchedAt = new Date(snapshot.collected).toISOString();
  const pages = snapshot ? [{ ...snapshot, exhausted: true }] : euPages(ctx, programme, division);
  let complete = false;
  for await (const { results, total, exhausted } of pages) {
    for (const row of results) {
      const item = euItem(spec, or(get(row, "metadata"), {}), today, horizon, seen, snapshot?.collected ?? ctx.now);
      if (item && fellowshipsOnly && !FELLOWSHIP_TOPIC.test(`${item.external_id} ${item.title}`)) continue;
      if (item) out.push(item);
    }
    diagnostic.total_available = total;
    complete = exhausted;
  }
  // Results are not sorted by deadline, so the health report shows a partial read.
  if (!complete) Object.assign(diagnostic, { truncated: true, stop_reason: "page_budget" });
  diagnostic.returned_count = ctx.diagnostics.returned_count = out.length;
  return { items: out };
}

// ---- Which sources a reader fetches, and where their calls go (pipeline.py) -------

export const publicAwardSource = spec => spec?.fetch === "browser" && spec.profile_driven === false
  && spec.calls === true && (spec.kind === "grants_gov" || spec.kind === "nih_guide");
export const isFundingSource = (spec) => FUNDING_KINDS.includes(spec.kind) && !spec.local_only;

// opportunities.serves_reader: a source or call listing these applicant
// regions suits a reader in `readerRegions` (null: country unknown, all suit).
export function servesReader(applicantRegions, readerRegions) {
  const wanted = new Set((applicantRegions || []).map((r) => pyStr(r)).filter((r) => pyStrip(r)).map(casefold));
  if (!wanted.size || readerRegions == null || wanted.has("international")) return true;
  const reader = new Set([...readerRegions].map((r) => String(r)));
  return [...wanted].some((r) => reader.has(r));
}

// pipeline._call_section, _section_enabled and _reader_sources over the
// funding sources: a fellowship/award source sits in Events & Calls when that
// section is on, else in Funding; a source neither section shows is not fetched.
export function fundingSpecs(specs, { sections = { opportunities: true, events: true }, regions = null } = {}) {
  const on = (section) => Boolean(sections[section]);
  const placed = [];
  for (const spec of specs.filter(isFundingSource)) {
    let target = spec;
    if (spec.calls) {
      const section = DEADLINE_SECTIONS.slice().reverse().find(on);
      if (!section) continue;
      target = spec.section === section ? spec : { ...spec, section };
    }
    if (on(target.section || "research")) placed.push(target);
  }
  return placed.filter((spec) => servesReader(spec.applicant_regions, regions));
}

// pipeline._route_calls: fellowships and awards are calls, listed in Events &
// Calls when it is on, else in Funding.
export function routeCalls(spec, found, { eventsOn = true } = {}) {
  return found.map((item) => {
    const metadata = isDict(item.metadata) ? item.metadata : {};
    const isCall = DEADLINE_SECTIONS.includes(item.section) && metadata.record_type !== "event"
      && (Boolean(spec.calls) || CALL_TYPES.includes(casefold(text(metadata.opportunity_type)).replaceAll(" ", "_")));
    if (!isCall) return item;
    return { ...item, section: eventsOn ? "events" : "opportunities", metadata: { ...metadata, record_type: "call" } };
  });
}

// ---- The reader's funding searches -------------------------------------------------

const ADAPTERS = { grants_gov: fetchGrantsGov, nih_guide: fetchNihGuide, eu_funding: fetchEuFunding };

// Each adapter has a distinct host. Keep searches on one host in order, then
// restore configuration order for stable tie-breaking, including partial reads.
export async function searchByProvider(options) {
  const specs = fundingSpecs(options.specs, options);
  return byProvider(specs, group => runFundingSearches({ ...options, specs: group }));
}

// Runs the funding sources one after another (the brew fetches one upstream's
// sources in sequence). `fetch(url, init)` must return a Response-like
// {status, text()}; `sleep(ms)` waits. `sections` says which of Funding
// (opportunities) and Events & Calls are on; `regions` are the reader's
// applicant regions (opportunities.funding_regions; null when the country is
// unknown). Returns the routed rows in configured order, each tagged with its
// source spec, and one status per source fetched: `ok`, its count and error as
// the brew's IngestStats, plus the section it fills and the adapter's
// diagnostics (a partial Grants.gov read, the EU page budget).
//
// An empty answer is a healthy source with nothing open (ok, 0 items); an
// unreadable one is a failure. Nothing here turns one into the other.
export async function runFundingSearches({ profile, specs, now, fetch, loadEu, sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  sections = { opportunities: true, events: true }, regions = null, timeoutMs } = {}) {
  // A topic and a career-award query can return the same id. Reuse only
  // successful reads for this brew. Recheck deadlines on the next one.
  const grantDetails = { cache: new Map(), limit: 3 };
  const euPortal = { down: null };
  const found = [], stats = [];
  for (const spec of fundingSpecs(specs, { sections, regions })) {
    const ctx = { fetch, loadEu, sleep, now, timeoutMs, grantDetails, euPortal, diagnostics: {} };
    try {
      const { items: rows } = await ADAPTERS[spec.kind](ctx, spec, profile);
      for (const item of routeCalls(spec, rows, { eventsOn: Boolean(sections.events) })) found.push({ ...item, spec: spec.name });
      stats.push({ source: spec.name, section: spec.section, ok: true, items: rows.length, error: null,
        ...(ctx.fetchedAt && { fetchedAt: ctx.fetchedAt }), diagnostics: structuredClone(ctx.diagnostics) });
    } catch (error) {
      stats.push({ source: spec.name, section: spec.section, ok: false, items: 0, error: cut(describe(error)),
        diagnostics: structuredClone(ctx.diagnostics) });
    }
  }
  return { items: found, stats };
}

// What a funding row adds to its feed-shaped record (browser/reader_feed._record
// for the deadline sections): the call flag and its source's applicant regions.
export function deadlineRecordFields(item, spec) {
  const out = {};
  if (DEADLINE_SECTIONS.includes(item.section)) {
    if ((item.metadata || {}).record_type === "call") out.call = true;
    if (spec?.applicant_regions?.length) out.source_regions = [...spec.applicant_regions];
  }
  return out;
}

// html.entities.html5: every name with its semicolon, then the legacy names
// that also match without one.
const HTML5_ENTITIES = "Aacute:c1,aacute:e1,Abreve:102,abreve:103,ac:223e,acd:223f,acE:223e.333,Acirc:c2,acirc:e2,acute:b4,Acy:410,acy:430,AElig:c6,aelig:e6,af:2061,Afr:1d504,afr:1d51e,Agrave:c0,agrave:e0,alefsym:2135,aleph:2135,Alpha:391,alpha:3b1,Amacr:100,amacr:101,amalg:2a3f,AMP:26,amp:26,And:2a53,and:2227,andand:2a55,andd:2a5c,andslope:2a58,andv:2a5a,ang:2220,ange:29a4,angle:2220,angmsd:2221,angmsdaa:29a8,angmsdab:29a9,angmsdac:29aa,angmsdad:29ab,angmsdae:29ac,angmsdaf:29ad,angmsdag:29ae,angmsdah:29af,angrt:221f,angrtvb:22be,angrtvbd:299d,angsph:2222,angst:c5,angzarr:237c,Aogon:104,aogon:105,Aopf:1d538,aopf:1d552,ap:2248,apacir:2a6f,apE:2a70,ape:224a,apid:224b,apos:27,ApplyFunction:2061,approx:2248,approxeq:224a,Aring:c5,aring:e5,Ascr:1d49c,ascr:1d4b6,Assign:2254,ast:2a,asymp:2248,asympeq:224d,Atilde:c3,atilde:e3,Auml:c4,auml:e4,awconint:2233,awint:2a11,backcong:224c,backepsilon:3f6,backprime:2035,backsim:223d,backsimeq:22cd,Backslash:2216,Barv:2ae7,barvee:22bd,Barwed:2306,barwed:2305,barwedge:2305,bbrk:23b5,bbrktbrk:23b6,bcong:224c,Bcy:411,bcy:431,bdquo:201e,becaus:2235,Because:2235,because:2235,bemptyv:29b0,bepsi:3f6,bernou:212c,Bernoullis:212c,Beta:392,beta:3b2,beth:2136,between:226c,Bfr:1d505,bfr:1d51f,bigcap:22c2,bigcirc:25ef,bigcup:22c3,bigodot:2a00,bigoplus:2a01,bigotimes:2a02,bigsqcup:2a06,bigstar:2605,bigtriangledown:25bd,bigtriangleup:25b3,biguplus:2a04,bigvee:22c1,bigwedge:22c0,bkarow:290d,blacklozenge:29eb,blacksquare:25aa,blacktriangle:25b4,blacktriangledown:25be,blacktriangleleft:25c2,blacktriangleright:25b8,blank:2423,blk12:2592,blk14:2591,blk34:2593,block:2588,bne:3d.20e5,bnequiv:2261.20e5,bNot:2aed,bnot:2310,Bopf:1d539,bopf:1d553,bot:22a5,bottom:22a5,bowtie:22c8,boxbox:29c9,boxDL:2557,boxDl:2556,boxdL:2555,boxdl:2510,boxDR:2554,boxDr:2553,boxdR:2552,boxdr:250c,boxH:2550,boxh:2500,boxHD:2566,boxHd:2564,boxhD:2565,boxhd:252c,boxHU:2569,boxHu:2567,boxhU:2568,boxhu:2534,boxminus:229f,boxplus:229e,boxtimes:22a0,boxUL:255d,boxUl:255c,boxuL:255b,boxul:2518,boxUR:255a,boxUr:2559,boxuR:2558,boxur:2514,boxV:2551,boxv:2502,boxVH:256c,boxVh:256b,boxvH:256a,boxvh:253c,boxVL:2563,boxVl:2562,boxvL:2561,boxvl:2524,boxVR:2560,boxVr:255f,boxvR:255e,boxvr:251c,bprime:2035,Breve:2d8,breve:2d8,brvbar:a6,Bscr:212c,bscr:1d4b7,bsemi:204f,bsim:223d,bsime:22cd,bsol:5c,bsolb:29c5,bsolhsub:27c8,bull:2022,bullet:2022,bump:224e,bumpE:2aae,bumpe:224f,Bumpeq:224e,bumpeq:224f,Cacute:106,cacute:107,Cap:22d2,cap:2229,capand:2a44,capbrcup:2a49,capcap:2a4b,capcup:2a47,capdot:2a40,CapitalDifferentialD:2145,caps:2229.fe00,caret:2041,caron:2c7,Cayleys:212d,ccaps:2a4d,Ccaron:10c,ccaron:10d,Ccedil:c7,ccedil:e7,Ccirc:108,ccirc:109,Cconint:2230,ccups:2a4c,ccupssm:2a50,Cdot:10a,cdot:10b,cedil:b8,Cedilla:b8,cemptyv:29b2,cent:a2,CenterDot:b7,centerdot:b7,Cfr:212d,cfr:1d520,CHcy:427,chcy:447,check:2713,checkmark:2713,Chi:3a7,chi:3c7,cir:25cb,circ:2c6,circeq:2257,circlearrowleft:21ba,circlearrowright:21bb,circledast:229b,circledcirc:229a,circleddash:229d,CircleDot:2299,circledR:ae,circledS:24c8,CircleMinus:2296,CirclePlus:2295,CircleTimes:2297,cirE:29c3,cire:2257,cirfnint:2a10,cirmid:2aef,cirscir:29c2,ClockwiseContourIntegral:2232,CloseCurlyDoubleQuote:201d,CloseCurlyQuote:2019,clubs:2663,clubsuit:2663,Colon:2237,colon:3a,Colone:2a74,colone:2254,coloneq:2254,comma:2c,commat:40,comp:2201,compfn:2218,complement:2201,complexes:2102,cong:2245,congdot:2a6d,Congruent:2261,Conint:222f,conint:222e,ContourIntegral:222e,Copf:2102,copf:1d554,coprod:2210,Coproduct:2210,COPY:a9,copy:a9,copysr:2117,CounterClockwiseContourIntegral:2233,crarr:21b5,Cross:2a2f,cross:2717,Cscr:1d49e,cscr:1d4b8,csub:2acf,csube:2ad1,csup:2ad0,csupe:2ad2,ctdot:22ef,cudarrl:2938,cudarrr:2935,cuepr:22de,cuesc:22df,cularr:21b6,cularrp:293d,Cup:22d3,cup:222a,cupbrcap:2a48,CupCap:224d,cupcap:2a46,cupcup:2a4a,cupdot:228d,cupor:2a45,cups:222a.fe00,curarr:21b7,curarrm:293c,curlyeqprec:22de,curlyeqsucc:22df,curlyvee:22ce,curlywedge:22cf,curren:a4,curvearrowleft:21b6,curvearrowright:21b7,cuvee:22ce,cuwed:22cf,cwconint:2232,cwint:2231,cylcty:232d,Dagger:2021,dagger:2020,daleth:2138,Darr:21a1,dArr:21d3,darr:2193,dash:2010,Dashv:2ae4,dashv:22a3,dbkarow:290f,dblac:2dd,Dcaron:10e,dcaron:10f,Dcy:414,dcy:434,DD:2145,dd:2146,ddagger:2021,ddarr:21ca,DDotrahd:2911,ddotseq:2a77,deg:b0,Del:2207,Delta:394,delta:3b4,demptyv:29b1,dfisht:297f,Dfr:1d507,dfr:1d521,dHar:2965,dharl:21c3,dharr:21c2,DiacriticalAcute:b4,DiacriticalDot:2d9,DiacriticalDoubleAcute:2dd,DiacriticalGrave:60,DiacriticalTilde:2dc,diam:22c4,Diamond:22c4,diamond:22c4,diamondsuit:2666,diams:2666,die:a8,DifferentialD:2146,digamma:3dd,disin:22f2,div:f7,divide:f7,divideontimes:22c7,divonx:22c7,DJcy:402,djcy:452,dlcorn:231e,dlcrop:230d,dollar:24,Dopf:1d53b,dopf:1d555,Dot:a8,dot:2d9,DotDot:20dc,doteq:2250,doteqdot:2251,DotEqual:2250,dotminus:2238,dotplus:2214,dotsquare:22a1,doublebarwedge:2306,DoubleContourIntegral:222f,DoubleDot:a8,DoubleDownArrow:21d3,DoubleLeftArrow:21d0,DoubleLeftRightArrow:21d4,DoubleLeftTee:2ae4,DoubleLongLeftArrow:27f8,DoubleLongLeftRightArrow:27fa,DoubleLongRightArrow:27f9,DoubleRightArrow:21d2,DoubleRightTee:22a8,DoubleUpArrow:21d1,DoubleUpDownArrow:21d5,DoubleVerticalBar:2225,DownArrow:2193,Downarrow:21d3,downarrow:2193,DownArrowBar:2913,DownArrowUpArrow:21f5,DownBreve:311,downdownarrows:21ca,downharpoonleft:21c3,downharpoonright:21c2,DownLeftRightVector:2950,DownLeftTeeVector:295e,DownLeftVector:21bd,DownLeftVectorBar:2956,DownRightTeeVector:295f,DownRightVector:21c1,DownRightVectorBar:2957,DownTee:22a4,DownTeeArrow:21a7,drbkarow:2910,drcorn:231f,drcrop:230c,Dscr:1d49f,dscr:1d4b9,DScy:405,dscy:455,dsol:29f6,Dstrok:110,dstrok:111,dtdot:22f1,dtri:25bf,dtrif:25be,duarr:21f5,duhar:296f,dwangle:29a6,DZcy:40f,dzcy:45f,dzigrarr:27ff,Eacute:c9,eacute:e9,easter:2a6e,Ecaron:11a,ecaron:11b,ecir:2256,Ecirc:ca,ecirc:ea,ecolon:2255,Ecy:42d,ecy:44d,eDDot:2a77,Edot:116,eDot:2251,edot:117,ee:2147,efDot:2252,Efr:1d508,efr:1d522,eg:2a9a,Egrave:c8,egrave:e8,egs:2a96,egsdot:2a98,el:2a99,Element:2208,elinters:23e7,ell:2113,els:2a95,elsdot:2a97,Emacr:112,emacr:113,empty:2205,emptyset:2205,EmptySmallSquare:25fb,emptyv:2205,EmptyVerySmallSquare:25ab,emsp13:2004,emsp14:2005,emsp:2003,ENG:14a,eng:14b,ensp:2002,Eogon:118,eogon:119,Eopf:1d53c,eopf:1d556,epar:22d5,eparsl:29e3,eplus:2a71,epsi:3b5,Epsilon:395,epsilon:3b5,epsiv:3f5,eqcirc:2256,eqcolon:2255,eqsim:2242,eqslantgtr:2a96,eqslantless:2a95,Equal:2a75,equals:3d,EqualTilde:2242,equest:225f,Equilibrium:21cc,equiv:2261,equivDD:2a78,eqvparsl:29e5,erarr:2971,erDot:2253,Escr:2130,escr:212f,esdot:2250,Esim:2a73,esim:2242,Eta:397,eta:3b7,ETH:d0,eth:f0,Euml:cb,euml:eb,euro:20ac,excl:21,exist:2203,Exists:2203,expectation:2130,ExponentialE:2147,exponentiale:2147,fallingdotseq:2252,Fcy:424,fcy:444,female:2640,ffilig:fb03,fflig:fb00,ffllig:fb04,Ffr:1d509,ffr:1d523,filig:fb01,FilledSmallSquare:25fc,FilledVerySmallSquare:25aa,fjlig:66.6a,flat:266d,fllig:fb02,fltns:25b1,fnof:192,Fopf:1d53d,fopf:1d557,ForAll:2200,forall:2200,fork:22d4,forkv:2ad9,Fouriertrf:2131,fpartint:2a0d,frac12:bd,frac13:2153,frac14:bc,frac15:2155,frac16:2159,frac18:215b,frac23:2154,frac25:2156,frac34:be,frac35:2157,frac38:215c,frac45:2158,frac56:215a,frac58:215d,frac78:215e,frasl:2044,frown:2322,Fscr:2131,fscr:1d4bb,gacute:1f5,Gamma:393,gamma:3b3,Gammad:3dc,gammad:3dd,gap:2a86,Gbreve:11e,gbreve:11f,Gcedil:122,Gcirc:11c,gcirc:11d,Gcy:413,gcy:433,Gdot:120,gdot:121,gE:2267,ge:2265,gEl:2a8c,gel:22db,geq:2265,geqq:2267,geqslant:2a7e,ges:2a7e,gescc:2aa9,gesdot:2a80,gesdoto:2a82,gesdotol:2a84,gesl:22db.fe00,gesles:2a94,Gfr:1d50a,gfr:1d524,Gg:22d9,gg:226b,ggg:22d9,gimel:2137,GJcy:403,gjcy:453,gl:2277,gla:2aa5,glE:2a92,glj:2aa4,gnap:2a8a,gnapprox:2a8a,gnE:2269,gne:2a88,gneq:2a88,gneqq:2269,gnsim:22e7,Gopf:1d53e,gopf:1d558,grave:60,GreaterEqual:2265,GreaterEqualLess:22db,GreaterFullEqual:2267,GreaterGreater:2aa2,GreaterLess:2277,GreaterSlantEqual:2a7e,GreaterTilde:2273,Gscr:1d4a2,gscr:210a,gsim:2273,gsime:2a8e,gsiml:2a90,GT:3e,Gt:226b,gt:3e,gtcc:2aa7,gtcir:2a7a,gtdot:22d7,gtlPar:2995,gtquest:2a7c,gtrapprox:2a86,gtrarr:2978,gtrdot:22d7,gtreqless:22db,gtreqqless:2a8c,gtrless:2277,gtrsim:2273,gvertneqq:2269.fe00,gvnE:2269.fe00,Hacek:2c7,hairsp:200a,half:bd,hamilt:210b,HARDcy:42a,hardcy:44a,hArr:21d4,harr:2194,harrcir:2948,harrw:21ad,Hat:5e,hbar:210f,Hcirc:124,hcirc:125,hearts:2665,heartsuit:2665,hellip:2026,hercon:22b9,Hfr:210c,hfr:1d525,HilbertSpace:210b,hksearow:2925,hkswarow:2926,hoarr:21ff,homtht:223b,hookleftarrow:21a9,hookrightarrow:21aa,Hopf:210d,hopf:1d559,horbar:2015,HorizontalLine:2500,Hscr:210b,hscr:1d4bd,hslash:210f,Hstrok:126,hstrok:127,HumpDownHump:224e,HumpEqual:224f,hybull:2043,hyphen:2010,Iacute:cd,iacute:ed,ic:2063,Icirc:ce,icirc:ee,Icy:418,icy:438,Idot:130,IEcy:415,iecy:435,iexcl:a1,iff:21d4,Ifr:2111,ifr:1d526,Igrave:cc,igrave:ec,ii:2148,iiiint:2a0c,iiint:222d,iinfin:29dc,iiota:2129,IJlig:132,ijlig:133,Im:2111,Imacr:12a,imacr:12b,image:2111,ImaginaryI:2148,imagline:2110,imagpart:2111,imath:131,imof:22b7,imped:1b5,Implies:21d2,in:2208,incare:2105,infin:221e,infintie:29dd,inodot:131,Int:222c,int:222b,intcal:22ba,integers:2124,Integral:222b,intercal:22ba,Intersection:22c2,intlarhk:2a17,intprod:2a3c,InvisibleComma:2063,InvisibleTimes:2062,IOcy:401,iocy:451,Iogon:12e,iogon:12f,Iopf:1d540,iopf:1d55a,Iota:399,iota:3b9,iprod:2a3c,iquest:bf,Iscr:2110,iscr:1d4be,isin:2208,isindot:22f5,isinE:22f9,isins:22f4,isinsv:22f3,isinv:2208,it:2062,Itilde:128,itilde:129,Iukcy:406,iukcy:456,Iuml:cf,iuml:ef,Jcirc:134,jcirc:135,Jcy:419,jcy:439,Jfr:1d50d,jfr:1d527,jmath:237,Jopf:1d541,jopf:1d55b,Jscr:1d4a5,jscr:1d4bf,Jsercy:408,jsercy:458,Jukcy:404,jukcy:454,Kappa:39a,kappa:3ba,kappav:3f0,Kcedil:136,kcedil:137,Kcy:41a,kcy:43a,Kfr:1d50e,kfr:1d528,kgreen:138,KHcy:425,khcy:445,KJcy:40c,kjcy:45c,Kopf:1d542,kopf:1d55c,Kscr:1d4a6,kscr:1d4c0,lAarr:21da,Lacute:139,lacute:13a,laemptyv:29b4,lagran:2112,Lambda:39b,lambda:3bb,Lang:27ea,lang:27e8,langd:2991,langle:27e8,lap:2a85,Laplacetrf:2112,laquo:ab,Larr:219e,lArr:21d0,larr:2190,larrb:21e4,larrbfs:291f,larrfs:291d,larrhk:21a9,larrlp:21ab,larrpl:2939,larrsim:2973,larrtl:21a2,lat:2aab,lAtail:291b,latail:2919,late:2aad,lates:2aad.fe00,lBarr:290e,lbarr:290c,lbbrk:2772,lbrace:7b,lbrack:5b,lbrke:298b,lbrksld:298f,lbrkslu:298d,Lcaron:13d,lcaron:13e,Lcedil:13b,lcedil:13c,lceil:2308,lcub:7b,Lcy:41b,lcy:43b,ldca:2936,ldquo:201c,ldquor:201e,ldrdhar:2967,ldrushar:294b,ldsh:21b2,lE:2266,le:2264,LeftAngleBracket:27e8,LeftArrow:2190,Leftarrow:21d0,leftarrow:2190,LeftArrowBar:21e4,LeftArrowRightArrow:21c6,leftarrowtail:21a2,LeftCeiling:2308,LeftDoubleBracket:27e6,LeftDownTeeVector:2961,LeftDownVector:21c3,LeftDownVectorBar:2959,LeftFloor:230a,leftharpoondown:21bd,leftharpoonup:21bc,leftleftarrows:21c7,LeftRightArrow:2194,Leftrightarrow:21d4,leftrightarrow:2194,leftrightarrows:21c6,leftrightharpoons:21cb,leftrightsquigarrow:21ad,LeftRightVector:294e,LeftTee:22a3,LeftTeeArrow:21a4,LeftTeeVector:295a,leftthreetimes:22cb,LeftTriangle:22b2,LeftTriangleBar:29cf,LeftTriangleEqual:22b4,LeftUpDownVector:2951,LeftUpTeeVector:2960,LeftUpVector:21bf,LeftUpVectorBar:2958,LeftVector:21bc,LeftVectorBar:2952,lEg:2a8b,leg:22da,leq:2264,leqq:2266,leqslant:2a7d,les:2a7d,lescc:2aa8,lesdot:2a7f,lesdoto:2a81,lesdotor:2a83,lesg:22da.fe00,lesges:2a93,lessapprox:2a85,lessdot:22d6,lesseqgtr:22da,lesseqqgtr:2a8b,LessEqualGreater:22da,LessFullEqual:2266,LessGreater:2276,lessgtr:2276,LessLess:2aa1,lesssim:2272,LessSlantEqual:2a7d,LessTilde:2272,lfisht:297c,lfloor:230a,Lfr:1d50f,lfr:1d529,lg:2276,lgE:2a91,lHar:2962,lhard:21bd,lharu:21bc,lharul:296a,lhblk:2584,LJcy:409,ljcy:459,Ll:22d8,ll:226a,llarr:21c7,llcorner:231e,Lleftarrow:21da,llhard:296b,lltri:25fa,Lmidot:13f,lmidot:140,lmoust:23b0,lmoustache:23b0,lnap:2a89,lnapprox:2a89,lnE:2268,lne:2a87,lneq:2a87,lneqq:2268,lnsim:22e6,loang:27ec,loarr:21fd,lobrk:27e6,LongLeftArrow:27f5,Longleftarrow:27f8,longleftarrow:27f5,LongLeftRightArrow:27f7,Longleftrightarrow:27fa,longleftrightarrow:27f7,longmapsto:27fc,LongRightArrow:27f6,Longrightarrow:27f9,longrightarrow:27f6,looparrowleft:21ab,looparrowright:21ac,lopar:2985,Lopf:1d543,lopf:1d55d,loplus:2a2d,lotimes:2a34,lowast:2217,lowbar:5f,LowerLeftArrow:2199,LowerRightArrow:2198,loz:25ca,lozenge:25ca,lozf:29eb,lpar:28,lparlt:2993,lrarr:21c6,lrcorner:231f,lrhar:21cb,lrhard:296d,lrm:200e,lrtri:22bf,lsaquo:2039,Lscr:2112,lscr:1d4c1,Lsh:21b0,lsh:21b0,lsim:2272,lsime:2a8d,lsimg:2a8f,lsqb:5b,lsquo:2018,lsquor:201a,Lstrok:141,lstrok:142,LT:3c,Lt:226a,lt:3c,ltcc:2aa6,ltcir:2a79,ltdot:22d6,lthree:22cb,ltimes:22c9,ltlarr:2976,ltquest:2a7b,ltri:25c3,ltrie:22b4,ltrif:25c2,ltrPar:2996,lurdshar:294a,luruhar:2966,lvertneqq:2268.fe00,lvnE:2268.fe00,macr:af,male:2642,malt:2720,maltese:2720,Map:2905,map:21a6,mapsto:21a6,mapstodown:21a7,mapstoleft:21a4,mapstoup:21a5,marker:25ae,mcomma:2a29,Mcy:41c,mcy:43c,mdash:2014,mDDot:223a,measuredangle:2221,MediumSpace:205f,Mellintrf:2133,Mfr:1d510,mfr:1d52a,mho:2127,micro:b5,mid:2223,midast:2a,midcir:2af0,middot:b7,minus:2212,minusb:229f,minusd:2238,minusdu:2a2a,MinusPlus:2213,mlcp:2adb,mldr:2026,mnplus:2213,models:22a7,Mopf:1d544,mopf:1d55e,mp:2213,Mscr:2133,mscr:1d4c2,mstpos:223e,Mu:39c,mu:3bc,multimap:22b8,mumap:22b8,nabla:2207,Nacute:143,nacute:144,nang:2220.20d2,nap:2249,napE:2a70.338,napid:224b.338,napos:149,napprox:2249,natur:266e,natural:266e,naturals:2115,nbsp:a0,nbump:224e.338,nbumpe:224f.338,ncap:2a43,Ncaron:147,ncaron:148,Ncedil:145,ncedil:146,ncong:2247,ncongdot:2a6d.338,ncup:2a42,Ncy:41d,ncy:43d,ndash:2013,ne:2260,nearhk:2924,neArr:21d7,nearr:2197,nearrow:2197,nedot:2250.338,NegativeMediumSpace:200b,NegativeThickSpace:200b,NegativeThinSpace:200b,NegativeVeryThinSpace:200b,nequiv:2262,nesear:2928,nesim:2242.338,NestedGreaterGreater:226b,NestedLessLess:226a,NewLine:a,nexist:2204,nexists:2204,Nfr:1d511,nfr:1d52b,ngE:2267.338,nge:2271,ngeq:2271,ngeqq:2267.338,ngeqslant:2a7e.338,nges:2a7e.338,nGg:22d9.338,ngsim:2275,nGt:226b.20d2,ngt:226f,ngtr:226f,nGtv:226b.338,nhArr:21ce,nharr:21ae,nhpar:2af2,ni:220b,nis:22fc,nisd:22fa,niv:220b,NJcy:40a,njcy:45a,nlArr:21cd,nlarr:219a,nldr:2025,nlE:2266.338,nle:2270,nLeftarrow:21cd,nleftarrow:219a,nLeftrightarrow:21ce,nleftrightarrow:21ae,nleq:2270,nleqq:2266.338,nleqslant:2a7d.338,nles:2a7d.338,nless:226e,nLl:22d8.338,nlsim:2274,nLt:226a.20d2,nlt:226e,nltri:22ea,nltrie:22ec,nLtv:226a.338,nmid:2224,NoBreak:2060,NonBreakingSpace:a0,Nopf:2115,nopf:1d55f,Not:2aec,not:ac,NotCongruent:2262,NotCupCap:226d,NotDoubleVerticalBar:2226,NotElement:2209,NotEqual:2260,NotEqualTilde:2242.338,NotExists:2204,NotGreater:226f,NotGreaterEqual:2271,NotGreaterFullEqual:2267.338,NotGreaterGreater:226b.338,NotGreaterLess:2279,NotGreaterSlantEqual:2a7e.338,NotGreaterTilde:2275,NotHumpDownHump:224e.338,NotHumpEqual:224f.338,notin:2209,notindot:22f5.338,notinE:22f9.338,notinva:2209,notinvb:22f7,notinvc:22f6,NotLeftTriangle:22ea,NotLeftTriangleBar:29cf.338,NotLeftTriangleEqual:22ec,NotLess:226e,NotLessEqual:2270,NotLessGreater:2278,NotLessLess:226a.338,NotLessSlantEqual:2a7d.338,NotLessTilde:2274,NotNestedGreaterGreater:2aa2.338,NotNestedLessLess:2aa1.338,notni:220c,notniva:220c,notnivb:22fe,notnivc:22fd,NotPrecedes:2280,NotPrecedesEqual:2aaf.338,NotPrecedesSlantEqual:22e0,NotReverseElement:220c,NotRightTriangle:22eb,NotRightTriangleBar:29d0.338,NotRightTriangleEqual:22ed,NotSquareSubset:228f.338,NotSquareSubsetEqual:22e2,NotSquareSuperset:2290.338,NotSquareSupersetEqual:22e3,NotSubset:2282.20d2,NotSubsetEqual:2288,NotSucceeds:2281,NotSucceedsEqual:2ab0.338,NotSucceedsSlantEqual:22e1,NotSucceedsTilde:227f.338,NotSuperset:2283.20d2,NotSupersetEqual:2289,NotTilde:2241,NotTildeEqual:2244,NotTildeFullEqual:2247,NotTildeTilde:2249,NotVerticalBar:2224,npar:2226,nparallel:2226,nparsl:2afd.20e5,npart:2202.338,npolint:2a14,npr:2280,nprcue:22e0,npre:2aaf.338,nprec:2280,npreceq:2aaf.338,nrArr:21cf,nrarr:219b,nrarrc:2933.338,nrarrw:219d.338,nRightarrow:21cf,nrightarrow:219b,nrtri:22eb,nrtrie:22ed,nsc:2281,nsccue:22e1,nsce:2ab0.338,Nscr:1d4a9,nscr:1d4c3,nshortmid:2224,nshortparallel:2226,nsim:2241,nsime:2244,nsimeq:2244,nsmid:2224,nspar:2226,nsqsube:22e2,nsqsupe:22e3,nsub:2284,nsubE:2ac5.338,nsube:2288,nsubset:2282.20d2,nsubseteq:2288,nsubseteqq:2ac5.338,nsucc:2281,nsucceq:2ab0.338,nsup:2285,nsupE:2ac6.338,nsupe:2289,nsupset:2283.20d2,nsupseteq:2289,nsupseteqq:2ac6.338,ntgl:2279,Ntilde:d1,ntilde:f1,ntlg:2278,ntriangleleft:22ea,ntrianglelefteq:22ec,ntriangleright:22eb,ntrianglerighteq:22ed,Nu:39d,nu:3bd,num:23,numero:2116,numsp:2007,nvap:224d.20d2,nVDash:22af,nVdash:22ae,nvDash:22ad,nvdash:22ac,nvge:2265.20d2,nvgt:3e.20d2,nvHarr:2904,nvinfin:29de,nvlArr:2902,nvle:2264.20d2,nvlt:3c.20d2,nvltrie:22b4.20d2,nvrArr:2903,nvrtrie:22b5.20d2,nvsim:223c.20d2,nwarhk:2923,nwArr:21d6,nwarr:2196,nwarrow:2196,nwnear:2927,Oacute:d3,oacute:f3,oast:229b,ocir:229a,Ocirc:d4,ocirc:f4,Ocy:41e,ocy:43e,odash:229d,Odblac:150,odblac:151,odiv:2a38,odot:2299,odsold:29bc,OElig:152,oelig:153,ofcir:29bf,Ofr:1d512,ofr:1d52c,ogon:2db,Ograve:d2,ograve:f2,ogt:29c1,ohbar:29b5,ohm:3a9,oint:222e,olarr:21ba,olcir:29be,olcross:29bb,oline:203e,olt:29c0,Omacr:14c,omacr:14d,Omega:3a9,omega:3c9,Omicron:39f,omicron:3bf,omid:29b6,ominus:2296,Oopf:1d546,oopf:1d560,opar:29b7,OpenCurlyDoubleQuote:201c,OpenCurlyQuote:2018,operp:29b9,oplus:2295,Or:2a54,or:2228,orarr:21bb,ord:2a5d,order:2134,orderof:2134,ordf:aa,ordm:ba,origof:22b6,oror:2a56,orslope:2a57,orv:2a5b,oS:24c8,Oscr:1d4aa,oscr:2134,Oslash:d8,oslash:f8,osol:2298,Otilde:d5,otilde:f5,Otimes:2a37,otimes:2297,otimesas:2a36,Ouml:d6,ouml:f6,ovbar:233d,OverBar:203e,OverBrace:23de,OverBracket:23b4,OverParenthesis:23dc,par:2225,para:b6,parallel:2225,parsim:2af3,parsl:2afd,part:2202,PartialD:2202,Pcy:41f,pcy:43f,percnt:25,period:2e,permil:2030,perp:22a5,pertenk:2031,Pfr:1d513,pfr:1d52d,Phi:3a6,phi:3c6,phiv:3d5,phmmat:2133,phone:260e,Pi:3a0,pi:3c0,pitchfork:22d4,piv:3d6,planck:210f,planckh:210e,plankv:210f,plus:2b,plusacir:2a23,plusb:229e,pluscir:2a22,plusdo:2214,plusdu:2a25,pluse:2a72,PlusMinus:b1,plusmn:b1,plussim:2a26,plustwo:2a27,pm:b1,Poincareplane:210c,pointint:2a15,Popf:2119,popf:1d561,pound:a3,Pr:2abb,pr:227a,prap:2ab7,prcue:227c,prE:2ab3,pre:2aaf,prec:227a,precapprox:2ab7,preccurlyeq:227c,Precedes:227a,PrecedesEqual:2aaf,PrecedesSlantEqual:227c,PrecedesTilde:227e,preceq:2aaf,precnapprox:2ab9,precneqq:2ab5,precnsim:22e8,precsim:227e,Prime:2033,prime:2032,primes:2119,prnap:2ab9,prnE:2ab5,prnsim:22e8,prod:220f,Product:220f,profalar:232e,profline:2312,profsurf:2313,prop:221d,Proportion:2237,Proportional:221d,propto:221d,prsim:227e,prurel:22b0,Pscr:1d4ab,pscr:1d4c5,Psi:3a8,psi:3c8,puncsp:2008,Qfr:1d514,qfr:1d52e,qint:2a0c,Qopf:211a,qopf:1d562,qprime:2057,Qscr:1d4ac,qscr:1d4c6,quaternions:210d,quatint:2a16,quest:3f,questeq:225f,QUOT:22,quot:22,rAarr:21db,race:223d.331,Racute:154,racute:155,radic:221a,raemptyv:29b3,Rang:27eb,rang:27e9,rangd:2992,range:29a5,rangle:27e9,raquo:bb,Rarr:21a0,rArr:21d2,rarr:2192,rarrap:2975,rarrb:21e5,rarrbfs:2920,rarrc:2933,rarrfs:291e,rarrhk:21aa,rarrlp:21ac,rarrpl:2945,rarrsim:2974,Rarrtl:2916,rarrtl:21a3,rarrw:219d,rAtail:291c,ratail:291a,ratio:2236,rationals:211a,RBarr:2910,rBarr:290f,rbarr:290d,rbbrk:2773,rbrace:7d,rbrack:5d,rbrke:298c,rbrksld:298e,rbrkslu:2990,Rcaron:158,rcaron:159,Rcedil:156,rcedil:157,rceil:2309,rcub:7d,Rcy:420,rcy:440,rdca:2937,rdldhar:2969,rdquo:201d,rdquor:201d,rdsh:21b3,Re:211c,real:211c,realine:211b,realpart:211c,reals:211d,rect:25ad,REG:ae,reg:ae,ReverseElement:220b,ReverseEquilibrium:21cb,ReverseUpEquilibrium:296f,rfisht:297d,rfloor:230b,Rfr:211c,rfr:1d52f,rHar:2964,rhard:21c1,rharu:21c0,rharul:296c,Rho:3a1,rho:3c1,rhov:3f1,RightAngleBracket:27e9,RightArrow:2192,Rightarrow:21d2,rightarrow:2192,RightArrowBar:21e5,RightArrowLeftArrow:21c4,rightarrowtail:21a3,RightCeiling:2309,RightDoubleBracket:27e7,RightDownTeeVector:295d,RightDownVector:21c2,RightDownVectorBar:2955,RightFloor:230b,rightharpoondown:21c1,rightharpoonup:21c0,rightleftarrows:21c4,rightleftharpoons:21cc,rightrightarrows:21c9,rightsquigarrow:219d,RightTee:22a2,RightTeeArrow:21a6,RightTeeVector:295b,rightthreetimes:22cc,RightTriangle:22b3,RightTriangleBar:29d0,RightTriangleEqual:22b5,RightUpDownVector:294f,RightUpTeeVector:295c,RightUpVector:21be,RightUpVectorBar:2954,RightVector:21c0,RightVectorBar:2953,ring:2da,risingdotseq:2253,rlarr:21c4,rlhar:21cc,rlm:200f,rmoust:23b1,rmoustache:23b1,rnmid:2aee,roang:27ed,roarr:21fe,robrk:27e7,ropar:2986,Ropf:211d,ropf:1d563,roplus:2a2e,rotimes:2a35,RoundImplies:2970,rpar:29,rpargt:2994,rppolint:2a12,rrarr:21c9,Rrightarrow:21db,rsaquo:203a,Rscr:211b,rscr:1d4c7,Rsh:21b1,rsh:21b1,rsqb:5d,rsquo:2019,rsquor:2019,rthree:22cc,rtimes:22ca,rtri:25b9,rtrie:22b5,rtrif:25b8,rtriltri:29ce,RuleDelayed:29f4,ruluhar:2968,rx:211e,Sacute:15a,sacute:15b,sbquo:201a,Sc:2abc,sc:227b,scap:2ab8,Scaron:160,scaron:161,sccue:227d,scE:2ab4,sce:2ab0,Scedil:15e,scedil:15f,Scirc:15c,scirc:15d,scnap:2aba,scnE:2ab6,scnsim:22e9,scpolint:2a13,scsim:227f,Scy:421,scy:441,sdot:22c5,sdotb:22a1,sdote:2a66,searhk:2925,seArr:21d8,searr:2198,searrow:2198,sect:a7,semi:3b,seswar:2929,setminus:2216,setmn:2216,sext:2736,Sfr:1d516,sfr:1d530,sfrown:2322,sharp:266f,SHCHcy:429,shchcy:449,SHcy:428,shcy:448,ShortDownArrow:2193,ShortLeftArrow:2190,shortmid:2223,shortparallel:2225,ShortRightArrow:2192,ShortUpArrow:2191,shy:ad,Sigma:3a3,sigma:3c3,sigmaf:3c2,sigmav:3c2,sim:223c,simdot:2a6a,sime:2243,simeq:2243,simg:2a9e,simgE:2aa0,siml:2a9d,simlE:2a9f,simne:2246,simplus:2a24,simrarr:2972,slarr:2190,SmallCircle:2218,smallsetminus:2216,smashp:2a33,smeparsl:29e4,smid:2223,smile:2323,smt:2aaa,smte:2aac,smtes:2aac.fe00,SOFTcy:42c,softcy:44c,sol:2f,solb:29c4,solbar:233f,Sopf:1d54a,sopf:1d564,spades:2660,spadesuit:2660,spar:2225,sqcap:2293,sqcaps:2293.fe00,sqcup:2294,sqcups:2294.fe00,Sqrt:221a,sqsub:228f,sqsube:2291,sqsubset:228f,sqsubseteq:2291,sqsup:2290,sqsupe:2292,sqsupset:2290,sqsupseteq:2292,squ:25a1,Square:25a1,square:25a1,SquareIntersection:2293,SquareSubset:228f,SquareSubsetEqual:2291,SquareSuperset:2290,SquareSupersetEqual:2292,SquareUnion:2294,squarf:25aa,squf:25aa,srarr:2192,Sscr:1d4ae,sscr:1d4c8,ssetmn:2216,ssmile:2323,sstarf:22c6,Star:22c6,star:2606,starf:2605,straightepsilon:3f5,straightphi:3d5,strns:af,Sub:22d0,sub:2282,subdot:2abd,subE:2ac5,sube:2286,subedot:2ac3,submult:2ac1,subnE:2acb,subne:228a,subplus:2abf,subrarr:2979,Subset:22d0,subset:2282,subseteq:2286,subseteqq:2ac5,SubsetEqual:2286,subsetneq:228a,subsetneqq:2acb,subsim:2ac7,subsub:2ad5,subsup:2ad3,succ:227b,succapprox:2ab8,succcurlyeq:227d,Succeeds:227b,SucceedsEqual:2ab0,SucceedsSlantEqual:227d,SucceedsTilde:227f,succeq:2ab0,succnapprox:2aba,succneqq:2ab6,succnsim:22e9,succsim:227f,SuchThat:220b,Sum:2211,sum:2211,sung:266a,sup1:b9,sup2:b2,sup3:b3,Sup:22d1,sup:2283,supdot:2abe,supdsub:2ad8,supE:2ac6,supe:2287,supedot:2ac4,Superset:2283,SupersetEqual:2287,suphsol:27c9,suphsub:2ad7,suplarr:297b,supmult:2ac2,supnE:2acc,supne:228b,supplus:2ac0,Supset:22d1,supset:2283,supseteq:2287,supseteqq:2ac6,supsetneq:228b,supsetneqq:2acc,supsim:2ac8,supsub:2ad4,supsup:2ad6,swarhk:2926,swArr:21d9,swarr:2199,swarrow:2199,swnwar:292a,szlig:df,Tab:9,target:2316,Tau:3a4,tau:3c4,tbrk:23b4,Tcaron:164,tcaron:165,Tcedil:162,tcedil:163,Tcy:422,tcy:442,tdot:20db,telrec:2315,Tfr:1d517,tfr:1d531,there4:2234,Therefore:2234,therefore:2234,Theta:398,theta:3b8,thetasym:3d1,thetav:3d1,thickapprox:2248,thicksim:223c,ThickSpace:205f.200a,thinsp:2009,ThinSpace:2009,thkap:2248,thksim:223c,THORN:de,thorn:fe,Tilde:223c,tilde:2dc,TildeEqual:2243,TildeFullEqual:2245,TildeTilde:2248,times:d7,timesb:22a0,timesbar:2a31,timesd:2a30,tint:222d,toea:2928,top:22a4,topbot:2336,topcir:2af1,Topf:1d54b,topf:1d565,topfork:2ada,tosa:2929,tprime:2034,TRADE:2122,trade:2122,triangle:25b5,triangledown:25bf,triangleleft:25c3,trianglelefteq:22b4,triangleq:225c,triangleright:25b9,trianglerighteq:22b5,tridot:25ec,trie:225c,triminus:2a3a,TripleDot:20db,triplus:2a39,trisb:29cd,tritime:2a3b,trpezium:23e2,Tscr:1d4af,tscr:1d4c9,TScy:426,tscy:446,TSHcy:40b,tshcy:45b,Tstrok:166,tstrok:167,twixt:226c,twoheadleftarrow:219e,twoheadrightarrow:21a0,Uacute:da,uacute:fa,Uarr:219f,uArr:21d1,uarr:2191,Uarrocir:2949,Ubrcy:40e,ubrcy:45e,Ubreve:16c,ubreve:16d,Ucirc:db,ucirc:fb,Ucy:423,ucy:443,udarr:21c5,Udblac:170,udblac:171,udhar:296e,ufisht:297e,Ufr:1d518,ufr:1d532,Ugrave:d9,ugrave:f9,uHar:2963,uharl:21bf,uharr:21be,uhblk:2580,ulcorn:231c,ulcorner:231c,ulcrop:230f,ultri:25f8,Umacr:16a,umacr:16b,uml:a8,UnderBar:5f,UnderBrace:23df,UnderBracket:23b5,UnderParenthesis:23dd,Union:22c3,UnionPlus:228e,Uogon:172,uogon:173,Uopf:1d54c,uopf:1d566,UpArrow:2191,Uparrow:21d1,uparrow:2191,UpArrowBar:2912,UpArrowDownArrow:21c5,UpDownArrow:2195,Updownarrow:21d5,updownarrow:2195,UpEquilibrium:296e,upharpoonleft:21bf,upharpoonright:21be,uplus:228e,UpperLeftArrow:2196,UpperRightArrow:2197,Upsi:3d2,upsi:3c5,upsih:3d2,Upsilon:3a5,upsilon:3c5,UpTee:22a5,UpTeeArrow:21a5,upuparrows:21c8,urcorn:231d,urcorner:231d,urcrop:230e,Uring:16e,uring:16f,urtri:25f9,Uscr:1d4b0,uscr:1d4ca,utdot:22f0,Utilde:168,utilde:169,utri:25b5,utrif:25b4,uuarr:21c8,Uuml:dc,uuml:fc,uwangle:29a7,vangrt:299c,varepsilon:3f5,varkappa:3f0,varnothing:2205,varphi:3d5,varpi:3d6,varpropto:221d,vArr:21d5,varr:2195,varrho:3f1,varsigma:3c2,varsubsetneq:228a.fe00,varsubsetneqq:2acb.fe00,varsupsetneq:228b.fe00,varsupsetneqq:2acc.fe00,vartheta:3d1,vartriangleleft:22b2,vartriangleright:22b3,Vbar:2aeb,vBar:2ae8,vBarv:2ae9,Vcy:412,vcy:432,VDash:22ab,Vdash:22a9,vDash:22a8,vdash:22a2,Vdashl:2ae6,Vee:22c1,vee:2228,veebar:22bb,veeeq:225a,vellip:22ee,Verbar:2016,verbar:7c,Vert:2016,vert:7c,VerticalBar:2223,VerticalLine:7c,VerticalSeparator:2758,VerticalTilde:2240,VeryThinSpace:200a,Vfr:1d519,vfr:1d533,vltri:22b2,vnsub:2282.20d2,vnsup:2283.20d2,Vopf:1d54d,vopf:1d567,vprop:221d,vrtri:22b3,Vscr:1d4b1,vscr:1d4cb,vsubnE:2acb.fe00,vsubne:228a.fe00,vsupnE:2acc.fe00,vsupne:228b.fe00,Vvdash:22aa,vzigzag:299a,Wcirc:174,wcirc:175,wedbar:2a5f,Wedge:22c0,wedge:2227,wedgeq:2259,weierp:2118,Wfr:1d51a,wfr:1d534,Wopf:1d54e,wopf:1d568,wp:2118,wr:2240,wreath:2240,Wscr:1d4b2,wscr:1d4cc,xcap:22c2,xcirc:25ef,xcup:22c3,xdtri:25bd,Xfr:1d51b,xfr:1d535,xhArr:27fa,xharr:27f7,Xi:39e,xi:3be,xlArr:27f8,xlarr:27f5,xmap:27fc,xnis:22fb,xodot:2a00,Xopf:1d54f,xopf:1d569,xoplus:2a01,xotime:2a02,xrArr:27f9,xrarr:27f6,Xscr:1d4b3,xscr:1d4cd,xsqcup:2a06,xuplus:2a04,xutri:25b3,xvee:22c1,xwedge:22c0,Yacute:dd,yacute:fd,YAcy:42f,yacy:44f,Ycirc:176,ycirc:177,Ycy:42b,ycy:44b,yen:a5,Yfr:1d51c,yfr:1d536,YIcy:407,yicy:457,Yopf:1d550,yopf:1d56a,Yscr:1d4b4,yscr:1d4ce,YUcy:42e,yucy:44e,Yuml:178,yuml:ff,Zacute:179,zacute:17a,Zcaron:17d,zcaron:17e,Zcy:417,zcy:437,Zdot:17b,zdot:17c,zeetrf:2128,ZeroWidthSpace:200b,Zeta:396,zeta:3b6,Zfr:2128,zfr:1d537,ZHcy:416,zhcy:436,zigrarr:21dd,Zopf:2124,zopf:1d56b,Zscr:1d4b5,zscr:1d4cf,zwj:200d,zwnj:200c";
const LEGACY_ENTITIES = "Aacute,aacute,Acirc,acirc,acute,AElig,aelig,Agrave,agrave,AMP,amp,Aring,aring,Atilde,atilde,Auml,auml,brvbar,Ccedil,ccedil,cedil,cent,COPY,copy,curren,deg,divide,Eacute,eacute,Ecirc,ecirc,Egrave,egrave,ETH,eth,Euml,euml,frac12,frac14,frac34,GT,gt,Iacute,iacute,Icirc,icirc,iexcl,Igrave,igrave,iquest,Iuml,iuml,laquo,LT,lt,macr,micro,middot,nbsp,not,Ntilde,ntilde,Oacute,oacute,Ocirc,ocirc,Ograve,ograve,ordf,ordm,Oslash,oslash,Otilde,otilde,Ouml,ouml,para,plusmn,pound,QUOT,quot,raquo,REG,reg,sect,shy,sup1,sup2,sup3,szlig,THORN,thorn,times,Uacute,uacute,Ucirc,ucirc,Ugrave,ugrave,uml,Uuml,uuml,Yacute,yacute,yen,yuml";
