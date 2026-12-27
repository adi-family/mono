import { selectedSources } from "./app-chat-sources";
import { createMachineSources } from "./machine-sources";

/**
 * Whose knowledge bases are open. Like chats, knowledge bases and notes can be browsed and
 * searched across multiple machines at once. Kept apart from chat, tasks, settings, and
 * marketplace so browsing one does not silently retarget another.
 */
const sources = createMachineSources("adi-knowledge-sources", "adi-knowledge-source");

export const readKnowledgeSources = sources.read;
export const setKnowledgeSources = sources.set;
export const toggleKnowledgeSource = sources.toggle;
export const includeKnowledgeSource = sources.include;
export const useKnowledgeSources = sources.use;

/** Single-machine helper kept for link handlers and tests. */
export const setKnowledgeSource = sources.selectOnly;
export function readKnowledgeSource(): string | undefined {
  return selectedSources(sources.read())[0];
}
