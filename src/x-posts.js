import { LlmRouterError } from "./runtime.js";

const handle = /^@?([A-Za-z0-9_]{1,15})$/;
const statusLink =
  /^https?:\/\/(?:(?:www|mobile|m)\.)?(?:x|twitter)\.com\/(?:([a-z0-9_]{1,15})|i\/web)\/status\/(\d{1,20})(?:\/(?:photo|video)\/\d+)?\/?(?:[?#][^\s]*)?$/i;

export function postLink(value) {
  if (typeof value !== "string") return;
  const match = statusLink.exec(value.trim());
  if (!match || match[2][0] === "0" || BigInt(match[2]) > 9223372036854775807n) return;
  const user = match[1]?.toLowerCase() === "i" ? undefined : match[1];
  return { id: match[2], user, url: `https://x.com/${user || "i"}/status/${match[2]}` };
}

function day(s) {
  return (
    typeof s === "string" &&
    /^\d{4}-\d{2}-\d{2}$/.test(s) &&
    Number.isFinite(Date.parse(s)) &&
    new Date(s).toISOString().slice(0, 10) === s
  );
}

export function searchFilters({ from, since, until, lang, limit = 10 }) {
  for (const [key, value] of Object.entries({ since, until })) {
    if (value !== undefined && !day(value))
      throw new LlmRouterError(key + " must be a valid YYYY-MM-DD date");
  }
  if (since && until && since >= until)
    throw new LlmRouterError("since must be earlier than until (exclusive)");
  if (from !== undefined && (typeof from !== "string" || !handle.test(from)))
    throw new LlmRouterError("from must be an X handle");
  if (lang !== undefined && (typeof lang !== "string" || !/^[a-z]{2,3}$/i.test(lang)))
    throw new LlmRouterError("lang must be a language code such as en or ko");
  if (!Number.isInteger(limit) || limit < 1 || limit > 50)
    throw new LlmRouterError("limit must be an integer from 1 to 50");
  return { from: from?.replace(/^@/, ""), since, until, lang: lang?.toLowerCase(), limit };
}

function utcTime(id, s) {
  // Modern X Snowflakes encode the exact publication time, even when
  // Grok reports only a day. Older, pre-Snowflake IDs need a real date.
  if (id.length >= 16) {
    const time = Number(BigInt(id) >> 22n) + 1288834974657;
    return time <= Date.now() + 60_000 ? new Date(time).toISOString() : "";
  }
  if (
    typeof s !== "string" ||
    !day(s.slice(0, 10)) ||
    !/T\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/i.test(s.slice(10)) ||
    !Number.isFinite(Date.parse(s))
  )
    return "";
  return new Date(s).toISOString();
}

function mediaDetails(items, validMedia, skipped) {
  const media = [];
  for (const item of Array.isArray(items) ? items : []) {
    const type = item?.type === "animated_gif" ? "gif" : item?.type === "image" ? "photo" : item?.type;
    if (!["photo", "video", "gif"].includes(type) || !validMedia(item.url)) {
      skipped.media++;
      continue;
    }
    const result = { type, url: item.url };
    if (validMedia(item.previewUrl)) result.previewUrl = item.previewUrl;
    if (Number.isSafeInteger(item.durationMs) && item.durationMs > 0) result.durationMs = item.durationMs;
    for (const key of ["description", "altText"])
      if (typeof item[key] === "string" && item[key].trim()) result[key] = item[key];
    media.push(result);
  }
  return media;
}

// The CLI summarizes hosted search results. Recheck the fields we can enforce
// locally before limiting, downloading or rendering any returned content.
export function selectPosts(rows, { query, mode, from, since, until, limit }, validMedia, sources) {
  const target = postLink(query);
  const skipped = { invalid: 0, uncited: 0, differentPost: 0, author: 0, date: 0, duplicate: 0, media: 0 };
  const seen = new Set();
  const posts = [];
  for (const row of rows) {
    const link = postLink(row?.url);
    if (!link || typeof row.text !== "string" || typeof row.author !== "string") {
      skipped.invalid++;
      continue;
    }
    if (target && link.id !== target.id) {
      skipped.differentPost++;
      continue;
    }
    if (sources && !sources.has(link.id)) {
      skipped.uncited++;
      continue;
    }
    const author = row.author.trim();
    const by =
      /\(@([a-z0-9_]{1,15})\)/i.exec(author)?.[1] ||
      /(?:^|\s)@([a-z0-9_]{1,15})(?=$|[\s(,])/i.exec(author)?.[1];
    const cited = sources?.get(link.id);
    const user = link.user || by || cited;
    if (
      (cited && user?.toLowerCase() !== cited.toLowerCase()) ||
      (link.user && by && by.toLowerCase() !== link.user.toLowerCase()) ||
      (from && user?.toLowerCase() !== from.toLowerCase())
    ) {
      skipped.author++;
      continue;
    }
    const createdAt = utcTime(link.id, row.createdAt);
    if (
      !createdAt ||
      (since && createdAt.slice(0, 10) < since) ||
      (until && createdAt.slice(0, 10) >= until)
    ) {
      skipped.date++;
      continue;
    }
    if (seen.has(link.id)) {
      skipped.duplicate++;
      continue;
    }
    seen.add(link.id);
    const post = {
      id: link.id,
      url: link.url,
      author: author || (user ? "@" + user : ""),
      createdAt,
      text: row.text,
      media: row.media,
    };
    for (const key of ["likes", "reposts", "replies"])
      if (Number.isSafeInteger(row[key]) && row[key] >= 0) post[key] = row[key];
    posts.push(post);
  }
  if (mode === "latest") posts.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const selected = posts.slice(0, limit);
  for (const post of selected) post.media = mediaDetails(post.media, validMedia, skipped);
  const notes = Object.entries(skipped)
    .filter(([key, n]) => key !== "media" && n)
    .map(([k, n]) => k + "=" + n);
  if (posts.length > limit) notes.push("overLimit=" + (posts.length - limit));
  return { posts: selected, skipped, notes };
}
