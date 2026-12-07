export function escapeVegaField(field) {
  return field.replace(/[.\\[\]'"]/g, "\\$&");
}

export function isPositiveNumber(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function getFiniteExtent(rows, field) {
  let minVal = Infinity;
  let maxVal = -Infinity;
  for (const d of rows) {
    const v = d[field];
    if (typeof v === "number" && Number.isFinite(v)) {
      if (v < minVal) minVal = v;
      if (v > maxVal) maxVal = v;
    }
  }
  return minVal !== Infinity ? [minVal, maxVal] : undefined;
}

function normalizeXLim(xLim) {
  if (
    Array.isArray(xLim) &&
    xLim.length === 2 &&
    typeof xLim[0] === "number" &&
    Number.isFinite(xLim[0]) &&
    typeof xLim[1] === "number" &&
    Number.isFinite(xLim[1])
  ) {
    return xLim[0] <= xLim[1] ? [xLim[0], xLim[1]] : [xLim[1], xLim[0]];
  }
  return undefined;
}

export function prepareXScale(data, xField, xLim, logScaleX) {
  const originals = data.filter(
    (d) => d.data_type === "original" || !d.data_type,
  );
  const normalizedLim = normalizeXLim(xLim);
  const linearDomain =
    normalizedLim ??
    getFiniteExtent(originals.length > 0 ? originals : data, xField);
  const linearScale = {
    zero: false,
    ...(linearDomain ? { domain: linearDomain } : {}),
  };

  if (!logScaleX) {
    return {
      useLogX: false,
      data,
      scale: linearScale,
      axis: undefined,
    };
  }

  const positiveData = data.filter((d) => isPositiveNumber(d[xField]));
  if (positiveData.length === 0) {
    return {
      useLogX: false,
      data,
      scale: linearScale,
      axis: undefined,
    };
  }

  const positiveOriginals = positiveData.filter(
    (d) => d.data_type === "original" || !d.data_type,
  );
  const [minVal, maxVal] = getFiniteExtent(
    positiveOriginals.length > 0 ? positiveOriginals : positiveData,
    xField,
  );

  const halfDecade = Math.sqrt(10);
  let domain = [minVal, maxVal];
  if (normalizedLim) {
    const [lo, hi] = normalizedLim;
    if (isPositiveNumber(lo) && isPositiveNumber(hi)) {
      domain = [lo, hi];
    } else if (isPositiveNumber(hi)) {
      domain = minVal <= hi ? [minVal, hi] : [hi / halfDecade, hi];
    }
  }

  if (domain[0] === domain[1]) {
    // Pad a zero-width positive domain by half a decade on each side so
    // Vega-Lite renders readable surrounding ticks rather than a single tick.
    domain = [domain[0] / halfDecade, domain[1] * halfDecade];
  }

  return {
    useLogX: true,
    data: positiveData,
    scale: { type: "log", domain },
    axis: { tickCount: 7, labelOverlap: "greedy" },
  };
}
