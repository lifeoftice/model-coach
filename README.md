# model-coach

A Claude Code mod that does a quick check on each prompt before it runs. It works out what kind of task it is, picks the model and effort that fit, and asks before Claude starts if you're on the wrong one. It suggests going up when the task needs more and down when you're overpaying. When your setup already fits, it says nothing.

## The ladder

| Task | Examples | Best fit |
|---|---|---|
| Quick op | typo, rename, git, "where is X", run the tests | Haiku medium |
| Light task | explain, summarize, ideas and advice, write an email or copy | Sonnet medium |
| Standard build | add a page, form or component, fix a layout bug, change styling | Opus medium |
| Tricky work | debugging, refactors, code review, auth, payments, database, performance | Opus high |
| Hard problem | architecture, root-cause hunts, "still broken" loops, full builds from scratch, migrations | Fable high |

Lots of files, many numbered steps or a long brief bumps a task up a rung. When a prompt gives no clear signal ("thanks!"), it stays quiet.

## What it says

- **Sonnet high on "add a contact form":** Sonnet high is too light for this standard build. Best fit: Opus medium. Switch: `/model opus` then `/effort medium`
- **Opus xhigh on "debug why images aren't loading":** Opus xhigh is more than this tricky work needs. Best fit: Opus high. Switch: `/effort high`
- **Sonnet medium on "git status":** best fit is Haiku medium.
- **Sonnet on "find the root cause of this memory leak":** best fit is Fable high.
- **Opus medium on "refactor the API client":** best fit is Opus high.
- **Fable + Ultracode on "how can I improve my website?":** best fit is Sonnet medium, with Ultracode off.

When the setup doesn't fit, a question box opens before Claude's first request, so nothing has been spent yet. It names the best fit and its price next to yours, with two buttons:

- **Switch to Opus medium**: runs `/model` and `/effort` for you, and this prompt runs on the new setup.
- **Keep Sonnet high**: the prompt runs as is, and it won't ask about the same switch again for 30 minutes.

After you switch, Claude answers on the new model right away. The model name at the bottom of the desktop app catches up when that reply finishes, after the app asks you to allow the change.

### Switching mid-chat costs a re-read

A new model has to read the whole chat once before it answers, because the cache of what's already been read belongs to the old model. The longer the chat, the more that costs. So model-coach:

- shows that cost in the question, in your plan's terms:
  - **Ultra:** a share of your weekly limit, e.g. "about 0.5% of your weekly limit (you're at 9%)".
  - **Pro and Max:** your session (5-hour) limit and your weekly limit, side by side.
  - **API key:** dollars at API prices.

  It starts from what a full limit window is worth in API dollars, from third-party measurements (Anthropic publishes only multiples of Pro):

  | Plan | Session (5-hour) | Week |
  |---|---|---|
  | Pro | ~$11 | ~$170 |
  | Max | ~$70 | ~$785 |
  | Ultra | none | ~$1,590 |

  Weekly figures: [wokey.ai's tracker](https://wokey.ai/claude-usage-limits), Nov 30 to Dec 7, 2026. Session figures: one user's logged limit hits, so rougher. It then learns your own from each reply, kept near these figures because usage on your other devices moves the same meter. `/coach` shows the figures in use. They're estimates.
- stays quiet about moving to a cheaper model when the re-read would cost more than the switch saves. In a long chat, Opus to Sonnet or Fable to Opus usually isn't worth it; Sonnet to Haiku nearly always is.
- asks at most once per direction (up or down) per session, unless the next task is a very different size.

Changing effort without changing model doesn't trigger a re-read in this estimate.

The status line always shows the best fit for your last prompt.

If Ultracode starts a workflow (many agents) for a task one agent can handle, it warns you so you can press Esc.

## Setup

The first time it has something to say, model-coach explains that switching models mid-chat makes the new model re-read the whole chat (which uses plan usage, and in a long chat can cost more than it saves, so it stays quiet about going cheaper then), then runs a one-time setup of six questions, numbered 1 of 6 to 6 of 6:

- **What to look for:** cheaper and stronger (default), only cheaper, or only stronger.
- **What it may change:** model and effort (default), model only, or effort only.
- **Switching:** ask with a Switch / Keep box (default), or switch on its own and show a pop-up.
- **How often:** once per kind per chat (default), every prompt that doesn't fit, or never (status line only). Keep silences that suggestion for 30 minutes whatever you pick.
- **Detail:** full the first time a kind of switch comes up, then a short line (default); always full; always short (suggestion and usage cost); or just the suggestion.
- **Switch alert:** when you change the model yourself in a long chat (30k+ tokens), it shows what the re-read costs in plan usage before Claude starts, and lets you switch back (default on).

Change them any time with `/coach setup`.

## Commands

- `/coach`: shows your settings, plan, usage figures, the last suggestion and the ladder.
- `/coach setup`: runs the setup questions again.
- `/coach off` or `/coach on`: pauses or resumes it for this session.

## Install

At the prompt of a Claude Code terminal session:

```
/plugin install model-coach --marketplace lifeoftice/model-coach
```

Answer `y` to add the marketplace, then press Enter to pick the user scope. It's active straight away, and in every session after that.

Or from a shell:

```bash
claude plugin install model-coach --marketplace lifeoftice/model-coach
```

In the Claude desktop app, where `/plugin` doesn't run: click **+** next to the prompt box, then **Plugins**, then **Add marketplace** and enter `lifeoftice/model-coach`, then **Add plugin**.

## How it decides

It runs a local keyword check with no network calls and no extra model calls, so it adds no cost. The rules are merged from these open-source routers:

- [claude-code-effort-suggest](https://github.com/lsps9150414/claude-code-effort-suggest)
- [claude-code-prompt-router](https://github.com/mustafa-hidiroglu/claude-code-prompt-router)
- [claude-code-effort-router](https://github.com/Qcko/claude-code-effort-router)
- [claude-code-model-router](https://github.com/nobodyohm-web/claude-code-model-router)

The ladder follows Claude's docs:
- Fable starts at high effort.
- Opus, Sonnet and Haiku default to medium.
- Max effort is for rare tasks where cost doesn't matter, so it is never the best fit.

The model comes from the session. The effort comes from each request as it goes out.

It's a heuristic. Treat a suggestion as a nudge, not a rule.
