import { useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";

import { aclMeKey, type AclPolicy } from "../../../lib/acl";
import {
  buildInviteRequest,
  fleetDashboardsKey,
  fleetReachKey,
  settingsRequest,
  siblingsKey,
  userInvitesKey,
  usersKey,
  type FleetDashboards,
  type FleetInvite,
  type FleetInvites,
  type FleetJoinRef,
  type FleetJoined,
  type FleetReach,
  type FleetRole,
  type FleetState,
  type InviteDraft,
  type NodeServiceRef,
  type SiblingsMe,
  type UnlockNode,
} from "../../../lib/users";

export function fullDate(unixSeconds: number) {
  return new Date(unixSeconds * 1000).toLocaleString();
}

export function useUserActions(source?: string) {
  const cache = useQueryClient();
  const fleetKey = usersKey(source);
  const invitesKey = userInvitesKey(source);
  const reachKey = fleetReachKey(source);
  const dashboardsKey = fleetDashboardsKey(source);
  const mySiblingsKey = siblingsKey(source);
  const myAclKey = aclMeKey(source);
  const pending = useRef(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  async function writeFleet(
    label: string,
    path: string,
    body: unknown,
    message?: string,
    invalidateSources = false,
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
      if (invalidateSources) {
        await cache.invalidateQueries({ queryKey: dashboardsKey });
        await cache.invalidateQueries({ queryKey: reachKey });
      }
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

  async function joinFleet(token: string, grantBack: boolean): Promise<FleetJoined | null> {
    const trimmed = token.trim();
    if (!trimmed || pending.current) return null;
    pending.current = true;
    setBusy("join");
    setError(null);
    setNotice(null);
    try {
      const body: FleetJoinRef = { token: trimmed, grant_back: grantBack };
      const joined = await settingsRequest<FleetJoined>(source, "/fleet/join", body);
      await cache.cancelQueries({ queryKey: fleetKey });
      cache.setQueryData(fleetKey, joined.fleet);
      await cache.invalidateQueries({ queryKey: dashboardsKey });
      await cache.invalidateQueries({ queryKey: reachKey });
      return joined;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not join fleet.");
      return null;
    } finally {
      pending.current = false;
      setBusy(null);
    }
  }

  async function checkReach(): Promise<FleetReach | null> {
    if (pending.current) return null;
    pending.current = true;
    setBusy("reach");
    setError(null);
    try {
      const reach = await settingsRequest<FleetReach>(source, "/fleet/reach");
      await cache.cancelQueries({ queryKey: reachKey });
      cache.setQueryData(reachKey, reach);
      await cache.invalidateQueries({ queryKey: fleetKey });
      return reach;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not check node reachability.");
      return null;
    } finally {
      pending.current = false;
      setBusy(null);
    }
  }

  async function writeDashboards(
    label: string,
    path: string,
    body: unknown,
    message?: string,
  ): Promise<FleetDashboards | null> {
    if (pending.current) return null;
    pending.current = true;
    setBusy(label);
    setError(null);
    setNotice(null);
    try {
      const fresh = await settingsRequest<FleetDashboards>(source, path, body);
      await cache.cancelQueries({ queryKey: dashboardsKey });
      cache.setQueryData(dashboardsKey, fresh);
      if (message) setNotice(message);
      return fresh;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The request failed. Try again.");
      return null;
    } finally {
      pending.current = false;
      setBusy(null);
    }
  }

  async function unlockNode(
    node: string,
    password: string,
    username?: string,
  ): Promise<FleetDashboards | null> {
    const trimmedUser = username?.trim();
    const body: UnlockNode = {
      node: node.trim(),
      password,
      ...(trimmedUser ? { username: trimmedUser } : {}),
    };
    return writeDashboards(`unlock:${node}`, "/fleet/dashboards/unlock", body, `Unlocked ${node}.`);
  }

  async function allowNodeService(node: string, service: string): Promise<FleetDashboards | null> {
    const body: NodeServiceRef = { node: node.trim(), service: service.trim() };
    return writeDashboards(
      `allow:${node}:${service}`,
      "/fleet/dashboards/allow",
      body,
      `Granted http:${service} on ${node}.`,
    );
  }

  async function forgetNode(petname: string): Promise<FleetDashboards | null> {
    return writeDashboards(
      `forget:${petname}`,
      "/fleet/dashboards/forget",
      { petname },
      `Locked ${petname} and forgot its saved password.`,
    );
  }

  async function writeSiblings(
    label: string,
    path: string,
    body: unknown,
    message?: string,
  ): Promise<SiblingsMe | null> {
    if (pending.current) return null;
    pending.current = true;
    setBusy(label);
    setError(null);
    setNotice(null);
    try {
      const state = await settingsRequest<SiblingsMe>(source, path, body);
      await cache.cancelQueries({ queryKey: mySiblingsKey });
      cache.setQueryData(mySiblingsKey, state);
      await cache.invalidateQueries({ queryKey: fleetKey });
      await cache.invalidateQueries({ queryKey: myAclKey });
      await cache.invalidateQueries({ queryKey: ["app-chat"] });
      if (message) setNotice(message);
      return state;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The sibling update failed. Try again.");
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
    joinFleet,
    checkReach,
    unlockNode,
    allowNodeService,
    forgetNode,
    dropSource: (petname: string) =>
      writeFleet(
        `drop-source:${petname}`,
        "/fleet/sources/drop",
        { petname },
        `Stopped reading ${petname} as a source.`,
        true,
      ),
    dropViewer: (petname: string) =>
      writeFleet(
        `drop-viewer:${petname}`,
        "/fleet/viewers/drop",
        { petname },
        `Revoked viewer access for ${petname}.`,
        true,
      ),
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
    setRole: (petname: string, role: FleetRole) =>
      writeFleet(
        `role:${petname}`,
        "/fleet/role",
        { petname, role },
        `Updated role for ${petname} to ${role}.`,
      ),
    saveAcl: (petname: string, acl: AclPolicy, role?: FleetRole) =>
      writeFleet(
        `acl:${petname}`,
        "/fleet/acl",
        { petname, ...(role ? { role } : {}), acl },
        `Saved ACL policy for ${petname}.`,
      ),
    rename: (petname: string, to: string) =>
      writeFleet(
        `rename:${petname}`,
        "/fleet/rename",
        { petname, to },
        `Renamed ${petname} to ${to}.`,
        true,
      ),
    unpair: (petname: string) =>
      writeFleet(`unpair:${petname}`, "/fleet/unpair", { petname }, `Unpaired ${petname}.`, true),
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
    requestSibling: (target: string) =>
      writeSiblings(
        `sibling-request:${target}`,
        "/siblings/request",
        { target },
        `Requested sibling link with ${target}. Confirm on ${target} to activate.`,
      ),
    confirmSibling: (from: string) =>
      writeSiblings(
        `sibling-confirm:${from}`,
        "/siblings/confirm",
        { from },
        `Confirmed sibling link with ${from}. Chats and activity now sync across both machines.`,
      ),
    cancelSibling: (other: string) =>
      writeSiblings(
        `sibling-cancel:${other}`,
        "/siblings/cancel",
        { other },
        `Removed pending sibling request with ${other}.`,
      ),
    unlinkSibling: (member?: string) =>
      writeSiblings(
        `sibling-unlink:${member ?? "self"}`,
        "/siblings/unlink",
        member ? { member } : {},
        member ? `Unlinked ${member} from its sibling group.` : "Unlinked from sibling group.",
      ),
  };
}

export type UserActions = ReturnType<typeof useUserActions>;
