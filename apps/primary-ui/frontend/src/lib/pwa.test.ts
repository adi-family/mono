import assert from "node:assert/strict";
import test from "node:test";

import { canInstallPwa, isStandalonePwa } from "./pwa";

test("pwa helpers report false safely outside a browser", () => {
  assert.equal(isStandalonePwa(), false);
  assert.equal(canInstallPwa(), false);
});
