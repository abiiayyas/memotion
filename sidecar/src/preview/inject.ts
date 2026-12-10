/**
 * Runs inside the preview page, and only there: the sidecar adds it while proxying the Studio's page, so the project's
 * own files (and therefore renders) never contain it. It answers the app's questions about what is on screen:
 * which element is under a point, what does it look like, draws hover/selection boxes, and supports direct drag/nudge.
 *
 * Messages in:  { source: "memotion-parent", type: "hover" | "leave" | "select" | "clear" | "describe" | "drag-start" | "drag-move" | "drag-cancel" | "drag-end" | "nudge" | "set-style", ... }
 * Messages out: { source: "memotion-pick", type: "ready" | "hover" | "selected" | "described" | "drag-started" | "drag-ended" | "nudged" | "style-set", ... }
 * Coordinates are composition pixels, which are the page's own client pixels (the app scales the whole frame).
 */
export const PICK_SCRIPT = String.raw`
(() => {
  if (window.__memotionPick) return;
  window.__memotionPick = true;
  const post = (m) => parent.postMessage({ source: "memotion-pick", ...m }, "*");

  const box = (id, border, fill) => {
    const el = document.createElement("div");
    el.id = id;
    el.style.cssText = "position:fixed;pointer-events:none;z-index:2147483647;display:none;box-sizing:border-box;border:3px solid " + border + ";background:" + fill + ";border-radius:2px";
    const tag = document.createElement("div");
    tag.style.cssText = "position:absolute;left:-3px;top:-26px;max-width:600px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;background:" + border + ";color:#04210f;font:600 15px/22px system-ui,sans-serif;padding:0 8px;border-radius:3px";
    el.appendChild(tag);
    document.body.appendChild(el);
    return { el, tag };
  };
  const hover = box("__mo_hover", "#2fbf71", "rgba(47,191,113,0.10)");
  const picked = box("__mo_picked", "#2fbf71", "rgba(47,191,113,0.20)");
  let pickedEl = null;
  let drag = null;

  const own = (e) => e.id && e.id.indexOf("__mo_") === 0;

  const isRootCanvas = (e) =>
    !e ||
    e === document.documentElement ||
    e === document.body ||
    (e.hasAttribute("data-composition-id") && !e.hasAttribute("data-composition-src"));

  // Elements that are fully transparent still receive hits; picking one would select something nobody can see.
  const effectiveOpacity = (e) => {
    let o = 1;
    for (let n = e; n && n.nodeType === 1; n = n.parentElement) {
      const cs = getComputedStyle(n);
      o *= Number(cs.opacity);
      if (cs.visibility === "hidden") return 0;
    }
    return o;
  };

  const coversFrame = (e) => {
    const r = e.getBoundingClientRect();
    return r.width >= innerWidth * 0.98 && r.height >= innerHeight * 0.98;
  };

  function pickAt(x, y) {
    const stack = document.elementsFromPoint(x, y).filter((e) => !own(e) && e !== document.documentElement && e !== document.body && effectiveOpacity(e) > 0.02);
    return stack.find((e) => !coversFrame(e)) || stack[0] || null;
  }

  function selectorOf(e, stopAt) {
    if (e.id) return "#" + CSS.escape(e.id);
    const parts = [];
    for (let n = e; n && n.nodeType === 1 && n !== document.body && n !== stopAt; n = n.parentElement) {
      if (n.id) {
        parts.unshift("#" + CSS.escape(n.id));
        break;
      }
      let s = n.tagName.toLowerCase();
      const cls = Array.from(n.classList).filter((c) => c !== "clip").slice(0, 2);
      if (cls.length) s += "." + cls.map((c) => CSS.escape(c)).join(".");
      const same = n.parentElement ? Array.from(n.parentElement.children).filter((x) => x.tagName === n.tagName) : [];
      if (same.length > 1) s += ":nth-of-type(" + (same.indexOf(n) + 1) + ")";
      parts.unshift(s);
    }
    return parts.join(" > ") || e.tagName.toLowerCase();
  }

  function splitAxes(str) {
    const parts = [];
    let depth = 0;
    let cur = "";
    const s = String(str || "").trim();
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (ch === "(") depth++;
      else if (ch === ")") depth--;
      if (depth === 0 && /\s/.test(ch)) {
        if (cur) {
          parts.push(cur);
          cur = "";
        }
      } else {
        cur += ch;
      }
    }
    if (cur) parts.push(cur);
    return parts;
  }

  function parseAxis(token) {
    const t = String(token || "").trim();
    if (!t || t === "none" || t === "0") return { base: null, px: 0 };
    const cm = /^calc\(\s*(-?\d+(?:\.\d+)?%)\s*([+-])\s*(-?\d+(?:\.\d+)?)px\s*\)$/.exec(t);
    if (cm) {
      return { base: cm[1], px: (cm[2] === "-" ? -1 : 1) * Number(cm[3]) };
    }
    const pm = /^(-?\d+(?:\.\d+)?)px$/.exec(t);
    if (pm) return { base: null, px: Number(pm[1]) };
    const pct = /^(-?\d+(?:\.\d+)?)%$/.exec(t);
    if (pct) return { base: pct[1] + "%", px: 0 };
    return { base: null, px: 0 };
  }

  function formatAxis(base, px) {
    const n = Math.round(px);
    if (base) {
      if (n === 0) return base;
      return n > 0 ? "calc(" + base + " + " + n + "px)" : "calc(" + base + " - " + Math.abs(n) + "px)";
    }
    return n + "px";
  }

  function readTranslateState(el) {
    const inline = el.style.translate ? el.style.translate.trim() : "";
    const raw = inline && inline !== "none" ? inline : getComputedStyle(el).translate;
    const axes = !raw || raw === "none" ? [] : splitAxes(raw);
    return {
      inlineBefore: inline || null,
      x: parseAxis(axes[0] || "0px"),
      y: parseAxis(axes[1] || "0px"),
    };
  }

  function applyTranslateOffset(el, state, dx, dy) {
    const tx = state.x.px + dx;
    const ty = state.y.px + dy;
    const next = formatAxis(state.x.base, tx) + " " + formatAxis(state.y.base, ty);
    el.style.translate = next;
    return next;
  }

  function describe(e) {
    const r = e.getBoundingClientRect();
    const cs = getComputedStyle(e);
    const comp = e.closest("[data-composition-id]");
    const src = e.closest("[data-composition-src]");
    const nestedInScene = Boolean(src && src !== e);
    const scopeRoot = nestedInScene ? src : document;
    const fSel = selectorOf(e, nestedInScene ? src : null);
    let selectorIndex = 0;
    try {
      const idx = Array.from(scopeRoot.querySelectorAll(fSel)).indexOf(e);
      if (idx >= 0) selectorIndex = idx;
    } catch (err) {
      selectorIndex = 0;
    }
    const clip = e.closest("[data-start]");
    const text = (e.innerText || e.textContent || "").replace(/\s+/g, " ").trim().slice(0, 160);
    const media = e.getAttribute("src") || e.getAttribute("href") || undefined;
    return {
      selector: selectorOf(e, null),
      fileSelector: fSel,
      selectorIndex,
      hfId: e.getAttribute("data-hf-id") || undefined,
      id: e.id || undefined,
      tag: e.tagName.toLowerCase(),
      classes: Array.from(e.classList).filter((c) => c !== "clip"),
      text: text || undefined,
      media,
      rect: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
      compositionId: comp ? comp.getAttribute("data-composition-id") : undefined,
      compositionFile: nestedInScene ? src.getAttribute("data-composition-src") : undefined,
      start: clip ? clip.getAttribute("data-start") : undefined,
      duration: clip ? clip.getAttribute("data-duration") : undefined,
      translate: e.style.translate ? e.style.translate.trim() : null,
      styles: { color: cs.color, backgroundColor: cs.backgroundColor, fontSize: cs.fontSize, fontFamily: cs.fontFamily.split(",")[0], fontWeight: cs.fontWeight, opacity: cs.opacity },
    };
  }

  const place = (b, e) => {
    const r = e.getBoundingClientRect();
    b.el.style.left = r.left + "px";
    b.el.style.top = r.top + "px";
    b.el.style.width = r.width + "px";
    b.el.style.height = r.height + "px";
    b.el.style.display = "block";
  };
  const label = (e) => (e.id ? "#" + e.id : e.tagName.toLowerCase() + (e.classList[0] ? "." + e.classList[0] : ""));

  function findTargetEl(selector, hfId) {
    if (pickedEl && pickedEl.isConnected) {
      if (hfId && pickedEl.getAttribute("data-hf-id") === hfId) return pickedEl;
      if (selector) {
        try {
          if (pickedEl.matches(selector)) return pickedEl;
        } catch (err) {
          // ignore
        }
      }
    }
    if (hfId) {
      const byHf = document.querySelector('[data-hf-id="' + CSS.escape(hfId) + '"]');
      if (byHf) return byHf;
    }
    if (selector) {
      try {
        return document.querySelector(selector);
      } catch (err) {
        return null;
      }
    }
    return null;
  }

  // The selection follows its element while the animation moves it.
  (function follow() {
    if (pickedEl && pickedEl.isConnected) place(picked, pickedEl);
    requestAnimationFrame(follow);
  })();

  window.addEventListener("message", (ev) => {
    if (ev.source !== parent || !ev.data || ev.data.source !== "memotion-parent") return;
    const m = ev.data;
    if (m.type === "hover") {
      if (drag) return;
      const e = pickAt(m.x, m.y);
      if (!e) return void (hover.el.style.display = "none");
      place(hover, e);
      hover.tag.textContent = label(e);
      post({ type: "hover", target: describe(e) });
    } else if (m.type === "leave") {
      hover.el.style.display = "none";
    } else if (m.type === "select") {
      // By selector when the app re-selects after the page reloaded; by point when the user clicks.
      let e = null;
      if (typeof m.selector === "string") {
        e = findTargetEl(m.selector, m.hfId);
      } else e = pickAt(m.x, m.y);
      pickedEl = e;
      hover.el.style.display = "none";
      if (e) {
        picked.tag.textContent = label(e);
        place(picked, e);
      } else picked.el.style.display = "none";
      post({ type: "selected", reqId: m.reqId, target: e ? describe(e) : null });
    } else if (m.type === "clear") {
      pickedEl = null;
      drag = null;
      picked.el.style.display = "none";
    } else if (m.type === "describe") {
      const seen = {};
      const targets = [];
      for (const p of m.points || []) {
        const e = pickAt(p[0], p[1]);
        if (!e) continue;
        const d = describe(e);
        if (seen[d.selector]) continue;
        seen[d.selector] = true;
        targets.push(d);
        if (targets.length >= 12) break;
      }
      post({ type: "described", reqId: m.reqId, targets });
    } else if (m.type === "drag-start") {
      let e = null;
      if (m.preferSelected && pickedEl && pickedEl.isConnected && !isRootCanvas(pickedEl)) {
        const pr = pickedEl.getBoundingClientRect();
        if (m.x >= pr.left && m.x <= pr.right && m.y >= pr.top && m.y <= pr.bottom) e = pickedEl;
      }
      if (!e) e = pickAt(m.x, m.y);
      if (!e || isRootCanvas(e)) {
        drag = null;
        post({ type: "drag-started", reqId: m.reqId, ok: false, reason: "Cannot move the root canvas." });
        return;
      }
      pickedEl = e;
      hover.el.style.display = "none";
      drag = { el: e, state: readTranslateState(e), dx: 0, dy: 0 };
      picked.tag.textContent = label(e);
      place(picked, e);
      post({ type: "drag-started", reqId: m.reqId, ok: true, target: describe(e) });
    } else if (m.type === "drag-move") {
      if (!drag || !drag.el.isConnected) return;
      const dx = Number(m.dx) || 0;
      const dy = Number(m.dy) || 0;
      drag.dx = dx;
      drag.dy = dy;
      applyTranslateOffset(drag.el, drag.state, dx, dy);
      const sx = (dx >= 0 ? "+" : "") + Math.round(dx);
      const sy = (dy >= 0 ? "+" : "") + Math.round(dy);
      picked.tag.textContent = label(drag.el) + "  " + sx + ", " + sy;
      place(picked, drag.el);
    } else if (m.type === "drag-cancel") {
      if (!drag) return;
      drag.el.style.translate = drag.state.inlineBefore || "";
      picked.tag.textContent = label(drag.el);
      place(picked, drag.el);
      drag = null;
    } else if (m.type === "drag-end") {
      if (!drag) {
        post({ type: "drag-ended", reqId: m.reqId, moved: false });
        return;
      }
      const el = drag.el;
      const before = drag.state.inlineBefore;
      const after = el.style.translate ? el.style.translate.trim() : null;
      const dx = Math.round(drag.dx);
      const dy = Math.round(drag.dy);
      drag = null;
      picked.tag.textContent = label(el);
      place(picked, el);
      post({
        type: "drag-ended",
        reqId: m.reqId,
        moved: dx !== 0 || dy !== 0,
        before,
        after,
        dx,
        dy,
        target: describe(el),
      });
    } else if (m.type === "nudge") {
      if (!pickedEl || !pickedEl.isConnected || isRootCanvas(pickedEl)) {
        post({ type: "nudged", reqId: m.reqId, ok: false });
        return;
      }
      const state = readTranslateState(pickedEl);
      applyTranslateOffset(pickedEl, state, Number(m.dx) || 0, Number(m.dy) || 0);
      place(picked, pickedEl);
      post({
        type: "nudged",
        reqId: m.reqId,
        ok: true,
        before: state.inlineBefore,
        after: pickedEl.style.translate ? pickedEl.style.translate.trim() : null,
        target: describe(pickedEl),
      });
    } else if (m.type === "set-style") {
      if (m.property !== "translate") {
        post({ type: "style-set", reqId: m.reqId, ok: false, target: null });
        return;
      }
      const el = findTargetEl(m.selector, m.hfId);
      if (!el || isRootCanvas(el)) {
        post({ type: "style-set", reqId: m.reqId, ok: false, target: null });
        return;
      }
      el.style.translate = m.value == null ? "" : String(m.value);
      if (el === pickedEl) {
        picked.tag.textContent = label(el);
        place(picked, el);
      }
      post({ type: "style-set", reqId: m.reqId, ok: true, target: describe(el) });
    }
  });

  post({ type: "ready" });
})();
`;
