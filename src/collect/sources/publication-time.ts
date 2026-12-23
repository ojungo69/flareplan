import * as z from "zod";

const iso = z.iso.datetime({ offset: true });
const calendarDay = z.iso.date();
const named = /^([A-Z][a-z]{2}) (\d{1,2}), (\d{4})$/;
const rss = /^(\d{1,2}) ([A-Z][a-z]{2}) (\d{4}) (?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)? \S+$/;
const zone = / (?:GMT|UTC|[+-](?:[01]\d|2[0-3])[0-5]\d)$/;

/** Treat date-only publications as UTC days. Date.parse alone normalizes invalid February dates. */
export function publicationTime(date: string) {
  if (calendarDay.safeParse(date).success || iso.safeParse(date).success) return Date.parse(date);
  const stamp = date.replace(/^[A-Z][a-z]{2}, /, "");
  const article = zone.test(stamp) ? rss.exec(stamp) : null;
  const day = named.exec(date);
  const fields = article ?? day;
  if (!fields) return Number.NaN;
  const number = Number(article ? fields[1] : fields[2]);
  const month = article ? fields[2] : fields[1];
  const midnight = new Date(number + " " + month + " " + fields[3] + " 00:00:00 GMT");
  if (midnight.getUTCDate() !== number) return Number.NaN;
  return article ? Date.parse(stamp) : midnight.getTime();
}

export function publicationDay(date?: string) {
  const time = date ? publicationTime(date) : Number.NaN;
  return Number.isFinite(time) ? new Date(time).toISOString().slice(0, 10) : null;
}

export function emptyRange() {
  return { oldest_day: null as string | null, newest_day: null as string | null, dated: 0, undated: 0 };
}

export function recordDay(range: ReturnType<typeof emptyRange>, date?: string) {
  const day = publicationDay(date);
  if (!day) {
    range.undated++;
    return;
  }
  range.dated++;
  if (!range.oldest_day || range.oldest_day > day) range.oldest_day = day;
  if (!range.newest_day || range.newest_day < day) range.newest_day = day;
}
