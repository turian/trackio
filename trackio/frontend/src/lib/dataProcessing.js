const RESERVED_KEYS = [
  "project",
  "run",
  "timestamp",
  "step",
  "time",
  "metrics",
];

export function processRunData(
  logs,
  run,
  smoothingGranularity,
  xAxis,
  logScaleX,
  logScaleY,
) {
  if (!logs || logs.length === 0) return null;

  let rows = logs.map((row) => ({ ...row }));

  if (!Object.hasOwn(rows[0], "step")) {
    rows.forEach((r, i) => (r.step = i));
  }

  let xColumn = "step";
  if (xAxis === "time" && Object.hasOwn(rows[0], "timestamp")) {
    const firstTs = new Date(rows[0].timestamp).getTime();
    rows.forEach((r) => {
      r.time = (new Date(r.timestamp).getTime() - firstTs) / 1000;
    });
    xColumn = "time";
  } else if (
    xAxis !== "step" &&
    rows.some((r) => typeof r[xAxis] === "number" && isFinite(r[xAxis]))
  ) {
    xColumn = xAxis;
  }

  if (logScaleX) {
    rows.forEach((r) => {
      if (r[xColumn] != null) {
        const v = r[xColumn];
        if (xColumn === "time") {
          r[xColumn] = Math.log10(Math.max(v, 0) + 1);
        } else {
          r[xColumn] = v <= 0 ? Math.log10(Math.max(v, 0) + 1) : Math.log10(v);
        }
      }
    });
  }

  const numericCols = getNumericColumns(rows);
  const yCols = numericCols.filter(
    (c) => !RESERVED_KEYS.includes(c) && c !== xColumn,
  );

  if (logScaleY) {
    rows.forEach((r) => {
      yCols.forEach((col) => {
        if (r[col] != null && typeof r[col] === "number") {
          const v = r[col];
          r[col] = v <= 0 ? Math.log10(Math.max(v, 0) + 1) : Math.log10(v);
        }
      });
    });
  }

  const runId = typeof run === "string" ? run : (run?.id ?? run?.name);
  const runName = typeof run === "string" ? run : (run?.name ?? run?.id);

  if (smoothingGranularity > 0) {
    const originals = rows.map((r) => ({
      ...r,
      run: runName,
      run_id: runId,
      series_key: runId,
      data_type: "original",
    }));
    const smoothed = smoothData(rows, yCols, smoothingGranularity).map(
      (r) => ({
        ...r,
        run: runName,
        run_id: runId,
        series_key: runId,
        data_type: "smoothed",
      }),
    );
    return { rows: [...originals, ...smoothed], xColumn };
  }

  return {
    rows: rows.map((r) => ({
      ...r,
      run: runName,
      run_id: runId,
      series_key: runId,
      data_type: "original",
    })),
    xColumn,
  };
}

function smoothData(rows, cols, windowSize) {
  const w = Math.max(3, Math.min(windowSize, rows.length));
  const half = Math.floor(w / 2);
  const prefixSums = {};
  const prefixCounts = {};
  cols.forEach((col) => {
    const sums = new Float64Array(rows.length + 1);
    const counts = new Uint32Array(rows.length + 1);
    for (let i = 0; i < rows.length; i++) {
      const value = rows[i][col];
      const isNumeric = value != null && typeof value === "number";
      sums[i + 1] = sums[i] + (isNumeric ? value : 0);
      counts[i + 1] = counts[i] + (isNumeric ? 1 : 0);
    }
    prefixSums[col] = sums;
    prefixCounts[col] = counts;
  });
  return rows.map((row, i) => {
    const smoothed = { ...row };
    const start = Math.max(0, i - half);
    const end = Math.min(rows.length, i + half + 1);
    cols.forEach((col) => {
      if (row[col] == null || typeof row[col] !== "number") return;
      const count = prefixCounts[col][end] - prefixCounts[col][start];
      smoothed[col] =
        count > 0
          ? (prefixSums[col][end] - prefixSums[col][start]) / count
          : row[col];
    });
    return smoothed;
  });
}

export function getNumericColumns(rows) {
  if (!rows || rows.length === 0) return [];
  const cols = new Set();
  rows.forEach((row) => {
    Object.keys(row).forEach((key) => {
      if (typeof row[key] === "number" && isFinite(row[key])) {
        cols.add(key);
      }
    });
  });
  return Array.from(cols);
}

export function getMetricColumns(rows) {
  return getNumericColumns(rows).filter((c) => !RESERVED_KEYS.includes(c));
}

export function computeOutlierYExtent(
  values,
  sigma,
  { logScale = false } = {},
) {
  if (!values || values.length === 0) return undefined;

  const valid = [];
  let yMin = Infinity;
  let yMax = -Infinity;
  for (const v of values) {
    if (typeof v !== "number" || !Number.isFinite(v)) continue;
    if (logScale && v <= 0) continue;
    valid.push(v);
    if (v < yMin) yMin = v;
    if (v > yMax) yMax = v;
  }

  if (valid.length === 0) return undefined;

  const s = Number(sigma);
  if (!Number.isFinite(s) || s <= 0) {
    return [yMin, yMax];
  }

  const samples = logScale ? valid.map((v) => Math.log10(v)) : valid;
  let maxAbs = 0;
  for (const x of samples) {
    const a = Math.abs(x);
    if (a > maxAbs) maxAbs = a;
  }
  if (maxAbs === 0) {
    return [yMin, yMax];
  }

  let scaledSum = 0;
  for (const x of samples) scaledSum += x / maxAbs;
  const scaledMean = scaledSum / samples.length;

  let maxScaledDev = 0;
  for (const x of samples) {
    const d = Math.abs(x / maxAbs - scaledMean);
    if (d > maxScaledDev) maxScaledDev = d;
  }
  if (!Number.isFinite(maxScaledDev) || maxScaledDev <= 0) {
    return [yMin, yMax];
  }

  let sqSum = 0;
  for (const x of samples) {
    const d = (x / maxAbs - scaledMean) / maxScaledDev;
    sqSum += d * d;
  }
  const scaledStd = maxScaledDev * Math.sqrt(sqSum / samples.length);
  if (!Number.isFinite(scaledStd) || scaledStd <= 0) {
    return [yMin, yMax];
  }

  let lo;
  let hi;
  if (logScale) {
    const mean = scaledMean * maxAbs;
    const std = scaledStd * maxAbs;
    lo = Math.max(yMin, 10 ** (mean - s * std));
    hi = Math.min(yMax, 10 ** (mean + s * std));
  } else {
    const scaledLo = Math.max(yMin / maxAbs, scaledMean - s * scaledStd);
    const scaledHi = Math.min(yMax / maxAbs, scaledMean + s * scaledStd);
    lo = Math.max(yMin, scaledLo * maxAbs);
    hi = Math.min(yMax, scaledHi * maxAbs);
  }

  if (!Number.isFinite(lo) || !Number.isFinite(hi) || lo >= hi) {
    return [yMin, yMax];
  }
  if (logScale && lo <= 0) {
    return [yMin, yMax];
  }
  return [lo, hi];
}

function collectFiniteValues(rows, yField) {
  const values = [];
  let yMin = Infinity;
  let yMax = -Infinity;
  for (const r of rows) {
    const v = r[yField];
    if (typeof v === "number" && Number.isFinite(v)) {
      values.push(v);
      if (v < yMin) yMin = v;
      if (v > yMax) yMax = v;
    }
  }
  return { values, yMin, yMax };
}

function interpolateSegmentY(left, right, x, xColumn, yField) {
  const y0 = left[yField];
  const y1 = right[yField];
  if (y0 === y1) return y0;
  const x0 = left[xColumn];
  const x1 = right[xColumn];
  let t;
  const dx = x1 - x0;
  if (Number.isFinite(dx)) {
    if (dx === 0) return y0;
    t = (x - x0) / dx;
  } else {
    const scale = Math.max(Math.abs(x0), Math.abs(x1));
    const sdx = x1 / scale - x0 / scale;
    if (sdx === 0) return y0;
    t = (x / scale - x0 / scale) / sdx;
  }
  return y0 * (1 - t) + y1 * t;
}

function collectSeriesWindowValues(rows, xColumn, yField, lo, hi) {
  const valid = [];
  for (const r of rows) {
    const x = r[xColumn];
    const y = r[yField];
    if (
      typeof x === "number" &&
      Number.isFinite(x) &&
      typeof y === "number" &&
      Number.isFinite(y)
    ) {
      valid.push(r);
    }
  }
  if (valid.length === 0) return [];

  valid.sort((a, b) => a[xColumn] - b[xColumn]);

  const inWindow = [];
  let leftNeighbor = null;
  let rightNeighbor = null;
  for (const r of valid) {
    const x = r[xColumn];
    if (x < lo) {
      leftNeighbor = r;
    } else if (x > hi) {
      if (rightNeighbor === null) rightNeighbor = r;
    } else {
      inWindow.push(r);
    }
  }

  if (inWindow.length === 0) {
    if (leftNeighbor !== null && rightNeighbor !== null) {
      return [
        interpolateSegmentY(leftNeighbor, rightNeighbor, lo, xColumn, yField),
        interpolateSegmentY(leftNeighbor, rightNeighbor, hi, xColumn, yField),
      ];
    }
    return [];
  }

  const windowStats = collectFiniteValues(inWindow, yField);
  const firstIn = inWindow[0];
  const lastIn = inWindow[inWindow.length - 1];

  if (inWindow.length === 1) {
    const values = [...windowStats.values];
    if (leftNeighbor !== null && firstIn[xColumn] > lo) {
      values.push(leftNeighbor[yField]);
    }
    if (rightNeighbor !== null && lastIn[xColumn] < hi) {
      values.push(rightNeighbor[yField]);
    }
    return values;
  }

  if (windowStats.yMin === windowStats.yMax) {
    const values = [...windowStats.values];
    if (
      leftNeighbor !== null &&
      firstIn[xColumn] > lo &&
      leftNeighbor[yField] !== firstIn[yField]
    ) {
      values.push(interpolateSegmentY(leftNeighbor, firstIn, lo, xColumn, yField));
    }
    if (
      rightNeighbor !== null &&
      lastIn[xColumn] < hi &&
      rightNeighbor[yField] !== lastIn[yField]
    ) {
      values.push(interpolateSegmentY(lastIn, rightNeighbor, hi, xColumn, yField));
    }
    return values;
  }

  return windowStats.values;
}

export function computeVisibleYExtent(
  originals,
  xColumn,
  yField,
  xLim,
  { removeOutliers = false, outlierSigma = 2, logScale = false } = {},
) {
  if (!originals || originals.length === 0) return undefined;

  const s = Number(outlierSigma);
  const applyOutliers = removeOutliers && Number.isFinite(s) && s > 0;

  if (!applyOutliers) {
    const { values, yMin, yMax } = collectFiniteValues(originals, yField);
    return values.length > 0 ? [yMin, yMax] : undefined;
  }

  const plotted = originals.filter(
    (r) => typeof r[xColumn] === "number" && Number.isFinite(r[xColumn]),
  );
  const baseRows = plotted.length > 0 ? plotted : originals;

  const seriesGroups = new Map();
  for (const r of baseRows) {
    const key = r.series_key ?? r.run ?? "";
    let list = seriesGroups.get(key);
    if (!list) {
      list = [];
      seriesGroups.set(key, list);
    }
    list.push(r);
  }

  const lo = xLim ? Math.min(xLim[0], xLim[1]) : null;
  const hi = xLim ? Math.max(xLim[0], xLim[1]) : null;

  let unionMin = Infinity;
  let unionMax = -Infinity;
  for (const groupRows of seriesGroups.values()) {
    const values =
      xLim && plotted.length > 0
        ? collectSeriesWindowValues(groupRows, xColumn, yField, lo, hi)
        : collectFiniteValues(groupRows, yField).values;
    if (values.length === 0) continue;
    const extent = computeOutlierYExtent(values, s, { logScale });
    if (!extent) continue;
    if (extent[0] < unionMin) unionMin = extent[0];
    if (extent[1] > unionMax) unionMax = extent[1];
  }

  if (
    unionMin <= unionMax &&
    Number.isFinite(unionMin) &&
    Number.isFinite(unionMax)
  ) {
    return [unionMin, unionMax];
  }

  const fallback = collectFiniteValues(baseRows, yField);
  if (fallback.values.length === 0) return undefined;
  return computeOutlierYExtent(fallback.values, s, { logScale }) ?? [
    fallback.yMin,
    fallback.yMax,
  ];
}

export function computeMetricPlotData(
  masterData,
  xColumn,
  metric,
  xLim,
  options = {},
) {
  let relevant = masterData.filter(
    (r) => r[metric] != null && r[metric] !== undefined,
  );
  if (xLim) {
    const groups = new Map();
    for (const r of relevant) {
      const key = `${r.series_key || r.run || ""}\0${r.data_type || "original"}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(r);
    }
    const filtered = [];
    for (const [, rows] of groups) {
      rows.sort((a, b) => a[xColumn] - b[xColumn]);
      let lo = 0;
      let hi = rows.length - 1;
      while (lo < rows.length && rows[lo][xColumn] < xLim[0]) lo++;
      while (hi >= 0 && rows[hi][xColumn] > xLim[1]) hi--;
      lo = Math.max(0, lo - 1);
      hi = Math.min(rows.length - 1, hi + 1);
      filtered.push(...rows.slice(lo, hi + 1));
    }
    relevant = filtered;
  }
  const originals = relevant.filter(
    (r) => r.data_type === "original" || !r.data_type,
  );
  const yExtent = computeVisibleYExtent(
    originals,
    xColumn,
    metric,
    xLim,
    options,
  );
  return {
    data: downsample(relevant, xColumn, metric, "series_key", xLim, [
      "run",
      "series_key",
    ]).data,
    yExtent,
  };
}

function downsampleImpl(data, x, y, colorField, xLim, extraFields = []) {
  const columns = [x, y];
  if (colorField && Object.hasOwn(data[0], colorField)) {
    columns.push(colorField);
  }
  columns.push(...extraFields);

  let filtered = data.map((r) => {
    const out = {};
    [...new Set(columns)].forEach((c) => (out[c] = r[c]));
    if (r.data_type) out.data_type = r.data_type;
    if (r.run) out.run = r.run;
    return out;
  });

  const dataXMin = Math.min(...filtered.map((r) => r[x]).filter((v) => v != null));
  const dataXMax = Math.max(...filtered.map((r) => r[x]).filter((v) => v != null));

  let updatedXLim = xLim;
  if (xLim) {
    const [xMin, xMax] = [xLim[0] ?? dataXMin, xLim[1] ?? dataXMax];
    updatedXLim = [xMin, xMax];
  }

  const groups = {};
  if (colorField) {
    filtered.forEach((r) => {
      const key = r[colorField] || "__default";
      if (!groups[key]) groups[key] = [];
      groups[key].push(r);
    });
  } else {
    groups["__default"] = filtered;
  }

  const result = [];
  const nBins = 100;

  Object.values(groups).forEach((groupData) => {
    groupData.sort((a, b) => (a[x] || 0) - (b[x] || 0));

    if (groupData.length < 500) {
      result.push(...groupData);
      return;
    }

    const gXMin = updatedXLim ? updatedXLim[0] : dataXMin;
    const gXMax = updatedXLim ? updatedXLim[1] : dataXMax;

    if (gXMin === gXMax) {
      result.push(...groupData);
      return;
    }

    const targetBinSize = (gXMax - gXMin) / nBins;
    const binSize = 2 ** Math.ceil(Math.log2(targetBinSize));
    if (!Number.isFinite(binSize) || binSize <= 0) {
      result.push(...groupData);
      return;
    }
    const bins = new Map();

    groupData.forEach((r) => {
      const val = r[x];
      if (val == null) return;
      const binIdx = Math.min(
        Math.floor((val - gXMin) / binSize),
        nBins - 1,
      );
      if (!bins.has(binIdx)) bins.set(binIdx, []);
      bins.get(binIdx).push(r);
    });

    bins.forEach((binData) => {
      if (binData.length === 0) return;
      let minRow = binData[0];
      let maxRow = binData[0];
      binData.forEach((r) => {
        if (r[y] < minRow[y]) minRow = r;
        if (r[y] > maxRow[y]) maxRow = r;
      });
      result.push(minRow);
      if (minRow !== maxRow) result.push(maxRow);
    });
  });

  result.sort((a, b) => (a[x] || 0) - (b[x] || 0));
  return { data: result, xLim: updatedXLim };
}

export function downsample(data, x, y, colorField, xLim, extraFields = []) {
  if (!data || data.length === 0) return { data, xLim };

  const splitByDataType =
    data.some((r) => r.data_type) &&
    colorField &&
    data[0] &&
    Object.hasOwn(data[0], colorField);

  if (splitByDataType) {
    const chunks = new Map();
    for (const r of data) {
      const key = `${r[colorField] ?? "__default"}\0${r.data_type ?? "original"}`;
      if (!chunks.has(key)) chunks.set(key, []);
      chunks.get(key).push(r);
    }
    const merged = [];
    let mergedXLim = xLim;
    for (const chunk of chunks.values()) {
      const out = downsampleImpl(chunk, x, y, colorField, xLim, extraFields);
      merged.push(...out.data);
      mergedXLim = out.xLim;
    }
    merged.sort((a, b) => (a[x] || 0) - (b[x] || 0));
    return { data: merged, xLim: mergedXLim };
  }

  return downsampleImpl(data, x, y, colorField, xLim, extraFields);
}

export function groupMetricsByPrefix(metrics, plotOrder = []) {
  const noPrefix = [];
  const withPrefix = {};

  metrics.forEach((m) => {
    if (m.includes("/")) {
      const parts = m.split("/");
      const prefix = parts[0];
      if (!withPrefix[prefix]) withPrefix[prefix] = { direct: [], subgroups: {} };
      if (parts.length === 2) {
        withPrefix[prefix].direct.push(m);
      } else {
        const sub = parts[1];
        if (!withPrefix[prefix].subgroups[sub])
          withPrefix[prefix].subgroups[sub] = [];
        withPrefix[prefix].subgroups[sub].push(m);
      }
    } else {
      noPrefix.push(m);
    }
  });

  function sortMetrics(items) {
    if (!plotOrder || plotOrder.length === 0) return items.sort();
    const ordered = [];
    const remaining = [...items];
    for (const pattern of plotOrder) {
      for (let i = remaining.length - 1; i >= 0; i--) {
        if (matchesPattern(remaining[i], pattern)) {
          ordered.push(remaining[i]);
          remaining.splice(i, 1);
        }
      }
    }
    remaining.sort();
    return [...ordered, ...remaining];
  }

  function matchesPattern(metric, pattern) {
    if (pattern === metric) return true;
    if (pattern.endsWith("/*") && metric.startsWith(pattern.slice(0, -1))) return true;
    if (pattern.includes("*")) {
      const re = new RegExp("^" + pattern.replace(/\*/g, ".*") + "$");
      return re.test(metric);
    }
    return false;
  }

  function getGroupPriority(groupName) {
    if (!plotOrder || plotOrder.length === 0) return Infinity;
    for (let i = 0; i < plotOrder.length; i++) {
      const patternGroup = plotOrder[i].includes("/") ? plotOrder[i].split("/")[0] : "charts";
      if (patternGroup === groupName) return i;
    }
    return Infinity;
  }

  const groups = {};
  if (noPrefix.length > 0) {
    groups["charts"] = { direct: sortMetrics(noPrefix), subgroups: {} };
  }

  const prefixKeys = Object.keys(withPrefix);
  prefixKeys.sort((a, b) => {
    const pa = getGroupPriority(a);
    const pb = getGroupPriority(b);
    if (pa !== pb) return pa - pb;
    return a.localeCompare(b);
  });

  prefixKeys.forEach((prefix) => {
    const g = withPrefix[prefix];
    g.direct = sortMetrics(g.direct);
    Object.keys(g.subgroups).forEach((s) => {
      g.subgroups[s] = sortMetrics(g.subgroups[s]);
    });
    groups[prefix] = g;
  });

  if ("charts" in groups) {
    const chartsPriority = getGroupPriority("charts");
    if (chartsPriority < Infinity) {
      const entries = Object.entries(groups);
      entries.sort(([a], [b]) => {
        const pa = a === "charts" ? chartsPriority : getGroupPriority(a);
        const pb = b === "charts" ? chartsPriority : getGroupPriority(b);
        if (pa !== pb) return pa - pb;
        return a.localeCompare(b);
      });
      const sorted = {};
      entries.forEach(([k, v]) => { sorted[k] = v; });
      return sorted;
    }
  }

  return groups;
}

export function buildColorSpecKey(data, colorField, colorMap) {
  if (!colorField || !data || data.length === 0) return "";
  const seen = new Set();
  const parts = [];
  for (const d of data) {
    const name = d[colorField];
    if (name && !seen.has(name)) {
      seen.add(name);
      parts.push(`${name}:${colorMap[name] ?? "#999"}`);
    }
  }
  parts.sort();
  return parts.join("|");
}

function logMarker(log) {
  if (!log) return null;
  const step = typeof log.step === "number" ? log.step : null;
  const ts = log.timestamp ?? null;
  return { step, ts };
}

// Returns true when the freshly fetched `next` log array carries data the
// cached `prev` array doesn't. We can't use `next.length !== prev.length`
// because the backend caps each response at ~1500 points — once a run
// crosses that threshold, length stops changing and realtime charts freeze.
// Instead compare the last (step, timestamp) pair, which advances with every
// new log even when the returned slice is truncated.
export function logsHaveNewData(prev, next) {
  if (!prev || !next) return Boolean(next);
  if (next.length !== prev.length) return true;
  if (next.length === 0) return false;
  const a = logMarker(prev[prev.length - 1]);
  const b = logMarker(next[next.length - 1]);
  if (!a || !b) return true;
  return a.step !== b.step || a.ts !== b.ts;
}

export function filterMetricsByRegex(metrics, pattern) {
  if (!pattern || !pattern.trim()) return metrics;
  try {
    const re = new RegExp(pattern, "i");
    return metrics.filter((m) => re.test(m));
  } catch {
    return metrics.filter((m) => m.toLowerCase().includes(pattern.toLowerCase()));
  }
}
