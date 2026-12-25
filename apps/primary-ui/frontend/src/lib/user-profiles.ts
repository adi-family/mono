import { appApiBase } from "./app-api";
import { MAX_AVATAR_UPLOAD_BYTES, resolveAgentAvatarUrl } from "./agent-avatars";
import { AppChatError } from "./app-chat/types";
import { array, fromSaved, number, object, request, text, type JsonObject } from "./app-chat/wire";
import { sourceKey } from "./app-chat-sources";
import { readSaved, writeSaved, type Saved } from "./saved-results";

export interface UserProfile {
  id: string;
  username?: string;
  display_name?: string;
  avatar?: string;
  avatar_url?: string;
  updated_at: number;
}

export interface UpdateUserProfilePayload {
  username?: string;
  display_name?: string;
  avatar?: string;
}

const TARGET_AVATAR_PX = 512;
const RESERVED_USERNAMES = new Set(["all", "everyone", "here", "system", "local"]);
const EXT_TO_MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
};

function inferAvatarMime(file: Pick<File, "type" | "name">): string {
  const declared = (file.type || "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (declared) return declared;
  const ext = file.name.split(".").pop()?.toLowerCase() ?? "";
  return EXT_TO_MIME[ext] ?? "";
}

function optionalText(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function savedProfileKey(source?: string): string {
  return `adi.user-profile.v1:${sourceKey(source)}`;
}

function savedProfilesListKey(source?: string): string {
  return `adi.user-profiles.list.v1:${sourceKey(source)}`;
}

function profileOf(value: unknown): UserProfile {
  const item = object(value);
  const username = optionalText(item.username);
  const displayName = optionalText(item.display_name);
  const avatar = optionalText(item.avatar);
  const avatarUrl = optionalText(item.avatar_url);
  return {
    id: text(item.id) || "local",
    ...(username ? { username } : {}),
    ...(displayName ? { display_name: displayName } : {}),
    ...(avatar ? { avatar } : {}),
    ...(avatarUrl ? { avatar_url: avatarUrl } : {}),
    updated_at: number(item.updated_at),
  };
}

function profilesListFromWire(data: JsonObject): UserProfile[] {
  return array(data.profiles).map(profileOf);
}

export function isUnsupportedUserProfilesError(error: unknown): boolean {
  if (!(error instanceof AppChatError)) return false;
  return (
    error.status === 404 ||
    error.status === 501 ||
    /has no \/api\/user\/(profile|profiles|avatar) endpoint/i.test(error.message)
  );
}

/**
 * Resolve a `UserProfile.avatar` value (`preset:<id>` or `upload:<hash>.<ext>`) into an
 * `<img src>` URL for `source`.
 */
export function resolveUserAvatarUrl(avatar?: string | null, source?: string): string | null {
  const trimmed = avatar?.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("preset:")) {
    return resolveAgentAvatarUrl(trimmed, source);
  }
  if (trimmed.startsWith("upload:")) {
    const file = trimmed.slice("upload:".length);
    if (!file || file.includes("/") || file.includes("..")) return null;
    return `${appApiBase(source)}/user/avatar/${encodeURIComponent(file)}`;
  }
  return null;
}

/** Validate a custom `@username` draft on the client (mirrors server validation). */
export function validateUsernameDraft(raw: string): string | null {
  const trimmed = raw.trim().replace(/^@+/, "").trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (lower.length > 32) return "Username must be at most 32 characters.";
  if (!/^[a-z0-9]/.test(lower)) return "Username must start with a letter or number.";
  if (!/^[a-z0-9._-]+$/.test(lower)) {
    return "Use only lowercase letters, numbers, dots, hyphens, or underscores.";
  }
  if (RESERVED_USERNAMES.has(lower)) return `@${lower} is reserved.`;
  return null;
}

export function normalizeUsernameInput(raw: string): string {
  return raw.trim().replace(/^@+/, "").trim().toLowerCase();
}

export function indexUserProfiles(
  profiles: readonly UserProfile[] | undefined,
): ReadonlyMap<string, UserProfile> {
  const map = new Map<string, UserProfile>();
  for (const profile of profiles ?? []) {
    const key = profile.id.trim().toLowerCase();
    if (key) map.set(key, profile);
  }
  return map;
}

export function resolveUserDisplay(
  id: string,
  fallbackLabel?: string,
  profile?: UserProfile,
): { displayName: string; username?: string; avatar?: string } {
  const displayName =
    profile?.display_name?.trim() || profile?.username?.trim() || fallbackLabel?.trim() || id;
  return {
    displayName,
    ...(profile?.username ? { username: profile.username } : {}),
    ...(profile?.avatar ? { avatar: profile.avatar } : {}),
  };
}

export async function getUserProfile(signal?: AbortSignal, source?: string): Promise<UserProfile> {
  const raw = await request("/user/profile", signal, undefined, source);
  const profile = profileOf(raw);
  writeSaved(savedProfileKey(source), profile);
  return profile;
}

export function savedUserProfile(
  source?: string,
  storage?: Storage,
): Saved<UserProfile> | undefined {
  return readSaved(savedProfileKey(source), fromSaved(profileOf), storage);
}

export async function listUserProfiles(
  signal?: AbortSignal,
  source?: string,
): Promise<UserProfile[]> {
  try {
    const raw = await request("/user/profiles", signal, undefined, source);
    const profiles = profilesListFromWire(raw);
    writeSaved(savedProfilesListKey(source), { profiles });
    return profiles;
  } catch (error) {
    if (source && isUnsupportedUserProfilesError(error)) {
      return [];
    }
    throw error;
  }
}

export function savedUserProfiles(
  source?: string,
  storage?: Storage,
): Saved<UserProfile[]> | undefined {
  return readSaved(savedProfilesListKey(source), fromSaved(profilesListFromWire), storage);
}

export async function saveUserProfile(
  payload: UpdateUserProfilePayload,
  source?: string,
): Promise<UserProfile> {
  const body: JsonObject = {};
  if (payload.username !== undefined) body.username = payload.username;
  if (payload.display_name !== undefined) body.display_name = payload.display_name;
  if (payload.avatar !== undefined) body.avatar = payload.avatar;
  const raw = await request("/user/profile", undefined, body, source);
  const profile = profileOf(raw);
  writeSaved(savedProfileKey(source), profile);
  return profile;
}

async function prepareUserAvatarPayload(file: File): Promise<{ blob: Blob; contentType: string }> {
  const mime = inferAvatarMime(file);
  if (mime === "image/gif") {
    if (file.size > MAX_AVATAR_UPLOAD_BYTES) {
      throw new Error("GIF avatar is larger than 2 MB.");
    }
    return { blob: file, contentType: "image/gif" };
  }

  const isDirectlyUploadable =
    (mime === "image/png" ||
      mime === "image/jpeg" ||
      mime === "image/jpg" ||
      mime === "image/webp") &&
    file.size <= MAX_AVATAR_UPLOAD_BYTES;

  if (typeof createImageBitmap !== "function") {
    if (isDirectlyUploadable) {
      return { blob: file, contentType: mime === "image/jpg" ? "image/jpeg" : mime };
    }
    throw new Error("Avatar image is too large (max 2 MB).");
  }

  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch (err) {
    if (isDirectlyUploadable) {
      return { blob: file, contentType: mime === "image/jpg" ? "image/jpeg" : mime };
    }
    throw err instanceof Error ? err : new Error("Could not decode avatar image.");
  }

  try {
    const side = Math.min(bitmap.width, bitmap.height);
    const sx = Math.floor((bitmap.width - side) / 2);
    const sy = Math.floor((bitmap.height - side) / 2);
    const out = Math.min(side, TARGET_AVATAR_PX);
    const canvas = document.createElement("canvas");
    canvas.width = out;
    canvas.height = out;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      if (isDirectlyUploadable) {
        return { blob: file, contentType: mime === "image/jpg" ? "image/jpeg" : mime };
      }
      throw new Error("Could not prepare image in this browser.");
    }
    ctx.drawImage(bitmap, sx, sy, side, side, 0, 0, out, out);

    const encode = (type: string, quality?: number) =>
      new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, type, quality));

    const webp = await encode("image/webp", 0.88);
    if (webp && webp.type === "image/webp" && webp.size <= MAX_AVATAR_UPLOAD_BYTES) {
      return { blob: webp, contentType: "image/webp" };
    }
    const fallbackType = mime === "image/png" ? "image/png" : "image/jpeg";
    const fallback = await encode(fallbackType, 0.88);
    if (!fallback) {
      if (isDirectlyUploadable) {
        return { blob: file, contentType: mime === "image/jpg" ? "image/jpeg" : mime };
      }
      throw new Error("Could not encode avatar image.");
    }
    if (fallback.size > MAX_AVATAR_UPLOAD_BYTES) {
      throw new Error("Avatar image is too large (max 2 MB).");
    }
    return { blob: fallback, contentType: fallback.type || fallbackType };
  } finally {
    bitmap.close();
  }
}

/** Upload already-encoded raster avatar bytes directly to `source` without re-encoding. */
export async function uploadUserAvatarBlob(
  blob: Blob,
  contentType: string,
  source?: string,
): Promise<{ avatar: string; avatar_url: string }> {
  const res = await fetch(`${appApiBase(source)}/user/avatar`, {
    method: "POST",
    headers: { "Content-Type": contentType },
    body: blob,
  });
  const raw = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  } catch {
    // Non-JSON error body handled below.
  }
  if (!res.ok || typeof json.avatar !== "string") {
    throw new Error(
      typeof json.error === "string" && json.error
        ? json.error
        : `Avatar upload failed (${res.status})`,
    );
  }
  return {
    avatar: json.avatar,
    avatar_url: typeof json.avatar_url === "string" ? json.avatar_url : "",
  };
}

export async function uploadUserAvatar(
  file: File,
  source?: string,
): Promise<{ avatar: string; avatar_url: string }> {
  const mime = inferAvatarMime(file);
  if (!mime.startsWith("image/") || mime === "image/svg+xml") {
    throw new Error("Please choose a PNG, JPEG, WebP, or GIF image.");
  }
  const { blob, contentType } = await prepareUserAvatarPayload(file);
  return uploadUserAvatarBlob(blob, contentType, source);
}

export type ProfileNodeSyncResult =
  | { node: string; status: "synced"; profile: UserProfile; note?: string }
  | { node: string; status: "unsupported" }
  | { node: string; status: "error"; error: string };

/**
 * Copy a local profile (including uploaded avatar bytes, without lossy re-encoding) to a paired
 * remote server. If the username is already taken on that server (409), still syncs avatar and
 * display name so the user's avatar works there too.
 */
export async function syncUserProfileToNode(
  localProfile: Pick<UserProfile, "display_name" | "username" | "avatar">,
  targetNode: string,
): Promise<ProfileNodeSyncResult> {
  try {
    let nextAvatar = localProfile.avatar?.trim() ?? "";
    if (nextAvatar.startsWith("upload:")) {
      const localUrl = resolveUserAvatarUrl(nextAvatar, undefined);
      if (!localUrl) {
        return { node: targetNode, status: "error", error: "Invalid local avatar reference." };
      }
      const res = await fetch(localUrl);
      if (!res.ok) {
        return {
          node: targetNode,
          status: "error",
          error: `Could not read local avatar (${res.status}).`,
        };
      }
      const blob = await res.blob();
      const ext = nextAvatar.split(".").pop()?.toLowerCase() ?? "";
      const contentType =
        (res.headers.get("content-type") || blob.type || "").split(";")[0]?.trim().toLowerCase() ||
        EXT_TO_MIME[ext] ||
        "image/jpeg";
      const uploaded = await uploadUserAvatarBlob(blob, contentType, targetNode);
      nextAvatar = uploaded.avatar;
    }

    const displayName = localProfile.display_name?.trim() ?? "";
    const username = localProfile.username?.trim() ?? "";
    try {
      const profile = await saveUserProfile(
        {
          display_name: displayName,
          username,
          avatar: nextAvatar,
        },
        targetNode,
      );
      return { node: targetNode, status: "synced", profile };
    } catch (error) {
      if (error instanceof AppChatError && error.status === 409 && username) {
        const profile = await saveUserProfile(
          {
            display_name: displayName,
            avatar: nextAvatar,
          },
          targetNode,
        );
        return {
          node: targetNode,
          status: "synced",
          profile,
          note: `@${username} is taken on ${targetNode}; synced avatar and display name`,
        };
      }
      throw error;
    }
  } catch (error) {
    if (isUnsupportedUserProfilesError(error)) {
      return { node: targetNode, status: "unsupported" };
    }
    return {
      node: targetNode,
      status: "error",
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
