import { useEffect, useRef } from "react";

/**
 * Scrolls to the message that a link names, once for each time the link is opened. What arrives
 * after that leaves the reader alone.
 *
 * Returns whether the thread may follow its latest message (`autoScroll` of ChatThread). It may not
 * while a link is being opened: a thread at its end goes back there each time it is drawn, which
 * stops a smooth scroll that has not got away from the end yet, and a page that loads is drawn
 * several times in a row.
 */
export function useLinkedMessageScroll({
  link,
  settled,
  scroll,
}: {
  /** The room and the message, or "" while the room has no message that the address names. */
  link: string;
  /** Whether the server has answered since the room was opened. A saved copy can lack messages. */
  settled: boolean;
  scroll: () => void;
}): boolean {
  // Not a state: setting one would draw the thread again right after the scroll was started.
  const drawn = useRef({ link: "", settled: false });
  useEffect(() => {
    if (link && drawn.current.link !== link) scroll();
    drawn.current = { link, settled };
  }, [link, settled]);
  return !link || (drawn.current.link === link && drawn.current.settled);
}
