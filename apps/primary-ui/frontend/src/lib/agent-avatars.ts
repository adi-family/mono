import { appApiBase } from "./app-api";
import catV1 from "../assets/agent-avatars/cat_v1.webp";
import crocodileV1 from "../assets/agent-avatars/crocodile_v1.webp";
import dogV1 from "../assets/agent-avatars/dog_v1.webp";
import dragonV1 from "../assets/agent-avatars/dragon_v1.webp";
import horseV1 from "../assets/agent-avatars/horse_v1.webp";
import jellyfishV1 from "../assets/agent-avatars/jellyfish_v1.webp";
import owlV1 from "../assets/agent-avatars/owl_v1.webp";
import rabbitV1 from "../assets/agent-avatars/rabbit_v1.webp";
import rabbitV2 from "../assets/agent-avatars/rabbit_v2.webp";
import snakeV1 from "../assets/agent-avatars/snake_v1.webp";
import spiderV1 from "../assets/agent-avatars/spider_v1.webp";
import turtleV1 from "../assets/agent-avatars/turtle_v1.webp";
import turtleV2 from "../assets/agent-avatars/turtle_v2.webp";

export interface PredefinedAgentAvatar {
  id: string;
  value: string;
  label: string;
  src: string;
}

export const PREDEFINED_AGENT_AVATARS: readonly PredefinedAgentAvatar[] = [
  { id: "cat_v1", value: "preset:cat_v1", label: "Cat", src: catV1 },
  { id: "dog_v1", value: "preset:dog_v1", label: "Dog", src: dogV1 },
  { id: "owl_v1", value: "preset:owl_v1", label: "Owl", src: owlV1 },
  { id: "dragon_v1", value: "preset:dragon_v1", label: "Dragon", src: dragonV1 },
  { id: "horse_v1", value: "preset:horse_v1", label: "Horse", src: horseV1 },
  { id: "rabbit_v1", value: "preset:rabbit_v1", label: "Rabbit", src: rabbitV1 },
  { id: "rabbit_v2", value: "preset:rabbit_v2", label: "Rabbit 2", src: rabbitV2 },
  { id: "turtle_v1", value: "preset:turtle_v1", label: "Turtle", src: turtleV1 },
  { id: "turtle_v2", value: "preset:turtle_v2", label: "Turtle 2", src: turtleV2 },
  { id: "crocodile_v1", value: "preset:crocodile_v1", label: "Crocodile", src: crocodileV1 },
  { id: "snake_v1", value: "preset:snake_v1", label: "Snake", src: snakeV1 },
  { id: "spider_v1", value: "preset:spider_v1", label: "Spider", src: spiderV1 },
  { id: "jellyfish_v1", value: "preset:jellyfish_v1", label: "Jellyfish", src: jellyfishV1 },
] as const;

const PRESET_BY_VALUE = new Map(PREDEFINED_AGENT_AVATARS.map((item) => [item.value, item]));

export const MAX_AVATAR_UPLOAD_BYTES = 2 * 1024 * 1024;
const TARGET_AVATAR_PX = 512;

export function resolveAgentAvatarUrl(avatar?: string | null, source?: string): string | null {
  const trimmed = avatar?.trim();
  if (!trimmed) return null;
  const preset = PRESET_BY_VALUE.get(trimmed);
  if (preset) return preset.src;
  if (trimmed.startsWith("upload:")) {
    const file = trimmed.slice("upload:".length);
    if (!file || file.includes("/") || file.includes("..")) return null;
    return `${appApiBase(source)}/agents/avatar/${encodeURIComponent(file)}`;
  }
  return null;
}

export function predefinedAvatarLabel(avatar?: string | null): string | null {
  if (!avatar) return null;
  return PRESET_BY_VALUE.get(avatar.trim())?.label ?? null;
}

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

async function prepareAvatarPayload(file: File): Promise<{ blob: Blob; contentType: string }> {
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

  // Center-crop and scale static raster uploads to 512x512 so avatars stay small and sharp.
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

    // Preserve alpha for PNG/WebP; fall back to JPEG if WebP encoding is unavailable.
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

export async function uploadAgentAvatar(
  file: File,
  source?: string,
): Promise<{ avatar: string; avatar_url: string }> {
  const mime = inferAvatarMime(file);
  if (!mime.startsWith("image/") || mime === "image/svg+xml") {
    throw new Error("Please choose a PNG, JPEG, WebP, or GIF image.");
  }
  const { blob, contentType } = await prepareAvatarPayload(file);
  const res = await fetch(`${appApiBase(source)}/agents/avatar`, {
    method: "POST",
    headers: { "Content-Type": contentType },
    body: blob,
  });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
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

export async function setAgentAvatar(
  agentName: string,
  avatar: string | null,
  source?: string,
): Promise<unknown> {
  const res = await fetch(`${appApiBase(source)}/agents/avatar/set`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: agentName, avatar: avatar ?? "" }),
  });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    // Non-JSON error body handled below.
  }
  if (!res.ok) {
    throw new Error(
      typeof json.error === "string" && json.error
        ? json.error
        : `Could not update avatar (${res.status})`,
    );
  }
  return json;
}
