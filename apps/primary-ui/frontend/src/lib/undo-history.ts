import { useCallback, useRef, useState } from "react";

export interface UndoHistory<T> {
  past: T[];
  present: T;
  future: T[];
  /** Increments whenever an explicit undo/redo/reset restores state externally. */
  revision: number;
}

const MAX_HISTORY = 200;
const COALESCE_MS = 450;

export function createHistory<T>(initial: T): UndoHistory<T> {
  return { past: [], present: initial, future: [], revision: 0 };
}

export function pushHistory<T>(
  state: UndoHistory<T>,
  next: T,
  options?: { coalesce?: boolean; isEqual?: (a: T, b: T) => boolean },
): UndoHistory<T> {
  const eq = options?.isEqual ?? Object.is;
  if (eq(state.present, next)) return state;

  if (options?.coalesce && state.past.length > 0) {
    return {
      past: state.past,
      present: next,
      future: [],
      revision: state.revision,
    };
  }

  const past =
    state.past.length >= MAX_HISTORY
      ? [...state.past.slice(state.past.length - MAX_HISTORY + 1), state.present]
      : [...state.past, state.present];

  return {
    past,
    present: next,
    future: [],
    revision: state.revision,
  };
}

export function undoHistory<T>(state: UndoHistory<T>): UndoHistory<T> {
  if (state.past.length === 0) return state;
  const previous = state.past[state.past.length - 1];
  return {
    past: state.past.slice(0, -1),
    present: previous,
    future: [state.present, ...state.future].slice(0, MAX_HISTORY),
    revision: state.revision + 1,
  };
}

export function redoHistory<T>(state: UndoHistory<T>): UndoHistory<T> {
  if (state.future.length === 0) return state;
  const [next, ...rest] = state.future;
  return {
    past: [...state.past, state.present].slice(-MAX_HISTORY),
    present: next,
    future: rest,
    revision: state.revision + 1,
  };
}

export interface UseUndoState<T> {
  value: T;
  revision: number;
  set: (next: T, options?: { immediate?: boolean }) => void;
  reset: (initial: T) => void;
  undo: () => void;
  redo: () => void;
  canUndo: boolean;
  canRedo: boolean;
}

/**
 * Undo/redo state hook with typing coalescing:
 * rapid edits within `COALESCE_MS` merge into one undo step unless `immediate: true` is passed
 * (e.g. for toolbar formatting, row/column insert/delete, or large pastes).
 */
export function useUndoState<T>(initial: T, isEqual?: (a: T, b: T) => boolean): UseUndoState<T> {
  const [history, setHistory] = useState<UndoHistory<T>>(() => createHistory(initial));
  const lastEditAtRef = useRef<number>(0);

  const set = useCallback(
    (next: T, options?: { immediate?: boolean }) => {
      const now = Date.now();
      const coalesce = !options?.immediate && now - lastEditAtRef.current < COALESCE_MS;
      lastEditAtRef.current = options?.immediate ? 0 : now;
      setHistory((current) => pushHistory(current, next, { coalesce, isEqual }));
    },
    [isEqual],
  );

  const reset = useCallback((fresh: T) => {
    lastEditAtRef.current = 0;
    setHistory((current) => ({
      past: [],
      present: fresh,
      future: [],
      revision: current.revision + 1,
    }));
  }, []);

  const undo = useCallback(() => {
    lastEditAtRef.current = 0;
    setHistory((current) => undoHistory(current));
  }, []);

  const redo = useCallback(() => {
    lastEditAtRef.current = 0;
    setHistory((current) => redoHistory(current));
  }, []);

  return {
    value: history.present,
    revision: history.revision,
    set,
    reset,
    undo,
    redo,
    canUndo: history.past.length > 0,
    canRedo: history.future.length > 0,
  };
}
