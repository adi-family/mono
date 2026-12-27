import { useEffect, useMemo, useRef } from "react";
import { useLocation, useNavigate, useSearchParams, type Location } from "react-router-dom";

import {
  hasSource,
  routeNode,
  selectedSources,
  withSource,
  type ChatSources,
} from "./app-chat-sources";
import type { MachineSourcesActions } from "./machine-sources";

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
  // Whenever the two differ, and not once per link: a click on a reference sets the choice before
  // the router leaves this address, and one that names no machine means the machine shown here.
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

/**
 * The machines a multi-source page shows: its own selection, with any `node` named by the current
 * address included when that address is opened. Toggling a machine off afterwards removes it
 * without the address re-adding it.
 */
export function useLinkedMachineSources(useSources: () => [ChatSources, MachineSourcesActions]): {
  sources: ChatSources;
  sourceList: (string | undefined)[];
  linkedSource: string | undefined;
} {
  const address = useLocation();
  const [searchParams] = useSearchParams();
  const linkedSource = routeNode(searchParams.get("node"));
  const [stored, { include }] = useSources();
  const addressId = `${address.pathname}${address.search}`;
  const syncedAddressRef = useRef<string | null>(null);
  const needsSync = Boolean(linkedSource && syncedAddressRef.current !== addressId);

  useEffect(() => {
    syncedAddressRef.current = addressId;
    if (linkedSource && !hasSource(stored, linkedSource)) {
      include(linkedSource);
    }
  }, [addressId, linkedSource, include]);

  const sources = useMemo(
    () =>
      needsSync && linkedSource && !hasSource(stored, linkedSource)
        ? withSource(stored, linkedSource)
        : stored,
    [needsSync, linkedSource, stored],
  );
  const sourceList = useMemo(() => selectedSources(sources), [sources]);

  return { sources, sourceList, linkedSource };
}
