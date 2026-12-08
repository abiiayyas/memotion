import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { usePrefs } from "../prefs";
import { api } from "../api";
import { ago, avatarHue, nameFromPrompt } from "../projectName";
import type { AgentBackend, AgentsInfo, BrandKit, FileVariables, Format, Orientation, Picks, Project, TemplateInfo, VariableFill, VariableValue } from "../types";
import { placeholders, suggestionLang, suggestionsFor } from "../suggestions";
import { FillField, TemplateThumb } from "./TemplateFill";
import { LookPicker } from "./LookPicker";
import { useSkills } from "../skills";
import { Icon } from "./Icons";

const inTauri = "__TAURI_INTERNALS__" in window;
const MEDIA_EXT = ["png", "jpg", "jpeg", "webp", "gif", "svg", "mp4", "mov", "webm", "m4v", "mp3", "wav", "m4a", "aac", "ogg", "flac", "ttf", "otf", "woff", "woff2"];
const MAX_FILES = 50;

const base = (path: string): string => path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;

export function ProjectAvatar({ project, size = 28 }: { project: Pick<Project, "id" | "name">; size?: number }) {
  return (
    <span className="avatar" style={{ width: size, height: size, fontSize: size * 0.46, background: `hsl(${avatarHue(project.id)} 62% 46%)` }} aria-hidden="true">
      {project.name.trim().charAt(0).toUpperCase() || "?"}
    </span>
  );
}

const HOME_TERMINAL_KEY = "memotion.home.terminal";

function savedUseTerminal(): boolean {
  try {
    return localStorage.getItem(HOME_TERMINAL_KEY) === "1";
  } catch {
    return false;
  }
}

export interface HomeProps {
  projects: Project[];
  hasProvider: boolean;
  /** Who writes the video, as last read from the app (Settings can change it). */
  backend: AgentBackend;
  openSettings: () => void;
  onBackendChanged: () => void;
  onOpen: (id: string) => void;
  onShowAll: () => void;
  /** The project exists and its marks are set; open it in Chat or Terminal mode. */
  onStarted: (project: Project, prompt: string, mode: "chat" | "terminal") => void;
}

export function Home({ projects, hasProvider, backend: appBackend, openSettings, onBackendChanged, onOpen, onShowAll, onStarted }: HomeProps) {
  const [text, setText] = useState("");
  const [pending, setPending] = useState<string[]>([]);
  const [orientation, setOrientation] = useState<Orientation>("landscape");
  const [fps, setFps] = useState<30 | 60>(30);
  // The defaults from Settings, once they have arrived and whenever they change. A template or format still decides after that.
  const { prefs } = usePrefs();
  const defaultShape = prefs?.newVideoOrientation;
  const defaultFps = prefs?.newVideoFps;
  useEffect(() => {
    if (defaultShape) setOrientation(defaultShape);
    if (defaultFps) setFps(defaultFps);
  }, [defaultShape, defaultFps]);
  const [formatId, setFormatId] = useState("");
  const [picks, setPicks] = useState<Picks>({});
  const [kitId, setKitId] = useState("");
  const [templateId, setTemplateId] = useState("");
  const [files, setFiles] = useState<string[]>([]);
  const [adding, setAdding] = useState(false);
  const [pathDraft, setPathDraft] = useState("");
  const [caret, setCaret] = useState(0);

  const [formats, setFormats] = useState<Format[]>([]);
  const [kits, setKits] = useState<BrandKit[]>([]);
  const skills = useSkills();
  const [skillId, setSkillId] = useState("");
  const [templates, setTemplates] = useState<TemplateInfo[]>([]);
  const [agents, setAgents] = useState<AgentsInfo | null>(null);
  const [tplVars, setTplVars] = useState<FileVariables[]>([]);
  const [fills, setFills] = useState<Record<string, VariableValue>>({});
  const [showFills, setShowFills] = useState(false);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [paramsOpen, setParamsOpen] = useState(false);
  const [collectionTab, setCollectionTab] = useState<"recent" | "templates">("recent");
  const [useTerminal, setUseTerminal] = useState(savedUseTerminal);
  const area = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    void api.formats().then(setFormats, () => setFormats([]));
    void api.brandKits().then(setKits, () => setKits([]));
    void api.templates().then(setTemplates, () => setTemplates([]));
    void api.agents().then(setAgents, () => setAgents(null));
    area.current?.focus();
  }, []);

  useEffect(() => setAgents((cur) => (cur ? { ...cur, backend: appBackend } : cur)), [appBackend]);

  const template = templates.find((t) => t.id === templateId);

  // A template fixes the shape of the video; its variables become fields.
  useEffect(() => {
    setFills({});
    setShowFills(false);
    if (!templateId) return setTplVars([]);
    void api.templateVariables(templateId).then(
      (groups) => {
        setTplVars(groups);
        const initial: Record<string, VariableValue> = {};
        for (const g of groups) for (const v of g.variables) initial[`${g.file}\u0000${v.id}`] = v.default;
        setFills(initial);
      },
      () => setTplVars([]),
    );
  }, [templateId]);
  useEffect(() => {
    if (template) {
      setOrientation(template.orientation);
      setFps(template.fps);
    }
  }, [template]);

  const addFiles = useCallback((paths: string[]) => {
    setFiles((cur) => {
      const next = [...cur];
      for (const p of paths) if (!next.includes(p) && next.length < MAX_FILES) next.push(p);
      return next;
    });
  }, []);

  // Files dropped on the window arrive as absolute paths via Tauri.
  useEffect(() => {
    if (!inTauri) return;
    let off: (() => void) | undefined;
    void getCurrentWebview()
      .onDragDropEvent((e) => {
        if (e.payload.type === "drop") addFiles(e.payload.paths);
      })
      .then((u) => (off = u));
    return () => off?.();
  }, [addFiles]);

  async function chooseFiles() {
    const picked = await open({ multiple: true, filters: [{ name: "Media", extensions: MEDIA_EXT }] });
    if (Array.isArray(picked)) addFiles(picked);
    else if (typeof picked === "string") addFiles([picked]);
  }

  // "@name" mentions: offered only for files already attached.
  const mention = useMemo(() => {
    const m = /(^|\s)@([^\s@]*)$/.exec(text.slice(0, caret));
    return m ? { query: (m[2] ?? "").toLowerCase(), start: caret - (m[2] ?? "").length - 1 } : null;
  }, [text, caret]);
  const mentionItems = mention ? files.filter((f) => base(f).toLowerCase().includes(mention.query)) : [];

  function insertMention(file: string) {
    if (!mention) return;
    const name = base(file);
    const next = `${text.slice(0, mention.start)}@${name} ${text.slice(caret)}`;
    setText(next);
    const at = mention.start + name.length + 2;
    requestAnimationFrame(() => {
      area.current?.focus();
      area.current?.setSelectionRange(at, at);
      setCaret(at);
    });
  }

  const lang = suggestionLang(prefs?.replyLanguage, navigator.language);
  const suggestions = useMemo(
    () => (text.trim() === "" && !busy && !template ? suggestionsFor({ lang, orientation, formatId, hasSkill: skillId !== "", firstMedia: files[0] ? base(files[0]) : undefined }) : []),
    [text, busy, template, lang, orientation, formatId, skillId, files],
  );

  /** Put a suggestion in the box and select its first blank, so typing replaces it. */
  function fillSuggestion(suggestion: string) {
    const blanks = placeholders(suggestion);
    setText(suggestion);
    setPending(blanks);
    setError(null);
    const first = blanks[0] ? suggestion.indexOf(blanks[0]) : -1;
    requestAnimationFrame(() => {
      area.current?.focus();
      const [from, to] = first >= 0 ? [first, first + (blanks[0]?.length ?? 0)] : [suggestion.length, suggestion.length];
      area.current?.setSelectionRange(from, to);
      setCaret(from);
    });
  }

  async function changeBackend(value: string) {
    try {
      await api.setAgentBackend(value as AgentBackend);
      setAgents((cur) => (cur ? { ...cur, backend: value as AgentBackend } : cur));
      onBackendChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  function pickWriter(value: string) {
    const nextTerminal = value === "terminal";
    setUseTerminal(nextTerminal);
    try {
      localStorage.setItem(HOME_TERMINAL_KEY, nextTerminal ? "1" : "0");
    } catch {
      // not remembered
    }
    if (!nextTerminal) void changeBackend(value);
  }

  const backend = agents?.backend ?? "api";
  const canSend = !busy && (useTerminal || (text.trim().length > 0 && hasProvider));

  async function send() {
    if (!canSend) return;
    // A suggestion's [brackets] are blanks for the user; sending them as they are would give the director nonsense.
    const blank = text.trim() ? pending.find((p) => text.includes(p)) : undefined;
    if (blank) {
      setError(lang === "id" ? `Ganti ${blank} dengan isi Anda sendiri sebelum mengirim.` : `Replace ${blank} with your own details before sending.`);
      const at = text.indexOf(blank);
      area.current?.focus();
      area.current?.setSelectionRange(at, at + blank.length);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const title = nameFromPrompt(text, template?.name);
      let project: Project;
      if (template) {
        const changed: VariableFill[] = [];
        for (const g of tplVars) {
          for (const v of g.variables) {
            const value = fills[`${g.file}\u0000${v.id}`];
            if (value !== undefined && value !== v.default) changed.push({ file: g.file, id: v.id, value });
          }
        }
        project = await api.createFromTemplate(template.id, title, changed);
      } else {
        project = await api.createProject(title, orientation, fps);
      }
      if (formatId) await api.setFormat(project.id, formatId);
      if (Object.keys(picks).length > 0) await api.setPicks(project.id, picks);
      if (kitId) await api.applyBrand(project.id, kitId);
      if (skillId) await api.setSkill(project.id, skillId);

      let prompt = text.trim();
      if (files.length > 0) {
        const res = await api.importMedia(project.id, files);
        // The director sees real project paths, not the names the user typed after "@".
        for (const m of res.imported) {
          const name = base(m.path);
          const original = files.find((f) => base(f) === name);
          if (original) prompt = prompt.replaceAll(`@${base(original)}`, m.path);
        }
        if (res.imported.length > 0) prompt += `${prompt ? "\n\n" : ""}Media I attached: ${res.imported.map((m) => m.path).join(", ")}`;
        if (res.failed.length > 0) prompt += `${prompt ? "\n\n" : ""}(Could not import: ${res.failed.map((f) => `${base(f.path)} (${f.error})`).join("; ")})`;
      }
      onStarted(
        { ...project, formatId: formatId || undefined, brandKitId: kitId || undefined, skillId: skillId || undefined, picks: Object.keys(picks).length > 0 ? picks : undefined },
        prompt,
        useTerminal ? "terminal" : "chat",
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }

  const recent = projects.slice(0, 3);
  const providerName = "AI provider";
  const activeParamsCount =
    (fps === 60 ? 1 : 0) +
    (formatId !== "" ? 1 : 0) +
    (kitId !== "" ? 1 : 0) +
    (templateId !== "" ? 1 : 0) +
    (skillId !== "" ? 1 : 0);
  const activeAgentLabel =
    backend === "api"
      ? "API PROVIDER"
      : (agents?.clis.find((c) => c.id === backend)?.label ?? backend).toUpperCase();

  return (
    <main className="swiss-home">
      <div className="swiss-home-inner">
        <div className="swiss-hero-row">
          <div className="swiss-head-block">
            <div className="swiss-eyebrow">HTML / GSAP MOTION ENGINE</div>
            <h1 className="swiss-title">NEW PRODUCTION BRIEF.</h1>
          </div>
          <button
            type="button"
            className="swiss-agent-status"
            onClick={openSettings}
            title="Configure AI provider or coding agent"
          >
            <span className={`status-sq ${useTerminal || hasProvider ? "ok" : "bad"}`} aria-hidden="true" />
            <span>{useTerminal ? "TERMINAL (CLI) READY" : hasProvider ? `${activeAgentLabel} READY` : "CONNECT AI PROVIDER"}</span>
          </button>
        </div>

        <form
          className="brief-box"
          onSubmit={(e) => {
            e.preventDefault();
            void send();
          }}
        >
          <div className="brief-input-wrap">
            <textarea
              ref={area}
              rows={4}
              value={text}
              onChange={(e) => {
                setText(e.target.value);
                if (e.target.value === "") setPending([]);
                setCaret(e.target.selectionStart);
              }}
              onSelect={(e) => setCaret(e.currentTarget.selectionStart)}
              onKeyDown={(e) => {
                if (mention && mentionItems.length > 0 && (e.key === "Enter" || e.key === "Tab")) {
                  e.preventDefault();
                  insertMention(mentionItems[0] ?? "");
                } else if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void send();
                }
              }}
              placeholder="Describe the motion sequence, pacing, and key message. Type @ to mention media."
              disabled={busy}
              aria-label="Describe your video"
            />
            {mention && (
              <div className="mention-menu" role="listbox">
                {mentionItems.length === 0 ? (
                  <div className="muted">{files.length === 0 ? "No media yet. Use + Media first." : "No attached file matches."}</div>
                ) : (
                  mentionItems.map((f) => (
                    <button type="button" key={f} role="option" aria-selected="false" onMouseDown={(e) => { e.preventDefault(); insertMention(f); }}>
                      {base(f)}
                    </button>
                  ))
                )}
              </div>
            )}
            {files.length > 0 && (
              <div className="file-chips">
                {files.map((f) => (
                  <span key={f} className="file-chip" title={f}>
                    <span>{base(f)}</span>
                    <button type="button" onClick={() => setFiles((cur) => cur.filter((x) => x !== f))} aria-label={`Remove ${base(f)}`} disabled={busy}>✕</button>
                  </span>
                ))}
              </div>
            )}
          </div>

          <div className="brief-bar">
            <button type="button" className={`pill ${adding ? "pill-active" : ""}`} onClick={() => setAdding((a) => !a)} disabled={busy} aria-expanded={adding}>
              <Icon name="plus" size={14} /> Media{files.length > 0 ? ` (${files.length})` : ""}
            </button>

            <div className="spec-seg" role="radiogroup" aria-label="Video shape">
              {(["landscape", "portrait"] as const).map((o) => (
                <button
                  type="button"
                  key={o}
                  role="radio"
                  aria-checked={orientation === o}
                  className={orientation === o ? "on" : ""}
                  onClick={() => setOrientation(o)}
                  disabled={busy || template !== undefined}
                  title={template ? "Set by the template" : undefined}
                >
                  {o === "landscape" ? "16:9" : "9:16"}
                </button>
              ))}
            </div>

            <LookPicker picks={picks} onChange={setPicks} disabled={busy} />

            <button
              type="button"
              className={`pill ${paramsOpen || activeParamsCount > 0 ? "pill-active" : ""}`}
              onClick={() => setParamsOpen((o) => !o)}
              disabled={busy}
              aria-expanded={paramsOpen}
            >
              <Icon name="sliders" size={14} /> Parameters{activeParamsCount > 0 ? ` · ${activeParamsCount}` : ""}
            </button>

            <div className="brief-submit">
              <select
                className="brief-director-select"
                aria-label="Who writes the video"
                value={useTerminal ? "terminal" : backend}
                onChange={(e) => pickWriter(e.target.value)}
                disabled={busy || agents === null}
                title="Who writes the video"
              >
                <option value="api">{providerName}</option>
                {agents?.clis.filter((c) => c.found).map((c) => <option key={c.id} value={c.id}>{c.label}</option>)}
                <option value="terminal">Terminal (CLI)</option>
              </select>
              <button type="submit" className="brief-cta" disabled={!canSend} aria-label="Start the video">
                <span>{useTerminal ? (busy ? "CREATING…" : "OPEN TERMINAL") : busy ? "CREATING…" : "GENERATE"}</span>
                <span aria-hidden="true">→</span>
              </button>
            </div>
          </div>

          {paramsOpen && (
            <div className="brief-params-drawer">
              <label className="spec-cell">
                <span className="spec-label">Frame Rate</span>
                <select aria-label="Frame rate" value={String(fps)} onChange={(e) => setFps(e.target.value === "60" ? 60 : 30)} disabled={busy || template !== undefined}>
                  <option value="30">30 FPS</option>
                  <option value="60">60 FPS</option>
                </select>
              </label>

              <label className="spec-cell">
                <span className="spec-label">Structure</span>
                <select
                  aria-label="Structure"
                  value={formatId}
                  onChange={(e) => {
                    const v = e.target.value;
                    setFormatId(v);
                    const f = formats.find((x) => x.id === v);
                    if (f?.orientation && !template) setOrientation(f.orientation);
                  }}
                  disabled={busy}
                  title="How the director structures the video"
                >
                  <option value="">Free-form</option>
                  {formats.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
                </select>
              </label>

              <label className="spec-cell">
                <span className="spec-label">Brand Kit</span>
                <select aria-label="Brand kit" value={kitId} onChange={(e) => setKitId(e.target.value)} disabled={busy}>
                  <option value="">No brand kit</option>
                  {kits.map((k) => <option key={k.id} value={k.id}>{k.name}</option>)}
                </select>
              </label>

              <label className="spec-cell">
                <span className="spec-label">Template</span>
                <select aria-label="Template" value={templateId} onChange={(e) => setTemplateId(e.target.value)} disabled={busy}>
                  <option value="">No template</option>
                  {templates.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
                </select>
              </label>

              {skills.length > 0 && (
                <label className="spec-cell">
                  <span className="spec-label">Skill</span>
                  <select aria-label="Skill" value={skillId} onChange={(e) => setSkillId(e.target.value)} disabled={busy} title="A skill the director reads before designing. Install skills in Settings.">
                    <option value="">No skill</option>
                    {skills.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                  </select>
                </label>
              )}
            </div>
          )}

          {adding && (
            <div className="add-pop">
              <div className="row" style={{ alignItems: "center", flexWrap: "nowrap" }}>
                <input value={pathDraft} onChange={(e) => setPathDraft(e.target.value)} placeholder="/path/to/image-video-or-audio" aria-label="Path of a media file" spellCheck={false}
                  onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); if (pathDraft.trim()) { addFiles([pathDraft.trim()]); setPathDraft(""); } } }} />
                <button type="button" onClick={() => { if (pathDraft.trim()) { addFiles([pathDraft.trim()]); setPathDraft(""); } }} disabled={!pathDraft.trim()}>Add</button>
                {inTauri && <button type="button" onClick={() => void chooseFiles()}>Choose files…</button>}
              </div>
              <small className="muted">Images, video, audio and fonts. They are copied into the new project when you start.{inTauri ? " You can also drop files on the window." : ""}</small>
            </div>
          )}
        </form>

        {suggestions.length > 0 && (
          <div className="suggestions" role="group" aria-label="Ideas for your prompt">
            <span className="muted mono">{lang === "id" ? "IDE CEPAT:" : "TRY:"}</span>
            {suggestions.map((s) => (
              <button type="button" key={s.label} className="suggest-chip" title={s.text} onClick={() => fillSuggestion(s.text)}>
                + {s.label}
              </button>
            ))}
          </div>
        )}

        {template && (
          <section className="tpl-card">
            {template.hasThumb && <TemplateThumb id={template.id} className="tpl-thumb small" />}
            <div style={{ flex: 1, minWidth: 0 }}>
              <strong>{template.name}</strong>
              {template.description && <div className="muted">{template.description}</div>}
              {tplVars.length > 0 && (
                <button type="button" className="link" onClick={() => setShowFills((s) => !s)}>{showFills ? "Hide" : "Customize"} template fields</button>
              )}
              {showFills && (
                <div className="fill-grid">
                  {tplVars.flatMap((g) => g.variables.map((v) => (
                    <label key={`${g.file}${v.id}`} className="field">
                      {v.label ?? v.id}
                      <FillField v={v} value={fills[`${g.file}\u0000${v.id}`] ?? v.default} onChange={(value) => setFills((f) => ({ ...f, [`${g.file}\u0000${v.id}`]: value }))} />
                    </label>
                  )))}
                </div>
              )}
            </div>
          </section>
        )}

        {error && <div className="notice error home-note">{error}</div>}
        {!useTerminal && !hasProvider && (
          <div className="notice warn home-note">
            {backend === "api" ? "No AI provider is connected yet." : "The chosen coding agent is not available."}{" "}
            <button type="button" className="link" onClick={openSettings}>Choose who writes the video</button>
          </div>
        )}

        <section className="swiss-collection" aria-label="Compositions and templates">
          <div className="swiss-tabs-bar">
            <div className="swiss-tabs" role="tablist" aria-label="Home collections">
              <button
                type="button"
                role="tab"
                aria-selected={collectionTab === "recent"}
                className={collectionTab === "recent" ? "on" : ""}
                onClick={() => setCollectionTab("recent")}
              >
                RECENT COMPOSITIONS ({String(projects.length).padStart(2, "0")})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={collectionTab === "templates"}
                className={collectionTab === "templates" ? "on" : ""}
                onClick={() => setCollectionTab("templates")}
              >
                TEMPLATES ({String(templates.length).padStart(2, "0")})
              </button>
            </div>
            {collectionTab === "recent" && projects.length > recent.length && (
              <button type="button" className="link mono" onClick={onShowAll}>
                ALL PROJECTS ({projects.length}) →
              </button>
            )}
          </div>

          {collectionTab === "recent" ? (
            recent.length === 0 ? (
              <div className="swiss-empty-card">
                <strong>No compositions yet</strong>
                <span className="muted">Describe a video above or pick a quick idea to create your first motion composition.</span>
              </div>
            ) : (
              <div className="poster-grid">
                {recent.map((p, idx) => (
                  <button type="button" key={p.id} className="poster-card" onClick={() => onOpen(p.id)}>
                    <div className={`poster-frame tone-${idx % 4}`} style={{ "--poster-hue": String(avatarHue(p.id)) } as React.CSSProperties}>
                      <span className="poster-kicker mono">{String(idx + 1).padStart(2, "0")} / {p.orientation === "portrait" ? "9:16" : "16:9"}</span>
                      <strong className="poster-headline">{p.name}</strong>
                      <span className="poster-badge mono">{p.fps} FPS</span>
                    </div>
                    <div className="poster-foot">
                      <strong>{p.name}</strong>
                      <small className="mono">{p.orientation === "portrait" ? "9:16" : "16:9"} · {p.fps} FPS · {ago(p.updatedAt)}</small>
                    </div>
                  </button>
                ))}
              </div>
            )
          ) : templates.length === 0 ? (
            <div className="swiss-empty-card">
              <strong>No saved templates yet</strong>
              <span className="muted">Open Archive and save any project as a template to reuse its design.</span>
            </div>
          ) : (
            <div className="poster-grid">
              {templates.map((t, idx) => (
                <button
                  type="button"
                  key={t.id}
                  className={`poster-card ${templateId === t.id ? "on" : ""}`}
                  onClick={() => setTemplateId((cur) => (cur === t.id ? "" : t.id))}
                >
                  {t.hasThumb ? (
                    <div className="poster-frame thumb">
                      <TemplateThumb id={t.id} className="poster-thumb-img" />
                    </div>
                  ) : (
                    <div className={`poster-frame tone-${(idx + 2) % 4}`}>
                      <span className="poster-kicker mono">TEMPLATE · {String(idx + 1).padStart(2, "0")}</span>
                      <strong className="poster-headline">{t.name}</strong>
                      <span className="poster-badge mono">{t.orientation === "portrait" ? "9:16" : "16:9"}</span>
                    </div>
                  )}
                  <div className="poster-foot">
                    <strong>{t.name}</strong>
                    <small className="mono">{t.orientation === "portrait" ? "9:16" : "16:9"} · {t.fps} FPS</small>
                  </div>
                </button>
              ))}
            </div>
          )}
        </section>
      </div>
    </main>
  );
}
