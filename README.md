# token-usage

A mod for Claude Code that records the tokens and the estimated cost of every model request. Type `/tokens` to open the pane.

- **Session:** tokens and cost per prompt, request, model, agent and tool. The cost of a prompt includes the agents it started.
- **Today, 7 days, 30 days:** the same per day, project, model, agent and tool.
- **Status line:** the cost and the tokens of the session.

Each total is split into input, cache write, cache read and output.

## Install

At the prompt of a terminal session:

```
/plugin install token-usage --marketplace akagou/token-usage
```

Type `y` to add the marketplace, then choose a scope.

From a shell:

```
claude plugin install token-usage --marketplace akagou/token-usage
```

In the desktop app, click + next to the prompt box, then Plugins, then Add marketplace. Enter `akagou/token-usage` and click Add plugin.

## How the cost is calculated

The cost is an estimate at the [API list prices](https://platform.claude.com/docs/en/about-claude/pricing) of 2026-12-16. It is not a bill. On a Claude subscription, usage inside the plan is not billed in dollars.

- **Not itemized** is the part of Claude Code's own session total that the mod did not record: compaction, fast mode, or use before the mod loaded.
- **Tool tokens** are an estimate. The tokens that a round of tool results adds are split over the calls by the length of each result. The cost covers the first read and leaves out later cache reads.
- **No price** marks a model that is not in the price list. Add it to `PRICES` in `hooks/ledger.ts`.

## Data

The mod writes one line per request to `~/.claude/token-usage/<session id>.jsonl`: the time, the project folder, the model, the agent type, the tool names, the tokens and the cost. It does not save prompt text. Nothing leaves your computer.

## Development

```
claude plugin validate .
claude plugin test .
```

## License

[MIT](LICENSE)
