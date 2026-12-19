---
name: adi-agents
description: List, message, monitor, answer pending questions for, and stop self-hosted ADI agents on your connected local or headless machines.
---

# Working with ADI Agents

Use the `adi` MCP server to interact with the user's self-hosted ADI agents.

## Core workflow
1. **Discover agents**: Call `adi_agents_list` (filter with `project`, `search`, or `limit` if the user has many agents). Call `adi_status` for an overall snapshot of the node, projects, and active runs.
2. **Inspect recent runs**: Call `adi_agent_runs` with an `agent` name (or omit `agent` to see recent runs across all permitted agents).
3. **Send a message or start a run**: Call `adi_agent_send(agent, message, run_id?, wait_seconds?)`.
   - `adi_agent_send` waits up to 40 seconds for a settled answer.
   - If the response status is `completed`, relay the agent's reply clearly.
   - If the response status is `running`, tell the user the run is still active with its `run_id` and call `adi_agent_status(agent, run_id, wait_seconds: 30)` when checking back.
   - If the response status is `needs_input`, present the agent's exact question and options to the user, then forward the user's answer via `adi_agent_answer(agent, run_id, replies)`.
4. **Stop a run**: Only call `adi_agent_stop(agent, run_id)` when the user explicitly asks to stop or cancel an active run.
5. **Multiple machines**: If `adi_nodes_list` is available, check which ADI machines are online and pass the optional `node` argument when the user targets a specific machine.
