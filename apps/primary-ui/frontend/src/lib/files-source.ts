import { createMachineChoice } from "./machine-choice";

/**
 * Whose ADI store is open in Files. A file store lives on one machine, so this is a single choice:
 * a paired node's petname, or `undefined` for this machine. Kept apart from tasks, knowledge,
 * settings, and marketplace so browsing one does not silently retarget another.
 */
const choice = createMachineChoice("adi-files-source");

export const readFilesSource = choice.read;
export const setFilesSource = choice.set;
export const useFilesSource = choice.use;
