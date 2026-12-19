---
name: adi-tasks
description: List, inspect, create, update, and complete tasks in your self-hosted ADI task tracker.
---

# Working with ADI Tasks

Use the `adi` MCP server to manage the user's ADI tasks and subtasks.

## Core workflow
1. **List tasks**: Call `adi_tasks_list` with optional filters (`project`, `status`: `open` | `done` | `archived`, `tag`, `parent`).
2. **Inspect details**: Call `adi_tasks_show(id)` to see full task details, subtasks, assignee, and recorded result.
3. **Create a task**: Call `adi_tasks_create(title, details?, project?, parent?, tag?, assignee?)`.
4. **Update or complete**:
   - Call `adi_tasks_update(id, title?, details?, status?, tag?, assignee?)` to edit fields or reopen a task.
   - Call `adi_tasks_complete(id, result?)` to mark a task done and attach an optional structured result summary.
