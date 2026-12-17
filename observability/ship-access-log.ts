#!/usr/bin/env bun
/**
 * Lightweight JSONL tailer that ships ~/.adi/mono/access-log/access-*.jsonl
 * into VictoriaLogs (/insert/jsonline). Tracks byte offsets per file so restarts
 * never duplicate or drop lines.
 */
import {
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  statSync,
  writeFileSync,
  closeSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const ADI_DIR = process.env.ADI_DIR ?? join(homedir(), ".adi");
const LOG_DIR = process.env.ADI_ACCESS_LOG_DIR ?? join(ADI_DIR, "mono", "access-log");
const VL_BASE = (process.env.VICTORIALOGS_URL ?? "http://victorialogs.adi").replace(/\/+$/, "");
const INSERT_URL = `${VL_BASE}/insert/jsonline?_stream_fields=kind,source,host&_time_field=_time&_msg_field=_msg`;
const STATE_PATH = resolve(process.env.SHIPPER_STATE_PATH ?? "./data/shipper-state.json");
const POLL_MS = Number(process.env.SHIPPER_POLL_MS ?? "1000");
const MAX_CHUNK_BYTES = 512 * 1024;

type Offsets = Record<string, number>;

function loadOffsets(): Offsets {
  try {
    return JSON.parse(readFileSync(STATE_PATH, "utf8")) as Offsets;
  } catch {
    return {};
  }
}

function saveOffsets(offsets: Offsets): void {
  mkdirSync(resolve(STATE_PATH, ".."), { recursive: true });
  writeFileSync(STATE_PATH, JSON.stringify(offsets, null, 2));
}

async function flushFile(filePath: string, fileName: string, offsets: Offsets): Promise<boolean> {
  const size = statSync(filePath).size;
  let offset = offsets[fileName] ?? 0;
  if (offset > size) {
    offset = 0; // file was truncated/rotated
  }
  if (offset === size) {
    return false;
  }

  const toRead = Math.min(size - offset, MAX_CHUNK_BYTES);
  const buf = Buffer.alloc(toRead);
  const fd = openSync(filePath, "r");
  try {
    readSync(fd, buf, 0, toRead, offset);
  } finally {
    closeSync(fd);
  }

  // Only ship up to the last complete newline so partial writes are never sent.
  const lastNewline = buf.lastIndexOf(0x0a);
  if (lastNewline === -1) {
    return false;
  }

  const payload = buf.subarray(0, lastNewline + 1);
  const res = await fetch(INSERT_URL, {
    method: "POST",
    headers: { "content-type": "application/stream+json" },
    body: payload,
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`VictoriaLogs HTTP ${res.status}: ${body.slice(0, 200)}`);
  }

  offsets[fileName] = offset + lastNewline + 1;
  return true;
}

async function tick(offsets: Offsets): Promise<void> {
  if (!existsSync(LOG_DIR)) {
    return;
  }
  const files = readdirSync(LOG_DIR)
    .filter((f) => f.startsWith("access-") && f.endsWith(".jsonl"))
    .sort();

  let changed = false;
  for (const name of files) {
    try {
      while (await flushFile(join(LOG_DIR, name), name, offsets)) {
        changed = true;
      }
    } catch (err) {
      console.error(
        `[access-log-shipper] ${name}: ${err instanceof Error ? err.message : String(err)}`,
      );
      break;
    }
  }
  if (changed) {
    saveOffsets(offsets);
  }
}

console.log(`[access-log-shipper] watching ${LOG_DIR} -> ${INSERT_URL}`);
const offsets = loadOffsets();
setInterval(() => {
  void tick(offsets);
}, POLL_MS);
void tick(offsets);
