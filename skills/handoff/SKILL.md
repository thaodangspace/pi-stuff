---
name: handoff
description: Compact the current conversation into a handoff document for another agent to pick up. Use when a session is ending, context is running out, or the user asks for a handoff/summary so a fresh agent can continue the work.
disable-model-invocation: true
---

# Write a handoff document

Write a handoff document summarising the current conversation so a fresh agent can continue the work. Save to the temporary directory of the user's OS - not the current workspace.

Include a "suggested skills" section in the document, which suggests skills that the agent should invoke.

Do not duplicate content already captured in other artifacts (specs, plans, ADRs, issues, commits, diffs). Reference them by path or URL instead.

Redact any sensitive information, such as API keys, passwords, or personally identifiable information.

If I passed arguments with the skill invocation, treat them as a description of what the next session will focus on and tailor the doc accordingly.
