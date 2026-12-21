import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { AppChatError } from "./app-chat/types";
import {
  indexUserProfiles,
  isUnsupportedUserProfilesError,
  normalizeUsernameInput,
  resolveUserAvatarUrl,
  resolveUserDisplay,
  savedUserProfile,
  savedUserProfiles,
  validateUsernameDraft,
  type UserProfile,
} from "./user-profiles";

function memoryStorage(): Storage {
  const backing = new Map<string, string>();
  return {
    get length() {
      return backing.size;
    },
    clear: () => backing.clear(),
    getItem: (k: string) => backing.get(k) ?? null,
    key: (i: number) => Array.from(backing.keys())[i] ?? null,
    removeItem: (k: string) => {
      backing.delete(k);
    },
    setItem: (k: string, v: string) => {
      backing.set(k, v);
    },
  };
}

describe("user profiles helpers", () => {
  it("validates and normalizes custom usernames", () => {
    assert.equal(validateUsernameDraft(""), null);
    assert.equal(validateUsernameDraft("@Ihor.Dev_1"), null);
    assert.equal(normalizeUsernameInput("  @Ihor.Dev_1 "), "ihor.dev_1");
    assert.ok(validateUsernameDraft("all") !== null);
    assert.ok(validateUsernameDraft("@local") !== null);
    assert.ok(validateUsernameDraft(".bad") !== null);
    assert.ok(validateUsernameDraft("bad space") !== null);
    assert.ok(validateUsernameDraft("a".repeat(33)) !== null);
  });

  it("resolves local and remote uploaded user avatar URLs and presets", () => {
    assert.equal(
      resolveUserAvatarUrl("upload:0123456789abcdef.webp"),
      "/api/app/user/avatar/0123456789abcdef.webp",
    );
    assert.equal(
      resolveUserAvatarUrl("upload:0123456789abcdef.webp", "hetzner-nosh"),
      "/api/app/node/hetzner-nosh/api/user/avatar/0123456789abcdef.webp",
    );
    assert.equal(resolveUserAvatarUrl("upload:../secret.png"), null);
    assert.ok(resolveUserAvatarUrl("preset:cat_v1") !== null);
    assert.equal(resolveUserAvatarUrl(""), null);
  });

  it("resolves display names with fallback order display_name -> username -> fallback -> id", () => {
    const full: UserProfile = {
      id: "teremec",
      username: "slava",
      display_name: "Viacheslav Teremets",
      avatar: "upload:0123456789abcdef.webp",
      updated_at: 1,
    };
    assert.deepEqual(resolveUserDisplay("teremec", "Slava", full), {
      displayName: "Viacheslav Teremets",
      username: "slava",
      avatar: "upload:0123456789abcdef.webp",
    });
    assert.deepEqual(
      resolveUserDisplay("teremec", "Slava", { id: "teremec", username: "slava", updated_at: 1 }),
      {
        displayName: "slava",
        username: "slava",
      },
    );
    assert.deepEqual(resolveUserDisplay("teremec", "Slava", undefined), {
      displayName: "Slava",
    });

    const map = indexUserProfiles([full]);
    assert.equal(map.get("teremec")?.display_name, "Viacheslav Teremets");
  });

  it("restores saved single and list profiles per source", () => {
    const storage = memoryStorage();
    storage.setItem(
      "adi.user-profile.v1:hetzner-nosh",
      JSON.stringify({
        savedAt: 10,
        payload: { id: "igors-macbook-pro", username: "ihor", display_name: "Ihor", updated_at: 5 },
      }),
    );
    storage.setItem(
      "adi.user-profiles.list.v1:hetzner-nosh",
      JSON.stringify({
        savedAt: 10,
        payload: {
          profiles: [{ id: "teremec", username: "slava", display_name: "Slava", updated_at: 6 }],
        },
      }),
    );

    assert.equal(savedUserProfile("hetzner-nosh", storage)?.data.username, "ihor");
    assert.equal(savedUserProfiles("hetzner-nosh", storage)?.data[0]?.display_name, "Slava");
  });

  it("identifies older remote nodes lacking user profile endpoints", () => {
    assert.equal(
      isUnsupportedUserProfilesError(
        new AppChatError("infinity has no /api/user/profiles endpoint", 502),
      ),
      true,
    );
    assert.equal(isUnsupportedUserProfilesError(new AppChatError("Not found", 404)), true);
    assert.equal(isUnsupportedUserProfilesError(new AppChatError("Peer offline", 502)), false);
  });
});
