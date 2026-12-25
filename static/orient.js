"use strict";

/* Card Crop add-on: turns upside-down cards the right way up, adds Flip and Clear all. */

/* ------------------------------------------- upside-down card straightening */
const CARD_SIG_W = 40;
const CARD_SIG_H = 25;
const CARD_BACK_REFS_KEY = "cardcrop-back-refs";
const CARD_BACK_REFS_MAX = 9;
const CARD_BACK_REFS_MIN = 3;

function cardTurnQuad(points) {
  // Starting the quad from the opposite corner turns the cropped card 180 degrees.
  return [points[2], points[3], points[0], points[1]];
}

function cardMedian(values) {
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function cardSmallData(canvas, width, height) {
  const target = document.createElement("canvas");
  target.width = width;
  target.height = height;
  const ctx = target.getContext("2d", { willReadFrequently: true });
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";

  // Shrinking in two steps keeps thin printed lines from vanishing.
  let from = canvas;
  if (canvas.width > width * 4) {
    const mid = document.createElement("canvas");
    mid.width = width * 4;
    mid.height = height * 4;
    const mctx = mid.getContext("2d");
    mctx.imageSmoothingEnabled = true;
    mctx.imageSmoothingQuality = "high";
    mctx.drawImage(canvas, 0, 0, mid.width, mid.height);
    from = mid;
  }
  ctx.drawImage(from, 0, 0, width, height);
  return ctx.getImageData(0, 0, width, height).data;
}

// Share of skin-coloured pixels inside a box (box values are 0..1 of the card).
function cardSkinFraction(data, width, height, box) {
  const x0 = Math.max(0, Math.floor(box.x0 * width));
  const x1 = Math.min(width, Math.ceil(box.x1 * width));
  const y0 = Math.max(0, Math.floor(box.y0 * height));
  const y1 = Math.min(height, Math.ceil(box.y1 * height));
  let skin = 0;
  let total = 0;
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      const i = (y * width + x) * 4;
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      total += 1;
      const max = Math.max(r, g, b);
      const min = Math.min(r, g, b);
      if (max < 60 || max !== r) continue;
      const sat = (max - min) / max;
      if (sat < 0.1 || sat > 0.62) continue;
      const hue = 60 * ((g - b) / (max - min));
      if (hue < -12 || hue > 38) continue; // gold chip / yellow print stay out
      skin += 1;
    }
  }
  return total ? skin / total : 0;
}

// The portrait sits on the right of the front. If it is found on the
// opposite (rotated) spot instead, the card is upside down.
function cardFrontUpsideDown(data, width, height) {
  const p = CARD_DEFAULT_PHOTO;
  const upright = cardSkinFraction(data, width, height, p);
  const turned = cardSkinFraction(data, width, height, {
    x0: 1 - p.x1,
    x1: 1 - p.x0,
    y0: 1 - p.y1,
    y1: 1 - p.y0,
  });
  return { flip: turned > 0.1 && turned - upright > 0.06, upright, turned };
}

// Brightness map of the whole card, normalised so only the layout matters.
function cardGraySignature(data, width, height) {
  const n = width * height;
  const sig = new Float32Array(n);
  let sum = 0;
  for (let i = 0, j = 0; i < n; i += 1, j += 4) {
    const v = data[j] * 0.299 + data[j + 1] * 0.587 + data[j + 2] * 0.114;
    sig[i] = v;
    sum += v;
  }
  const mean = sum / n;
  let norm = 0;
  for (let i = 0; i < n; i += 1) {
    sig[i] -= mean;
    norm += sig[i] * sig[i];
  }
  norm = Math.sqrt(norm);
  if (norm < 1e-6) return null;
  for (let i = 0; i < n; i += 1) sig[i] /= norm;
  return sig;
}

// The back has no portrait, so it is compared with backs you already saved:
// if the card matches them better when turned, it is upside down.
function cardBackUpsideDown(signature, refs) {
  if (!signature || !refs || refs.length < CARD_BACK_REFS_MIN) {
    return { flip: false, known: false };
  }
  const n = signature.length;
  const turnedSig = new Float32Array(n);
  for (let i = 0; i < n; i += 1) turnedSig[i] = signature[n - 1 - i];

  const same = [];
  const turned = [];
  const gain = [];
  for (const ref of refs) {
    if (ref.length !== n) continue;
    let a = 0;
    let b = 0;
    for (let i = 0; i < n; i += 1) {
      a += signature[i] * ref[i];
      b += turnedSig[i] * ref[i];
    }
    same.push(a);
    turned.push(b);
    gain.push(b - a);
  }
  if (same.length < CARD_BACK_REFS_MIN) return { flip: false, known: false };

  const medTurned = cardMedian(turned);
  const medGain = cardMedian(gain);
  return {
    flip: medGain > 0.08 && medTurned > 0.2,
    known: true,
    same: cardMedian(same),
    turned: medTurned,
  };
}

function cardLoadBackRefs() {
  try {
    const raw = localStorage.getItem(CARD_BACK_REFS_KEY);
    const list = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(list)) return [];
    return list
      .filter((item) => Array.isArray(item) && item.length === CARD_SIG_W * CARD_SIG_H)
      .map((item) => Float32Array.from(item, (v) => v / 10000));
  } catch {
    return [];
  }
}

// Called when a job is saved: the back you saved is taken as "correct way up".
function cardLearnBack() {
  const back = cardState.results && cardState.results.Back;
  if (!back || !back.canvas || cardState.learnedBack === back.blob) return;
  try {
    const data = cardSmallData(back.canvas, CARD_SIG_W, CARD_SIG_H);
    const sig = cardGraySignature(data, CARD_SIG_W, CARD_SIG_H);
    if (!sig) return;
    let list = [];
    try {
      const raw = localStorage.getItem(CARD_BACK_REFS_KEY);
      list = raw ? JSON.parse(raw) : [];
    } catch {
      list = [];
    }
    if (!Array.isArray(list)) list = [];
    list.push(Array.from(sig, (v) => Math.round(v * 10000)));
    localStorage.setItem(CARD_BACK_REFS_KEY, JSON.stringify(list.slice(-CARD_BACK_REFS_MAX)));
    cardState.learnedBack = back.blob;
  } catch (error) {
    console.error(error);
  }
}

// Turns upside-down cards the right way up. "limit" is how many quads (from
// the first) were really found in the scan; guessed outlines are left alone.
function cardAutoOrient(limit, notify) {
  const toggle = document.getElementById("cardAutoOrient");
  if (toggle && !toggle.checked) return;
  if (!cardState.source || !cardState.pixels) return;

  const refs = cardLoadBackRefs();
  const fixed = [];
  cardState.quads.slice(0, limit).forEach((quad) => {
    let flip = false;
    try {
      const small = warpCard(cardState.source, cardState.pixels, quad.points, 320, 202);
      if (quad.label === "Front") {
        const verdict = cardFrontUpsideDown(cardSmallData(small, 160, 101), 160, 101);
        flip = verdict.flip;
        console.info("[card-orient] front", verdict);
      } else {
        const data = cardSmallData(small, CARD_SIG_W, CARD_SIG_H);
        const verdict = cardBackUpsideDown(cardGraySignature(data, CARD_SIG_W, CARD_SIG_H), refs);
        flip = verdict.flip;
        console.info("[card-orient] back", verdict);
      }
    } catch (error) {
      console.error(error);
    }
    if (flip) {
      quad.points = cardTurnQuad(quad.points);
      fixed.push(quad.label);
    }
  });

  if (notify && fixed.length) {
    toast(fixed.join(" and ") + (fixed.length > 1 ? " were" : " was") + " upside down - straightened.", "success");
  }
}

function flipCardSide(label) {
  const quad = cardState.quads.find((item) => item.label === label);
  if (!quad) return;
  quad.points = cardTurnQuad(quad.points);
  drawCardStage();
  scheduleCardCrop(0);
}

// Wipes the whole Card Crop job so the next one starts from a clean screen.
function clearAllCardCrop() {
  window.clearTimeout(cardCropTimer);
  window.clearTimeout(cardState.uploadTimer);
  resetCardCrop();
  cardState.uploadIds = {};
  cardState.drag = null;
  cardState.learnedBack = null;
  const prefix = document.getElementById("cardPrefix");
  if (prefix) prefix.value = "";
  toast("Cleared - ready for the next job.", "success");
}
