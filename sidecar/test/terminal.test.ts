import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { isIgnoredWatchPath } from "../src/routes/terminal.js";
import { buildApp } from "../src/server.js";

const dataDir = mkdtempSync(join(tmpdir(), "memotion-terminal-"));
process.env.MEMOTION_DATA_DIR = dataDir;
afterAll(() => rmSync(dataDir, { recursive: true, force: true }));

const HEADERS = {
  Host: "127.0.0.1:1",
  Authorization: "Bearer t",
  "Content-Type": "application/json",
};

function seedProject(id: string, name = "Demo Motion"): string {
  const dir = join(dataDir, "projects", id);
  mkdirSync(join(dir, "assets"), { recursive: true });
  const now = new Date().toISOString();
  writeFileSync(
    join(dir, "memotion.json"),
    JSON.stringify({ id, name, orientation: "landscape", fps: 30, createdAt: now, updatedAt: now }),
  );
  writeFileSync(join(dir, "index.html"), "<html><body></body></html>");
  return dir;
}

describe("terminal bridge routes", () => {
  it("creates AGENTS.md with sentinel, updates it when auto-managed, and preserves user-customized content", async () => {
    const dir = seedProject("term-prep-1", "Promo Clip");
    const app = buildApp({ token: "t" });

    const res1 = await app.request("/projects/term-prep-1/terminal/prepare", {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({ brief: "Create a 15s kinetic promo" }),
    });
    expect(res1.status).toBe(200);
    const body1 = (await res1.json()) as { cwd: string; contextFile: string };
    expect(body1).toEqual({ cwd: dir, contextFile: "AGENTS.md" });

    const agentsPath = join(dir, "AGENTS.md");
    const content1 = readFileSync(agentsPath, "utf8");
    expect(content1.startsWith("<!-- memotion:auto -->")).toBe(true);
    expect(content1).toContain("Promo Clip");
    expect(content1).toContain("landscape, 1920x1080, 30 fps");
    expect(content1).toContain("## User Brief");
    expect(content1).toContain("Create a 15s kinetic promo");
    expect(content1).not.toContain("call read_docs");
    expect(content1).not.toContain("call `read_skill`");
    expect(content1).not.toContain("Run check");
    expect(content1).not.toContain("Run snapshot");
    expect(content1).not.toContain("Call `generate_voiceover`");
    expect(content1).toContain("Do not search for or run Memotion MCP tools");

    // Rename project -> auto-managed AGENTS.md updates.
    writeFileSync(
      join(dir, "memotion.json"),
      JSON.stringify({
        id: "term-prep-1",
        name: "Renamed Clip",
        orientation: "portrait",
        fps: 60,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
    );
    const res2 = await app.request("/projects/term-prep-1/terminal/prepare", { method: "POST", headers: HEADERS });
    expect(res2.status).toBe(200);
    const content2 = readFileSync(agentsPath, "utf8");
    expect(content2).toContain("Renamed Clip");
    expect(content2).toContain("portrait, 1080x1920, 60 fps");

    // User removes sentinel -> custom AGENTS.md is preserved.
    writeFileSync(agentsPath, "# Custom user rules\nKeep this intact.\n");
    const res3 = await app.request("/projects/term-prep-1/terminal/prepare", { method: "POST", headers: HEADERS });
    expect(res3.status).toBe(200);
    expect(readFileSync(agentsPath, "utf8")).toBe("# Custom user rules\nKeep this intact.\n");
  });

  it("renders marks for terminal and marks pinned comments as sent", async () => {
    seedProject("term-marks-1");
    const app = buildApp({ token: "t" });

    const addRes = await app.request("/projects/term-marks-1/comments", {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({
        time: 2.5,
        x: 320,
        y: 180,
        text: "Make headline orange",
        target: {
          selector: "h1#title",
          tag: "h1",
          text: "Hello",
          rect: { x: 100, y: 120, w: 400, h: 60 },
        },
      }),
    });
    expect(addRes.status).toBe(200);
    const comment = (await addRes.json()) as { id: string; status: string };
    expect(comment.status).toBe("open");

    const markRes = await app.request("/projects/term-marks-1/terminal/marks", {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({
        selection: {
          time: 1.0,
          target: {
            selector: ".cta-btn",
            tag: "button",
            text: "Start",
            rect: { x: 200, y: 500, w: 180, h: 48 },
          },
        },
        commentIds: [comment.id],
      }),
    });
    expect(markRes.status).toBe(200);
    const markBody = (await markRes.json()) as { text: string };
    expect(markBody.text).toContain(".cta-btn");
    expect(markBody.text).toContain("Make headline orange");

    const listRes = await app.request("/projects/term-marks-1/comments", { headers: HEADERS });
    const comments = (await listRes.json()) as { id: string; status: string }[];
    expect(comments[0]?.status).toBe("sent");
  });

  it("watches project files via SSE, emits changed on index.html edit, and ignores .memotion writes", async () => {
    const dir = seedProject("term-watch-1");
    const app = buildApp({ token: "t" });

    const ctl = new AbortController();
    const res = await app.request("/projects/term-watch-1/watch", {
      headers: { Host: "127.0.0.1:1", Authorization: "Bearer t" },
      signal: ctl.signal,
    });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();

    // Give fs.watch a moment to attach, write an ignored .memotion file, then write index.html.
    await new Promise((r) => setTimeout(r, 100));
    mkdirSync(join(dir, ".memotion"), { recursive: true });
    writeFileSync(join(dir, ".memotion", "comments.json"), "[]");
    await new Promise((r) => setTimeout(r, 150));
    writeFileSync(join(dir, "index.html"), "<html><body><h1>Updated</h1></body></html>");

    let buffer = "";
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      if (buffer.includes('"type":"changed"')) break;
    }
    ctl.abort();
    expect(buffer).toContain('"type":"changed"');
    expect(buffer).toContain("index.html");
    expect(buffer).not.toContain("comments.json");
  });

  it("ignores agent context and editor swap/temp files while watching real composition edits", () => {
    expect(isIgnoredWatchPath("CLAUDE.md")).toBe(true);
    expect(isIgnoredWatchPath("GEMINI.md")).toBe(true);
    expect(isIgnoredWatchPath("AGENTS.md")).toBe(true);
    expect(isIgnoredWatchPath("index.html.tmp")).toBe(true);
    expect(isIgnoredWatchPath(".index.html.swp")).toBe(true);
    expect(isIgnoredWatchPath("compositions/scene1.html~")).toBe(true);
    expect(isIgnoredWatchPath("index.html")).toBe(false);
    expect(isIgnoredWatchPath("compositions/scene1.html")).toBe(false);
  });
});
