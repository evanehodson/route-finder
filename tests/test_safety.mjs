/* Road-safety classifier tests. Run with:
 *   node --test tests/test_safety.mjs
 */

import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

const require = createRequire(import.meta.url);
require("../docs/safety.js");
const RS = globalThis.RouteSafety;

test("trails and paths are traffic-free", () => {
  for (const highway of ["footway", "path", "track", "bridleway", "cycleway", "pedestrian"]) {
    assert.equal(RS.classifyWay({ highway }), 0, highway);
  }
});

test("quiet streets stay quiet, unknown small roads are moderate", () => {
  assert.equal(RS.classifyWay({ highway: "residential" }), 1);
  assert.equal(RS.classifyWay({ highway: "service" }), 1);
  assert.equal(RS.classifyWay({ highway: "tertiary" }), 2);
  assert.equal(RS.classifyWay({ highway: "unclassified" }), 2);
});

test("road class escalates stress", () => {
  assert.equal(RS.classifyWay({ highway: "secondary" }), 3);
  assert.equal(RS.classifyWay({ highway: "primary" }), 4);
  assert.equal(RS.classifyWay({ highway: "trunk" }), 5);
});

test("sidewalk lowers stress and explicit absence raises it", () => {
  assert.equal(RS.classifyWay({ highway: "primary", sidewalk: "both" }), 2);
  assert.equal(RS.classifyWay({ highway: "secondary", sidewalk: "yes" }), 2);
  assert.equal(RS.classifyWay({ highway: "secondary", sidewalk: "no" }), 4);
  assert.equal(RS.classifyWay({ highway: "residential", sidewalk: "no" }), 2);
});

test("sidewalk sub-tags count", () => {
  assert.equal(RS.classifyWay({ highway: "primary", "sidewalk:right": "yes" }), 2);
  assert.equal(RS.classifyWay({ highway: "primary", "sidewalk:left": "no" }), 5);
  // A separately mapped sidewalk means the road itself is still exposed.
  assert.equal(RS.classifyWay({ highway: "primary", sidewalk: "separate" }), 4);
});

test("link roads inherit their parent traffic class", () => {
  assert.equal(RS.classifyWay({ highway: "tertiary_link" }), 2);
  assert.equal(RS.classifyWay({ highway: "primary_link" }), 4);
  assert.equal(RS.classifyWay({ highway: "primary_link", maxspeed: "55 mph" }), 5);
});

test("maxspeed handles mph, km/h, bare numbers, and lists", () => {
  assert.equal(RS.parseMaxSpeedMph("25 mph"), 25);
  assert.ok(Math.abs(RS.parseMaxSpeedMph("40 km/h") - 24.85) < 0.02);
  assert.ok(Math.abs(RS.parseMaxSpeedMph("40") - 24.85) < 0.02);
  assert.equal(RS.parseMaxSpeedMph("30 mph; 45 mph"), 45);
  assert.equal(RS.parseMaxSpeedMph("walk"), 5);
  assert.equal(RS.parseMaxSpeedMph("none"), 80);
  assert.equal(RS.parseMaxSpeedMph(null), null);
});

test("speed and lanes modify road stress", () => {
  assert.equal(RS.classifyWay({ highway: "unclassified", maxspeed: "55 mph" }), 4);
  assert.equal(RS.classifyWay({ highway: "primary", maxspeed: "25 mph" }), 3);
  assert.equal(RS.classifyWay({ highway: "primary", lanes: "4" }), 5);
  assert.equal(RS.classifyWay({ highway: "primary", lanes: "6" }), 5);
  assert.equal(RS.classifyWay({ highway: "residential", maxspeed: "20 mph" }), 0);
});

test("30 mph roads without a sidewalk are not quiet", () => {
  // Millcreek Canyon Road: tertiary, 30 mph, no sidewalk tag. It is the busy
  // main road even though the class alone would rate it moderate.
  assert.equal(RS.classifyWay({ highway: "tertiary", maxspeed: "30 mph" }), 3);
  assert.equal(RS.classifyWay({ highway: "secondary", maxspeed: "30 mph" }), 4);
  assert.equal(RS.classifyWay({ highway: "residential", maxspeed: "30 mph" }), 2);
  // A mapped sidewalk keeps a slow in-town road comfortable.
  assert.equal(
    RS.classifyWay({ highway: "tertiary", maxspeed: "30 mph", sidewalk: "yes" }),
    2
  );
  // 25 mph and below stays quiet.
  assert.equal(RS.classifyWay({ highway: "tertiary", maxspeed: "25 mph" }), 1);
});

test("search cost rises with stress", () => {
  assert.equal(RS.costMultiplier(0), 1);
  assert.equal(RS.costMultiplier(1), 1);
  assert.ok(RS.costMultiplier(3) > RS.costMultiplier(2));
  assert.ok(RS.costMultiplier(5) > RS.costMultiplier(4));
  assert.equal(RS.isBusy(2), false);
  assert.equal(RS.isBusy(3), true);
});
