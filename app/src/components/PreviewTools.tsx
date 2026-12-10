import { useCallback, useEffect, useRef, useState } from "react";
import { api, fetchFrame, uploadMarkImage } from "../api";
import type { MarkState, Picker, Tool } from "../marks";
import type { Player } from "../player";
import type { Project, Selection, Target } from "../types";

export const DRAW_COLORS = [
  { id: "green", css: "#2fbf71" },
  { id: "red", css: "#ff4d4f" },
  { id: "yellow", css: "#ffd23f" },
  { id: "blue", css: "#3b82f6" },
  { id: "white", css: "#ffffff" },
] as const;

const MAX_STROKES = 200;
/** Width of the pen in composition pixels; about 3 px on screen at the usual preview size. */
const PEN = 10;
const MAX_SIDE = 1280;

interface Stroke {
  color: string;
  points: [number, number][];
}

interface Dims {
  w: number;
  h: number;
}

/**
 * A data: URL as a Blob, without fetch: the app's CSP (connect-src) does not allow data: URLs, so `fetch(dataUrl)`
 * works in the browser but fails in the packaged app.
 */
export function dataUrlToBlob(url: string): Blob {
  const [head, body = ""] = url.split(",");
  const mime = /^data:([^;]+)/.exec(head ?? "")?.[1] ?? "application/octet-stream";
  const raw = atob(body);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

// ── drawing ──────────────────────────────────────────────────────────────────────────────

export interface Draw {
  color: string;
  setColor: (c: string) => void;
  strokes: Stroke[];
  begin: (x: number, y: number) => void;
  extend: (x: number, y: number) => void;
  undo: () => void;
  clear: () => void;
  note: string;
  setNote: (n: string) => void;
  busy: boolean;
  error: string | null;
  /** Capture the frame, put the strokes on it, and hold it for the next message. */
  attach: () => void;
}

function paint(ctx: CanvasRenderingContext2D, strokes: Stroke[], k: number): void {
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  for (const s of strokes) {
    ctx.strokeStyle = s.color;
    ctx.fillStyle = s.color;
    ctx.lineWidth = PEN * k;
    const [first, ...rest] = s.points;
    if (!first) continue;
    if (rest.length === 0) {
      ctx.beginPath();
      ctx.arc(first[0] * k, first[1] * k, (PEN * k) / 2, 0, Math.PI * 2);
      ctx.fill();
      continue;
    }
    ctx.beginPath();
    ctx.moveTo(first[0] * k, first[1] * k);
    for (const [x, y] of rest) ctx.lineTo(x * k, y * k);
    ctx.stroke();
  }
}

/** Up to `max` points spread over all strokes, to ask the page what lies under the drawing. */
export function samplePoints(strokes: Stroke[], max: number): [number, number][] {
  const all = strokes.flatMap((s) => s.points);
  if (all.length <= max) return all;
  const step = all.length / max;
  return Array.from({ length: max }, (_, i) => all[Math.floor(i * step)] ?? [0, 0]);
}

export function useDraw(project: Project, player: Player, picker: Picker, dims: Dims, marks: MarkState): Draw {
  const [color, setColor] = useState<string>(DRAW_COLORS[0].css);
  const [strokes, setStrokes] = useState<Stroke[]>([]);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const begin = useCallback(
    (x: number, y: number) => setStrokes((cur) => (cur.length >= MAX_STROKES ? cur : [...cur, { color, points: [[x, y]] }])),
    [color],
  );
  const extend = useCallback(
    (x: number, y: number) =>
      setStrokes((cur) => {
        const last = cur.at(-1);
        if (!last) return cur;
        return [...cur.slice(0, -1), { ...last, points: [...last.points, [x, y]] }];
      }),
    [],
  );

  const finish = useCallback(
    async (hits: Target[], list: Stroke[], text: string, at: number) => {
      try {
        const frame = await createImageBitmap(await fetchFrame(project.id, at));
        const k = Math.min(1, MAX_SIDE / Math.max(frame.width, frame.height));
        const canvas = document.createElement("canvas");
        canvas.width = Math.round(frame.width * k);
        canvas.height = Math.round(frame.height * k);
        const ctx = canvas.getContext("2d");
        if (!ctx) throw new Error("This browser cannot draw the image.");
        ctx.drawImage(frame, 0, 0, canvas.width, canvas.height);
        paint(ctx, list, canvas.width / dims.w);

        const png = dataUrlToBlob(canvas.toDataURL("image/png"));
        const imagePath = await uploadMarkImage(project.id, png);

        const thumb = document.createElement("canvas");
        const tk = 96 / Math.max(canvas.width, canvas.height);
        thumb.width = Math.round(canvas.width * tk);
        thumb.height = Math.round(canvas.height * tk);
        thumb.getContext("2d")?.drawImage(canvas, 0, 0, thumb.width, thumb.height);

        marks.setDrawing({ imagePath, note: text, hits, time: at, thumb: thumb.toDataURL("image/png") });
        setStrokes([]);
        setNote("");
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        setBusy(false);
      }
    },
    [project.id, dims.w, marks],
  );

  const attach = useCallback(() => {
    if (strokes.length === 0 || busy) return;
    setBusy(true);
    setError(null);
    const list = strokes;
    const text = note.trim();
    const at = player.time;
    // Ask the page what lies under the pen, then capture the frame.
    picker.describe(samplePoints(list, 60), (hits) => void finish(hits, list, text, at));
  }, [strokes, busy, note, player.time, picker, finish]);

  return {
    color,
    setColor,
    strokes,
    begin,
    extend,
    undo: () => setStrokes((cur) => cur.slice(0, -1)),
    clear: () => setStrokes([]),
    note,
    setNote,
    busy,
    error,
    attach,
  };
}

// ── toolbar ──────────────────────────────────────────────────────────────────────────────

const ICONS: Record<Tool, React.ReactElement> = {
  select: (
    <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M9 9l10 4-4.2 1.8L13 19z" />
      <path d="M5.5 5.5l1.6 1.6M10 3.5V6M3.5 10H6M13.5 5.2l-1.2 1.2" />
    </svg>
  ),
  draw: (
    <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M15.5 4.5l4 4L8 20l-4.5 1L4.5 16.5z" />
      <path d="M13 7l4 4" />
    </svg>
  ),
  comment: (
    <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 4C7.6 4 4 7 4 10.7c0 2 1 3.7 2.7 4.9L6 20l4-2.1c.6.1 1.3.2 2 .2 4.4 0 8-3 8-6.7S16.4 4 12 4z" />
      <path d="M12 8.5V13M9.7 10.7h4.6" />
    </svg>
  ),
};

const TOOL_HELP: Record<Tool, string> = {
  select: "Select or drag an element to reposition it (click to select for the director, drag to move)",
  draw: "Draw on the frame to show what to change",
  comment: "Pin a comment on a spot",
};

// ── direct element positioning ───────────────────────────────────────────────────────────

function splitTranslateAxes(value: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let cur = "";
  for (const ch of value.trim()) {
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

function parseTranslateAxis(token: string): { base: string | null; px: number } {
  const t = token.trim();
  if (!t || t === "none" || t === "0") return { base: null, px: 0 };
  const cm = /^calc\(\s*(-?\d+(?:\.\d+)?%)\s*([+-])\s*(-?\d+(?:\.\d+)?)px\s*\)$/.exec(t);
  if (cm) return { base: cm[1] ?? null, px: (cm[2] === "-" ? -1 : 1) * Number(cm[3]) };
  const pm = /^(-?\d+(?:\.\d+)?)px$/.exec(t);
  if (pm) return { base: null, px: Number(pm[1]) };
  const pct = /^(-?\d+(?:\.\d+)?)%$/.exec(t);
  if (pct) return { base: `${pct[1]}%`, px: 0 };
  return { base: null, px: 0 };
}

function formatTranslateAxis(base: string | null, px: number): string {
  const n = Math.round(px);
  if (base) {
    if (n === 0) return base;
    return n > 0 ? `calc(${base} + ${n}px)` : `calc(${base} - ${Math.abs(n)}px)`;
  }
  return `${n}px`;
}

export function parseTranslatePx(value: string | null | undefined): {
  x: number;
  y: number;
  baseX: string | null;
  baseY: string | null;
} {
  if (!value || value.trim() === "none") return { x: 0, y: 0, baseX: null, baseY: null };
  const axes = splitTranslateAxes(value);
  const ax = parseTranslateAxis(axes[0] ?? "0px");
  const ay = parseTranslateAxis(axes[1] ?? "0px");
  return { x: Math.round(ax.px), y: Math.round(ay.px), baseX: ax.base, baseY: ay.base };
}

export function formatTranslatePx(x: number, y: number, baseX: string | null, baseY: string | null): string {
  return `${formatTranslateAxis(baseX, x)} ${formatTranslateAxis(baseY, y)}`;
}

interface PositionUndoEntry {
  target: Target;
  before: string | null;
  after: string | null;
}

export interface ElementPosition {
  canUndo: boolean;
  saving: boolean;
  error: string | null;
  setErrorMessage: (msg: string | null) => void;
  commitMove: (target: Target, before: string | null, after: string | null, pushUndo?: boolean) => Promise<void>;
  nudge: (dx: number, dy: number) => void;
  setOffset: (x: number, y: number) => void;
  reset: () => void;
  undo: () => void;
}

function toPatchTarget(t: Target) {
  return {
    file: t.compositionFile || "index.html",
    target: {
      ...(t.hfId ? { hfId: t.hfId } : {}),
      ...(t.id ? { id: t.id } : {}),
      selector: t.fileSelector || t.selector,
      selectorIndex: t.selectorIndex ?? 0,
    },
  };
}

export function useElementPosition(project: Project, player: Player, picker: Picker, marks: MarkState): ElementPosition {
  const [undoStack, setUndoStack] = useState<PositionUndoEntry[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const nudgePending = useRef<{ target: Target; before: string | null; after: string | null } | null>(null);
  const nudgeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    setUndoStack([]);
    setError(null);
    nudgePending.current = null;
    if (nudgeTimer.current) {
      clearTimeout(nudgeTimer.current);
      nudgeTimer.current = null;
    }
  }, [project.id]);

  useEffect(() => {
    if (!error) return;
    const t = setTimeout(() => setError(null), 6000);
    return () => clearTimeout(t);
  }, [error]);

  const commitMove = useCallback(
    async (target: Target, before: string | null, after: string | null, pushUndo = true) => {
      marks.setSelection({ target, time: player.time });
      setSaving(true);
      setError(null);
      try {
        const res = await api.setElementStyle(project.id, {
          ...toPatchTarget(target),
          property: "translate",
          value: after,
        });
        if (!res.ok) {
          setError(res.reason);
          picker.setStyle({ selector: target.selector, hfId: target.hfId }, before, (restored) => {
            if (restored) marks.setSelection({ target: restored, time: player.time });
          });
          return;
        }
        if (pushUndo) {
          setUndoStack((cur) => [...cur.slice(-29), { target, before, after }]);
        }
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
        picker.setStyle({ selector: target.selector, hfId: target.hfId }, before, (restored) => {
          if (restored) marks.setSelection({ target: restored, time: player.time });
        });
      } finally {
        setSaving(false);
      }
    },
    [project.id, player.time, picker, marks],
  );

  const nudge = useCallback(
    (dx: number, dy: number) => {
      if (!picker.ready || !marks.selection) return;
      picker.nudge(dx, dy, (res) => {
        if (!res?.ok || !res.target) return;
        marks.setSelection({ target: res.target, time: player.time });
        const prev = nudgePending.current;
        const sameTarget = prev && prev.target.selector === res.target.selector && prev.target.hfId === res.target.hfId;
        nudgePending.current = {
          target: res.target,
          before: sameTarget ? prev.before : res.before,
          after: res.after,
        };
        if (nudgeTimer.current) clearTimeout(nudgeTimer.current);
        nudgeTimer.current = setTimeout(() => {
          const pending = nudgePending.current;
          nudgePending.current = null;
          nudgeTimer.current = null;
          if (pending) void commitMove(pending.target, pending.before, pending.after);
        }, 250);
      });
    },
    [picker, marks, player.time, commitMove],
  );

  const setOffset = useCallback(
    (x: number, y: number) => {
      const t = marks.selection?.target;
      if (!t || !picker.ready || !Number.isFinite(x) || !Number.isFinite(y)) return;
      const before = t.translate ?? null;
      const parsed = parseTranslatePx(before);
      const after = formatTranslatePx(x, y, parsed.baseX, parsed.baseY);
      if (after === before) return;
      picker.setStyle({ selector: t.selector, hfId: t.hfId }, after, (updated) => {
        void commitMove(updated ?? { ...t, translate: after }, before, after);
      });
    },
    [marks.selection, picker, commitMove],
  );

  const reset = useCallback(() => {
    const t = marks.selection?.target;
    if (!t || !picker.ready) return;
    const before = t.translate ?? null;
    if (before === null) return;
    picker.setStyle({ selector: t.selector, hfId: t.hfId }, null, (updated) => {
      void commitMove(updated ?? { ...t, translate: null }, before, null);
    });
  }, [marks.selection, picker, commitMove]);

  const undo = useCallback(() => {
    const entry = undoStack.at(-1);
    if (!entry || !picker.ready) return;
    setUndoStack((cur) => cur.slice(0, -1));
    picker.setStyle({ selector: entry.target.selector, hfId: entry.target.hfId }, entry.before, (updated) => {
      void commitMove(updated ?? { ...entry.target, translate: entry.before }, entry.after, entry.before, false);
    });
  }, [undoStack, picker, commitMove]);

  useEffect(() => {
    const typing = (t: EventTarget | null) =>
      t instanceof HTMLElement &&
      (t.isContentEditable || t instanceof HTMLTextAreaElement || t instanceof HTMLSelectElement || t instanceof HTMLInputElement);
    const onKeyDown = (e: KeyboardEvent) => {
      if (marks.tool !== "select" || e.isComposing || typing(e.target) || document.querySelector(".modal")) return;
      if (e.target instanceof HTMLElement && e.target.closest(".timeline")) return;
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === "z" && undoStack.length > 0) {
        e.preventDefault();
        undo();
        return;
      }
      if (!marks.selection || e.metaKey || e.ctrlKey || e.altKey) return;
      const step = e.shiftKey ? 10 : 1;
      switch (e.key) {
        case "ArrowLeft":
          e.preventDefault();
          nudge(-step, 0);
          break;
        case "ArrowRight":
          e.preventDefault();
          nudge(step, 0);
          break;
        case "ArrowUp":
          e.preventDefault();
          nudge(0, -step);
          break;
        case "ArrowDown":
          e.preventDefault();
          nudge(0, step);
          break;
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [marks.tool, marks.selection, undoStack.length, nudge, undo]);

  return {
    canUndo: undoStack.length > 0,
    saving,
    error,
    setErrorMessage: setError,
    commitMove,
    nudge,
    setOffset,
    reset,
    undo,
  };
}

/** Position controls shown below the stage when an element is selected or can be undone. */
export function PositionBar({
  selection,
  pos,
  onClear,
}: {
  selection: Selection | null;
  pos: ElementPosition;
  onClear: () => void;
}) {
  const t = selection?.target;
  const parsed = parseTranslatePx(t?.translate);
  const label = t ? (t.id ? `#${t.id}` : t.classes[0] ? `${t.tag}.${t.classes[0]}` : t.tag) : null;

  return (
    <div className="draw-bar pos-bar">
      {t && label && (
        <>
          <span className="pos-target" title={t.selector}>{label}</span>
          <label className="pos-field">
            X
            <input
              key={`x-${t.selector}-${parsed.x}`}
              type="number"
              step={1}
              defaultValue={parsed.x}
              disabled={pos.saving}
              onBlur={(e) => {
                const v = Number(e.target.value);
                if (Number.isFinite(v) && v !== parsed.x) pos.setOffset(v, parsed.y);
              }}
              onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
            />
          </label>
          <label className="pos-field">
            Y
            <input
              key={`y-${t.selector}-${parsed.y}`}
              type="number"
              step={1}
              defaultValue={parsed.y}
              disabled={pos.saving}
              onBlur={(e) => {
                const v = Number(e.target.value);
                if (Number.isFinite(v) && v !== parsed.y) pos.setOffset(parsed.x, v);
              }}
              onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
            />
          </label>
          <button onClick={pos.reset} disabled={pos.saving || !t.translate} title="Reset offset">Reset</button>
        </>
      )}
      <button onClick={pos.undo} disabled={pos.saving || !pos.canUndo} title="Undo last move (⌘Z)">Undo</button>
      {t && <span className="pos-hint">Drag to move · ↑↓←→ nudge · Shift lock</span>}
      {pos.error && <span className="draw-error">{pos.error}</span>}
      {t && (
        <button onClick={onClear} title="Clear selection" aria-label="Clear selection">✕</button>
      )}
    </div>
  );
}

/** Pen options while the draw tool is on. Sits in the layout between the stage and the transport, never over the frame. */
export function DrawBar({ draw }: { draw: Draw }) {
  return (
    <div className="draw-bar">
      {DRAW_COLORS.map((c) => (
        <button key={c.id} className={`swatch ${draw.color === c.css ? "on" : ""}`} style={{ background: c.css }} onClick={() => draw.setColor(c.css)} aria-label={`Pen ${c.id}`} title={c.id} />
      ))}
      <button onClick={draw.undo} disabled={draw.strokes.length === 0 || draw.busy}>Undo</button>
      <button onClick={draw.clear} disabled={draw.strokes.length === 0 || draw.busy}>Clear</button>
      <input value={draw.note} onChange={(e) => draw.setNote(e.target.value)} placeholder="Note (optional)" maxLength={500} disabled={draw.busy} />
      <button className="primary" onClick={draw.attach} disabled={draw.strokes.length === 0 || draw.busy}>
        {draw.busy ? "Capturing frame…" : "Attach to message"}
      </button>
      {draw.error && <span className="draw-error">{draw.error}</span>}
    </div>
  );
}

/** The three mark tools as small icon buttons, meant to sit in the transport row. */
export function MarkToolbar({ marks, disabled }: { marks: MarkState; disabled: boolean }) {
  return (
    <div className="mark-toolbar" role="toolbar" aria-label="Preview tools">
      {(Object.keys(ICONS) as Tool[]).map((t) => (
        <button
          key={t}
          className={`tool ${marks.tool === t ? "on" : ""}`}
          onClick={() => marks.setTool(t)}
          disabled={disabled}
          aria-pressed={marks.tool === t}
          aria-label={TOOL_HELP[t]}
          title={TOOL_HELP[t]}
        >
          {ICONS[t]}
        </button>
      ))}
    </div>
  );
}

// ── the layer over the preview frame ─────────────────────────────────────────────────────

interface Draft {
  x: number;
  y: number;
  target?: Target;
}

export function MarkLayer({
  project,
  player,
  scale,
  dims,
  picker,
  marks,
  draw,
  pos,
}: {
  project: Project;
  player: Player;
  scale: number;
  dims: Dims;
  picker: Picker;
  marks: MarkState;
  draw: Draw;
  pos: ElementPosition;
}) {
  const layer = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const hoverAt = useRef<[number, number] | null>(null);
  const hoverFrame = useRef(0);
  const drawing = useRef(false);
  const dragRef = useRef<{
    startX: number;
    startY: number;
    clientX: number;
    clientY: number;
    active: boolean;
    lastDx: number;
    lastDy: number;
  } | null>(null);
  const dragMoveFrame = useRef(0);
  const suppressClick = useRef(false);
  const [dragging, setDragging] = useState(false);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [draftText, setDraftText] = useState("");
  const [openPin, setOpenPin] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const at = (e: React.PointerEvent | React.MouseEvent): [number, number] => {
    const r = layer.current?.getBoundingClientRect();
    return r ? [(e.clientX - r.left) / scale, (e.clientY - r.top) / scale] : [0, 0];
  };

  // The strokes, redrawn whenever they change.
  useEffect(() => {
    const el = canvas.current;
    const ctx = el?.getContext("2d");
    if (!el || !ctx) return;
    ctx.clearRect(0, 0, el.width, el.height);
    paint(ctx, draw.strokes, 1);
  }, [draw.strokes]);

  // Leaving a tool drops half-finished work of that tool.
  useEffect(() => {
    setDraft(null);
    setDraftText("");
    dragRef.current = null;
    setDragging(false);
    picker.leave();
  }, [marks.tool, picker]);

  // Clearing the selection (the chip's ✕) removes the box in the page; a reloaded page gets it back.
  useEffect(() => {
    if (!marks.selection) picker.clear();
    else if (picker.ready) picker.reselect(marks.selection.target.selector, marks.selection.target.hfId);
  }, [marks.selection, picker]);

  // Escape cancels an active drag and restores the element's previous position.
  useEffect(() => {
    if (!dragging) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      if (dragMoveFrame.current) {
        cancelAnimationFrame(dragMoveFrame.current);
        dragMoveFrame.current = 0;
      }
      picker.dragCancel();
      dragRef.current = null;
      setDragging(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [dragging, picker]);

  const onMove = (e: React.PointerEvent) => {
    const p = at(e);
    if (marks.tool === "select") {
      const d = dragRef.current;
      if (d) {
        if (!d.active) {
          if (Math.hypot(e.clientX - d.clientX, e.clientY - d.clientY) < 4) return;
          d.active = true;
          setDragging(true);
          picker.dragStart(d.startX, d.startY, true, (res) => {
            if (res && !res.ok && dragRef.current?.active) {
              dragRef.current = null;
              setDragging(false);
              if (res.reason) pos.setErrorMessage(res.reason);
            }
          });
        }
        let dx = p[0] - d.startX;
        let dy = p[1] - d.startY;
        if (e.shiftKey) {
          if (Math.abs(dx) >= Math.abs(dy)) dy = 0;
          else dx = 0;
        }
        d.lastDx = Math.round(dx);
        d.lastDy = Math.round(dy);
        if (dragMoveFrame.current === 0) {
          dragMoveFrame.current = requestAnimationFrame(() => {
            dragMoveFrame.current = 0;
            if (dragRef.current?.active) picker.dragMove(dragRef.current.lastDx, dragRef.current.lastDy);
          });
        }
        return;
      }
      hoverAt.current = p;
      if (hoverFrame.current === 0) {
        hoverFrame.current = requestAnimationFrame(() => {
          hoverFrame.current = 0;
          const h = hoverAt.current;
          if (h && !dragRef.current?.active) picker.hover(h[0], h[1]);
        });
      }
    } else if (marks.tool === "draw" && drawing.current) {
      draw.extend(p[0], p[1]);
    }
  };

  const onDown = (e: React.PointerEvent) => {
    if (marks.tool === "select") {
      if (e.button !== 0 || !picker.ready) return;
      e.currentTarget.setPointerCapture(e.pointerId);
      const [x, y] = at(e);
      dragRef.current = { startX: x, startY: y, clientX: e.clientX, clientY: e.clientY, active: false, lastDx: 0, lastDy: 0 };
      return;
    }
    if (marks.tool !== "draw" || draw.busy) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    drawing.current = true;
    const [x, y] = at(e);
    draw.begin(x, y);
  };

  const endDrag = (cancel: boolean) => {
    const d = dragRef.current;
    dragRef.current = null;
    if (dragMoveFrame.current) {
      cancelAnimationFrame(dragMoveFrame.current);
      dragMoveFrame.current = 0;
    }
    if (!d?.active) return;
    suppressClick.current = true;
    setDragging(false);
    if (cancel) {
      picker.dragCancel();
      return;
    }
    picker.dragMove(d.lastDx, d.lastDy);
    picker.dragEnd((res) => {
      if (res?.moved && res.target) void pos.commitMove(res.target, res.before, res.after);
    });
  };

  const onClick = (e: React.MouseEvent) => {
    if (suppressClick.current) {
      suppressClick.current = false;
      return;
    }
    const [x, y] = at(e);
    if (marks.tool === "select") {
      picker.select(x, y, (target) => marks.setSelection(target ? { target, time: player.time } : null));
    } else if (marks.tool === "comment") {
      setOpenPin(null);
      setDraft({ x, y });
      setDraftText("");
      // The element under the pin is attached when the page answers; the comment does not wait for it.
      picker.describe([[x, y]], (targets) => setDraft((cur) => (cur && cur.x === x && cur.y === y ? { ...cur, target: targets[0] } : cur)));
    }
  };

  async function saveDraft() {
    if (!draft || draftText.trim().length === 0) return;
    setError(null);
    try {
      await api.addComment(project.id, { time: player.time, x: draft.x, y: draft.y, text: draftText.trim(), target: draft.target });
      setDraft(null);
      setDraftText("");
      await marks.reloadComments();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function removePin(id: string) {
    await api.deleteComment(project.id, id);
    setOpenPin(null);
    await marks.reloadComments();
  }

  const shown = marks.comments.filter((c) => marks.tool === "comment" || Math.abs(c.time - player.time) <= 1.5);
  const cursor = dragging ? "grabbing" : marks.tool === "select" ? "grab" : marks.tool === "draw" ? "crosshair" : "copy";

  return (
    <div
      ref={layer}
      className={`mark-layer tool-${marks.tool}`}
      style={{ cursor }}
      onPointerMove={onMove}
      onPointerLeave={() => marks.tool === "select" && !dragRef.current?.active && picker.leave()}
      onPointerDown={onDown}
      onPointerUp={() => {
        drawing.current = false;
        endDrag(false);
      }}
      onPointerCancel={() => {
        drawing.current = false;
        endDrag(true);
      }}
      onClick={onClick}
    >
      <canvas ref={canvas} width={dims.w} height={dims.h} className="draw-canvas" />
      {shown.map((c) => (
        <div key={c.id} className="pin-wrap" style={{ left: c.x * scale, top: c.y * scale }} onClick={(e) => e.stopPropagation()}>
          <button className={`pin ${c.status}`} onClick={() => setOpenPin(openPin === c.id ? null : c.id)} aria-label={`Comment: ${c.text}`}>
            {marks.comments.indexOf(c) + 1}
          </button>
          {openPin === c.id && (
            <div className="pin-card">
              <p>{c.text}</p>
              <small>{c.target?.selector ?? "free spot"} · {c.time.toFixed(1)} s{c.status === "sent" ? " · sent" : ""}</small>
              <button className="link" onClick={() => void removePin(c.id)}>Delete</button>
            </div>
          )}
        </div>
      ))}
      {draft && (
        <div className="pin-wrap" style={{ left: draft.x * scale, top: draft.y * scale }} onClick={(e) => e.stopPropagation()}>
          <span className="pin new">+</span>
          <form
            className="pin-card edit"
            onSubmit={(e) => {
              e.preventDefault();
              void saveDraft();
            }}
          >
            <textarea
              autoFocus
              rows={3}
              value={draftText}
              onChange={(e) => setDraftText(e.target.value)}
              placeholder={draft.target ? `Comment on ${draft.target.selector}` : "What should change here?"}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void saveDraft();
                } else if (e.key === "Escape") setDraft(null);
              }}
            />
            {error && <small className="draw-error">{error}</small>}
            <div className="row">
              <button type="submit" className="primary" disabled={draftText.trim().length === 0}>Add comment</button>
              <button type="button" onClick={() => setDraft(null)}>Cancel</button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
