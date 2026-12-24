import { useEffect } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";

/**
 * The machine a page shows: the one its address names in `node`, as a link from a chat or an app
 * does, else the page's own choice. The link's machine becomes that choice too: the picker and the
 * file tree read nothing else, and the addresses the page opens next mostly leave `node` out.
 */
export function useLinkedMachine(
  useChoice: () => [string | undefined, (source?: string) => void],
): string | undefined {
  const [searchParams] = useSearchParams();
  const linked = searchParams.get("node")?.trim() || undefined;
  const [chosen, choose] = useChoice();
  // Once per link, and not whenever the two differ: the router updates in a transition, so a pick
  // is rendered while the address still names the link's machine, which would then undo the pick.
  useEffect(() => {
    if (linked) choose(linked);
  }, [linked, choose]);
  return linked ?? chosen;
}

/** Takes `node` out of the address, so that a machine picked on a linked page is the one it shows. */
export function useDropLinkedMachine(): () => void {
  const { search, hash } = useLocation();
  const navigate = useNavigate();
  return () => {
    const params = new URLSearchParams(search);
    if (!params.has("node")) return;
    params.delete("node");
    // Not `setSearchParams`, which would lose the line a file link points at.
    navigate({ search: params.toString(), hash }, { replace: true });
  };
}
