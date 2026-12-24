import { useEffect } from "react";
import { useLocation, useNavigate, useSearchParams, type Location } from "react-router-dom";

/**
 * The address a pick is leaving. The router renders the next one in a transition, so the pick is
 * rendered first with this one, which still names the link's machine.
 */
let leaving: Location | undefined;

/**
 * The machine a page shows: the one its address names in `node`, as a link from a chat or an app
 * does, else the page's own choice. The link's machine becomes that choice too: the picker and the
 * file tree read nothing else, and the addresses the page opens next mostly leave `node` out.
 */
export function useLinkedMachine(
  useChoice: () => [string | undefined, (source?: string) => void],
): string | undefined {
  const address = useLocation();
  const [searchParams] = useSearchParams();
  const linked = searchParams.get("node")?.trim() || undefined;
  const [chosen, choose] = useChoice();
  // Whenever the two differ, and not once per link: a ⌘-click on a reference to another machine
  // sets the choice for the tab it opens, and this page would move there once its address drops
  // `node`.
  useEffect(() => {
    if (linked && chosen !== linked && address !== leaving) choose(linked);
  }, [linked, chosen, choose, address]);
  return linked ?? chosen;
}

/** Takes `node` out of the address, so that a machine picked on a linked page is the one it shows. */
export function useDropLinkedMachine(): () => void {
  const address = useLocation();
  const navigate = useNavigate();
  return () => {
    const params = new URLSearchParams(address.search);
    if (!params.has("node")) return;
    params.delete("node");
    leaving = address;
    // Not `setSearchParams`, which would lose the line a file link points at.
    navigate({ search: params.toString(), hash: address.hash }, { replace: true });
  };
}
