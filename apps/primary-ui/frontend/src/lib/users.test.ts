import assert from "node:assert/strict";
import test from "node:test";

import {
  buildInviteRequest,
  emptyInviteDraft,
  filterUsers,
  fleetDashboardsKey,
  fleetReachKey,
  formatRelativeTime,
  formatRemaining,
  indexReachByNode,
  nodeAppHost,
  nodeAppUrl,
  normalizeRole,
  parseGrantsInput,
  petnameError,
  reachDisplay,
  shortKey,
  userInvitesKey,
  usersKey,
  type FleetNode,
} from "./users";

const makeNode = (overrides: Partial<FleetNode>): FleetNode => ({
  petname: "alice-laptop",
  key: "abcdefghijklmnopqrstuvwxyz123456",
  nickname: "Alice's MacBook",
  paired_at: 1_700_000_000,
  grants: ["http:app"],
  has_password: true,
  role: "member",
  active: false,
  ...overrides,
});

test("query keys isolate paired machines", () => {
  assert.deepEqual(usersKey(), ["settings-users", ""]);
  assert.deepEqual(usersKey("studio"), ["settings-users", "studio"]);
  assert.deepEqual(userInvitesKey(), ["settings-user-invites", ""]);
  assert.deepEqual(userInvitesKey("studio"), ["settings-user-invites", "studio"]);
});

test("shortKey matches Rust FleetNode::key_short", () => {
  assert.equal(shortKey("short-key"), "short-key");
  assert.equal(shortKey("1234567890123456"), "1234567890123456");
  assert.equal(shortKey("abcdefghijklmnopqrstuvwxyz123456"), "abcdefgh…3456");
});

test("petnameError validates lowercase DNS labels", () => {
  assert.equal(petnameError(""), null);
  assert.equal(petnameError("  "), null);
  assert.equal(petnameError("alice-laptop"), null);
  assert.equal(petnameError("a"), null);
  assert.ok(petnameError("Alice"));
  assert.ok(petnameError("-leading"));
  assert.ok(petnameError("bad_name"));
});

test("parseGrantsInput splits, trims, and deduplicates", () => {
  assert.deepEqual(parseGrantsInput("http:app, http:nosh  http:app\nhttp:*"), [
    "http:app",
    "http:nosh",
    "http:*",
  ]);
  assert.deepEqual(parseGrantsInput("   "), []);
});

test("buildInviteRequest omits empty fields and preserves role and grants", () => {
  assert.deepEqual(buildInviteRequest(emptyInviteDraft), {
    role: "member",
    grants: ["http:app"],
  });
  assert.deepEqual(
    buildInviteRequest({
      petname: " bob-phone ",
      username: " bob ",
      role: "admin",
      grants: "http:app, http:*",
      acl: { preset: "operator", allow: ["update:run"], deny: ["secrets:reveal"] },
    }),
    {
      role: "admin",
      petname: "bob-phone",
      username: "bob",
      grants: ["http:app", "http:*"],
      acl: { preset: "operator", allow: ["update:run"], deny: ["secrets:reveal"] },
    },
  );
  assert.deepEqual(
    buildInviteRequest({ petname: "", username: "", role: "member", grants: "", acl: {} }),
    {
      role: "member",
    },
  );
});

test("normalizeRole defaults anything other than member to admin", () => {
  assert.equal(normalizeRole("member"), "member");
  assert.equal(normalizeRole("MEMBER"), "member");
  assert.equal(normalizeRole("admin"), "admin");
  assert.equal(normalizeRole(undefined), "admin");
});

test("filterUsers matches petname, nickname, key, grants, labels, and role", () => {
  const nodes = [
    makeNode({
      petname: "alice-laptop",
      nickname: "Alice Mac",
      role: "member",
      grants: ["http:app"],
      labels: { team: "design" },
    }),
    makeNode({
      petname: "ops-box",
      nickname: "Ops Server",
      key: "zzzz9999888877776666",
      role: "admin",
      grants: ["http:*"],
    }),
  ];

  assert.equal(filterUsers(nodes, "", "all").length, 2);
  assert.deepEqual(
    filterUsers(nodes, "", "admin").map((n) => n.petname),
    ["ops-box"],
  );
  assert.deepEqual(
    filterUsers(nodes, "", "member").map((n) => n.petname),
    ["alice-laptop"],
  );
  assert.deepEqual(
    filterUsers(nodes, "design", "all").map((n) => n.petname),
    ["alice-laptop"],
  );
  assert.deepEqual(
    filterUsers(nodes, "zzzz9999", "all").map((n) => n.petname),
    ["ops-box"],
  );
});

test("formatRemaining and formatRelativeTime format durations cleanly", () => {
  assert.equal(formatRemaining(1000, 1000), "Expired");
  assert.equal(formatRemaining(1045, 1000), "45s");
  assert.equal(formatRemaining(1125, 1000), "2m 05s");
  assert.equal(formatRemaining(4660, 1000), "1h 1m");

  assert.equal(formatRelativeTime(null, 2000), "Never");
  assert.equal(formatRelativeTime(1980, 2000), "Just now");
  assert.equal(formatRelativeTime(1700, 2000), "5m ago");
  assert.equal(formatRelativeTime(2000 - 7200, 2000), "2h ago");
  assert.equal(formatRelativeTime(2000 - 86400 * 3, 2000), "3d ago");
});

test("fleet reach & dashboard helpers cover keys, labels, and node URLs", () => {
  assert.deepEqual(fleetReachKey(), ["settings-fleet-reach", ""]);
  assert.deepEqual(fleetReachKey("studio"), ["settings-fleet-reach", "studio"]);
  assert.deepEqual(fleetDashboardsKey(), ["settings-fleet-dashboards", ""]);
  assert.deepEqual(fleetDashboardsKey("studio"), ["settings-fleet-dashboards", "studio"]);

  assert.deepEqual(reachDisplay("reachable"), { variant: "success", label: "Reachable" });
  assert.deepEqual(reachDisplay("refused"), {
    variant: "warning",
    label: "Refuses this machine",
  });
  assert.deepEqual(reachDisplay("unreachable"), { variant: "destructive", label: "Unreachable" });
  assert.deepEqual(reachDisplay("mesh_off"), { variant: "destructive", label: "Mesh is off" });
  assert.deepEqual(reachDisplay(undefined), { variant: "muted", label: "Not checked" });

  assert.equal(nodeAppHost("studio"), "app.studio.n.adi");
  assert.equal(nodeAppUrl("studio"), "http://app.studio.n.adi/");
  assert.equal(nodeAppUrl("studio", "https:"), "https://app.studio.n.adi/");

  assert.deepEqual(
    indexReachByNode({
      nodes: [
        { node: "studio", reach: "reachable" },
        { node: "laptop", reach: "unreachable" },
      ],
    }),
    { studio: "reachable", laptop: "unreachable" },
  );
  assert.deepEqual(indexReachByNode(null), {});
});
