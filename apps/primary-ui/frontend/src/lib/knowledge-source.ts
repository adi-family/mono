import { createMachineChoice } from "./machine-choice";

/**
 * Whose knowledge bases are open. A knowledge store lives on one machine, so this is a single
 * choice: a paired node's petname, or `undefined` for this machine. Kept apart from tasks,
 * settings, and marketplace so browsing one does not silently retarget another.
 */
const choice = createMachineChoice("adi-knowledge-source");

export const readKnowledgeSource = choice.read;
export const setKnowledgeSource = choice.set;
export const useKnowledgeSource = choice.use;
