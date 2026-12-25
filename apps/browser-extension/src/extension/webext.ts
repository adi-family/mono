/**
 * Minimal cross-browser WebExtension API shim for Chrome MV3, Firefox MV3, and Safari Web
 * Extensions. Uses `globalThis.browser` when available (Firefox / Safari) and falls back to
 * `globalThis.chrome` (Chrome / Chromium).
 */

export interface ExtTab {
  id?: number;
  windowId?: number;
  url?: string;
}

export interface ExtMessageSender {
  tab?: ExtTab;
}

export interface WebExtApi {
  runtime: {
    id?: string;
    lastError?: { message?: string };
    sendMessage(message: unknown): Promise<unknown>;
    onMessage: {
      addListener(
        fn: (
          message: unknown,
          sender: ExtMessageSender,
          sendResponse: (response?: unknown) => void,
        ) => boolean | void | Promise<unknown>,
      ): void;
    };
    onInstalled?: {
      addListener(fn: () => void): void;
    };
  };
  tabs: {
    query(queryInfo: { active?: boolean; currentWindow?: boolean }): Promise<ExtTab[]>;
    sendMessage(tabId: number, message: unknown): Promise<unknown>;
    captureVisibleTab(windowId: number | undefined, options: { format: "png" }): Promise<string>;
    create(createProperties: { url: string }): Promise<ExtTab>;
  };
  scripting?: {
    executeScript(injection: { target: { tabId: number }; files: string[] }): Promise<unknown>;
  };
  storage?: {
    local: {
      get(keys: string | string[]): Promise<Record<string, unknown>>;
      set(items: Record<string, unknown>): Promise<void>;
    };
  };
  commands?: {
    onCommand: {
      addListener(fn: (command: string) => void): void;
    };
  };
  contextMenus?: {
    removeAll(callback?: () => void): void;
    create(props: { id: string; title: string; contexts: string[] }, callback?: () => void): void;
    onClicked: {
      addListener(fn: (info: { menuItemId: string | number }, tab?: ExtTab) => void): void;
    };
  };
}

interface RawGlobal {
  browser?: WebExtApi;
  chrome?: WebExtApi;
}

function promisify<T>(call: (cb: (result: T) => void) => unknown): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    try {
      const maybePromise = call((result: T) => {
        const err = (globalThis as unknown as RawGlobal).chrome?.runtime?.lastError;
        if (err) {
          reject(new Error(err.message || "Extension API error"));
          return;
        }
        resolve(result);
      });
      if (maybePromise && typeof (maybePromise as Promise<T>).then === "function") {
        (maybePromise as Promise<T>).then(resolve, reject);
      }
    } catch (error) {
      reject(error);
    }
  });
}

export function getExt(): WebExtApi {
  const g = globalThis as unknown as RawGlobal;
  if (g.browser?.runtime) return g.browser;
  if (g.chrome?.runtime) return g.chrome;
  throw new Error("WebExtension runtime API is unavailable");
}

export async function runtimeSendMessage<T = unknown>(message: unknown): Promise<T> {
  const ext = getExt();
  const g = globalThis as unknown as RawGlobal;
  if (g.browser?.runtime) {
    return (await ext.runtime.sendMessage(message)) as T;
  }
  return promisify<T>((cb) =>
    (ext.runtime.sendMessage as unknown as (msg: unknown, cb: (res: T) => void) => void)(
      message,
      cb,
    ),
  );
}

export async function tabsQueryActive(): Promise<ExtTab | undefined> {
  const ext = getExt();
  const g = globalThis as unknown as RawGlobal;
  if (g.browser?.tabs) {
    const tabs = await ext.tabs.query({ active: true, currentWindow: true });
    return tabs[0];
  }
  const tabs = await promisify<ExtTab[]>((cb) =>
    (
      ext.tabs.query as unknown as (
        q: { active: boolean; currentWindow: boolean },
        cb: (tabs: ExtTab[]) => void,
      ) => void
    )({ active: true, currentWindow: true }, cb),
  );
  return tabs[0];
}

export async function tabsSendMessage<T = unknown>(tabId: number, message: unknown): Promise<T> {
  const ext = getExt();
  const g = globalThis as unknown as RawGlobal;
  if (g.browser?.tabs) {
    return (await ext.tabs.sendMessage(tabId, message)) as T;
  }
  return promisify<T>((cb) =>
    (ext.tabs.sendMessage as unknown as (id: number, msg: unknown, cb: (res: T) => void) => void)(
      tabId,
      message,
      cb,
    ),
  );
}

export async function tabsCaptureVisible(windowId: number | undefined): Promise<string> {
  const ext = getExt();
  const g = globalThis as unknown as RawGlobal;
  if (g.browser?.tabs) {
    return ext.tabs.captureVisibleTab(windowId, { format: "png" });
  }
  return promisify<string>((cb) =>
    (
      ext.tabs.captureVisibleTab as unknown as (
        winId: number | undefined,
        opts: { format: "png" },
        cb: (dataUrl: string) => void,
      ) => void
    )(windowId, { format: "png" }, cb),
  );
}

export async function tabsCreate(url: string): Promise<void> {
  const ext = getExt();
  const g = globalThis as unknown as RawGlobal;
  if (g.browser?.tabs) {
    await ext.tabs.create({ url });
    return;
  }
  await promisify<ExtTab>((cb) =>
    (ext.tabs.create as unknown as (props: { url: string }, cb: (tab: ExtTab) => void) => void)(
      { url },
      cb,
    ),
  );
}

export async function scriptingInject(tabId: number, file: string): Promise<void> {
  const ext = getExt();
  if (!ext.scripting) {
    throw new Error("scripting API is unavailable in this browser");
  }
  const g = globalThis as unknown as RawGlobal;
  if (g.browser?.scripting) {
    await ext.scripting.executeScript({ target: { tabId }, files: [file] });
    return;
  }
  await promisify<unknown>((cb) =>
    (
      ext.scripting!.executeScript as unknown as (
        injection: { target: { tabId: number }; files: string[] },
        cb: (res: unknown) => void,
      ) => void
    )({ target: { tabId }, files: [file] }, cb),
  );
}

export async function storageGet<T = unknown>(key: string): Promise<T | null> {
  const ext = getExt();
  if (!ext.storage?.local) return null;
  const g = globalThis as unknown as RawGlobal;
  if (g.browser?.storage?.local) {
    const out = await ext.storage.local.get(key);
    return (out?.[key] as T | undefined) ?? null;
  }
  const out = await promisify<Record<string, unknown>>((cb) =>
    (
      ext.storage!.local.get as unknown as (
        k: string,
        cb: (res: Record<string, unknown>) => void,
      ) => void
    )(key, cb),
  );
  return (out?.[key] as T | undefined) ?? null;
}

export async function storageSet(key: string, value: unknown): Promise<void> {
  const ext = getExt();
  if (!ext.storage?.local) return;
  const g = globalThis as unknown as RawGlobal;
  if (g.browser?.storage?.local) {
    await ext.storage.local.set({ [key]: value });
    return;
  }
  await promisify<void>((cb) =>
    (ext.storage!.local.set as unknown as (items: Record<string, unknown>, cb: () => void) => void)(
      { [key]: value },
      cb,
    ),
  );
}
