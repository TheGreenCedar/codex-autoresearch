import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import { classifyFit } from "../../lib/fit-gate.js";
import { outcomeStateLocation, startOutcome } from "../../lib/outcome-store.js";
import { governedFixture } from "../helpers/outcome-fixtures.js";
import { runCli, withTempDir } from "./helpers.js";

const completeLegacySession = {
  name: "Checkout performance",
  goal: "Reduce checkout latency without changing payment behavior.",
  metricName: "seconds",
  metricUnit: "s",
  bestDirection: "lower",
  benchmarkCommand: "node scripts/checkout-benchmark.mjs",
  checksCommand: "node --test tests/checkout.test.mjs",
  filesInScope: ["src/checkout"],
  commitPaths: ["src/checkout"],
};

const acceptedBenchmarkCommand =
  process.platform === "win32"
    ? "powershell -NoProfile -ExecutionPolicy Bypass -File ./autoresearch.ps1"
    : "bash ./autoresearch.sh";
const acceptedChecksCommand =
  process.platform === "win32"
    ? "powershell -NoProfile -ExecutionPolicy Bypass -File ./autoresearch.checks.ps1"
    : "bash ./autoresearch.checks.sh";

async function promptPlan(dir: string, prompt: string, ...options: string[]) {
  const result = await runCli(["prompt-plan", "--cwd", dir, "--prompt", prompt, ...options]);
  assert.equal(result.code, 0, result.stderr);
  return JSON.parse(result.stdout);
}

async function writeLegacySession(dir: string) {
  await writeFile(
    path.join(dir, "autoresearch.config.json"),
    `${JSON.stringify(completeLegacySession, null, 2)}\n`,
    "utf8",
  );
}

async function writeAcceptedSession(dir: string) {
  await mkdir(path.join(dir, "src", "checkout"), { recursive: true });
  await writeFile(path.join(dir, "evaluator.mjs"), 'console.log("METRIC seconds=1");\n', "utf8");
  await writeFile(path.join(dir, "checks.mjs"), "process.exit(0);\n", "utf8");
  const setup = await runCli([
    "setup",
    "--cwd",
    dir,
    "--name",
    completeLegacySession.name,
    "--goal",
    completeLegacySession.goal,
    "--metric-name",
    completeLegacySession.metricName,
    "--metric-unit",
    completeLegacySession.metricUnit,
    "--direction",
    "lower",
    "--benchmark-command",
    "node evaluator.mjs",
    "--checks-command",
    "node checks.mjs",
    "--scope",
    "src/checkout",
    "--commit-paths",
    "src/checkout",
    "--protected-benchmark-paths",
    "evaluator.mjs,checks.mjs",
    "--max-iterations",
    "5",
    "--packet-budget",
    "5",
  ]);
  assert.equal(setup.code, 0, setup.stderr);
  const configPath = path.join(dir, "autoresearch.config.json");
  const config = JSON.parse(await readFile(configPath, "utf8")) as Record<string, unknown>;
  config.checksAuthoritative = true;
  config.checkImplementationPaths = ["checks.mjs"];
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  const accepted = await runCli([
    "new-segment",
    "--cwd",
    dir,
    "--reason",
    "Accept the fit-routing fixture contract",
    "--yes",
  ]);
  assert.equal(accepted.code, 0, accepted.stderr);
}

async function directorySnapshot(dir: string): Promise<Record<string, string>> {
  const entries: Record<string, string> = {};

  async function visit(absolute: string) {
    for (const entry of await readdir(absolute, { withFileTypes: true })) {
      const target = path.join(absolute, entry.name);
      const relative = path.relative(dir, target).replace(/\\/g, "/");
      if (entry.isDirectory()) {
        entries[`${relative}/`] = "directory";
        await visit(target);
      } else if (entry.isFile()) {
        entries[relative] = createHash("sha256")
          .update(await readFile(target))
          .digest("hex");
      }
    }
  }

  await visit(dir);
  return entries;
}

function assertAssistOnly(payload: Record<string, unknown>) {
  const fit = payload.fit as Record<string, unknown>;
  assert.equal(fit.disposition, "continue-direct");
  assert.equal(fit.mode, "assist-only");
  assert.ok(["none", "matching", "unrelated"].includes(String(fit.sessionRelation)));
  assert.equal("intent" in payload, false);
  assert.equal("setup" in payload, false);

  const capsule = payload.directEvidence as Record<string, unknown>;
  assert.deepEqual(Object.keys(capsule).sort(), [
    "cheapestDiscriminatingEvidence",
    "claimBoundary",
    "directAction",
    "mainUncertainty",
    "outcome",
    "verification",
  ]);
  assert.equal("benchmarkCommand" in capsule, false);
  assert.equal("metricName" in capsule, false);
  assert.equal("filesInScope" in capsule, false);
  assert.equal("sessionName" in capsule, false);
  assert.equal("retrievalConstraint" in capsule, false);
}

test("prompt-plan prepares fresh complete loops without requiring replacement wording", async () => {
  await withTempDir("fit-first-fresh", async (dir) => {
    const before = await directorySnapshot(dir);
    const prompts = [
      [
        "Run a measured loop to speed tests for 5 iterations.",
        "Benchmark: npm test",
        "Metric: seconds, lower is better",
        "Checks: npm test",
        "Scope: src/",
      ].join("\n"),
      [
        "/goal @Codex Autoresearch make the unit tests faster.",
        "Benchmark: npm test -- --runInBand",
        "Wrap that raw command so the benchmark prints METRIC seconds=<number>.",
        "Metric: seconds, lower is better",
        "Checks: npm test",
        "Scope: test runner config and test helpers only",
        "Measure a baseline before changing code. Stop after 5 attempts or 30 minutes.",
      ].join("\n"),
    ];
    for (const prompt of prompts) {
      const payload = await promptPlan(dir, prompt);
      assert.equal(payload.fit.disposition, "run-loop", JSON.stringify(payload));
      assert.equal(payload.fit.sessionRelation, "none");
      assert.equal(payload.contractCandidate.maxIterations, 5);
      assert.equal("setup" in payload, false);
    }
    assert.deepEqual(await directorySnapshot(dir), before);
  });
});

test("fit separates instructions, one-line fields and explicit iteration limits", () => {
  const fields = [
    'Benchmark: node bench.js --label "run 9 measured iterations"',
    "Metric: seconds, lower is better",
    "Checks: npm test",
    "Scope: src/",
  ].join("\n");
  const loop = "Run a measured loop.";
  const cases = [
    ["Fix the parser.", fields, "continue-direct"],
    [loop, fields, ["max_iterations"]],
    [`${loop} Stop after 30 minutes or 5 packets.`, fields, 5],
    [`${loop} Process 20 files for 3 iterations.`, fields, 3],
    [`${loop} Stop after 3 packets or 5 iterations.`, fields, ["max_iterations"]],
    [`${loop} Stop after 1.5 iterations.`, fields, ["max_iterations"]],
    [`${loop} Stop after 3 packets.`, `${fields}\nChecks: different`, ["checks_command"]],
    [`${loop} Stop after 3 packets.`, fields.replace("npm test", ""), ["checks_command"]],
    [
      `${loop} Stop after 3 packets.`,
      fields.replace(/Benchmark:.*/, "Benchmark:"),
      ["benchmark_command"],
    ],
  ] as const;
  for (const [instruction, data, expected] of cases) {
    const prompt = `${instruction}\n${data}`;
    const fit = classifyFit({ prompt, session: null });
    if (fit.disposition === "run-loop") assert.equal(fit.contract.maxIterations, expected, prompt);
    else if (fit.disposition === "needs-user") assert.deepEqual(fit.missing, expected, prompt);
    else assert.equal(fit.disposition, expected, prompt);
  }
});

test("fit respects the requested action, direction and packet limit across prompt layouts", () => {
  for (const direction of ["lower", "higher"]) {
    const request = "Run a measured loop to improve parser performance.";
    const fields = [
      "Benchmark: node bench.mjs",
      `Metric: seconds (s), ${direction} is better`,
      "Checks: node test.mjs",
      "Scope: src/parser.mjs",
    ];
    for (const limit of [1, 3, 4, 5, 12, 40, 99]) {
      for (const stop of [
        `Stop after 30 minutes or ${limit} packets.`,
        `Stop after ${limit} packets or 30 minutes.`,
      ]) {
        const check = (lines: string[], expected = "needs-user") => {
          for (const separator of ["\n", "\r\n"]) {
            const prompt = lines.join(separator);
            const fit = classifyFit({ prompt, session: null });
            assert.equal(fit.disposition, expected, prompt);
            if (fit.disposition === "run-loop") {
              assert.equal(fit.contract.maxIterations, limit, prompt);
              assert.equal(fit.contract.direction, direction, prompt);
            }
          }
        };
        const complete = [request, ...fields, stop];
        check(complete, "run-loop");
        check([request, ...fields.toReversed(), stop], "run-loop");
        check([request, ...fields]);
        check([...complete, `Stop after ${limit + 1} packets.`]);
        check([`Read-only. ${request}`, ...fields, stop], "continue-direct");
        check(["Do not run a measured loop.", ...fields, stop], "continue-direct");
        check([...complete, "Checks: node other.mjs"]);
        check([request, `${fields[0]} 'do not run a loop'`, ...fields.slice(1), stop], "run-loop");
        for (const field of fields) {
          check(complete.map((line) => (line === field ? line.replace(/:.*/, ": ") : line)));
        }
      }
    }
  }
});

test("fit intent ignores read-only paths and negation literals in contract data", async () => {
  await withTempDir("fit-first-contract-literals", async (dir) => {
    for (const fields of [
      ["Benchmark: node bench/parser.mjs", "Scope: src/read-only-parser.mjs"],
      ["Benchmark: node -e \"console.log('do not run')\"", "Scope: src/parser.mjs"],
      ["Benchmark: node bench/parser.mjs", "Scope: src/parser.mjs"],
    ]) {
      const payload = await promptPlan(
        dir,
        [
          "Run 5 measured iterations to reduce parser runtime.",
          ...fields,
          "Metric: seconds, lower is better",
          "Checks: node --test tests/read-only.test.mjs",
        ].join("\n"),
      );
      assert.equal(payload.fit.disposition, "run-loop", JSON.stringify(payload));
    }
    assert.deepEqual(await directorySnapshot(dir), {});
  });
});

test("complete loop examples in explanations and prohibited execution stay direct", async () => {
  await withTempDir("fit-first-nonexecution", async (dir) => {
    for (const request of [
      "Explain how to run a measured loop for 5 iterations.",
      "Do not run a measured loop for 5 iterations.",
      "Review this measured loop for 5 iterations.",
      "Read-only: run a measured loop for 5 iterations.",
    ]) {
      const payload = await promptPlan(
        dir,
        [
          request,
          "Benchmark: npm test",
          "Metric: seconds, lower is better",
          "Checks: npm test",
          "Scope: src/",
        ].join("\n"),
      );
      assertAssistOnly(payload);
    }
    assert.deepEqual(await directorySnapshot(dir), {});
  });
});

test("advertised first-use prompts prepare a loop without writing or executing", async () => {
  await withTempDir("fit-first-documented", async (dir) => {
    const packageRoot = path.resolve(import.meta.dirname, "../../..");
    const before = await directorySnapshot(dir);
    for (const document of [
      path.join(packageRoot, "docs/start.md"),
      path.join(packageRoot, "../../README.md"),
    ]) {
      const text = await readFile(document, "utf8");
      const prompt = [...text.matchAll(/```text\n([\s\S]*?)```/g)]
        .map((match) => match[1])
        .find((block) => block.includes("Benchmark:") && block.includes("Scope:"));
      assert.ok(prompt, document);
      const payload = await promptPlan(dir, prompt);
      assert.equal(payload.fit.disposition, "run-loop", JSON.stringify(payload));
      assert.equal(payload.fit.sessionRelation, "none");
    }
    assert.deepEqual(await directorySnapshot(dir), before);
  });
});

test("prompt-plan returns architecture and product reviews directly without discovery or setup", async () => {
  await withTempDir("fit-first-direct", async (dir) => {
    await mkdir(path.join(dir, "docs"), { recursive: true });
    await writeFile(path.join(dir, "package.json"), "{ this is deliberately invalid JSON", "utf8");
    await writeFile(
      path.join(dir, "docs", "autoresearch-benchmark.md"),
      "Benchmark hints that direct planning must not read.\n",
      "utf8",
    );
    const before = await directorySnapshot(dir);

    const architecture = await promptPlan(
      dir,
      "Review this architecture for failure modes and recommend the highest-leverage change.",
    );
    assertAssistOnly(architecture);

    const product = await promptPlan(
      dir,
      "Review this product flow for confusing steps and give me the smallest useful product recommendation.",
    );
    assertAssistOnly(product);

    assert.deepEqual(await directorySnapshot(dir), before);
  });
});

test("prompt-plan keeps one-off bugs and research outside a loop without inventing retrieval", async () => {
  await withTempDir("fit-first-direct-language", async (dir) => {
    const bug = await promptPlan(
      dir,
      "Fix the one-off bug where checkout totals round incorrectly.",
    );
    assertAssistOnly(bug);

    const research = await promptPlan(
      dir,
      "Research the documentation information architecture and summarize the strongest evidence.",
    );
    assertAssistOnly(research);
    assert.doesNotMatch(JSON.stringify(research), /retrieval_constraint/i);
  });
});

test("delegated investigations require sustained work, not a research keyword", () => {
  for (const prompt of [
    "Start a bounded investigation into stale results.",
    "Research the alternatives autonomously until one passes the checks.",
    "Keep trying different approaches until the import works.",
    "Try different strategies. Keep going until blocked.",
    "@Codex Autoresearch keep searching for a working solution until you are blocked.",
    "Why don’t you automatically research alternatives until you get stuck?",
    "Investigate the failures. Only ask me if you get blocked.",
    "Research alternatives autonomously. Do not run paid sessions.",
    "Can you automatically research this and only contact me when stuck?",
    "Why did we pause? Test it with and without caching and keep going. Only bother me when truly stuck.",
  ]) {
    assert.equal(classifyFit({ prompt, session: null }).disposition, "plan-investigation", prompt);
  }
  for (const prompt of [
    "Research these options and summarize them.",
    "Explain how to automatically research this until blocked.",
    "Review this example: start a bounded investigation.",
    "Can you explain how to research this autonomously?",
    "Research how to automatically restart a job and summarize your findings.",
    "Please review the plan to start a bounded investigation.",
    "Do not investigate. Test it once and keep going.",
    "Test this one patch automatically.",
    "Investigate why the app restarts automatically.",
    "Fix the bug where research papers are automatically deleted.",
    "Tell me how to start a bounded investigation.",
    "What does it mean to run an investigation?",
    "Build a bot to automatically research markets.",
    "Fix the crash in the research menu. Keep going.",
    "Write a sample prompt asking to start an investigation.",
    "Do not plan an investigation.",
    "Review an investigation that keeps trying alternatives until blocked.",
    "Read-only. Investigate this autonomously.",
    "Don’t automatically research this. Give me the current results.",
    "Please do not start a bounded investigation.",
    "Fix the typo. Only ask me if blocked.",
    "Keep going.",
    'Translate "keep trying different approaches until it works" into French.',
    "Fix the help text.\nBenchmark: echo 'automatically research this until blocked'",
  ]) {
    assert.equal(classifyFit({ prompt, session: null }).disposition, "continue-direct", prompt);
  }
  assert.equal(
    classifyFit({
      prompt: "Run a measured loop for 5 iterations. Investigate alternatives autonomously.",
      session: null,
    }).disposition,
    "needs-user",
  );
});

test("prompt-plan can use conversational context without overriding restrictions or loop contracts", async () => {
  await withTempDir("fit-investigation-context", async (dir) => {
    const prompt = "Pick up where we left off and try the next idea.";
    assertAssistOnly(await promptPlan(dir, prompt));
    const plan = await promptPlan(dir, prompt, "--investigation");
    assert.equal(plan.nextAction.kind, "prepare-outcome");
    for (const restriction of ["Read-only.", "Don't investigate.", "Explain the options."]) {
      assertAssistOnly(await promptPlan(dir, restriction, "--investigation"));
    }
    const loop = await promptPlan(dir, "Run a measured loop.", "--investigation");
    assert.equal(loop.fit.disposition, "needs-user");
    assert.deepEqual(await directorySnapshot(dir), {});
  });
});

test("prompt-plan prepares an investigation without granting budget, adopting or starting", async () => {
  await withTempDir("fit-investigation", async (dir) => {
    for (const [legacy, prompt] of [
      [
        false,
        "Try several options. Why don't you automatically research this and only bother me when stuck?",
      ],
      [true, "Investigate this autonomously for up to 6 actions."],
    ] as const) {
      if (legacy) await writeLegacySession(dir);
      const before = await directorySnapshot(dir);
      const plan = await promptPlan(dir, prompt);
      assert.equal(plan.fit.disposition, "plan-investigation");
      assert.equal(plan.nextAction.kind, "prepare-outcome");
      assert.deepEqual(plan.nextAction.budgetOptions, ["actions", "executionSeconds", "deadline"]);
      for (const key of ["contractCandidate", "directEvidence", "comparisonBudget", "budget"]) {
        assert.equal(key in plan, false);
      }
      assert.deepEqual(await directorySnapshot(dir), before);
    }
  });
});

test("prompt-plan sends an existing investigation to state and fails closed on damaged evidence", async () => {
  await withTempDir("fit-investigation-existing", async (dir) => {
    await startOutcome(dir, governedFixture(dir));
    const before = await directorySnapshot(dir);
    for (const prompt of [
      "Resume our investigation.",
      "Keep going.",
      "Keep going, same budget.",
      "Continue investigating.",
      "Run a measured loop.",
      "Run 5 measured iterations.\nBenchmark: npm test\nMetric: seconds, lower is better\nChecks: npm test\nScope: src/",
    ]) {
      const plan = await promptPlan(dir, prompt);
      assert.equal(plan.nextAction.kind, "inspect-outcome");
      assert.equal(plan.nextAction.command, "state");
      assert.equal("budgetOptions" in plan.nextAction, false);
      assert.equal("comparisonBudget" in plan, false);
    }
    assertAssistOnly(await promptPlan(dir, "Explain the results so far."));
    assert.deepEqual(await directorySnapshot(dir), before);
    await writeFile((await outcomeStateLocation(dir)).path, "{}", "utf8");
    const damaged = await runCli([
      "prompt-plan",
      "--cwd",
      dir,
      "--prompt",
      "Resume the investigation.",
    ]);
    assert.notEqual(damaged.code, 0);
    assertAssistOnly(await promptPlan(dir, "Review the documentation."));
  });
});

test("prompt-plan keeps benchmark-label bugs direct", async () => {
  await withTempDir("fit-first-benchmark-label-bug", async (dir) => {
    const payload = await promptPlan(dir, "Fix the bug where benchmark runs omit the label.");

    assertAssistOnly(payload);
  });
});

test("prompt-plan asks for the exact missing fields of an explicit incomplete repeated loop", async () => {
  await withTempDir("fit-first-incomplete", async (dir) => {
    const payload = await promptPlan(
      dir,
      [
        "Run 5 repeated measured optimization iterations for checkout latency.",
        "Benchmark: node scripts/checkout-benchmark.mjs",
        "Metric: seconds",
      ].join("\n"),
    );

    const fit = payload.fit as Record<string, unknown>;
    assert.equal(fit.disposition, "needs-user");
    assert.equal(fit.mode, null);
    assert.equal(fit.sessionRelation, "none");
    assert.deepEqual(fit.missing, ["direction", "checks_command", "scope"]);
    assert.deepEqual(fit.conflicts, []);
    assert.deepEqual(payload.nextAction.discovery.fields, ["checks_command", "scope"]);
    assert.equal(payload.nextAction.discovery.mode, "read-only");
    assert.equal(payload.nextAction.discovery.maxFiles, 5);
    assert.equal(payload.nextAction.discovery.accepted, false);
  });
});

test("prompt-plan treats an uncounted repeated measured loop as incomplete", async () => {
  await withTempDir("fit-first-uncounted-loop", async (dir) => {
    const payload = await promptPlan(
      dir,
      "Run a repeated measured optimization loop for checkout latency.",
    );

    const fit = payload.fit as Record<string, unknown>;
    assert.equal(fit.disposition, "needs-user");
    assert.equal(fit.mode, null);
    assert.equal(fit.sessionRelation, "none");
    assert.deepEqual(fit.missing, [
      "benchmark_command",
      "metric_name",
      "direction",
      "checks_command",
      "scope",
      "max_iterations",
    ]);
  });
});

test("prompt-plan reuses only a verified accepted session as an in-memory loop candidate", async () => {
  await withTempDir("fit-first-matching", async (dir) => {
    await writeAcceptedSession(dir);
    const before = await directorySnapshot(dir);

    const payload = await promptPlan(
      dir,
      'Continue the active "Checkout performance" session for 5 repeated measured iterations.',
    );

    const fit = payload.fit as Record<string, unknown>;
    assert.equal(fit.disposition, "run-loop", JSON.stringify(fit));
    assert.equal(fit.mode, "full-loop");
    assert.equal(fit.sessionRelation, "matching");
    assert.deepEqual(fit.contract, {
      goal: completeLegacySession.goal,
      benchmarkCommand: acceptedBenchmarkCommand,
      metricName: completeLegacySession.metricName,
      metricUnit: completeLegacySession.metricUnit,
      direction: "lower",
      checksCommand: acceptedChecksCommand,
      filesInScope: completeLegacySession.filesInScope,
      commitPaths: completeLegacySession.filesInScope,
      maxIterations: 5,
    });
    assert.equal("setup" in payload, false);
    assert.deepEqual(await directorySnapshot(dir), before);
  });
});

test("prompt-plan matches named sessions only when the explicit metric unit agrees", async () => {
  await withTempDir("fit-first-metric-unit", async (dir) => {
    await writeAcceptedSession(dir);
    const before = await directorySnapshot(dir);
    const continuation = (metricUnit: string) =>
      [
        'Continue the active "Checkout performance" session for 5 repeated measured iterations.',
        `Goal: ${completeLegacySession.goal}`,
        `Benchmark: ${acceptedBenchmarkCommand}`,
        `Metric: ${completeLegacySession.metricName} (${metricUnit}), lower is better`,
        `Checks: ${acceptedChecksCommand}`,
        `Scope: ${completeLegacySession.filesInScope.join(",")}`,
      ].join("\n");

    const conflicting = await promptPlan(dir, continuation("ms"));
    const conflictFit = conflicting.fit as Record<string, unknown>;
    assert.equal(conflictFit.disposition, "needs-user", JSON.stringify(conflictFit));
    assert.equal(conflictFit.sessionRelation, "unrelated");
    assert.deepEqual(conflictFit.missing, []);
    assert.deepEqual(conflictFit.conflicts, [
      { field: "metric_unit", existing: "s", requested: "ms" },
    ]);
    assert.deepEqual(await directorySnapshot(dir), before);

    const matching = await promptPlan(dir, continuation("s"));
    const matchingFit = matching.fit as Record<string, unknown>;
    assert.equal(matchingFit.disposition, "run-loop", JSON.stringify(matchingFit));
    assert.equal(matchingFit.sessionRelation, "matching");
    assert.deepEqual(await directorySnapshot(dir), before);
  });
});

test("prompt-plan refuses named sessions when goal or checkout authority is unproven", async () => {
  await withTempDir("fit-first-hostile-match", async (dir) => {
    await writeAcceptedSession(dir);
    const before = await directorySnapshot(dir);
    const incompatibleGoal = await promptPlan(
      dir,
      'Continue the active "Checkout performance" session for 5 repeated measured iterations to optimize API throughput.',
    );
    const goalFit = incompatibleGoal.fit as Record<string, unknown>;
    assert.equal(goalFit.disposition, "needs-user");
    assert.equal(goalFit.sessionRelation, "unrelated");
    assert.equal(
      (goalFit.conflicts as Array<Record<string, unknown>>).some(
        (conflict) => conflict.field === "goal",
      ),
      true,
      JSON.stringify(goalFit),
    );
    assert.deepEqual(await directorySnapshot(dir), before);

    await writeFile(path.join(dir, "evaluator.mjs"), 'console.log("METRIC seconds=9");\n');
    const drifted = await promptPlan(
      dir,
      'Continue the active "Checkout performance" session for 5 repeated measured iterations.',
    );
    const driftFit = drifted.fit as Record<string, unknown>;
    assert.equal(driftFit.disposition, "needs-user");
    assert.equal(
      (driftFit.conflicts as Array<Record<string, unknown>>).some((conflict) =>
        String(conflict.field).includes("protected"),
      ),
      true,
      JSON.stringify(driftFit),
    );
  });
});

test("prompt-plan cannot match a copied accepted session in another checkout", async () => {
  await withTempDir("fit-first-origin", async (origin) => {
    await writeAcceptedSession(origin);
    await withTempDir("fit-first-copy", async (copy) => {
      await mkdir(path.join(copy, "src", "checkout"), { recursive: true });
      for (const file of [
        "autoresearch.config.json",
        "autoresearch.jsonl",
        "evaluator.mjs",
        "checks.mjs",
      ]) {
        await writeFile(path.join(copy, file), await readFile(path.join(origin, file)));
      }
      const before = await directorySnapshot(copy);
      const payload = await promptPlan(
        copy,
        'Continue the active "Checkout performance" session for 5 repeated measured iterations.',
      );
      const fit = payload.fit as Record<string, unknown>;
      assert.equal(fit.disposition, "needs-user");
      assert.equal(fit.sessionRelation, "unrelated");
      assert.equal((fit.conflicts as unknown[]).length > 0, true, JSON.stringify(fit));
      assert.deepEqual(await directorySnapshot(copy), before);
    });
  });
});

test("prompt-plan treats complete legacy metadata without accepted identity as unproven", async () => {
  await withTempDir("fit-first-unverified-legacy", async (dir) => {
    await writeLegacySession(dir);
    const before = await directorySnapshot(dir);
    const payload = await promptPlan(
      dir,
      'Continue the active "Checkout performance" session for 5 repeated measured iterations.',
    );
    const fit = payload.fit as Record<string, unknown>;
    assert.equal(fit.disposition, "needs-user");
    assert.equal(fit.sessionRelation, "unrelated");
    assert.deepEqual(await directorySnapshot(dir), before);
  });
});

test("prompt-plan preserves an unrelated active session until replacement is explicit", async () => {
  await withTempDir("fit-first-unrelated", async (dir) => {
    await writeLegacySession(dir);
    const before = await directorySnapshot(dir);
    const completeDifferentLoop = [
      "Run 3 repeated measured optimization iterations for API throughput.",
      "Benchmark: node scripts/api-benchmark.mjs",
      "Metric: requests_per_second, higher is better",
      "Checks: node --test tests/api.test.mjs",
      "Scope: src/api",
    ].join("\n");

    const unrelated = await promptPlan(dir, completeDifferentLoop);
    const unrelatedFit = unrelated.fit as Record<string, unknown>;
    assert.equal(unrelatedFit.disposition, "needs-user");
    assert.equal(unrelatedFit.sessionRelation, "unrelated");
    assert.deepEqual(await directorySnapshot(dir), before);

    const unaddressedMatch = await promptPlan(
      dir,
      [
        "Run 3 repeated measured optimization iterations for checkout latency.",
        `Benchmark: ${completeLegacySession.benchmarkCommand}`,
        "Metric: seconds, lower is better",
        `Checks: ${completeLegacySession.checksCommand}`,
        "Scope: src/checkout",
      ].join("\n"),
    );
    const unaddressedFit = unaddressedMatch.fit as Record<string, unknown>;
    assert.equal(unaddressedFit.disposition, "needs-user");
    assert.equal(unaddressedFit.sessionRelation, "unrelated");

    const namedConflict = await promptPlan(
      dir,
      `Continue the active "Checkout performance" session.\n${completeDifferentLoop}`,
    );
    const namedConflictFit = namedConflict.fit as Record<string, unknown>;
    assert.equal(namedConflictFit.disposition, "needs-user");
    assert.equal(namedConflictFit.sessionRelation, "unrelated");

    const replacement = await promptPlan(
      dir,
      `Replace the active session and start a new session.\n${completeDifferentLoop}`,
    );
    const replacementFit = replacement.fit as Record<string, unknown>;
    assert.equal(replacementFit.disposition, "run-loop");
    assert.equal(replacementFit.mode, "full-loop");
    assert.equal(replacementFit.sessionRelation, "replacement-requested");
    assert.equal(
      (replacementFit.contract as Record<string, unknown>).metricName,
      "requests_per_second",
    );
    assert.deepEqual(await directorySnapshot(dir), before);
  });
});

test("prompt-plan does not treat a code replacement as session replacement", async () => {
  await withTempDir("fit-first-code-replacement", async (dir) => {
    await writeLegacySession(dir);
    const before = await directorySnapshot(dir);
    const payload = await promptPlan(
      dir,
      [
        "Replace the API parser while running 3 repeated measured optimization iterations.",
        "Benchmark: node scripts/api-benchmark.mjs",
        "Metric: requests_per_second, higher is better",
        "Checks: node --test tests/api.test.mjs",
        "Scope: src/api",
      ].join("\n"),
    );

    const fit = payload.fit as Record<string, unknown>;
    assert.equal(fit.disposition, "needs-user");
    assert.equal(fit.sessionRelation, "unrelated");
    assert.notEqual(fit.sessionRelation, "replacement-requested");
    assert.deepEqual(await directorySnapshot(dir), before);
  });
});

test("prompt-plan never treats incomplete session metadata as matching", async () => {
  await withTempDir("fit-first-unknown-session", async (dir) => {
    await writeFile(
      path.join(dir, "autoresearch.config.json"),
      JSON.stringify({ name: "Checkout performance" }),
      "utf8",
    );

    const payload = await promptPlan(
      dir,
      'Continue the "Checkout performance" session by reviewing its architecture.',
    );
    const fit = payload.fit as Record<string, unknown>;
    assert.equal(fit.disposition, "continue-direct");
    assert.equal(fit.sessionRelation, "none");
  });
});
