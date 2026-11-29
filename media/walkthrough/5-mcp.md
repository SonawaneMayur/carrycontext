# Let assistants fetch context through MCP

Instead of reading a file, assistants that support the Model Context Protocol can call CarryContext's tools:

| Tool | Gives |
|---|---|
| `get_handoff` | the handoff for a branch |
| `search_decisions` | what was decided, and why |
| `list_handoffs`, `search_handoffs` | earlier sessions |
| `list_projects` | the projects it may read |

**Connect Assistants to the MCP Server…** sets up Claude Code, Gemini CLI or VS Code (Copilot) in this project, or shows the block to add for Codex. Restart the assistant afterwards.

It's local and read-only. Each server reads **only this project**, unless you list others in `carrycontext.mcp.allowedProjects`. Every tool can be switched off in Settings.
