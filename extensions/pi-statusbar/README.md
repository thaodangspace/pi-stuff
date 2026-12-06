# pi-statusbar

Custom pi footer. Same layout as pi's built-in footer, with the stats line
rewritten:

```text
~/code/pi-stuff (main)
42.3 tok/s | 45.2% CH | 12.4%/200k                 (opencode-go) deepseek-v4.1-flash • high
opencode: 5h 1% | wk 35% | m 17%
```

- **line 1** — cwd, git branch, session name (unchanged)
- **line 2 left** — generation speed in `tok/s`, cache-hit share (`CH`) of the latest
  prompt, then `% used` / `total context window`
- **line 2 right** — provider, model, thinking level (unchanged)
- **line 3** — quota windows of the active provider, when it is OpenCode Go or
  Command Code: rolling 5-hour, weekly, and monthly percent used
- **line 4** — anything extensions set with `ctx.ui.setStatus()` (unchanged)

## Install

The extension is symlinked, not copied, so edits in this repo are live after
`/reload`:

```bash
ln -sfn "$PWD/extensions/pi-statusbar" ~/.pi/agent/extensions/pi-statusbar
```

`setup.sh` does this for every directory in `extensions/`.

Remove it with:

```bash
rm ~/.pi/agent/extensions/pi-statusbar
```

## How the numbers are computed

- **speed** — output tokens of the latest assistant message divided by its
  streaming time (first stream delta to the end of the message). While a
  message streams, the value is a live estimate; it settles to the exact
  number from the provider's usage report when the message ends. Models that
  deliver the whole response in one burst fall back to the full request time,
  and `—` means no measurement yet in this session.
- **context** — `ctx.getContextUsage()`: percentage of the active model's
  window and the window size (`200k`, `1.0M`, …). The percentage turns yellow
  above 70% and red above 90%.
- **CH** — `cacheRead / (input + cacheRead + cacheWrite)` of the latest
  assistant message, the same metric pi's built-in footer shows as `CH%`. It is
  `— CH` until a message reports usage, and a resumed session recomputes it
  from the stored entries. The first turn of a fresh context usually shows
  `0.0% CH`; the next turn is the informative one.
- **quota** — fetched directly from the provider, cached for 60 seconds:
  - OpenCode Go: `GET https://opencode.ai/zen/go/v1/usage`
    (`usage.rolling`, `usage.weekly`, `usage.monthly`)
  - Command Code: `GET https://api.commandcode.ai/alpha/billing/credits`
    (`windowLimits.fiveHour`, `windowLimits.weekly`) plus
    `/alpha/usage/summary` for the billing-period spend; the monthly percent is
    `spend / (remainingCredits + spend)`

  Keys come from `OPENCODE_API_KEY` / `COMMAND_CODE_API_KEY`, pi's
  `auth.json`, or the provider CLIs' own auth files. A window without data
  renders as `—`; percentages turn yellow at 70% and red at 90%.

The footer leaves token totals and cost out on purpose; line 2 is only speed,
`CH`, and context.
