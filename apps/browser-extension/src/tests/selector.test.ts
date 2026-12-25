import { describe, expect, test } from "bun:test";
import { buildCaptureFilename, escapeCssIdent } from "../shared/selector";

describe("selector helpers", () => {
  test("escapes special characters in CSS identifiers", () => {
    expect(escapeCssIdent("foo:bar.baz")).toBe("foo\\:bar\\.baz");
    expect(escapeCssIdent("plain-id_1")).toBe("plain-id_1");
  });

  test("builds clean deterministic-prefix capture filenames", () => {
    const name = buildCaptureFilename({
      url: "https://www.example.com/dashboard?tab=1",
      tagLabel: "button#save.primary",
    });
    expect(name).toMatch(
      /^capture-example-com-button-save-primary-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.png$/,
    );
  });
});
