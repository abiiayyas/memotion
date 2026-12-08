import { useCallback, useEffect, useState } from "react";
import { api, connect } from "./api";
import { AllProjects } from "./components/AllProjects";
import { ConfirmDelete } from "./components/ConfirmDelete";
import { BrandKits } from "./components/BrandKits";
import { Editor } from "./components/Editor";
import { Home } from "./components/Home";
import { ImportDialog } from "./components/ImportDialog";
import { Settings } from "./components/Settings";
import { TopBar, type View } from "./components/TopBar";
import { useMarkState } from "./marks";
import { usePlayer } from "./player";
import type { AgentBackend, Project } from "./types";

const AGENT_LABEL: Record<AgentBackend, string> = {
  api: "AI provider",
  claude: "Claude Code",
  codex: "Codex",
};

export function App() {
  const [ready, setReady] = useState(false);
  const [fatal, setFatal] = useState<string | null>(null);
  const [projects, setProjects] = useState<Project[]>([]);
  const [currentId, setCurrentId] = useState<string | null>(null);
  /** Opening the app lands on Home: a prompt box, not an editor. */
  const [view, setView] = useState<View>("home");
  /** The project the user asked to delete, until they confirm or cancel. */
  const [pendingDelete, setPendingDelete] = useState<Project | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [searchTick, setSearchTick] = useState(0);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [hasProvider, setHasProvider] = useState(false);
  const [backend, setBackend] = useState<AgentBackend>("api");
  const [reloadKey, setReloadKey] = useState(0);
  /** A message for the director that another panel queued, tied to the project it is for. */
  const [autoPrompt, setAutoPrompt] = useState<{ projectId: string; text: string } | null>(null);
  const [terminalLaunch, setTerminalLaunch] = useState<{ projectId: string; brief: string } | null>(null);
  const player = usePlayer();
  const marks = useMarkState(currentId);

  const refreshProviders = useCallback(async () => {
    const [{ providers, activeProviderId }, { backend }] = await Promise.all([api.providers(), api.agentBackend()]);
    const active = providers.find((p) => p.id === activeProviderId) ?? providers[0];
    setBackend(backend);
    // A coding agent on this computer needs no API key.
    setHasProvider(backend !== "api" || Boolean(active?.hasKey && active.model));
  }, []);

  const refreshProjects = useCallback(async () => setProjects(await api.projects()), []);

  useEffect(() => {
    (async () => {
      await connect();
      const list = await api.projects();
      setProjects(list);
      await refreshProviders();
      setReady(true);
    })().catch((e: Error) => setFatal(e.message));
  }, [refreshProviders]);

  const current = projects.find((p) => p.id === currentId) ?? null;
  const rememberTime = player.rememberTime;
  /** Files changed (agent, timeline edit, variable): reload the preview but keep the playhead where it was. */
  const reload = useCallback(() => {
    rememberTime();
    setReloadKey((k) => k + 1);
  }, [rememberTime]);

  const openProject = (id: string) => {
    setCurrentId(id);
    setView("project");
  };
  const askDelete = (p: Project) => {
    setDeleteError(null);
    setPendingDelete(p);
  };
  const cancelDelete = useCallback(() => setPendingDelete(null), []);
  async function confirmDelete() {
    if (!pendingDelete || deleting) return;
    const { id } = pendingDelete;
    setDeleting(true);
    setDeleteError(null);
    try {
      await api.deleteProject(id);
      setProjects((prev) => prev.filter((p) => p.id !== id));
      // Leave the editor of a project that no longer exists, and drop work queued for it.
      if (currentId === id) {
        setCurrentId(null);
        setView((v) => (v === "project" ? "home" : v));
      }
      setAutoPrompt((a) => (a?.projectId === id ? null : a));
      setTerminalLaunch((t) => (t?.projectId === id ? null : t));
      setPendingDelete(null);
    } catch (e) {
      // The dialog stays open with the reason (for example: the director is still working on it).
      setDeleteError(e instanceof Error ? e.message : String(e));
    } finally {
      setDeleting(false);
    }
  }
  const inEditor = view === "project" && current !== null;

  if (fatal) return <div className="splash error">Could not start: {fatal}</div>;
  if (!ready) return <div className="splash">Starting…</div>;

  return (
    <div className="app">
      {!inEditor && (
        <TopBar
          view={view === "project" ? "home" : view}
          projectCount={projects.length}
          onHome={() => setView("home")}
          onAllProjects={() => setView("projects")}
          onBrandKits={() => setView("brand-kits")}
          onSearch={() => {
            setView("projects");
            setSearchTick((n) => n + 1);
          }}
          openImport={() => setImportOpen(true)}
          openSettings={() => setSettingsOpen(true)}
        />
      )}
      {inEditor && current ? (
        <Editor
          project={current}
          reloadKey={reloadKey}
          onReload={reload}
          player={player}
          marks={marks}
          hasProvider={hasProvider}
          agentLabel={AGENT_LABEL[backend]}
          openSettings={() => setSettingsOpen(true)}
          autoSend={autoPrompt?.projectId === current.id ? autoPrompt.text : null}
          onAutoSent={() => setAutoPrompt(null)}
          terminalLaunch={terminalLaunch?.projectId === current.id ? terminalLaunch : null}
          onTerminalBriefUsed={() => setTerminalLaunch(null)}
          onAsk={(text) => setAutoPrompt({ projectId: current.id, text })}
          onProjectChanged={() => void refreshProjects()}
          onRenamed={(renamed) => setProjects((prev) => prev.map((x) => (x.id === renamed.id ? renamed : x)))}
          onHome={() => setView("home")}
        />
      ) : view === "brand-kits" ? (
        <BrandKits onChanged={() => void refreshProjects()} />
      ) : view === "projects" ? (
        <AllProjects
          projects={projects}
          focusSearch={searchTick}
          onOpen={openProject}
          onDelete={askDelete}
        />
      ) : (
        <Home
          projects={projects}
          hasProvider={hasProvider}
          backend={backend}
          openSettings={() => setSettingsOpen(true)}
          onBackendChanged={() => void refreshProviders()}
          onOpen={openProject}
          onShowAll={() => setView("projects")}
          onStarted={(project, prompt, mode) => {
            setProjects((prev) => [project, ...prev]);
            setCurrentId(project.id);
            setView("project");
            if (mode === "terminal") {
              setAutoPrompt(null);
              setTerminalLaunch({ projectId: project.id, brief: prompt });
            } else {
              setTerminalLaunch(null);
              // The director starts on its own: the user already said what they want.
              setAutoPrompt({ projectId: project.id, text: prompt });
            }
          }}
        />
      )}
      {pendingDelete && <ConfirmDelete project={pendingDelete} busy={deleting} error={deleteError} onCancel={cancelDelete} onConfirm={() => void confirmDelete()} />}
      {settingsOpen && <Settings onClose={() => setSettingsOpen(false)} onChanged={() => void refreshProviders()} />}
      {importOpen && (
        <ImportDialog
          onClose={() => setImportOpen(false)}
          onImported={(project, prompt) => {
            setProjects((prev) => [project, ...prev]);
            setCurrentId(project.id);
            setView("project");
            if (prompt) setAutoPrompt({ projectId: project.id, text: prompt });
          }}
        />
      )}
    </div>
  );
}
