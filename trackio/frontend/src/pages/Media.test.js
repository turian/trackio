import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mount, unmount, tick } from "svelte";
import Media from "./Media.svelte";
import Object3DCard from "../components/Object3DCard.svelte";
import Object3DModal from "../components/Object3DModal.svelte";
import { getLogs, getMediaUrl } from "../lib/api.js";

vi.mock("../lib/api.js", () => ({
  getLogs: vi.fn(),
  getMediaUrl: vi.fn((path) => `/media/${path}`),
}));

vi.mock("../lib/object3dViewer.js", () => ({
  createObject3DViewer: vi.fn(async () => ({
    dispose: vi.fn(),
    resetCamera: vi.fn(),
    setGridVisible: vi.fn(),
    setAxesVisible: vi.fn(),
  })),
}));

const LONG_RUN =
  "short-run-mmaudio_latent-rope-conformer-8x576-12h-ffn1024-k15-do0-gn1-100k-v2";

let component;
let target;

beforeEach(() => {
  vi.resetAllMocks();
  getMediaUrl.mockImplementation((path) => `/media/${path}`);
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
      expect(target.querySelectorAll(".gallery-item .meta")).toHaveLength(3);
    });

    const audioMetas = [...target.querySelectorAll(".audio-gallery-item .meta")];
    expect(audioMetas).toHaveLength(2);
    // Default sort order is newest first (Step 1500 then Step 0).
    for (const [idx, expectedStep] of [1500, 0].entries()) {
      const meta = audioMetas[idx];
      const stepEl = meta.querySelector(".meta-step");
      const runEl = meta.querySelector(".meta-text");
      expect(stepEl).not.toBeNull();
      expect(runEl).not.toBeNull();
      expect(stepEl.textContent).toBe(`Step ${expectedStep}`);
      expect(runEl.textContent).toBe(LONG_RUN);
      // Step node must precede run-name node in DOM order so truncation of run name never hides Step.
      expect(stepEl.compareDocumentPosition(runEl) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(meta.getAttribute("title")).toBe(`${LONG_RUN} — Step ${expectedStep}`);
    }

    // Open image preview modal and check modal metadata too.
    const imageBtn = target.querySelector(".image-frame");
    expect(imageBtn).not.toBeNull();
    imageBtn.click();
    await tick();

    const modalMeta = target.querySelector(".image-modal-meta");
    expect(modalMeta).not.toBeNull();
    const modalStep = modalMeta.querySelector(".meta-step");
    const modalRun = modalMeta.querySelector(".meta-text");
    expect(modalStep.textContent).toBe("Step 0");
    expect(modalRun.textContent).toBe(LONG_RUN);
    expect(modalStep.compareDocumentPosition(modalRun) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(modalMeta.getAttribute("title")).toBe(`${LONG_RUN} — Step 0`);
  });

  it("renders Step before long run names in Object3DCard and Object3DModal", async () => {
    const item = {
      key: "mesh/sample",
      step: 500,
      _run: LONG_RUN,
      format: "glb",
      kind: "mesh",
      file_path: "sample.glb",
    };

    component = mount(Object3DCard, {
      target,
      props: { item, color: "#f97316" },
    });
    await tick();

    const cardMeta = target.querySelector(".object-meta");
    const cardStep = cardMeta.querySelector(".meta-step");
    const cardRun = cardMeta.querySelector(".meta-text");
    expect(cardStep.textContent).toBe("Step 500");
    expect(cardRun.textContent).toBe(LONG_RUN);
    expect(cardStep.compareDocumentPosition(cardRun) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(cardMeta.getAttribute("title")).toBe(`${LONG_RUN} — Step 500`);

    await unmount(component);
    component = mount(Object3DModal, {
      target,
      props: { item },
    });
    await tick();

    const footerMeta = target.querySelector(".footer-meta");
    const footerStep = footerMeta.querySelector(".footer-step");
    const footerRun = footerMeta.querySelector(".footer-run");
    expect(footerStep.textContent).toBe("Step 500");
    expect(footerRun.textContent).toBe(LONG_RUN);
    expect(footerStep.compareDocumentPosition(footerRun) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(footerMeta.getAttribute("title")).toBe(`${LONG_RUN} — Step 500`);
  });
});
