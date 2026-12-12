# Start with fit, then a baseline

For a review or a one-off fix, work directly. To try different approaches toward one goal, use a [bounded investigation](investigations.md). Use a measurement loop when you can repeat the same workload and check that the answer stays correct.

## Start from Codex

Use this as a starting contract, replacing the commands and scope with those in your project:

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

Codex checks fit before exploring the project. For an incomplete loop request it can propose commands and paths from a few files. Review the workload, checks, limits and stop rule before setup. In this example the fifth measurement is optional. A budget of three would stop before the default four measurements needed for a keep.

## Start from the CLI

Run from `plugins/codex-autoresearch` on a clean experiment branch in the target project. Inspect the parser, the benchmark that prints `METRIC seconds=<number>` and the assertions in the test file. Commands run with your local permissions.

Use `--authoritative-check-paths` only for reviewed checks that actually verify correctness. Setup protects those files. Supplemental checks alone cannot qualify a keep.

```bash
project=/absolute/path/to/project
git -C "$project" status --short --branch
node scripts/autoresearch.mjs setup --cwd "$project" \
  --name "Parser runtime" --goal "Reduce parser runtime without changing parsed output" \
  --metric-name seconds --metric-unit s --direction lower \
  --benchmark-command "node bench/parser.mjs" --protected-benchmark-paths bench/parser.mjs \
  --checks-command "node --test tests/parser.test.mjs" --authoritative-check-paths tests/parser.test.mjs \
  --scope src/parser.mjs --commit-paths src/parser.mjs \
  --packet-budget 5 --wall-clock-budget-seconds 1800
node scripts/autoresearch.mjs new-segment --cwd "$project" --reason "Parser runtime" --dry-run
```

Review `git -C "$project" status --short --untracked-files=all`. A finalization preview needs a clean tree. For a local experiment, list only the new session files you reviewed in Git’s local exclude file (`git -C "$project" rev-parse --git-path info/exclude`). Include the local ledger `/autoresearch.jsonl`. Leave source, tests and unrelated changes visible. [Concepts](concepts.md#session-files) lists the session files.

Check the proposed commands, protected and editable files, direction, repeat policy and limits. If they match the agreed experiment, record acceptance.

```bash
node scripts/autoresearch.mjs new-segment --cwd "$project" --reason "Parser runtime" --yes
node scripts/autoresearch.mjs state --cwd "$project" --report
```

When the report permits a baseline, run one measurement.

```bash
node scripts/autoresearch.mjs next --cwd "$project"
```

Inspect the metric and checks. For a successful baseline, save the result and read the next decision.

```bash
node scripts/autoresearch.mjs log --cwd "$project" --from-last --status measure --description "Parser baseline"
node scripts/autoresearch.mjs state --cwd "$project" --report
```

Repeat that measurement and log once more without editing the parser when the report requests it. Two of five packets are now spent. Continue with [one candidate](walkthrough.md#try-one-idea-twice).

Keep cleanup within the experiment paths. For `discard`, `crash`, or `checks_failed`, use explicit `--revert-paths` when cleanup should be narrower than the configured commit paths. Changes to protected benchmark or check inputs require a replacement contract before more comparable measurements.
