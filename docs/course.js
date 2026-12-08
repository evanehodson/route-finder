/* Race-course profile helpers, shared by the page and the routing worker.
 *
 * A course is an ordered series of [distance_m, elevation_m] points.  The
 * reference is always the course **as run, in one direction** — it is never
 * mirrored.  A closed training route (loop, lollipop, or out-and-back) is
 * compared over its whole profile, condensed to the runner's chosen distance,
 * so the run as a whole feels like that stretch of the race.  The reference is
 * only a target shape, not a restriction on route topology.
 */

(function (root) {
  "use strict";

  const MI_TO_M = 1609.344;
  const FT_PER_M = 3.280839895;
  // Keep enough samples to preserve the course's real climbing.  A coarser
  // grid plus smoothing silently erases small rises and makes a rolling course
  // look like a single descent.
  const SHAPE_SAMPLES = 300;

  function clamp01(v) {
    return Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0));
  }

  // Accept either [[d, e], ...] or [{d, e}, ...], sort, and drop bad or
  // non-increasing points so every downstream function can assume a clean,
  // strictly increasing distance series.
  function cleanProfile(points) {
    if (!Array.isArray(points)) return [];
    const arr = [];
    for (let i = 0; i < points.length; i++) {
      const p = points[i];
      const d = Number(Array.isArray(p) ? p[0] : p && p.d);
      const e = Number(Array.isArray(p) ? p[1] : p && p.e);
      if (!Number.isFinite(d) || !Number.isFinite(e)) continue;
      arr.push([d, e]);
    }
    arr.sort((a, b) => a[0] - b[0]);
    const out = [];
    for (const p of arr) {
      if (out.length && p[0] <= out[out.length - 1][0] + 1e-6) {
        // Keep the latest elevation for a duplicate distance.
        if (p[0] <= out[out.length - 1][0] + 1e-6) out[out.length - 1] = p;
        continue;
      }
      out.push(p);
    }
    return out;
  }

  function interpolate(points, d) {
    const n = points.length;
    if (!n) return 0;
    if (d <= points[0][0]) return points[0][1];
    if (d >= points[n - 1][0]) return points[n - 1][1];
    let lo = 0;
    let hi = n - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (points[mid][0] <= d) lo = mid;
      else hi = mid;
    }
    const a = points[lo];
    const b = points[hi];
    const span = b[0] - a[0];
    return span <= 0 ? a[1] : a[1] + (b[1] - a[1]) * ((d - a[0]) / span);
  }

  function sliceProfile(points, startFrac, endFrac) {
    const clean = cleanProfile(points);
    if (clean.length < 2) return [];
    const d0 = clean[0][0];
    const d1 = clean[clean.length - 1][0];
    if (d1 - d0 <= 0) return [];
    const lo = clamp01(Math.min(startFrac, endFrac));
    const hi = clamp01(Math.max(startFrac, endFrac));
    const loD = d0 + (d1 - d0) * lo;
    const hiD = d0 + (d1 - d0) * hi;
    if (hiD - loD <= 1e-6) return [];

    const out = [[loD, interpolate(clean, loD)]];
    for (const p of clean) {
      if (p[0] > loD + 1e-6 && p[0] < hiD - 1e-6) out.push([p[0], p[1]]);
    }
    out.push([hiD, interpolate(clean, hiD)]);
    return out;
  }

  function resampleProfile(points, n) {
    const clean = cleanProfile(points);
    if (clean.length < 2 || n < 2) return null;
    const d0 = clean[0][0];
    const d1 = clean[clean.length - 1][0];
    if (d1 - d0 <= 0) return null;
    const dist = new Float64Array(n);
    const elev = new Float64Array(n);
    let j = 0;
    for (let i = 0; i < n; i++) {
      const d = d0 + (d1 - d0) * (i / (n - 1));
      dist[i] = d;
      while (j + 1 < clean.length - 1 && clean[j + 1][0] < d) j++;
      const a = clean[j];
      const b = clean[j + 1];
      const span = b[0] - a[0];
      elev[i] = span <= 0 ? a[1] : a[1] + (b[1] - a[1]) * ((d - a[0]) / span);
    }
    return { dist, elev };
  }

  function resampleSeries(dist, elev, n) {
    const m = Math.min(dist.length, elev.length);
    if (m < 2 || n < 2) return null;
    const d0 = Number(dist[0]);
    const d1 = Number(dist[m - 1]);
    if (!(d1 > d0)) return null;
    const outD = new Float64Array(n);
    const outE = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const d = d0 + (d1 - d0) * (i / (n - 1));
      outD[i] = d;
      let lo = 0;
      let hi = m - 1;
      while (hi - lo > 1) {
        const mid = (lo + hi) >> 1;
        if (Number(dist[mid]) <= d) lo = mid;
        else hi = mid;
      }
      const a = Number(dist[lo]);
      const b = Number(dist[hi]);
      const span = b - a;
      outE[i] = span <= 0 ? Number(elev[lo])
        : Number(elev[lo]) + (Number(elev[hi]) - Number(elev[lo])) * ((d - a) / span);
    }
    return { dist: outD, elev: outE };
  }

  function profileGain(points) {
    let gain = 0;
    for (let i = 1; i < points.length; i++) {
      const d = points[i][1] - points[i - 1][1];
      if (d > 0) gain += d;
    }
    return gain;
  }

  function seriesGain(elev) {
    let gain = 0;
    for (let i = 1; i < elev.length; i++) {
      const d = elev[i] - elev[i - 1];
      if (d > 0) gain += d;
    }
    return gain;
  }



  function smoothSeries(elev, passes) {
    for (let pass = 0; pass < passes; pass++) {
      const src = elev.slice();
      for (let i = 1; i < elev.length - 1; i++) {
        elev[i] = 0.25 * src[i - 1] + 0.5 * src[i] + 0.25 * src[i + 1];
      }
    }
    return elev;
  }

  function buildTemplate(points, startFrac, endFrac) {
    const section = sliceProfile(points, startFrac, endFrac);
    if (section.length < 2) return null;

    const sectionDistanceM = section[section.length - 1][0] - section[0][0];
    if (!(sectionDistanceM > 0)) return null;
    const sectionGainM = profileGain(section);

    const lo = clamp01(Math.min(startFrac, endFrac));
    const hi = clamp01(Math.max(startFrac, endFrac));

    // Keep the reference one-way.  Resample only; do not smooth away the small
    // rises, because the target gain is scaled from the course's real climbing.
    const series = resampleProfile(section, SHAPE_SAMPLES);
    if (!series) return null;

    const distanceM = series.dist[series.dist.length - 1] - series.dist[0];
    const gainM = seriesGain(series.elev);
    const shape = new Float64Array(SHAPE_SAMPLES);
    if (gainM > 1e-6) {
      const base = series.elev[0];
      for (let i = 0; i < SHAPE_SAMPLES; i++) {
        shape[i] = (series.elev[i] - base) / gainM;
      }
    }

    return {
      section,
      sectionDistanceM,
      sectionGainM,
      distanceM,
      gainM,
      shape,
      startFrac: lo,
      endFrac: hi,
    };
  }

  // Gain of the reference scaled to the chosen run distance.  The whole closed
  // route should climb like the course section when both are condensed to the
  // same distance.
  function targetGainM(template, targetDistanceM) {
    if (!template || !(template.sectionDistanceM > 0)) return 0;
    return template.sectionGainM * (targetDistanceM / template.sectionDistanceM);
  }

  function shapeFromProfile(points, gainM, n) {
    const series = resampleProfile(points, n || SHAPE_SAMPLES);
    if (!series) return null;
    const gain = Number(gainM) || seriesGain(series.elev);
    const shape = new Float64Array(series.elev.length);
    if (gain > 1e-6) {
      const base = series.elev[0];
      for (let i = 0; i < series.elev.length; i++) {
        shape[i] = (series.elev[i] - base) / gain;
      }
    }
    return shape;
  }

  function shapeFromSeries(dist, elev, gainM, n) {
    const series = resampleSeries(dist, elev, n || SHAPE_SAMPLES);
    if (!series) return null;
    const gain = Number(gainM) || seriesGain(series.elev);
    const shape = new Float64Array(series.elev.length);
    if (gain > 1e-6) {
      const base = series.elev[0];
      for (let i = 0; i < series.elev.length; i++) {
        shape[i] = (series.elev[i] - base) / gain;
      }
    }
    return shape;
  }

  function rmsDiff(a, b, reverse) {
    const n = Math.min(a.length, b.length);
    if (!n) return 0;
    let sum = 0;
    for (let i = 0; i < n; i++) {
      const ai = reverse ? a[n - 1 - i] : a[i];
      const d = ai - b[i];
      sum += d * d;
    }
    return Math.sqrt(sum / n);
  }

  function compareShape(shape, targetShape) {
    if (!shape || !targetShape || !shape.length || !targetShape.length) {
      return { error: 1, reverse: false };
    }
    const forward = rmsDiff(shape, targetShape, false);
    const reverse = rmsDiff(shape, targetShape, true);
    return {
      error: Math.min(forward, reverse),
      reverse: reverse < forward,
    };
  }

  function matchPercent(error) {
    const e = Number.isFinite(error) ? error : 1;
    return Math.round(100 * Math.max(0, Math.min(1, 1 - e * 1.4)));
  }

  function profileSummary(points) {
    const clean = cleanProfile(points);
    if (clean.length < 2) return null;
    const series = resampleProfile(clean, 160);
    if (!series) return null;
    return {
      distanceM: series.dist[series.dist.length - 1] - series.dist[0],
      gainM: seriesGain(series.elev),
      points: clean,
    };
  }

  root.RouteCourse = {
    MI_TO_M,
    FT_PER_M,
    SHAPE_SAMPLES,
    cleanProfile,
    interpolate,
    sliceProfile,
    resampleProfile,
    resampleSeries,
    profileGain,
    seriesGain,
    smoothSeries,
    buildTemplate,
    targetGainM,
    shapeFromProfile,
    shapeFromSeries,
    compareShape,
    matchPercent,
    profileSummary,
  };
})(typeof self !== "undefined" ? self : globalThis);
