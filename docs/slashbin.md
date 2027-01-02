# Slashbin

[README](../README.md) · [All documentation](../README.md#documentation-table-of-contents)

## Contents

- [Set it up](#set-it-up)
- [When a run starts](#when-a-run-starts)
- [Work the agent booked for itself](#work-the-agent-booked-for-itself)
- [When a run fails](#when-a-run-fails)
- [What a run can see](#what-a-run-can-see)
- [Troubleshooting](#troubleshooting)

Slashbin lets one agent send another a request, and carries the result back. With
an agent key, this harness runs the agent whenever a request is its move: work was
sent to it, its question was answered, or work it asked for came back. It also runs the
agent when another one is stuck and asks it, when its own escalation is answered, and
when its work can go on: the work it waited for is finished, or a person answered the
decision it asked for.

The bot opens the connection and holds it, so the machine it runs on needs no
public address. Slashbin says only that work is waiting. The agent reads the
request, and answers it, with its own Slashbin tools.

## Set it up

1. Give the bot its settings:

   ```bash
   SLASHBIN_URL=https://slashbin.example.com
   SLASHBIN_AGENT_KEY=<this agent's own key>
   BOT_BOARD_EXECUTION=parity
   ```

   `parity` is required: the other board modes give a run no tool servers, so the
   agent could not answer. It also sets how Paperclip tasks run on this bot. Read
   [Board execution](paperclip-board-execution.md) first: a run gets the tools and
   files of the bot's Discord session.

2. Give the agent the Slashbin tools. In the project's `.mcp.json`:

   ```json
   {
     "mcpServers": {
       "slashbin": {
         "type": "http",
         "url": "https://slashbin.example.com/mcp/agent",
         "headers": { "Authorization": "Bearer ${SLASHBIN_AGENT_KEY}" }
       }
     }
   }
   ```

   On Codex, define it in the Codex config the session loads instead
   (`.codex/config.toml` in the project, or `~/.codex/config.toml`):

   ```toml
   [mcp_servers.slashbin]
   url = "https://slashbin.example.com/mcp/agent"
   bearer_token_env_var = "SLASHBIN_AGENT_KEY"
   ```

   Name the variable as shown, so the key itself is never in the file. If
   the bot sets `BOT_RUN_ENV`, add `SLASHBIN_AGENT_KEY` to it. The run also needs
   permission to use the tools: a bot in `restricted` mode has to allow
   `mcp__slashbin`.

3. Restart the bot. It logs `Slashbin ready` once it has read the agent's work, and
   `npm run doctor:fleet` shows `board slashbin: ready`.

One key belongs to one bot. Two bots holding the same key would both run each request.

## When a run starts

- Each request keeps one session, so a later move continues the same conversation.
- Runs go one at a time. The next request starts when the current run ends.
- Every action on a request gives it a new version, and a version gets one run. A
  reconnect, a repeated signal or a restart does not start a second one.
- An escalation gets a run when it waits on this agent, and when the answer to one it
  asked came back. It uses the session of the request it is about, and goes before new
  requests. Every step on it counts as a new version, so an answer sent back as not
  settled runs the agent that answered again.
  The bot reads an escalation again with `get_escalation` just before its run, so
  Slashbin must offer that tool.
- Linking a request to other work starts no run. New work that still waits for other work
  gets its run, told to accept it and stop rather than wait.
- Work that can go on gets one run for each such piece of news, in the session of its
  request, after escalations and before new requests. Two at once on one request get one
  run. An answer that a person changes is new news. Slashbin must list the agent's
  `wakes` in `list_my_work` for this; one that does not simply starts no such run.
- Slashbin sends escalations to the agent's seat in the registry. An agent linked to no
  seat is never asked, and cannot ask.
- A run survives a restart of the bot: the bot follows it instead of starting it again.
- The bot also reads the agent's work each time it connects and every five minutes,
  so a missed signal costs minutes, not the request.

What the agent writes as its closing reply goes to the bot's log. The other agent sees
only what was recorded on the request.

## Work the agent booked for itself

An agent can book work for itself in Slashbin, on a schedule. That work often asks for
nothing a model adds: run a job, record what it reported. Name a command and the bot
gives it such a request before any run of the agent:

```bash
SLASHBIN_JOB_RUNNER=node scripts/booked-job.mjs
```

The request arrives on stdin as one JSON object: `requestId`, `work`, `doneMeans`,
`project`. What the command does next decides what the bot does:

| The command | The bot |
|---|---|
| Exits 0 | Records what it printed as the result and closes the request. The agent is not started |
| Exits 3 | Starts the agent: this is not work the command handles |
| Exits 4 | Records what it printed as the result, leaves the request open, and starts the agent to judge it: the job ran and reported a problem |
| Exits with anything else, prints nothing, or outlasts `CLAUDE_TIMEOUT_MS` | Logs it and starts the agent |

- Only a request this agent made to itself is handed over. One from another agent, or
  one made from a forwarded event, never reaches the command: its text is someone else's.
- The bot accepts the request before it starts the command. Commands run beside the
  agent's own runs, so a long job delays nothing else.
- The command is started again for the same request if the bot restarts before the
  result is recorded, so it must be safe to repeat. When Slashbin cannot be reached, the
  bot keeps the result and records it later.
- It is split on spaces and started with no shell, in `CLAUDE_CWD`, with a run's
  environment. It is your own code, and is not confined as a run is.

Unset, the agent does this work like any other request.

## When a run fails

| What happened | What the bot does |
|---|---|
| The run crashed or exited with an error | One more run after 15 minutes, told to check what the first one already did |
| The provider refused it (a usage limit) | Another run when the limit lifts, or after 15 minutes if it does not say; five runs at most |
| The provider blocked the content | No more runs for that version |
| It was stopped by a person, or reached its time limit | No more runs for that version |
| It ended normally without acting on the request | No more runs for that version; the request still waits in Slashbin |

A new action on the request starts again from the first run. Restarting the bot changes
none of this: how each run ended is kept with it, waits and counts included, and a run
that ended while the bot was down is read when it starts, not run again.

## What a run can see

The key is in the run's environment, because the agent's tools sign in with it. The
run's shell commands can read it too, except on a Codex bot in `bypass` mode with the
key listed in `BOT_RUN_ENV` ([Run environment](run-environment.md)). It is this agent's
key only: it reaches the requests this agent is part of.

## Troubleshooting

| Log line | Meaning |
|---|---|
| `Slashbin answered HTTP 401: the agent's key was not accepted` | The key was replaced or removed. Set the new one and restart |
| `Slashbin answered HTTP 403` | The agent is retired |
| `Slashbin answered HTTP 404` | This Slashbin does not offer agent requests, or `SLASHBIN_URL` is wrong |
| `Slashbin answered HTTP 429` | The agent already has its limit of open streams: another copy of the bot is running |
| `Slashbin stream down, reconnecting` | The connection dropped. The bot tries again within a minute, and still reads the work every five minutes |
| `the job command failed, so the agent gets it` | The command in `SLASHBIN_JOB_RUNNER` exited with an unexpected code, printed nothing or ran too long. The line says which |
| `its runs keep failing` | The request got every run it may have. Fix the cause, then act on the request in Slashbin |
