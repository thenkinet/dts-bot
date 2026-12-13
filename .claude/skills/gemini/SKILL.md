---
name: gemini
description: Ask Google Gemini for a second opinion. "/gemini review" sends the brief, the uncommitted changes and the files touched for an issue list ranked by severity, then Claude says where it agrees or disagrees. "/gemini relay <question>" or "/gemini <question>" passes the question word for word.
---

# /gemini: a second opinion from Gemini

Uses the `gemini` MCP server of this repository (`tools/gemini-mcp/`, registered in `.mcp.json`).
No key is needed or wanted: the environment's network secret adds it. Never ask anyone for a Gemini key.

Read the first word of the arguments:

- `review` → **Review mode** below.
- `relay` → **Relay mode**, with the rest of the arguments as the question.
- anything else (or `/gemini` followed by a question) → **Relay mode**, with all of the arguments as the question.
- no arguments at all → ask what to send.

## Review mode (`/gemini review [what to check most]`)

1. Call `gemini_review` with:
   - `brief`: a short project brief (mission, architecture, safety rules) from the project instructions you have;
     leave it empty to use the "Project brief" section of `CLAUDE.md`.
   - `diff` and `paths`: leave both empty to send the uncommitted changes (`git diff HEAD` plus new files) and
     every file they touch. Fill them only when reviewing something else, such as a branch against `main`
     (`git diff origin/main...HEAD` and its file names).
   - `focus`: any words the user added after `review`.
2. The server refuses `.dev.vars`, `.env` files, key files and anything outside the repository, and says which
   files it left out. Never paste such a file's content into `brief`, `diff` or `focus` to get round this.
3. Answer in this shape, in plain words:
   - one line: what was sent (from the tool's footer) and Gemini's overall verdict;
   - a table, one row per Gemini issue in Gemini's order: severity, where, the issue in a few words,
     **Claude: agree / partly / disagree**, and why in one sentence (check the code before agreeing);
   - anything Claude thinks Gemini missed;
   - what Claude proposes to fix before the commit. Do not change code until the user says so.

## Relay mode (`/gemini relay <question>` or `/gemini <question>`)

1. Call `gemini_relay` with `question` set to the user's words **exactly as written**: no rewording, no added
   context, no translation. Add `paths` only if the user named repository files to attach.
2. Show Gemini's answer once, as it came back, under the heading "Gemini says:". Do not summarise it, repeat it
   in other words or add a commentary of your own after it. If the user then asks for Claude's view, give it.

## If the call fails

Say so plainly with the error from the tool (for example the Gemini network secret is missing in this
environment) and stop. Do not retry more than once.
