"use strict";

/* ======================================================================
   eSahulat Receipt Cloner
   ----------------------------------------------------------------------
   Drop a receipt PDF (for example PEF.pdf). The receipt is prepared on the
   selected paper size (A4 / A5 / Letter / Legal) and sent to the printer
   straight away. A5 sheets are always black & white.
   Nothing is uploaded anywhere except to this app on your own computer.
   ====================================================================== */

const ESAH_DPI = 300;
// Sheet sizes at 300 DPI. A5 output keeps the same layout as the input A5 PDF,
// while A4 / Letter / Legal stay available for the usual cloner workflow.
const ESAH_PAPERS = {
  A4: { w: 2480, h: 3508, mm: [210, 297] },
  // A5 portrait sheet; content is composed landscape then rotated 90deg so it
  // fills the full page on real PDF printers (no printer landscape fight).
  A5: { w: 1748, h: 2480, mm: [148, 210] },
  Letter: { w: 2550, h: 3300, mm: [215.9, 279.4] },
  Legal: { w: 2550, h: 4200, mm: [215.9, 355.6] },
};
const ESAH_PRINT_GAP_MS = 1500;

const ESAH_HELPER = "http://127.0.0.1:8765";
const ESAH_PRINTER_KEY = "esahPrinter";

const esahState = {
  queue: Promise.resolve(),
  lastBlob: null,
  lastUrl: "",
  lastPaper: "A4",
  helperOk: false,
};

function esahSelectedPrinter() {
  const select = document.getElementById("esahPrinter");
  return select && select.value ? select.value : "";
}

function esahSetPrinterStatus(text) {
  const el = document.getElementById("esahPrinterStatus");
  if (el) el.textContent = text;
}

function esahPaperName(name) {
  return ESAH_PAPERS[name] ? name : "A4";
}

function esahPaperSpec(name) {
  return ESAH_PAPERS[esahPaperName(name)] || ESAH_PAPERS.A4;
}

function esahSelectedPaper() {
  const el = document.getElementById("esahPaper");
  return esahPaperName(el && el.value ? el.value : "");
}

// A5 receipts are always produced in black & white, like the eSahulat example.
function esahWantsBw() {
  return esahSelectedPaper() === "A5" || esahSavedPick("esahColor", "esahColor", "color") === "bw";
}

async function esahLoadSavedSettings() {
  // Prefer printer-helper file (persists across app port changes/restarts).
  try {
    const c = new AbortController();
    const t = window.setTimeout(() => c.abort(), 1500);
    const r = await fetch(ESAH_HELPER + "/settings", { signal: c.signal });
    window.clearTimeout(t);
    if (r.ok) {
      const s = await r.json();
      if (s && typeof s === "object") return s;
    }
  } catch (e) { /* ignore */ }
  try {
    return {
      printer: localStorage.getItem(ESAH_PRINTER_KEY) || "",
      color: localStorage.getItem("esahColor") || "",
      paper: localStorage.getItem("esahPaper") || "",
      auto: localStorage.getItem("esahAuto"),
    };
  } catch (e) { return {}; }
}

function esahSaveSavedSettings() {
  const printer = (document.getElementById("esahPrinter") || {}).value || "";
  const color = (document.getElementById("esahColor") || {}).value || "";
  const paper = (document.getElementById("esahPaper") || {}).value || "";
  const auto = !!(document.getElementById("esahAuto") || {}).checked;
  const data = { printer, color, paper, auto };
  try {
    localStorage.setItem(ESAH_PRINTER_KEY, printer);
    localStorage.setItem("esahColor", color);
    localStorage.setItem("esahPaper", paper);
    localStorage.setItem("esahAuto", auto ? "1" : "0");
  } catch (e) { /* ignore */ }
  try {
    fetch(ESAH_HELPER + "/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data),
    }).catch(() => {});
  } catch (e) { /* ignore */ }
}

// Asks the local printer helper for the printer list and restores the saved choice.
async function esahLoadPrinters() {
  const select = document.getElementById("esahPrinter");
  if (!select) return false;
  try {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 2000);
    const response = await fetch(ESAH_HELPER + "/printers", { signal: controller.signal });
    window.clearTimeout(timer);
    if (!response.ok) throw new Error("helper error");
    const data = await response.json();
    const names = Array.isArray(data.printers) ? data.printers : data.printers ? [data.printers] : [];
    if (!names.length) throw new Error("no printers");

    let saved = "";
    try { saved = localStorage.getItem(ESAH_PRINTER_KEY) || ""; } catch (e) { /* ignore */ }
    // Also check helper-stored settings (survives port changes / restarts).
    try {
      const ss = await esahLoadSavedSettings();
      if (ss && ss.printer) saved = ss.printer;
    } catch (e) { /* ignore */ }
    const chosen = names.includes(saved) ? saved : data.default && names.includes(data.default) ? data.default : names[0];

    select.innerHTML = "";
    names.forEach((name) => {
      const option = document.createElement("option");
      option.value = name;
      option.textContent = name;
      select.appendChild(option);
    });
    select.value = chosen;
    esahState.helperOk = true;
    esahSetPrinterStatus("Silent printing is ON - prints to: " + chosen);
    esahSaveSavedSettings();
    return true;
  } catch (error) {
    esahState.helperOk = false;
    select.innerHTML = '<option value="">Printer helper not running</option>';
    esahSetPrinterStatus(
      "Printer helper is not running, so the Windows print window will appear. Close this and start the app with Start-Receipt-Printer.bat.",
    );
    return false;
  }
}

function esahSavedPick(id, key, fallback) {
  const el = document.getElementById(id);
  if (el && el.value) return el.value;
  try { return localStorage.getItem(key) || fallback; } catch (e) { return fallback; }
}

// Black & white: turn the sheet grey before it goes to the printer.
// A5 always uses this path, even if the Colour dropdown still says Colour.
async function esahApplyColorMode(blob) {
  if (!esahWantsBw()) return blob;
  const bitmap = await createImageBitmap(blob);
  const canvas = document.createElement("canvas");
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  const ctx = canvas.getContext("2d");
  ctx.filter = "grayscale(1)";
  ctx.drawImage(bitmap, 0, 0);
  if (typeof bitmap.close === "function") bitmap.close();
  return new Promise((resolve) => canvas.toBlob((out) => resolve(out || blob), "image/png"));
}

async function esahHelperPrint(blob, paperName) {
  const printer = esahSelectedPrinter();
  const color = esahWantsBw() ? "0" : "1";
  const paper = esahPaperName(paperName || esahSelectedPaper());
  const response = await fetch(ESAH_HELPER + "/print?printer=" + encodeURIComponent(printer) + "&color=" + color + "&paper=" + encodeURIComponent(paper), {
    method: "POST",
    headers: { "Content-Type": "image/png" },
    body: blob,
  });
  if (!response.ok) {
    let message = "Printer helper could not print.";
    try { message = (await response.json()).error || message; } catch (e) { /* ignore */ }
    throw new Error(message);
  }
}

function esahIsDark(data, index) {
  return (data[index] * 299 + data[index + 1] * 587 + data[index + 2] * 114) / 1000 < 140;
}

// Horizontal shift (in pixels) that puts the receipt in the middle of its half.
// Without it the receipt hugs the left edge of the sheet, which is what made
// both copies look "top left" instead of "top centre".
function esahCenterShift(data, width, height, limit) {
  const half = width / 2;
  const right = Math.max(1, Math.min(Math.round(limit), Math.round(half)));
  const step = Math.max(1, Math.floor(height / 500));

  let x0 = right;
  let x1 = -1;
  for (let y = 0; y < height; y += step) {
    for (let x = 0; x < right; x += 1) {
      if (esahIsDark(data, (y * width + x) * 4)) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
      }
    }
  }
  if (x1 < 0) return 0;

  const ink = x1 - x0 + 1;
  if (ink >= half * 0.97) return 0;

  let dx = Math.round((half - ink) / 2 - x0);
  // Never push the receipt out of its own half.
  dx = Math.max(-x0, Math.min(Math.floor(half) - 1 - x1, dx));
  return dx;
}

// Finds the centre cut line and decides whether the right half is still empty.
function esahPlanClone(data, width, height) {
  const step = Math.max(1, Math.floor(height / 400));
  const rows = Math.ceil(height / step);
  const reach = Math.max(2, Math.round(width * 0.002));

  // A thin cut line can lean by a pixel or two, so look at a narrow band.
  const bandFill = (x) => {
    let hit = 0;
    for (let y = 0; y < height; y += step) {
      for (let k = -reach; k <= reach; k += 1) {
        const xx = x + k;
        if (xx >= 0 && xx < width && esahIsDark(data, (y * width + xx) * 4)) {
          hit += 1;
          break;
        }
      }
    }
    return hit / rows;
  };

  let lineX = -1;
  let best = 0;
  const from = Math.floor(width * 0.42);
  const to = Math.min(width - 1, Math.ceil(width * 0.58));
  for (let x = from; x < to; x += 1) {
    const fill = bandFill(x);
    if (fill > best) {
      best = fill;
      lineX = x;
    }
  }

  const hasLine = best > 0.9;
  let leftEdge;
  let rightEdge;
  if (hasLine) {
    // Exact extent of the line: the darkest pixels around it, row by row.
    const span = Math.max(6, Math.round(width * 0.006));
    leftEdge = lineX;
    rightEdge = lineX;
    for (let y = 0; y < height; y += 1) {
      for (let x = Math.max(0, lineX - span); x <= Math.min(width - 1, lineX + span); x += 1) {
        if (esahIsDark(data, (y * width + x) * 4)) {
          if (x < leftEdge) leftEdge = x;
          if (x > rightEdge) rightEdge = x;
        }
      }
    }
  } else {
    leftEdge = Math.round(width * 0.495);
    rightEdge = Math.round(width * 0.505);
  }

  const gap = Math.max(2, Math.round(width * 0.003));
  const srcWidth = Math.max(1, leftEdge - gap); // left receipt, without the cut line
  const rightStart = Math.min(width - 1, rightEdge + 1 + gap);
  const offset = Math.round(width / 2); // the copy starts at the middle of the page

  let dark = 0;
  let total = 0;
  const xStep = Math.max(1, Math.floor(width / 400));
  for (let y = 0; y < height; y += step) {
    for (let x = rightStart; x < width; x += xStep) {
      total += 1;
      if (esahIsDark(data, (y * width + x) * 4)) dark += 1;
    }
  }
  const rightBusy = total > 0 && dark / total > 0.002;

  return { hasLine, lineX, srcWidth, rightStart, offset, rightBusy };
}

// Copies the left receipt into the right half, pixel for pixel.
function esahCloneInto(data, width, height, plan) {
  const copyWidth = Math.min(plan.srcWidth, width - plan.offset);
  if (copyWidth <= 0) return;
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * width * 4;
    const source = data.subarray(rowStart, rowStart + copyWidth * 4);
    data.set(source, rowStart + plan.offset * 4);
  }
}

function esahWait(ms) {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

async function esahPageBlob(uploadId, pageIndex) {
  const params = new URLSearchParams({ format: "png", dpi: String(ESAH_DPI), quality: "95" });
  const response = await fetch("/api/images/page/" + uploadId + "/" + pageIndex + "?" + params.toString());
  if (!response.ok) throw new Error("Could not read page " + (pageIndex + 1) + " of the PDF.");
  return response.blob();
}

function esahInkBounds(data, width, height, xStart, xEnd, yStart, yEnd) {
  const xs = Math.max(0, Math.floor(xStart));
  const xe = Math.min(width, Math.ceil(xEnd));
  const ys = Math.max(0, Math.floor(yStart));
  const ye = Math.min(height, Math.ceil(yEnd));
  let minX = xe, minY = ye, maxX = -1, maxY = -1;
  const stepX = 2;
  const stepY = 2;
  for (let y = ys; y < ye; y += stepY) {
    for (let x = xs; x < xe; x += stepX) {
      if (esahIsDark(data, (y * width + x) * 4)) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < 0) return null;
  // refine edges
  minX = Math.max(xs, minX - 2); minY = Math.max(ys, minY - 2);
  maxX = Math.min(xe - 1, maxX + 2); maxY = Math.min(ye - 1, maxY + 2);
  return { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 };
}

// Builds the finished sheet (cloned receipt) as a PNG blob in the selected paper size.
async function esahBuildSheet(pageBlob, paperName) {
  const paper = esahPaperSpec(paperName);
  const bitmap = await createImageBitmap(pageBlob);
  const page = document.createElement("canvas");
  page.width = bitmap.width;
  page.height = bitmap.height;
  const pctx = page.getContext("2d", { willReadFrequently: true });
  pctx.fillStyle = "#ffffff";
  pctx.fillRect(0, 0, page.width, page.height);
  pctx.drawImage(bitmap, 0, 0);
  if (typeof bitmap.close === "function") bitmap.close();

  const pixels = pctx.getImageData(0, 0, page.width, page.height);
  const plan = esahPlanClone(pixels.data, page.width, page.height);

  // A5: NADRA/eSahulat slips fit best as two copies side-by-side on A5 portrait.
  // Crop the receipt tightly, then place left + right copies (B/W applied later).
  if (esahPaperName(paperName) === "A5") {
    let src = { x: 0, y: 0, w: page.width, h: page.height };
    if (!plan.rightBusy) {
      // Source has one receipt on the left half - crop it tightly.
      const b = esahInkBounds(pixels.data, page.width, page.height, 0, plan.srcWidth, 0, page.height);
      if (b && b.w > 50 && b.h > 50) {
        const pad = Math.round(page.width * 0.012);
        src = {
          x: Math.max(0, b.x - pad),
          y: Math.max(0, b.y - pad),
          w: Math.min(page.width, b.x + b.w + pad) - Math.max(0, b.x - pad),
          h: Math.min(page.height, b.y + b.h + pad) - Math.max(0, b.y - pad),
        };
      }
    } else {
      // Already duplicated (side-by-side or other). Use only the left receipt.
      const leftB = esahInkBounds(pixels.data, page.width, page.height, 0, page.width / 2, 0, page.height);
      const rightB = esahInkBounds(pixels.data, page.width, page.height, page.width / 2, page.width, 0, page.height);
      if (leftB && rightB) {
        const pad = Math.round(page.width * 0.012);
        const b = leftB;
        src = {
          x: Math.max(0, b.x - pad),
          y: Math.max(0, b.y - pad),
          w: Math.min(page.width / 2, b.x + b.w + pad) - Math.max(0, b.x - pad),
          h: Math.min(page.height, b.y + b.h + pad) - Math.max(0, b.y - pad),
        };
      } else {
        const b = esahInkBounds(pixels.data, page.width, page.height, 0, page.width, 0, page.height);
        if (b && b.w > 50 && b.h > 50) {
          const pad = Math.round(page.width * 0.012);
          src = { x: Math.max(0, b.x - pad), y: Math.max(0, b.y - pad), w: Math.min(page.width, b.x + b.w + pad) - Math.max(0, b.x - pad), h: Math.min(page.height, b.y + b.h + pad) - Math.max(0, b.y - pad) };
        }
      }
    }

    // Compose as a landscape layout (2480x1748 at 300dpi) so the two copies
    // sit left/right and fill the page, then rotate 90deg into a portrait A5
    // sheet. This makes the PDF print correctly even on drivers that ignore
    // landscape hints (the result you saw was portrait + no rotation).
    const compW = 2480;
    const compH = 1748;
    const comp = document.createElement("canvas");
    comp.width = compW;
    comp.height = compH;
    const cctx = comp.getContext("2d");
    cctx.fillStyle = "#ffffff";
    cctx.fillRect(0, 0, compW, compH);
    cctx.imageSmoothingEnabled = true;
    cctx.imageSmoothingQuality = "high";

    const slotW = Math.floor(compW / 2);
    const padX = Math.round(slotW * 0.04);
    const padY = Math.round(compH * 0.03);
    const availW = slotW - padX * 2;
    const availH = compH - padY * 2;
    const scale = Math.min(availW / src.w, availH / src.h);
    const dw = Math.round(src.w * scale);
    const dh = Math.round(src.h * scale);
    const dx = Math.round((slotW - dw) / 2);
    const dy = Math.round((compH - dh) / 2);
    // left copy
    cctx.drawImage(page, src.x, src.y, src.w, src.h, dx, dy, dw, dh);
    // right copy
    cctx.drawImage(page, src.x, src.y, src.w, src.h, slotW + dx, dy, dw, dh);

    // Rotate the composed landscape image 90deg onto the portrait A5 sheet.
    const sheet = document.createElement("canvas");
    sheet.width = paper.w;   // 1748
    sheet.height = paper.h;  // 2480
    const sctx = sheet.getContext("2d");
    sctx.fillStyle = "#ffffff";
    sctx.fillRect(0, 0, paper.w, paper.h);
    sctx.imageSmoothingEnabled = true;
    sctx.imageSmoothingQuality = "high";
    sctx.translate(paper.w / 2, paper.h / 2);
    sctx.rotate(Math.PI / 2);
    sctx.drawImage(comp, -compW / 2, -compH / 2);
    sctx.setTransform(1, 0, 0, 1, 0, 0);

    const blob = await new Promise((resolve, reject) => {
      sheet.toBlob((result) => (result ? resolve(result) : reject(new Error("Could not create the sheet."))), "image/png");
    });
    return { blob, cloned: true };
  }

  const cloned = !plan.rightBusy;
  if (cloned) {
    esahCloneInto(pixels.data, page.width, page.height, plan);
    pctx.putImageData(pixels, 0, 0);
  }

  // Both copies are centred inside their own half of the page.
  const shift = cloned ? esahCenterShift(pixels.data, page.width, page.height, plan.srcWidth) : 0;

  const sheet = document.createElement("canvas");
  sheet.width = paper.w;
  sheet.height = paper.h;
  const sctx = sheet.getContext("2d");
  sctx.fillStyle = "#ffffff";
  sctx.fillRect(0, 0, paper.w, paper.h);
  sctx.imageSmoothingEnabled = true;
  sctx.imageSmoothingQuality = "high";

  const sheetRatio = paper.h / paper.w;
  const pageRatio = page.height / page.width;
  if (Math.abs(pageRatio - sheetRatio) / sheetRatio < 0.02) {
    const dx = (shift * paper.w) / page.width;
    sctx.drawImage(page, dx, 0, paper.w, paper.h);
  } else {
    const scale = Math.min(paper.w / page.width, paper.h / page.height);
    const w = page.width * scale;
    const h = page.height * scale;
    sctx.drawImage(page, (paper.w - w) / 2 + shift * scale, (paper.h - h) / 2, w, h);
  }

  const blob = await new Promise((resolve, reject) => {
    sheet.toBlob(
      (result) => (result ? resolve(result) : reject(new Error("Could not create the sheet."))),
      "image/png",
    );
  });
  return { blob, cloned };
}

// Prints the sheet on the selected paper with no margins. In the silent-print
// window this goes straight to the default printer; in a normal browser the
// print window appears once.
async function esahPrintBlob(originalBlob, paperName) {
  const paper = esahPaperName(paperName || esahSelectedPaper());
  const blob = await esahApplyColorMode(originalBlob);
  if (!esahState.helperOk) await esahLoadPrinters();
  if (esahState.helperOk) {
    try {
      await esahHelperPrint(blob, paper);
      return;
    } catch (error) {
      if (error instanceof TypeError) {
        // helper went away - fall back to the browser print window
        esahState.helperOk = false;
        esahSetPrinterStatus("Printer helper stopped - using the Windows print window.");
      } else {
        throw error;
      }
    }
  }
  await esahBrowserPrint(blob, paper);
}

function esahBrowserPrint(blob, paperName) {
  return new Promise((resolve, reject) => {
    const paper = esahPaperSpec(paperName);
    const size = esahPaperName(paperName);
    const widthMm = paper.mm[0] + "mm";
    const heightMm = paper.mm[1] + "mm";
    const url = URL.createObjectURL(blob);
    const old = document.getElementById("esahPrintFrame");
    if (old) old.remove();

    const frame = document.createElement("iframe");
    frame.id = "esahPrintFrame";
    frame.setAttribute("aria-hidden", "true");
    frame.style.cssText =
      "position:fixed;right:0;bottom:0;width:2px;height:2px;border:0;opacity:0;pointer-events:none";
    const pageSizeCss = size;
    frame.srcdoc =
      '<!doctype html><html><head><meta charset="utf-8"><title>eSahulat receipt</title>' +
      "<style>@page{size:" + pageSizeCss + ";margin:0}" +
      "html,body{margin:0;padding:0;width:" + widthMm + ";height:" + heightMm +
      ";overflow:hidden;background:#fff}" +
      "img{display:block;width:" + widthMm + ";height:" + heightMm + "}</style></head>" +
      '<body><img id="sheet" src="' + url + '" alt=""></body></html>';

    frame.onload = async () => {
      try {
        const img = frame.contentDocument.getElementById("sheet");
        if (img && img.decode) await img.decode().catch(() => {});
        frame.contentWindow.focus();
        frame.contentWindow.print();
        resolve();
      } catch (error) {
        reject(error);
      }
    };
    document.body.appendChild(frame);
    window.setTimeout(() => URL.revokeObjectURL(url), 10 * 60 * 1000);
  });
}

function esahShowPreview(blob) {
  if (esahState.lastUrl) URL.revokeObjectURL(esahState.lastUrl);
  esahState.lastBlob = blob;
  esahState.lastUrl = URL.createObjectURL(blob);
  const img = document.getElementById("esahPreview");
  if (img) img.src = esahState.lastUrl;
  document.getElementById("esahWorkspace").hidden = false;
  document.getElementById("esahPrintAgain").disabled = false;
}

async function esahHandleFile(file) {
  if (!file.name.toLowerCase().endsWith(".pdf")) {
    toast(file.name + " is not a PDF - drop the receipt PDF (for example PEF.pdf).", "error");
    return;
  }

  const stat = document.getElementById("esahStat");
  const autoPrint = document.getElementById("esahAuto").checked;
  const paper = esahSelectedPaper();
  setBusy("esahulat", true, "Reading " + file.name + "…");
  try {
    const form = new FormData();
    form.append("file", file);
    const info = await api("/api/images/upload", { method: "POST", body: form });
    const count = Math.max(1, Math.min(Number(info.pageCount) || 1, 10));

    for (let index = 0; index < count; index += 1) {
      setBusy("esahulat", true, "Preparing page " + (index + 1) + " of " + count + "…");
      const pageBlob = await esahPageBlob(info.id, index);
      const result = await esahBuildSheet(pageBlob, paper);
      esahState.lastPaper = paper;
      esahShowPreview(result.blob);
      stat.textContent = result.cloned ? "Receipt copied - " + paper : paper + " sheet ready";

      if (!result.cloned) {
        toast("Using the page as it is on " + paper + (paper === "A5" ? " in black & white." : "."), "info");
      }
      if (autoPrint) {
        setBusy("esahulat", true, "Sending to the printer…");
        await esahPrintBlob(result.blob, paper);
        stat.textContent = "Sent to printer";
        await esahWait(ESAH_PRINT_GAP_MS);
      }
    }
    toast(autoPrint ? file.name + " sent to the printer" : file.name + " is ready", "success");
  } catch (error) {
    toast(error.message || "Something went wrong.", "error");
    stat.textContent = "Error";
  } finally {
    setBusy("esahulat", false);
  }
}

function esahEnqueue(fileList) {
  Array.from(fileList || []).forEach((file) => {
    esahState.queue = esahState.queue.then(() => esahHandleFile(file)).catch(() => {});
  });
}

function esahClear() {
  if (esahState.lastUrl) URL.revokeObjectURL(esahState.lastUrl);
  esahState.lastBlob = null;
  esahState.lastUrl = "";
  esahState.lastPaper = "A4";
  const img = document.getElementById("esahPreview");
  if (img) img.removeAttribute("src");
  document.getElementById("esahWorkspace").hidden = true;
  document.getElementById("esahPrintAgain").disabled = true;
  document.getElementById("esahStat").textContent = "Ready";
  const frame = document.getElementById("esahPrintFrame");
  if (frame) frame.remove();
}

function wireEsahulat() {
  const panel = document.getElementById("esahulat");
  if (!panel) return;
  setupDropzone(document.getElementById("esahDrop"), document.getElementById("esahInput"), esahEnqueue);
  setupPanelDrop(panel, esahEnqueue);

  const printerSelect = document.getElementById("esahPrinter");
  printerSelect.addEventListener("change", () => {
    try { localStorage.setItem(ESAH_PRINTER_KEY, printerSelect.value); } catch (e) { /* ignore */ }
    esahSetPrinterStatus("Silent printing is ON - prints to: " + printerSelect.value);
    esahSaveSavedSettings();
  });
  const auto = document.getElementById("esahAuto");
  if (auto) auto.addEventListener("change", () => esahSaveSavedSettings());
  [["esahColor", "esahColor"], ["esahPaper", "esahPaper"]].forEach(([id, key]) => {
    const el = document.getElementById(id);
    try {
      const saved = localStorage.getItem(key);
      if (saved && Array.from(el.options).some((o) => o.value === saved)) el.value = saved;
    } catch (e) { /* ignore */ }
    el.addEventListener("change", () => {
      try { localStorage.setItem(key, el.value); } catch (e) { /* ignore */ }
      if (id === "esahPaper") esahSyncPaperUi();
      esahSaveSavedSettings();
    });
  });

  // A5 output is always black & white - keep the dropdown honest about it.
  function esahSyncPaperUi() {
    const paperSelect = document.getElementById("esahPaper");
    const colorSelect = document.getElementById("esahColor");
    if (!paperSelect || !colorSelect) return;
    if (esahPaperName(paperSelect.value) === "A5") {
      colorSelect.value = "bw";
      try { localStorage.setItem("esahColor", "bw"); } catch (e) { /* ignore */ }
    }
  }
  esahSyncPaperUi();

  // Restore auto-print and any helper-saved settings (survives restarts/port changes).
  (async () => {
    try {
      const s = await esahLoadSavedSettings();
      const auto = document.getElementById("esahAuto");
      if (auto && s && (s.auto === false || s.auto === "0" || s.auto === 0)) auto.checked = false;
      if (auto && s && (s.auto === true || s.auto === "1" || s.auto === 1)) auto.checked = true;
      if (s && s.paper) {
        const pe = document.getElementById("esahPaper");
        if (pe && Array.from(pe.options).some((o) => o.value === s.paper)) pe.value = s.paper;
      }
      if (s && s.color) {
        const ce = document.getElementById("esahColor");
        if (ce && Array.from(ce.options).some((o) => o.value === s.color)) ce.value = s.color;
      }
      esahSyncPaperUi();
    } catch (e) { /* ignore */ }
  })();

  document.getElementById("esahPrinterRefresh").addEventListener("click", async () => {
    const ok = await esahLoadPrinters();
    toast(ok ? "Printer list reloaded." : "Printer helper is not running.", ok ? "success" : "error");
  });
  esahLoadPrinters();

  document.getElementById("esahPrintAgain").addEventListener("click", () => {
    if (!esahState.lastBlob) return;
    esahPrintBlob(esahState.lastBlob, esahState.lastPaper).catch((error) => toast(error.message, "error"));
  });
  document.getElementById("esahClear").addEventListener("click", () => {
    esahClear();
    toast("Cleared - ready for the next receipt.", "success");
  });
}

document.addEventListener("DOMContentLoaded", wireEsahulat);
