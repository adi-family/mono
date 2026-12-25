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
  syncUserProfileToNode,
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

  it("syncs local avatar bytes and profile to a paired node and falls back on 409 username conflict", async () => {
    const calls: Array<{ url: string; method: string; contentType?: string; body?: string }> = [];
    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        const headers = new Headers(init?.headers);
        const contentType = headers.get("content-type") ?? undefined;
        calls.push({
          url,
          method,
          contentType,
          body: typeof init?.body === "string" ? init.body : undefined,
        });

        if (url === "/api/app/user/avatar/0123456789abcdef.jpg") {
          return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), {
            status: 200,
            headers: { "Content-Type": "image/jpeg" },
          });
        }
        if (url === "/api/app/node/hetzner-nosh/api/user/avatar") {
          return Response.json({
            ok: true,
            avatar: "upload:0123456789abcdef.jpg",
            avatar_url: "/api/user/avatar/0123456789abcdef.jpg",
          });
        }
        if (url === "/api/app/node/hetzner-nosh/api/user/profile") {
          const body = JSON.parse(String(init?.body ?? "{}"));
          if (body.username === "taken") {
            return Response.json({ ok: false, error: "username already taken" }, { status: 409 });
          }
          return Response.json({
            id: "igors-macbook-pro",
            display_name: body.display_name,
            username: body.username ?? "existing",
            avatar: body.avatar,
            updated_at: 42,
          });
        }
        return Response.json({ ok: false, error: "unexpected" }, { status: 404 });
      }) as typeof fetch;

      const result = await syncUserProfileToNode(
        {
          display_name: "Ihor",
          username: "taken",
          avatar: "upload:0123456789abcdef.jpg",
        },
        "hetzner-nosh",
      );
      assert.equal(result.status, "synced");
      if (result.status === "synced") {
        assert.equal(result.profile.avatar, "upload:0123456789abcdef.jpg");
        assert.match(result.note ?? "", /taken/);
      }
      assert.equal(calls[0]?.url, "/api/app/user/avatar/0123456789abcdef.jpg");
      assert.equal(calls[1]?.url, "/api/app/node/hetzner-nosh/api/user/avatar");
      assert.equal(calls[1]?.contentType, "image/jpeg");
      assert.equal(calls[2]?.url, "/api/app/node/hetzner-nosh/api/user/profile");
      assert.equal(calls[3]?.url, "/api/app/node/hetzner-nosh/api/user/profile");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
