import { z } from "zod";
import { type Activity, id } from "../../shared/index.js";
import { AppError, invalid } from "../errors.js";
import { numericId, stravaId as stravaIdSchema } from "./identifiers.js";

export const endurainActivity = z.looseObject({
  id,
  name: z.string().optional(),
  activity_type: z.string().optional(),
  description: z.string().nullish(),
  private_notes: z.string().nullish(),
  strava_activity_id: numericId.nullish(),
  sources: z.array(z.object({ kind: z.string(), external_id: z.string().nullish() })).optional(),
});
type Destination = z.infer<typeof endurainActivity>;

// Endurain sanitizes Markdown when storing it, including '&' between query parameters.
const markdown = (text: string) => text.replaceAll("&amp;", "&");

function* links(text: string) {
  // A Markdown closing parenthesis is punctuation, but balanced parentheses can belong to a URL.
  const pattern = /(?<=^|[\s(<:"'])https?:\/\/(?:[^\s<>"'`()\\]|\([^\s<>"'`()\\]*\))+/gi;
  let previousEnd = 0;
  for (const match of text.matchAll(pattern)) {
    // A previous URL ending in "race-results" must not label the next link.
    const prefix = text.slice(Math.max(previousEnd, match.index - 80), match.index);
    previousEnd = match.index + match[0].length;
    const raw = markdown(match[0]).replace(/[.,;!*]+$/, "");
    if (!URL.canParse(raw)) continue;
    const url = new URL(raw);
    if (url.username || url.password) continue;
    yield { raw, url, prefix };
  }
}

function raceResultsUrl({ hostname, pathname }: URL) {
  const address = hostname + pathname;
  if (/(?:^|[./_-])(?:race|marathon)[./_-]?results?(?:[./_-]|$)/i.test(address)) return true;
  const raceSite =
    /(?:^|[.-])(?:races?|marathon)(?:[.-]|$)/i.test(hostname) ||
    /(?:^|\.)(?:athlinks|runsignup)\.com$/i.test(hostname);
  return raceSite && /(?:^|[./_-])results?(?:[./_-]|$)/i.test(address);
}

function results(description: string, existing: string) {
  const seen = new Set(Array.from(links(existing), ({ url }) => url.href));
  const additions: string[] = [];
  for (const { url, raw, prefix } of links(description)) {
    if (seen.has(url.href) || /(^|\.)strava\.(?:com|app\.link)\.?$/i.test(url.hostname)) continue;
    const labeled = /(?:^|[\s[(*>])(?:official(?:\s+race)?|race)[ -]+results?\b[\s:*_[\]()<>–—-]*$/i.test(
      prefix,
    );
    if (!labeled && !raceResultsUrl(url)) continue;
    seen.add(url.href);
    additions.push(raw);
  }
  return additions;
}

function stravaSources(activity: Destination) {
  const identified = new Set<string>();
  if (activity.strava_activity_id) identified.add(activity.strava_activity_id);
  for (const source of activity.sources ?? []) {
    if (source.kind === "strava" && source.external_id) identified.add(source.external_id);
  }
  const linked = new Set<string>();
  for (const { url, prefix } of links(activity.private_notes ?? "")) {
    if (url.origin !== "https://www.strava.com" && url.origin !== "https://strava.com") continue;
    const id = /^\/activities\/([0-9]{1,24})\/?$/.exec(url.pathname)?.[1];
    if (!id) continue;
    linked.add(id);
    const label = /\bSource:\s*(?:\[Strava activity (\d+)\]\()?$/.exec(prefix);
    if (label) {
      identified.add(id);
      if (label[1]) identified.add(label[1]);
    }
  }
  return { identified, linked };
}

export function matchesSource(activity: Destination, stravaId: string): boolean {
  if (!stravaIdSchema.safeParse(stravaId).success) return false;
  const { identified, linked } = stravaSources(activity);
  const ids = new Set([...identified, ...linked]);
  return ids.size === 1 && ids.has(stravaId);
}

const append = (text: string | null, extra: string) => (text ? `${text}\n\n${extra}` : extra);

function mappedType(source: Activity, mappings: Record<string, string>) {
  if (Object.hasOwn(mappings, source.type)) return mappings[source.type];
  const sport = source.type.toLowerCase();
  if (sport === "run" && source.trainer) return "treadmill_run";
  return ["walk", "hike", "tennis", "pickleball"].includes(sport) ? sport : undefined;
}

export function metadataPlan(current: Destination, source: Activity, mappings: Record<string, string>) {
  const { stravaId } = source;
  if (!stravaIdSchema.safeParse(stravaId).success) throw invalid("Invalid Strava activity ID");
  if (
    current.name === undefined ||
    current.description === undefined ||
    current.private_notes === undefined ||
    !current.activity_type
  ) {
    throw new AppError(409, "needs_reconciliation", "Endurain did not return complete activity metadata");
  }
  const { identified, linked } = stravaSources(current);
  if (
    (identified.size && (identified.size !== 1 || !identified.has(stravaId))) ||
    (linked.size && (linked.size !== 1 || !linked.has(stravaId)))
  ) {
    throw new AppError(409, "needs_reconciliation", "Endurain contains conflicting Strava identifiers");
  }

  const link = `Source: [Strava activity ${stravaId}](https://www.strava.com/activities/${stravaId})`;
  const notes = current.private_notes ?? "";
  const additions = results(source.description, current.description ?? "");
  const expected = {
    name: source.title,
    private_notes: linked.has(stravaId) ? notes : append(notes, link),
    activity_type: mappedType(source, mappings) ?? current.activity_type,
    description: additions.length
      ? append(current.description, `Official results:\n- ${additions.join("\n- ")}`)
      : current.description,
  };
  if (
    [...expected.name].length > 250 ||
    [...expected.private_notes].length > 2500 ||
    [...(expected.description ?? "")].length > 2500
  ) {
    throw new AppError(
      422,
      "metadata_too_long",
      "Activity metadata exceeds Endurain limits; nothing was truncated",
    );
  }

  const fields = Object.entries(expected);
  return {
    patch: Object.fromEntries(fields.filter(([key, value]) => current[key] !== value)),
    verifiedBy(saved: Destination) {
      return (
        matchesSource(saved, stravaId) &&
        fields.every(([key, value]) => {
          const actual = saved[key];
          if (actual === value) return true;
          return (
            (key === "description" || key === "private_notes") &&
            typeof value === "string" &&
            typeof actual === "string" &&
            markdown(actual) === markdown(value)
          );
        })
      );
    },
  };
}
