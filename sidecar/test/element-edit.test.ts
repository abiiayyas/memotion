import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { stopAllPreviews } from "../src/engine/preview.js";
import { ElementStylePatch, isSafeTranslateValue, patchElementStyle } from "../src/preview/elementEdit.js";
import { createProject, projectPath } from "../src/projects/store.js";

const dataDir = mkdtempSync(join(tmpdir(), "memotion-el-edit-"));
process.env.MEMOTION_DATA_DIR = dataDir;

const INDEX = `<!doctype html>
<html lang="en">
  <head><meta charset="UTF-8" /></head>
  <body>
    <div id="root" data-composition-id="main" data-start="0" data-duration="10" data-width="1920" data-height="1080">
      <h1 id="headline" class="clip" data-start="0" data-duration="5">Hello</h1>
      <div id="scene-host" data-composition-id="scene" data-composition-src="compositions/scene.html" data-start="0" data-duration="5" data-width="1920" data-height="1080"></div>
    </div>
    <script>window.__timelines = window.__timelines || {}; window.__timelines["main"] = gsap.timeline({ paused: true });</script>
  </body>
</html>
`;

const SCENE = `<template>
  <div id="root" data-composition-id="scene" data-width="1920" data-height="1080">
    <p id="sub" class="clip" data-start="0" data-duration="5">Subtext</p>
  </div>
  <script>window.__timelines = window.__timelines || {}; window.__timelines["scene"] = gsap.timeline({ paused: true });</script>
</template>
`;

describe("ElementStylePatch & isSafeTranslateValue", () => {
  it("accepts valid pixel, percentage, and calc translate values", () => {
    expect(isSafeTranslateValue("40px -20px")).toBe(true);
    expect(isSafeTranslateValue("-12.5px 0px")).toBe(true);
    expect(isSafeTranslateValue("-50% -50%")).toBe(true);
    expect(isSafeTranslateValue("calc(-50% + 12px) calc(-50% - 8px)")).toBe(true);
    expect(isSafeTranslateValue("0")).toBe(true);
  });

  it("rejects CSS injection or arbitrary functions", () => {
    expect(isSafeTranslateValue("")).toBe(false);
    expect(isSafeTranslateValue("10px; color: red")).toBe(false);
    expect(isSafeTranslateValue("url(https://example.com)")).toBe(false);
    expect(isSafeTranslateValue("var(--x)")).toBe(false);
    expect(isSafeTranslateValue("10px 20px 30px")).toBe(false);
    expect(isSafeTranslateValue("expression(alert(1))")).toBe(false);
  });

  it("validates patch payloads", () => {
    expect(
      ElementStylePatch.safeParse({
        file: "index.html",
        target: { id: "headline" },
        property: "translate",
        value: "24px -12px",
      }).success,
    ).toBe(true);
    expect(
      ElementStylePatch.safeParse({
        target: {},
        property: "translate",
        value: "10px 10px",
      }).success,
    ).toBe(false);
  });
});

describe("patchElementStyle persistence", () => {
  let id = "";

  beforeAll(async () => {
    id = (await createProject({ name: "Element Edit", orientation: "landscape" })).id;
    writeFileSync(join(projectPath(id), "index.html"), INDEX);
    mkdirSync(join(projectPath(id), "compositions"), { recursive: true });
    writeFileSync(join(projectPath(id), "compositions", "scene.html"), SCENE);
  }, 120_000);

  afterAll(() => {
    stopAllPreviews();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("persists translate to index.html and resets it when value is null", async () => {
    const moved = await patchElementStyle(id, {
      file: "index.html",
      target: { id: "headline", selector: "#headline" },
      property: "translate",
      value: "42px -18px",
    });
    expect(moved).toEqual({ ok: true, file: "index.html", changed: true });
    expect(readFileSync(join(projectPath(id), "index.html"), "utf8")).toContain("translate: 42px -18px");

    const reset = await patchElementStyle(id, {
      file: "index.html",
      target: { id: "headline", selector: "#headline" },
      property: "translate",
      value: null,
    });
    expect(reset).toEqual({ ok: true, file: "index.html", changed: true });
    expect(readFileSync(join(projectPath(id), "index.html"), "utf8")).not.toContain("translate:");
  }, 60_000);

  it("persists translate inside a nested compositions/*.html template", async () => {
    const moved = await patchElementStyle(id, {
      file: "compositions/scene.html",
      target: { id: "sub", selector: "#sub" },
      property: "translate",
      value: "-30px 15px",
    });
    expect(moved).toEqual({ ok: true, file: "compositions/scene.html", changed: true });
    expect(readFileSync(join(projectPath(id), "compositions", "scene.html"), "utf8")).toContain("translate: -30px 15px");
  }, 60_000);

  it("refuses unsafe file paths and reports unmatched elements cleanly", async () => {
    const outside = await patchElementStyle(id, {
      file: "../outside.html",
      target: { id: "headline" },
      property: "translate",
      value: "10px 10px",
    });
    expect(outside.ok).toBe(false);

    const missing = await patchElementStyle(id, {
      file: "index.html",
      target: { selector: "#does-not-exist" },
      property: "translate",
      value: "10px 10px",
    });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.reason).toMatch(/Could not find/);
  }, 60_000);
});
