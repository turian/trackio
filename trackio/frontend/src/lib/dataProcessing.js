import { isPositiveNumber, resolveEffectiveXLim } from "./vega.js";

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
  logScaleX = false,
  logScaleY = false,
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

  const numericCols = getNumericColumns(rows);
  const yCols = numericCols.filter(
    (c) => !RESERVED_KEYS.includes(c) && c !== xColumn,
  );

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
    const smoothed = smoothData(
      rows,
      yCols,
      smoothingGranularity,
      xColumn,
      logScaleX,
      logScaleY,
    ).map((r) => ({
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

function smoothData(
  rows,
  cols,
  windowSize,
  xColumn = "step",
  logScaleX = false,
  logScaleY = false,
) {
  const w = Math.max(3, Math.min(windowSize, rows.length));
  const half = Math.floor(w / 2);
  const prefixSums = {};
  const prefixCounts = {};
  const positiveOnlyXCols = {};
  const positiveOnlyYCols = {};
  cols.forEach((col) => {
    const positiveOnlyX =
      logScaleX &&
      rows.some(
        (row) =>
          isPositiveNumber(row[xColumn]) &&
          typeof row[col] === "number" &&
          Number.isFinite(row[col]),
      );
    const positiveOnlyY =
      logScaleY &&
      rows.some(
        (row) =>
          (!positiveOnlyX || isPositiveNumber(row[xColumn])) &&
          isPositiveNumber(row[col]),
      );
    positiveOnlyXCols[col] = positiveOnlyX;
    positiveOnlyYCols[col] = positiveOnlyY;
    const sums = new Float64Array(rows.length + 1);
    const counts = new Uint32Array(rows.length + 1);
    for (let i = 0; i < rows.length; i++) {
      const value = rows[i][col];
      const isNumeric =
        value != null && typeof value === "number" && Number.isFinite(value);
      const include =
        isNumeric &&
        (!positiveOnlyX || isPositiveNumber(rows[i][xColumn])) &&
        (!positiveOnlyY || isPositiveNumber(value));
      sums[i + 1] = sums[i] + (include ? value : 0);
      counts[i + 1] = counts[i] + (include ? 1 : 0);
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
      if (positiveOnlyXCols[col] && !isPositiveNumber(row[xColumn])) return;
      if (positiveOnlyYCols[col] && !isPositiveNumber(row[col])) return;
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

export function computeMetricPlotData(
  masterData,
  xColumn,
  metric,
  xLim,
  logScaleX = false,
  logScaleY = false,
) {
  let relevant = masterData.filter(
    (r) => r[metric] != null && r[metric] !== undefined,
  );
  // Filter non-positive X and Y values before zoom-bridging, yExtent, and downsampling
  // so hidden <= 0 samples don't distort yExtent, bridge across <= 0, or skew bins.
  const filterPositiveX =
    logScaleX && relevant.some((r) => isPositiveNumber(r[xColumn]));
  if (filterPositiveX) {
    relevant = relevant.filter((r) => isPositiveNumber(r[xColumn]));
  }
  const filterPositiveY =
    logScaleY && relevant.some((r) => isPositiveNumber(r[metric]));
  if (filterPositiveY) {
    relevant = relevant.filter((r) => isPositiveNumber(r[metric]));
  }
  const effectiveXLim = resolveEffectiveXLim(xLim, filterPositiveX);
  if (effectiveXLim) {
    const [loLim, hiLim] = effectiveXLim;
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
      while (lo < rows.length && rows[lo][xColumn] < loLim) lo++;
      while (hi >= 0 && rows[hi][xColumn] > hiLim) hi--;
      lo = Math.max(0, lo - 1);
      hi = Math.min(rows.length - 1, hi + 1);
      filtered.push(...rows.slice(lo, hi + 1));
    }
    relevant = filtered;
  }
  const originals = relevant.filter(
    (r) => r.data_type === "original" || !r.data_type,
  );
  let yExtent = undefined;
  if (originals.length > 0) {
    let yMin = Infinity;
    let yMax = -Infinity;
    for (const r of originals) {
      const v = r[metric];
      if (v != null) {
        if (v < yMin) yMin = v;
        if (v > yMax) yMax = v;
      }
    }
    if (yMin !== Infinity) yExtent = [yMin, yMax];
  }
  return {
    data: downsample(
      relevant,
      xColumn,
      metric,
      "series_key",
      effectiveXLim ?? null,
      ["run", "series_key"],
      filterPositiveX,
    ).data,
    yExtent,
  };
}

function downsampleImpl(
  data,
  x,
  y,
  colorField,
  xLim,
  extraFields = [],
  logScaleX = false,
) {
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

  let dataXMin = Infinity;
  let dataXMax = -Infinity;
  let posDataXMin = Infinity;
  let posDataXMax = -Infinity;
  for (const r of filtered) {
    const v = r[x];
    if (typeof v === "number" && Number.isFinite(v)) {
      if (v < dataXMin) dataXMin = v;
      if (v > dataXMax) dataXMax = v;
      if (v > 0) {
        if (v < posDataXMin) posDataXMin = v;
        if (v > posDataXMax) posDataXMax = v;
      }
    }
  }

  let updatedXLim = xLim;
  if (xLim) {
    const rawMin = xLim[0] ?? dataXMin;
    const rawMax = xLim[1] ?? dataXMax;
    updatedXLim = rawMin <= rawMax ? [rawMin, rawMax] : [rawMax, rawMin];
  }

  const useLogBins =
    logScaleX && Number.isFinite(posDataXMin) && posDataXMin > 0;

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

    const bins = new Map();

    if (useLogBins) {
      let effXMin =
        updatedXLim && isPositiveNumber(updatedXLim[0])
          ? updatedXLim[0]
          : posDataXMin;
      let effXMax =
        updatedXLim && isPositiveNumber(updatedXLim[1])
          ? updatedXLim[1]
          : posDataXMax;

      if (effXMin >= effXMax) {
        if (posDataXMin === posDataXMax) {
          result.push(...groupData);
          return;
        }
        effXMin = posDataXMin;
        effXMax = posDataXMax;
      }

      const logMin = Math.log10(effXMin);
      const logMax = Math.log10(effXMax);
      const targetLogBinSize = (logMax - logMin) / nBins;
      const logBinSize = 2 ** Math.ceil(Math.log2(targetLogBinSize));
      if (!Number.isFinite(logBinSize) || logBinSize <= 0) {
        result.push(...groupData);
        return;
      }

      groupData.forEach((r) => {
        const val = r[x];
        if (!isPositiveNumber(val)) return;
        const binIdx = Math.min(
          Math.floor((Math.log10(val) - logMin) / logBinSize),
          nBins - 1,
        );
        if (!bins.has(binIdx)) bins.set(binIdx, []);
        bins.get(binIdx).push(r);
      });
    } else {
      const gXMin = updatedXLim ? updatedXLim[0] : dataXMin;
      const gXMax = updatedXLim ? updatedXLim[1] : dataXMax;

      if (!Number.isFinite(gXMin) || !Number.isFinite(gXMax) || gXMin >= gXMax) {
        result.push(...groupData);
        return;
      }

      const targetBinSize = (gXMax - gXMin) / nBins;
      const binSize = 2 ** Math.ceil(Math.log2(targetBinSize));
      if (!Number.isFinite(binSize) || binSize <= 0) {
        result.push(...groupData);
        return;
      }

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
    }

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

export function downsample(
  data,
  x,
  y,
  colorField,
  xLim,
  extraFields = [],
  logScaleX = false,
) {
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
      const out = downsampleImpl(
        chunk,
        x,
        y,
        colorField,
        xLim,
        extraFields,
        logScaleX,
      );
      merged.push(...out.data);
      mergedXLim = out.xLim;
    }
    merged.sort((a, b) => (a[x] || 0) - (b[x] || 0));
    return { data: merged, xLim: mergedXLim };
  }

  return downsampleImpl(data, x, y, colorField, xLim, extraFields, logScaleX);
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
