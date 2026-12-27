import { describe, expect, test } from "bun:test";
import { buildAreaMeta, clampRectToViewport, computeDragRect } from "../shared/picker";

describe("picker geometry helpers", () => {
  test("clamps rects cleanly inside viewport bounds", () => {
    expect(clampRectToViewport({ left: -25, top: -10, width: 120, height: 80 }, 1000, 600)).toEqual(
      { x: 0, y: 0, width: 95, height: 70 },
    );
    expect(
      clampRectToViewport({ left: 950, top: 580, width: 100, height: 100 }, 1000, 600),
    ).toEqual({ x: 950, y: 580, width: 50, height: 20 });
    expect(
      clampRectToViewport({ left: 1200, top: 700, width: 100, height: 100 }, 1000, 600),
    ).toEqual({ x: 1000, y: 600, width: 0, height: 0 });
  });

  test("computes normalized drag rectangles in any drag direction", () => {
    expect(computeDragRect(100, 120, 360, 280, 1280, 800)).toEqual({
      x: 100,
      y: 120,
      width: 260,
      height: 160,
    });
    expect(computeDragRect(360, 280, 100, 120, 1280, 800)).toEqual({
      x: 100,
      y: 120,
      width: 260,
      height: 160,
    });
    expect(computeDragRect(200, 100, -40, 900, 1280, 800)).toEqual({
      x: 0,
      y: 100,
      width: 200,
      height: 700,
    });
  });

  test("builds area capture metadata with rounded dimensions and kind=area", () => {
    expect(
      buildAreaMeta({ width: 419.6, height: 259.2 }, "https://example.com/a", "  Docs  "),
    ).toEqual({
      url: "https://example.com/a",
      pageTitle: "Docs",
      selector: "area",
      tagLabel: "area",
      kind: "area",
      width: 420,
      height: 259,
    });
  });
});
