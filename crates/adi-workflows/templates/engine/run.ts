/**
 * The execution harness: one `bun` process per attempt, piping `ctx` checkpoints to the Rust host
 * over stdin/stdout as line-delimited JSON (see `@adi/workflows`' `createCtx` for the wire
 * protocol). Whatever a workflow prints goes to stderr instead (`claimStdout`). Spawned — not
 * detached, the host waits on it — by `crate::attempt`, once per attempt, never per checkpoint.
 *
 * `argv`: `[modulePath, inputJson]` — `modulePath` is the *pinned*, content-addressed copy of the
 * workflow file (never the live path: see `crate::pin`), `inputJson` the run's input, or empty
 * for none. Env: `ADI_RUN_ID`, `ADI_RUN_DIR`, `ADI_SLOT` (schedule runs only, else empty), and
 * `ADI_MARK_REQUESTS`, which is `1` from a host that can tell marked lines from what other programs
 * print (see `claimStdout`). The host of an older build does not set it, and takes every line for a
 * request.
 *
 * Exactly one of three terminal lines ends this process, always followed by `process.exit(0)` as
 * soon as it is out: `{"type":"result","value":…}` (the workflow returned, validated against its
 * own `output` shape), `{"type":"gave_up","reason":…}` (a `ctx.task`/`ctx.run`/`ctx.ask` step's
 * `TaskGaveUp` reached the top uncaught), or `{"type":"error","message":…}` (anything else
 * thrown — a bad `input`, a reused step key, a plain exception). A *fourth* possible line,
 * `{"type":"suspend"}`, means a checkpoint has nothing resolved yet: nothing wrong, just nothing
 * further to do this attempt. It is sent from inside that checkpoint, which does not return to the
 * workflow. The explicit `exit(0)` after every one of these matters: an open stdin reader otherwise
 * keeps `bun` alive even with nothing left to read or write.
 *
 * Seeded by the platform from `crates/adi-workflows/templates/engine/run.ts`; local edits are
 * overwritten on the next start.
 */

import * as client from "@adi/workflows";

const { Suspend, TaskGaveUp, createCtx } = client;

// A client that an older build has seeded does not have `claimStdout`. It writes its requests to
// `process.stdout`, which then has to stay what it is.
const stdout = client.claimStdout?.(process.env.ADI_MARK_REQUESTS === "1") ?? process.stdout;

/** A pipe takes 64 KB at once, and `process.exit` drops what it has not taken yet, so this waits for
 * the whole line to be out. It never resolves, and whoever calls it has to await it: the body would
 * otherwise start on an input that was just refused. (`throw await` is for the compiler, where it
 * has to see that nothing follows.) */
function done(message: Record<string, unknown>): Promise<never> {
  const line = `${JSON.stringify(message)}\n`;
  return new Promise(() => stdout.write(line, () => process.exit(0)));
}

function fail(message: string): Promise<never> {
  return done({ type: "error", message });
}

const [modulePath, inputJson] = process.argv.slice(2);
const runId = process.env.ADI_RUN_ID ?? "";
const dir = process.env.ADI_RUN_DIR ?? "";
const slot = process.env.ADI_SLOT ?? "";

if (!modulePath || !runId) {
  await fail(
    "usage: bun run run.ts <pinned-module-path> [input-json] (env ADI_RUN_ID, ADI_RUN_DIR)",
  );
}

let mod: Record<string, unknown>;
try {
  mod = await import(modulePath);
} catch (err) {
  throw await fail(
    `couldn't import the workflow module: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`,
  );
}

let input: unknown;
try {
  input = inputJson ? JSON.parse(inputJson) : undefined;
} catch (err) {
  await fail(
    `couldn't parse the run's input JSON: ${err instanceof Error ? err.message : String(err)}`,
  );
}

const inputShape = mod.input as
  { safeParse?: (v: unknown) => { success: boolean; data?: unknown; error?: unknown } } | undefined;
if (inputShape?.safeParse) {
  const parsed = inputShape.safeParse(input);
  if (!parsed.success) {
    await fail(`input did not match the workflow's declared shape: ${parsed.error}`);
  }
  input = parsed.data;
}

const body = mod.default as
  { run?: (ctx: unknown, input: unknown) => Promise<unknown> } | undefined;
if (!body || typeof body.run !== "function") {
  throw await fail("the workflow file has no default workflow(...) export");
}

const ctx = createCtx({ runId, dir, slot, suspend: () => done({ type: "suspend" }) });

try {
  let output = await body.run(ctx, input);
  const outputShape = mod.output as
    | { safeParse?: (v: unknown) => { success: boolean; data?: unknown; error?: unknown } }
    | undefined;
  if (outputShape?.safeParse) {
    const parsed = outputShape.safeParse(output);
    if (!parsed.success) {
      await fail(`output did not match the workflow's declared shape: ${parsed.error}`);
    }
    output = parsed.data;
  }
  // JSON has no form for `undefined`, a function or a symbol, and the host takes no line without a
  // `value` for a result.
  await done({ type: "result", value: JSON.stringify(output) === undefined ? null : output });
} catch (err) {
  if (err instanceof Suspend) {
    // From a client that an older build has seeded, which knows no `suspend`.
    await done({ type: "suspend" });
  } else if (err instanceof TaskGaveUp) {
    await done({ type: "gave_up", reason: err.reason });
  } else {
    await fail(err instanceof Error ? (err.stack ?? err.message) : String(err));
  }
}
