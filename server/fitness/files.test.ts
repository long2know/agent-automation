import assert from "node:assert/strict";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import type { Activity } from "../../shared/index.js";
import { AppError } from "../errors.js";
import { prepareFile } from "./files.js";

const source: Activity = {
  stravaId: "111",
  title: "Synthetic activity",
  type: "Run",
  trainer: true,
  start: "2025-03-20T09:00:00Z",
  description: "",
};
const activity = (laps: string, sport = "Running") =>
  Buffer.from(`<?xml version="1.0" encoding="UTF-8"?>
  <TrainingCenterDatabase xmlns="http://www.garmin.com/xmlschemas/TrainingCenterDatabase/v2"
    xmlns:ext="http://www.garmin.com/xmlschemas/ActivityExtension/v2">
    <Activities><Activity Sport="${sport}"><Id>${source.start}</Id>${laps}</Activity></Activities>
  </TrainingCenterDatabase>`);
const point = (seconds: string, data = "") =>
  `<Trackpoint><Time>2025-03-20T09:00:${seconds}Z</Time>${data}</Trackpoint>`;
const simple = (data = "") => `<Lap><Track>${point("00", data)}${point("05")}</Track></Lap>`;
const gpx = Buffer.from(`<g:gpx xmlns:g="http://www.topografix.com/GPX/1/1" version="1.1" creator="test">
  <g:trk><g:trkseg><g:trkpt lat="0" lon="0"><g:time>${source.start}</g:time></g:trkpt></g:trkseg></g:trk>
</g:gpx>`);

// An independent reader for the subset of the FIT Profile emitted here.
function checksum(data: Buffer): number {
  let crc = 0;
  for (const byte of data) {
    crc ^= byte;
    for (let n = 0; n < 8; n++) crc = crc & 1 ? (crc >>> 1) ^ 0xa001 : crc >>> 1;
  }
  return crc;
}

function decode(data: Buffer) {
  assert.equal(data.toString("ascii", 8, 12), ".FIT");
  assert.equal(data[0], 14);
  assert.equal(checksum(data.subarray(0, 14)), 0);
  assert.equal(checksum(data), 0);
  const end = data[0] + data.readUInt32LE(4);
  assert.equal(end + 2, data.length);
  const schemas = new Map<number, { id: number; fields: { key: number; size: number; type: number }[] }>();
  const messages = new Map<number, Record<number, number | string>[]>();
  let offset = data[0];
  while (offset < end) {
    const header = data[offset++];
    if (header & 64) {
      assert.equal(data.readUInt16LE(offset), 0);
      const id = data.readUInt16LE(offset + 2);
      const count = data[offset + 4];
      offset += 5;
      const fields = Array.from({ length: count }, () => ({
        key: data[offset++],
        size: data[offset++],
        type: data[offset++],
      }));
      schemas.set(header & 15, { id, fields });
    } else {
      const schema = schemas.get(header);
      assert.ok(schema);
      const fields: Record<number, number | string> = {};
      for (const { key, size, type } of schema.fields) {
        if (type === 7) {
          assert.equal(data[offset + size - 1], 0);
          fields[key] = data.toString("utf8", offset, offset + size - 1);
        } else {
          assert.equal(
            size,
            new Map([
              [0, 1],
              [2, 1],
              [132, 2],
              [134, 4],
              [140, 4],
            ]).get(type),
          );
          const value = data.readUIntLE(offset, size);
          if (value !== 256 ** size - 1) fields[key] = value;
        }
        offset += size;
      }
      const list = messages.get(schema.id) ?? [];
      list.push(fields);
      messages.set(schema.id, list);
    }
  }
  assert.equal(offset, end);
  return (id: number) => messages.get(id) ?? [];
}

test("indoor TCX retains individual samples, timer vs elapsed time, laps, sport and totals without GPS", async () => {
  const tcx = activity(`
    <Lap StartTime="2025-03-20T10:00:00+01:00">
      <TotalTimeSeconds>30.25</TotalTimeSeconds><DistanceMeters>45.67</DistanceMeters><Calories>8</Calories>
      <AverageHeartRateBpm><Value>130</Value></AverageHeartRateBpm>
      <Intensity>Active</Intensity><TriggerMethod>Time</TriggerMethod>
      <Track>${point(
        "00",
        `<DistanceMeters>0</DistanceMeters><AltitudeMeters>100.6</AltitudeMeters>
        <HeartRateBpm><Value>117</Value></HeartRateBpm><Cadence>81</Cadence>
        <Extensions><ext:TPX><ext:Speed>3.2</ext:Speed><ext:Watts>200</ext:Watts></ext:TPX></Extensions>`,
      )}</Track>
      <Track>${point(
        "40.500",
        `<DistanceMeters>45.67</DistanceMeters>
        <HeartRateBpm><Value>140</Value></HeartRateBpm>
        <Extensions><ext:TPX><ext:RunCadence>90</ext:RunCadence></ext:TPX></Extensions>`,
      )}</Track>
    </Lap>
    <Lap StartTime="2025-03-20T09:00:41Z">
      <TotalTimeSeconds>19</TotalTimeSeconds><Calories>10</Calories>
      <Track>${point("43", `<HeartRateBpm><Value>145</Value></HeartRateBpm>`)}
        <Trackpoint><Time>2025-03-20T09:01:00Z</Time><DistanceMeters>72.34</DistanceMeters>
          <HeartRateBpm><Value>149</Value></HeartRateBpm><Cadence>92</Cadence></Trackpoint>
      </Track>
      <Extensions><ext:LX><ext:MaxRunCadence>94</ext:MaxRunCadence></ext:LX></Extensions>
    </Lap>`);
  const fit = await prepareFile("run.TCX.GZ", gzipSync(tcx), source, tcx.length);
  assert.equal(fit.format, "converted");
  assert.equal(fit.filename, "run.fit");
  const message = decode(fit.bytes);
  const start = Date.parse(source.start) / 1000 - 631065600;
  assert.equal(message(0)[0][0], 4);
  assert.deepEqual(message(12)[0], { 0: 1, 1: 1, 3: "Running" });
  assert.deepEqual(message(20), [
    { 253: start, 48: 0, 2: 3003, 3: 117, 4: 81, 5: 0, 6: 3200, 7: 200 },
    { 253: start + 40, 48: 64, 3: 140, 4: 90, 5: 4567 },
    { 253: start + 43, 48: 0, 3: 145 },
    { 253: start + 60, 48: 0, 3: 149, 4: 92, 5: 7234 },
  ]);
  const laps = message(19);
  assert.equal(laps.length, 2);
  assert.equal(laps[0][7], 40500);
  assert.equal(laps[0][8], 30250);
  assert.equal(laps[0][15], 130);
  assert.equal(laps[0][24], 1);
  assert.equal(laps[1][2], start + 41);
  assert.equal(laps[1][9], 2667);
  assert.equal(laps[1][18], 94);
  const [session] = message(18);
  assert.equal(session[2], start);
  assert.equal(session[253], start + 60);
  assert.equal(session[5], 1);
  assert.equal(session[6], 1);
  assert.equal(session[7], 60000);
  assert.equal(session[8], 49250);
  assert.equal(session[9], 7234);
  assert.equal(session[11], 18);
  assert.equal(session[17], 149);
  assert.equal(session[26], 2);
  for (const summary of [...laps, session]) assert.ok(!(3 in summary || 4 in summary));
  assert.equal(message(34)[0][0], 49250);
  assert.equal(message(34)[0][1], 1);
  assert.equal((await prepareFile("run.fit", fit.bytes, source, fit.bytes.length)).format, "original");
});

test("positionless TCX uses source sport for Other, without inventing missing metrics", async () => {
  const tcx = activity(simple("<Position/><Extensions/>"), "Other");
  const fit = await prepareFile("match.tcx", tcx, { ...source, type: "Pickleball", trainer: false }, 4096);
  const message = decode(fit.bytes);
  assert.equal(message(12)[0][3], "Pickleball");
  assert.equal(message(18)[0][5], 64);
  assert.equal(message(18)[0][8], 5000);
  assert.equal(message(18)[0][9], undefined);
  assert.equal(message(18)[0][11], undefined);
});

test("preserves GPX and TCX with a position, even (0,0) on a trainer", async () => {
  const tcx = activity(
    simple(`<Position><LatitudeDegrees>0</LatitudeDegrees>
    <LongitudeDegrees>0</LongitudeDegrees></Position>`),
  );
  const original = await prepareFile("track.tcx", tcx, source, tcx.length);
  assert.deepEqual(original, { filename: "track.tcx", bytes: tcx, format: "original" });
  const gps = await prepareFile("track.gpx.gz", gzipSync(gpx), source, 4096);
  assert.deepEqual(gps, { filename: "track.gpx", bytes: gpx, format: "original" });
});

function framed(data: number[]) {
  const fit = Buffer.from([12, 16, 100, 0, data.length, 0, 0, 0, 46, 70, 73, 84, ...data, 0, 0]);
  fit.writeUInt16LE(checksum(fit.subarray(0, -2)), fit.length - 2);
  return fit;
}

async function reject(name: string, bytes: Buffer, status = 400, limit = 4096) {
  await assert.rejects(prepareFile(name, bytes, source, limit), (error) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.status, status);
    assert.doesNotMatch(error.message, /private-fixture/);
    return true;
  });
}

test("validates FIT structure and CRC, including originals with big endian and compressed messages", async () => {
  const id = [64, 0, 0, 0, 0, 1, 0, 1, 0, 0, 4];
  const records = [65, 0, 1, 0, 20, 2, 253, 4, 134, 3, 1, 2, 1, 66, 0, 0, 0, 128, 161, 132];
  const fit = framed([...id, ...records]);
  const original = await prepareFile("ride.fit.gz", gzipSync(fit), source, 4096);
  assert.deepEqual(original, { filename: "ride.fit", bytes: fit, format: "original" });
  const compressed = framed([...id, ...records, 66, 0, 0, 20, 0, 1, 3, 1, 2, 194, 136]);
  assert.equal((await prepareFile("ride.fit", compressed, source, 4096)).format, "original");
  const damaged = Buffer.from(fit);
  damaged[damaged.length - 3] ^= 1;
  await reject("ride.fit", damaged);
  await reject("ride.fit", fit.subarray(0, 12));
  await reject("ride.fit", framed(id));
  await reject("ride.fit", framed([...id, ...records.slice(0, -1)]));
  await reject("ride.fit", framed([...id.slice(0, -1), 5, ...records]));
  await reject("ride.fit", framed([...id, 3]));
});

test("rejects unsafe filenames, mislabelled, malformed and non-activity XML", async () => {
  for (const name of ["../x.gpx", "path\\x.gpx", "x\r\n.gpx", "x.zip", "x.gpx.gz.gz", "x.tcx", "x.fit"]) {
    await reject(name, gpx);
  }
  await reject("x.gpx", Buffer.alloc(0));
  await reject("x.gpx", Buffer.from("<gpx/>"));
  await reject("x.gpx", Buffer.from(gpx.toString().replace('lat="0"', 'lat="91"')));
  await reject("x.gpx", Buffer.concat([Buffer.from("<!DOCTYPE gpx SYSTEM 'private-fixture'>"), gpx]));
  await reject("x.tcx", Buffer.from("<private-fixture></TCX>"));
  await reject("x.tcx", activity(simple("<Position><LatitudeDegrees>12</LatitudeDegrees></Position>")));
  await reject("x.tcx", activity(simple("<HeartRateBpm><Value>255</Value></HeartRateBpm>")));
  await reject("x.tcx", activity(`<Lap><Track>${point("12")}${point("01")}</Track></Lap>`));
  await reject("x.tcx", activity(`<Lap><Track>${point("99")}</Track></Lap>`));
  await reject("x.tcx", activity("<Lap><Track><Trackpoint/></Track></Lap>"));
});

test("bounds compressed input, inflated bytes and converted FIT; rejects truncated or joined gzip", async () => {
  const compressed = gzipSync(gpx);
  await reject("x.gpx", gpx, 413, gpx.length - 1);
  await reject("x.gpx.gz", compressed, 413, compressed.length - 1);
  await reject("x.gpx.gz", gzipSync(Buffer.alloc(100_000)), 413, 512);
  await reject("x.gpx.gz", compressed.subarray(0, -1));
  await reject("x.gpx.gz", Buffer.concat([compressed, compressed]));
  await reject("x.gpx.gz", gpx);
  const minimal = Buffer.from(`<TrainingCenterDatabase><Activities><Activity>
    ${simple()}</Activity></Activities></TrainingCenterDatabase>`);
  await reject("x.tcx", minimal, 413, minimal.length);
});
