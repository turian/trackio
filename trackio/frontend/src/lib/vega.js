export function escapeVegaField(field) {
  return field.replace(/[.\\[\]'"]/g, "\\$&");
}

export function isPositiveNumber(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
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

  let minVal = Infinity;
  let maxVal = -Infinity;
  for (const d of positiveData) {
    const v = d[yField];
    if (v < minVal) minVal = v;
    if (v > maxVal) maxVal = v;
  }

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
    const halfDecade = Math.sqrt(10);
    domain = [domain[0] / halfDecade, domain[1] * halfDecade];
  }

  return {
    useLogY: true,
    data: positiveData,
    scale: { type: "log", domain },
    axis: { tickCount: 7, labelOverlap: "greedy" },
  };
}
