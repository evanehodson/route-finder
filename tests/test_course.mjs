/* Course-profile tests. Run with:
 *   node --test tests/test_course.mjs
 */

import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

const require = createRequire(import.meta.url);
require("../docs/course.js");
const RC = globalThis.RouteCourse;

const MI = 1609.344;
const FT = 3.280839895;

function climb(distanceM, gainM) {
  const pts = [];
  const n = 40;
  for (let i = 0; i <= n; i++) {
    pts.push([(distanceM * i) / n, (gainM * i) / n]);
  }
  return pts;
}

function triangularLoop(distanceM, gainM) {
  return [
    [0, 0],
    [distanceM / 2, gainM],
    [distanceM, 0],
  ];
}

test("cleanProfile sorts and removes duplicate distances", () => {
  const clean = RC.cleanProfile([
    [30, 3],
    [0, 0],
    [10, 1],
    [10, 1.5],
    [20, NaN],
    [20, 2],
  ]);
  assert.deepEqual(clean, [[0, 0], [10, 1.5], [20, 2], [30, 3]]);
});

test("point-to-point reference stays one-way", () => {
  const t = RC.buildTemplate(climb(1609.344, 100), 0, 1);
  assert.ok(t);
  assert.ok(Math.abs(t.distanceM - MI) < 1);
  assert.ok(Math.abs(t.sectionDistanceM - MI) < 1);
  assert.ok(Math.abs(t.gainM - 100) < 2);
  assert.ok(Math.abs(t.sectionGainM - 100) < 1e-6);
  assert.equal(t.mirrored, undefined);
  assert.ok(Math.abs(t.shape[0]) < 1e-9);
  // A climb ends at its peak; it is not turned into an up-and-down profile.
  assert.ok(Math.abs(t.shape[t.shape.length - 1] - 1) < 1e-6);
});

test("full loop reference stays one-way", () => {
  const t = RC.buildTemplate(triangularLoop(1609.344, 80), 0, 1);
  assert.ok(t);
  assert.equal(t.mirrored, undefined);
  assert.ok(Math.abs(t.distanceM - MI) < 1);
  assert.ok(Math.abs(t.gainM - 80) < 2);
  // The peak is in the middle and the loop returns to its start.
  let peak = 0;
  for (let i = 0; i < t.shape.length; i++) if (t.shape[i] > t.shape[peak]) peak = i;
  assert.ok(peak > 130 && peak < 170);
  assert.ok(Math.abs(t.shape[t.shape.length - 1]) < 1e-6);
});

test("section of a loop stays one-way", () => {
  const loop = triangularLoop(2000, 100);
  const t = RC.buildTemplate(loop, 0, 0.5);
  assert.ok(t);
  assert.equal(t.mirrored, undefined);
  // Selected half is a 1000 m, 100 m climb; it is not mirrored to 2000 m.
  assert.ok(Math.abs(t.distanceM - 1000) < 1);
  assert.ok(Math.abs(t.gainM - 100) < 2);
  assert.ok(Math.abs(t.shape[t.shape.length - 1] - 1) < 1e-6);
});

test("target gain uses the one-way course gain and scales with run distance", () => {
  const pts = [];
  const n = 40;
  for (let i = 0; i <= n; i++) {
    const d = (4000 * i) / n;
    const e = 30 * Math.sin((i / n) * Math.PI * 4);
    pts.push([d, e]);
  }
  const t = RC.buildTemplate(pts, 0, 1);
  assert.ok(t);
  assert.ok(Math.abs(RC.targetGainM(t, t.sectionDistanceM) - t.sectionGainM) < 1e-6);

  const climbT = RC.buildTemplate(climb(2000, 100), 0, 1);
  assert.ok(Math.abs(RC.targetGainM(climbT, 1000) - 50) < 1);
  assert.ok(Math.abs(RC.targetGainM(climbT, 4000) - 200) < 1);
});

test("identical shapes compare near zero; reversed shape is accepted", () => {
  const t = RC.buildTemplate(climb(1609.344, 100), 0, 1, false);
  const same = RC.compareShape(t.shape, t.shape);
  assert.ok(same.error < 1e-9);

  const reversed = new Float64Array(t.shape.length);
  for (let i = 0; i < t.shape.length; i++) reversed[i] = t.shape[t.shape.length - 1 - i];
  const rev = RC.compareShape(reversed, t.shape);
  assert.ok(rev.error < 1e-9);
});

test("a climb in a different part of the run scores worse than the same shape", () => {
  const target = RC.buildTemplate(climb(1609.344, 100), 0, 1, false);
  const pts = climb(1609.344, 100).map(([d, e], i, arr) => {
    // Move the climb to the last quarter of the outbound leg and flatten the rest.
    const x = i / (arr.length - 1);
    return [d, e * Math.max(0, (x - 0.65) / 0.35)];
  });
  const shifted = RC.buildTemplate(pts, 0, 1);
  const same = RC.compareShape(target.shape, target.shape);
  const diff = RC.compareShape(shifted.shape, target.shape);
  assert.ok(diff.error > same.error + 0.05, `${diff.error} vs ${same.error}`);
  assert.ok(RC.matchPercent(diff.error) < RC.matchPercent(same.error));
});

test("profileSummary reports distance and gain", () => {
  const s = RC.profileSummary(climb(1609.344, 100));
  assert.ok(s);
  assert.ok(Math.abs(s.distanceM / MI - 1) < 0.01);
  assert.ok(Math.abs(s.gainM * FT - 100 * FT) < 5);
});
