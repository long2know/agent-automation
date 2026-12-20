import { XMLParser } from "fast-xml-parser";
import { z } from "zod";
import { AppError, invalid } from "../errors.js";

const repeated = new Set(["trk", "trkseg", "trkpt", "Lap", "Track", "Trackpoint"]);
const attributes = new Set(["lat", "lon", "Sport", "StartTime"]);
const MAX_ELEMENTS = 500_000;

function parseXml(bytes: Buffer): unknown {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (/<!DOCTYPE|<!ENTITY|[^\P{Cc}\t\n\r]/iu.test(text)) throw invalid("Unsafe activity XML");
    // Limit memory amplification by tiny elements before building a document tree.
    let elements = 0;
    for (const _ of text.matchAll(/<[^/!?]/g)) {
      if (++elements > MAX_ELEMENTS) throw new AppError(413, "file_too_large", "Too many XML elements");
    }
    const parser = new XMLParser({
      ignoreAttributes: (name) => !attributes.has(name),
      removeNSPrefix: true,
      ignoreDeclaration: true,
      ignorePiTags: true,
      processEntities: false,
      parseTagValue: false,
      maxNestedTags: 32,
      isArray: (name) => repeated.has(name),
    });
    return parser.parse(text, true);
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw invalid("Malformed activity XML; expected UTF-8 TCX or GPX");
  }
}

const decimal = z
  .string()
  .regex(/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i)
  .transform(Number)
  .pipe(z.number());
const metric = decimal.refine((value) => value >= 0);
const latitude = decimal.refine((value) => Math.abs(value) <= 90);
const longitude = decimal.refine((value) => Math.abs(value) <= 180);
const time = z.iso.datetime({ offset: true }).transform(Date.parse).pipe(z.number());
const bpm = z.object({ Value: metric }).transform((entry) => entry.Value);
const empty = z.literal("").transform(() => undefined);

const gpxPoint = z.object({
  "@_lat": latitude,
  "@_lon": longitude,
  time: time.optional(),
  ele: decimal.optional(),
});
const gpxTrack = z.object({ trkseg: z.array(z.object({ trkpt: z.array(gpxPoint).min(1) })).min(1) });
const gpx = z.strictObject({ gpx: z.object({ trk: z.array(gpxTrack).min(1) }) });

export function validateGpx(bytes: Buffer): void {
  if (!gpx.safeParse(parseXml(bytes)).success) throw invalid("Expected a GPX track with valid coordinates");
}

const tpx = z.object({
  RunCadence: metric.optional(),
  Speed: metric.optional(),
  Watts: metric.optional(),
});
const tcxPoint = z.object({
  Time: time,
  Position: z.object({ LatitudeDegrees: latitude, LongitudeDegrees: longitude }).or(z.literal("")).optional(),
  AltitudeMeters: decimal.optional(),
  DistanceMeters: metric.optional(),
  HeartRateBpm: bpm.optional(),
  Cadence: metric.optional(),
  Extensions: z
    .object({ TPX: tpx.or(empty).optional() })
    .or(empty)
    .optional(),
});
const lx = z.object({
  AvgRunCadence: metric.optional(),
  MaxRunCadence: metric.optional(),
  MaxBikeCadence: metric.optional(),
});
const tcxLap = z.object({
  "@_StartTime": time.optional(),
  TotalTimeSeconds: metric.optional(),
  DistanceMeters: metric.optional(),
  Calories: metric.optional(),
  AverageHeartRateBpm: bpm.optional(),
  MaximumHeartRateBpm: bpm.optional(),
  Cadence: metric.optional(),
  Intensity: z.string().optional(),
  TriggerMethod: z.string().optional(),
  Extensions: z
    .object({ LX: lx.or(empty).optional() })
    .or(empty)
    .optional(),
  Track: z.array(z.object({ Trackpoint: z.array(tcxPoint).min(1) })).min(1),
});
const tcxActivity = z.object({
  "@_Sport": z.string().optional(),
  Id: time.optional(),
  Lap: z.array(tcxLap).min(1),
});
const tcx = z.strictObject({
  TrainingCenterDatabase: z.object({ Activities: z.object({ Activity: tcxActivity }) }),
});
export type TcxActivity = z.infer<typeof tcxActivity>;

export function readTcx(bytes: Buffer): TcxActivity {
  const result = tcx.safeParse(parseXml(bytes));
  if (!result.success)
    throw invalid("Expected one TCX activity with timed track points and valid measurements");
  return result.data.TrainingCenterDatabase.Activities.Activity;
}
