import { describe, expect, test } from "bun:test";
import { computeCropBox, estimateDataUrlBytes, formatBytes } from "../shared/image";

describe("computeCropBox", () => {
  test("scales CSS coordinates using actual image-to-viewport ratio", () => {
    const box = computeCropBox(
      {
        x: 100,
        y: 50,
        width: 200,
        height: 120,
        viewportWidth: 1000,
        viewportHeight: 800,
        devicePixelRatio: 2,
      },
      2000,
      1600,
    );
    expect(box).toEqual({ sx: 200, sy: 100, sw: 400, sh: 240 });
  });

  test("clamps out-of-viewport coordinates cleanly inside the image", () => {
    const box = computeCropBox(
      {
        x: -20,
        y: 750,
        width: 400,
        height: 200,
        viewportWidth: 1000,
        viewportHeight: 800,
        devicePixelRatio: 1,
      },
      1000,
      800,
    );
    expect(box).toEqual({ sx: 0, sy: 750, sw: 380, sh: 50 });
  });
});

describe("byte helpers", () => {
  test("estimates base64 data URL byte size", () => {
    // "hello" => base64 "aGVsbG8=" (5 bytes)
    expect(estimateDataUrlBytes("data:image/png;base64,aGVsbG8=")).toBe(5);
    expect(estimateDataUrlBytes("data:image/png;base64,YQ==")).toBe(1);
    expect(estimateDataUrlBytes("invalid")).toBe(0);
  });

  test("formats human-readable byte sizes", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1536)).toBe("1.5 KB");
    expect(formatBytes(150 * 1024)).toBe("150 KB");
    expect(formatBytes(2.5 * 1024 * 1024)).toBe("2.5 MB");
  });
});
