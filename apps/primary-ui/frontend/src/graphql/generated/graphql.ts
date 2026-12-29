/* eslint-disable */
import type { DocumentTypeDecoration } from "@graphql-typed-document-node/core";
/** Internal type. DO NOT USE DIRECTLY. */
type Exact<T extends { [key: string]: unknown }> = { [K in keyof T]: T[K] };
/** Internal type. DO NOT USE DIRECTLY. */
export type Incremental<T> =
  T | { [P in keyof T]?: P extends " $fragmentName" | "__typename" ? T[P] : never };
/** Input for adding a knowledge note. */
export type AddKnowledgeNoteInput = {
  base: string;
  body?: string | null | undefined;
  source?: string | null | undefined;
  tags?: Array<string> | null | undefined;
  title: string;
};

/** Options for reading a conversation snapshot and its messages. */
export type ConversationViewInput = {
  agent: string;
  before?: number | null | undefined;
  fold?: boolean | null | undefined;
  hiddenEvents?: Array<string> | null | undefined;
  limit?: number | null | undefined;
  runId: string;
  visibleEvents?: Array<string> | null | undefined;
};

/** Input for creating a knowledge base. */
export type CreateKnowledgeBaseInput = {
  base: string;
  description?: string | null | undefined;
  provider?: string | null | undefined;
};

/** Input for creating a project. */
export type CreateProjectInput = {
  description?: string | null | undefined;
  name: string;
  parent?: string | null | undefined;
};

/** Input for creating a task. */
export type CreateTaskInput = {
  assignee?: string | null | undefined;
  blockedBy?: Array<string> | null | undefined;
  cwd?: string | null | undefined;
  details?: string | null | undefined;
  dueAt?: number | null | undefined;
  parent?: string | null | undefined;
  project?: string | null | undefined;
  startAt?: number | null | undefined;
  tag?: string | null | undefined;
  title: string;
};

/** Input for editing an existing knowledge note. */
export type EditKnowledgeNoteInput = {
  base: string;
  body?: string | null | undefined;
  id: string;
  source?: string | null | undefined;
  tags?: Array<string> | null | undefined;
  title?: string | null | undefined;
};

/** Input for computing a 2D PCA similarity map and clusters over knowledge bases. */
export type KnowledgeSimilarityMapInput = {
  bases?: Array<string> | null | undefined;
  maxPoints?: number | null | undefined;
  minScore?: number | null | undefined;
};

/** Input for searching across knowledge bases. */
export type SearchKnowledgeInput = {
  bases?: Array<string> | null | undefined;
  limit?: number | null | undefined;
  query: string;
  text?: boolean | null | undefined;
};

/** Input for sending a message (reply) into an existing conversation. */
export type SendMessageInput = {
  agent: string;
  attachments?: Array<string> | null | undefined;
  fold?: boolean | null | undefined;
  hiddenEvents?: Array<string> | null | undefined;
  limit?: number | null | undefined;
  message: string;
  mode?: string | null | undefined;
  runId: string;
  visibleEvents?: Array<string> | null | undefined;
};

/** Input for finding notes similar to a target note by stored embeddings. */
export type SimilarKnowledgeNotesInput = {
  base: string;
  bases?: Array<string> | null | undefined;
  id: string;
  limit?: number | null | undefined;
  minScore?: number | null | undefined;
};

/** Input for scanning pairwise embedding similarity across knowledge bases. */
export type SimilarKnowledgePairsInput = {
  bases?: Array<string> | null | undefined;
  limit?: number | null | undefined;
  minScore?: number | null | undefined;
};

/** Input for starting a new conversation with an agent. */
export type StartConversationInput = {
  agent: string;
  attachments?: Array<string> | null | undefined;
  launchedBy?: string | null | undefined;
  message: string;
};

/** Input for editing mutable fields of an existing task. */
export type UpdateTaskInput = {
  assignee?: string | null | undefined;
  blockedBy?: Array<string> | null | undefined;
  cwd?: string | null | undefined;
  details?: string | null | undefined;
  /** Planned due / end time (Unix epoch seconds). Omit to leave unchanged; pass `null` to clear. */
  dueAt?: number | null | undefined;
  id: string;
  parent?: string | null | undefined;
  /** Planned start time (Unix epoch seconds). Omit to leave unchanged; pass `null` to clear. */
  startAt?: number | null | undefined;
  tag?: string | null | undefined;
  title?: string | null | undefined;
};

export type AgentFieldsFragment = {
  name: string;
  backend: string;
  arguments: unknown;
  executor: string;
  tags: Array<string>;
  starred: boolean;
  project: string | null;
  avatar: string | null;
  avatarUrl: string | null;
  binTools: Array<string>;
  mcp: Array<string>;
  prelude: Array<string>;
  knowledge: Array<string>;
  memory: boolean;
  dispatch: boolean;
  canSpawn: unknown;
  spawnedBy: unknown;
  backends: unknown;
  secrets: unknown;
  path: Array<string>;
  env: unknown;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
  unattended: boolean;
  pycode: boolean;
  tscode: boolean;
  codeOnly: string | null;
  adiReports: string;
  runnable: boolean;
  running: boolean;
  state: string | null;
  atRunLimit: boolean;
  caps: unknown;
};

export type AgentsQueryVariables = Exact<{ [key: string]: never }>;

export type AgentsQuery = {
  agents: Array<{
    name: string;
    backend: string;
    arguments: unknown;
    executor: string;
    tags: Array<string>;
    starred: boolean;
    project: string | null;
    avatar: string | null;
    avatarUrl: string | null;
    binTools: Array<string>;
    mcp: Array<string>;
    prelude: Array<string>;
    knowledge: Array<string>;
    memory: boolean;
    dispatch: boolean;
    canSpawn: unknown;
    spawnedBy: unknown;
    backends: unknown;
    secrets: unknown;
    path: Array<string>;
    env: unknown;
    createdBy: string;
    createdAt: number;
    updatedAt: number;
    unattended: boolean;
    pycode: boolean;
    tscode: boolean;
    codeOnly: string | null;
    adiReports: string;
    runnable: boolean;
    running: boolean;
    state: string | null;
    atRunLimit: boolean;
    caps: unknown;
  }>;
};

export type ChatAgentsQueryVariables = Exact<{ [key: string]: never }>;

export type ChatAgentsQuery = {
  agents: Array<{
    id: string;
    name: string;
    image: string | null;
    project: string | null;
    avatar: string | null;
    avatarUrl: string | null;
    starred: boolean;
    backend: string;
    runnable: boolean;
    running: boolean;
    state: string | null;
    tags: Array<string>;
    createdBy: string;
    caps: unknown;
  }>;
};

export type AgentsStateQueryVariables = Exact<{ [key: string]: never }>;

export type AgentsStateQuery = {
  agentsState: {
    form: unknown;
    maxConcurrentRuns: number;
    runningRuns: number;
    projectRunLimits: unknown;
    autoTitleEnabled: boolean;
    spawnPolicy: string;
    spawnRefusals: unknown;
    agents: Array<{
      name: string;
      backend: string;
      arguments: unknown;
      executor: string;
      tags: Array<string>;
      starred: boolean;
      project: string | null;
      avatar: string | null;
      avatarUrl: string | null;
      binTools: Array<string>;
      mcp: Array<string>;
      prelude: Array<string>;
      knowledge: Array<string>;
      memory: boolean;
      dispatch: boolean;
      canSpawn: unknown;
      spawnedBy: unknown;
      backends: unknown;
      secrets: unknown;
      path: Array<string>;
      env: unknown;
      createdBy: string;
      createdAt: number;
      updatedAt: number;
      unattended: boolean;
      pycode: boolean;
      tscode: boolean;
      codeOnly: string | null;
      adiReports: string;
      runnable: boolean;
      running: boolean;
      state: string | null;
      atRunLimit: boolean;
      caps: unknown;
    }>;
  };
};

export type AgentQueryVariables = Exact<{
  name: string;
}>;

export type AgentQuery = {
  agent: {
    name: string;
    backend: string;
    arguments: unknown;
    executor: string;
    tags: Array<string>;
    starred: boolean;
    project: string | null;
    avatar: string | null;
    avatarUrl: string | null;
    binTools: Array<string>;
    mcp: Array<string>;
    prelude: Array<string>;
    knowledge: Array<string>;
    memory: boolean;
    dispatch: boolean;
    canSpawn: unknown;
    spawnedBy: unknown;
    backends: unknown;
    secrets: unknown;
    path: Array<string>;
    env: unknown;
    createdBy: string;
    createdAt: number;
    updatedAt: number;
    unattended: boolean;
    pycode: boolean;
    tscode: boolean;
    codeOnly: string | null;
    adiReports: string;
    runnable: boolean;
    running: boolean;
    state: string | null;
    atRunLimit: boolean;
    caps: unknown;
  } | null;
};

export type SaveAgentMutationVariables = Exact<{
  input: unknown;
}>;

export type SaveAgentMutation = {
  saveAgent: {
    form: unknown;
    maxConcurrentRuns: number;
    runningRuns: number;
    projectRunLimits: unknown;
    autoTitleEnabled: boolean;
    spawnPolicy: string;
    spawnRefusals: unknown;
    agents: Array<{
      name: string;
      backend: string;
      arguments: unknown;
      executor: string;
      tags: Array<string>;
      starred: boolean;
      project: string | null;
      avatar: string | null;
      avatarUrl: string | null;
      binTools: Array<string>;
      mcp: Array<string>;
      prelude: Array<string>;
      knowledge: Array<string>;
      memory: boolean;
      dispatch: boolean;
      canSpawn: unknown;
      spawnedBy: unknown;
      backends: unknown;
      secrets: unknown;
      path: Array<string>;
      env: unknown;
      createdBy: string;
      createdAt: number;
      updatedAt: number;
      unattended: boolean;
      pycode: boolean;
      tscode: boolean;
      codeOnly: string | null;
      adiReports: string;
      runnable: boolean;
      running: boolean;
      state: string | null;
      atRunLimit: boolean;
      caps: unknown;
    }>;
  };
};

export type DeleteAgentMutationVariables = Exact<{
  name: string;
}>;

export type DeleteAgentMutation = {
  deleteAgent: {
    form: unknown;
    maxConcurrentRuns: number;
    runningRuns: number;
    projectRunLimits: unknown;
    autoTitleEnabled: boolean;
    spawnPolicy: string;
    spawnRefusals: unknown;
    agents: Array<{
      name: string;
      backend: string;
      arguments: unknown;
      executor: string;
      tags: Array<string>;
      starred: boolean;
      project: string | null;
      avatar: string | null;
      avatarUrl: string | null;
      binTools: Array<string>;
      mcp: Array<string>;
      prelude: Array<string>;
      knowledge: Array<string>;
      memory: boolean;
      dispatch: boolean;
      canSpawn: unknown;
      spawnedBy: unknown;
      backends: unknown;
      secrets: unknown;
      path: Array<string>;
      env: unknown;
      createdBy: string;
      createdAt: number;
      updatedAt: number;
      unattended: boolean;
      pycode: boolean;
      tscode: boolean;
      codeOnly: string | null;
      adiReports: string;
      runnable: boolean;
      running: boolean;
      state: string | null;
      atRunLimit: boolean;
      caps: unknown;
    }>;
  };
};

export type SetAgentAvatarMutationVariables = Exact<{
  name: string;
  avatar?: string | null | undefined;
}>;

export type SetAgentAvatarMutation = {
  setAgentAvatar: {
    form: unknown;
    maxConcurrentRuns: number;
    runningRuns: number;
    projectRunLimits: unknown;
    autoTitleEnabled: boolean;
    spawnPolicy: string;
    spawnRefusals: unknown;
    agents: Array<{
      name: string;
      backend: string;
      arguments: unknown;
      executor: string;
      tags: Array<string>;
      starred: boolean;
      project: string | null;
      avatar: string | null;
      avatarUrl: string | null;
      binTools: Array<string>;
      mcp: Array<string>;
      prelude: Array<string>;
      knowledge: Array<string>;
      memory: boolean;
      dispatch: boolean;
      canSpawn: unknown;
      spawnedBy: unknown;
      backends: unknown;
      secrets: unknown;
      path: Array<string>;
      env: unknown;
      createdBy: string;
      createdAt: number;
      updatedAt: number;
      unattended: boolean;
      pycode: boolean;
      tscode: boolean;
      codeOnly: string | null;
      adiReports: string;
      runnable: boolean;
      running: boolean;
      state: string | null;
      atRunLimit: boolean;
      caps: unknown;
    }>;
  };
};

export type MessageFieldsFragment = {
  role: string;
  text: string;
  seq: number;
  at: number;
  pending: boolean;
  queued: boolean;
  mode: string;
  images: unknown;
  steps: unknown;
  metrics: unknown;
  markers: unknown;
  reactions: unknown;
};

export type LegacyMessageFieldsFragment = {
  role: string;
  text: string;
  seq: number;
  at: number;
  pending: boolean;
  queued: boolean;
  mode: string;
  images: unknown;
  steps: unknown;
  metrics: unknown;
  markers: unknown;
};

export type ConversationAgentInfoFragment = {
  id: string;
  name: string;
  image: string | null;
  project: string | null;
  avatar: string | null;
  avatarUrl: string | null;
  starred: boolean;
  backend: string;
  runnable: boolean;
  running: boolean;
  state: string | null;
  tags: Array<string>;
  createdBy: string;
  caps: unknown;
};

export type ConversationFieldsFragment = {
  id: string;
  running: boolean;
  state: string | null;
  output: string;
  attach: string;
  interactive: boolean;
  answerable: boolean;
  cwd: string;
  caps: unknown;
  pendingQuestion: unknown;
  awaits: unknown;
  totalMessages: number;
  stats: unknown;
  agent: {
    id: string;
    name: string;
    image: string | null;
    project: string | null;
    avatar: string | null;
    avatarUrl: string | null;
    starred: boolean;
    backend: string;
    runnable: boolean;
    running: boolean;
    state: string | null;
    tags: Array<string>;
    createdBy: string;
    caps: unknown;
  };
  messages: Array<{
    role: string;
    text: string;
    seq: number;
    at: number;
    pending: boolean;
    queued: boolean;
    mode: string;
    images: unknown;
    steps: unknown;
    metrics: unknown;
    markers: unknown;
    reactions: unknown;
  }>;
};

export type LegacyConversationFieldsFragment = {
  id: string;
  running: boolean;
  state: string | null;
  output: string;
  attach: string;
  interactive: boolean;
  answerable: boolean;
  cwd: string;
  caps: unknown;
  pendingQuestion: unknown;
  awaits: unknown;
  totalMessages: number;
  stats: unknown;
  agent: {
    id: string;
    name: string;
    image: string | null;
    project: string | null;
    avatar: string | null;
    avatarUrl: string | null;
    starred: boolean;
    backend: string;
    runnable: boolean;
    running: boolean;
    state: string | null;
    tags: Array<string>;
    createdBy: string;
    caps: unknown;
  };
  messages: Array<{
    role: string;
    text: string;
    seq: number;
    at: number;
    pending: boolean;
    queued: boolean;
    mode: string;
    images: unknown;
    steps: unknown;
    metrics: unknown;
    markers: unknown;
  }>;
};

export type ConversationsQueryVariables = Exact<{
  agents?: Array<string> | string | null | undefined;
  hidden?: boolean | null | undefined;
  filter?: string | null | undefined;
  chatLimit?: number | null | undefined;
  chatOffset?: number | null | undefined;
}>;

export type ConversationsQuery = {
  agents: Array<{
    interactive: boolean;
    answerable: boolean;
    id: string;
    name: string;
    image: string | null;
    project: string | null;
    avatar: string | null;
    avatarUrl: string | null;
    starred: boolean;
    backend: string;
    runnable: boolean;
    running: boolean;
    state: string | null;
    tags: Array<string>;
    createdBy: string;
    caps: unknown;
    conversations: {
      total: number;
      limit: number;
      offset: number;
      hasNext: boolean;
      hasPrev: boolean;
      nextOffset: number | null;
      prevOffset: number | null;
      items: Array<{
        id: string;
        title: string | null;
        agentTitle: string | null;
        message: string;
        startedAt: number;
        lastActivity: number;
        running: boolean;
        state: string | null;
        hidden: boolean;
        starred: boolean;
        launchedBy: string;
        overrides: string;
        caps: unknown;
        pendingQuestion: unknown;
        outcome: unknown;
        awaits: unknown;
      }>;
    };
  }>;
};

export type ActiveThreadsQueryVariables = Exact<{
  recentMs?: number | null | undefined;
  hidden?: boolean | null | undefined;
  filter?: string | null | undefined;
  agents?: Array<string> | string | null | undefined;
  minCount?: number | null | undefined;
  limit?: number | null | undefined;
  beforeLastActivity?: number | null | undefined;
  beforeId?: string | null | undefined;
}>;

export type ActiveThreadsQuery = {
  activeThreads: Array<{
    id: string;
    interactive: boolean;
    answerable: boolean;
    askingUser: string | null;
    caps: unknown;
    startedAt: number;
    lastActivity: number;
    message: string;
    title: string | null;
    agentTitle: string | null;
    running: boolean;
    state: string | null;
    hidden: boolean;
    starred: boolean;
    launchedBy: string;
    overrides: string;
    pendingQuestion: unknown;
    outcome: unknown;
    awaits: unknown;
    agent: { name: string; starred: boolean; project: string | null };
  }>;
};

export type LegacyActiveThreadsQueryVariables = Exact<{
  recentMs?: number | null | undefined;
  hidden?: boolean | null | undefined;
  filter?: string | null | undefined;
  limit?: number | null | undefined;
}>;

export type LegacyActiveThreadsQuery = {
  activeThreads: Array<{
    id: string;
    interactive: boolean;
    answerable: boolean;
    askingUser: string | null;
    caps: unknown;
    startedAt: number;
    lastActivity: number;
    message: string;
    title: string | null;
    agentTitle: string | null;
    running: boolean;
    state: string | null;
    hidden: boolean;
    starred: boolean;
    launchedBy: string;
    overrides: string;
    pendingQuestion: unknown;
    outcome: unknown;
    awaits: unknown;
    agent: { name: string; starred: boolean; project: string | null };
  }>;
};

export type ConversationQueryVariables = Exact<{
  input: ConversationViewInput;
}>;

export type ConversationQuery = {
  conversation: {
    id: string;
    running: boolean;
    state: string | null;
    output: string;
    attach: string;
    interactive: boolean;
    answerable: boolean;
    cwd: string;
    caps: unknown;
    pendingQuestion: unknown;
    awaits: unknown;
    totalMessages: number;
    stats: unknown;
    agent: {
      id: string;
      name: string;
      image: string | null;
      project: string | null;
      avatar: string | null;
      avatarUrl: string | null;
      starred: boolean;
      backend: string;
      runnable: boolean;
      running: boolean;
      state: string | null;
      tags: Array<string>;
      createdBy: string;
      caps: unknown;
    };
    messages: Array<{
      role: string;
      text: string;
      seq: number;
      at: number;
      pending: boolean;
      queued: boolean;
      mode: string;
      images: unknown;
      steps: unknown;
      metrics: unknown;
      markers: unknown;
      reactions: unknown;
    }>;
  };
};

export type LegacyConversationQueryVariables = Exact<{
  input: ConversationViewInput;
}>;

export type LegacyConversationQuery = {
  conversation: {
    id: string;
    running: boolean;
    state: string | null;
    output: string;
    attach: string;
    interactive: boolean;
    answerable: boolean;
    cwd: string;
    caps: unknown;
    pendingQuestion: unknown;
    awaits: unknown;
    totalMessages: number;
    stats: unknown;
    agent: {
      id: string;
      name: string;
      image: string | null;
      project: string | null;
      avatar: string | null;
      avatarUrl: string | null;
      starred: boolean;
      backend: string;
      runnable: boolean;
      running: boolean;
      state: string | null;
      tags: Array<string>;
      createdBy: string;
      caps: unknown;
    };
    messages: Array<{
      role: string;
      text: string;
      seq: number;
      at: number;
      pending: boolean;
      queued: boolean;
      mode: string;
      images: unknown;
      steps: unknown;
      metrics: unknown;
      markers: unknown;
    }>;
  };
};

export type MessageStepsQueryVariables = Exact<{
  agent: string;
  runId: string;
  turn: number;
  from: number;
  to: number;
}>;

export type MessageStepsQuery = { messageSteps: unknown };

export type StartConversationMutationVariables = Exact<{
  input: StartConversationInput;
}>;

export type StartConversationMutation = { startConversation: { agent: string; runId: string } };

export type SendMessageMutationVariables = Exact<{
  input: SendMessageInput;
}>;

export type SendMessageMutation = {
  sendMessage: {
    id: string;
    running: boolean;
    state: string | null;
    output: string;
    attach: string;
    interactive: boolean;
    answerable: boolean;
    cwd: string;
    caps: unknown;
    pendingQuestion: unknown;
    awaits: unknown;
    totalMessages: number;
    stats: unknown;
    agent: {
      id: string;
      name: string;
      image: string | null;
      project: string | null;
      avatar: string | null;
      avatarUrl: string | null;
      starred: boolean;
      backend: string;
      runnable: boolean;
      running: boolean;
      state: string | null;
      tags: Array<string>;
      createdBy: string;
      caps: unknown;
    };
    messages: Array<{
      role: string;
      text: string;
      seq: number;
      at: number;
      pending: boolean;
      queued: boolean;
      mode: string;
      images: unknown;
      steps: unknown;
      metrics: unknown;
      markers: unknown;
      reactions: unknown;
    }>;
  };
};

export type StopConversationMutationVariables = Exact<{
  agent: string;
  runId: string;
}>;

export type StopConversationMutation = { stopConversation: boolean };

export type DeleteConversationMutationVariables = Exact<{
  agent: string;
  runId: string;
}>;

export type DeleteConversationMutation = { deleteConversation: boolean };

export type HideConversationMutationVariables = Exact<{
  agent: string;
  runId: string;
  hidden: boolean;
}>;

export type HideConversationMutation = { hideConversation: boolean };

export type StarConversationMutationVariables = Exact<{
  agent: string;
  runId: string;
  starred: boolean;
}>;

export type StarConversationMutation = { starConversation: boolean };

export type RenameConversationMutationVariables = Exact<{
  agent: string;
  runId: string;
  title: string;
}>;

export type RenameConversationMutation = { renameConversation: boolean };

export type CancelQueuedMessageMutationVariables = Exact<{
  agent: string;
  runId: string;
  index: number;
  limit?: number | null | undefined;
  fold?: boolean | null | undefined;
  visibleEvents?: Array<string> | string | null | undefined;
  hiddenEvents?: Array<string> | string | null | undefined;
}>;

export type CancelQueuedMessageMutation = {
  cancelQueuedMessage: {
    id: string;
    running: boolean;
    state: string | null;
    output: string;
    attach: string;
    interactive: boolean;
    answerable: boolean;
    cwd: string;
    caps: unknown;
    pendingQuestion: unknown;
    awaits: unknown;
    totalMessages: number;
    stats: unknown;
    agent: {
      id: string;
      name: string;
      image: string | null;
      project: string | null;
      avatar: string | null;
      avatarUrl: string | null;
      starred: boolean;
      backend: string;
      runnable: boolean;
      running: boolean;
      state: string | null;
      tags: Array<string>;
      createdBy: string;
      caps: unknown;
    };
    messages: Array<{
      role: string;
      text: string;
      seq: number;
      at: number;
      pending: boolean;
      queued: boolean;
      mode: string;
      images: unknown;
      steps: unknown;
      metrics: unknown;
      markers: unknown;
      reactions: unknown;
    }>;
  };
};

export type RewindConversationMutationVariables = Exact<{
  agent: string;
  runId: string;
  seq: number;
  limit?: number | null | undefined;
  fold?: boolean | null | undefined;
  visibleEvents?: Array<string> | string | null | undefined;
  hiddenEvents?: Array<string> | string | null | undefined;
}>;

export type RewindConversationMutation = {
  rewindConversation: {
    id: string;
    running: boolean;
    state: string | null;
    output: string;
    attach: string;
    interactive: boolean;
    answerable: boolean;
    cwd: string;
    caps: unknown;
    pendingQuestion: unknown;
    awaits: unknown;
    totalMessages: number;
    stats: unknown;
    agent: {
      id: string;
      name: string;
      image: string | null;
      project: string | null;
      avatar: string | null;
      avatarUrl: string | null;
      starred: boolean;
      backend: string;
      runnable: boolean;
      running: boolean;
      state: string | null;
      tags: Array<string>;
      createdBy: string;
      caps: unknown;
    };
    messages: Array<{
      role: string;
      text: string;
      seq: number;
      at: number;
      pending: boolean;
      queued: boolean;
      mode: string;
      images: unknown;
      steps: unknown;
      metrics: unknown;
      markers: unknown;
      reactions: unknown;
    }>;
  };
};

export type AnswerQuestionMutationVariables = Exact<{
  agent: string;
  runId: string;
  ask: string;
  replies: Array<string> | string;
  limit?: number | null | undefined;
  fold?: boolean | null | undefined;
  visibleEvents?: Array<string> | string | null | undefined;
  hiddenEvents?: Array<string> | string | null | undefined;
}>;

export type AnswerQuestionMutation = {
  answerQuestion: {
    id: string;
    running: boolean;
    state: string | null;
    output: string;
    attach: string;
    interactive: boolean;
    answerable: boolean;
    cwd: string;
    caps: unknown;
    pendingQuestion: unknown;
    awaits: unknown;
    totalMessages: number;
    stats: unknown;
    agent: {
      id: string;
      name: string;
      image: string | null;
      project: string | null;
      avatar: string | null;
      avatarUrl: string | null;
      starred: boolean;
      backend: string;
      runnable: boolean;
      running: boolean;
      state: string | null;
      tags: Array<string>;
      createdBy: string;
      caps: unknown;
    };
    messages: Array<{
      role: string;
      text: string;
      seq: number;
      at: number;
      pending: boolean;
      queued: boolean;
      mode: string;
      images: unknown;
      steps: unknown;
      metrics: unknown;
      markers: unknown;
      reactions: unknown;
    }>;
  };
};

export type IgnoreAwaitMutationVariables = Exact<{
  agent: string;
  runId: string;
  id: string;
}>;

export type IgnoreAwaitMutation = { ignoreAwait: unknown };

export type HealthQueryVariables = Exact<{ [key: string]: never }>;

export type HealthQuery = {
  health: { ok: boolean; service: string; version: string; uptimeSecs: number };
};

export type KnowledgeBaseFieldsFragment = {
  id: string;
  level: string;
  owner: string | null;
  name: string;
  provider: string;
  description: string | null;
  memory: boolean;
  notes: number;
  embedded: number;
  stale: number;
  error: string | null;
  createdAt: number;
  updatedAt: number;
};

export type KnowledgeNoteFieldsFragment = {
  id: string;
  base: string;
  title: string;
  body: string;
  tags: Array<string>;
  source: string | null;
  embedded: boolean;
  chunks: number;
  model: string | null;
  createdAt: number;
  updatedAt: number;
};

export type KnowledgeQueryVariables = Exact<{ [key: string]: never }>;

export type KnowledgeQuery = {
  knowledge: {
    model: string | null;
    bases: Array<{
      id: string;
      level: string;
      owner: string | null;
      name: string;
      provider: string;
      description: string | null;
      memory: boolean;
      notes: number;
      embedded: number;
      stale: number;
      error: string | null;
      createdAt: number;
      updatedAt: number;
    }>;
    providers: Array<{ name: string; description: string }>;
  };
};

export type KnowledgeNotesQueryVariables = Exact<{
  base: string;
  tags?: Array<string> | string | null | undefined;
  limit?: number | null | undefined;
}>;

export type KnowledgeNotesQuery = {
  knowledgeNotes: {
    base: string;
    notes: Array<{
      id: string;
      base: string;
      title: string;
      body: string;
      tags: Array<string>;
      source: string | null;
      embedded: boolean;
      chunks: number;
      model: string | null;
      createdAt: number;
      updatedAt: number;
    }>;
  };
};

export type KnowledgeNoteQueryVariables = Exact<{
  base: string;
  id: string;
}>;

export type KnowledgeNoteQuery = {
  knowledgeNote: {
    id: string;
    base: string;
    title: string;
    body: string;
    tags: Array<string>;
    source: string | null;
    embedded: boolean;
    chunks: number;
    model: string | null;
    createdAt: number;
    updatedAt: number;
  } | null;
};

export type SearchKnowledgeQueryVariables = Exact<{
  input: SearchKnowledgeInput;
}>;

export type SearchKnowledgeQuery = {
  searchKnowledge: {
    query: string;
    semantic: boolean;
    bases: Array<string>;
    hits: Array<{
      id: string;
      base: string;
      title: string;
      body: string;
      tags: Array<string>;
      source: string | null;
      embedded: boolean;
      chunks: number;
      model: string | null;
      createdAt: number;
      updatedAt: number;
      score: number;
      chunk: number;
    }>;
  };
};

export type SimilarKnowledgeNotesQueryVariables = Exact<{
  input: SimilarKnowledgeNotesInput;
}>;

export type SimilarKnowledgeNotesQuery = {
  similarKnowledgeNotes: {
    base: string;
    id: string;
    model: string | null;
    bases: Array<string>;
    hits: Array<{
      id: string;
      base: string;
      title: string;
      body: string;
      tags: Array<string>;
      source: string | null;
      embedded: boolean;
      chunks: number;
      model: string | null;
      createdAt: number;
      updatedAt: number;
      score: number;
      chunk: number;
    }>;
  };
};

export type SimilarKnowledgePairsQueryVariables = Exact<{
  input?: SimilarKnowledgePairsInput | null | undefined;
}>;

export type SimilarKnowledgePairsQuery = {
  similarKnowledgePairs: {
    model: string | null;
    bases: Array<string>;
    minScore: number;
    scanned: number;
    totalEmbedded: number;
    pairs: Array<{
      score: number;
      chunkA: number;
      chunkB: number;
      a: {
        id: string;
        base: string;
        title: string;
        body: string;
        tags: Array<string>;
        source: string | null;
        embedded: boolean;
        chunks: number;
        model: string | null;
        createdAt: number;
        updatedAt: number;
      };
      b: {
        id: string;
        base: string;
        title: string;
        body: string;
        tags: Array<string>;
        source: string | null;
        embedded: boolean;
        chunks: number;
        model: string | null;
        createdAt: number;
        updatedAt: number;
      };
    }>;
  };
};

export type KnowledgeSimilarityMapQueryVariables = Exact<{
  input?: KnowledgeSimilarityMapInput | null | undefined;
}>;

export type KnowledgeSimilarityMapQuery = {
  knowledgeSimilarityMap: {
    model: string | null;
    bases: Array<string>;
    minScore: number;
    totalEmbedded: number;
    clusters: number;
    points: Array<{
      x: number;
      y: number;
      cluster: number | null;
      note: {
        id: string;
        base: string;
        title: string;
        body: string;
        tags: Array<string>;
        source: string | null;
        embedded: boolean;
        chunks: number;
        model: string | null;
        createdAt: number;
        updatedAt: number;
      };
    }>;
    edges: Array<{ aBase: string; aId: string; bBase: string; bId: string; score: number }>;
  };
};

export type CreateKnowledgeBaseMutationVariables = Exact<{
  input: CreateKnowledgeBaseInput;
}>;

export type CreateKnowledgeBaseMutation = {
  createKnowledgeBase: {
    model: string | null;
    bases: Array<{
      id: string;
      level: string;
      owner: string | null;
      name: string;
      provider: string;
      description: string | null;
      memory: boolean;
      notes: number;
      embedded: number;
      stale: number;
      error: string | null;
      createdAt: number;
      updatedAt: number;
    }>;
    providers: Array<{ name: string; description: string }>;
  };
};

export type RemoveKnowledgeBaseMutationVariables = Exact<{
  base: string;
}>;

export type RemoveKnowledgeBaseMutation = {
  removeKnowledgeBase: {
    model: string | null;
    bases: Array<{
      id: string;
      level: string;
      owner: string | null;
      name: string;
      provider: string;
      description: string | null;
      memory: boolean;
      notes: number;
      embedded: number;
      stale: number;
      error: string | null;
      createdAt: number;
      updatedAt: number;
    }>;
    providers: Array<{ name: string; description: string }>;
  };
};

export type ReembedKnowledgeMutationVariables = Exact<{
  base: string;
}>;

export type ReembedKnowledgeMutation = {
  reembedKnowledge: {
    base: string;
    scanned: number;
    embedded: number;
    unchanged: number;
    chunks: number;
    failed: Array<string>;
  };
};

export type AddKnowledgeNoteMutationVariables = Exact<{
  input: AddKnowledgeNoteInput;
}>;

export type AddKnowledgeNoteMutation = {
  addKnowledgeNote: {
    embedded: boolean;
    embedError: string | null;
    note: {
      id: string;
      base: string;
      title: string;
      body: string;
      tags: Array<string>;
      source: string | null;
      embedded: boolean;
      chunks: number;
      model: string | null;
      createdAt: number;
      updatedAt: number;
    };
  };
};

export type EditKnowledgeNoteMutationVariables = Exact<{
  input: EditKnowledgeNoteInput;
}>;

export type EditKnowledgeNoteMutation = {
  editKnowledgeNote: {
    embedded: boolean;
    embedError: string | null;
    note: {
      id: string;
      base: string;
      title: string;
      body: string;
      tags: Array<string>;
      source: string | null;
      embedded: boolean;
      chunks: number;
      model: string | null;
      createdAt: number;
      updatedAt: number;
    };
  };
};

export type RemoveKnowledgeNoteMutationVariables = Exact<{
  base: string;
  id: string;
}>;

export type RemoveKnowledgeNoteMutation = {
  removeKnowledgeNote: {
    base: string;
    notes: Array<{
      id: string;
      base: string;
      title: string;
      body: string;
      tags: Array<string>;
      source: string | null;
      embedded: boolean;
      chunks: number;
      model: string | null;
      createdAt: number;
      updatedAt: number;
    }>;
  };
};

export type ProjectFieldsFragment = {
  id: string;
  name: string;
  description: string | null;
  parent: string | null;
  createdAt: number;
  archivedAt: number | null;
};

export type ProjectsQueryVariables = Exact<{ [key: string]: never }>;

export type ProjectsQuery = {
  projects: Array<{
    id: string;
    name: string;
    description: string | null;
    parent: string | null;
    createdAt: number;
    archivedAt: number | null;
  }>;
};

export type ProjectQueryVariables = Exact<{
  id: string;
}>;

export type ProjectQuery = {
  project: {
    id: string;
    name: string;
    description: string | null;
    parent: string | null;
    createdAt: number;
    archivedAt: number | null;
  } | null;
};

export type CreateProjectMutationVariables = Exact<{
  input: CreateProjectInput;
}>;

export type CreateProjectMutation = {
  createProject: Array<{
    id: string;
    name: string;
    description: string | null;
    parent: string | null;
    createdAt: number;
    archivedAt: number | null;
  }>;
};

export type ArchiveProjectMutationVariables = Exact<{
  id: string;
}>;

export type ArchiveProjectMutation = {
  archiveProject: Array<{
    id: string;
    name: string;
    description: string | null;
    parent: string | null;
    createdAt: number;
    archivedAt: number | null;
  }>;
};

export type UnarchiveProjectMutationVariables = Exact<{
  id: string;
}>;

export type UnarchiveProjectMutation = {
  unarchiveProject: Array<{
    id: string;
    name: string;
    description: string | null;
    parent: string | null;
    createdAt: number;
    archivedAt: number | null;
  }>;
};

export type RemoveProjectMutationVariables = Exact<{
  id: string;
}>;

export type RemoveProjectMutation = {
  removeProject: Array<{
    id: string;
    name: string;
    description: string | null;
    parent: string | null;
    createdAt: number;
    archivedAt: number | null;
  }>;
};

export type TaskListFieldsFragment = {
  id: string;
  title: string;
  status: string;
  effective: string;
  project: string | null;
  cwd: string | null;
  parent: string | null;
  blockedBy: Array<string>;
  blocks: Array<string>;
  tag: string | null;
  assignee: string | null;
  childrenTotal: number;
  childrenOpen: number;
  blockedByOpen: number;
  startAt: number | null;
  dueAt: number | null;
  createdAt: number;
  updatedAt: number;
  outputSchema: unknown;
  giveUpReason: string | null;
  workflowRun: string | null;
};

export type TaskFieldsFragment = {
  details: string | null;
  input: unknown;
  result: unknown;
  id: string;
  title: string;
  status: string;
  effective: string;
  project: string | null;
  cwd: string | null;
  parent: string | null;
  blockedBy: Array<string>;
  blocks: Array<string>;
  tag: string | null;
  assignee: string | null;
  childrenTotal: number;
  childrenOpen: number;
  blockedByOpen: number;
  startAt: number | null;
  dueAt: number | null;
  createdAt: number;
  updatedAt: number;
  outputSchema: unknown;
  giveUpReason: string | null;
  workflowRun: string | null;
};

export type TasksQueryVariables = Exact<{ [key: string]: never }>;

export type TasksQuery = {
  tasks: Array<{
    id: string;
    title: string;
    status: string;
    effective: string;
    project: string | null;
    cwd: string | null;
    parent: string | null;
    blockedBy: Array<string>;
    blocks: Array<string>;
    tag: string | null;
    assignee: string | null;
    childrenTotal: number;
    childrenOpen: number;
    blockedByOpen: number;
    startAt: number | null;
    dueAt: number | null;
    createdAt: number;
    updatedAt: number;
    outputSchema: unknown;
    giveUpReason: string | null;
    workflowRun: string | null;
  }>;
};

export type TasksWorkspaceQueryVariables = Exact<{ [key: string]: never }>;

export type TasksWorkspaceQuery = {
  tasks: Array<{
    id: string;
    title: string;
    status: string;
    effective: string;
    project: string | null;
    cwd: string | null;
    parent: string | null;
    blockedBy: Array<string>;
    blocks: Array<string>;
    tag: string | null;
    assignee: string | null;
    childrenTotal: number;
    childrenOpen: number;
    blockedByOpen: number;
    startAt: number | null;
    dueAt: number | null;
    createdAt: number;
    updatedAt: number;
    outputSchema: unknown;
    giveUpReason: string | null;
    workflowRun: string | null;
  }>;
  taskConversations: Array<{ taskId: string; count: number; runningAgents: Array<string> }>;
  projects: Array<{
    id: string;
    name: string;
    description: string | null;
    parent: string | null;
    createdAt: number;
    archivedAt: number | null;
  }>;
};

export type LegacyTasksWorkspaceQueryVariables = Exact<{ [key: string]: never }>;

export type LegacyTasksWorkspaceQuery = {
  tasks: Array<{
    id: string;
    title: string;
    status: string;
    effective: string;
    project: string | null;
    cwd: string | null;
    parent: string | null;
    blockedBy: Array<string>;
    blocks: Array<string>;
    tag: string | null;
    assignee: string | null;
    childrenTotal: number;
    childrenOpen: number;
    blockedByOpen: number;
    startAt: number | null;
    dueAt: number | null;
    createdAt: number;
    updatedAt: number;
    outputSchema: unknown;
    giveUpReason: string | null;
    workflowRun: string | null;
  }>;
  taskConversations: Array<{ taskId: string; count: number }>;
  projects: Array<{
    id: string;
    name: string;
    description: string | null;
    parent: string | null;
    createdAt: number;
    archivedAt: number | null;
  }>;
};

export type TaskByIdQueryVariables = Exact<{
  id: string;
}>;

export type TaskByIdQuery = {
  task: {
    details: string | null;
    input: unknown;
    result: unknown;
    id: string;
    title: string;
    status: string;
    effective: string;
    project: string | null;
    cwd: string | null;
    parent: string | null;
    blockedBy: Array<string>;
    blocks: Array<string>;
    tag: string | null;
    assignee: string | null;
    childrenTotal: number;
    childrenOpen: number;
    blockedByOpen: number;
    startAt: number | null;
    dueAt: number | null;
    createdAt: number;
    updatedAt: number;
    outputSchema: unknown;
    giveUpReason: string | null;
    workflowRun: string | null;
  } | null;
};

export type TaskBodiesQueryVariables = Exact<{ [key: string]: never }>;

export type TaskBodiesQuery = { tasks: Array<{ id: string; details: string | null }> };

export type TaskConversationsQueryVariables = Exact<{ [key: string]: never }>;

export type TaskConversationsQuery = {
  taskConversations: Array<{ taskId: string; count: number; runningAgents: Array<string> }>;
};

export type TaskDetailQueryVariables = Exact<{
  id: string;
}>;

export type TaskDetailQuery = {
  taskDetail: {
    id: string;
    conversations: Array<{
      agent: string;
      runId: string;
      title: string;
      preview: string;
      turnCount: number;
      lastActivity: number;
      running: boolean;
    }>;
    activity: Array<{
      kind: string;
      what: string;
      at: number;
      relatedTaskId: string | null;
      agent: string | null;
      runId: string | null;
    }>;
    comments: Array<{
      id: string;
      taskId: string;
      author: string | null;
      body: string;
      createdAt: number;
    }>;
  };
};

export type TaskCommentsQueryVariables = Exact<{
  id: string;
}>;

export type TaskCommentsQuery = {
  taskComments: Array<{
    id: string;
    taskId: string;
    author: string | null;
    body: string;
    createdAt: number;
  }>;
};

export type CreateTaskMutationVariables = Exact<{
  input: CreateTaskInput;
}>;

export type CreateTaskMutation = {
  createTask: Array<{
    id: string;
    title: string;
    status: string;
    effective: string;
    project: string | null;
    cwd: string | null;
    parent: string | null;
    blockedBy: Array<string>;
    blocks: Array<string>;
    tag: string | null;
    assignee: string | null;
    childrenTotal: number;
    childrenOpen: number;
    blockedByOpen: number;
    startAt: number | null;
    dueAt: number | null;
    createdAt: number;
    updatedAt: number;
    outputSchema: unknown;
    giveUpReason: string | null;
    workflowRun: string | null;
  }>;
};

export type UpdateTaskMutationVariables = Exact<{
  input: UpdateTaskInput;
}>;

export type UpdateTaskMutation = {
  updateTask: Array<{
    id: string;
    title: string;
    status: string;
    effective: string;
    project: string | null;
    cwd: string | null;
    parent: string | null;
    blockedBy: Array<string>;
    blocks: Array<string>;
    tag: string | null;
    assignee: string | null;
    childrenTotal: number;
    childrenOpen: number;
    blockedByOpen: number;
    startAt: number | null;
    dueAt: number | null;
    createdAt: number;
    updatedAt: number;
    outputSchema: unknown;
    giveUpReason: string | null;
    workflowRun: string | null;
  }>;
};

export type CompleteTaskMutationVariables = Exact<{
  id: string;
  result?: unknown;
}>;

export type CompleteTaskMutation = {
  completeTask: Array<{
    id: string;
    title: string;
    status: string;
    effective: string;
    project: string | null;
    cwd: string | null;
    parent: string | null;
    blockedBy: Array<string>;
    blocks: Array<string>;
    tag: string | null;
    assignee: string | null;
    childrenTotal: number;
    childrenOpen: number;
    blockedByOpen: number;
    startAt: number | null;
    dueAt: number | null;
    createdAt: number;
    updatedAt: number;
    outputSchema: unknown;
    giveUpReason: string | null;
    workflowRun: string | null;
  }>;
};

export type ReopenTaskMutationVariables = Exact<{
  id: string;
}>;

export type ReopenTaskMutation = {
  reopenTask: Array<{
    id: string;
    title: string;
    status: string;
    effective: string;
    project: string | null;
    cwd: string | null;
    parent: string | null;
    blockedBy: Array<string>;
    blocks: Array<string>;
    tag: string | null;
    assignee: string | null;
    childrenTotal: number;
    childrenOpen: number;
    blockedByOpen: number;
    startAt: number | null;
    dueAt: number | null;
    createdAt: number;
    updatedAt: number;
    outputSchema: unknown;
    giveUpReason: string | null;
    workflowRun: string | null;
  }>;
};

export type ArchiveTaskMutationVariables = Exact<{
  id: string;
  cascade?: boolean | null | undefined;
}>;

export type ArchiveTaskMutation = {
  archiveTask: Array<{
    id: string;
    title: string;
    status: string;
    effective: string;
    project: string | null;
    cwd: string | null;
    parent: string | null;
    blockedBy: Array<string>;
    blocks: Array<string>;
    tag: string | null;
    assignee: string | null;
    childrenTotal: number;
    childrenOpen: number;
    blockedByOpen: number;
    startAt: number | null;
    dueAt: number | null;
    createdAt: number;
    updatedAt: number;
    outputSchema: unknown;
    giveUpReason: string | null;
    workflowRun: string | null;
  }>;
};

export type GiveUpTaskMutationVariables = Exact<{
  id: string;
  reason: string;
}>;

export type GiveUpTaskMutation = {
  giveUpTask: Array<{
    id: string;
    title: string;
    status: string;
    effective: string;
    project: string | null;
    cwd: string | null;
    parent: string | null;
    blockedBy: Array<string>;
    blocks: Array<string>;
    tag: string | null;
    assignee: string | null;
    childrenTotal: number;
    childrenOpen: number;
    blockedByOpen: number;
    startAt: number | null;
    dueAt: number | null;
    createdAt: number;
    updatedAt: number;
    outputSchema: unknown;
    giveUpReason: string | null;
    workflowRun: string | null;
  }>;
};

export type DeleteTaskMutationVariables = Exact<{
  id: string;
}>;

export type DeleteTaskMutation = {
  deleteTask: Array<{
    id: string;
    title: string;
    status: string;
    effective: string;
    project: string | null;
    cwd: string | null;
    parent: string | null;
    blockedBy: Array<string>;
    blocks: Array<string>;
    tag: string | null;
    assignee: string | null;
    childrenTotal: number;
    childrenOpen: number;
    blockedByOpen: number;
    startAt: number | null;
    dueAt: number | null;
    createdAt: number;
    updatedAt: number;
    outputSchema: unknown;
    giveUpReason: string | null;
    workflowRun: string | null;
  }>;
};

export type AddTaskCommentMutationVariables = Exact<{
  id: string;
  body: string;
  author?: string | null | undefined;
}>;

export type AddTaskCommentMutation = {
  addTaskComment: Array<{
    id: string;
    taskId: string;
    author: string | null;
    body: string;
    createdAt: number;
  }>;
};

export type DeleteTaskCommentMutationVariables = Exact<{
  id: string;
  commentId: string;
}>;

export type DeleteTaskCommentMutation = {
  deleteTaskComment: Array<{
    id: string;
    taskId: string;
    author: string | null;
    body: string;
    createdAt: number;
  }>;
};

export type AddTaskBlockerMutationVariables = Exact<{
  id: string;
  blockerId: string;
}>;

export type AddTaskBlockerMutation = {
  addTaskBlocker: Array<{
    id: string;
    title: string;
    status: string;
    effective: string;
    project: string | null;
    cwd: string | null;
    parent: string | null;
    blockedBy: Array<string>;
    blocks: Array<string>;
    tag: string | null;
    assignee: string | null;
    childrenTotal: number;
    childrenOpen: number;
    blockedByOpen: number;
    startAt: number | null;
    dueAt: number | null;
    createdAt: number;
    updatedAt: number;
    outputSchema: unknown;
    giveUpReason: string | null;
    workflowRun: string | null;
  }>;
};

export type RemoveTaskBlockerMutationVariables = Exact<{
  id: string;
  blockerId: string;
}>;

export type RemoveTaskBlockerMutation = {
  removeTaskBlocker: Array<{
    id: string;
    title: string;
    status: string;
    effective: string;
    project: string | null;
    cwd: string | null;
    parent: string | null;
    blockedBy: Array<string>;
    blocks: Array<string>;
    tag: string | null;
    assignee: string | null;
    childrenTotal: number;
    childrenOpen: number;
    blockedByOpen: number;
    startAt: number | null;
    dueAt: number | null;
    createdAt: number;
    updatedAt: number;
    outputSchema: unknown;
    giveUpReason: string | null;
    workflowRun: string | null;
  }>;
};

export class TypedDocumentString<TResult, TVariables>
  extends String
  implements DocumentTypeDecoration<TResult, TVariables>
{
  __apiType?: NonNullable<DocumentTypeDecoration<TResult, TVariables>["__apiType"]>;
  private value: string;
  public __meta__?: Record<string, any> | undefined;

  constructor(value: string, __meta__?: Record<string, any> | undefined) {
    super(value);
    this.value = value;
    this.__meta__ = __meta__;
  }

  override toString(): string & DocumentTypeDecoration<TResult, TVariables> {
    return this.value;
  }
}
export const AgentFieldsFragmentDoc = new TypedDocumentString(
  `
    fragment AgentFields on Agent {
  name
  backend
  arguments
  executor
  tags
  starred
  project
  avatar
  avatarUrl
  binTools
  mcp
  prelude
  knowledge
  memory
  dispatch
  canSpawn
  spawnedBy
  backends
  secrets
  path
  env
  createdBy
  createdAt
  updatedAt
  unattended
  pycode
  tscode
  codeOnly
  adiReports
  runnable
  running
  state
  atRunLimit
  caps
}
    `,
  { fragmentName: "AgentFields" },
) as unknown as TypedDocumentString<AgentFieldsFragment, unknown>;
export const ConversationAgentInfoFragmentDoc = new TypedDocumentString(
  `
    fragment ConversationAgentInfo on Agent {
  id
  name
  image
  project
  avatar
  avatarUrl
  starred
  backend
  runnable
  running
  state
  tags
  createdBy
  caps
}
    `,
  { fragmentName: "ConversationAgentInfo" },
) as unknown as TypedDocumentString<ConversationAgentInfoFragment, unknown>;
export const MessageFieldsFragmentDoc = new TypedDocumentString(
  `
    fragment MessageFields on Message {
  role
  text
  seq
  at
  pending
  queued
  mode
  images
  steps
  metrics
  markers
  reactions
}
    `,
  { fragmentName: "MessageFields" },
) as unknown as TypedDocumentString<MessageFieldsFragment, unknown>;
export const ConversationFieldsFragmentDoc = new TypedDocumentString(
  `
    fragment ConversationFields on Conversation {
  id
  agent {
    ...ConversationAgentInfo
  }
  running
  state
  output
  attach
  interactive
  answerable
  cwd
  caps
  pendingQuestion
  awaits
  messages {
    ...MessageFields
  }
  totalMessages
  stats
}
    fragment MessageFields on Message {
  role
  text
  seq
  at
  pending
  queued
  mode
  images
  steps
  metrics
  markers
  reactions
}
fragment ConversationAgentInfo on Agent {
  id
  name
  image
  project
  avatar
  avatarUrl
  starred
  backend
  runnable
  running
  state
  tags
  createdBy
  caps
}`,
  { fragmentName: "ConversationFields" },
) as unknown as TypedDocumentString<ConversationFieldsFragment, unknown>;
export const LegacyMessageFieldsFragmentDoc = new TypedDocumentString(
  `
    fragment LegacyMessageFields on Message {
  role
  text
  seq
  at
  pending
  queued
  mode
  images
  steps
  metrics
  markers
}
    `,
  { fragmentName: "LegacyMessageFields" },
) as unknown as TypedDocumentString<LegacyMessageFieldsFragment, unknown>;
export const LegacyConversationFieldsFragmentDoc = new TypedDocumentString(
  `
    fragment LegacyConversationFields on Conversation {
  id
  agent {
    ...ConversationAgentInfo
  }
  running
  state
  output
  attach
  interactive
  answerable
  cwd
  caps
  pendingQuestion
  awaits
  messages {
    ...LegacyMessageFields
  }
  totalMessages
  stats
}
    fragment LegacyMessageFields on Message {
  role
  text
  seq
  at
  pending
  queued
  mode
  images
  steps
  metrics
  markers
}
fragment ConversationAgentInfo on Agent {
  id
  name
  image
  project
  avatar
  avatarUrl
  starred
  backend
  runnable
  running
  state
  tags
  createdBy
  caps
}`,
  { fragmentName: "LegacyConversationFields" },
) as unknown as TypedDocumentString<LegacyConversationFieldsFragment, unknown>;
export const KnowledgeBaseFieldsFragmentDoc = new TypedDocumentString(
  `
    fragment KnowledgeBaseFields on KnowledgeBase {
  id
  level
  owner
  name
  provider
  description
  memory
  notes
  embedded
  stale
  error
  createdAt
  updatedAt
}
    `,
  { fragmentName: "KnowledgeBaseFields" },
) as unknown as TypedDocumentString<KnowledgeBaseFieldsFragment, unknown>;
export const KnowledgeNoteFieldsFragmentDoc = new TypedDocumentString(
  `
    fragment KnowledgeNoteFields on KnowledgeNote {
  id
  base
  title
  body
  tags
  source
  embedded
  chunks
  model
  createdAt
  updatedAt
}
    `,
  { fragmentName: "KnowledgeNoteFields" },
) as unknown as TypedDocumentString<KnowledgeNoteFieldsFragment, unknown>;
export const ProjectFieldsFragmentDoc = new TypedDocumentString(
  `
    fragment ProjectFields on Project {
  id
  name
  description
  parent
  createdAt
  archivedAt
}
    `,
  { fragmentName: "ProjectFields" },
) as unknown as TypedDocumentString<ProjectFieldsFragment, unknown>;
export const TaskListFieldsFragmentDoc = new TypedDocumentString(
  `
    fragment TaskListFields on Task {
  id
  title
  status
  effective
  project
  cwd
  parent
  blockedBy
  blocks
  tag
  assignee
  childrenTotal
  childrenOpen
  blockedByOpen
  startAt
  dueAt
  createdAt
  updatedAt
  outputSchema
  giveUpReason
  workflowRun
}
    `,
  { fragmentName: "TaskListFields" },
) as unknown as TypedDocumentString<TaskListFieldsFragment, unknown>;
export const TaskFieldsFragmentDoc = new TypedDocumentString(
  `
    fragment TaskFields on Task {
  ...TaskListFields
  details
  input
  result
}
    fragment TaskListFields on Task {
  id
  title
  status
  effective
  project
  cwd
  parent
  blockedBy
  blocks
  tag
  assignee
  childrenTotal
  childrenOpen
  blockedByOpen
  startAt
  dueAt
  createdAt
  updatedAt
  outputSchema
  giveUpReason
  workflowRun
}`,
  { fragmentName: "TaskFields" },
) as unknown as TypedDocumentString<TaskFieldsFragment, unknown>;
export const AgentsDocument = new TypedDocumentString(`
    query Agents {
  agents {
    ...AgentFields
  }
}
    fragment AgentFields on Agent {
  name
  backend
  arguments
  executor
  tags
  starred
  project
  avatar
  avatarUrl
  binTools
  mcp
  prelude
  knowledge
  memory
  dispatch
  canSpawn
  spawnedBy
  backends
  secrets
  path
  env
  createdBy
  createdAt
  updatedAt
  unattended
  pycode
  tscode
  codeOnly
  adiReports
  runnable
  running
  state
  atRunLimit
  caps
}`) as unknown as TypedDocumentString<AgentsQuery, AgentsQueryVariables>;
export const ChatAgentsDocument = new TypedDocumentString(`
    query ChatAgents {
  agents {
    ...ConversationAgentInfo
  }
}
    fragment ConversationAgentInfo on Agent {
  id
  name
  image
  project
  avatar
  avatarUrl
  starred
  backend
  runnable
  running
  state
  tags
  createdBy
  caps
}`) as unknown as TypedDocumentString<ChatAgentsQuery, ChatAgentsQueryVariables>;
export const AgentsStateDocument = new TypedDocumentString(`
    query AgentsState {
  agentsState {
    agents {
      ...AgentFields
    }
    form
    maxConcurrentRuns
    runningRuns
    projectRunLimits
    autoTitleEnabled
    spawnPolicy
    spawnRefusals
  }
}
    fragment AgentFields on Agent {
  name
  backend
  arguments
  executor
  tags
  starred
  project
  avatar
  avatarUrl
  binTools
  mcp
  prelude
  knowledge
  memory
  dispatch
  canSpawn
  spawnedBy
  backends
  secrets
  path
  env
  createdBy
  createdAt
  updatedAt
  unattended
  pycode
  tscode
  codeOnly
  adiReports
  runnable
  running
  state
  atRunLimit
  caps
}`) as unknown as TypedDocumentString<AgentsStateQuery, AgentsStateQueryVariables>;
export const AgentDocument = new TypedDocumentString(`
    query Agent($name: String!) {
  agent(name: $name) {
    ...AgentFields
  }
}
    fragment AgentFields on Agent {
  name
  backend
  arguments
  executor
  tags
  starred
  project
  avatar
  avatarUrl
  binTools
  mcp
  prelude
  knowledge
  memory
  dispatch
  canSpawn
  spawnedBy
  backends
  secrets
  path
  env
  createdBy
  createdAt
  updatedAt
  unattended
  pycode
  tscode
  codeOnly
  adiReports
  runnable
  running
  state
  atRunLimit
  caps
}`) as unknown as TypedDocumentString<AgentQuery, AgentQueryVariables>;
export const SaveAgentDocument = new TypedDocumentString(`
    mutation SaveAgent($input: JSON!) {
  saveAgent(input: $input) {
    agents {
      ...AgentFields
    }
    form
    maxConcurrentRuns
    runningRuns
    projectRunLimits
    autoTitleEnabled
    spawnPolicy
    spawnRefusals
  }
}
    fragment AgentFields on Agent {
  name
  backend
  arguments
  executor
  tags
  starred
  project
  avatar
  avatarUrl
  binTools
  mcp
  prelude
  knowledge
  memory
  dispatch
  canSpawn
  spawnedBy
  backends
  secrets
  path
  env
  createdBy
  createdAt
  updatedAt
  unattended
  pycode
  tscode
  codeOnly
  adiReports
  runnable
  running
  state
  atRunLimit
  caps
}`) as unknown as TypedDocumentString<SaveAgentMutation, SaveAgentMutationVariables>;
export const DeleteAgentDocument = new TypedDocumentString(`
    mutation DeleteAgent($name: String!) {
  deleteAgent(name: $name) {
    agents {
      ...AgentFields
    }
    form
    maxConcurrentRuns
    runningRuns
    projectRunLimits
    autoTitleEnabled
    spawnPolicy
    spawnRefusals
  }
}
    fragment AgentFields on Agent {
  name
  backend
  arguments
  executor
  tags
  starred
  project
  avatar
  avatarUrl
  binTools
  mcp
  prelude
  knowledge
  memory
  dispatch
  canSpawn
  spawnedBy
  backends
  secrets
  path
  env
  createdBy
  createdAt
  updatedAt
  unattended
  pycode
  tscode
  codeOnly
  adiReports
  runnable
  running
  state
  atRunLimit
  caps
}`) as unknown as TypedDocumentString<DeleteAgentMutation, DeleteAgentMutationVariables>;
export const SetAgentAvatarDocument = new TypedDocumentString(`
    mutation SetAgentAvatar($name: String!, $avatar: String) {
  setAgentAvatar(name: $name, avatar: $avatar) {
    agents {
      ...AgentFields
    }
    form
    maxConcurrentRuns
    runningRuns
    projectRunLimits
    autoTitleEnabled
    spawnPolicy
    spawnRefusals
  }
}
    fragment AgentFields on Agent {
  name
  backend
  arguments
  executor
  tags
  starred
  project
  avatar
  avatarUrl
  binTools
  mcp
  prelude
  knowledge
  memory
  dispatch
  canSpawn
  spawnedBy
  backends
  secrets
  path
  env
  createdBy
  createdAt
  updatedAt
  unattended
  pycode
  tscode
  codeOnly
  adiReports
  runnable
  running
  state
  atRunLimit
  caps
}`) as unknown as TypedDocumentString<SetAgentAvatarMutation, SetAgentAvatarMutationVariables>;
export const ConversationsDocument = new TypedDocumentString(`
    query Conversations($agents: [String!], $hidden: Boolean, $filter: String, $chatLimit: Int, $chatOffset: Int) {
  agents(ids: $agents) {
    ...ConversationAgentInfo
    interactive
    answerable
    conversations(
      limit: $chatLimit
      offset: $chatOffset
      hidden: $hidden
      filter: $filter
    ) {
      total
      limit
      offset
      hasNext
      hasPrev
      nextOffset
      prevOffset
      items {
        id
        title
        agentTitle
        message
        startedAt
        lastActivity
        running
        state
        hidden
        starred
        launchedBy
        overrides
        caps
        pendingQuestion
        outcome
        awaits
      }
    }
  }
}
    fragment ConversationAgentInfo on Agent {
  id
  name
  image
  project
  avatar
  avatarUrl
  starred
  backend
  runnable
  running
  state
  tags
  createdBy
  caps
}`) as unknown as TypedDocumentString<ConversationsQuery, ConversationsQueryVariables>;
export const ActiveThreadsDocument = new TypedDocumentString(`
    query ActiveThreads($recentMs: Int, $hidden: Boolean, $filter: String, $agents: [String!], $minCount: Int, $limit: Int, $beforeLastActivity: Int, $beforeId: String) {
  activeThreads(
    recentMs: $recentMs
    hidden: $hidden
    filter: $filter
    agents: $agents
    minCount: $minCount
    limit: $limit
    beforeLastActivity: $beforeLastActivity
    beforeId: $beforeId
  ) {
    id
    agent {
      name
      starred
      project
    }
    interactive
    answerable
    askingUser
    caps
    startedAt
    lastActivity
    message
    title
    agentTitle
    running
    state
    hidden
    starred
    launchedBy
    overrides
    pendingQuestion
    outcome
    awaits
  }
}
    `) as unknown as TypedDocumentString<ActiveThreadsQuery, ActiveThreadsQueryVariables>;
export const LegacyActiveThreadsDocument = new TypedDocumentString(`
    query LegacyActiveThreads($recentMs: Int, $hidden: Boolean, $filter: String, $limit: Int) {
  activeThreads(
    recentMs: $recentMs
    hidden: $hidden
    filter: $filter
    limit: $limit
  ) {
    id
    agent {
      name
      starred
      project
    }
    interactive
    answerable
    askingUser
    caps
    startedAt
    lastActivity
    message
    title
    agentTitle
    running
    state
    hidden
    starred
    launchedBy
    overrides
    pendingQuestion
    outcome
    awaits
  }
}
    `) as unknown as TypedDocumentString<
  LegacyActiveThreadsQuery,
  LegacyActiveThreadsQueryVariables
>;
export const ConversationDocument = new TypedDocumentString(`
    query Conversation($input: ConversationViewInput!) {
  conversation(input: $input) {
    ...ConversationFields
  }
}
    fragment MessageFields on Message {
  role
  text
  seq
  at
  pending
  queued
  mode
  images
  steps
  metrics
  markers
  reactions
}
fragment ConversationAgentInfo on Agent {
  id
  name
  image
  project
  avatar
  avatarUrl
  starred
  backend
  runnable
  running
  state
  tags
  createdBy
  caps
}
fragment ConversationFields on Conversation {
  id
  agent {
    ...ConversationAgentInfo
  }
  running
  state
  output
  attach
  interactive
  answerable
  cwd
  caps
  pendingQuestion
  awaits
  messages {
    ...MessageFields
  }
  totalMessages
  stats
}`) as unknown as TypedDocumentString<ConversationQuery, ConversationQueryVariables>;
export const LegacyConversationDocument = new TypedDocumentString(`
    query LegacyConversation($input: ConversationViewInput!) {
  conversation(input: $input) {
    ...LegacyConversationFields
  }
}
    fragment LegacyMessageFields on Message {
  role
  text
  seq
  at
  pending
  queued
  mode
  images
  steps
  metrics
  markers
}
fragment ConversationAgentInfo on Agent {
  id
  name
  image
  project
  avatar
  avatarUrl
  starred
  backend
  runnable
  running
  state
  tags
  createdBy
  caps
}
fragment LegacyConversationFields on Conversation {
  id
  agent {
    ...ConversationAgentInfo
  }
  running
  state
  output
  attach
  interactive
  answerable
  cwd
  caps
  pendingQuestion
  awaits
  messages {
    ...LegacyMessageFields
  }
  totalMessages
  stats
}`) as unknown as TypedDocumentString<LegacyConversationQuery, LegacyConversationQueryVariables>;
export const MessageStepsDocument = new TypedDocumentString(`
    query MessageSteps($agent: String!, $runId: String!, $turn: Int!, $from: Int!, $to: Int!) {
  messageSteps(agent: $agent, runId: $runId, turn: $turn, from: $from, to: $to)
}
    `) as unknown as TypedDocumentString<MessageStepsQuery, MessageStepsQueryVariables>;
export const StartConversationDocument = new TypedDocumentString(`
    mutation StartConversation($input: StartConversationInput!) {
  startConversation(input: $input) {
    agent
    runId
  }
}
    `) as unknown as TypedDocumentString<
  StartConversationMutation,
  StartConversationMutationVariables
>;
export const SendMessageDocument = new TypedDocumentString(`
    mutation SendMessage($input: SendMessageInput!) {
  sendMessage(input: $input) {
    ...ConversationFields
  }
}
    fragment MessageFields on Message {
  role
  text
  seq
  at
  pending
  queued
  mode
  images
  steps
  metrics
  markers
  reactions
}
fragment ConversationAgentInfo on Agent {
  id
  name
  image
  project
  avatar
  avatarUrl
  starred
  backend
  runnable
  running
  state
  tags
  createdBy
  caps
}
fragment ConversationFields on Conversation {
  id
  agent {
    ...ConversationAgentInfo
  }
  running
  state
  output
  attach
  interactive
  answerable
  cwd
  caps
  pendingQuestion
  awaits
  messages {
    ...MessageFields
  }
  totalMessages
  stats
}`) as unknown as TypedDocumentString<SendMessageMutation, SendMessageMutationVariables>;
export const StopConversationDocument = new TypedDocumentString(`
    mutation StopConversation($agent: String!, $runId: String!) {
  stopConversation(agent: $agent, runId: $runId)
}
    `) as unknown as TypedDocumentString<
  StopConversationMutation,
  StopConversationMutationVariables
>;
export const DeleteConversationDocument = new TypedDocumentString(`
    mutation DeleteConversation($agent: String!, $runId: String!) {
  deleteConversation(agent: $agent, runId: $runId)
}
    `) as unknown as TypedDocumentString<
  DeleteConversationMutation,
  DeleteConversationMutationVariables
>;
export const HideConversationDocument = new TypedDocumentString(`
    mutation HideConversation($agent: String!, $runId: String!, $hidden: Boolean!) {
  hideConversation(agent: $agent, runId: $runId, hidden: $hidden)
}
    `) as unknown as TypedDocumentString<
  HideConversationMutation,
  HideConversationMutationVariables
>;
export const StarConversationDocument = new TypedDocumentString(`
    mutation StarConversation($agent: String!, $runId: String!, $starred: Boolean!) {
  starConversation(agent: $agent, runId: $runId, starred: $starred)
}
    `) as unknown as TypedDocumentString<
  StarConversationMutation,
  StarConversationMutationVariables
>;
export const RenameConversationDocument = new TypedDocumentString(`
    mutation RenameConversation($agent: String!, $runId: String!, $title: String!) {
  renameConversation(agent: $agent, runId: $runId, title: $title)
}
    `) as unknown as TypedDocumentString<
  RenameConversationMutation,
  RenameConversationMutationVariables
>;
export const CancelQueuedMessageDocument = new TypedDocumentString(`
    mutation CancelQueuedMessage($agent: String!, $runId: String!, $index: Int!, $limit: Int, $fold: Boolean, $visibleEvents: [String!], $hiddenEvents: [String!]) {
  cancelQueuedMessage(
    agent: $agent
    runId: $runId
    index: $index
    limit: $limit
    fold: $fold
    visibleEvents: $visibleEvents
    hiddenEvents: $hiddenEvents
  ) {
    ...ConversationFields
  }
}
    fragment MessageFields on Message {
  role
  text
  seq
  at
  pending
  queued
  mode
  images
  steps
  metrics
  markers
  reactions
}
fragment ConversationAgentInfo on Agent {
  id
  name
  image
  project
  avatar
  avatarUrl
  starred
  backend
  runnable
  running
  state
  tags
  createdBy
  caps
}
fragment ConversationFields on Conversation {
  id
  agent {
    ...ConversationAgentInfo
  }
  running
  state
  output
  attach
  interactive
  answerable
  cwd
  caps
  pendingQuestion
  awaits
  messages {
    ...MessageFields
  }
  totalMessages
  stats
}`) as unknown as TypedDocumentString<
  CancelQueuedMessageMutation,
  CancelQueuedMessageMutationVariables
>;
export const RewindConversationDocument = new TypedDocumentString(`
    mutation RewindConversation($agent: String!, $runId: String!, $seq: Int!, $limit: Int, $fold: Boolean, $visibleEvents: [String!], $hiddenEvents: [String!]) {
  rewindConversation(
    agent: $agent
    runId: $runId
    seq: $seq
    limit: $limit
    fold: $fold
    visibleEvents: $visibleEvents
    hiddenEvents: $hiddenEvents
  ) {
    ...ConversationFields
  }
}
    fragment MessageFields on Message {
  role
  text
  seq
  at
  pending
  queued
  mode
  images
  steps
  metrics
  markers
  reactions
}
fragment ConversationAgentInfo on Agent {
  id
  name
  image
  project
  avatar
  avatarUrl
  starred
  backend
  runnable
  running
  state
  tags
  createdBy
  caps
}
fragment ConversationFields on Conversation {
  id
  agent {
    ...ConversationAgentInfo
  }
  running
  state
  output
  attach
  interactive
  answerable
  cwd
  caps
  pendingQuestion
  awaits
  messages {
    ...MessageFields
  }
  totalMessages
  stats
}`) as unknown as TypedDocumentString<
  RewindConversationMutation,
  RewindConversationMutationVariables
>;
export const AnswerQuestionDocument = new TypedDocumentString(`
    mutation AnswerQuestion($agent: String!, $runId: String!, $ask: String!, $replies: [String!]!, $limit: Int, $fold: Boolean, $visibleEvents: [String!], $hiddenEvents: [String!]) {
  answerQuestion(
    agent: $agent
    runId: $runId
    ask: $ask
    replies: $replies
    limit: $limit
    fold: $fold
    visibleEvents: $visibleEvents
    hiddenEvents: $hiddenEvents
  ) {
    ...ConversationFields
  }
}
    fragment MessageFields on Message {
  role
  text
  seq
  at
  pending
  queued
  mode
  images
  steps
  metrics
  markers
  reactions
}
fragment ConversationAgentInfo on Agent {
  id
  name
  image
  project
  avatar
  avatarUrl
  starred
  backend
  runnable
  running
  state
  tags
  createdBy
  caps
}
fragment ConversationFields on Conversation {
  id
  agent {
    ...ConversationAgentInfo
  }
  running
  state
  output
  attach
  interactive
  answerable
  cwd
  caps
  pendingQuestion
  awaits
  messages {
    ...MessageFields
  }
  totalMessages
  stats
}`) as unknown as TypedDocumentString<AnswerQuestionMutation, AnswerQuestionMutationVariables>;
export const IgnoreAwaitDocument = new TypedDocumentString(`
    mutation IgnoreAwait($agent: String!, $runId: String!, $id: String!) {
  ignoreAwait(agent: $agent, runId: $runId, id: $id)
}
    `) as unknown as TypedDocumentString<IgnoreAwaitMutation, IgnoreAwaitMutationVariables>;
export const HealthDocument = new TypedDocumentString(`
    query Health {
  health {
    ok
    service
    version
    uptimeSecs
  }
}
    `) as unknown as TypedDocumentString<HealthQuery, HealthQueryVariables>;
export const KnowledgeDocument = new TypedDocumentString(`
    query Knowledge {
  knowledge {
    bases {
      ...KnowledgeBaseFields
    }
    providers {
      name
      description
    }
    model
  }
}
    fragment KnowledgeBaseFields on KnowledgeBase {
  id
  level
  owner
  name
  provider
  description
  memory
  notes
  embedded
  stale
  error
  createdAt
  updatedAt
}`) as unknown as TypedDocumentString<KnowledgeQuery, KnowledgeQueryVariables>;
export const KnowledgeNotesDocument = new TypedDocumentString(`
    query KnowledgeNotes($base: String!, $tags: [String!], $limit: Int) {
  knowledgeNotes(base: $base, tags: $tags, limit: $limit) {
    base
    notes {
      ...KnowledgeNoteFields
    }
  }
}
    fragment KnowledgeNoteFields on KnowledgeNote {
  id
  base
  title
  body
  tags
  source
  embedded
  chunks
  model
  createdAt
  updatedAt
}`) as unknown as TypedDocumentString<KnowledgeNotesQuery, KnowledgeNotesQueryVariables>;
export const KnowledgeNoteDocument = new TypedDocumentString(`
    query KnowledgeNote($base: String!, $id: String!) {
  knowledgeNote(base: $base, id: $id) {
    ...KnowledgeNoteFields
  }
}
    fragment KnowledgeNoteFields on KnowledgeNote {
  id
  base
  title
  body
  tags
  source
  embedded
  chunks
  model
  createdAt
  updatedAt
}`) as unknown as TypedDocumentString<KnowledgeNoteQuery, KnowledgeNoteQueryVariables>;
export const SearchKnowledgeDocument = new TypedDocumentString(`
    query SearchKnowledge($input: SearchKnowledgeInput!) {
  searchKnowledge(input: $input) {
    query
    semantic
    bases
    hits {
      id
      base
      title
      body
      tags
      source
      embedded
      chunks
      model
      createdAt
      updatedAt
      score
      chunk
    }
  }
}
    `) as unknown as TypedDocumentString<SearchKnowledgeQuery, SearchKnowledgeQueryVariables>;
export const SimilarKnowledgeNotesDocument = new TypedDocumentString(`
    query SimilarKnowledgeNotes($input: SimilarKnowledgeNotesInput!) {
  similarKnowledgeNotes(input: $input) {
    base
    id
    model
    bases
    hits {
      id
      base
      title
      body
      tags
      source
      embedded
      chunks
      model
      createdAt
      updatedAt
      score
      chunk
    }
  }
}
    `) as unknown as TypedDocumentString<
  SimilarKnowledgeNotesQuery,
  SimilarKnowledgeNotesQueryVariables
>;
export const SimilarKnowledgePairsDocument = new TypedDocumentString(`
    query SimilarKnowledgePairs($input: SimilarKnowledgePairsInput) {
  similarKnowledgePairs(input: $input) {
    model
    bases
    minScore
    scanned
    totalEmbedded
    pairs {
      score
      chunkA
      chunkB
      a {
        ...KnowledgeNoteFields
      }
      b {
        ...KnowledgeNoteFields
      }
    }
  }
}
    fragment KnowledgeNoteFields on KnowledgeNote {
  id
  base
  title
  body
  tags
  source
  embedded
  chunks
  model
  createdAt
  updatedAt
}`) as unknown as TypedDocumentString<
  SimilarKnowledgePairsQuery,
  SimilarKnowledgePairsQueryVariables
>;
export const KnowledgeSimilarityMapDocument = new TypedDocumentString(`
    query KnowledgeSimilarityMap($input: KnowledgeSimilarityMapInput) {
  knowledgeSimilarityMap(input: $input) {
    model
    bases
    minScore
    totalEmbedded
    clusters
    points {
      x
      y
      cluster
      note {
        ...KnowledgeNoteFields
      }
    }
    edges {
      aBase
      aId
      bBase
      bId
      score
    }
  }
}
    fragment KnowledgeNoteFields on KnowledgeNote {
  id
  base
  title
  body
  tags
  source
  embedded
  chunks
  model
  createdAt
  updatedAt
}`) as unknown as TypedDocumentString<
  KnowledgeSimilarityMapQuery,
  KnowledgeSimilarityMapQueryVariables
>;
export const CreateKnowledgeBaseDocument = new TypedDocumentString(`
    mutation CreateKnowledgeBase($input: CreateKnowledgeBaseInput!) {
  createKnowledgeBase(input: $input) {
    bases {
      ...KnowledgeBaseFields
    }
    providers {
      name
      description
    }
    model
  }
}
    fragment KnowledgeBaseFields on KnowledgeBase {
  id
  level
  owner
  name
  provider
  description
  memory
  notes
  embedded
  stale
  error
  createdAt
  updatedAt
}`) as unknown as TypedDocumentString<
  CreateKnowledgeBaseMutation,
  CreateKnowledgeBaseMutationVariables
>;
export const RemoveKnowledgeBaseDocument = new TypedDocumentString(`
    mutation RemoveKnowledgeBase($base: String!) {
  removeKnowledgeBase(base: $base) {
    bases {
      ...KnowledgeBaseFields
    }
    providers {
      name
      description
    }
    model
  }
}
    fragment KnowledgeBaseFields on KnowledgeBase {
  id
  level
  owner
  name
  provider
  description
  memory
  notes
  embedded
  stale
  error
  createdAt
  updatedAt
}`) as unknown as TypedDocumentString<
  RemoveKnowledgeBaseMutation,
  RemoveKnowledgeBaseMutationVariables
>;
export const ReembedKnowledgeDocument = new TypedDocumentString(`
    mutation ReembedKnowledge($base: String!) {
  reembedKnowledge(base: $base) {
    base
    scanned
    embedded
    unchanged
    chunks
    failed
  }
}
    `) as unknown as TypedDocumentString<
  ReembedKnowledgeMutation,
  ReembedKnowledgeMutationVariables
>;
export const AddKnowledgeNoteDocument = new TypedDocumentString(`
    mutation AddKnowledgeNote($input: AddKnowledgeNoteInput!) {
  addKnowledgeNote(input: $input) {
    note {
      ...KnowledgeNoteFields
    }
    embedded
    embedError
  }
}
    fragment KnowledgeNoteFields on KnowledgeNote {
  id
  base
  title
  body
  tags
  source
  embedded
  chunks
  model
  createdAt
  updatedAt
}`) as unknown as TypedDocumentString<AddKnowledgeNoteMutation, AddKnowledgeNoteMutationVariables>;
export const EditKnowledgeNoteDocument = new TypedDocumentString(`
    mutation EditKnowledgeNote($input: EditKnowledgeNoteInput!) {
  editKnowledgeNote(input: $input) {
    note {
      ...KnowledgeNoteFields
    }
    embedded
    embedError
  }
}
    fragment KnowledgeNoteFields on KnowledgeNote {
  id
  base
  title
  body
  tags
  source
  embedded
  chunks
  model
  createdAt
  updatedAt
}`) as unknown as TypedDocumentString<
  EditKnowledgeNoteMutation,
  EditKnowledgeNoteMutationVariables
>;
export const RemoveKnowledgeNoteDocument = new TypedDocumentString(`
    mutation RemoveKnowledgeNote($base: String!, $id: String!) {
  removeKnowledgeNote(base: $base, id: $id) {
    base
    notes {
      ...KnowledgeNoteFields
    }
  }
}
    fragment KnowledgeNoteFields on KnowledgeNote {
  id
  base
  title
  body
  tags
  source
  embedded
  chunks
  model
  createdAt
  updatedAt
}`) as unknown as TypedDocumentString<
  RemoveKnowledgeNoteMutation,
  RemoveKnowledgeNoteMutationVariables
>;
export const ProjectsDocument = new TypedDocumentString(`
    query Projects {
  projects {
    ...ProjectFields
  }
}
    fragment ProjectFields on Project {
  id
  name
  description
  parent
  createdAt
  archivedAt
}`) as unknown as TypedDocumentString<ProjectsQuery, ProjectsQueryVariables>;
export const ProjectDocument = new TypedDocumentString(`
    query Project($id: String!) {
  project(id: $id) {
    ...ProjectFields
  }
}
    fragment ProjectFields on Project {
  id
  name
  description
  parent
  createdAt
  archivedAt
}`) as unknown as TypedDocumentString<ProjectQuery, ProjectQueryVariables>;
export const CreateProjectDocument = new TypedDocumentString(`
    mutation CreateProject($input: CreateProjectInput!) {
  createProject(input: $input) {
    ...ProjectFields
  }
}
    fragment ProjectFields on Project {
  id
  name
  description
  parent
  createdAt
  archivedAt
}`) as unknown as TypedDocumentString<CreateProjectMutation, CreateProjectMutationVariables>;
export const ArchiveProjectDocument = new TypedDocumentString(`
    mutation ArchiveProject($id: String!) {
  archiveProject(id: $id) {
    ...ProjectFields
  }
}
    fragment ProjectFields on Project {
  id
  name
  description
  parent
  createdAt
  archivedAt
}`) as unknown as TypedDocumentString<ArchiveProjectMutation, ArchiveProjectMutationVariables>;
export const UnarchiveProjectDocument = new TypedDocumentString(`
    mutation UnarchiveProject($id: String!) {
  unarchiveProject(id: $id) {
    ...ProjectFields
  }
}
    fragment ProjectFields on Project {
  id
  name
  description
  parent
  createdAt
  archivedAt
}`) as unknown as TypedDocumentString<UnarchiveProjectMutation, UnarchiveProjectMutationVariables>;
export const RemoveProjectDocument = new TypedDocumentString(`
    mutation RemoveProject($id: String!) {
  removeProject(id: $id) {
    ...ProjectFields
  }
}
    fragment ProjectFields on Project {
  id
  name
  description
  parent
  createdAt
  archivedAt
}`) as unknown as TypedDocumentString<RemoveProjectMutation, RemoveProjectMutationVariables>;
export const TasksDocument = new TypedDocumentString(`
    query Tasks {
  tasks {
    ...TaskListFields
  }
}
    fragment TaskListFields on Task {
  id
  title
  status
  effective
  project
  cwd
  parent
  blockedBy
  blocks
  tag
  assignee
  childrenTotal
  childrenOpen
  blockedByOpen
  startAt
  dueAt
  createdAt
  updatedAt
  outputSchema
  giveUpReason
  workflowRun
}`) as unknown as TypedDocumentString<TasksQuery, TasksQueryVariables>;
export const TasksWorkspaceDocument = new TypedDocumentString(`
    query TasksWorkspace {
  tasks {
    ...TaskListFields
  }
  taskConversations {
    taskId
    count
    runningAgents
  }
  projects {
    ...ProjectFields
  }
}
    fragment ProjectFields on Project {
  id
  name
  description
  parent
  createdAt
  archivedAt
}
fragment TaskListFields on Task {
  id
  title
  status
  effective
  project
  cwd
  parent
  blockedBy
  blocks
  tag
  assignee
  childrenTotal
  childrenOpen
  blockedByOpen
  startAt
  dueAt
  createdAt
  updatedAt
  outputSchema
  giveUpReason
  workflowRun
}`) as unknown as TypedDocumentString<TasksWorkspaceQuery, TasksWorkspaceQueryVariables>;
export const LegacyTasksWorkspaceDocument = new TypedDocumentString(`
    query LegacyTasksWorkspace {
  tasks {
    ...TaskListFields
  }
  taskConversations {
    taskId
    count
  }
  projects {
    ...ProjectFields
  }
}
    fragment ProjectFields on Project {
  id
  name
  description
  parent
  createdAt
  archivedAt
}
fragment TaskListFields on Task {
  id
  title
  status
  effective
  project
  cwd
  parent
  blockedBy
  blocks
  tag
  assignee
  childrenTotal
  childrenOpen
  blockedByOpen
  startAt
  dueAt
  createdAt
  updatedAt
  outputSchema
  giveUpReason
  workflowRun
}`) as unknown as TypedDocumentString<
  LegacyTasksWorkspaceQuery,
  LegacyTasksWorkspaceQueryVariables
>;
export const TaskByIdDocument = new TypedDocumentString(`
    query TaskById($id: String!) {
  task(id: $id) {
    ...TaskFields
  }
}
    fragment TaskListFields on Task {
  id
  title
  status
  effective
  project
  cwd
  parent
  blockedBy
  blocks
  tag
  assignee
  childrenTotal
  childrenOpen
  blockedByOpen
  startAt
  dueAt
  createdAt
  updatedAt
  outputSchema
  giveUpReason
  workflowRun
}
fragment TaskFields on Task {
  ...TaskListFields
  details
  input
  result
}`) as unknown as TypedDocumentString<TaskByIdQuery, TaskByIdQueryVariables>;
export const TaskBodiesDocument = new TypedDocumentString(`
    query TaskBodies {
  tasks {
    id
    details
  }
}
    `) as unknown as TypedDocumentString<TaskBodiesQuery, TaskBodiesQueryVariables>;
export const TaskConversationsDocument = new TypedDocumentString(`
    query TaskConversations {
  taskConversations {
    taskId
    count
    runningAgents
  }
}
    `) as unknown as TypedDocumentString<TaskConversationsQuery, TaskConversationsQueryVariables>;
export const TaskDetailDocument = new TypedDocumentString(`
    query TaskDetail($id: String!) {
  taskDetail(id: $id) {
    id
    conversations {
      agent
      runId
      title
      preview
      turnCount
      lastActivity
      running
    }
    activity {
      kind
      what
      at
      relatedTaskId
      agent
      runId
    }
    comments {
      id
      taskId
      author
      body
      createdAt
    }
  }
}
    `) as unknown as TypedDocumentString<TaskDetailQuery, TaskDetailQueryVariables>;
export const TaskCommentsDocument = new TypedDocumentString(`
    query TaskComments($id: String!) {
  taskComments(id: $id) {
    id
    taskId
    author
    body
    createdAt
  }
}
    `) as unknown as TypedDocumentString<TaskCommentsQuery, TaskCommentsQueryVariables>;
export const CreateTaskDocument = new TypedDocumentString(`
    mutation CreateTask($input: CreateTaskInput!) {
  createTask(input: $input) {
    ...TaskListFields
  }
}
    fragment TaskListFields on Task {
  id
  title
  status
  effective
  project
  cwd
  parent
  blockedBy
  blocks
  tag
  assignee
  childrenTotal
  childrenOpen
  blockedByOpen
  startAt
  dueAt
  createdAt
  updatedAt
  outputSchema
  giveUpReason
  workflowRun
}`) as unknown as TypedDocumentString<CreateTaskMutation, CreateTaskMutationVariables>;
export const UpdateTaskDocument = new TypedDocumentString(`
    mutation UpdateTask($input: UpdateTaskInput!) {
  updateTask(input: $input) {
    ...TaskListFields
  }
}
    fragment TaskListFields on Task {
  id
  title
  status
  effective
  project
  cwd
  parent
  blockedBy
  blocks
  tag
  assignee
  childrenTotal
  childrenOpen
  blockedByOpen
  startAt
  dueAt
  createdAt
  updatedAt
  outputSchema
  giveUpReason
  workflowRun
}`) as unknown as TypedDocumentString<UpdateTaskMutation, UpdateTaskMutationVariables>;
export const CompleteTaskDocument = new TypedDocumentString(`
    mutation CompleteTask($id: String!, $result: JSON) {
  completeTask(id: $id, result: $result) {
    ...TaskListFields
  }
}
    fragment TaskListFields on Task {
  id
  title
  status
  effective
  project
  cwd
  parent
  blockedBy
  blocks
  tag
  assignee
  childrenTotal
  childrenOpen
  blockedByOpen
  startAt
  dueAt
  createdAt
  updatedAt
  outputSchema
  giveUpReason
  workflowRun
}`) as unknown as TypedDocumentString<CompleteTaskMutation, CompleteTaskMutationVariables>;
export const ReopenTaskDocument = new TypedDocumentString(`
    mutation ReopenTask($id: String!) {
  reopenTask(id: $id) {
    ...TaskListFields
  }
}
    fragment TaskListFields on Task {
  id
  title
  status
  effective
  project
  cwd
  parent
  blockedBy
  blocks
  tag
  assignee
  childrenTotal
  childrenOpen
  blockedByOpen
  startAt
  dueAt
  createdAt
  updatedAt
  outputSchema
  giveUpReason
  workflowRun
}`) as unknown as TypedDocumentString<ReopenTaskMutation, ReopenTaskMutationVariables>;
export const ArchiveTaskDocument = new TypedDocumentString(`
    mutation ArchiveTask($id: String!, $cascade: Boolean) {
  archiveTask(id: $id, cascade: $cascade) {
    ...TaskListFields
  }
}
    fragment TaskListFields on Task {
  id
  title
  status
  effective
  project
  cwd
  parent
  blockedBy
  blocks
  tag
  assignee
  childrenTotal
  childrenOpen
  blockedByOpen
  startAt
  dueAt
  createdAt
  updatedAt
  outputSchema
  giveUpReason
  workflowRun
}`) as unknown as TypedDocumentString<ArchiveTaskMutation, ArchiveTaskMutationVariables>;
export const GiveUpTaskDocument = new TypedDocumentString(`
    mutation GiveUpTask($id: String!, $reason: String!) {
  giveUpTask(id: $id, reason: $reason) {
    ...TaskListFields
  }
}
    fragment TaskListFields on Task {
  id
  title
  status
  effective
  project
  cwd
  parent
  blockedBy
  blocks
  tag
  assignee
  childrenTotal
  childrenOpen
  blockedByOpen
  startAt
  dueAt
  createdAt
  updatedAt
  outputSchema
  giveUpReason
  workflowRun
}`) as unknown as TypedDocumentString<GiveUpTaskMutation, GiveUpTaskMutationVariables>;
export const DeleteTaskDocument = new TypedDocumentString(`
    mutation DeleteTask($id: String!) {
  deleteTask(id: $id) {
    ...TaskListFields
  }
}
    fragment TaskListFields on Task {
  id
  title
  status
  effective
  project
  cwd
  parent
  blockedBy
  blocks
  tag
  assignee
  childrenTotal
  childrenOpen
  blockedByOpen
  startAt
  dueAt
  createdAt
  updatedAt
  outputSchema
  giveUpReason
  workflowRun
}`) as unknown as TypedDocumentString<DeleteTaskMutation, DeleteTaskMutationVariables>;
export const AddTaskCommentDocument = new TypedDocumentString(`
    mutation AddTaskComment($id: String!, $body: String!, $author: String) {
  addTaskComment(id: $id, body: $body, author: $author) {
    id
    taskId
    author
    body
    createdAt
  }
}
    `) as unknown as TypedDocumentString<AddTaskCommentMutation, AddTaskCommentMutationVariables>;
export const DeleteTaskCommentDocument = new TypedDocumentString(`
    mutation DeleteTaskComment($id: String!, $commentId: String!) {
  deleteTaskComment(id: $id, commentId: $commentId) {
    id
    taskId
    author
    body
    createdAt
  }
}
    `) as unknown as TypedDocumentString<
  DeleteTaskCommentMutation,
  DeleteTaskCommentMutationVariables
>;
export const AddTaskBlockerDocument = new TypedDocumentString(`
    mutation AddTaskBlocker($id: String!, $blockerId: String!) {
  addTaskBlocker(id: $id, blockerId: $blockerId) {
    ...TaskListFields
  }
}
    fragment TaskListFields on Task {
  id
  title
  status
  effective
  project
  cwd
  parent
  blockedBy
  blocks
  tag
  assignee
  childrenTotal
  childrenOpen
  blockedByOpen
  startAt
  dueAt
  createdAt
  updatedAt
  outputSchema
  giveUpReason
  workflowRun
}`) as unknown as TypedDocumentString<AddTaskBlockerMutation, AddTaskBlockerMutationVariables>;
export const RemoveTaskBlockerDocument = new TypedDocumentString(`
    mutation RemoveTaskBlocker($id: String!, $blockerId: String!) {
  removeTaskBlocker(id: $id, blockerId: $blockerId) {
    ...TaskListFields
  }
}
    fragment TaskListFields on Task {
  id
  title
  status
  effective
  project
  cwd
  parent
  blockedBy
  blocks
  tag
  assignee
  childrenTotal
  childrenOpen
  blockedByOpen
  startAt
  dueAt
  createdAt
  updatedAt
  outputSchema
  giveUpReason
  workflowRun
}`) as unknown as TypedDocumentString<
  RemoveTaskBlockerMutation,
  RemoveTaskBlockerMutationVariables
>;
