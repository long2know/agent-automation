import type { Activity } from "../../shared/index.js";
import { invalid } from "../errors.js";
import type { TcxActivity } from "./files-xml.js";
import { ENUM, FitWriter, STRING, UINT8, UINT16, UINT32 } from "./fit.js";

const FIT_EPOCH = Date.UTC(1989, 11, 31);
const timestamp = (ms: number) => Math.floor((ms - FIT_EPOCH) / 1000);
const scaled = (value: number | undefined, factor: number, offset = 0) =>
  value === undefined ? undefined : Math.round((value + offset) * factor);

// FIT Profile sport/sub_sport. Keep the original sport name even when only a
// broader FIT category is available (TCX itself often just says "Other").
const sports = new Map<string, [number, number]>([
  ["run", [1, 0]],
  ["running", [1, 0]],
  ["treadmill", [1, 1]],
  ["indoorrun", [1, 45]],
  ["virtualrun", [1, 58]],
  ["ride", [2, 0]],
  ["biking", [2, 0]],
  ["cycling", [2, 0]],
  ["indoorcycling", [2, 6]],
  ["virtualride", [2, 58]],
  ["swim", [5, 0]],
  ["swimming", [5, 0]],
  ["tennis", [8, 0]],
  ["workout", [10, 0]],
  ["weighttraining", [10, 20]],
  ["strengthtraining", [10, 20]],
  ["yoga", [10, 43]],
  ["pilates", [10, 44]],
  ["walk", [11, 0]],
  ["walking", [11, 0]],
  ["rowing", [15, 0]],
  ["hike", [17, 0]],
  ["pickleball", [64, 0]],
  ["racquetsport", [64, 0]],
]);

function sportProfile(tcx: TcxActivity, source: Activity) {
  const recorded = tcx["@_Sport"];
  const name = recorded && recorded.toLowerCase() !== "other" ? recorded : source.type;
  const [sport, subSport] = sports.get(name.toLowerCase().replace(/[\s_-]/g, "")) ?? [0, 0];
  if (source.trainer && !subSport) {
    if (sport === 1) return { name, sport, subSport: 1 }; // treadmill
    if (sport === 2) return { name, sport, subSport: 6 }; // indoor cycling
  }
  return { name, sport, subSport };
}

function statistics(values: (number | undefined)[]) {
  let sum = 0;
  let count = 0;
  let max: number | undefined;
  for (const value of values) {
    if (value === undefined) continue;
    sum += value;
    count++;
    max = Math.max(max ?? value, value);
  }
  return { sum: count ? sum : undefined, average: count ? Math.round(sum / count) : undefined, max };
}

const summaryFields = {
  timestamp: [253, UINT32],
  index: [254, UINT16],
  event: [0, ENUM],
  eventType: [1, ENUM],
  startTime: [2, UINT32],
  elapsed: [7, UINT32],
  timer: [8, UINT32],
  distance: [9, UINT32],
  calories: [11, UINT16],
} as const;

const triggers = new Map([
  ["Manual", 0],
  ["Time", 1],
  ["Distance", 2],
]);
const intensities = new Map([
  ["Active", 0],
  ["Resting", 1],
]);

export function encodeIndoorActivity(tcx: TcxActivity, source: Activity): Buffer {
  const first = tcx.Lap[0];
  const start = first["@_StartTime"] ?? tcx.Id ?? first.Track[0].Trackpoint[0].Time;
  const { sport, subSport, name } = sportProfile(tcx, source);
  const writer = new FitWriter(timestamp(start));
  const profile = writer.define(12, {
    sport: [0, ENUM],
    subSport: [1, ENUM],
    name: [3, STRING, Buffer.byteLength(name) + 1],
  });
  profile({ sport, subSport, name });
  const event = writer.define(21, { timestamp: [253, UINT32], event: [0, ENUM], eventType: [1, ENUM] });
  event({ timestamp: timestamp(start), event: 0, eventType: 0 }); // timer start
  const record = writer.define(20, {
    timestamp: [253, UINT32],
    time128: [48, UINT8],
    altitude: [2, UINT16],
    heartRate: [3, UINT8],
    cadence: [4, UINT8],
    distance: [5, UINT32],
    speed: [6, UINT16],
    power: [7, UINT16],
  });
  const lap = writer.define(19, {
    ...summaryFields,
    avgHeartRate: [15, UINT8],
    maxHeartRate: [16, UINT8],
    avgCadence: [17, UINT8],
    maxCadence: [18, UINT8],
    intensity: [23, ENUM],
    trigger: [24, ENUM],
    sport: [25, ENUM],
    subSport: [39, ENUM],
  });

  let last = start;
  let end = start;
  let previousDistance = 0;
  const laps = tcx.Lap.map((entry, index) => {
    const points = entry.Track.flatMap((track) => track.Trackpoint);
    const lapStart = entry["@_StartTime"] ?? (index === 0 ? start : points[0].Time);
    if (lapStart < last) throw invalid("TCX laps are out of order");
    last = lapStart;
    for (const point of points) {
      if (point.Time < last) throw invalid("TCX track points are out of order");
      last = point.Time;
      const extra = point.Extensions?.TPX;
      record({
        timestamp: timestamp(last),
        time128: Math.floor(((last % 1000) * 128) / 1000),
        altitude: scaled(point.AltitudeMeters, 5, 500),
        heartRate: point.HeartRateBpm,
        cadence: point.Cadence ?? extra?.RunCadence,
        distance: scaled(point.DistanceMeters, 100),
        speed: scaled(extra?.Speed, 1000),
        power: extra?.Watts,
      });
    }

    // TCX reports lap timer seconds and cumulative sample distances. Pauses
    // can make elapsed time longer than the timer; don't erase that difference.
    const timer = scaled(entry.TotalTimeSeconds, 1000) ?? last - lapStart;
    const lapEnd = Math.max(last, lapStart + timer);
    end = Math.max(end, lapEnd);
    const sampled = points.findLast((point) => point.DistanceMeters !== undefined)?.DistanceMeters;
    let distance = entry.DistanceMeters;
    if (distance === undefined && sampled !== undefined) {
      distance = sampled >= previousDistance ? sampled - previousDistance : sampled;
    }
    previousDistance += distance ?? 0;
    const heart = statistics(points.map((point) => point.HeartRateBpm));
    const cadence = statistics(points.map((point) => point.Cadence ?? point.Extensions?.TPX?.RunCadence));
    const extra = entry.Extensions?.LX;
    const totals = {
      timer,
      distance: scaled(distance, 100),
      calories: entry.Calories,
      avgHeartRate: entry.AverageHeartRateBpm ?? heart.average,
      maxHeartRate: entry.MaximumHeartRateBpm ?? heart.max,
      avgCadence: entry.Cadence ?? extra?.AvgRunCadence ?? cadence.average,
      maxCadence: extra?.MaxRunCadence ?? extra?.MaxBikeCadence ?? cadence.max,
    };
    lap({
      ...totals,
      index,
      timestamp: timestamp(lapEnd),
      startTime: timestamp(lapStart),
      elapsed: lapEnd - lapStart,
      event: 9,
      eventType: 1,
      sport,
      subSport,
      intensity: intensities.get(entry.Intensity ?? ""),
      trigger: triggers.get(entry.TriggerMethod ?? ""),
    });
    return totals;
  });

  event({ timestamp: timestamp(end), event: 0, eventType: 4 }); // timer stop_all
  const session = writer.define(18, {
    ...summaryFields,
    sport: [5, ENUM],
    subSport: [6, ENUM],
    avgHeartRate: [16, UINT8],
    maxHeartRate: [17, UINT8],
    avgCadence: [18, UINT8],
    maxCadence: [19, UINT8],
    firstLap: [25, UINT16],
    numLaps: [26, UINT16],
  });
  function average(key: "avgHeartRate" | "avgCadence") {
    let weight = 0;
    let total = 0;
    for (const lap of laps) {
      const value = lap[key];
      if (value !== undefined) {
        const duration = lap.timer || 1;
        total += duration * value;
        weight += duration;
      }
    }
    return weight ? Math.round(total / weight) : undefined;
  }
  const timer = laps.reduce((sum, entry) => sum + entry.timer, 0);
  session({
    index: 0,
    timestamp: timestamp(end),
    startTime: timestamp(start),
    elapsed: end - start,
    timer,
    event: 8,
    eventType: 1,
    sport,
    subSport,
    firstLap: 0,
    numLaps: laps.length,
    distance: statistics(laps.map((entry) => entry.distance)).sum,
    calories: statistics(laps.map((entry) => entry.calories)).sum,
    avgHeartRate: average("avgHeartRate"),
    maxHeartRate: statistics(laps.map((entry) => entry.maxHeartRate)).max,
    avgCadence: average("avgCadence"),
    maxCadence: statistics(laps.map((entry) => entry.maxCadence)).max,
  });
  const activity = writer.define(34, {
    timestamp: [253, UINT32],
    timer: [0, UINT32],
    sessions: [1, UINT16],
    type: [2, ENUM],
    event: [3, ENUM],
    eventType: [4, ENUM],
  });
  activity({ timestamp: timestamp(end), timer, sessions: 1, type: 0, event: 26, eventType: 1 });
  return writer.finish();
}
