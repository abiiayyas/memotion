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

export interface HomeProps {
  projects: Project[];
  hasProvider: boolean;
  /** Who writes the video, as last read from the app (Settings can change it). */
  backend: AgentBackend;
  openSettings: () => void;
  onBackendChanged: () => void;
  onOpen: (id: string) => void;
  onShowAll: () => void;
  /** The project exists and its marks are set; the prompt is sent to its director. */
  onStarted: (project: Project, prompt: string) => void;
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

  const backend = agents?.backend ?? "api";
  const canSend = text.trim().length > 0 && hasProvider && !busy;

  async function send() {
    if (!canSend) return;
    // A suggestion's [brackets] are blanks for the user; sending them as they are would give the director nonsense.
    const blank = pending.find((p) => text.includes(p));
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
        if (res.imported.length > 0) prompt += `\n\nMedia I attached: ${res.imported.map((m) => m.path).join(", ")}`;
        if (res.failed.length > 0) prompt += `\n\n(Could not import: ${res.failed.map((f) => `${base(f.path)} (${f.error})`).join("; ")})`;
      }
      onStarted({ ...project, formatId: formatId || undefined, brandKitId: kitId || undefined, skillId: skillId || undefined, picks: Object.keys(picks).length > 0 ? picks : undefined }, prompt);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }

  const recent = projects.slice(0, 6);
  const providerName = "AI provider";

  return (
    <main className="swiss-home">
      <section className="swiss-brief-col" aria-label="New production brief">
        <div className="swiss-head-block">
          <div className="swiss-eyebrow">HTML / GSAP MOTION ENGINE</div>
          <h1 className="swiss-title">NEW PRODUCTION BRIEF.</h1>
        </div>

        <form
          className="spec-sheet"
          onSubmit={(e) => {
            e.preventDefault();
            void send();
          }}
        >
          <div className="spec-prompt">
            <textarea
              ref={area}
              rows={3}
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
                  <div className="muted">{files.length === 0 ? "No media yet. Use + Add media first." : "No attached file matches."}</div>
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

          <div className="spec-grid">
            <div className="spec-cell">
              <span className="spec-label">Aspect Ratio</span>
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
            </div>

            <label className="spec-cell">
              <span className="spec-label">Frame Rate</span>
              <select aria-label="Frame rate" value={String(fps)} onChange={(v) => setFps(v.target.value === "60" ? 60 : 30)} disabled={busy || template !== undefined}>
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

            <label className="spec-cell">
              <span className="spec-label">Director</span>
              <select aria-label="Who writes the video" value={backend} onChange={(e) => void changeBackend(e.target.value)} disabled={busy || agents === null} title="Who writes the video">
                <option value="api">{providerName}</option>
                {agents?.clis.filter((c) => c.found).map((c) => <option key={c.id} value={c.id}>{c.label}</option>)}
              </select>
            </label>

            {skills.length > 0 && (
              <label className="spec-cell full">
                <span className="spec-label">Skill</span>
                <select aria-label="Skill" value={skillId} onChange={(e) => setSkillId(e.target.value)} disabled={busy} title="A skill the director reads before designing. Install skills in Settings.">
                  <option value="">No skill</option>
                  {skills.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                </select>
              </label>
            )}
          </div>

          <div className="spec-tools-row">
            <button type="button" className={`pill ${adding ? "pill-active" : ""}`} onClick={() => setAdding((a) => !a)} disabled={busy} aria-expanded={adding}>
              <Icon name="plus" size={14} /> Add media{files.length > 0 ? ` (${files.length})` : ""}
            </button>
            <LookPicker picks={picks} onChange={setPicks} disabled={busy} />
          </div>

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

          <button type="submit" className="spec-cta" disabled={!canSend} aria-label="Start the video">
            <span>{busy ? "CREATING…" : "GENERATE COMPOSITION"}</span>
            <span aria-hidden="true">→</span>
          </button>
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
        {!hasProvider && (
          <div className="notice warn home-note">
            {backend === "api" ? "No AI provider is connected yet." : "The chosen coding agent is not available."}{" "}
            <button type="button" className="link" onClick={openSettings}>Choose who writes the video</button>
          </div>
        )}
      </section>

      <section className="swiss-showcase-col" aria-label="Recent compositions and templates">
        <div className="swiss-sec-block">
          <div className="swiss-sec-head">
            <h2>RECENT COMPOSITIONS</h2>
            {projects.length > 0 && (
              <button type="button" className="link mono" onClick={onShowAll}>
                ALL PROJECTS ({String(projects.length).padStart(2, "0")}) →
              </button>
            )}
          </div>
          {recent.length === 0 ? (
            <div className="swiss-empty-card">
              <strong>No compositions yet</strong>
              <span className="muted">Write a brief in the Production Spec Sheet on the left or pick a starter card below to begin.</span>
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
          )}
        </div>

        {templates.length > 0 ? (
          <div className="swiss-sec-block">
            <div className="swiss-sec-head">
              <h2>TEMPLATES</h2>
              <span className="mono muted">{String(templates.length).padStart(2, "0")} AVAILABLE</span>
            </div>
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
          </div>
        ) : suggestions.length > 0 && (
          <div className="swiss-sec-block">
            <div className="swiss-sec-head">
              <h2>QUICK STARTER BRIEFS</h2>
              <span className="mono muted">CLICK TO FILL BRIEF</span>
            </div>
            <div className="poster-grid">
              {suggestions.slice(0, 4).map((s, idx) => (
                <button type="button" key={s.label} className="poster-card" onClick={() => fillSuggestion(s.text)}>
                  <div className={`poster-frame tone-${(idx + 1) % 4}`}>
                    <span className="poster-kicker mono">STARTER · {String(idx + 1).padStart(2, "0")}</span>
                    <strong className="poster-headline">{s.label}</strong>
                    <span className="poster-badge mono">PROMPT</span>
                  </div>
                  <div className="poster-foot">
                    <strong>{s.label}</strong>
                    <small className="mono">{s.text}</small>
                  </div>
                </button>
              ))}
            </div>
          </div>
        )}
      </section>
    </main>
  );
}
