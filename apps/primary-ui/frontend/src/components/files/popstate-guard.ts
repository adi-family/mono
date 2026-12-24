/**
 * The tab's first listener for Back and Forward, so that it can keep them from the router's. It has
 * to be added before that one: for an event of the window itself, Chromium calls the listeners in
 * the order in which they were added, `capture` or not. The Files page is loaded long after the
 * router has mounted, so this module listens as soon as it is loaded, and FilesSidebar loads it with
 * the app.
 */
let guard: ((event: Event) => void) | undefined;

/** Sends Back and Forward through `listener` first, or straight to the router again without one. */
export function guardPopState(listener?: (event: Event) => void) {
  guard = listener;
}

/** For a window in which the router has not mounted yet. */
export function listenBeforeRouter(tab: EventTarget) {
  tab.addEventListener("popstate", (event) => guard?.(event));
}

if (typeof window !== "undefined") listenBeforeRouter(window);
