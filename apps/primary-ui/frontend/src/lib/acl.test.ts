import assert from "node:assert/strict";
import test from "node:test";

import {
  addPolicyRule,
  effectiveAllowed,
  getExplicitOverride,
  inheritedAllowed,
  normalizePolicy,
  permissionPatternMatches,
  policiesEqual,
  removePolicyRule,
  setExplicitOverride,
  type AclCatalog,
} from "./acl";

const catalog: AclCatalog = {
  domains: [
    { id: "update", label: "Updates", description: "Updates" },
    { id: "apps", label: "Apps", description: "Apps" },
    { id: "secrets", label: "Secrets", description: "Secrets" },
  ],
  permissions: [
    { id: "update:read", domain: "update", label: "Read", description: "", risk: "low" },
    { id: "update:run", domain: "update", label: "Run", description: "", risk: "high" },
    { id: "apps:launch", domain: "apps", label: "Launch", description: "", risk: "medium" },
    { id: "secrets:reveal", domain: "secrets", label: "Reveal", description: "", risk: "critical" },
  ],
  presets: [
    { id: "admin", label: "Admin", description: "", rules: ["*"] },
    { id: "operator", label: "Operator", description: "", rules: ["update:*", "apps:*"] },
    { id: "member", label: "Member", description: "", rules: ["apps:launch"] },
    { id: "viewer", label: "Viewer", description: "", rules: ["update:read"] },
  ],
};

test("permissionPatternMatches handles exact, domain wildcard, and global wildcard", () => {
  assert.equal(permissionPatternMatches("*", "update:run"), true);
  assert.equal(permissionPatternMatches("update:*", "update:run"), true);
  assert.equal(permissionPatternMatches("update:*", "apps:launch"), false);
  assert.equal(permissionPatternMatches("update:run", "update:run"), true);
  assert.equal(permissionPatternMatches("update:run", "update:read"), false);
});

test("effectiveAllowed applies deny-overrides-allow-overrides-preset", () => {
  assert.equal(effectiveAllowed("member", {}, catalog, "update:run"), false);
  assert.equal(effectiveAllowed("member", {}, catalog, "apps:launch"), true);
  assert.equal(effectiveAllowed("member", { allow: ["update:*"] }, catalog, "update:run"), true);
  assert.equal(
    effectiveAllowed(
      "member",
      { allow: ["update:*"], deny: ["update:run"] },
      catalog,
      "update:run",
    ),
    false,
  );
  assert.equal(
    effectiveAllowed("admin", { deny: ["secrets:reveal"] }, catalog, "secrets:reveal"),
    false,
  );
  assert.equal(effectiveAllowed("member", { preset: "operator" }, catalog, "update:run"), true);
  assert.equal(inheritedAllowed("member", { preset: "viewer" }, catalog, "apps:launch"), false);
});

test("setExplicitOverride and add/remove rules maintain normalized policies", () => {
  let policy = setExplicitOverride({}, "update:run", "allow");
  assert.equal(getExplicitOverride(policy, "update:run"), "allow");
  assert.deepEqual(normalizePolicy(policy).allow, ["update:run"]);

  policy = setExplicitOverride(policy, "update:run", "deny");
  assert.equal(getExplicitOverride(policy, "update:run"), "deny");
  assert.deepEqual(normalizePolicy(policy).allow, []);
  assert.deepEqual(normalizePolicy(policy).deny, ["update:run"]);

  policy = addPolicyRule(policy, "allow", "apps:launch@nosh");
  assert.deepEqual(normalizePolicy(policy).allow, ["apps:launch@nosh"]);

  policy = removePolicyRule(policy, "apps:launch@nosh");
  policy = setExplicitOverride(policy, "update:run", "inherit");
  assert.equal(policiesEqual(policy, {}), true);
});
