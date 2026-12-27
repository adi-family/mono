import { useEffect, useMemo, useState } from "react";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "react-router-dom";

import type { Agent } from "../../lib/app-chat";
import { errorText } from "../../lib/app-chat-errors";
import { isLaunchable } from "../../lib/app-chat-model";
import { chatQueryKeys } from "../../lib/app-chat-queries";
import { sourceKey, sourceName } from "../../lib/app-chat-sources";
import {
  createCustomChat,
  customChatHref,
  deleteCustomChat,
  normalizeParticipantsForHub,
  participantKey,
  removeSavedCustomChat,
  updateCustomChat,
  type CustomChatParticipant,
  type CustomChatRoom,
} from "../../lib/custom-chats";
import {
  getUserProfile,
  indexUserProfiles,
  listUserProfiles,
  resolveUserDisplay,
  savedUserProfile,
  savedUserProfiles,
  type UserProfile,
} from "../../lib/user-profiles";
import { loadUsers, usersKey } from "../../lib/users";

export interface CandidateParticipantItem {
  participant: CustomChatParticipant;
  unavailable?: boolean;
  avatar?: string;
  avatarSource?: string;
  online?: boolean;
}

export function useCustomChatParticipants({
  roomId,
  source,
  room,
  roomDataParticipants,
  newChatAgents,
  fleetNodes,
  sourceNodes,
  savingMeta,
  setSavingMeta,
  setSendError,
}: {
  roomId: string;
  source?: string;
  room: CustomChatRoom | undefined;
  roomDataParticipants: readonly CustomChatParticipant[] | undefined;
  newChatAgents: readonly Agent[];
  fleetNodes: readonly { node: string; locked?: boolean }[];
  sourceNodes: readonly string[];
  savingMeta: boolean;
  setSavingMeta: (saving: boolean) => void;
  setSendError: (err: string | null) => void;
}) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const [managingParticipants, setManagingParticipants] = useState(false);
  const [participantSearch, setParticipantSearch] = useState("");

  useEffect(() => {
    setManagingParticipants(false);
    setParticipantSearch("");
  }, [roomId, source]);

  const isSingleUserRoom =
    (roomDataParticipants?.length === 1 && roomDataParticipants[0]?.kind === "user") ||
    (roomDataParticipants?.length === 2 && roomDataParticipants.every((p) => p.kind === "user"));

  const memberUserSources = useMemo<Array<string | undefined>>(() => {
    if (source) return [source];
    const list: Array<string | undefined> = [undefined];
    const seen = new Set<string>();
    for (const entry of fleetNodes) {
      if (!entry.locked && entry.node && !seen.has(entry.node)) {
        seen.add(entry.node);
        list.push(entry.node);
      }
    }
    const locked = new Set(fleetNodes.filter((n) => n.locked).map((n) => n.node));
    for (const node of sourceNodes) {
      if (node && !locked.has(node) && !seen.has(node)) {
        seen.add(node);
        list.push(node);
      }
    }
    return list;
  }, [source, fleetNodes, sourceNodes]);

  const pairedMachinePetnames = useMemo(
    () => new Set(fleetNodes.map((entry) => entry.node.toLowerCase())),
    [fleetNodes],
  );

  const memberFleetUsersResults = useQueries({
    queries: memberUserSources.map((userSource) => ({
      queryKey: usersKey(userSource),
      queryFn: loadUsers(userSource),
      enabled: managingParticipants || (isSingleUserRoom && userSource === source),
      staleTime: 15_000,
      retry: false,
    })),
  });
  const fleetUsersQuery = memberFleetUsersResults[0];

  const memberProfilesResults = useQueries({
    queries: memberUserSources.map((userSource) => ({
      queryKey: chatQueryKeys.userProfiles(userSource),
      queryFn: ({ signal }: { signal: AbortSignal }) => listUserProfiles(signal, userSource),
      enabled: userSource === source || managingParticipants,
      staleTime: 30_000,
      refetchInterval: userSource === source ? 30_000 : false,
      retry: false,
      initialData: () => savedUserProfiles(userSource)?.data,
      initialDataUpdatedAt: () => savedUserProfiles(userSource)?.savedAt,
    })),
  });
  const userProfilesQuery = memberProfilesResults[0];

  const memberProfilesBySource = useMemo(() => {
    const map = new Map<string, ReadonlyMap<string, UserProfile>>();
    memberUserSources.forEach((userSource, idx) => {
      map.set(sourceKey(userSource), indexUserProfiles(memberProfilesResults[idx]?.data));
    });
    return map;
  }, [memberUserSources, memberProfilesResults]);

  // Fallback for own avatar in remote rooms when the user uploaded an avatar locally before syncing.
  const localProfileQuery = useQuery({
    queryKey: chatQueryKeys.userProfile(undefined),
    queryFn: ({ signal }) => getUserProfile(signal, undefined),
    enabled: source !== undefined,
    staleTime: 30_000,
    retry: false,
    initialData: () => savedUserProfile(undefined)?.data,
    initialDataUpdatedAt: () => savedUserProfile(undefined)?.savedAt,
  });
  const localAvatarFallback = source !== undefined ? localProfileQuery.data?.avatar : undefined;

  const profilesById = useMemo(
    () => indexUserProfiles(userProfilesQuery.data),
    [userProfilesQuery.data],
  );

  const candidateParticipants = useMemo<CandidateParticipantItem[]>(() => {
    const q = participantSearch.trim().toLowerCase();
    const seen = new Set<string>();
    const list: CandidateParticipantItem[] = [];

    const liveAgentKeys = new Set<string>();
    for (const agent of newChatAgents) {
      if (!isLaunchable(agent)) continue;
      // Remote room hubs store their own local agents with `source: undefined` and cannot
      // directly address agents on our local machine by local name.
      if (source && agent.source !== source) continue;
      const participantSource = source ? undefined : agent.source;
      const label = agent.displayName ?? agent.name;
      const participant: CustomChatParticipant = {
        kind: "agent",
        id: agent.name,
        label,
        ...(participantSource ? { source: participantSource } : {}),
      };
      const key = participantKey(participant);
      liveAgentKeys.add(key);
      if (
        q &&
        !`${label} ${agent.name} ${agent.source ?? ""} ${sourceName(agent.source)}`
          .toLowerCase()
          .includes(q)
      ) {
        continue;
      }
      if (seen.has(key)) continue;
      seen.add(key);
      list.push({ participant });
    }

    const liveUserKeys = new Set<string>();
    const userCandidates: Array<{
      participant: CustomChatParticipant;
      avatar?: string;
      avatarSource?: string;
      online?: boolean;
      hasProfile: boolean;
      isLocalServer: boolean;
    }> = [];
    memberUserSources.forEach((userSource, idx) => {
      const profiles = memberProfilesBySource.get(sourceKey(userSource));
      for (const node of memberFleetUsersResults[idx]?.data?.nodes ?? []) {
        const profile = profiles?.get(node.petname.toLowerCase());
        const fallbackLabel = node.nickname.trim() || node.petname;
        const resolved = resolveUserDisplay(node.petname, fallbackLabel, profile);
        const participantSource = source ? undefined : userSource;
        const participant: CustomChatParticipant = {
          kind: "user",
          id: node.petname,
          label: resolved.displayName,
          ...(participantSource ? { source: participantSource } : {}),
        };
        const key = participantKey(participant);
        liveUserKeys.add(key);
        if (
          q &&
          !`${resolved.displayName} ${resolved.username ?? ""} ${node.nickname} ${node.petname} ${userSource ?? ""} ${sourceName(userSource)}`
            .toLowerCase()
            .includes(q)
        ) {
          continue;
        }
        if (seen.has(key)) continue;
        seen.add(key);
        userCandidates.push({
          participant,
          avatar: resolved.avatar,
          avatarSource: userSource,
          online: Boolean(node.active),
          hasProfile: Boolean(profile?.display_name || profile?.username || profile?.avatar),
          isLocalServer: !userSource && pairedMachinePetnames.has(node.petname.toLowerCase()),
        });
      }
    });
    userCandidates.sort((left, right) => {
      const onlineDiff = Number(Boolean(right.online)) - Number(Boolean(left.online));
      if (onlineDiff !== 0) return onlineDiff;
      const profileDiff = Number(right.hasProfile) - Number(left.hasProfile);
      if (profileDiff !== 0) return profileDiff;
      const serverDiff = Number(left.isLocalServer) - Number(right.isLocalServer);
      if (serverDiff !== 0) return serverDiff;
      return left.participant.label.localeCompare(right.participant.label);
    });
    for (const item of userCandidates) {
      list.push({
        participant: item.participant,
        avatar: item.avatar,
        avatarSource: item.avatarSource,
        online: item.online,
      });
    }

    // Always include existing room participants so offline, deleted, or non-launchable members
    // can still be viewed and removed.
    for (const existing of room?.participants ?? []) {
      const key = participantKey(existing);
      if (seen.has(key)) continue;
      if (
        q &&
        !`${existing.label} ${existing.id} ${existing.source ?? ""} ${sourceName(existing.source)}`
          .toLowerCase()
          .includes(q)
      ) {
        continue;
      }
      seen.add(key);
      const isLive = existing.kind === "agent" ? liveAgentKeys.has(key) : liveUserKeys.has(key);
      list.unshift({ participant: existing, unavailable: !isLive });
    }

    return list;
  }, [
    newChatAgents,
    memberUserSources,
    memberFleetUsersResults,
    memberProfilesBySource,
    pairedMachinePetnames,
    participantSearch,
    room?.participants,
    source,
  ]);

  async function handleToggleParticipant(participant: CustomChatParticipant) {
    if (!room || savingMeta) return;
    const key = participantKey(participant);
    const exists = room.participants.some((p) => participantKey(p) === key);
    const nextParticipants = exists
      ? room.participants.filter((p) => participantKey(p) !== key)
      : [...room.participants, participant];
    if (nextParticipants.length === 0) return;
    setSavingMeta(true);
    setSendError(null);
    try {
      // If adding a user from a remote hub `H` into an empty local room whose participants all
      // belong to `H`, move the room onto `H` so the invited teammate can access and reply in it.
      if (
        !source &&
        !exists &&
        participant.kind === "user" &&
        participant.source &&
        room.messages.length === 0 &&
        nextParticipants.every((p) => p.source === participant.source)
      ) {
        const targetHub = participant.source;
        const migrated = await createCustomChat(
          {
            title: room.title,
            participants: normalizeParticipantsForHub(nextParticipants, targetHub),
          },
          targetHub,
        );
        await deleteCustomChat(room.id, undefined).catch(() => {});
        removeSavedCustomChat(room.id, undefined);
        queryClient.setQueryData(chatQueryKeys.customChat(migrated.room.id, targetHub), migrated);
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: chatQueryKeys.customChats(undefined) }),
          queryClient.invalidateQueries({ queryKey: chatQueryKeys.customChats(targetHub) }),
        ]);
        navigate(customChatHref(migrated.room.id, targetHub), { replace: true });
        return;
      }

      const updated = await updateCustomChat(
        { id: room.id, participants: nextParticipants },
        source,
      );
      queryClient.setQueryData(chatQueryKeys.customChat(room.id, source), updated);
      void queryClient.invalidateQueries({ queryKey: chatQueryKeys.customChats(source) });
    } catch (error) {
      setSendError(errorText(error));
    } finally {
      setSavingMeta(false);
    }
  }

  const fleetUsersStatus = {
    isPending: memberFleetUsersResults.some((r) => r.isPending),
    allError: memberFleetUsersResults.length > 0 && memberFleetUsersResults.every((r) => r.isError),
    firstError: memberFleetUsersResults.find((r) => r.isError)?.error,
    refetchAll: () => {
      for (const r of memberFleetUsersResults) void r.refetch();
    },
  };

  return {
    managingParticipants,
    setManagingParticipants,
    participantSearch,
    setParticipantSearch,
    fleetUsersQuery,
    fleetUsersStatus,
    profilesById,
    localAvatarFallback,
    candidateParticipants,
    handleToggleParticipant,
  };
}
