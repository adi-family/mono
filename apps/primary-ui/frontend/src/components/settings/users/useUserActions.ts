import { useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";

import {
  buildInviteRequest,
  settingsRequest,
  userInvitesKey,
  usersKey,
  type FleetInvite,
  type FleetInvites,
  type FleetState,
  type InviteDraft,
} from "../../../lib/users";

export function fullDate(unixSeconds: number) {
  return new Date(unixSeconds * 1000).toLocaleString();
}

export function useUserActions(source?: string) {
  const cache = useQueryClient();
  const fleetKey = usersKey(source);
  const invitesKey = userInvitesKey(source);
  const pending = useRef(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  async function writeFleet(
    label: string,
    path: string,
    body: unknown,
    message?: string,
  ): Promise<FleetState | null> {
    if (pending.current) return null;
    pending.current = true;
    setBusy(label);
    setError(null);
    setNotice(null);
    try {
      const state = await settingsRequest<FleetState>(source, path, body);
      await cache.cancelQueries({ queryKey: fleetKey });
      cache.setQueryData(fleetKey, state);
      if (message) setNotice(message);
      return state;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The request failed. Try again.");
      return null;
    } finally {
      pending.current = false;
      setBusy(null);
    }
  }

  async function mintInvite(draft: InviteDraft): Promise<FleetInvite | null> {
    if (pending.current) return null;
    pending.current = true;
    setBusy("invite");
    setError(null);
    setNotice(null);
    try {
      const invite = await settingsRequest<FleetInvite>(
        source,
        "/fleet/invite",
        buildInviteRequest(draft),
      );
      await cache.invalidateQueries({ queryKey: invitesKey });
      return invite;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not mint an invite.");
      return null;
    } finally {
      pending.current = false;
      setBusy(null);
    }
  }

  async function cancelInvite(nonce: string): Promise<FleetInvites | null> {
    if (pending.current) return null;
    pending.current = true;
    setBusy(`cancel:${nonce}`);
    setError(null);
    setNotice(null);
    try {
      const invites = await settingsRequest<FleetInvites>(source, "/fleet/invites/cancel", {
        nonce,
      });
      await cache.cancelQueries({ queryKey: invitesKey });
      cache.setQueryData(invitesKey, invites);
      setNotice("Invite cancelled.");
      return invites;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not cancel the invite.");
      return null;
    } finally {
      pending.current = false;
      setBusy(null);
    }
  }

  return {
    busy,
    error,
    notice,
    clear: () => {
      setError(null);
      setNotice(null);
    },
    mintInvite,
    cancelInvite,
    addGrant: (petname: string, grant: string) =>
      writeFleet(
        `grant:${petname}`,
        "/fleet/grants/add",
        { petname, grant },
        `Granted ${grant} to ${petname}.`,
      ),
    removeGrant: (petname: string, grant: string) =>
      writeFleet(
        `revoke:${petname}:${grant}`,
        "/fleet/grants/remove",
        { petname, grant },
        `Revoked ${grant} from ${petname}.`,
      ),
    saveInstructions: (petname: string, instructions: string) =>
      writeFleet(
        `instructions:${petname}`,
        "/fleet/instructions",
        { petname, instructions },
        instructions.trim()
          ? `Saved standing instructions for ${petname}.`
          : `Cleared standing instructions for ${petname}.`,
      ),
    rename: (petname: string, to: string) =>
      writeFleet(
        `rename:${petname}`,
        "/fleet/rename",
        { petname, to },
        `Renamed ${petname} to ${to}.`,
      ),
    unpair: (petname: string) =>
      writeFleet(`unpair:${petname}`, "/fleet/unpair", { petname }, `Unpaired ${petname}.`),
    acceptNickname: (petname: string) =>
      writeFleet(
        `nick-accept:${petname}`,
        "/fleet/nickname/accept",
        { petname },
        `Accepted nickname update for ${petname}.`,
      ),
    dismissNickname: (petname: string) =>
      writeFleet(
        `nick-dismiss:${petname}`,
        "/fleet/nickname/dismiss",
        { petname },
        `Dismissed nickname update for ${petname}.`,
      ),
  };
}

export type UserActions = ReturnType<typeof useUserActions>;
