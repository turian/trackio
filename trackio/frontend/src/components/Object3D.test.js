import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mount, unmount, tick } from "svelte";
import Object3DCard from "./Object3DCard.svelte";
import Object3DModal from "./Object3DModal.svelte";

vi.mock("../lib/api.js", () => ({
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
  vi.clearAllMocks();
  target = document.createElement("div");
  document.body.appendChild(target);
});

afterEach(async () => {
  if (component) await unmount(component);
  component = null;
  target.remove();
});

describe("Object3DCard and Object3DModal metadata ordering", () => {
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
    expect(target.querySelector(".status.error")).toBeNull();
  });

  it("handles missing step and empty/missing run consistently across Object3DCard and Object3DModal", async () => {
    const noStepItem = {
      key: "mesh/no_step",
      _run: LONG_RUN,
      format: "glb",
      kind: "mesh",
      file_path: "no_step.glb",
    };

    component = mount(Object3DCard, {
      target,
      props: { item: noStepItem, color: "#f97316" },
    });
    await tick();

    const cardMeta = target.querySelector(".object-meta");
    expect(cardMeta.querySelector(".meta-step")).toBeNull();
    expect(cardMeta.querySelector(".meta-sep")).toBeNull();
    expect(cardMeta.querySelector(".meta-text").textContent).toBe(LONG_RUN);
    expect(cardMeta.getAttribute("title")).toBe(LONG_RUN);

    await unmount(component);
    const emptyRunItem = {
      key: "mesh/fallback_key",
      step: 500,
      _run: "",
      format: "glb",
      kind: "mesh",
      file_path: "fallback.glb",
    };

    component = mount(Object3DCard, {
      target,
      props: { item: emptyRunItem, color: "#f97316" },
    });
    await tick();
    expect(target.querySelector(".object-meta")).toBeNull();

    await unmount(component);
    component = mount(Object3DModal, {
      target,
      props: { item: emptyRunItem },
    });
    await tick();
    expect(target.querySelector(".footer-meta")).toBeNull();
    expect(target.querySelector("footer span").textContent).toBe("mesh/fallback_key");
  });
});
