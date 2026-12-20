import assert from "node:assert/strict";
import { test } from "node:test";
import type { Activity } from "../../shared/index.js";
import { matchesSource, metadataPlan } from "./metadata.js";

const source: Activity = {
  title: "  Race & recovery 🏃  ",
  stravaId: "123",
  type: "Run",
  start: "2026-01-01T09:00:00Z",
  description: "",
  trainer: false,
};
const link = "Source: [Strava activity 123](https://www.strava.com/activities/123)";
const current = {
  id: "b88d6f6b-53ea-4165-af93-d0f84f4fd247",
  name: source.title,
  private_notes: link,
  description: null,
  activity_type: "trail_run",
};

test("maps configured sports, preserving imported types and honoring custom overrides", () => {
  for (const sport of ["Walk", "Hike", "Tennis", "Pickleball"]) {
    assert.deepEqual(metadataPlan(current, { ...source, type: sport }, {}).patch, {
      activity_type: sport.toLowerCase(),
    });
  }
  assert.deepEqual(metadataPlan(current, source, {}).patch, {});
  assert.deepEqual(metadataPlan(current, { ...source, type: "Ride" }, {}).patch, {});
  const indoor = { ...source, trainer: true };
  assert.deepEqual(metadataPlan(current, indoor, {}).patch, { activity_type: "treadmill_run" });
  assert.deepEqual(metadataPlan(current, indoor, { Run: "virtual_run" }).patch, {
    activity_type: "virtual_run",
  });
});

test("copies only race links, retaining query parameters, existing Markdown and private notes across retries", () => {
  const first = "https://race.test/Race/Results/42?resultSetId=7&bib=3";
  const second = `${first}0`;
  const third = "https://timing.test/view?name=One%20Two&x=A+B#lap-2";
  const before = {
    ...current,
    name: "Old",
    private_notes: "Do not trim.  \nExisting <strong>note</strong>",
    description: `Keep [prior](${first.replace("&", "&amp;")})`,
    gear_id: "bike",
    visibility: "private",
    hide_hr: true,
  };
  const race = {
    ...source,
    description: [
      "Private text and photo: https://photos.test/album",
      "Search: https://private.test/results?q=shoes",
      `Official results: ${first}`,
      `[Official race results](${third})`,
      "Official results: https://www.strava.com/activities/123",
      `(${second}). ${second}`,
      "Race results: https://private:example@timing.test/page",
    ].join("\n"),
  };
  const plan = metadataPlan(before, race, {});
  const expected = `${before.description}\n\nOfficial results:\n- ${third}\n- ${second}`;
  assert.deepEqual(plan.patch, {
    name: source.title,
    private_notes: `${before.private_notes}\n\n${link}`,
    description: expected,
  });
  const saved = {
    ...before,
    name: source.title,
    private_notes: `${before.private_notes}\n\n${link}`,
    description: expected.replace(/&(?!amp;)/g, "&amp;"),
  };
  assert.ok(plan.verifiedBy(saved));
  assert.equal(plan.verifiedBy({ ...saved, private_notes: link }), false);
  assert.equal(
    plan.verifiedBy({ ...saved, description: saved.description.replace("bib=30", "bib=3") }),
    false,
  );
  assert.deepEqual(metadataPlan(saved, race, {}).patch, {});
});

test("generic results, event and timing links stay private without explicit race evidence", () => {
  const privateLinks = [
    "https://results.clinic.example/visit?ref=42",
    "https://events.example/results/visit",
    "https://clinic.example/event/results?id=5",
    "https://timing.example/results?ref=42",
    "https://grace.example/results/42",
    "https://athlinks.com.clinic.example/results/7",
    "https://private.example/results?next=race-results",
  ];
  const plan = (description: string) => metadataPlan(current, { ...source, description }, {}).patch;
  assert.deepEqual(plan(privateLinks.join("\n")), {});

  const labeled = "https://events.example/meet?event=7&bib=31#finish";
  const provider = "https://www.athlinks.com/event/17/results?race=8&bib=31";
  const race = "https://timing.example/race-results";
  const description = [`Race results: ${labeled}`, provider, race, ...privateLinks].join("\n");
  assert.deepEqual(plan(description), {
    description: `Official results:\n- ${labeled}\n- ${provider}\n- ${race}`,
  });
});

test("reconciliation requires an exact native Strava ID or an unambiguous private activity link", () => {
  const bare = { ...current, private_notes: null };
  assert.ok(matchesSource({ ...bare, strava_activity_id: "123" }, "123"));
  assert.ok(matchesSource({ ...bare, sources: [{ kind: "strava", external_id: "123" }] }, "123"));
  assert.ok(matchesSource(current, "123"));
  assert.ok(matchesSource({ ...bare, private_notes: "https://strava.com/activities/123/?share=1" }, "123"));
  assert.equal(matchesSource({ ...current, strava_activity_id: "999" }, "123"), false);
  assert.equal(matchesSource({ ...bare, sources: [{ kind: "garmin", external_id: "123" }] }, "123"), false);
  assert.equal(matchesSource({ ...bare, description: link, start_time: source.start }, "123"), false);
  for (const notes of [
    "Strava activity 123",
    "https://www.strava.com/activities/1234",
    "https://www.strava.com/activities/123/segments",
    "https://www.strava.com.example.test/activities/123",
    "https://elsewhere.test/?url=https://www.strava.com/activities/123",
    "https://www.strava.com/activities/123\nhttps://www.strava.com/activities/456",
    `${link}\nSource: https://www.strava.com/activities/456`,
  ]) {
    assert.equal(matchesSource({ ...bare, private_notes: notes }, "123"), false);
  }
});

test("incomplete, conflicting or oversize metadata cannot be overwritten or truncated", () => {
  for (const activity of [
    { ...current, private_notes: undefined },
    { ...current, strava_activity_id: "124" },
    { ...current, private_notes: link.replaceAll("123", "124") },
    { ...current, private_notes: "https://www.strava.com/activities/124" },
    { ...current, private_notes: `${link}\nhttps://www.strava.com/activities/124` },
  ]) {
    assert.throws(() => metadataPlan(activity, source, {}), { code: "needs_reconciliation" });
  }
  assert.throws(() => metadataPlan({ ...current, private_notes: "a".repeat(2500) }, source, {}), {
    code: "metadata_too_long",
  });
});
