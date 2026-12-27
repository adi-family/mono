import { selectedSources } from "./app-chat-sources";
import { createMachineSources } from "./machine-sources";

/**
 * Whose tasks are open. Like chats, tasks can be viewed and worked across multiple machines at
 * once. Kept apart from chat, knowledge, settings, and marketplace so browsing one does not
 * silently retarget another.
 */
const sources = createMachineSources("adi-tasks-sources", "adi-tasks-source");

export const readTasksSources = sources.read;
export const setTasksSources = sources.set;
export const toggleTasksSource = sources.toggle;
export const includeTasksSource = sources.include;
export const useTasksSources = sources.use;

/** Single-machine helper kept for link handlers and tests. */
export const setTasksSource = sources.selectOnly;
export function readTasksSource(): string | undefined {
  return selectedSources(sources.read())[0];
}
