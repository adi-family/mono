import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";

import { ChatMarkdown } from "./ChatMarkdown";

function renderMarkdown(markdown: string, linkStoreFiles?: boolean) {
  return renderToStaticMarkup(
    <MemoryRouter>
      <ChatMarkdown linkStoreFiles={linkStoreFiles}>{markdown}</ChatMarkdown>
    </MemoryRouter>,
  );
}

describe("ChatMarkdown store file linking", () => {
  it("turns inline store file paths and /files links into file chips by default", () => {
    const html = renderMarkdown(
      "See `agents/adi-agent.toml` and [config](/files?path=config/app.toml).",
    );
    assert.ok(html.includes('data-file-path="agents/adi-agent.toml"'));
    assert.ok(html.includes('data-file-path="config/app.toml"'));
    assert.ok(html.includes("/files?path=agents%2Fadi-agent.toml"));
  });

  it("renders inline file paths as plain code and skips store chips when linkStoreFiles is false", () => {
    const html = renderMarkdown(
      "See `agents/adi-agent.toml` and [config](/files?path=config/app.toml).",
      false,
    );
    assert.ok(!html.includes("data-file-path="));
    assert.ok(html.includes("<code>agents/adi-agent.toml</code>"));
    assert.ok(html.includes('href="/files?path=config/app.toml"'));
  });
});
