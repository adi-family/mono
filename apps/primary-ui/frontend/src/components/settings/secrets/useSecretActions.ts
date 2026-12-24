import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";

import { copyText } from "../../../lib/copy-text";
import {
  oauthSecretBody,
  secretId,
  secretRef,
  secretsKey,
  type RevealedSecret,
  type Secret,
  type SecretsState,
  type SetSecret,
} from "../../../lib/secrets";
import { settingsRequest } from "../../../lib/settings-api";

export const secretsDescription =
  "Encrypted key-values this machine injects into runs as environment variables. The list shows names only; a value leaves the machine when you reveal or copy it.";

/** A revealed value is put away again on its own. */
const revealMs = 60_000;

export const fullDate = (unixSeconds: number) => new Date(unixSeconds * 1000).toLocaleString();

/**
 * Every write answers with the machine's fresh secret list, which replaces the cached one. A
 * revealed value is never cached: it lives in this hook's state, per secret, and is dropped
 * after a minute, when hidden, when the secret changes, and when the section closes.
 */
export function useSecretActions(source?: string) {
  const cache = useQueryClient();
  const pending = useRef(false);
  const carried = useRef(false);
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Which action the error came from, so a refused save is reported beside its own form.
  const [failed, setFailed] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [revealed, setRevealed] = useState<Record<string, string>>({});

  function hide(id: string) {
    const timer = timers.current.get(id);
    if (timer) clearTimeout(timer);
    timers.current.delete(id);
    setRevealed((current) =>
      id in current
        ? Object.fromEntries(Object.entries(current).filter(([key]) => key !== id))
        : current,
    );
  }
  useEffect(
    () => () => {
      for (const timer of timers.current.values()) clearTimeout(timer);
    },
    [],
  );

  async function run<T>(label: string, work: () => Promise<T>): Promise<T | null> {
    if (pending.current) return null;
    pending.current = true;
    setBusy(label);
    setError(null);
    setFailed(null);
    setNotice(null);
    try {
      return await work();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The request failed. Try again.");
      setFailed(label);
      return null;
    } finally {
      pending.current = false;
      setBusy(null);
    }
  }
  /**
   * A write on `machine`. It has no default, because `undefined` already names a machine, this one:
   * with a default, a sign-in started here is stored on whichever machine the page it returns to
   * shows.
   */
  async function write(
    label: string,
    path: string,
    body: unknown,
    machine: string | undefined,
  ): Promise<SecretsState | null> {
    return run(label, async () => {
      const state = await settingsRequest<SecretsState>(machine, path, body);
      await cache.cancelQueries({ queryKey: secretsKey(machine) });
      cache.setQueryData(secretsKey(machine), state);
      return state;
    });
  }
  const fetchValue = (secret: Secret) =>
    run(
      `reveal:${secretId(secret)}`,
      async () =>
        (await settingsRequest<RevealedSecret>(source, "/secrets/reveal", secretRef(secret))).value,
    );

  return {
    busy,
    error,
    notice,
    revealed,
    hide,
    /** The error, when it came from saving a value: the form that sent it shows it. */
    saveError: failed?.startsWith("set:") ? error : null,
    announce: (message: string, carry = false) => {
      carried.current = carry;
      setNotice(message);
    },
    fail: (message: string, carry = false) => {
      carried.current = carry;
      setFailed(null);
      setError(message);
    },
    clear: () => {
      setError(null);
      setFailed(null);
      setNotice(null);
    },
    /** The page moved to another view: a result message belongs to the view it was shown in. */
    moved: () => {
      if (carried.current) {
        carried.current = false;
        return;
      }
      setError(null);
      setFailed(null);
      setNotice(null);
    },
    set: async (body: SetSecret) => {
      const state = await write(`set:${secretId(body)}`, "/secrets/set", body, source);
      if (state) hide(secretId(body));
      return state;
    },
    setOAuth: async (machine: string | undefined, body: ReturnType<typeof oauthSecretBody>) => {
      const state = await write(`set:${secretId(body)}`, "/secrets/set-oauth", body, machine);
      // A refusal must not wait for a save form to show it: a return with a record has none, and the
      // form that asks for a missing record shows `error`.
      if (!state) setFailed(null);
      return state;
    },
    remove: async (secret: Secret) => {
      const state = await write(
        `remove:${secretId(secret)}`,
        "/secrets/remove",
        secretRef(secret),
        source,
      );
      if (state) hide(secretId(secret));
      return state;
    },
    refresh: async (secret: Secret) => {
      const state = await write(
        `refresh:${secretId(secret)}`,
        "/secrets/refresh",
        secretRef(secret),
        source,
      );
      if (state) hide(secretId(secret));
      return state;
    },
    reveal: async (secret: Secret) => {
      const id = secretId(secret);
      const value = await fetchValue(secret);
      if (value === null) return false;
      setRevealed((current) => ({ ...current, [id]: value }));
      const previous = timers.current.get(id);
      if (previous) clearTimeout(previous);
      timers.current.set(
        id,
        setTimeout(() => hide(id), revealMs),
      );
      return true;
    },
    /** Put the value on the clipboard without showing it. `null` when it could not be read. */
    copy: async (secret: Secret) => {
      const value = await fetchValue(secret);
      return value === null ? null : copyText(value);
    },
  };
}

export type SecretActions = ReturnType<typeof useSecretActions>;
