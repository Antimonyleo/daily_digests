import { defaultProfile, validateProfile } from "./services.mjs";

// Portable files use an explicit field list. Only a full backup can restore a desk.
export async function portableExport(services, collection, format) {
  const filename = `dailydigest-${collection}.${format}`;
  const json = data => ({ filename, type: "application/json", text: JSON.stringify(data, null, 2) + "\n" });
  if (collection === "saved") {
    const { items } = await services.listSaved({ limit: Infinity });
    if (format === "ris") {
      const papers = items.filter(item => item.section === "research");
      if (!papers.length) throw new Error("No saved research papers yet. Save a paper to export citations.");
      const { text } = await services.ris(papers);
      return { filename, type: "application/x-research-info-systems", text };
    }
    if (!items.length) throw new Error("Save an item before exporting your reading list.");
    return json(items.map(({ section, title, authors, venue, publishedAt, doi, url, abstract, savedAt }) =>
      ({ section, title, authors, venue, publishedAt, doi, url, abstract, savedAt })));
  }

  const profile = await services.getProfile();
  if (!profile?.topics?.length) throw new Error("Save a research topic in Settings first.");
  const lines = value => String(value || "").split("\n").map(s => s.trim()).filter(Boolean);
  const topics = profile.topics.map(({ name, priority, description, aliases }) =>
    ({ name, priority, description, aliases: lines(aliases) }));
  const lists = { authors: lines(profile.authors), seedWorks: lines(profile.seedWorks),
    contextKeywords: lines(profile.contextKeywords), downweight: profile.downweight || [] };
  if (format === "json") return json({ topics, ...lists });

  const parts = ["# Research interests"];
  for (const topic of topics) {
    parts.push(`## ${topic.name}${topic.priority == null ? "" : ` (${topic.priority}%)`}`);
    if (topic.description) parts.push(topic.description);
    if (topic.aliases.length) parts.push("Other names · " + topic.aliases.join(", "));
  }
  const headings = { authors: "Authors to follow", seedWorks: "Example papers",
    contextKeywords: "Context keywords", downweight: "Topics to downweight" };
  for (const [key, entries] of Object.entries(lists)) {
    if (entries.length) parts.push("## " + headings[key], entries.map(s => "- " + s).join("\n"));
  }
  return { filename, type: "text/markdown;charset=utf-8", text: parts.join("\n\n") + "\n" };
}

// Only the exported interest fields may enter Settings, even for an edited file.
export function parseInterests(data) {
  if (data?.format) throw new Error("Use Restore backup to open a full backup.");
  const invalid = new Error("Choose a Research interests JSON or Saved reading JSON file.");
  const strings = list => Array.isArray(list) && list.every(s => typeof s === "string" && !/[\r\n\0]/.test(s));
  if (!Array.isArray(data?.topics) || ![data.authors, data.seedWorks, data.contextKeywords, data.downweight].every(strings)) throw invalid;
  const topics = data.topics.map(t => {
    if (typeof t?.name !== "string" || !t.name.trim() || t.name.trim() === "__proto__"
        || (t.priority != null && (!Number.isInteger(t.priority) || t.priority < 0 || t.priority > 100))
        || typeof (t.description ?? "") !== "string" || t.description?.length > 600
        || !strings(t.aliases) || t.aliases.length > 3 || t.aliases.some(a => a.length > 160 || a.includes(";"))) throw invalid;
    return { name: t.name.trim(), priority: t.priority, aliases: t.aliases.join("\n"), description: t.description || "" };
  });
  const draft = { topics, authors: data.authors.join("\n"), seedWorks: data.seedWorks.join("\n"),
    contextKeywords: data.contextKeywords.join("\n"), downweight: data.downweight };
  const [error] = validateProfile({ ...defaultProfile(), ...draft });
  if (error) throw new Error(error.message);
  return draft;
}

export function savedRecords(rows, text) {
  if (!Array.isArray(rows) || !rows.length) throw new Error("Choose a nonempty Saved reading JSON file.");
  const sections = defaultProfile().sections;
  return rows.map((row, i) => {
    const { section, title, authors, venue, publishedAt, doi, url, abstract, savedAt } = row || {};
    if (!(section === "research" || Object.hasOwn(sections, section))
        || ![section, title, authors, venue, doi, url, abstract].every(s => typeof s === "string")
        || !title.trim() || (url !== "#" && text.safeUrl(url) === "#") || (doi && !text.articleDoi(doi))
        || (publishedAt != null && !/^\d{4}-\d\d-\d\d$/.test(publishedAt))
        || !Number.isFinite(savedAt) || !Number.isFinite(new Date(savedAt).getTime())) {
      throw new Error(`Invalid saved item ${i + 1}. Choose the original Saved reading JSON file.`);
    }
    const item = { section, title, authors, source: venue, published_at: publishedAt,
      url, abstract, metadata: { doi }, identity: doi ? ["doi:" + text.articleDoi(doi)] : [] };
    return { item, at: savedAt };
  });
}

// Distinct calls can share an agency landing page. Keep the title in that key.
export function savedIdentity(item, text) {
  const doi = text.recordDoi(item);
  if (doi) return "doi:" + doi;
  const url = text.itemLink(item);
  return item.section === "research" && url !== "#" ? url
    : JSON.stringify([item.section, url, item.title]);
}
