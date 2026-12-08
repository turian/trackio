import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mount, unmount, tick } from "svelte";
import Media from "./Media.svelte";
import { getLogs } from "../lib/api.js";

vi.mock("../lib/api.js", () => ({
  getLogs: vi.fn(),
  getMediaUrl: vi.fn((path) => `/media/${path}`),
}));

const LONG_RUN =
  "short-run-mmaudio_latent-rope-conformer-8x576-12h-ffn1024-k15-do0-gn1-100k-v2";

let component;
let target;

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new Error("offline"))));
  target = document.createElement("div");
  document.body.appendChild(target);
});

afterEach(async () => {
  if (component) await unmount(component);
  component = null;
  target.remove();
  vi.unstubAllGlobals();
});

describe("media step metadata ordering", () => {
  it("renders Step in a non-truncating element before long run names on gallery cards and image modal", async () => {
    getLogs.mockResolvedValue([
      {
        step: 0,
        "audition/clip": {
          _type: "trackio.audio",
          file_path: "clip_0.wav",
        },
        "spec/grid": {
          _type: "trackio.image",
          file_path: "grid_0.png",
        },
      },
      {
        step: 1500,
        "audition/clip": {
          _type: "trackio.audio",
          file_path: "clip_1500.wav",
        },
        "spec/grid": {
          _type: "trackio.image",
          file_path: "grid_1500.png",
        },
      },
    ]);

    const run = { id: "run-1", name: LONG_RUN };
    component = mount(Media, {
      target,
      props: {
        project: "audio-factors",
        selectedRuns: [run],
        allRuns: [run],
      },
    });

    await vi.waitFor(() => {
      expect(target.querySelectorAll(".gallery-item .meta")).toHaveLength(4);
    });

    const audioMetas = [...target.querySelectorAll(".audio-gallery-item .meta")];
    expect(audioMetas).toHaveLength(2);
    for (const [idx, expectedStep] of [1500, 0].entries()) {
      const meta = audioMetas[idx];
      const stepEl = meta.querySelector(".meta-step");
      const runEl = meta.querySelector(".meta-text");
      expect(stepEl).not.toBeNull();
      expect(runEl).not.toBeNull();
      expect(stepEl.textContent).toBe(`Step ${expectedStep}`);
      expect(runEl.textContent).toBe(LONG_RUN);
      expect(stepEl.compareDocumentPosition(runEl) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(meta.getAttribute("title")).toBe(`${LONG_RUN} — Step ${expectedStep}`);
    }

    const imageBtn = target.querySelector(".image-frame");
    expect(imageBtn).not.toBeNull();
    imageBtn.click();
    await tick();

    const modalMeta = target.querySelector(".image-modal-meta");
    expect(modalMeta).not.toBeNull();
    const modalStep = modalMeta.querySelector(".meta-step");
    const modalRun = modalMeta.querySelector(".meta-text");
    const modalCount = modalMeta.querySelector(".image-modal-count");
    expect(modalStep.textContent).toBe("Step 1500");
    expect(modalRun.textContent).toBe(LONG_RUN);
    expect(modalCount.textContent).toBe("1 / 2");
    expect(modalStep.compareDocumentPosition(modalRun) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(modalRun.compareDocumentPosition(modalCount) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(modalMeta.getAttribute("title")).toBe(`${LONG_RUN} — Step 1500`);
  });

  it("omits Step and separator when step is null and renders run-only title", async () => {
    getLogs.mockResolvedValue([
      {
        "spec/no_step": {
          _type: "trackio.image",
          file_path: "no_step.png",
          step: null,
        },
      },
    ]);

    const run = { id: "run-1", name: LONG_RUN };
    component = mount(Media, {
      target,
      props: {
        project: "audio-factors",
        selectedRuns: [run],
        allRuns: [run],
      },
    });

    await vi.waitFor(() => {
      expect(target.querySelectorAll(".gallery-item .meta")).toHaveLength(1);
    });

    const meta = target.querySelector(".gallery-item .meta");
    expect(meta.querySelector(".meta-step")).toBeNull();
    expect(meta.querySelector(".meta-sep")).toBeNull();
    expect(meta.querySelector(".meta-text").textContent).toBe(LONG_RUN);
    expect(meta.getAttribute("title")).toBe(LONG_RUN);
  });

  it("renders Step-first metadata in the preview modal for HTML items", async () => {
    getLogs.mockResolvedValue([
      {
        step: 42,
        "report/summary": {
          _type: "trackio.html",
          file_path: "summary.html",
        },
      },
    ]);

    const run = { id: "run-1", name: LONG_RUN };
    component = mount(Media, {
      target,
      props: {
        project: "audio-factors",
        selectedRuns: [run],
        allRuns: [run],
      },
    });

    await vi.waitFor(() => {
      expect(target.querySelector(".html-gallery-item .expand-button")).not.toBeNull();
    });

    target.querySelector(".html-gallery-item .expand-button").click();
    await tick();

    const modalMeta = target.querySelector(".image-modal-meta");
    expect(modalMeta).not.toBeNull();
    const modalStep = modalMeta.querySelector(".meta-step");
    const modalRun = modalMeta.querySelector(".meta-text");
    expect(modalStep.textContent).toBe("Step 42");
    expect(modalRun.textContent).toBe(LONG_RUN);
    expect(modalStep.compareDocumentPosition(modalRun) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(modalMeta.getAttribute("title")).toBe(`${LONG_RUN} — Step 42`);
  });
});
