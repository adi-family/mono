import { createMachineChoice } from "./machine-choice";

/**
 * Whose analytics are open: a paired node's petname, or `undefined` for this machine.
 */
const choice = createMachineChoice("adi-analytics-source");

export const readAnalyticsSource = choice.read;
export const setAnalyticsSource = choice.set;
export const useAnalyticsSource = choice.use;
