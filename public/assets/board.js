// Corkboard: drag images and text around, tie red strings between pins.
// Everything is kept in this browser (IndexedDB). "Save file" / "Open file" move a board between browsers;
// a file saved as public/board/board.json becomes the starting board for new visitors.
(() => {
  const vp = document.getElementById("board");
  const world = vp.querySelector(".bd-world");
  const itemsLayer = vp.querySelector(".bd-items");
  const svg = vp.querySelector(".bd-strings");
  const pinsLayer = vp.querySelector(".bd-pins");
  const selbar = document.getElementById("bd-selbar");
  const zoomBtn = vp.querySelector(".bd-zoom");
  const fileImg = document.getElementById("bd-file-img");
  const fileJson = document.getElementById("bd-file-json");
  const mainBar = vp.querySelector(".bd-main");
  const collapseBtn = mainBar.querySelector(".bd-collapse");
  function setCollapsed(on) {
    mainBar.classList.toggle("is-collapsed", on);
    collapseBtn.textContent = on ? "☰" : "‹";
    collapseBtn.title = on ? "Show the toolbar" : "Hide the toolbar";
    collapseBtn.setAttribute("aria-expanded", String(!on));
    try { localStorage.setItem("board-bar-collapsed", on ? "1" : ""); } catch {}
  }
  try { if (localStorage.getItem("board-bar-collapsed")) setCollapsed(true); } catch {}

  const TEXT_STYLES = [
    ["clip", "Clipping"], ["sticky", "Sticky"], ["card", "Index card"], ["marker", "Marker"],
  ];
  const COLORS = ["#1b1b1b", "#c3262e", "#1f4fb4", "#ffffff"];
  const uid = () => Math.random().toString(36).slice(2, 10);
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

  // state.images holds image data by key, separate from items so undo snapshots stay small
  let state = { items: [], links: [], images: {}, view: { x: 0, y: 0, s: 1 } };
  let sel = null; // { kind: "item" | "link", id }
  let editing = null; // id of the text item being edited
  let drag = null;
  let tempString = null; // { from, to } while pulling a string
  const els = new Map();
  const undoStack = [], redoStack = [];

  const item = (id) => state.items.find((i) => i.id === id);
  const snapshot = () => JSON.stringify({ items: state.items, links: state.links });
  function pushUndo(snap = snapshot()) {
    undoStack.push(snap);
    if (undoStack.length > 80) undoStack.shift();
    redoStack.length = 0;
  }
  function restore(snap) {
    const s = JSON.parse(snap);
    state.items = s.items; state.links = s.links;
    if (sel && !(sel.kind === "item" ? item(sel.id) : state.links.find((l) => l.id === sel.id))) sel = null;
    render(); save();
  }
  function undo() { if (!undoStack.length) return; redoStack.push(snapshot()); restore(undoStack.pop()); }
  function redo() { if (!redoStack.length) return; undoStack.push(snapshot()); restore(redoStack.pop()); }

  // ---------- Storage (IndexedDB, falls back to nothing if unavailable) ----------
  const db = new Promise((res) => {
    try {
      const r = indexedDB.open("corkboard", 1);
      r.onupgradeneeded = () => r.result.createObjectStore("kv");
      r.onsuccess = () => res(r.result);
      r.onerror = () => res(null);
    } catch { res(null); }
  });
  async function idb(mode, fn) {
    const d = await db;
    if (!d) return null;
    return new Promise((res) => {
      const tx = d.transaction("kv", mode);
      const req = fn(tx.objectStore("kv"));
      tx.oncomplete = () => res(req && req.result);
      tx.onerror = () => res(null);
    });
  }
  let saveTimer;
  function save() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => idb("readwrite", (s) => s.put(JSON.parse(JSON.stringify(state)), "state")), 250);
  }
  function normalize(s) {
    if (!s || !Array.isArray(s.items) || !Array.isArray(s.links)) return null;
    const images = s.images && typeof s.images === "object" ? s.images : {};
    const items = s.items.filter((i) => i && i.id && (i.type === "text" || (i.type === "image" && images[i.img])));
    const ids = new Set(items.map((i) => i.id));
    const used = new Set(items.map((i) => i.img).filter(Boolean));
    for (const k of Object.keys(images)) if (!used.has(k)) delete images[k];
    for (const i of items) i.pin = i.pin || { x: 0.5, y: 0.08 };
    return {
      items, images,
      links: s.links.filter((l) => l && ids.has(l.a) && ids.has(l.b)),
      view: s.view && isFinite(s.view.s) ? s.view : { x: 0, y: 0, s: 1 },
    };
  }

  // ---------- Geometry ----------
  const view = () => state.view;
  function toWorld(cx, cy) {
    const r = vp.getBoundingClientRect(), v = view();
    return { x: (cx - r.left - v.x) / v.s, y: (cy - r.top - v.y) / v.s };
  }
  function centerWorld() {
    const r = vp.getBoundingClientRect();
    return toWorld(r.left + r.width / 2, r.top + r.height / 2);
  }
  const rad = (it) => ((it.rot || 0) * Math.PI) / 180;
  function rotate(x, y, a) { return { x: x * Math.cos(a) - y * Math.sin(a), y: x * Math.sin(a) + y * Math.cos(a) }; }
  function pinPos(it) {
    const cx = it.x + it.w / 2, cy = it.y + it.h / 2;
    const p = rotate(it.w * (it.pin.x - 0.5), it.h * (it.pin.y - 0.5), rad(it));
    return { x: cx + p.x, y: cy + p.y };
  }
  function toLocal(it, w) { // world point → unrotated offset from item's top-left
    const cx = it.x + it.w / 2, cy = it.y + it.h / 2;
    const p = rotate(w.x - cx, w.y - cy, -rad(it));
    return { x: p.x + it.w / 2, y: p.y + it.h / 2 };
  }
  const topZ = () => state.items.reduce((m, i) => Math.max(m, i.z || 0), 0);

  // ---------- Rendering ----------
  function applyView() {
    const v = view();
    world.style.transform = `translate(${v.x}px, ${v.y}px) scale(${v.s})`;
    world.style.setProperty("--inv", 1 / v.s);
    // the grain layers scale only a little with zoom so they stay fine; the cork texture scales fully
    vp.style.backgroundPosition = `${v.x}px ${v.y}px`;
    vp.style.backgroundSize = `${180 * clamp(v.s, 0.6, 1.6)}px, ${180 * clamp(v.s, 0.6, 1.6)}px, ${320 * v.s}px`;
    zoomBtn.textContent = Math.round(v.s * 100) + "%";
  }

  function makeEl(it) {
    const el = document.createElement("div");
    el.className = "bd-item";
    el.dataset.id = it.id;
    if (it.type === "image") {
      const img = document.createElement("img");
      img.draggable = false;
      img.alt = "";
      el.append(img);
    } else {
      const t = document.createElement("div");
      t.className = "bd-text";
      t.spellcheck = false;
      t.addEventListener("input", () => { measure(it, el); drawLinks(); });
      t.addEventListener("blur", () => endEdit());
      el.append(t);
      const rr = document.createElement("div");
      rr.className = "bd-h bd-resize-r";
      rr.title = "Drag to change the width";
      el.append(rr);
    }
    const rz = document.createElement("div");
    rz.className = "bd-h bd-resize";
    rz.title = "Drag to resize (Shift: free stretch)";
    const rt = document.createElement("div");
    rt.className = "bd-h bd-rotate";
    rt.title = "Drag to rotate (Shift: 15° steps)";
    el.append(rz, rt);
    itemsLayer.append(el);
    els.set(it.id, el);
    return el;
  }

  function measure(it, el) {
    if (it.type === "text") it.h = el.offsetHeight;
  }

  function updateEl(it) {
    const el = els.get(it.id) || makeEl(it);
    const style = it.style || (it.type === "image" ? "plain" : "clip");
    el.className = `bd-item bd-${it.type} bd-s-${style}` + (sel && sel.kind === "item" && sel.id === it.id ? " is-sel" : "");
    el.style.left = it.x + "px";
    el.style.top = it.y + "px";
    el.style.width = it.w + "px";
    el.style.zIndex = it.z || 0;
    el.style.transform = it.rot ? `rotate(${it.rot}deg)` : "";
    if (it.type === "image") {
      el.style.height = it.h + "px";
      const img = el.firstChild;
      const src = state.images[it.img];
      if (img.getAttribute("src") !== src) img.src = src;
    } else {
      el.style.height = "";
      const t = el.firstChild;
      t.style.fontSize = (it.fs || 20) + "px";
      t.style.color = it.color || "";
      t.style.fontWeight = it.bold ? "700" : "";
      t.style.textAlign = it.align || "";
      if (editing !== it.id && t.textContent !== it.text) t.textContent = it.text;
      measure(it, el);
    }
  }

  function drawLinks() {
    let out = "";
    const curve = (p, q) => {
      const d = Math.hypot(q.x - p.x, q.y - p.y);
      const sag = Math.min(140, d * 0.12) + 6;
      return `M${p.x},${p.y} Q${(p.x + q.x) / 2},${(p.y + q.y) / 2 + sag} ${q.x},${q.y}`;
    };
    for (const l of state.links) {
      const a = item(l.a), b = item(l.b);
      if (!a || !b) continue;
      const d = curve(pinPos(a), pinPos(b));
      const on = sel && sel.kind === "link" && sel.id === l.id ? " is-sel" : "";
      out += `<path class="bd-str-shadow" d="${d}"/><path class="bd-str${on}" d="${d}"/><path class="bd-hit" data-id="${l.id}" d="${d}"/>`;
    }
    if (tempString) out += `<path class="bd-str is-temp" d="${curve(tempString.from, tempString.to)}"/>`;
    svg.innerHTML = out;
    // pins sit above the strings
    const want = new Set(state.items.map((i) => i.id));
    for (const p of [...pinsLayer.children]) if (!want.has(p.dataset.id)) p.remove();
    for (const it of state.items) {
      let p = pinsLayer.querySelector(`[data-id="${it.id}"]`);
      if (!p) {
        p = document.createElement("div");
        p.className = "bd-pin";
        p.dataset.id = it.id;
        p.title = "Drag onto another item to tie a string · Shift-drag to move the pin";
        pinsLayer.append(p);
      }
      const pos = pinPos(it);
      p.style.left = pos.x + "px";
      p.style.top = pos.y + "px";
    }
  }

  function render() {
    const ids = new Set(state.items.map((i) => i.id));
    for (const [id, el] of els) if (!ids.has(id)) { el.remove(); els.delete(id); }
    for (const it of state.items) updateEl(it);
    drawLinks();
    applyView();
    renderSelbar();
  }

  // ---------- Selection toolbar ----------
  function btn(label, act, opts = {}) {
    return `<button type="button" data-act="${act}"${opts.val != null ? ` data-val="${opts.val}"` : ""}${opts.on ? ' aria-pressed="true"' : ""}${opts.title ? ` title="${opts.title}"` : ""}${opts.style ? ` style="${opts.style}"` : ""}>${label}</button>`;
  }
  function renderSelbar() {
    if (!sel) { selbar.hidden = true; return; }
    let h = "";
    if (sel.kind === "link") {
      h = `<span class="bd-label">String</span>` + btn("Delete", "delete");
    } else {
      const it = item(sel.id);
      if (!it) { selbar.hidden = true; return; }
      if (it.type === "text") {
        const st = it.style || "clip";
        h += TEXT_STYLES.map(([k, n]) => btn(n, "style", { val: k, on: st === k })).join("");
        h += `<span class="bd-sep"></span>`;
        h += btn("A−", "font", { val: -1, title: "Smaller text" }) + btn("A+", "font", { val: 1, title: "Bigger text" });
        h += btn("<b>B</b>", "bold", { on: it.bold, title: "Bold" });
        h += btn("⇤", "align", { val: "left", on: (it.align || "left") === "left", title: "Align left" });
        h += btn("↔", "align", { val: "center", on: it.align === "center", title: "Center" });
        h += COLORS.map((c) => btn("", "color", { val: c, on: (it.color || "") === c, title: c, style: `--sw:${c}` })).join("");
        h += btn("Ø", "color", { val: "", on: !it.color, title: "Default color" });
      } else {
        const st = it.style || "plain";
        h += btn("Plain", "style", { val: "plain", on: st === "plain" }) + btn("Polaroid", "style", { val: "polaroid", on: st === "polaroid" });
      }
      h += `<span class="bd-sep"></span>`;
      h += btn("Front", "front") + btn("Back", "back") + btn("Straighten", "straight") + btn("Duplicate", "dup", { title: "⌘D" });
      h += btn("Cut strings", "unlink", { title: "Remove the strings tied to this item" });
      h += btn("Delete", "delete", { title: "Delete / Backspace" });
    }
    selbar.innerHTML = h;
    selbar.querySelectorAll('[data-act="color"]').forEach((b) => b.classList.toggle("bd-sw", !!b.dataset.val));
    selbar.hidden = false;
  }

  function select(s) {
    sel = s;
    render();
  }

  // ---------- Adding things ----------
  function addItem(it, { edit = false } = {}) {
    pushUndo();
    it.id = uid();
    it.z = topZ() + 1;
    it.pin = it.pin || { x: 0.5, y: it.type === "image" ? 0.08 : 0.12 };
    it.rot = it.rot ?? Math.round((Math.random() - 0.5) * 4);
    state.items.push(it);
    sel = { kind: "item", id: it.id };
    render();
    save();
    if (edit) startEdit(it.id, true);
    return it;
  }
  function addText(at, style = "clip", text = "") {
    const sticky = style === "sticky";
    const w = sticky ? 200 : 300;
    addItem({ type: "text", style, text, fs: sticky ? 22 : 20, x: at.x - w / 2, y: at.y - 30, w, h: 60 }, { edit: !text });
  }

  function loadImage(src) {
    return new Promise((res, rej) => {
      const img = new Image();
      img.onload = () => res(img);
      img.onerror = rej;
      img.src = src;
    });
  }
  async function addImageFile(file, at) {
    const url = URL.createObjectURL(file);
    try {
      const img = await loadImage(url);
      const max = 1600;
      const k = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
      const c = document.createElement("canvas");
      c.width = Math.round(img.naturalWidth * k);
      c.height = Math.round(img.naturalHeight * k);
      c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
      const data = file.type === "image/png" || file.type === "image/gif"
        ? c.toDataURL("image/png") : c.toDataURL("image/jpeg", 0.88);
      placeImage(data, img.naturalWidth, img.naturalHeight, at);
    } catch {
      flash("That image could not be read.");
    } finally {
      URL.revokeObjectURL(url);
    }
  }
  async function addImageUrl(src, at) {
    try {
      const img = await loadImage(src);
      placeImage(src, img.naturalWidth, img.naturalHeight, at);
    } catch { flash("That image could not be loaded."); }
  }
  function placeImage(data, nw, nh, at) {
    const key = uid();
    state.images[key] = data;
    const w = Math.min(380, nw), h = (w * nh) / nw;
    addItem({ type: "image", img: key, style: "plain", x: at.x - w / 2, y: at.y - h / 2, w, h });
  }

  // ---------- Text editing ----------
  function startEdit(id, selectAll) {
    const it = item(id), el = els.get(id);
    if (!it || it.type !== "text" || !el) return;
    if (editing && editing !== id) endEdit();
    editing = id;
    const t = el.querySelector(".bd-text");
    t.contentEditable = "plaintext-only";
    if (t.contentEditable !== "plaintext-only") t.contentEditable = "true";
    el.classList.add("is-editing");
    t.dataset.before = snapshot();
    t.focus();
    const r = document.createRange();
    r.selectNodeContents(t);
    if (!selectAll) r.collapse(false);
    const s = getSelection();
    s.removeAllRanges();
    s.addRange(r);
  }
  function endEdit() {
    if (!editing) return;
    const id = editing;
    editing = null;
    const it = item(id), el = els.get(id);
    if (!el) return;
    const t = el.querySelector(".bd-text");
    t.contentEditable = "false";
    el.classList.remove("is-editing");
    if (!it) return;
    const text = t.innerText.replace(/\n$/, "");
    if (text !== it.text) {
      pushUndo(t.dataset.before);
      it.text = text;
    }
    if (!it.text.trim()) { // empty text disappears
      state.items = state.items.filter((i) => i !== it);
      state.links = state.links.filter((l) => l.a !== id && l.b !== id);
      sel = null;
    }
    render();
    save();
  }

  // ---------- Pointer: move, resize, rotate, pins, pan ----------
  vp.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 && e.button !== 1) return;
    const t = e.target;
    if (t.closest(".bd-ui")) return;
    if (editing && t.closest(".is-editing")) return;
    if (editing) endEdit();
    const w = toWorld(e.clientX, e.clientY);
    const pinEl = t.closest(".bd-pin"), hit = t.closest(".bd-hit"), itemEl = t.closest(".bd-item");
    const before = snapshot();
    if (e.button === 1 || (!pinEl && !hit && !itemEl)) {
      if (sel) select(null);
      drag = { mode: "pan", sx: e.clientX, sy: e.clientY, vx: view().x, vy: view().y };
      vp.classList.add("is-panning");
    } else if (pinEl) {
      const it = item(pinEl.dataset.id);
      select({ kind: "item", id: it.id });
      drag = e.shiftKey || e.altKey ? { mode: "pin", it, before } : { mode: "string", it };
    } else if (hit) {
      select({ kind: "link", id: hit.dataset.id });
      return;
    } else {
      const it = item(itemEl.dataset.id);
      if (!sel || sel.id !== it.id) select({ kind: "item", id: it.id });
      const base = { it, before, start: w, x0: it.x, y0: it.y, w0: it.w, h0: it.h, fs0: it.fs || 20 };
      if (t.classList.contains("bd-resize")) drag = { ...base, mode: "resize" };
      else if (t.classList.contains("bd-resize-r")) drag = { ...base, mode: "width" };
      else if (t.classList.contains("bd-rotate")) drag = { ...base, mode: "rotate" };
      else drag = { ...base, mode: "move", dx: w.x - it.x, dy: w.y - it.y };
    }
    drag.moved = false;
    e.preventDefault();
  });

  window.addEventListener("pointermove", (e) => {
    if (!drag) return;
    const w = toWorld(e.clientX, e.clientY);
    const it = drag.it;
    drag.moved = true;
    switch (drag.mode) {
      case "pan": {
        view().x = drag.vx + e.clientX - drag.sx;
        view().y = drag.vy + e.clientY - drag.sy;
        applyView();
        return;
      }
      case "move":
        it.x = w.x - drag.dx;
        it.y = w.y - drag.dy;
        break;
      case "resize":
      case "width": {
        // keep the top-left corner fixed in world space while the size changes
        const d = rotate(w.x - drag.start.x, w.y - drag.start.y, -rad(it));
        const tl0 = cornerWorld(drag.x0, drag.y0, drag.w0, drag.h0, it.rot);
        if (it.type === "image") {
          it.w = Math.max(30, drag.w0 + d.x);
          it.h = e.shiftKey ? Math.max(30, drag.h0 + d.y) : (it.w * drag.h0) / drag.w0;
        } else {
          it.w = Math.max(60, drag.w0 + d.x);
          if (drag.mode === "resize") it.fs = clamp(Math.round(drag.fs0 * (it.w / drag.w0) * 10) / 10, 8, 200);
          updateEl(it);
        }
        const tl1 = cornerWorld(it.x, it.y, it.w, it.h, it.rot);
        it.x += tl0.x - tl1.x;
        it.y += tl0.y - tl1.y;
        break;
      }
      case "rotate": {
        const cx = it.x + it.w / 2, cy = it.y + it.h / 2;
        let a = (Math.atan2(w.y - cy, w.x - cx) * 180) / Math.PI + 90;
        a = ((a + 540) % 360) - 180;
        if (e.shiftKey) a = Math.round(a / 15) * 15;
        else if (Math.abs(a) < 3) a = 0;
        it.rot = Math.round(a * 10) / 10;
        break;
      }
      case "pin": {
        const l = toLocal(it, w);
        it.pin = { x: clamp(l.x / it.w, 0, 1), y: clamp(l.y / it.h, 0, 1) };
        break;
      }
      case "string":
        tempString = { from: pinPos(it), to: w };
        drawLinks();
        hoverTarget(e);
        return;
    }
    updateEl(it);
    drawLinks();
  });

  function cornerWorld(x, y, w, h, rot) { // world position of an item's top-left corner
    const p = rotate(-w / 2, -h / 2, ((rot || 0) * Math.PI) / 180);
    return { x: x + w / 2 + p.x, y: y + h / 2 + p.y };
  }
  function targetAt(e) {
    const t = document.elementFromPoint(e.clientX, e.clientY);
    const el = t && (t.closest(".bd-pin") || t.closest(".bd-item"));
    return el ? item(el.dataset.id) : null;
  }
  function hoverTarget(e) {
    const tgt = targetAt(e);
    for (const el of els.values()) el.classList.toggle("is-target", !!tgt && el.dataset.id === tgt.id && tgt !== drag.it);
  }

  function endDrag(e) {
    if (!drag) return;
    const d = drag;
    drag = null;
    vp.classList.remove("is-panning");
    if (d.mode === "pan") { save(); return; }
    if (d.mode === "string") {
      tempString = null;
      for (const el of els.values()) el.classList.remove("is-target");
      const tgt = e && targetAt(e);
      if (tgt && tgt !== d.it && !state.links.some((l) => (l.a === d.it.id && l.b === tgt.id) || (l.a === tgt.id && l.b === d.it.id))) {
        pushUndo();
        state.links.push({ id: uid(), a: d.it.id, b: tgt.id });
        save();
      }
      drawLinks();
      return;
    }
    if (d.moved) { pushUndo(d.before); save(); }
  }
  window.addEventListener("pointerup", endDrag);
  window.addEventListener("pointercancel", () => endDrag(null));

  vp.addEventListener("dblclick", (e) => {
    if (e.target.closest(".bd-ui")) return;
    const itemEl = e.target.closest(".bd-item");
    if (itemEl) { startEdit(itemEl.dataset.id); return; }
    if (!e.target.closest(".bd-pin, .bd-hit")) addText(toWorld(e.clientX, e.clientY));
  });

  // ---------- Zoom ----------
  function zoomAt(cx, cy, factor) {
    const v = view(), r = vp.getBoundingClientRect();
    const s = clamp(v.s * factor, 0.15, 4);
    const px = cx - r.left, py = cy - r.top;
    v.x = px - ((px - v.x) * s) / v.s;
    v.y = py - ((py - v.y) * s) / v.s;
    v.s = s;
    applyView();
    save();
  }
  const zoomCenter = (f) => { const r = vp.getBoundingClientRect(); zoomAt(r.left + r.width / 2, r.top + r.height / 2, f); };
  vp.addEventListener("wheel", (e) => {
    if (e.target.closest(".bd-ui") || (editing && e.target.closest(".is-editing"))) return;
    e.preventDefault();
    if (e.ctrlKey || e.metaKey) zoomAt(e.clientX, e.clientY, Math.exp(-e.deltaY * 0.01));
    else { view().x -= e.deltaX; view().y -= e.deltaY; applyView(); save(); }
  }, { passive: false });

  function fit() {
    const r = vp.getBoundingClientRect(), v = view();
    if (!state.items.length) { v.x = r.width / 2; v.y = r.height / 2; v.s = 1; applyView(); return; }
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const it of state.items) {
      x0 = Math.min(x0, it.x); y0 = Math.min(y0, it.y);
      x1 = Math.max(x1, it.x + it.w); y1 = Math.max(y1, it.y + it.h);
    }
    const pad = 80, top = 70;
    v.s = clamp(Math.min((r.width - pad * 2) / (x1 - x0), (r.height - pad - top) / (y1 - y0)), 0.15, 1.5);
    v.x = (r.width - (x1 - x0) * v.s) / 2 - x0 * v.s;
    v.y = top + (r.height - top - (y1 - y0) * v.s) / 2 - y0 * v.s;
    applyView();
    save();
  }

  // ---------- Toolbar actions ----------
  function act(a, val) {
    const it = sel && sel.kind === "item" ? item(sel.id) : null;
    const change = (fn) => { if (!it) return; pushUndo(); fn(it); render(); save(); };
    switch (a) {
      case "add-image": fileImg.click(); break;
      case "add-text": addText(centerWorld()); break;
      case "add-sticky": addText(centerWorld(), "sticky"); break;
      case "undo": undo(); break;
      case "redo": redo(); break;
      case "zoom-in": zoomCenter(1.25); break;
      case "zoom-out": zoomCenter(0.8); break;
      case "zoom-reset": zoomCenter(1 / view().s); break;
      case "fit": fit(); break;
      case "collapse": setCollapsed(!mainBar.classList.contains("is-collapsed")); break;
      case "export": exportBoard(); break;
      case "import": fileJson.click(); break;
      case "clear":
        if (!state.items.length) break;
        pushUndo(); state.items = []; state.links = []; sel = null; render(); save();
        flash("Board cleared. Press ⌘Z (Ctrl+Z) to undo.");
        break;
      case "style": change((i) => {
        i.style = val;
        if (i.type === "text" && val === "marker" && (i.fs || 20) < 28) i.fs = 32;
      }); break;
      case "font": change((i) => { i.fs = clamp(Math.round((i.fs || 20) * (val > 0 ? 1.15 : 1 / 1.15)), 8, 200); }); break;
      case "bold": change((i) => { i.bold = !i.bold; }); break;
      case "align": change((i) => { i.align = val; }); break;
      case "color": change((i) => { i.color = val; }); break;
      case "front": change((i) => { i.z = topZ() + 1; }); break;
      case "back": change((i) => {
        const min = state.items.reduce((m, x) => Math.min(m, x.z || 0), 0);
        i.z = min - 1;
      }); break;
      case "straight": change((i) => { i.rot = 0; }); break;
      case "dup": duplicate(); break;
      case "unlink": change((i) => { state.links = state.links.filter((l) => l.a !== i.id && l.b !== i.id); }); break;
      case "delete": deleteSel(); break;
    }
  }
  vp.addEventListener("click", (e) => {
    const b = e.target.closest(".bd-ui [data-act]");
    if (b) act(b.dataset.act, b.dataset.val);
  });
  // keep focus (and the text being edited) when pressing toolbar buttons
  vp.addEventListener("mousedown", (e) => { if (e.target.closest(".bd-ui button")) e.preventDefault(); });

  function duplicate() {
    const it = sel && sel.kind === "item" ? item(sel.id) : null;
    if (!it) return;
    const copy = JSON.parse(JSON.stringify(it));
    copy.x += 24; copy.y += 24;
    delete copy.id;
    addItem(copy);
  }
  function deleteSel() {
    if (!sel) return;
    pushUndo();
    if (sel.kind === "link") state.links = state.links.filter((l) => l.id !== sel.id);
    else {
      state.items = state.items.filter((i) => i.id !== sel.id);
      state.links = state.links.filter((l) => l.a !== sel.id && l.b !== sel.id);
    }
    sel = null;
    render();
    save();
  }

  document.addEventListener("keydown", (e) => {
    if (editing) {
      if (e.key === "Escape") { e.preventDefault(); endEdit(); }
      return;
    }
    if (e.target.matches("input, textarea, [contenteditable='true'], [contenteditable='plaintext-only']")) return;
    const mod = e.metaKey || e.ctrlKey;
    if (mod && e.key.toLowerCase() === "z") { e.preventDefault(); e.shiftKey ? redo() : undo(); }
    else if (mod && e.key.toLowerCase() === "y") { e.preventDefault(); redo(); }
    else if (mod && e.key.toLowerCase() === "d") { e.preventDefault(); duplicate(); }
    else if (e.key === "Delete" || e.key === "Backspace") { if (sel) { e.preventDefault(); deleteSel(); } }
    else if (e.key === "Escape") select(null);
    else if (e.key === "Enter" && sel && sel.kind === "item") { e.preventDefault(); startEdit(sel.id); }
    else if (sel && sel.kind === "item" && e.key.startsWith("Arrow")) {
      e.preventDefault();
      const it = item(sel.id), n = e.shiftKey ? 10 : 1;
      pushUndo();
      if (e.key === "ArrowLeft") it.x -= n;
      if (e.key === "ArrowRight") it.x += n;
      if (e.key === "ArrowUp") it.y -= n;
      if (e.key === "ArrowDown") it.y += n;
      updateEl(it); drawLinks(); save();
    }
  });

  // ---------- Paste, drop, file pickers ----------
  document.addEventListener("paste", (e) => {
    if (editing || e.target.matches("input, textarea")) return;
    const dt = e.clipboardData;
    if (!dt) return;
    const files = [...dt.files].filter((f) => f.type.startsWith("image/"));
    if (files.length) {
      e.preventDefault();
      const c = centerWorld();
      files.forEach((f, i) => addImageFile(f, { x: c.x + i * 30, y: c.y + i * 30 }));
      return;
    }
    const text = dt.getData("text/plain");
    if (text && text.trim()) {
      e.preventDefault();
      if (/^https?:\/\/\S+\.(png|jpe?g|gif|webp|avif)(\?\S*)?$/i.test(text.trim())) addImageUrl(text.trim(), centerWorld());
      else addText(centerWorld(), "clip", text.trim());
    }
  });
  vp.addEventListener("dragover", (e) => { e.preventDefault(); vp.classList.add("is-drop"); });
  vp.addEventListener("dragleave", (e) => { if (e.target === vp) vp.classList.remove("is-drop"); });
  vp.addEventListener("drop", (e) => {
    e.preventDefault();
    vp.classList.remove("is-drop");
    const at = toWorld(e.clientX, e.clientY);
    const files = [...e.dataTransfer.files];
    const imgs = files.filter((f) => f.type.startsWith("image/"));
    if (imgs.length) { imgs.forEach((f, i) => addImageFile(f, { x: at.x + i * 30, y: at.y + i * 30 })); return; }
    const json = files.find((f) => /json$/i.test(f.type) || /\.json$/i.test(f.name));
    if (json) { importFile(json); return; }
    // an image dragged in from another web page
    const html = e.dataTransfer.getData("text/html");
    const m = html && html.match(/<img[^>]+src="([^"]+)"/i);
    const url = (m && m[1].replace(/&amp;/g, "&")) || e.dataTransfer.getData("text/uri-list").split("\n")[0];
    if (url && /^(https?:|data:image\/)/.test(url)) addImageUrl(url, at);
    else {
      const text = e.dataTransfer.getData("text/plain");
      if (text && text.trim()) addText(at, "clip", text.trim());
    }
  });
  fileImg.addEventListener("change", () => {
    const c = centerWorld();
    [...fileImg.files].forEach((f, i) => addImageFile(f, { x: c.x + i * 30, y: c.y + i * 30 }));
    fileImg.value = "";
  });
  fileJson.addEventListener("change", () => {
    if (fileJson.files[0]) importFile(fileJson.files[0]);
    fileJson.value = "";
  });

  function exportBoard() {
    const data = JSON.stringify({ version: 1, ...state }, null, 0);
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([data], { type: "application/json" }));
    a.download = "board.json";
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }
  async function importFile(file) {
    try {
      const s = normalize(JSON.parse(await file.text()));
      if (!s) throw new Error();
      pushUndo();
      Object.assign(state.images, s.images);
      state.items = s.items;
      state.links = s.links;
      sel = null;
      render();
      fit();
      save();
    } catch { flash("That file is not a saved board."); }
  }

  let flashTimer;
  function flash(msg) {
    let f = vp.querySelector(".bd-flash");
    if (!f) { f = document.createElement("div"); f.className = "bd-ui bd-flash"; f.setAttribute("role", "status"); vp.append(f); }
    f.textContent = msg;
    f.hidden = false;
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => { f.hidden = true; }, 3500);
  }

  // ---------- Starting board ----------
  function starter() {
    const n = (id, text, style, x, y, w, rot, fs, extra = {}) => ({ id, type: "text", text, style, x, y, w, h: 60, rot, fs, z: 1, pin: { x: 0.5, y: 0.12 }, ...extra });
    return {
      items: [
        n("s1", "THE BOARD", "marker", -170, -230, 340, -2, 54, { align: "center", color: "#c3262e" }),
        n("s2", "Paste or drop images anywhere.\nDrag them around, resize from the corner, rotate from the top handle.", "clip", -460, -40, 300, -3, 18),
        n("s3", "Pull a red pin onto another item to tie a string.", "sticky", 140, -60, 210, 4, 22),
        n("s4", "Double-click the board to write something.", "card", -120, 170, 260, 1, 20),
      ],
      links: [{ id: "l1", a: "s1", b: "s2" }, { id: "l2", a: "s1", b: "s3" }, { id: "l3", a: "s2", b: "s4" }, { id: "l4", a: "s3", b: "s4" }],
      images: {},
    };
  }

  (async () => {
    let s = normalize(await idb("readonly", (st) => st.get("state")));
    let fresh = false;
    if (!s) {
      fresh = true;
      try {
        const r = await fetch("/board/board.json", { cache: "no-cache" });
        if (r.ok) s = normalize(await r.json());
      } catch {}
      s = s || normalize(starter());
    }
    state = s;
    render();
    if (fresh) fit();
    vp.classList.add("is-ready");
  })();
  window.addEventListener("resize", () => applyView());
})();
