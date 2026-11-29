# Explain the why in your pull requests

Reviewers see the diff, not the reasons. **PR Description From Handoff…** writes a short "Why these changes" section from what CarryContext recorded on this branch:

- the goal
- the decisions made, from the decision log
- what was verified, and any claim that turned out false
- what's still open

It opens in a tab you can edit. Then copy it into the pull request, or save it as a git note on the commit. Nothing is posted or pushed, and no chat text is included.

From a terminal: `carrycontext pr-body | gh pr create --body-file -`
