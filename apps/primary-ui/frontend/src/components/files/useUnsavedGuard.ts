import { useContext, useEffect, useState } from "react";
import {
  matchPath,
  resolvePath,
  UNSAFE_NavigationContext,
  useLocation,
  type Path,
} from "react-router-dom";

import { readFilesSource, setFilesSource } from "../../lib/files-source";
import { requestedPath } from "./useRequestedPath";

/**
 * Keeps the open file's unsaved edits until somebody agrees to lose them. While there are any, the
 * browser asks before it closes or reloads the tab, and whatever would put something else on the
 * page waits: another file, another machine, another page. `asking` is true while something does,
 * and the page asks the question. What waits goes on as soon as the edits are discarded or saved,
 * and `stay` calls it off.
 *
 * This would be the router's `useBlocker`, but that needs a data router and the app has a
 * BrowserRouter. So the hook puts itself in front of the router's navigator, which every link and
 * every `navigate` goes through, and in front of the router's listener for Back and Forward.
 */
export function useUnsavedGuard({
  dirty,
  path,
  source,
  chosenSource,
}: {
  dirty: boolean;
  path: string;
  /** The machine that the open file is on. */
  source: string | undefined;
  /** The machine that the page is asked to show, another one once somebody has picked it. */
  chosenSource: string | undefined;
}) {
  const { navigator: router } = useContext(UNSAFE_NavigationContext);
  const address = useLocation();
  const [waiting, setWaiting] = useState<{ goOn: () => void; goBack: () => void } | null>(null);

  // Runs again for every address, as each has a place of its own in the tab's history.
  useEffect(() => {
    if (!dirty) return;
    const { state } = window.history;
    const { href } = window.location;
    const wait = (goOn: () => void) =>
      setWaiting({
        goOn,
        goBack() {
          const steps = state?.idx - window.history.state?.idx;
          if (steps) window.history.go(steps);
          // The router numbers only the entries that it makes, not those of links within the page.
          else if (window.location.href !== href) window.history.pushState(state, "", href);
        },
      });

    const leavesFile = (to: Pick<Path, "pathname" | "search">) => {
      const linked = new URLSearchParams(to.search).get("node")?.trim();
      return (
        !matchPath("/files/*", to.pathname) ||
        requestedPath(to).path !== path ||
        (linked || readFilesSource()) !== source
      );
    };

    const { push, replace } = router;
    const guarded =
      (go: typeof push): typeof push =>
      (to, ...rest) => {
        const goOn = () => go(to, ...rest);
        if (leavesFile(resolvePath(to))) wait(goOn);
        else goOn();
      };
    router.push = guarded(push);
    router.replace = guarded(replace);

    // The browser is there already when it reports Back or Forward. Only the router can wait.
    const onPopState = (event: Event) => {
      if (!leavesFile(window.location)) {
        setWaiting(null);
        return;
      }
      event.stopImmediatePropagation();
      wait(() => window.dispatchEvent(new Event("popstate")));
    };
    const onBeforeUnload = (event: Event) => event.preventDefault();
    window.addEventListener("popstate", onPopState, { capture: true });
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => {
      router.push = push;
      router.replace = replace;
      window.removeEventListener("popstate", onPopState, { capture: true });
      window.removeEventListener("beforeunload", onBeforeUnload);
    };
  }, [dirty, router, path, source, address]);

  useEffect(() => {
    if (dirty || !waiting) return;
    setWaiting(null);
    waiting.goOn();
  }, [dirty, waiting]);

  function stay() {
    setWaiting(null);
    setFilesSource(source);
    waiting?.goBack();
  }

  return { asking: dirty && (waiting !== null || chosenSource !== source), stay };
}
