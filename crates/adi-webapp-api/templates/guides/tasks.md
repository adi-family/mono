# Tasks

A simple task tree stored at `~/.adi/mono/tasks/tasks.json`. Use it to track the work you and
the user agree on, so progress survives across runs.

## Do it
- List: `{{cli}} tasks list` or `GET /api/tasks`. Panel: `/tasks`.
- Create: `POST /api/tasks/create` (`{ "title", "project", "parent", "tag", "details" }`).
  `project` and `parent` are optional ids — a task can belong to a project and nest under
  another task.
- Comments: `{{cli}} tasks comment <id> "<body>"` / `{{cli}} tasks comments <id>`, or `GET /api/tasks/comments?id=<id>` · `POST /api/tasks/comments/add` · `/comments/delete`.
- Blockers: `{{cli}} tasks block <id> --by <blocker-id>` / `{{cli}} tasks unblock <id> --by <blocker-id>`, or `POST /api/tasks/blockers/add` · `/blockers/remove`. An open task with any open blocker has effective status `blocked`.
- Schedule: optional `start_at` and `due_at` (Unix seconds on REST/GraphQL, or `YYYY-MM-DD` / RFC 3339 / Unix seconds via `--start-at` and `--due-at` on CLI).
- Close / reopen / archive / delete: `POST /api/tasks/archive` · `/reopen` · `/delete`.

## Notes
- The explorer's per-project badge counts open tasks — set `project` so work shows up where it
  belongs.
- Prefer small, verifiable tasks; close each as you confirm it rather than batching.
