import type { AgentsQuery } from "../../graphql/generated/graphql";
import { IS_PRIMARY_APP } from "../app-api";
import { graphqlAgentsWire, isRemoteGraphqlUnavailable } from "../graphql-chat";
import { readSavedIn, writeSavedIn, type Saved, type SavedFamily } from "../saved-results";
import type { Agent } from "./types";
import { agentsOf, array, fromSaved, kept, object, request, type JsonObject } from "./wire";

const savedAgentLists: SavedFamily = { prefix: "adi.chat.agents.v1:", keep: 12 };

const agentFields = [
  "name",
  "running",
  "starred",
  "project",
  "avatar",
  "created_by",
  "runnable",
  "backend",
  "caps",
];

export function agentsFromGraphql(data: AgentsQuery, source?: string): Agent[] {
  return agentsOf(
    {
      agents: data.agents.map((a) => ({
        name: a.name,
        project: a.project,
        avatar: a.avatar,
        avatar_url: a.avatarUrl,
        created_by: a.createdBy,
        runnable: a.runnable,
        backend: a.backend,
        caps: a.caps,
        starred: a.starred,
        running: a.running,
        state: a.state,
        tags: a.tags,
      })),
    },
    source,
  );
}

export function agentsFromWire(data: unknown, source?: string): Agent[] {
  const obj = object(data);
  const agents = agentsOf(obj, source);
  // An agent's full definition is hundreds of times the few fields the chat reads.
  writeSavedIn(savedAgentLists, source ?? "", {
    agents: array(obj.agents).map((agent) => kept(agent, agentFields)),
  });
  return agents;
}

export async function getAgents(signal?: AbortSignal, source?: string): Promise<Agent[]> {
  let data: JsonObject;
  if (IS_PRIMARY_APP) {
    try {
      data = await graphqlAgentsWire(source, signal);
    } catch (cause) {
      if (isRemoteGraphqlUnavailable(source, cause)) {
        data = await request("/agents", signal, undefined, source);
      } else {
        throw cause;
      }
    }
  } else {
    data = await request("/agents", signal, undefined, source);
  }
  return agentsFromWire(data, source);
}

export function savedAgents(source?: string, storage?: Storage): Saved<Agent[]> | undefined {
  return readSavedIn(
    savedAgentLists,
    source ?? "",
    fromSaved((data) => agentsOf(data, source)),
    storage,
  );
}
