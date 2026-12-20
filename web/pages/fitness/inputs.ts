import { DateTime } from "luxon";
import { z } from "zod";
import { activitySchema, name, syncSchema } from "../../../shared/index.js";

export const optionalNumber = {
  setValueAs: (value: string) => (value === "" ? undefined : Number(value)),
};

function localTime(zone: string) {
  return z.string().transform((value, ctx) => {
    if (!value) return undefined;
    const time = DateTime.fromISO(value, { zone });
    if (!time.isValid || !time.toISO({ includeOffset: false }).startsWith(value)) {
      ctx.addIssue({ code: "custom", message: `Enter a valid time in ${zone}.` });
      return z.NEVER;
    }
    return time.toUTC().toISO();
  });
}

const file = z
  .custom<FileList>((value) => value instanceof FileList && value.length === 1, "Select one file.")
  .transform((files) => files[0])
  .pipe(z.file().min(1, "The selected file is empty."));

export const migrationSchema = z.object({
  file: file.refine((item) => /\.json$/i.test(item.name), "Select a JSON state file."),
});

export function originalSchema(zone: string) {
  return activitySchema.extend({
    file: file.refine(
      (item) => /\.(fit|tcx|gpx)(\.gz(ip)?)?$/i.test(item.name),
      "Choose a FIT, TCX or GPX file, optionally compressed with gzip.",
    ),
    stravaId: z
      .string()
      .trim()
      .regex(/^\d{1,24}$/, "Enter the 1–24 digits of the Strava activity ID."),
    title: activitySchema.shape.title.refine((value) => !!value.trim(), "Enter the original title."),
    start: localTime(zone).pipe(activitySchema.shape.start),
  });
}

const sports = z
  .string()
  .transform((value) =>
    value
      .split(",")
      .map((sport) => sport.trim())
      .filter(Boolean),
  )
  .refine(
    (values) => syncSchema.shape.include.safeParse(values).success,
    "Enter up to 100 sport names, each at most 120 characters.",
  );

const mappings = z.string().transform((value, ctx) => {
  const entries = new Map<string, string>();
  for (const line of value.split("\n")) {
    if (!line.trim()) continue;
    const [source, destination, extra] = line.split("=").map((part) => part.trim());
    if (
      extra !== undefined ||
      !name.safeParse(source).success ||
      !name.safeParse(destination).success ||
      entries.has(source)
    ) {
      ctx.addIssue({
        code: "custom",
        message: "Use one Strava type = Endurain type per line, with unique Strava types.",
      });
      return z.NEVER;
    }
    entries.set(source, destination);
  }
  return Object.fromEntries(entries);
});

export function syncFormSchema(zone: string) {
  return syncSchema
    .extend({
      after: localTime(zone).pipe(syncSchema.shape.after),
      before: localTime(zone).pipe(syncSchema.shape.before),
      include: sports,
      exclude: sports,
      mappings,
    })
    .refine(({ after, before }) => !after || !before || Date.parse(after) < Date.parse(before), {
      path: ["before"],
      message: "End must be after start.",
    });
}
