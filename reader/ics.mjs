// Tracked deadlines and calendar files for funding calls, events and calls.
//
// Mirrors web.py: calendar_item and _ics_text (the .ics file, byte for byte),
// _tracked_date, _tracked_view, _tracked_items, _tracked_deadlines and
// _friendly_span; and templates/_countdown.js.j2 (the "in 3 days" countdown).
// reader/fixtures/deadlines-golden.json (tests/test_reader_store.py) holds the
// app's own output for fictional items.
//
// API for the page:
//   calendarFile(record, facts, {now, id}) -> {filename, text, type: "text/calendar"}
//     record: the stored paper (store.getItem(key).record); facts: its
//     opportunityDisplay output, accepted for the agreed signature (the file,
//     like the app's, reads the record's metadata). Throws when the item is
//     not an opportunity or event, or has no usable date (the app's 404/422).
//   trackedViews(await store.trackedItems(), {display, today})
//     -> the Saved page's "Tracked deadlines" rows, soonest first, undated last.
//   comingDeadlines(await store.trackedItems(), {display, today, limit: 6, onPage: Set of keys})
//     -> {rows, more, total} for "Coming deadlines" at the top of the digest.
//   display: opportunityDisplay(metadata, profile, section) (stream C's port of
//   opportunities.opportunity_display); today: the digest's day, "YYYY-MM-DD".
//   daysUntil(iso, now), countdownText(days), countdownSoon(days): the countdown.
// "Stop tracking" is store.setInterested(key, false); "Track again" is
// store.setInterested(key, true).
import { friendlyDate, safeUrl, displaySource, displaySourceName } from "./text.mjs";

const DAY = 86400000;
const DEADLINE_SECTIONS = new Set(["opportunities", "events"]);
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

// ---- Python's date.fromisoformat (3.12) for the forms a stored date takes -------------------

function validDay(year, month, day) {
  if (year < 1 || month < 1 || month > 12 || day < 1) return null;
  const time = Date.UTC(2000, month - 1, day);
  const probe = new Date(time);
  if (probe.getUTCMonth() !== month - 1) return null;
  if (month === 2 && day === 29 && !(year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0))) return null;
  return { year, month, day };
}

// YYYY-MM-DD, YYYYMMDD, YYYY-Www[-D] and YYYYWww[D], as date.fromisoformat
// reads them; null where it raises.
export function pyFromIsoDate(text) {
  const value = String(text);
  let m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value) || /^(\d{4})(\d{2})(\d{2})$/.exec(value);
  if (m) return validDay(Number(m[1]), Number(m[2]), Number(m[3]));
  m = /^(\d{4})-W(\d{2})(?:-(\d))?$/.exec(value) || /^(\d{4})W(\d{2})(\d)?$/.exec(value);
  if (!m) return null;
  const [year, week, weekday] = [Number(m[1]), Number(m[2]), Number(m[3] ?? 1)];
  if (year < 1 || week < 1 || weekday < 1 || weekday > 7) return null;
  const jan4 = new Date(Date.UTC(2000, 0, 4));
  jan4.setUTCFullYear(year);
  const week1 = jan4.getTime() - (((jan4.getUTCDay() + 6) % 7) * DAY);
  const dec28 = new Date(Date.UTC(2000, 11, 28));
  dec28.setUTCFullYear(year);
  const lastWeek = Math.floor((dec28.getTime() - (((dec28.getUTCDay() + 6) % 7) * DAY) - week1) / (7 * DAY)) + 1;
  if (week > lastWeek) return null;
  const when = new Date(week1 + ((week - 1) * 7 + weekday - 1) * DAY);
  return { year: when.getUTCFullYear(), month: when.getUTCMonth() + 1, day: when.getUTCDate() };
}

const pad = (n, width = 2) => String(n).padStart(width, "0");
const dayTime = (d) => {
  const t = new Date(Date.UTC(2000, d.month - 1, d.day));
  t.setUTCFullYear(d.year);
  return t.getTime();
};
const basic = (time) => {
  const d = new Date(time);
  return `${pad(d.getUTCFullYear(), 4)}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`;
};

// ---- The calendar file ---------------------------------------------------------------------

// web._ics_text: escape a property value (no line folding, as the app writes it).
export function icsText(value) {
  return String(value || "").replaceAll("\\", "\\\\").replaceAll("\r\n", "\\n").replaceAll("\r", "\\n")
    .replaceAll("\n", "\\n").replaceAll(",", "\\,").replaceAll(";", "\\;");
}

const pyStr = (value) => (value === true ? "True" : value === false ? "False" : value == null ? "None" : String(value));

export function calendarFile(record, facts = null, { now = Date.now(), id = record?.key } = {}) {
  void facts;
  if (!record || !DEADLINE_SECTIONS.has(record.section || "")) throw new Error("opportunity or event not found");
  const metadata = record.metadata && typeof record.metadata === "object" ? record.metadata : {};
  const rawStart = metadata.event_start || metadata.deadline;
  const rawEnd = metadata.event_end || rawStart;
  const start = pyFromIsoDate([...pyStr(rawStart)].slice(0, 10).join(""));
  const end = pyFromIsoDate([...pyStr(rawEnd)].slice(0, 10).join(""));
  if (!start || !end) throw new Error("this item has no usable date");
  const title = record.title || "DailyDigest opportunity";
  const url = safeUrl(record.url);
  const description = [...String(record.abstract || "")].slice(0, 1000).join("");
  // DATE-valued DTEND is exclusive under RFC 5545.
  const exclusiveEnd = Math.max(dayTime(start), dayTime(end)) + DAY;
  const stamp = new Date(now);
  const dtstamp = `${basic(now)}T${pad(stamp.getUTCHours())}${pad(stamp.getUTCMinutes())}${pad(stamp.getUTCSeconds())}Z`;
  const text = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//DailyDigest//Opportunity Calendar//EN",
    "CALSCALE:GREGORIAN",
    "BEGIN:VEVENT",
    `UID:dailydigest-${id}@localhost`,
    `DTSTAMP:${dtstamp}`,
    `DTSTART;VALUE=DATE:${basic(dayTime(start))}`,
    `DTEND;VALUE=DATE:${basic(exclusiveEnd)}`,
    `SUMMARY:${icsText(title)}`,
    `DESCRIPTION:${icsText(description)}`,
    `URL:${icsText(url)}`,
    "END:VEVENT",
    "END:VCALENDAR",
    "",
  ].join("\r\n");
  return { filename: `dailydigest-${id}.ics`, text, type: "text/calendar" };
}

// ---- Tracked deadlines -----------------------------------------------------------------------

// web._friendly_date over any stored value: only a "YYYY-MM-DD" string is a date.
function friendly(value, reference = null) {
  if (typeof value !== "string") return { label: value ? String(value).trim() : "", iso: "" };
  return friendlyDate(value, reference);
}

// web._friendly_span: "Nov 3–5", "Nov 30–Dec 2", "Dec 30, 2026–Jan 2, 2027".
export function friendlySpan(value, reference = null) {
  const text = String(value || "").trim();
  const parts = text.includes("–") ? text.split("–") : [text];
  if (parts.length === 2 && parts.every((p) => ISO_DATE.test(p.trim()))) {
    const [a, b] = parts.map((p) => p.trim());
    const start = friendlyDate(a, b), endDay = friendlyDate(b, reference);
    if (!start.iso || !endDay.iso) return text;
    const sameYear = a.slice(0, 4) === b.slice(0, 4);
    let last = endDay.label;
    if (sameYear && a.slice(5, 7) === b.slice(5, 7)) last = last.split(" ").slice(1).join(" ");
    return sameYear ? `${start.label}–${last}` : `${friendlyDate(a).label}–${friendlyDate(b).label}`;
  }
  if (ISO_DATE.test(text)) return friendlyDate(text, reference).label;
  return text;
}

// web._tracked_date: the next stated deadline (a call's later stages and an
// event's other routes included), else an upcoming event's start; once all
// have passed, the last of them.
export function trackedDate(facts, isEvent, metadata = {}, today) {
  const stated = [facts?.deadline, ...(Array.isArray(metadata?.deadlines) ? metadata.deadlines : [])
    .filter((row) => row && typeof row === "object" && !Array.isArray(row)).map((row) => row.date)];
  const byIso = new Map();
  for (const when of stated.map((value) => friendly(value))) if (when.iso) byIso.set(when.iso, when);
  const deadlines = [...byIso.values()].sort((x, y) => (x.iso < y.iso ? -1 : x.iso > y.iso ? 1 : 0));
  const start = friendly(String(facts?.event_dates || "").split("–")[0].trim());
  const word = isEvent ? "Deadline" : "Closes";
  const upcoming = deadlines.filter((when) => when.iso >= today);
  if (upcoming.length) return { iso: upcoming[0].iso, label: upcoming[0].label, word };
  if (isEvent && start.iso && (start.iso >= today || !deadlines.length || start.iso > deadlines.at(-1).iso)) {
    return { iso: start.iso, label: start.label, word: "Starts" };
  }
  if (deadlines.length) return { iso: deadlines.at(-1).iso, label: deadlines.at(-1).label, word };
  return { iso: "", label: String(facts?.deadline || "Not stated"), word: "Deadline" };
}

const kindLabel = (kind) => (kind === "event" ? "Event" : kind === "call" ? "Call" : "Funding");

// web._tracked_view for one store.trackedItems() entry.
export function trackedView(entry, facts, { today }) {
  const record = entry.record || {};
  const metadata = record.metadata && typeof record.metadata === "object" ? record.metadata : {};
  const when = trackedDate(facts, facts?.kind === "event", metadata, today);
  return {
    key: entry.key, title: record.title || "", url: safeUrl(record.url),
    source: displaySourceName(displaySource(record)), kind: kindLabel(facts?.kind),
    date_iso: when.iso, date_label: when.label, date_word: when.word,
    event_dates_label: friendlySpan(facts?.event_dates, null),
    location: facts?.location || "", amount: facts?.amount || "",
    eligibility: facts?.eligibility || "", eligibility_reason: facts?.eligibility_reason || "",
    eligibility_note: facts?.eligibility_note || "",
  };
}

// web._tracked_items: every tracked funding, call or event, soonest first, undated last.
export function trackedViews(entries, { display, profile = null, today }) {
  const views = entries.filter((e) => DEADLINE_SECTIONS.has(e.record?.section || "")).map((entry) => {
    const record = entry.record;
    const metadata = record.metadata && typeof record.metadata === "object" ? record.metadata : {};
    return trackedView(entry, display(metadata, profile, record.section || ""), { today });
  });
  return views.map((v, i) => [v, i]).sort(([a, i], [b, j]) => (Boolean(!a.date_iso) - Boolean(!b.date_iso))
    || (a.date_iso < b.date_iso ? -1 : a.date_iso > b.date_iso ? 1 : 0) || i - j).map(([v]) => v);
}

// web._tracked_deadlines: upcoming dates of tracked items for the top of the page.
export function comingDeadlines(entries, { display, profile = null, today, limit = 6, onPage = new Set() }) {
  const tracked = trackedViews(entries, { display, profile, today });
  const upcoming = tracked.filter((v) => v.date_iso && v.date_iso >= today).map((v) => ({ ...v, on_page: onPage.has(v.key) }));
  return { rows: upcoming.slice(0, limit), more: Math.max(0, upcoming.length - limit), total: tracked.length };
}

// templates/_countdown.js.j2: whole days from the reader's local today.
export function daysUntil(iso, now = new Date()) {
  const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  const [year, month, day] = String(iso || "").split("-").map(Number);
  return Math.round((Date.UTC(year, month - 1, day) - today) / 864e5);
}
export const countdownText = (days) => ` · ${days < 0 ? "passed" : days === 0 ? "today" : days === 1 ? "tomorrow"
  : days < 14 ? `in ${days} days` : days < 70 ? `in ${Math.round(days / 7)} weeks` : `in ${Math.round(days / 30.44)} months`}`;
// Highlighted from two weeks before the date.
export const countdownSoon = (days) => days >= 0 && days <= 14;
