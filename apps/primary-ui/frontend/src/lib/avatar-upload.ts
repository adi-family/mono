export const MAX_AVATAR_UPLOAD_BYTES = 2 * 1024 * 1024;
const TARGET_AVATAR_PX = 512;

export const AVATAR_EXT_TO_MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
};

export function inferAvatarMime(file: Pick<File, "type" | "name">): string {
  const declared = (file.type || "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (declared) return declared;
  const ext = file.name.split(".").pop()?.toLowerCase() ?? "";
  return AVATAR_EXT_TO_MIME[ext] ?? "";
}

export function assertUploadableAvatarMime(file: Pick<File, "type" | "name">): string {
  const mime = inferAvatarMime(file);
  if (!mime.startsWith("image/") || mime === "image/svg+xml") {
    throw new Error("Please choose a PNG, JPEG, WebP, or GIF image.");
  }
  return mime;
}

export async function prepareAvatarPayload(
  file: File,
): Promise<{ blob: Blob; contentType: string }> {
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

export async function uploadAvatarBlobToUrl(
  url: string,
  blob: Blob,
  contentType: string,
): Promise<{ avatar: string; avatar_url: string }> {
  const res = await fetch(url, {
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
