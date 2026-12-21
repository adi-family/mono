---
name: adi-knowledge
description: Browse, search (semantic or exact text), read, create, and update markdown notes in your ADI knowledge bases.
---

# Working with ADI Knowledge Bases

Use the `adi` MCP server to query and maintain the user's local ADI knowledge bases.

## Core workflow
1. **List available bases**: Call `adi_knowledge_list_bases` first to see exact base IDs (such as `global/<name>`, `project:<project>/<name>`, or `agent:<agent>/memory`) and note counts.
2. **Browse notes in a base**: Call `adi_knowledge_list_notes(base, tags?, limit?)` to list notes in a base newest-first without needing a search query.
3. **Search notes**: Call `adi_knowledge_search(query, bases?, limit?, text_only?)`.
   - Use semantic search (`text_only: false`, default) for conceptual questions.
   - Use exact substring/keyword search (`text_only: true`) when looking up specific identifiers, commands, or filenames.
4. **Read full note**: Search and listing return summaries; always call `adi_knowledge_get(base, id)` when the user needs the full content of a note.
5. **Write or update notes**:
   - Call `adi_knowledge_add(base, title, body, tags?, source?)` to save a new note.
   - Call `adi_knowledge_edit(base, id, title?, body?, tags?, source?)` to update an existing note (omitted fields stay unchanged).
   - Confirm the target `base` if it is ambiguous before writing.
