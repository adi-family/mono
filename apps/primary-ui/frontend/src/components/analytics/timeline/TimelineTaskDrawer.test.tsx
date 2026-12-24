import assert from "node:assert/strict";
import { test } from "node:test";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";

import { buildTaskIndex, wholeTaskKey, type TaskRow } from "../../../lib/tasks";
import { TimelineTaskDrawer } from "./TimelineTaskDrawer";

const listed: TaskRow = {
  id: "T-3",
  title: "Count the containers",
  status: "done",
  effective: "done",
  children_total: 0,
  children_open: 0,
  created_at: 1_700_000_000,
  updated_at: 1_700_000_000,
};
const held = { details: "Only the blue ones", result: { counted: 417 } };

/** What the drawer of T-3 shows when the timeline lists it as `row`. */
function drawer(row: TaskRow, cache = new QueryClient()) {
  const { enrichedById, childrenByParent } = buildTaskIndex([row], {});
  return renderToStaticMarkup(
    <QueryClientProvider client={cache}>
      <MemoryRouter>
        <TimelineTaskDrawer
          taskId="T-3"
          enrichedById={enrichedById}
          childrenByParent={childrenByParent}
          projectPathById={new Map()}
          onSelectTask={() => {}}
          onClose={() => {}}
        />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

test("the drawer reads the details and the result that the listed task lacks", (context) => {
  const cache = new QueryClient();
  context.after(() => cache.clear());
  assert.match(drawer(listed, cache), /Loading details…/);

  // A late live answer about the task that was open before lands under the key of this one.
  const key = wholeTaskKey(undefined, "T-3");
  cache.setQueryData(key, { ...listed, id: "T-2", details: "Mention the lighthouse" });
  assert.doesNotMatch(drawer(listed, cache), /lighthouse/);

  cache.setQueryData(key, { ...listed, ...held });
  assert.match(drawer(listed, cache), /Only the blue ones.*&quot;counted&quot;: 417/s);
  assert.doesNotMatch(drawer(listed, cache), /Loading details…/);
});

test("the drawer shows what a node without GraphQL lists with the task", () => {
  const shown = drawer({ ...listed, ...held });
  assert.match(shown, /Only the blue ones.*&quot;counted&quot;: 417/s);
  assert.doesNotMatch(shown, /Loading details…/);
});
