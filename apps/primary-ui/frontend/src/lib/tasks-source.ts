import { createMachineChoice } from "./machine-choice";

/**
 * Whose tasks are open. A task store lives on one machine, so this is a single choice: a paired
 * node's petname, or `undefined` for this machine. Kept apart from settings and marketplace so
 * browsing one does not silently retarget the other.
 */
const choice = createMachineChoice("adi-tasks-source");

export const readTasksSource = choice.read;
export const setTasksSource = choice.set;
export const useTasksSource = choice.use;
