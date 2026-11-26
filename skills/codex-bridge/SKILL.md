---
name: codex-bridge
description: Use when collaborating with OpenAI Codex or when the user asks to open, inspect, continue, or review tasks in the Codex side-pane console (`codex-bridge`).
---

# Codex Bridge Collaboration Skill

`codex-bridge` exposes a shared ACP-backed Codex session pool to both Antigravity (via MCP tools) and the user (via the Codex side-pane / sidebar UI).

## When to use

- The user asks you to consult, delegate to, or collaborate with Codex (e.g., second-opinion code review, independent debugging, parallel analysis, or continuing a session the user started in the Codex sidebar).
- The user asks to open the Codex sidebar/console (`codex_open_panel`).

## Workflow

1. **Pass the active workspace `cwd`** when calling `codex_open_panel`, `codex_start_session`, or `codex_send_prompt` so the Codex console automatically aligns its default project directory with the current Antigravity conversation.
2. **Check shared sessions first** with `codex_list_sessions` if the user refers to an ongoing Codex conversation, or call `codex_open_panel` if they want the Codex UI visible in the side pane.
2. **Respect safety defaults**:
   - For read-only code review or analysis, start or switch the session to `read-only` via `codex_start_session` / `codex_set_config`.
   - When `codex_send_prompt` returns `outcome: "waiting_permission"`, do **not** auto-approve destructive or sensitive operations silently: present the pending permission details (`permissionId`, `toolCall`, `options`) clearly to the user (or remind them they can approve directly in the Codex side pane) and only call `codex_respond_permission` after explicit user confirmation.
3. **Share context clearly**: Summarize Codex's findings or diffs back to the user rather than dumping raw logs, and mention the `sessionId` if the user may want to pick it up in the Codex side pane.
