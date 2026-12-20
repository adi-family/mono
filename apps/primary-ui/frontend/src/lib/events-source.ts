import { createMachineChoice } from "./machine-choice";

/**
 * Whose event logs are open: a paired node's petname, or `undefined` for this machine.
 */
const choice = createMachineChoice("adi-events-source");

export const readEventsSource = choice.read;
export const setEventsSource = choice.set;
export const useEventsSource = choice.use;
