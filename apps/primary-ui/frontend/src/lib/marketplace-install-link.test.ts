import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  OFFICIAL_MARKETPLACE_URL,
  deriveMarketplaceName,
  packageInstallHref,
  parseInstallLinkParams,
  resolveInstallSource,
  uniqueMarketplaceName,
} from "./marketplace-install-link";

describe("marketplace install link standard", () => {
  test("parses valid source, slug, name, and element params", () => {
    const parsed = parseInstallLinkParams(
      new URLSearchParams({
        source: "https://acme.dev/marketplace.json",
        name: "acme",
        slug: "crm-suite",
        element: "agents/sales-bot",
      }),
    );
    assert.equal(parsed.ok, true);
    if (parsed.ok) {
      assert.deepEqual(parsed.intent, {
        sourceUrl: "https://acme.dev/marketplace.json",
        suggestedName: "acme",
        marketplaceName: undefined,
        slug: "crm-suite",
        element: "agents/sales-bot",
      });
    }
  });

  test("rejects non-HTTPS source URLs and empty links", () => {
    const insecure = parseInstallLinkParams(
      new URLSearchParams({ source: "http://evil.example/marketplace.json", slug: "x" }),
    );
    assert.equal(insecure.ok, false);

    const empty = parseInstallLinkParams(new URLSearchParams());
    assert.equal(empty.ok, false);
  });

  test("derives sensible local names from GitHub raw and custom domains", () => {
    assert.equal(
      deriveMarketplaceName("https://raw.githubusercontent.com/Acme-Corp/market/main/apps.json"),
      "acme-corp",
    );
    assert.equal(deriveMarketplaceName("https://www.partner.example/marketplace.json"), "partner");
    assert.equal(deriveMarketplaceName("file:///tmp/local-demo/marketplace.json"), "local-demo");
  });

  test("mints non-colliding local names when preferred name is taken", () => {
    assert.equal(uniqueMarketplaceName("acme", ["store", "acme"]), "acme-2");
    assert.equal(uniqueMarketplaceName("acme", ["store", "acme", "acme-2"]), "acme-3");
  });

  test("matches already-configured marketplace by URL even under a different local name", () => {
    const resolved = resolveInstallSource(
      {
        sourceUrl: "https://partner.example/marketplace.json",
        suggestedName: "partner",
        slug: "crm-suite",
      },
      [
        { name: "store", url: OFFICIAL_MARKETPLACE_URL },
        { name: "my-partner", url: "https://partner.example/marketplace.json" },
      ],
    );
    assert.deepEqual(resolved, {
      status: "configured",
      localName: "my-partner",
      url: "https://partner.example/marketplace.json",
    });
  });

  test("proposes adding a missing marketplace with a unique suggested name", () => {
    const resolved = resolveInstallSource(
      {
        sourceUrl: "https://new-vendor.example/marketplace.json",
        suggestedName: "store",
        slug: "helper",
      },
      [{ name: "store", url: OFFICIAL_MARKETPLACE_URL }],
    );
    assert.deepEqual(resolved, {
      status: "missing",
      url: "https://new-vendor.example/marketplace.json",
      suggestedName: "store-2",
    });
  });

  test("defaults to official adi marketplace when only slug is provided", () => {
    const configured = resolveInstallSource({ slug: "crm-suite" }, [
      { name: "adi", url: OFFICIAL_MARKETPLACE_URL },
    ]);
    assert.equal(configured.status, "configured");

    const removed = resolveInstallSource({ slug: "crm-suite" }, []);
    assert.deepEqual(removed, {
      status: "missing",
      url: OFFICIAL_MARKETPLACE_URL,
      suggestedName: "adi",
    });
  });

  test("builds package install href with optional element", () => {
    assert.equal(
      packageInstallHref("my-partner", "crm-suite"),
      "/marketplace/my-partner/crm-suite?install=1",
    );
    assert.equal(
      packageInstallHref("my-partner", "crm-suite", "agents/sales-bot"),
      "/marketplace/my-partner/crm-suite?install=1&element=agents%2Fsales-bot",
    );
  });
});
