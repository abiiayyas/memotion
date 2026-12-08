import logoMark from "../assets/logo-mark.png";
import { Icon } from "./Icons";

export type View = "home" | "brand-kits" | "projects" | "project";

export function TopBar({
  view,
  projectCount,
  onHome,
  onAllProjects,
  onBrandKits,
  onSearch,
  openImport,
  openSettings,
}: {
  view: View;
  projectCount: number;
  onHome: () => void;
  onAllProjects: () => void;
  onBrandKits: () => void;
  onSearch: () => void;
  openImport: () => void;
  openSettings: () => void;
}) {
  return (
    <header className="topbar" aria-label="Navigation">
      <button type="button" className="topbar-brand" onClick={onHome}>
        <img className="brand-logo" src={logoMark} alt="" />
        <span>MEMOTION</span>
      </button>

      <nav className="topbar-nav">
        <button
          type="button"
          className={view === "home" ? "on" : ""}
          onClick={onHome}
          aria-current={view === "home" ? "page" : undefined}
        >
          Studio
        </button>
        <button
          type="button"
          className={view === "projects" ? "on" : ""}
          onClick={onAllProjects}
          aria-current={view === "projects" ? "page" : undefined}
        >
          Archive ({String(projectCount).padStart(2, "0")})
        </button>
        <button
          type="button"
          className={view === "brand-kits" ? "on" : ""}
          onClick={onBrandKits}
          aria-current={view === "brand-kits" ? "page" : undefined}
        >
          Brand Kits
        </button>
        <button type="button" className="topbar-search" onClick={onSearch} aria-label="Search projects" title="Search projects">
          <Icon name="search" size={14} />
          <span>Search</span>
        </button>
        <button type="button" onClick={openImport}>
          Import
        </button>
        <button type="button" onClick={openSettings}>
          Settings
        </button>
      </nav>
    </header>
  );
}
