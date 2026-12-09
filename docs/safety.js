/* Road-comfort helpers, shared by the routing worker and tests.
 *
 * Safety is about traffic context, not surface. A gravel road can be quiet and
 * safe; a paved arterial can be dangerous.  Each way gets a 0-5 stress score
 * from OSM's highway class plus sidewalk, speed, and lane tags.  Missing tags
 * are treated as "unknown" rather than unsafe, because OSM sidewalk coverage is
 * incomplete.
 */

(function (root) {
  "use strict";

  const BUSY_STRESS = 3;
  const VERY_BUSY_STRESS = 4;

  // Multipliers used as a soft search cost.  Actual distance and gain stay
  // untouched, so route distance bands still work.  Busy roads remain usable
  // for short connectors, but the search prefers quiet alternatives.
  const COST_BY_STRESS = [1, 1, 1.15, 1.8, 3, 5];

  const BASE_STRESS = {
    footway: 0,
    path: 0,
    track: 0,
    bridleway: 0,
    cycleway: 0,
    steps: 0,
    pedestrian: 0,
    corridor: 0,
    elevator: 0,
    living_street: 1,
    residential: 1,
    service: 1,
    unclassified: 2,
    tertiary: 2,
    road: 2,
    secondary: 3,
    primary: 4,
    trunk: 5,
  };

  function clampStress(v) {
    return Math.max(0, Math.min(5, v));
  }

  function parseMaxSpeedMph(value) {
    if (value == null) return null;
    let text = String(value).trim().toLowerCase();
    if (!text) return null;
    if (text === "walk") return 5;
    if (text === "none") return 80;

    // OSM can use "30 mph", "50", "50 km/h", or a semicolon-separated list.
    let best = null;
    for (const part of text.split(";")) {
      const m = part.trim().match(/(\d+(?:\.\d+)?)\s*(mph|km\/h|kmh|kph)?/);
      if (!m) continue;
      const n = parseFloat(m[1]);
      if (!Number.isFinite(n)) continue;
      const unit = m[2] || "km/h"; // bare numbers are km/h by OSM convention
      const mph = unit === "mph" ? n : n / 1.609344;
      if (best === null || mph > best) best = mph;
    }
    return best;
  }

  function parseLanes(value) {
    if (value == null) return null;
    let best = null;
    for (const part of String(value).split(";")) {
      const n = parseFloat(part.trim());
      if (Number.isFinite(n) && (best === null || n > best)) best = n;
    }
    return best;
  }

  function hasSidewalk(tags) {
    const s = String(tags.sidewalk || "").toLowerCase();
    if (s === "yes" || s === "both" || s === "left" || s === "right") {
      return true;
    }
    for (const key of ["sidewalk:left", "sidewalk:right", "sidewalk:both"]) {
      if (String(tags[key] || "").toLowerCase() === "yes") return true;
    }
    return false;
  }

  function hasNoSidewalk(tags) {
    const s = String(tags.sidewalk || "").toLowerCase();
    if (s === "no" || s === "none") return true;
    for (const key of ["sidewalk:left", "sidewalk:right", "sidewalk:both"]) {
      if (String(tags[key] || "").toLowerCase() === "no") return true;
    }
    return false;
  }

  function classifyWay(tags) {
    if (!tags) return 2;
    const highway = tags.highway;
    let base = BASE_STRESS[highway];
    // Motorway-style link roads (primary_link, tertiary_link, …) are walkable
    // connectors in rural areas. They inherit the traffic class of their parent
    // road so they are not mistaken for quiet unknown ways.
    if (base === undefined && typeof highway === "string" && highway.endsWith("_link")) {
      base = BASE_STRESS[highway.slice(0, -5)];
    }
    let stress = base === undefined ? 2 : base;

    if (hasSidewalk(tags)) stress = Math.min(stress, 2);
    else if (hasNoSidewalk(tags)) stress = clampStress(stress + 1);

    const speed = parseMaxSpeedMph(tags.maxspeed);
    if (speed !== null) {
      if (speed >= 55) stress = clampStress(stress + 2);
      else if (speed >= 45) stress = clampStress(stress + 1);
      // A 30+ mph road with no mapped sidewalk is a traffic road even when its
      // class looks moderate — canyon roads and rural collectors live here.
      else if (speed >= 30 && !hasSidewalk(tags)) stress = clampStress(stress + 1);
      else if (speed <= 25) stress = clampStress(stress - 1);
    }

    const lanes = parseLanes(tags.lanes);
    if (lanes !== null) {
      if (lanes >= 6) stress = clampStress(stress + 2);
      else if (lanes >= 4) stress = clampStress(stress + 1);
    }

    return stress;
  }

  function costMultiplier(stress) {
    const s = Math.max(0, Math.min(5, Math.round(Number(stress) || 0)));
    return COST_BY_STRESS[s];
  }

  function isBusy(stress) {
    return stress >= BUSY_STRESS;
  }

  root.RouteSafety = {
    BUSY_STRESS,
    VERY_BUSY_STRESS,
    COST_BY_STRESS,
    parseMaxSpeedMph,
    parseLanes,
    hasSidewalk,
    hasNoSidewalk,
    classifyWay,
    costMultiplier,
    isBusy,
  };
})(typeof self !== "undefined" ? self : globalThis);
