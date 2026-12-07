export function escapeVegaField(field) {
  return field.replace(/[.\\[\]'"]/g, "\\$&");
}

export function isPositiveNumber(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

const HALF_DECADE = Math.sqrt(10);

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

function padLowerBound(value) {
  const lowered = value / HALF_DECADE;
  return isPositiveNumber(lowered) && lowered < value ? lowered : undefined;
}

function padUpperBound(value) {
  const raised = value * HALF_DECADE;
  return isPositiveNumber(raised) && raised > value ? raised : undefined;
}

function padConstantPositiveDomain(value, preserveUpper = false) {
  const lo = padLowerBound(value);
  const hi = preserveUpper ? value : padUpperBound(value);

  if (lo !== undefined && hi !== undefined && lo < hi) {
    return [lo, hi];
  }
  if (lo !== undefined && lo < value) {
    return [lo, value];
  }
  const fallbackHi = padUpperBound(value);
  if (fallbackHi !== undefined && value < fallbackHi) {
    return [value, fallbackHi];
  }
  return [value, value];
}

export function resolveEffectiveXLim(xLim, logScaleX) {
  const normalized = normalizeXLim(xLim);
  if (!normalized) return undefined;
  if (!logScaleX) return normalized;
  // A zoom range whose upper bound is <= 0 cannot be represented on a log axis;
  // ignore it so both data slicing and scale preparation keep the full positive extent.
  return isPositiveNumber(normalized[1]) ? normalized : undefined;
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

  const effectiveLim = resolveEffectiveXLim(xLim, true);
  let domain = [minVal, maxVal];
  let preserveUpper = false;
  if (effectiveLim) {
    const [lo, hi] = effectiveLim;
    if (isPositiveNumber(lo)) {
      domain = [lo, hi];
    } else {
      // Lower bound was <= 0 while upper bound is positive: clamp lower bound
      // to positive data if strictly below hi, otherwise pad downward from hi
      // so the explicit upper zoom limit is preserved.
      preserveUpper = true;
      domain = minVal < hi ? [minVal, hi] : padConstantPositiveDomain(hi, true);
    }
  }

  if (domain[0] === domain[1]) {
    domain = padConstantPositiveDomain(domain[0], preserveUpper);
  }

  // On sub-decade log intervals (e.g. [80, 88] or [0.081, 0.089]), d3's default
  // log tick formatter suppresses every candidate label. Format datum.value
  // explicitly while keeping greedy overlap prevention.
  const isSubDecade = domain[1] / domain[0] < 10;

  return {
    useLogX: true,
    data: positiveData,
    scale: { type: "log", domain },
    axis: {
      tickCount: 7,
      labelOverlap: "greedy",
      ...(isSubDecade ? { labelExpr: "format(datum.value, '.10~g')" } : {}),
    },
  };
}

export function prepareYScale(data, yField, yExtent, logScaleY) {
  const linearScale = yExtent ? { domain: yExtent } : undefined;
  if (!logScaleY) {
    return {
      useLogY: false,
      data,
      scale: linearScale,
      axis: undefined,
    };
  }

  const positiveData = data.filter((d) => isPositiveNumber(d[yField]));
  if (positiveData.length === 0) {
    return {
      useLogY: false,
      data,
      scale: linearScale,
      axis: undefined,
    };
  }

  const [minVal, maxVal] = getFiniteExtent(positiveData, yField);

  let domain = [minVal, maxVal];
  if (
    Array.isArray(yExtent) &&
    yExtent.length === 2 &&
    isPositiveNumber(yExtent[0]) &&
    isPositiveNumber(yExtent[1])
  ) {
    domain = [Math.min(yExtent[0], minVal), Math.max(yExtent[1], maxVal)];
  }

  if (domain[0] === domain[1]) {
    // Pad a zero-width positive domain by half a decade on each side so
    // Vega-Lite renders readable surrounding ticks rather than a single tick.
    domain = padConstantPositiveDomain(domain[0]);
  }

  return {
    useLogY: true,
    data: positiveData,
    scale: { type: "log", domain },
    axis: { tickCount: 7, labelOverlap: "greedy" },
  };
}

export function preparePlotScales(
  data,
  xField,
  yField,
  xLim,
  yExtent,
  logScaleX,
  logScaleY,
) {
  let preparedX = prepareXScale(data, xField, xLim, logScaleX);
  const preparedY = prepareYScale(preparedX.data, yField, yExtent, logScaleY);
  if (preparedY.data !== preparedX.data) {
    preparedX = prepareXScale(preparedY.data, xField, xLim, logScaleX);
  }
  return {
    data: preparedY.data,
    x: preparedX,
    y: preparedY,
  };
}
