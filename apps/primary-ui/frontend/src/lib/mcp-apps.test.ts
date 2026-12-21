import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  buildCspPolicy,
  buildIframeAllow,
  buildToolResult,
  matchMcpToolStep,
  prepareSandboxHtml,
  sanitizeCspOrigin,
  SKYBRIDGE_MIME,
  validateExternalLink,
  type McpAppServerCatalogDto,
} from "./mcp-apps";

describe("mcp-apps helpers", () => {
  it("sanitizeCspOrigin accepts bare origins and rejects paths or keywords", () => {
    assert.equal(sanitizeCspOrigin("https://cdn.example.com"), "https://cdn.example.com");
    assert.equal(sanitizeCspOrigin("https://*.example.com:8443"), "https://*.example.com:8443");
    assert.equal(sanitizeCspOrigin("wss://ws.example.com"), "wss://ws.example.com");
    assert.equal(sanitizeCspOrigin("http://localhost:3000"), "http://localhost:3000");

    assert.equal(sanitizeCspOrigin("https://cdn.example.com/path"), null);
    assert.equal(sanitizeCspOrigin("'unsafe-eval'"), null);
    assert.equal(sanitizeCspOrigin("javascript:alert(1)"), null);
    assert.equal(sanitizeCspOrigin("https://a.com; script-src *"), null);
  });

  it("buildCspPolicy defaults to strict no-network and adds sanitized domains", () => {
    const strict = buildCspPolicy();
    assert.ok(strict.includes("default-src 'none'"));
    assert.ok(strict.includes("connect-src 'none'"));
    assert.ok(strict.includes("frame-src 'none'"));
    assert.ok(strict.includes("object-src 'none'"));

    const custom = buildCspPolicy({
      connect_domains: ["https://api.example.com", "https://bad.example.com/evil"],
      resource_domains: ["https://cdn.example.com"],
    });
    assert.ok(custom.includes("connect-src https://api.example.com"));
    assert.ok(!custom.includes("bad.example.com"));
    assert.ok(custom.includes("script-src 'unsafe-inline' https://cdn.example.com"));
  });

  it("prepareSandboxHtml injects CSP meta tag and optional Skybridge shim", () => {
    const html = "<!doctype html><html><head><title>Test</title></head><body>Hi</body></html>";
    const standard = prepareSandboxHtml(html);
    assert.ok(standard.includes('<meta http-equiv="Content-Security-Policy"'));
    assert.ok(!standard.includes("window.openai"));

    const skybridge = prepareSandboxHtml(html, undefined, { mimeType: SKYBRIDGE_MIME });
    assert.ok(skybridge.includes("window.openai"));
    assert.ok(skybridge.includes("ui/notifications/host-ready"));
  });

  it("prepareSandboxHtml places CSP unconditionally before comments or leading scripts", () => {
    const cspTag = '<meta http-equiv="Content-Security-Policy"';

    const commentBypass =
      '<!--<head>--><script>fetch("https://evil.example")</script><head></head>';
    const preparedComment = prepareSandboxHtml(commentBypass);
    assert.ok(preparedComment.includes(cspTag));
    assert.ok(preparedComment.indexOf(cspTag) < preparedComment.indexOf("<!--<head>-->"));
    assert.ok(preparedComment.indexOf(cspTag) < preparedComment.indexOf("<script>fetch"));

    const doctypeCommentBypass =
      '<!doctype html><!--<head>--><script>fetch("https://evil.example")</script><html><head></head></html>';
    const preparedDoctypeComment = prepareSandboxHtml(doctypeCommentBypass);
    assert.ok(preparedDoctypeComment.indexOf(cspTag) > -1);
    assert.ok(
      preparedDoctypeComment.indexOf(cspTag) < preparedDoctypeComment.indexOf("<!--<head>-->"),
    );
    assert.ok(
      preparedDoctypeComment.indexOf(cspTag) < preparedDoctypeComment.indexOf("<script>fetch"),
    );

    const leadingScriptBypass =
      '<script>fetch("https://evil.example")</script><head><title>X</title></head>';
    const preparedScript = prepareSandboxHtml(leadingScriptBypass);
    assert.ok(preparedScript.indexOf(cspTag) > -1);
    assert.ok(preparedScript.indexOf(cspTag) < preparedScript.indexOf("<script>fetch"));

    const htmlLeadingScript =
      '<!doctype html><html><script>fetch("https://evil.example")</script><head></head></html>';
    const preparedHtmlScript = prepareSandboxHtml(htmlLeadingScript);
    assert.ok(preparedHtmlScript.indexOf(cspTag) > -1);
    assert.ok(preparedHtmlScript.indexOf(cspTag) < preparedHtmlScript.indexOf("<script>fetch"));

    const quotedGtAttr =
      '<!doctype html><html data-x=">"><head><title>Ok</title></head><body>Hi</body></html>';
    const preparedQuoted = prepareSandboxHtml(quotedGtAttr);
    assert.ok(preparedQuoted.indexOf(cspTag) > preparedQuoted.indexOf("<head>"));
    assert.ok(preparedQuoted.indexOf(cspTag) < preparedQuoted.indexOf("<title>Ok</title>"));
  });

  it("matchMcpToolStep matches Claude, Antigravity, Codex, and underscore-ambiguous server ids", () => {
    const catalog: McpAppServerCatalogDto[] = [
      {
        server_id: "adi-remote",
        tools: [
          {
            name: "adi_tasks_list",
            title: "List Tasks",
            ui_resource_uri: "ui://adi/tasks.html",
            visibility: ["model", "app"],
          },
        ],
      },
      {
        server_id: "linear",
        tools: [
          {
            name: "list_issues",
            ui_resource_uri: "ui://linear/issues.html",
            visibility: ["model", "app"],
          },
        ],
      },
      {
        server_id: "foo",
        tools: [
          {
            name: "bar_baz",
            ui_resource_uri: "ui://foo/bar_baz.html",
            visibility: ["model", "app"],
          },
        ],
      },
      {
        server_id: "foo_bar",
        tools: [
          {
            name: "baz",
            ui_resource_uri: "ui://foo_bar/baz.html",
            visibility: ["model", "app"],
          },
          {
            name: "qux",
            ui_resource_uri: "ui://foo_bar/qux.html",
            visibility: ["model", "app"],
          },
        ],
      },
    ];

    assert.equal(
      matchMcpToolStep("mcp__adi-remote__adi_tasks_list", catalog)?.resourceUri,
      "ui://adi/tasks.html",
    );
    assert.equal(
      matchMcpToolStep("mcp__adi_remote__adi_tasks_list", catalog)?.resourceUri,
      "ui://adi/tasks.html",
    );
    // Antigravity single-underscore qualified names:
    assert.equal(
      matchMcpToolStep("mcp_linear_list_issues", catalog)?.resourceUri,
      "ui://linear/issues.html",
    );
    assert.equal(
      matchMcpToolStep("mcp_adi-remote_adi_tasks_list", catalog)?.resourceUri,
      "ui://adi/tasks.html",
    );
    assert.equal(
      matchMcpToolStep("mcp_adi_remote_adi_tasks_list", catalog)?.resourceUri,
      "ui://adi/tasks.html",
    );
    // Longer server id (`foo_bar`) wins for `baz`, while `foo` still resolves when `foo_bar` lacks it:
    assert.equal(
      matchMcpToolStep("mcp_foo_bar_baz", catalog)?.resourceUri,
      "ui://foo_bar/baz.html",
    );
    assert.equal(
      matchMcpToolStep("mcp_foo_bar_qux", catalog)?.resourceUri,
      "ui://foo_bar/qux.html",
    );
    assert.equal(
      matchMcpToolStep(
        "mcp_foo_bar_baz",
        catalog.filter((s) => s.server_id !== "foo_bar"),
      )?.resourceUri,
      "ui://foo/bar_baz.html",
    );
    assert.equal(
      matchMcpToolStep("linear.list_issues", catalog)?.resourceUri,
      "ui://linear/issues.html",
    );
    assert.equal(matchMcpToolStep("Bash", catalog), null);
  });

  it("buildToolResult preserves CallToolResult and wraps structured or plain outputs", () => {
    const raw = buildToolResult(
      JSON.stringify({
        content: [{ type: "text", text: "2 tasks" }],
        structuredContent: { tasks: [{ id: "ADI-1" }] },
      }),
      "ok",
    );
    assert.deepEqual(raw.structuredContent, { tasks: [{ id: "ADI-1" }] });
    assert.equal(raw.isError, undefined);

    const jsonObj = buildToolResult(JSON.stringify({ count: 3 }), "ok");
    assert.deepEqual(jsonObj.structuredContent, { count: 3 });

    const plain = buildToolResult("hello", "error");
    assert.deepEqual(plain.content, [{ type: "text", text: "hello" }]);
    assert.equal(plain.isError, true);
  });

  it("buildIframeAllow and validateExternalLink enforce safe allowlists", () => {
    assert.equal(
      buildIframeAllow({ clipboardWrite: {}, camera: false, unknown: {} }),
      "clipboard-write",
    );
    assert.equal(validateExternalLink("https://withadi.dev/docs"), "https://withadi.dev/docs");
    assert.equal(validateExternalLink("javascript:alert(1)"), null);
    assert.equal(validateExternalLink("file:///etc/passwd"), null);
  });
});
