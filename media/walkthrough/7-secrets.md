# Check for leaked secrets

AI assistants keep a log of every chat, including any key or token you pasted, or that they printed while working. Those logs are plain files in your home folder.

**Check for Leaked Secrets…** looks through Claude Code, Codex and Gemini CLI logs, and CarryContext's own files and backups, for this project or every project on this computer. The report shows:

- each distinct secret, masked (`ghp_…(40 chars)`)
- every file and line it's in
- what to do: **rotate it first**, because deleting a file doesn't undo a leak

It only reads: nothing is changed, deleted or sent. `carrycontext audit` does the same in a terminal and exits 1 when it finds something.
