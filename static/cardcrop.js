"use strict";

/* ======================================================================
   Card Crop
   ----------------------------------------------------------------------
   Everything in this section runs inside the browser. The scan is analysed
   with a small connected-component detector, each card is straightened with
   a perspective transform, and the front / back / photo crops are produced
   locally. Nothing is uploaded unless the user presses "Send to Page Studio".
   ====================================================================== */

const CARD_RATIO = 1011 / 638; // ID-1 card, 85.6 x 54 mm at 300 DPI
const CARD_DEFAULT_PHOTO = { x0: 0.712, y0: 0.261, x1: 0.946, y1: 0.750 };

const cardState = {
  name: "",
  source: null, // canvas with the scan (possibly rotated)
  pixels: null, // ImageData of the source, cached for warping
  quads: [], // [{ label: "Front" | "Back", points: [{x, y} x4] }]
  photoBox: { ...CARD_DEFAULT_PHOTO },
  results: null, // { Front, Back, Photo } -> { canvas, blob, url, width, height }
  urls: [],
  drag: null,
  cropToken: 0,
  lastSaved: null,
  uploadIds: {}, // Front/Back/Photo -> { blob, id } ready for instant saving
  uploadTimer: 0,
  pickedName: "",
};

const cardClamp = (value, min, max) => Math.min(max, Math.max(min, value));

function cardNextPaint() {
  return new Promise((resolve) => {
    window.requestAnimationFrame(() => window.setTimeout(resolve, 0));
  });
}

/* -------------------------------------------------------------- file input */
async function loadCardBitmap(file) {
  if ("createImageBitmap" in window) {
    try {
      return await createImageBitmap(file, { imageOrientation: "from-image" });
    } catch {
      /* older browsers ignore the option */
    }
    try {
      return await createImageBitmap(file);
    } catch {
      /* fall through to the <img> path */
    }
  }
  const url = URL.createObjectURL(file);
  try {
    return await new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error("This image could not be opened."));
      img.src = url;
    });
  } finally {
    URL.revokeObjectURL(url);
  }
}

function makeCardSource(bitmap) {
  const maxSide = 4200;
  const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
  const width = Math.max(1, Math.round(bitmap.width * scale));
  const height = Math.max(1, Math.round(bitmap.height * scale));
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, width, height);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(bitmap, 0, 0, width, height);
  return canvas;
}

function cacheCardPixels() {
  if (!cardState.source) {
    cardState.pixels = null;
    return;
  }
  const { width, height } = cardState.source;
  const ctx = cardState.source.getContext("2d", { willReadFrequently: true });
  cardState.pixels = ctx.getImageData(0, 0, width, height);
}

/* ------------------------------------------------------- card edge finder */
function convexHull(flatPoints) {
  const points = [];
  for (let i = 0; i < flatPoints.length; i += 2) {
    points.push([flatPoints[i], flatPoints[i + 1]]);
  }
  points.sort((a, b) => a[0] - b[0] || a[1] - b[1]);

  const cross = (o, a, b) =>
    (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);

  const lower = [];
  for (const point of points) {
    while (
      lower.length >= 2 &&
      cross(lower[lower.length - 2], lower[lower.length - 1], point) <= 0
    ) {
      lower.pop();
    }
    lower.push(point);
  }

  const upper = [];
  for (let i = points.length - 1; i >= 0; i -= 1) {
    const point = points[i];
    while (
      upper.length >= 2 &&
      cross(upper[upper.length - 2], upper[upper.length - 1], point) <= 0
    ) {
      upper.pop();
    }
    upper.push(point);
  }

  lower.pop();
  upper.pop();
  return lower.concat(upper);
}

function minAreaRect(hull) {
  if (hull.length < 3) return null;
  let best = null;

  for (let i = 0; i < hull.length; i += 1) {
    const [x1, y1] = hull[i];
    const [x2, y2] = hull[(i + 1) % hull.length];
    const ex = x2 - x1;
    const ey = y2 - y1;
    const length = Math.hypot(ex, ey);
    if (length < 2) continue;

    const ux = ex / length;
    const uy = ey / length;
    const vx = -uy;
    const vy = ux;

    let minU = Infinity;
    let maxU = -Infinity;
    let minV = Infinity;
    let maxV = -Infinity;

    for (const [x, y] of hull) {
      const u = x * ux + y * uy;
      const v = x * vx + y * vy;
      if (u < minU) minU = u;
      if (u > maxU) maxU = u;
      if (v < minV) minV = v;
      if (v > maxV) maxV = v;
    }

    const area = (maxU - minU) * (maxV - minV);
    if (!best || area < best.area) {
      best = { area, ux, uy, vx, vy, minU, maxU, minV, maxV };
    }
  }

  if (!best) return null;

  const { ux, uy, vx, vy, minU, maxU, minV, maxV } = best;
  const at = (u, v) => [u * ux + v * vx, u * uy + v * vy];
  const corners = [
    at(minU, minV),
    at(maxU, minV),
    at(maxU, maxV),
    at(minU, maxV),
  ];

  return {
    area: best.area,
    width: maxU - minU,
    height: maxV - minV,
    corners,
  };
}

function normalizeQuad(points) {
  const center = points.reduce(
    (acc, point) => ({ x: acc.x + point.x / points.length, y: acc.y + point.y / points.length }),
    { x: 0, y: 0 },
  );

  const sorted = points
    .slice()
    .sort(
      (a, b) =>
        Math.atan2(a.y - center.y, a.x - center.x) -
        Math.atan2(b.y - center.y, b.x - center.x),
    );

  let start = 0;
  let best = Infinity;
  sorted.forEach((point, index) => {
    const sum = point.x + point.y;
    if (sum < best) {
      best = sum;
      start = index;
    }
  });

  const ordered = sorted.slice(start).concat(sorted.slice(0, start));
  const width = Math.hypot(ordered[1].x - ordered[0].x, ordered[1].y - ordered[0].y);
  const height = Math.hypot(ordered[2].x - ordered[1].x, ordered[2].y - ordered[1].y);
  if (height > width) ordered.push(ordered.shift());

  return ordered;
}

function detectCardQuads(source) {
  const sw = source.width;
  const sh = source.height;
  const maxSide = 900;
  const scale = Math.min(1, maxSide / Math.max(sw, sh));
  const dw = Math.max(1, Math.round(sw * scale));
  const dh = Math.max(1, Math.round(sh * scale));

  const work = document.createElement("canvas");
  work.width = dw;
  work.height = dh;
  const wctx = work.getContext("2d", { willReadFrequently: true });
  wctx.fillStyle = "#ffffff";
  wctx.fillRect(0, 0, dw, dh);
  wctx.drawImage(source, 0, 0, dw, dh);
  const px = wctx.getImageData(0, 0, dw, dh).data;

  const total = dw * dh;
  const luminance = new Uint8Array(total);
  const histogram = new Uint32Array(256);
  for (let i = 0, j = 0; i < total; i += 1, j += 4) {
    const value = (px[j] * 299 + px[j + 1] * 587 + px[j + 2] * 114) / 1000;
    const level = value | 0;
    luminance[i] = level;
    histogram[level] += 1;
  }

  let accumulated = 0;
  let background = 245;
  const need = total * 0.1;
  for (let level = 255; level >= 0; level -= 1) {
    accumulated += histogram[level];
    if (accumulated >= need) {
      background = level;
      break;
    }
  }
  const threshold = Math.min(246, background - 9);

  const ink = new Uint8Array(total);
  for (let i = 0, j = 0; i < total; i += 1, j += 4) {
    const minChannel = Math.min(px[j], px[j + 1], px[j + 2]);
    if (luminance[i] < threshold || 255 - minChannel > 30) ink[i] = 1;
  }

  const labels = new Uint32Array(total);
  const stack = new Int32Array(total);
  const components = [];

  for (let start = 0; start < total; start += 1) {
    if (!ink[start] || labels[start]) continue;

    const id = components.length + 1;
    let sp = 0;
    stack[sp++] = start;
    labels[start] = id;

    let area = 0;
    let minX = dw;
    let minY = dh;
    let maxX = -1;
    let maxY = -1;
    const edgePoints = [];

    while (sp > 0) {
      const index = stack[--sp];
      const x = index % dw;
      const y = (index / dw) | 0;
      area += 1;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;

      let onEdge = false;
      if (x === 0 || y === 0 || x === dw - 1 || y === dh - 1) onEdge = true;

      if (x > 0) {
        const q = index - 1;
        if (ink[q]) {
          if (!labels[q]) {
            labels[q] = id;
            stack[sp++] = q;
          }
        } else onEdge = true;
      }
      if (x < dw - 1) {
        const q = index + 1;
        if (ink[q]) {
          if (!labels[q]) {
            labels[q] = id;
            stack[sp++] = q;
          }
        } else onEdge = true;
      }
      if (y > 0) {
        const q = index - dw;
        if (ink[q]) {
          if (!labels[q]) {
            labels[q] = id;
            stack[sp++] = q;
          }
        } else onEdge = true;
      }
      if (y < dh - 1) {
        const q = index + dw;
        if (ink[q]) {
          if (!labels[q]) {
            labels[q] = id;
            stack[sp++] = q;
          }
        } else onEdge = true;
      }

      if (onEdge) edgePoints.push(x, y);
    }

    components.push({ area, minX, minY, maxX, maxY, edgePoints });
  }

  const candidates = [];
  for (const component of components) {
    if (component.area < total * 0.004) continue;
    if (component.maxX - component.minX < dw * 0.15) continue;
    if (component.maxY - component.minY < dh * 0.08) continue;

    const hull = convexHull(component.edgePoints);
    if (hull.length < 4) continue;

    const rect = minAreaRect(hull);
    if (!rect) continue;

    const longSide = Math.max(rect.width, rect.height);
    const shortSide = Math.min(rect.width, rect.height);
    if (shortSide < 20) continue;

    const ratio = longSide / shortSide;
    if (ratio < 1.25 || ratio > 2.1) continue;
    if (rect.width * rect.height > total * 0.92) continue;

    const score = component.area / (1 + Math.abs(ratio - CARD_RATIO) * 2.5);
    candidates.push({ score, rect });
  }

  candidates.sort((a, b) => b.score - a.score);

  const quads = candidates.slice(0, 2).map((candidate) =>
    normalizeQuad(
      candidate.rect.corners.map(([x, y]) => ({
        x: cardClamp(x / scale, 0, sw - 1),
        y: cardClamp(y / scale, 0, sh - 1),
      })),
    ),
  );

  quads.sort((a, b) => {
    const ca = quadCenter(a);
    const cb = quadCenter(b);
    const cardHeight = Math.min(quadHeight(a), quadHeight(b));
    if (Math.abs(ca.y - cb.y) > cardHeight * 0.5) return ca.y - cb.y;
    return ca.x - cb.x;
  });

  return quads;
}

function quadCenter(quad) {
  return quad.reduce(
    (acc, point) => ({ x: acc.x + point.x / quad.length, y: acc.y + point.y / quad.length }),
    { x: 0, y: 0 },
  );
}

function quadWidth(quad) {
  return Math.hypot(quad[1].x - quad[0].x, quad[1].y - quad[0].y);
}

function quadHeight(quad) {
  return Math.hypot(quad[2].x - quad[1].x, quad[2].y - quad[1].y);
}

function rectQuad(x, y, width, height) {
  return [
    { x, y },
    { x: x + width, y },
    { x: x + width, y: y + height },
    { x, y: y + height },
  ];
}

function defaultCardQuads(source, avoidY) {
  const sw = source.width;
  const sh = source.height;
  const width = Math.min(sw * 0.84, sh * 0.46 * CARD_RATIO);
  const height = width / CARD_RATIO;
  const left = (sw - width) / 2;

  let topY;
  if (avoidY === undefined) {
    topY = Math.max(4, sh * 0.08);
  } else if (avoidY < sh * 0.5) {
    topY = Math.min(sh - height - 4, Math.max(sh * 0.52, avoidY + height * 0.35));
  } else {
    topY = Math.max(4, Math.min(sh * 0.08, avoidY - height * 1.35));
  }

  const first = rectQuad(left, topY, width, height);

  let secondTop;
  if (avoidY === undefined) {
    secondTop = Math.min(sh - height - 4, Math.max(topY + height * 1.35, sh * 0.52));
  } else if (avoidY < sh * 0.5) {
    secondTop = Math.min(sh - height - 4, Math.max(topY + height * 1.35, sh * 0.55));
  } else {
    secondTop = Math.max(4, Math.min(topY - height * 1.35, sh * 0.08));
  }

  const second = rectQuad(left, secondTop, width, height);
  return [first, second];
}

/* ------------------------------------------------------- perspective warp */
function solveLinear(matrix, vector) {
  const n = vector.length;
  const a = matrix.map((row) => row.slice());
  const b = vector.slice();

  for (let col = 0; col < n; col += 1) {
    let pivot = col;
    for (let row = col + 1; row < n; row += 1) {
      if (Math.abs(a[row][col]) > Math.abs(a[pivot][col])) pivot = row;
    }
    if (Math.abs(a[pivot][col]) < 1e-12) return null;
    if (pivot !== col) {
      [a[pivot], a[col]] = [a[col], a[pivot]];
      [b[pivot], b[col]] = [b[col], b[pivot]];
    }

    const divisor = a[col][col];
    for (let row = 0; row < n; row += 1) {
      if (row === col) continue;
      const factor = a[row][col] / divisor;
      if (!factor) continue;
      for (let k = col; k < n; k += 1) a[row][k] -= factor * a[col][k];
      b[row] -= factor * b[col];
    }
  }

  const solution = new Array(n);
  for (let i = 0; i < n; i += 1) solution[i] = b[i] / a[i][i];
  return solution;
}

function solveHomography(fromQuad, toQuad) {
  const a = [];
  const b = [];
  for (let i = 0; i < 4; i += 1) {
    const { x, y } = fromQuad[i];
    const { x: u, y: v } = toQuad[i];
    a.push([x, y, 1, 0, 0, 0, -x * u, -y * u]);
    b.push(u);
    a.push([0, 0, 0, x, y, 1, -x * v, -y * v]);
    b.push(v);
  }
  return solveLinear(a, b);
}

function warpCard(source, pixels, quad, outWidth, outHeight) {
  const sw = source.width;
  const sh = source.height;
  const data = pixels.data;

  const canvas = document.createElement("canvas");
  canvas.width = outWidth;
  canvas.height = outHeight;
  const ctx = canvas.getContext("2d");
  const output = ctx.createImageData(outWidth, outHeight);
  const out = output.data;

  const h = solveHomography(
    [
      { x: 0, y: 0 },
      { x: outWidth, y: 0 },
      { x: outWidth, y: outHeight },
      { x: 0, y: outHeight },
    ],
    quad,
  );

  if (!h) {
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, outWidth, outHeight);
    return canvas;
  }

  const [a, b, c, d, e, f, g, k] = h;

  for (let y = 0; y < outHeight; y += 1) {
    let numeratorU = b * y + c;
    let numeratorV = e * y + f;
    let denominator = k * y + 1;

    for (let x = 0; x < outWidth; x += 1) {
      const u = numeratorU / denominator;
      const v = numeratorV / denominator;
      const index = (y * outWidth + x) * 4;

      if (u < 0 || v < 0 || u > sw - 1 || v > sh - 1) {
        const sx = cardClamp(Math.round(u), 0, sw - 1);
        const sy = cardClamp(Math.round(v), 0, sh - 1);
        const si = (sy * sw + sx) * 4;
        out[index] = data[si];
        out[index + 1] = data[si + 1];
        out[index + 2] = data[si + 2];
      } else {
        const x0 = u | 0;
        const y0 = v | 0;
        const fx = u - x0;
        const fy = v - y0;
        const i00 = (y0 * sw + x0) * 4;
        const i10 = i00 + 4;
        const i01 = i00 + sw * 4;
        const i11 = i01 + 4;
        const w00 = (1 - fx) * (1 - fy);
        const w10 = fx * (1 - fy);
        const w01 = (1 - fx) * fy;
        const w11 = fx * fy;
        out[index] = data[i00] * w00 + data[i10] * w10 + data[i01] * w01 + data[i11] * w11;
        out[index + 1] =
          data[i00 + 1] * w00 + data[i10 + 1] * w10 + data[i01 + 1] * w01 + data[i11 + 1] * w11;
        out[index + 2] =
          data[i00 + 2] * w00 + data[i10 + 2] * w10 + data[i01 + 2] * w01 + data[i11 + 2] * w11;
      }
      out[index + 3] = 255;

      numeratorU += a;
      numeratorV += d;
      denominator += g;
    }
  }

  ctx.putImageData(output, 0, 0);
  return canvas;
}

function cropPhoto(frontCanvas, box) {
  const width = frontCanvas.width;
  const height = frontCanvas.height;
  const x = Math.round(cardClamp(box.x0, 0, 1) * width);
  const y = Math.round(cardClamp(box.y0, 0, 1) * height);
  const cropWidth = Math.max(8, Math.round((cardClamp(box.x1, 0, 1) - cardClamp(box.x0, 0, 1)) * width));
  const cropHeight = Math.max(8, Math.round((cardClamp(box.y1, 0, 1) - cardClamp(box.y0, 0, 1)) * height));

  const canvas = document.createElement("canvas");
  canvas.width = Math.min(cropWidth, width - x);
  canvas.height = Math.min(cropHeight, height - y);
  const ctx = canvas.getContext("2d");
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(
    frontCanvas,
    x,
    y,
    canvas.width,
    canvas.height,
    0,
    0,
    canvas.width,
    canvas.height,
  );
  return canvas;
}

function canvasBlob(canvas, type, quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error("Could not create the image."))),
      type,
      quality,
    );
  });
}

/* ------------------------------------------------------------ stage canvas */
function cardSourcePoint(event) {
  const canvas = $("#cardCanvas");
  const rect = canvas.getBoundingClientRect();
  const scale = rect.width / cardState.source.width;
  return {
    x: (event.clientX - rect.left) / scale,
    y: (event.clientY - rect.top) / scale,
    scale,
  };
}

function pointInQuad(point, quad) {
  let inside = false;
  for (let i = 0, j = 3; i < 4; j = i, i += 1) {
    const xi = quad[i].x;
    const yi = quad[i].y;
    const xj = quad[j].x;
    const yj = quad[j].y;
    const intersects =
      yi > point.y !== yj > point.y &&
      point.x < ((xj - xi) * (point.y - yi)) / (yj - yi) + xi;
    if (intersects) inside = !inside;
  }
  return inside;
}

function hitTestCard(point, tolerance) {
  for (let c = cardState.quads.length - 1; c >= 0; c -= 1) {
    const quad = cardState.quads[c];
    for (let i = 0; i < 4; i += 1) {
      const dx = quad.points[i].x - point.x;
      const dy = quad.points[i].y - point.y;
      if (Math.hypot(dx, dy) <= tolerance) {
        return { type: "corner", card: c, corner: i };
      }
    }
  }
  for (let c = cardState.quads.length - 1; c >= 0; c -= 1) {
    if (pointInQuad(point, cardState.quads[c].points)) {
      return { type: "move", card: c, corner: -1 };
    }
  }
  return null;
}

function drawCardStage() {
  const canvas = $("#cardCanvas");
  const wrap = $("#cardStageWrap");
  if (!canvas || !wrap || !cardState.source) return;

  const availableWidth = Math.max(160, wrap.clientWidth - 26);
  const availableHeight = 540;
  const sw = cardState.source.width;
  const sh = cardState.source.height;
  const scale = Math.min(availableWidth / sw, availableHeight / sh, 1);
  const displayWidth = Math.max(1, Math.round(sw * scale));
  const displayHeight = Math.max(1, Math.round(sh * scale));
  const dpr = Math.min(2, window.devicePixelRatio || 1);

  canvas.width = Math.round(displayWidth * dpr);
  canvas.height = Math.round(displayHeight * dpr);
  canvas.style.width = displayWidth + "px";
  canvas.style.height = displayHeight + "px";

  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, displayWidth, displayHeight);
  ctx.drawImage(cardState.source, 0, 0, displayWidth, displayHeight);

  const k = displayWidth / sw;
  cardState.quads.forEach((quad) => {
    const points = quad.points.map((point) => ({ x: point.x * k, y: point.y * k }));
    const front = quad.label === "Front";
    const stroke = front ? "#8b7dff" : "#22d3ee";
    const fill = front ? "rgba(124, 108, 255, 0.16)" : "rgba(34, 211, 238, 0.13)";

    ctx.beginPath();
    ctx.moveTo(points[0].x, points[0].y);
    for (let i = 1; i < 4; i += 1) ctx.lineTo(points[i].x, points[i].y);
    ctx.closePath();
    ctx.fillStyle = fill;
    ctx.fill();
    ctx.lineWidth = 2;
    ctx.strokeStyle = stroke;
    ctx.stroke();

    const label = quad.label.toUpperCase();
    ctx.font = '700 10px "Segoe UI", system-ui, sans-serif';
    const textWidth = ctx.measureText(label).width;
    const labelX = cardClamp(points[0].x + 8, 4, displayWidth - textWidth - 14);
    const labelY = cardClamp(points[0].y + 15, 14, displayHeight - 6);
    ctx.fillStyle = "rgba(7, 11, 22, 0.82)";
    ctx.fillRect(labelX - 4, labelY - 10, textWidth + 8, 14);
    ctx.fillStyle = stroke;
    ctx.fillText(label, labelX, labelY);

    points.forEach((point) => {
      ctx.beginPath();
      ctx.arc(point.x, point.y, 5.5, 0, Math.PI * 2);
      ctx.fillStyle = "#ffffff";
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = stroke;
      ctx.stroke();
    });
  });
}

function wireCardStage() {
  const canvas = $("#cardCanvas");
  if (!canvas) return;

  canvas.addEventListener("pointerdown", (event) => {
    if (!cardState.source || !cardState.quads.length) return;
    const point = cardSourcePoint(event);
    const tolerance = 14 / Math.max(0.0001, point.scale);
    const hit = hitTestCard(point, tolerance);
    if (!hit) return;

    event.preventDefault();
    canvas.setPointerCapture(event.pointerId);
    const quad = cardState.quads[hit.card];
    cardState.drag = {
      ...hit,
      start: point,
      original: quad.points.map((p) => ({ x: p.x, y: p.y })),
      moved: false,
    };
  });

  canvas.addEventListener("pointermove", (event) => {
    const drag = cardState.drag;
    if (!drag || !cardState.source) return;
    const point = cardSourcePoint(event);
    const dx = point.x - drag.start.x;
    const dy = point.y - drag.start.y;
    if (Math.abs(dx) > 0.4 || Math.abs(dy) > 0.4) drag.moved = true;

    const quad = cardState.quads[drag.card];
    if (!quad) return;

    if (drag.type === "corner") {
      const original = drag.original[drag.corner];
      quad.points[drag.corner] = {
        x: cardClamp(original.x + dx, 0, cardState.source.width - 1),
        y: cardClamp(original.y + dy, 0, cardState.source.height - 1),
      };
    } else {
      quad.points = drag.original.map((original) => ({
        x: cardClamp(original.x + dx, 0, cardState.source.width - 1),
        y: cardClamp(original.y + dy, 0, cardState.source.height - 1),
      }));
    }
    drawCardStage();
  });

  const finish = (event) => {
    const drag = cardState.drag;
    if (!drag) return;
    cardState.drag = null;
    try {
      canvas.releasePointerCapture(event.pointerId);
    } catch {
      /* pointer may already be released */
    }
    if (drag.moved) scheduleCardCrop(0);
  };

  canvas.addEventListener("pointerup", finish);
  canvas.addEventListener("pointercancel", finish);
}

/* ------------------------------------------------------------------ results */
function cardLightboxItems() {
  const results = cardState.results;
  if (!results) return [];
  return ["Front", "Back", "Photo"]
    .filter((key) => results[key])
    .map((key) => ({
      src: results[key].url,
      title: `${cardState.name || "Card"} — ${key}`,
      meta: `${key} · ${results[key].width} × ${results[key].height}`,
      alt: `${key} card crop`,
    }));
}

function photoBoxHtml() {
  const box = cardState.photoBox;
  return `<div class="photo-box" data-photo-box style="left:${box.x0 * 100}%;top:${box.y0 * 100}%;width:${(box.x1 - box.x0) * 100}%;height:${(box.y1 - box.y0) * 100}%">
    <span class="photo-handle nw" data-handle="nw"></span>
    <span class="photo-handle ne" data-handle="ne"></span>
    <span class="photo-handle sw" data-handle="sw"></span>
    <span class="photo-handle se" data-handle="se"></span>
  </div>`;
}

function resultCardHtml(key, result, index) {
  const base = (cardState.name || "card").replace(/\.[^.]+$/, "") || "card";
  const fileName = key === "Photo"
    ? `${base}-pic.jpg`
    : `${base}-${key.toLowerCase()}.jpg`;
  const isPhoto = key === "Photo";
  const flipButton = isPhoto
    ? ""
    : '<button class="btn ghost" type="button" data-flip="' + esc(key) + '" title="Turn this card 180 degrees (upside-down fix)">' + icon("i-rotate") + " Flip</button>";
  const showBox = key === "Front" && $("#cardFace").checked;
  return `<article class="crop-result" data-key="${esc(key)}">
    <div class="crop-result-head">
      <strong>${esc(key)}</strong>
      <span>${result.width} × ${result.height} · ${formatBytes(result.blob.size)}</span>
    </div>
    <div class="crop-shot${isPhoto ? " photo" : ""}" data-shot="${esc(key)}">
      <img src="${result.url}" alt="${esc(key)} card crop" data-view="${index}" draggable="false">
      ${showBox ? photoBoxHtml() : ""}
    </div>
    <div class="crop-result-actions">
      ${flipButton}
      <a class="btn ghost" href="${result.url}" download="${esc(fileName)}">${icon("i-download")} Save</a>
      <button class="btn ghost" type="button" data-view="${index}">${icon("i-expand")} View</button>
    </div>
  </article>`;
}

function renderCardResults() {
  const host = $("#cardResults");
  if (!host) return;
  const results = cardState.results;
  if (!results) {
    host.hidden = true;
    host.innerHTML = "";
    return;
  }

  const order = ["Front", "Back", "Photo"].filter((key) => results[key]);
  host.innerHTML = order
    .map((key, index) => resultCardHtml(key, results[key], index))
    .join("");
  host.hidden = false;

  $$(".crop-shot", host).forEach((shot) => {
    if (shot.dataset.shot === "Front") wirePhotoBox(shot);
  });

  $("#cardDownloadAll").disabled = !order.length;
  $("#cardSend").disabled = !order.length;
  $("#cardSaveFolder").disabled = !order.length;
  $("#cardStat").textContent = `${order.length} crop${order.length === 1 ? "" : "s"}`;
}

function applyPhotoBox(element, box) {
  element.style.left = box.x0 * 100 + "%";
  element.style.top = box.y0 * 100 + "%";
  element.style.width = (box.x1 - box.x0) * 100 + "%";
  element.style.height = (box.y1 - box.y0) * 100 + "%";
}

function wirePhotoBox(shot) {
  const boxElement = $(".photo-box", shot);
  if (!boxElement) return;

  const beginDrag = (event, mode) => {
    event.preventDefault();
    event.stopPropagation();
    const rect = shot.getBoundingClientRect();
    if (!rect.width || !rect.height) return;

    const startX = (event.clientX - rect.left) / rect.width;
    const startY = (event.clientY - rect.top) / rect.height;
    const original = { ...cardState.photoBox };

    const onMove = (moveEvent) => {
      const x = cardClamp((moveEvent.clientX - rect.left) / rect.width, 0, 1);
      const y = cardClamp((moveEvent.clientY - rect.top) / rect.height, 0, 1);
      const dx = x - startX;
      const dy = y - startY;
      let box;

      if (mode === "move") {
        const width = original.x1 - original.x0;
        const height = original.y1 - original.y0;
        const x0 = cardClamp(original.x0 + dx, 0, 1 - width);
        const y0 = cardClamp(original.y0 + dy, 0, 1 - height);
        box = { x0, y0, x1: x0 + width, y1: y0 + height };
      } else {
        box = { ...original };
        if (mode.includes("w")) box.x0 = cardClamp(original.x0 + dx, 0, original.x1 - 0.06);
        if (mode.includes("e")) box.x1 = cardClamp(original.x1 + dx, original.x0 + 0.06, 1);
        if (mode.includes("n")) box.y0 = cardClamp(original.y0 + dy, 0, original.y1 - 0.06);
        if (mode.includes("s")) box.y1 = cardClamp(original.y1 + dy, original.y0 + 0.06, 1);
      }

      cardState.photoBox = box;
      applyPhotoBox(boxElement, box);
    };

    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      scheduleCardCrop(140);
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  boxElement.addEventListener("pointerdown", (event) => {
    if (event.target.closest(".photo-handle")) return;
    beginDrag(event, "move");
  });

  $$(".photo-handle", boxElement).forEach((handle) => {
    handle.addEventListener("pointerdown", (event) => beginDrag(event, handle.dataset.handle));
  });
}

let cardCropTimer = 0;
function scheduleCardCrop(delay) {
  window.clearTimeout(cardCropTimer);
  cardCropTimer = window.setTimeout(() => {
    renderCardCrops().catch((error) => toast(error.message, "error"));
  }, delay);
}

async function renderCardCrops() {
  if (!cardState.source || !cardState.quads.length) return;
  const token = ++cardState.cropToken;
  const width = Number($("#cardWidth").value) || 1011;
  const height = Math.max(8, Math.round(width / CARD_RATIO));
  const quality = Number($("#cardQuality").value) / 100;

  const results = {};

  for (const quad of cardState.quads) {
    const canvas = warpCard(cardState.source, cardState.pixels, quad.points, width, height);
    const blob = await canvasBlob(canvas, "image/jpeg", quality);
    if (token !== cardState.cropToken) return;
    results[quad.label] = {
      canvas,
      blob,
      url: URL.createObjectURL(blob),
      width,
      height,
    };
  }

  if ($("#cardFace").checked && results.Front) {
    const photoCanvas = cropPhoto(results.Front.canvas, cardState.photoBox);
    const blob = await canvasBlob(photoCanvas, "image/jpeg", quality);
    if (token !== cardState.cropToken) {
      URL.revokeObjectURL(results.Front.url);
      if (results.Back) URL.revokeObjectURL(results.Back.url);
      return;
    }
    results.Photo = {
      canvas: photoCanvas,
      blob,
      url: URL.createObjectURL(blob),
      width: photoCanvas.width,
      height: photoCanvas.height,
    };
  }

  if (token !== cardState.cropToken) {
    Object.values(results).forEach((result) => URL.revokeObjectURL(result.url));
    return;
  }

  cardState.urls.forEach((url) => URL.revokeObjectURL(url));
  cardState.urls = Object.values(results).map((result) => result.url);
  cardState.results = results;
  renderCardResults();
  scheduleCardUploads();
}

/* ------------------------------------------------------------- auto detect */
async function autoDetectCards(notify) {
  if (!cardState.source) return;
  setBusy("cardcrop", true, "Finding card edges…");
  await cardNextPaint();

  try {
    let quads = [];
    try {
      quads = detectCardQuads(cardState.source);
    } catch (error) {
      console.error(error);
    }

    const sw = cardState.source.width;
    const sh = cardState.source.height;

    let orientLimit = quads.length;
    if (quads.length === 0) {
      const imageRatio = Math.max(sw, sh) / Math.min(sw, sh);
      if (imageRatio > 1.28 && imageRatio < 1.98) {
        const insetX = sw * 0.02;
        const insetY = sh * 0.02;
        quads = [rectQuad(insetX, insetY, sw - insetX * 2, sh - insetY * 2)];
        orientLimit = 1;
      } else {
        quads = defaultCardQuads(cardState.source);
      }
      if (notify) toast("Card edges not found — drag the corners to set the crop manually.", "info");
    } else if (quads.length === 1) {
      const center = quadCenter(quads[0]);
      quads = quads.concat(defaultCardQuads(cardState.source, center.y));
      if (notify) toast("One card found — drag the second outline onto the other side.", "info");
    } else if (notify) {
      toast("Front and back detected", "success");
    }

    cardState.quads = quads.slice(0, 2).map((points, index) => ({
      label: index === 0 ? "Front" : "Back",
      points,
    }));

    drawCardStage();
    cardAutoOrient(orientLimit, notify);
    drawCardStage();
    await renderCardCrops();
  } finally {
    setBusy("cardcrop", false);
  }
}

/* --------------------------------------------------------------- upload flow */
async function handleCardFile(fileList) {
  const file = Array.from(fileList || [])[0];
  if (!file) return;
  if (file.type && !file.type.startsWith("image/")) {
    toast("Please choose an image file for Card Crop.", "error");
    return;
  }

  setBusy("cardcrop", true, "Reading the image…");
  try {
    const bitmap = await loadCardBitmap(file);
    const source = makeCardSource(bitmap);
    if (typeof bitmap.close === "function") bitmap.close();

    cardState.cropToken += 1;
    cardState.urls.forEach((url) => URL.revokeObjectURL(url));
    cardState.urls = [];
    releaseSavedCardFiles();
    closeCardSaveModal();

    cardState.name = file.name || "card";
    cardState.source = source;
    cardState.quads = [];
    cardState.results = null;
    cardState.photoBox = { ...CARD_DEFAULT_PHOTO };
    cacheCardPixels();

    $("#cardWorkspace").hidden = false;
    $("#cardDrop").hidden = true;
    $("#cardResults").hidden = true;
    $("#cardStat").textContent = `${source.width} × ${source.height}`;

    await cardNextPaint();
    drawCardStage();
    setBusy("cardcrop", false);
    await autoDetectCards(true);
  } catch (error) {
    setBusy("cardcrop", false);
    toast(error.message || "This image could not be read.", "error");
  }
}

function resetCardCrop() {
  cardState.cropToken += 1;
  cardState.urls.forEach((url) => URL.revokeObjectURL(url));
  cardState.urls = [];
  releaseSavedCardFiles();
  closeCardSaveModal();
  cardState.name = "";
  cardState.source = null;
  cardState.pixels = null;
  cardState.quads = [];
  cardState.results = null;
  cardState.photoBox = { ...CARD_DEFAULT_PHOTO };

  const workspace = $("#cardWorkspace");
  if (workspace) workspace.hidden = true;
  $("#cardDrop").hidden = false;
  $("#cardResults").hidden = true;
  $("#cardResults").innerHTML = "";
  $("#cardInput").value = "";
  $("#cardStat").textContent = "No image";
  $("#cardDownloadAll").disabled = true;
  $("#cardSend").disabled = true;
  $("#cardSaveFolder").disabled = true;
}

async function rotateCardSource() {
  if (!cardState.source) return;
  setBusy("cardcrop", true, "Rotating…");
  await cardNextPaint();
  try {
    const source = cardState.source;
    const rotated = document.createElement("canvas");
    rotated.width = source.height;
    rotated.height = source.width;
    const ctx = rotated.getContext("2d", { willReadFrequently: true });
    ctx.translate(rotated.width / 2, rotated.height / 2);
    ctx.rotate(Math.PI / 2);
    ctx.drawImage(source, -source.width / 2, -source.height / 2);
    cardState.source = rotated;
    cacheCardPixels();
    $("#cardStat").textContent = `${rotated.width} × ${rotated.height}`;
  } finally {
    setBusy("cardcrop", false);
  }
  await autoDetectCards(false);
}

function swapCardSides() {
  if (cardState.quads.length < 2) return;
  const [front, back] = cardState.quads;
  front.label = "Back";
  back.label = "Front";
  cardState.quads = [back, front];
  cardAutoOrient(2, true);
  drawCardStage();
  scheduleCardCrop(0);
}

/* ----------------------------------------------------------------- ZIP file */
const CARD_CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let value = n;
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[n] = value >>> 0;
  }
  return table;
})();

function cardCrc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc = CARD_CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makeCardZip(entries) {
  const encoder = new TextEncoder();
  const now = new Date();
  const dosTime =
    ((now.getHours() & 31) << 11) | ((now.getMinutes() & 63) << 5) | ((now.getSeconds() / 2) & 31);
  const dosDate =
    (((now.getFullYear() - 1980) & 127) << 9) | (((now.getMonth() + 1) & 15) << 5) | (now.getDate() & 31);

  const localChunks = [];
  const centralChunks = [];
  let offset = 0;

  for (const entry of entries) {
    const name = encoder.encode(entry.name);
    const crc = cardCrc32(entry.data);
    const size = entry.data.length;

    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint16(6, 0, true);
    local.setUint16(8, 0, true);
    local.setUint16(10, dosTime, true);
    local.setUint16(12, dosDate, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, size, true);
    local.setUint32(22, size, true);
    local.setUint16(26, name.length, true);
    local.setUint16(28, 0, true);

    localChunks.push(new Uint8Array(local.buffer), name, entry.data);

    const central = new DataView(new ArrayBuffer(46));
    central.setUint32(0, 0x02014b50, true);
    central.setUint16(4, 20, true);
    central.setUint16(6, 20, true);
    central.setUint16(8, 0, true);
    central.setUint16(10, 0, true);
    central.setUint16(12, dosTime, true);
    central.setUint16(14, dosDate, true);
    central.setUint32(16, crc, true);
    central.setUint32(20, size, true);
    central.setUint32(24, size, true);
    central.setUint16(28, name.length, true);
    central.setUint16(30, 0, true);
    central.setUint16(32, 0, true);
    central.setUint16(34, 0, true);
    central.setUint16(36, 0, true);
    central.setUint32(38, 0, true);
    central.setUint32(42, offset, true);

    centralChunks.push(new Uint8Array(central.buffer), name);
    offset += 30 + name.length + size;
  }

  const centralSize = centralChunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(4, 0, true);
  end.setUint16(6, 0, true);
  end.setUint16(8, entries.length, true);
  end.setUint16(10, entries.length, true);
  end.setUint32(12, centralSize, true);
  end.setUint32(16, offset, true);
  end.setUint16(20, 0, true);

  return new Blob([...localChunks, ...centralChunks, new Uint8Array(end.buffer)], {
    type: "application/zip",
  });
}

function downloadBlob(blob, fileName) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 60000);
}

async function downloadAllCardCrops() {
  const results = cardState.results;
  if (!results) return;
  const entries = [];
  const names = { Front: "front.jpg", Back: "back.jpg", Photo: "pic.jpg" };
  for (const key of ["Front", "Back", "Photo"]) {
    const result = results[key];
    if (!result) continue;
    entries.push({
      name: names[key],
      data: new Uint8Array(await result.blob.arrayBuffer()),
    });
  }
  if (!entries.length) return;

  const base = (cardState.name || "card").replace(/\.[^.]+$/, "") || "card";
  downloadBlob(makeCardZip(entries), `${base}-crops.zip`);
  toast("Card crops downloaded as a ZIP", "success");
  cardLearnBack();
}

async function sendCardToPageStudio() {
  const results = cardState.results;
  if (!results) return;

  setBusy("cardcrop", true, "Adding to Page Studio…");
  try {
    const base = (cardState.name || "card").replace(/\.[^.]+$/, "") || "card";
    const form = new FormData();
    const names = { Front: "front", Back: "back", Photo: "pic" };
    for (const key of ["Front", "Back", "Photo"]) {
      const result = results[key];
      if (!result) continue;
      form.append(
        "files",
        new File([result.blob], `${base}-${names[key]}.jpg`, { type: "image/jpeg" }),
      );
    }

    const data = await api("/api/pages/upload", { method: "POST", body: form });
    const added = [];
    (data.files || []).forEach((file) => {
      (file.pages || []).forEach((page) => {
        added.push({
          key: nextKey(),
          uploadId: file.id,
          page: page.index,
          rotation: 0,
          name: file.name,
          kind: file.kind,
          thumb: page.thumb,
          width: page.w,
          height: page.h,
        });
      });
    });

    state.pages.push(...added);
    renderPages();
    toast(
      `${added.length} card image${added.length === 1 ? "" : "s"} added to Page Studio`,
      "success",
    );
    document.getElementById("pages").scrollIntoView({ behavior: "smooth" });
  } catch (error) {
    toast(error.message, "error");
  } finally {
    setBusy("cardcrop", false);
  }
}

/* ------------------------------------------------- save to a Desktop folder */
const CARD_SAVE_BASE = "5 lack apply";
const CARD_SAVE_DIR_KEY = "cardcrop-save-dir";
const CARD_SAVE_USED_KEY = "cardcrop-used-names";
const CARD_SAVE_HANDLE_KEY = "cardcrop-folder";
const CARD_SAVE_DB = "pdfstudio-cardcrop";
const CARD_SAVE_STORE = "handles";
// A cookie (not localStorage) is used for the save mode because the app gets a
// new port on every launch: cookies are shared by every port on this PC, so the
// choice survives a restart.
const CARD_SAVE_MODE_KEY = "cardcrop_save_mode";
// Set to "1" once the Windows folder helper has really saved something on this
// PC, so the picker mode can still open Explorer afterwards.
const CARD_SAVE_HELPER_KEY = "cardcrop_helper_ok";

function cardReadCookie(name) {
  try {
    const match = document.cookie.match(new RegExp(`(?:^|;\\s*)${name}=([^;]*)`));
    return match ? decodeURIComponent(match[1]) : "";
  } catch {
    return "";
  }
}

function cardWriteCookie(name, value) {
  try {
    document.cookie = `${name}=${encodeURIComponent(value)}; path=/; max-age=63072000; SameSite=Lax`;
  } catch {
    /* cookies may be disabled */
  }
}

function cardSaveMode() {
  return cardReadCookie(CARD_SAVE_MODE_KEY);
}

function setCardSaveMode(mode) {
  cardWriteCookie(CARD_SAVE_MODE_KEY, mode);
  updateCardSaveDirField();
}

function cardHelperKnown() {
  return cardReadCookie(CARD_SAVE_HELPER_KEY) === "1";
}

function cardSaveDir() {
  try {
    const value = (localStorage.getItem(CARD_SAVE_DIR_KEY) || "").trim();
    if (value) return value;
  } catch {
    /* storage may be disabled */
  }
  return `Desktop\\${CARD_SAVE_BASE}`;
}

function setCardSaveDir(value) {
  const clean = String(value || "").trim();
  try {
    if (clean) localStorage.setItem(CARD_SAVE_DIR_KEY, clean);
    else localStorage.removeItem(CARD_SAVE_DIR_KEY);
  } catch {
    /* storage may be disabled */
  }
  updateCardSaveDirField();
}

function updateCardSaveDirField() {
  const input = $("#cardSaveDir");
  if (!input) return;
  if (cardSaveMode() === "picker") {
    input.value = cardState.pickedName || "Choose a folder…";
    input.readOnly = true;
    input.title = "Folder chosen in the browser — press Change to pick another one";
  } else {
    input.value = cardSaveDir();
    input.readOnly = false;
    input.title = "";
  }
}

function cardDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(CARD_SAVE_DB, 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(CARD_SAVE_STORE)) {
        request.result.createObjectStore(CARD_SAVE_STORE);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error("Storage is unavailable."));
  });
}

async function cardStorageGet(key) {
  try {
    const db = await cardDatabase();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(CARD_SAVE_STORE, "readonly");
      const request = tx.objectStore(CARD_SAVE_STORE).get(key);
      request.onsuccess = () => resolve(request.result || null);
      request.onerror = () => reject(request.error);
    });
  } catch {
    return null;
  }
}

async function cardStorageSet(key, value) {
  try {
    const db = await cardDatabase();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(CARD_SAVE_STORE, "readwrite");
      tx.objectStore(CARD_SAVE_STORE).put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    /* remembering the folder is optional */
  }
}

async function ensureCardFolderPermission(handle) {
  if (!handle || typeof handle.queryPermission !== "function") return false;
  const options = { mode: "readwrite" };
  if ((await handle.queryPermission(options)) === "granted") return true;
  return (await handle.requestPermission(options)) === "granted";
}

function cardUsedNames() {
  try {
    const raw = localStorage.getItem(CARD_SAVE_USED_KEY);
    const list = raw ? JSON.parse(raw) : [];
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

function rememberCardName(name) {
  try {
    const list = cardUsedNames().filter((item) => item !== name);
    list.push(name);
    localStorage.setItem(CARD_SAVE_USED_KEY, JSON.stringify(list.slice(-300)));
  } catch {
    /* storage may be disabled */
  }
}

function nextCardFolderName(prefix) {
  const used = new Set(cardUsedNames());
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const candidate = prefix + String(1000 + Math.floor(Math.random() * 9000));
    if (!used.has(candidate)) return candidate;
  }
  return prefix + String(1000 + Math.floor(Math.random() * 9000));
}

function encodeCardPayload(value) {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  let binary = "";
  bytes.forEach((byte) => {
    binary += String.fromCharCode(byte);
  });
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// Hands work to the Windows folder helper registered for PDF Studio. The page
// cannot touch the file system itself, so the helper does the writing/opening.
// A top-level navigation is used because browsers only launch custom protocols
// for a real, user-triggered page navigation.
function sendCardProtocol(scheme, payload) {
  const url = scheme + encodeCardPayload(payload);
  try {
    window.location.href = url;
  } catch {
    /* some browsers block custom protocols entirely */
  }
  return url;
}

function sanitizeCardPrefix(value) {
  return String(value || "")
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[. ]+$/g, "")
    .slice(0, 24);
}

function releaseSavedCardFiles() {
  if (!cardState.lastSaved) return;
  cardState.lastSaved.files.forEach((file) => URL.revokeObjectURL(file.url));
  cardState.lastSaved = null;
}

function showCardSaveModal(saved) {
  const modal = $("#cardSaveModal");
  if (!modal) return;
  $("#cardSaveFolderName").textContent = saved.folderName;
  $("#cardSavePath").textContent = `${saved.base.replace(/[\\/]+$/, "")}\\${saved.folderName}`;
  $("#cardSaveFiles").innerHTML = saved.files
    .map(
      (file) => `<div class="save-file">
        <img src="${file.url}" alt="${esc(file.name)}" draggable="false">
        <span>${esc(file.name)}</span>
      </div>`,
    )
    .join("");
  const openBtn = $("#cardSaveOpen");
  if (openBtn) {
    openBtn.innerHTML = saved.canOpen
      ? '<svg><use href="#i-folder"/></svg> Open folder'
      : "Show saved images";
  }
  const hint = $(".save-hint");
  if (hint) hint.hidden = !saved.canOpen;
  modal.hidden = false;
  document.body.classList.add("save-modal-open");
}

function closeCardSaveModal() {
  const modal = $("#cardSaveModal");
  if (!modal || modal.hidden) return;
  modal.hidden = true;
  document.body.classList.remove("save-modal-open");
}

function openSavedCardFolder() {
  const saved = cardState.lastSaved;
  if (!saved) return;
  if (saved.viaHttp) {
    fetch(CARD_HELPER + "/open", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ base: saved.base, name: saved.folderName }),
    })
      .then((response) => {
        if (!response.ok) throw new Error("Could not open the folder.");
        toast("Opening the folder in Explorer…", "info");
      })
      .catch((error) => toast(error.message || "Could not open the folder.", "error"));
    return;
  }
  if (saved.canOpen) {
    sendCardProtocol("pdfstudio-open:", { base: saved.base, name: saved.folderName });
    toast("Opening the folder in Explorer…", "info");
    return;
  }
  closeCardSaveModal();
  openLightbox(
    saved.files.map((file) => ({
      src: file.url,
      title: file.name,
      meta: `${saved.base} / ${saved.folderName}`,
      alt: file.name,
    })),
    0,
  );
  toast("This browser cannot open Explorer — showing the saved images.", "info");
}

async function uploadCardBlob(name, blob) {
  const form = new FormData();
  form.append("files", new File([blob], name, { type: blob.type || "image/jpeg" }));
  const data = await api("/api/pages/upload", { method: "POST", body: form });
  const file = (data.files || [])[0];
  if (!file || !file.id) throw new Error(`The app could not prepare ${name}.`);
  return file.id;
}

// Crops are handed to the app in the background so the Save click itself stays
// instant (browsers only launch the folder helper during a user gesture).
function scheduleCardUploads() {
  window.clearTimeout(cardState.uploadTimer);
  cardState.uploadTimer = window.setTimeout(prefetchCardUploads, 1200);
}

function prefetchCardUploads() {
  const results = cardState.results;
  if (!results) return;
  const names = { Front: "front.jpg", Back: "back.jpg", Photo: "pic.jpg" };
  Object.entries(names).forEach(([key, fileName]) => {
    const result = results[key];
    if (!result) return;
    const cached = cardState.uploadIds[key];
    if (cached && cached.blob === result.blob) return;
    uploadCardBlob(fileName, result.blob)
      .then((id) => {
        if (cardState.results && cardState.results[key] === result) {
          cardState.uploadIds[key] = { blob: result.blob, id };
        }
      })
      .catch(() => {
        /* saving will upload it again if this failed */
      });
  });
}

async function cardPickFolder() {
  if (typeof window.showDirectoryPicker !== "function") {
    toast("This browser cannot save to a folder. Use Download all (ZIP) instead.", "error");
    return null;
  }
  try {
    const handle = await window.showDirectoryPicker({
      id: "cardcrop-save",
      mode: "readwrite",
      startIn: "desktop",
    });
    await cardStorageSet(CARD_SAVE_HANDLE_KEY, handle);
    cardState.pickedName = handle.name || "";
    return handle;
  } catch (error) {
    if (error && error.name === "AbortError") return null;
    const message = String((error && error.message) || "");
    if (error && error.name === "SecurityError" && /gesture/i.test(message)) {
      toast("Press Save to folder once more, then choose the folder.", "info");
    } else if (/system files/i.test(message)) {
      toast("The browser will not allow the Desktop itself. Create a folder (for example 5 lack apply) on the Desktop and choose that folder.", "error");
    } else {
      toast(message || "The folder could not be opened.", "error");
    }
    return null;
  }
}

async function cardPickedHandle() {
  const handle = await cardStorageGet(CARD_SAVE_HANDLE_KEY);
  if (handle) {
    try {
      if (await ensureCardFolderPermission(handle)) {
        cardState.pickedName = handle.name || "";
        return handle;
      }
    } catch {
      /* ask for the folder again */
    }
  }
  return cardPickFolder();
}

// The chosen folder is used as-is when it already is "5 lack apply",
// otherwise the cards go into a "5 lack apply" folder inside it.
async function cardSaveBase(handle) {
  if (/^5\s*lack\s*apply$/i.test(handle.name || "")) return handle;
  return handle.getDirectoryHandle(CARD_SAVE_BASE, { create: true });
}

async function writeCardFiles(base, folderName, entries) {
  const target = await base.getDirectoryHandle(folderName, { create: true });
  for (const [fileName, result] of entries) {
    const fileHandle = await target.getFileHandle(fileName, { create: true });
    const writable = await fileHandle.createWritable();
    await writable.write(result.blob);
    await writable.close();
  }
  return target;
}

function finishCardSave(folderName, baseLabel, entries, canOpen, viaHttp) {
  releaseSavedCardFiles();
  cardState.lastSaved = {
    folderName,
    base: baseLabel,
    canOpen: Boolean(canOpen),
    viaHttp: Boolean(viaHttp),
    files: entries.map(([fileName, result]) => ({
      name: fileName,
      blob: result.blob,
      url: URL.createObjectURL(result.blob),
    })),
  };
  showCardSaveModal(cardState.lastSaved);
}

// Works on every PC and every username: the folder is chosen once in the
// browser, then the cards are written straight into it.
async function saveCardsToPickedFolder(entries, presetName) {
  const handle = await cardPickedHandle();
  if (!handle) return false;

  const base = await cardSaveBase(handle);
  const prefix = sanitizeCardPrefix($("#cardPrefix").value);
  const folderName = presetName || nextCardFolderName(prefix);
  await writeCardFiles(base, folderName, entries);

  const baseLabel = base.name && base.name !== handle.name
    ? `${handle.name}\\${base.name}`
    : handle.name || "folder";

  rememberCardName(folderName);
  setCardSaveMode("picker");
  cardState.pickedName = handle.name || "";
  updateCardSaveDirField();
  cardLearnBack();
  finishCardSave(folderName, baseLabel, entries, cardHelperKnown());
  toast(`Saved ${folderName} in ${baseLabel}`, "success");
  return true;
}

// Explorer takes the focus when the folder helper opens it. If that never
// happens the helper is not installed on this PC, so the browser picker is
// used instead (no setup needed).
function cardWatchBlur(ms) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      window.removeEventListener("blur", onBlur);
      resolve(value);
    };
    const onBlur = () => finish(true);
    window.addEventListener("blur", onBlur);
    window.setTimeout(() => finish(false), ms);
  });
}

async function saveCardsWithProtocol(entries, detect) {
  const keys = { "front.jpg": "Front", "back.jpg": "Back", "pic.jpg": "Photo" };
  const files = [];
  for (const [fileName, result] of entries) {
    const cached = cardState.uploadIds[keys[fileName]];
    const id = cached && cached.blob === result.blob
      ? cached.id
      : await uploadCardBlob(fileName, result.blob);
    files.push({ name: fileName, id });
  }

  const prefix = sanitizeCardPrefix($("#cardPrefix").value);
  const folderName = nextCardFolderName(prefix);
  const base = cardSaveDir();
  const payload = { base, name: folderName, port: String(location.port || ""), files };

  let launched = true;
  if (detect) {
    const watcher = document.hasFocus() ? cardWatchBlur(1800) : null;
    sendCardProtocol("pdfstudio-save:", payload);
    launched = watcher ? await watcher : false;
  } else {
    sendCardProtocol("pdfstudio-save:", payload);
  }

  if (!launched) {
    setCardSaveMode("picker");
    toast("Choose your save folder once on this PC.", "info");
    return saveCardsToPickedFolder(entries, folderName);
  }

  setCardSaveMode("protocol");
  cardWriteCookie(CARD_SAVE_HELPER_KEY, "1");
  rememberCardName(folderName);
  cardLearnBack();
  finishCardSave(folderName, base, entries, true);
  toast(`Saved ${folderName} in ${base}`, "success");
  return true;
}

const CARD_HELPER = "http://127.0.0.1:8765";

async function cardHelperAlive() {
  try {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 900);
    const response = await fetch(CARD_HELPER + "/ping", { signal: controller.signal });
    window.clearTimeout(timer);
    if (!response.ok) return false;
    const data = await response.json();
    return Boolean(data && data.save);
  } catch {
    return false;
  }
}

function cardBlobBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1] || "");
    reader.onerror = () => reject(new Error("Could not read the image."));
    reader.readAsDataURL(blob);
  });
}

// Saves through the local PDF Studio helper (Printer-Helper.ps1): no browser
// folder picker and no Windows protocol needed.
async function saveCardsWithHttpHelper(entries) {
  const prefix = sanitizeCardPrefix($("#cardPrefix").value);
  const folderName = nextCardFolderName(prefix);
  const base = cardSaveDir();
  const files = [];
  for (const [fileName, result] of entries) {
    files.push({ name: fileName, data: await cardBlobBase64(result.blob) });
  }
  const response = await fetch(CARD_HELPER + "/save", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ base, name: folderName, files }),
  });
  if (!response.ok) {
    let message = "The helper could not save the images.";
    try { message = (await response.json()).error || message; } catch { /* ignore */ }
    throw new Error(message);
  }
  rememberCardName(folderName);
  cardLearnBack();
  finishCardSave(folderName, base, entries, true, true);
  toast(`Saved ${folderName} in ${base}`, "success");
  return true;
}

async function saveLastCardSaveManually() {
  const saved = cardState.lastSaved;
  if (!saved) return;
  const entries = saved.files.map((file) => [file.name, { blob: file.blob }]);
  setBusy("cardcrop", true, "Saving…");
  try {
    await saveCardsToPickedFolder(entries, saved.folderName);
  } catch (error) {
    toast(error.message || "Could not save the folder.", "error");
  } finally {
    setBusy("cardcrop", false);
  }
}

async function saveCardCropsToFolder() {
  const results = cardState.results;
  if (!results || !results.Front) {
    toast("Crop a card first.", "error");
    return;
  }

  const entries = [
    ["front.jpg", results.Front],
    ["back.jpg", results.Back],
    ["pic.jpg", results.Photo],
  ].filter(([, result]) => Boolean(result));

  setBusy("cardcrop", true, "Saving to your folder…");
  try {
    if (await cardHelperAlive()) {
      await saveCardsWithHttpHelper(entries);
      return;
    }
    const mode = cardSaveMode();
    if (mode === "picker") await saveCardsToPickedFolder(entries);
    else if (mode === "protocol") await saveCardsWithProtocol(entries, false);
    else await saveCardsWithProtocol(entries, true);
  } catch (error) {
    toast(error.message || "Could not save the folder.", "error");
  } finally {
    setBusy("cardcrop", false);
  }
}

/* ------------------------------------------------------------------- wiring */
function wireCardCrop() {
  setupDropzone($("#cardDrop"), $("#cardInput"), handleCardFile);

  $("#cardDetect").addEventListener("click", () => autoDetectCards(true));
  $("#cardSwap").addEventListener("click", swapCardSides);
  $("#cardRotate").addEventListener("click", rotateCardSource);
  $("#cardRemove").addEventListener("click", resetCardCrop);
  const clearBtn = document.getElementById("cardClear");
  if (clearBtn) clearBtn.addEventListener("click", clearAllCardCrop);
  const saveClearBtn = document.getElementById("cardSaveClear");
  if (saveClearBtn) {
    saveClearBtn.addEventListener("click", () => {
      closeCardSaveModal();
      clearAllCardCrop();
    });
  }

  $("#cardWidth").addEventListener("change", () => scheduleCardCrop(0));
  $("#cardQuality").addEventListener("input", () => {
    $("#cardQualityValue").textContent = $("#cardQuality").value;
    scheduleCardCrop(320);
  });
  $("#cardFace").addEventListener("change", () => scheduleCardCrop(0));

  $("#cardDownloadAll").addEventListener("click", () => {
    downloadAllCardCrops().catch((error) => toast(error.message, "error"));
  });
  $("#cardSend").addEventListener("click", sendCardToPageStudio);
  $("#cardSaveFolder").addEventListener("click", () => {
    saveCardCropsToFolder().catch((error) => toast(error.message, "error"));
  });

  const dirInput = $("#cardSaveDir");
  if (dirInput) {
    updateCardSaveDirField();
    if (cardSaveMode() === "picker") {
      cardStorageGet(CARD_SAVE_HANDLE_KEY)
        .then((handle) => {
          if (!handle) return;
          cardState.pickedName = handle.name || "";
          updateCardSaveDirField();
        })
        .catch(() => {
          /* the folder is asked for again on the next save */
        });
    }
    dirInput.addEventListener("change", () => {
      if (cardSaveMode() === "picker") {
        updateCardSaveDirField();
        return;
      }
      setCardSaveDir(dirInput.value);
    });
  }
  const dirChange = $("#cardSaveDirChange");
  if (dirChange) {
    dirChange.addEventListener("click", async () => {
      const handle = await cardPickFolder();
      if (!handle) return;
      setCardSaveMode("picker");
      updateCardSaveDirField();
      toast(`Save folder set to ${handle.name}`, "success");
    });
  }
  const manualBtn = $("#cardSaveManual");
  if (manualBtn) {
    manualBtn.addEventListener("click", () => {
      saveLastCardSaveManually().catch((error) => toast(error.message, "error"));
    });
  }

  $("#cardSaveClose").addEventListener("click", closeCardSaveModal);
  $("#cardSaveDone").addEventListener("click", closeCardSaveModal);
  $("#cardSaveOpen").addEventListener("click", openSavedCardFolder);
  $("#cardSaveModal").addEventListener("click", (event) => {
    if (event.target.closest("[data-save-close]")) closeCardSaveModal();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") closeCardSaveModal();
  });

  $("#cardResults").addEventListener("click", (event) => {
    const flip = event.target.closest("[data-flip]");
    if (flip) {
      event.preventDefault();
      flipCardSide(flip.dataset.flip);
      return;
    }
    if (event.target.closest("[data-photo-box]")) return;
    const view = event.target.closest("[data-view]");
    if (!view) return;
    event.preventDefault();
    openLightbox(cardLightboxItems(), Number(view.dataset.view) || 0);
  });

  wireCardStage();

  if ("ResizeObserver" in window) {
    const observer = new ResizeObserver(() => drawCardStage());
    const wrap = $("#cardStageWrap");
    if (wrap) observer.observe(wrap);
  } else {
    window.addEventListener("resize", () => drawCardStage());
  }
}

document.addEventListener("DOMContentLoaded", wireCardCrop);
