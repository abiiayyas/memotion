import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal, type ITheme } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { api } from "../api";
import type { MarkState } from "../marks";
import type { ChatContext, Project } from "../types";

const inTauri = "__TAURI_INTERNALS__" in window;

const DARK_THEME: ITheme = {
  background: "#09090b",
  foreground: "#fafafa",
  cursor: "#ff4814",
  cursorAccent: "#09090b",
  selectionBackground: "rgba(255, 72, 20, 0.28)",
  black: "#18181d",
  red: "#ef4444",
  green: "#22c55e",
  yellow: "#eab308",
  blue: "#3b82f6",
  magenta: "#c084fc",
  cyan: "#22d3ee",
  white: "#e4e4e7",
  brightBlack: "#52525b",
  brightRed: "#f87171",
  brightGreen: "#4ade80",
  brightYellow: "#facc15",
  brightBlue: "#60a5fa",
  brightMagenta: "#d8b4fe",
  brightCyan: "#67e8f9",
  brightWhite: "#ffffff",
};

const LIGHT_THEME: ITheme = {
  background: "#ffffff",
  foreground: "#09090b",
  cursor: "#ff4814",
  cursorAccent: "#ffffff",
  selectionBackground: "rgba(255, 72, 20, 0.2)",
  black: "#09090b",
  red: "#dc2626",
  green: "#16a34a",
  yellow: "#ca8a04",
  blue: "#2563eb",
  magenta: "#9333ea",
  cyan: "#0891b2",
  white: "#f4f4f5",
  brightBlack: "#52525b",
  brightRed: "#ef4444",
  brightGreen: "#22c55e",
  brightYellow: "#eab308",
  brightBlue: "#3b82f6",
  brightMagenta: "#a855f7",
  brightCyan: "#06b6d4",
  brightWhite: "#fafafa",
};

function currentTermTheme(): ITheme {
  return document.documentElement.dataset.theme === "light" ? LIGHT_THEME : DARK_THEME;
}

function decodeBase64(b64: string): Uint8Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

export function TerminalPanel({
  project,
  visible,
  marks,
  initialBrief,
  onBriefUsed,
}: {
  project: Project;
  visible: boolean;
  marks: MarkState;
  initialBrief?: string | null;
  onBriefUsed?: () => void;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const sessionId = `term-${project.id}`;
  const cwdRef = useRef<string | null>(null);
  const spawnedRef = useRef(false);
  const lastSizeRef = useRef<{ cols: number; rows: number } | null>(null);
  const initialBriefRef = useRef(initialBrief);
  initialBriefRef.current = initialBrief;

  const [cwd, setCwd] = useState<string | null>(null);
  const [status, setStatus] = useState<"starting" | "ready" | "exited" | "error">("starting");
  const [error, setError] = useState<string | null>(null);
  const [synced, setSynced] = useState(false);
  const [sendingMarks, setSendingMarks] = useState(false);

  const openComments = marks.comments.filter((c) => c.status === "open");
  const hasMarks =
    marks.selection !== null ||
    marks.drawing !== null ||
    (marks.includeComments && openComments.length > 0);

  const fitAndResize = useCallback(() => {
    const term = termRef.current;
    const fit = fitRef.current;
    const el = hostRef.current;
    if (!term || !fit || !el || el.clientWidth === 0 || el.clientHeight === 0) return;
    fit.fit();
    if (inTauri && spawnedRef.current) {
      const prev = lastSizeRef.current;
      if (prev && prev.cols === term.cols && prev.rows === term.rows) return;
      lastSizeRef.current = { cols: term.cols, rows: term.rows };
      void invoke("pty_resize", { id: sessionId, cols: term.cols, rows: term.rows }).catch(() => undefined);
    }
  }, [sessionId]);

  const spawnShell = useCallback(async () => {
    setStatus("starting");
    setError(null);
    spawnedRef.current = false;
    lastSizeRef.current = null;
    try {
      const prep = await api.prepareTerminal(project.id, initialBriefRef.current ?? undefined);
      cwdRef.current = prep.cwd;
      setCwd(prep.cwd);
      if (!inTauri) {
        setStatus("ready");
        return;
      }
      const term = termRef.current;
      const fit = fitRef.current;
      if (term && fit && hostRef.current && hostRef.current.clientWidth > 0) {
        fit.fit();
      }
      const cols = Math.max(20, term?.cols ?? 80);
      const rows = Math.max(8, term?.rows ?? 24);
      await invoke("pty_spawn", { id: sessionId, cwd: prep.cwd, cols, rows });
      lastSizeRef.current = { cols, rows };
      spawnedRef.current = true;
      setStatus("ready");
      term?.focus();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setStatus("error");
    }
  }, [project.id, sessionId]);

  useEffect(() => {
    if (!inTauri) {
      void spawnShell();
      return;
    }

    const term = new Terminal({
      fontFamily: '"IBM Plex Mono", ui-monospace, Menlo, monospace',
      fontSize: 12.5,
      lineHeight: 1.35,
      cursorBlink: true,
      theme: currentTermTheme(),
      scrollback: 5000,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    termRef.current = term;
    fitRef.current = fit;

    if (hostRef.current) {
      term.open(hostRef.current);
      if (hostRef.current.clientWidth > 0) fit.fit();
    }

    let cancelled = false;
    let unlistenData: (() => void) | undefined;
    let unlistenExit: (() => void) | undefined;

    const dataSub = term.onData((data) => {
      if (spawnedRef.current) {
        void invoke("pty_write", { id: sessionId, data }).catch(() => undefined);
      }
    });

    void listen<{ id: string; data: string }>("pty-data", (e) => {
      if (e.payload.id === sessionId && e.payload.data.length > 0) {
        term.write(decodeBase64(e.payload.data));
      }
    }).then((fn) => {
      if (cancelled) fn();
      else unlistenData = fn;
    });

    void listen<{ id: string }>("pty-exit", (e) => {
      if (e.payload.id === sessionId) {
        spawnedRef.current = false;
        setStatus("exited");
        term.writeln("\r\n\x1b[90m[Shell exited. Click Restart to open a new session.]\x1b[0m");
      }
    }).then((fn) => {
      if (cancelled) fn();
      else unlistenExit = fn;
    });

    const themeObs = new MutationObserver(() => {
      term.options.theme = currentTermTheme();
    });
    themeObs.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });

    let resizeRaf: number | null = null;
    const ro = new ResizeObserver(() => {
      if (resizeRaf !== null) return;
      resizeRaf = requestAnimationFrame(() => {
        resizeRaf = null;
        fitAndResize();
      });
    });
    if (hostRef.current) ro.observe(hostRef.current);

    void spawnShell();

    return () => {
      cancelled = true;
      if (resizeRaf !== null) cancelAnimationFrame(resizeRaf);
      themeObs.disconnect();
      ro.disconnect();
      dataSub.dispose();
      unlistenData?.();
      unlistenExit?.();
      spawnedRef.current = false;
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
      void invoke("pty_kill", { id: sessionId }).catch(() => undefined);
    };
  }, [fitAndResize, sessionId, spawnShell]);

  useEffect(() => {
    if (!visible) return;
    const raf = requestAnimationFrame(() => {
      fitAndResize();
      termRef.current?.focus();
    });
    return () => cancelAnimationFrame(raf);
  }, [visible, fitAndResize]);

  async function syncContext() {
    try {
      await api.prepareTerminal(project.id, initialBriefRef.current ?? undefined);
      setSynced(true);
      setTimeout(() => setSynced(false), 1800);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function pasteBrief() {
    const text = initialBriefRef.current?.trim();
    if (!text || !inTauri || !spawnedRef.current) return;
    try {
      await invoke("pty_write", { id: sessionId, data: `${text}\n` });
      termRef.current?.focus();
      onBriefUsed?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function sendMarksToTerminal() {
    if (!hasMarks || sendingMarks) return;
    setSendingMarks(true);
    setError(null);
    try {
      const context: ChatContext = {
        ...(marks.selection ? { selection: marks.selection } : {}),
        ...(marks.drawing
          ? {
              drawing: {
                imagePath: marks.drawing.imagePath,
                note: marks.drawing.note,
                hits: marks.drawing.hits,
                time: marks.drawing.time,
              },
            }
          : {}),
        ...(marks.includeComments && openComments.length > 0
          ? { commentIds: openComments.map((c) => c.id) }
          : {}),
      };
      const res = await api.renderTerminalMarks(project.id, context);
      if (res.text && inTauri && spawnedRef.current) {
        await invoke("pty_write", { id: sessionId, data: `${res.text}\n` });
        termRef.current?.focus();
      }
      marks.setSelection(null);
      marks.setDrawing(null);
      if (context.commentIds?.length) void marks.reloadComments();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSendingMarks(false);
    }
  }

  async function restart() {
    if (inTauri) {
      await invoke("pty_kill", { id: sessionId }).catch(() => undefined);
    }
    termRef.current?.clear();
    await spawnShell();
  }

  return (
    <div className="term-panel">
      <div className="term-bar">
        <span className="term-badge mono" title={cwd ?? "Project directory"}>
          AGENTS.md · {status === "exited" ? "EXITED" : status === "error" ? "ERR" : "PTY"}
        </span>
        <div className="term-actions">
          {initialBrief && (
            <button
              type="button"
              className="term-marks-btn"
              onClick={() => void pasteBrief()}
              disabled={!inTauri || status !== "ready"}
              title="Paste your brief from Home into the terminal"
            >
              Paste brief
            </button>
          )}
          {hasMarks && (
            <button
              type="button"
              className="term-marks-btn"
              onClick={() => void sendMarksToTerminal()}
              disabled={sendingMarks || !inTauri || status !== "ready"}
              title="Paste marked elements, drawings, and pinned comments into the terminal"
            >
              {sendingMarks ? "Sending…" : "Send marks"}
            </button>
          )}
          <button
            type="button"
            className="term-btn"
            onClick={() => void syncContext()}
            title="Refresh AGENTS.md with latest media, Brand Kit, Look, and Format"
          >
            {synced ? "Synced" : "Sync AGENTS.md"}
          </button>
          <button
            type="button"
            className="term-btn"
            onClick={() => void restart()}
            title="Restart shell in project folder"
          >
            Restart
          </button>
        </div>
      </div>

      {error && <div className="notice error" style={{ margin: "6px 8px 0" }}>{error}</div>}

      {inTauri ? (
        <div
          ref={hostRef}
          className="term-body"
          onMouseDown={() => termRef.current?.focus()}
        />
      ) : (
        <div className="term-fallback">
          <strong>Desktop shell required</strong>
          <p className="muted">
            Embedded interactive terminal runs in the Tauri desktop app (<code>pnpm dev</code>) so you can launch any CLI coding agent (<code>claude</code>, <code>codex</code>, <code>agy</code>, <code>command-code</code>, etc.) directly inside this project.
          </p>
          {cwd && (
            <p className="mono" style={{ fontSize: 11, wordBreak: "break-all" }}>
              Project folder: {cwd}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
