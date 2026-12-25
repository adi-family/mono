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

describe("ChatMarkdown custom ADI links and blocks", () => {
  it("renders inline adi wiki tokens as ResourceLabel pills with visible entity IDs", () => {
    const html = renderMarkdown(
      "Review [[adi:chat:coder/run-1|Fix auth]], [[adi:task:T-42|Ship it]], [[adi:knowledge:global/ops/deploy|Deploy steps]], [[adi:agent:reviewer|Lead Reviewer]], and [[adi:file:agents/adi-agent.toml:12|adi-agent.toml]].",
    );
    assert.ok(html.includes('data-resource-kind="chat"'));
    assert.ok(html.includes('href="/chats/run-1"'));
    assert.ok(html.includes('data-slot="resource-label-id">run-1</span>'));
    assert.ok(html.includes('data-resource-kind="task"'));
    assert.ok(html.includes('href="/tasks/T-42"'));
    assert.ok(html.includes('data-slot="resource-label-id">T-42</span>'));
    assert.ok(html.includes('data-resource-kind="knowledge"'));
    assert.ok(html.includes('href="/knowledge?base=global%2Fops&amp;note=deploy"'));
    assert.ok(html.includes('data-slot="resource-label-id">deploy</span>'));
    assert.ok(html.includes('data-resource-kind="agent"'));
    assert.ok(html.includes('href="/chats?agent=reviewer"'));
    assert.ok(html.includes('data-slot="resource-label-id">@reviewer</span>'));
    assert.ok(html.includes('data-resource-kind="file"'));
    assert.ok(html.includes('href="/files?path=agents%2Fadi-agent.toml#L12"'));
    assert.ok(!html.includes('data-slot="resource-block"'));
  });

  it("promotes standalone token paragraphs and explicit ![[adi:...]] embeds into ResourceBlock cards", () => {
    const standaloneHtml = renderMarkdown("[[adi:chat:coder/run-7@studio|Debug deploy]]");
    assert.ok(standaloneHtml.includes('data-slot="resource-block"'));
    assert.ok(standaloneHtml.includes('data-resource-kind="chat"'));
    assert.ok(standaloneHtml.includes("@studio"));
    assert.ok(!standaloneHtml.includes("<p><div"));

    const embedHtml = renderMarkdown("Context:\n\n![[adi:task:T-99|Release v2]]\n\nNext steps.");
    assert.ok(embedHtml.includes('data-slot="resource-block"'));
    assert.ok(embedHtml.includes('data-resource-kind="task"'));
    assert.ok(embedHtml.includes("<p>Context:</p>"));
    assert.ok(embedHtml.includes("<p>Next steps.</p>"));
  });

  it("leaves tokens inside inline code and non-adi wiki syntax untouched", () => {
    const html = renderMarkdown(
      "Use `[[adi:chat:coder/run-1|Example]]` or generic [[note:other]].",
    );
    assert.ok(!html.includes('data-resource-kind="chat"'));
    assert.ok(!html.includes('data-resource-kind="knowledge"'));
    assert.ok(html.includes("<code>[[adi:chat:coder/run-1|Example]]</code>"));
    assert.ok(html.includes("[[note:other]]"));
  });

  it("upgrades explicit markdown links to internal ADI routes into ResourceLabel chips", () => {
    const html = renderMarkdown("Open [Refactor auth](/tasks/T-5) and [Thread](/chats/run-2).");
    assert.ok(html.includes('data-resource-kind="task"'));
    assert.ok(html.includes('data-resource-kind="chat"'));
  });
});

describe("ChatMarkdown mention resolution", () => {
  it("leaves unknown @tokens as plain text and resolves @local: disambiguation", () => {
    const mentions = [
      { handle: "local:alpha", id: "alpha", label: "Alpha", kind: "agent" as const },
      {
        handle: "studio:alpha",
        id: "alpha",
        label: "Alpha",
        kind: "agent" as const,
        source: "studio",
      },
    ];
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <ChatMarkdown mentions={mentions}>
          {"Check @Override and ask @local:alpha or @studio:alpha plus @all."}
        </ChatMarkdown>
      </MemoryRouter>,
    );
    assert.ok(!html.includes('data-mention-handle="Override"'));
    assert.ok(html.includes("@Override"));
    assert.ok(html.includes('data-mention-handle="local:alpha"'));
    assert.ok(html.includes('data-mention-handle="studio:alpha"'));
    assert.ok(html.includes('data-mention-handle="all"'));
  });

  it("does not turn @all into a pill in single-agent rooms", () => {
    const mentions = [{ handle: "alpha", id: "alpha", label: "Alpha", kind: "agent" as const }];
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <ChatMarkdown mentions={mentions}>{"Hello @all and @alpha."}</ChatMarkdown>
      </MemoryRouter>,
    );
    assert.ok(!html.includes('data-mention-handle="all"'));
    assert.ok(html.includes("@all"));
    assert.ok(html.includes('data-mention-handle="alpha"'));
  });

  it("highlights mentions affecting the viewer and @all while keeping other pings uniform", () => {
    const mentions = [
      { handle: "all", id: "all", label: "Everyone", kind: "all" as const, highlight: true },
      { handle: "igor", id: "igor", label: "Igor", kind: "user" as const, highlight: true },
      { handle: "teremec", id: "teremec", label: "teremec", kind: "user" as const },
      { handle: "slava-base", id: "slava-base", label: "slava-base", kind: "agent" as const },
    ];
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <ChatMarkdown mentions={mentions}>
          {"Hey @igor and @all, ask @teremec and @slava-base."}
        </ChatMarkdown>
      </MemoryRouter>,
    );
    assert.ok(
      html.includes(
        'data-mention-handle="igor" data-mention-kind="user" data-mention-highlight="true"',
      ),
    );
    assert.ok(
      html.includes(
        'data-mention-handle="all" data-mention-kind="all" data-mention-highlight="true"',
      ),
    );
    assert.ok(
      !html.includes(
        'data-mention-handle="teremec" data-mention-kind="user" data-mention-highlight="true"',
      ),
    );
    assert.ok(
      !html.includes(
        'data-mention-handle="slava-base" data-mention-kind="agent" data-mention-highlight="true"',
      ),
    );
  });
});

describe("ChatMarkdown image URL resolution", () => {
  it("rewrites internal ADI attachment and avatar image paths for local and remote sources", () => {
    const localHtml = renderToStaticMarkup(
      <MemoryRouter>
        <ChatMarkdown>
          {"![shot](/api/agents/attachment/att-1) ![me](/api/user/avatar/0123456789abcdef.jpg)"}
        </ChatMarkdown>
      </MemoryRouter>,
    );
    assert.ok(localHtml.includes('src="/api/app/agents/attachment/att-1"'));
    assert.ok(localHtml.includes('src="/api/app/user/avatar/0123456789abcdef.jpg"'));

    const remoteHtml = renderToStaticMarkup(
      <MemoryRouter>
        <ChatMarkdown source="hetzner-nosh">
          {"![shot](/api/agents/attachment/att-1) ![bot](/api/agents/avatar/0123456789abcdef.png)"}
        </ChatMarkdown>
      </MemoryRouter>,
    );
    assert.ok(remoteHtml.includes('src="/api/app/node/hetzner-nosh/api/agents/attachment/att-1"'));
    assert.ok(
      remoteHtml.includes(
        'src="/api/app/node/hetzner-nosh/api/agents/avatar/0123456789abcdef.png"',
      ),
    );
  });
});
