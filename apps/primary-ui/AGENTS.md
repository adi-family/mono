# primary-ui — frontend rules

## Data loading, local persistence & render stability

Follow these rules for **all** data-loading views (GraphQL, REST, WebSocket live pushes, or custom async functions):

1. **Separate fetching from storage and reconciliation.**
   - Do not couple local caching to a single transport. Keep a transport-agnostic local model store (`createLocalListStore` in `frontend/src/lib/local-model-store.ts`, backed by `saved-results.ts`) that owns browser persistence and row reconciliation.
   - Any producer — a GraphQL list query, a REST endpoint, a `/api/ws` push, a secondary single-item fetch (e.g. REST detail or live snapshot), or a local optimistic edit — writes through the same store (`replace`, `patchItem`, `upsertItem`, `removeItem`, `patchAllViews`), which always holds the latest state. Browser storage can lag behind it: a view's first result is stored at once, later ones within five minutes or as soon as the page is left or hidden.

2. **Instant first-paint from local state, then silent background refresh (SWR).**
   - Hydrate queries synchronously from browser storage via `persistedEndpointOptions` (`initialData` + `initialDataUpdatedAt`) so page reloads show the latest known state immediately before the server responds.
   - Use `placeholderData: keepPreviousData` so switching filters or view parameters never unmounts the list or flashes an empty/loading state.
   - Always validate/parse stored payloads on read; never trust raw `localStorage` data blindly.

3. **Persist filters and view state alongside the cached data.**
   - Persist user-facing filters, grouping, ordering, and selected sources with `useLocalStorageState` (with a validating codec), and include those parameters in the store's `viewId` / `queryKey` so a reload restores both the exact filter and its cached rows.

4. **Control rendering: reconcile by key and never re-render unchanged rows.**
   - Reconcile refreshed collections with `reconcileList` / `useStableList` (`frontend/src/lib/local-model-store.ts`): deleted rows are removed, added/changed rows update, and **unchanged rows preserve their exact object reference** (and the array keeps its reference if nothing changed).
   - Wrap list sections and row components in `React.memo` and pass referentially stable callbacks (`useCallback` / `actionsRef` / index-or-key handlers) rather than creating inline closures inside `.map(...)`.
   - Reference implementation: `activeThreadsStore` in `frontend/src/lib/app-chat.ts`, `frontend/src/lib/app-chat-list.tsx`, and `frontend/src/components/chat-sidebar/ActiveThreadsSection.tsx`.
