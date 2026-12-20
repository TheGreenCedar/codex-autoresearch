# Codex Autoresearch

Give Codex a slow workload, a correctness test and a limit. Autoresearch measures the original code, tries a change and shows you which patch earned a place in review. If nothing qualifies, you still have a record of what failed.

[Install](#install) · [Try it](#try-it) · [Follow one experiment](plugins/codex-autoresearch/docs/walkthrough.md) · [Docs](#docs) · [Project page](https://rootandruntime.com/software/codex-autoresearch)

## Install

Open `/plugins` in Codex, choose **TheGreenCedar → codex-autoresearch → Install plugin**, then start a new task in the target repository.

If you need to register the marketplace and your Codex build supports it, run

```bash
codex plugin marketplace add TheGreenCedar/AgentPluginMarketplace --ref main
```

## Try it

Replace the example files with a real workload and tests from your project.

```text
/goal @Codex Autoresearch run a measured loop to reduce parser runtime.
Benchmark: node bench/parser.mjs
Metric: seconds (s), lower is better
Checks: node --test tests/parser.test.mjs
Scope: src/parser.mjs
Protect bench/parser.mjs and tests/parser.test.mjs.
Measure two baselines and repeat each candidate before a keep.
Stop after 5 packets or 30 minutes. Repeat measurements count toward that limit.
Propose the complete contract for approval before setup or execution.
```

Codex proposes the experiment for review. If you’re unsure what to measure, ask for a benchmark proposal first. Reviews, design questions and one-off edits can stay in ordinary Codex, with no session files.

## How it works

Each measurement and its checks use one unit of budget (a packet). The benchmark prints a number such as `METRIC seconds=12.34`. You decide what counts as better and what must still work.

| Packet | What happens in this example |
| --- | --- |
| 1 and 2 | Measure the original parser twice to see how much runtime varies. |
| 3 | Try one change. Even a fast result needs a repeat. |
| 4 | Test the same change again. Review the diff if both results beat the comparison and the checks pass. |
| 5 | Leave it unused unless another measurement could change the decision. |

A measurement preserves the files. A keep can commit the approved paths. A discard or failure can revert changes there. The read-only finalization preview shows which commits and files qualify, what was excluded and any blockers. A clean experiment branch can go straight to review.

When an investigation may change direction, [bounded investigations](plugins/codex-autoresearch/docs/investigations.md) keep preparation, failures, repairs and delivery under one budget. The [comparison study](plugins/codex-autoresearch/docs/comparative-evaluation.md) remains disabled by default. We have no evidence that it outperforms ordinary Codex.

## Dashboard

Ask Codex to serve a live read-only dashboard or export a snapshot. The example below uses synthetic data.

![Dashboard showing experiment results and the next action](plugins/codex-autoresearch/assets/showcase/dashboard-demo.png)

## Safety and privacy

Review the commands and paths before accepting. Benchmarks and tests run locally without a sandbox. They can read files, contact services and incur charges. The default environment is minimal. Keep secrets out of commands, logs and exports. Redaction can miss sensitive data.

The project stores the session record locally. Your Codex provider handles the model session under its own settings. See [Trust](plugins/codex-autoresearch/docs/trust.md), [Privacy](plugins/codex-autoresearch/docs/privacy.md) and [Terms](plugins/codex-autoresearch/docs/terms.md).

## Docs

[Start](plugins/codex-autoresearch/docs/start.md) and the [walkthrough](plugins/codex-autoresearch/docs/walkthrough.md) cover the first comparison. For existing work, [resume a session](plugins/codex-autoresearch/docs/operate.md), [diagnose a problem](plugins/codex-autoresearch/docs/troubleshooting.md) or [prepare a patch](plugins/codex-autoresearch/docs/finish.md). The [docs index](plugins/codex-autoresearch/docs/index.md) covers advanced workflows.

## Update or uninstall

Use `/plugins` to refresh or uninstall the workspace plugin. Where terminal marketplace management is available, these commands manage the source registration:

```bash
codex plugin marketplace upgrade TheGreenCedar
codex plugin marketplace remove TheGreenCedar
```

Removing a marketplace registration may not uninstall a plugin that is already installed in a workspace. Use the plugin UI for that.

## Development

Source development requires Node.js 24 or newer, npm, and Git. See [Contributing](CONTRIBUTING.md) for local setup and verification. Packaging and release work is covered in [Maintainers](plugins/codex-autoresearch/docs/maintainers.md), and user-facing changes are recorded in [CHANGELOG.md](CHANGELOG.md).

Inspired by [karpathy/autoresearch](https://github.com/karpathy/autoresearch) and [pi-autoresearch](https://github.com/davebcn87/pi-autoresearch).

## License

[Apache License 2.0](./LICENSE). Copyright (c) 2026 Albert Najjar.
