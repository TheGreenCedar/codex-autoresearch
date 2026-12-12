import { verifiedOutcomeDeliveries } from "./outcome-delivery.js";
import { verifiedOutcomeConfirmations } from "./github-confirmation.js";
import { readOutcomeDependencyManifest } from "./evidence-registry.js";
import { captureOutcomeInputs } from "./outcome-inputs.js";
import { assertLegacyUnchanged } from "./outcome-store.js";
import {
  loadCoherentSessionSnapshot,
  CoherentSnapshotSourceError,
  type CoherentSessionSnapshot,
  type CoherentSnapshotLoadResult,
} from "./coherent-session-snapshot.js";
import {
  compileDecisionPlan,
  decisionDiagnostic,
  type DecisionDiagnostic,
  type DecisionPlan,
} from "./decision-compiler.js";
import {
  continuationCommands,
  continuationLogCommand,
  type ContinuationLogStatus,
} from "./commands/continuation.js";
import { analyzeLedgerHealth } from "./ledger-health.js";
import { lastRunPacketFreshnessFromFacts } from "./last-run-store.js";
import {
  approvalRequirementsFromLaneResults,
  buildApprovalLedgerStatus,
} from "./approval-ledger.js";
import { isUnknownRecord, type UnknownRecord } from "./types/json.js";
import { sessionLedger, stateFromSessionRecords } from "./session-core.js";
import type { LastRunPacket } from "./types/packet.js";
import { buildScaffoldHealth } from "./truth-signals.js";
import { operatorWarningsForWorkDir } from "./operator-warnings.js";
import { buildSourceCleanliness } from "./source-cleanliness.js";
import { classifyPacketDiagnostics } from "./packet-diagnostics.js";
import { decisionGuidance } from "./decision-guidance.js";
import { currentQualityGapSummary } from "./research-gaps.js";
import { buildCheapFinalizationPressure } from "./session-read-model.js";
import { isAcceptedCurrentRun } from "./evidence-registry.js";
import {
  contractDerivationError,
  contractStopStatus,
  contractReference,
  deriveExperimentContract,
} from "./experiment-contract.js";
import {
  blockedFinalizationDecisionFact,
  isFinalizationDecisionFact,
  type FinalizationDecisionFact,
} from "./finalization-decision-fact.js";

export interface SessionDecisionFacts {
  outcomeFacts?: CoherentSessionSnapshot["outcomeFacts"];
  finalization?: UnknownRecord | null;
  finalizationDecisionFact?: FinalizationDecisionFact | null;
  finalizationClaimRequired?: boolean;
  diagnostics?: readonly DecisionDiagnostic[];
  packetFreshness?: UnknownRecord | null;
}

export class CanonicalSessionSourceError extends CoherentSnapshotSourceError {
  constructor(message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "CanonicalSessionSourceError";
  }
}

export interface SessionDecisionFactCollection {
  outcomeFacts?: CoherentSessionSnapshot["outcomeFacts"];
  finalization: UnknownRecord | null;
  finalizationDecisionFact: FinalizationDecisionFact | null;
  finalizationClaimRequired: boolean;
  diagnostics: DecisionDiagnostic[];
  scaffoldHealth: UnknownRecord;
  warningDetails: UnknownRecord[];
  sourceCleanliness: UnknownRecord;
  packetDiagnostics: UnknownRecord;
  packetFreshness: UnknownRecord | null;
  guidance: UnknownRecord;
  qualityGap: UnknownRecord | null;
}

export type CanonicalSessionDecisionResult =
  | {
      ok: true;
      attempts: number;
      snapshot: CoherentSessionSnapshot;
      plan: DecisionPlan;
      factCollection?: SessionDecisionFactCollection;
    }
  | Extract<CoherentSnapshotLoadResult, { ok: false }>;

export async function loadCanonicalSessionDecision({
  requestedCwd,
  allowOutsideWorkdir = false,
  allowLedgerParseErrors = false,
  facts = {},
}: {
  requestedCwd: string;
  allowOutsideWorkdir?: boolean;
  allowLedgerParseErrors?: boolean;
  facts?: SessionDecisionFacts;
}): Promise<CanonicalSessionDecisionResult> {
  let factCollection: SessionDecisionFactCollection | null = null;
  const loaded = await loadCoherentSessionSnapshot({
    requestedCwd,
    allowOutsideWorkdir,
    inspectCapturedSnapshot: async (snapshot) => {
      if (!allowLedgerParseErrors && snapshot.sourceDiagnostics.ledgerIssues.length > 0) {
        throw new CanonicalSessionSourceError(snapshot.sourceDiagnostics.ledgerIssues[0].message);
      }
      factCollection = await collectSessionDecisionFacts(snapshot, facts);
      return sessionDecisionFactCollectionVersion(snapshot, factCollection);
    },
  });
  if (!loaded.ok) return loaded;
  if (!factCollection) {
    throw new Error(
      "Canonical session fact collection was not captured inside the accepted attempt.",
    );
  }
  return {
    ...loaded,
    plan: compileSessionDecision(loaded.snapshot, factCollection),
    factCollection,
  };
}

export function sessionDecisionFactCollectionVersion(
  snapshot: CoherentSessionSnapshot,
  facts: SessionDecisionFactCollection,
): string {
  return compileSessionDecision(snapshot, facts).decisionId;
}

export async function compileCanonicalSessionDecision(
  snapshot: CoherentSessionSnapshot,
  facts: SessionDecisionFacts = {},
): Promise<{ plan: DecisionPlan; factCollection: SessionDecisionFactCollection }> {
  const factCollection = await collectSessionDecisionFacts(snapshot, facts);
  return {
    plan: compileSessionDecision(snapshot, factCollection),
    factCollection,
  };
}

export function compileSessionDecision(
  snapshot: CoherentSessionSnapshot,
  facts: SessionDecisionFacts = {},
): DecisionPlan {
  if (snapshot.outcome)
    return compileDecisionPlan(
      { ...snapshot, outcomeFacts: facts.outcomeFacts },
      facts.diagnostics || [],
    );
  const packetFreshness = Object.hasOwn(facts, "packetFreshness")
    ? facts.packetFreshness || null
    : packetFreshnessFromSnapshot(snapshot);
  const legacyContractDiagnosticPresent = (facts.diagnostics || []).some(
    ({ code }) =>
      code === "legacy-contract-acceptance-required" || code === "legacy-contract-conflict",
  );
  const ledger = sessionLedger(snapshot.records);
  return compileDecisionPlan(snapshot, [
    ...diagnosticsFromSnapshot(snapshot, ledger, packetFreshness, legacyContractDiagnosticPresent),
    ...finalizationDecisionDiagnostics(facts, snapshot.workDir, ledger.best != null),
    ...(facts.diagnostics || []),
  ]);
}

export async function collectSessionDecisionFacts(
  snapshot: CoherentSessionSnapshot,
  overrides: SessionDecisionFacts = {},
): Promise<SessionDecisionFactCollection> {
  if (snapshot.outcome) {
    let outcomeFacts: NonNullable<CoherentSessionSnapshot["outcomeFacts"]> = {
      input: null,
      drift: null,
    };
    try {
      await assertLegacyUnchanged(snapshot.outcome);
      const environment =
        snapshot.outcome.executions.at(-1)?.action.environment ??
        snapshot.outcome.contract.authorization.environments[0];
      const confirmations = await verifiedOutcomeConfirmations(snapshot.workDir, snapshot.outcome);
      outcomeFacts = {
        verifiedDeliveryIds: [
          ...(await verifiedOutcomeDeliveries(snapshot.workDir, snapshot.outcome)),
        ],
        verifiedConfirmationEvidence: [...confirmations.verified],
        independentConfirmationEvidence: [...confirmations.independent],
        input: await captureOutcomeInputs(snapshot.workDir, environment),
        manifest: await readOutcomeDependencyManifest(snapshot.outcome, snapshot.workDir),
        drift: null,
      };
    } catch (error) {
      outcomeFacts.drift = error instanceof Error ? error.message : String(error);
    }
    return {
      outcomeFacts,
      finalization: null,
      finalizationDecisionFact: null,
      finalizationClaimRequired: false,
      diagnostics: [...(overrides.diagnostics ?? [])],
      scaffoldHealth: {},
      warningDetails: [],
      sourceCleanliness: {},
      packetDiagnostics: {},
      packetFreshness: null,
      guidance: {},
      qualityGap: null,
    };
  }
  const state = stateFromSessionRecords(snapshot.workDir, snapshot.records);
  const scaffoldHealth = (await buildScaffoldHealth({
    workDir: snapshot.workDir,
    config: snapshot.config,
  })) as UnknownRecord;
  const warningDetails = (await operatorWarningsForWorkDir(
    snapshot.workDir,
    state as UnknownRecord,
    snapshot.config,
    { records: snapshot.records },
  )) as UnknownRecord[];
  const sourceCleanliness = buildSourceCleanliness({ warningDetails }) as unknown as UnknownRecord;
  const packetFreshness = packetFreshnessFromSnapshot(snapshot);
  const lastRun = snapshot.lastRunPacket;
  const lastRunDecision = object(lastRun?.decision);
  const lastRunRecord = object(lastRun?.run);
  const lastRunEvidence = object(lastRun?.packetEvidence);
  const packetDiagnostics = (lastRun
    ? classifyPacketDiagnostics({
        packetEvidence: lastRunEvidence,
        run: lastRunRecord,
        decision: lastRunDecision,
        metrics: objectOrNull(lastRunDecision.metrics) || object(lastRunRecord.parsedMetrics),
        metricName: state.config.metricName,
        command: continuationCommands(snapshot.workDir).partialResults,
      })
    : classifyPacketDiagnostics()) as unknown as UnknownRecord;
  const guidance = (await decisionGuidance({
    workDir: snapshot.workDir,
    config: snapshot.config,
    state,
    scaffoldHealth,
    warningDetails,
  })) as UnknownRecord;
  const qualityGap = (await currentQualityGapSummary(snapshot.workDir).catch(
    (): null => null,
  )) as UnknownRecord | null;
  let finalization: UnknownRecord | null;
  let finalizationDecisionFact: FinalizationDecisionFact | null;
  if (Object.hasOwn(overrides, "finalization")) {
    finalization = overrides.finalization || null;
    finalizationDecisionFact = isFinalizationDecisionFact(overrides.finalizationDecisionFact)
      ? overrides.finalizationDecisionFact
      : finalization
        ? blockedFinalizationDecisionFact()
        : null;
  } else {
    const collectedFinalization = await collectFinalizationFacts({
      snapshot,
      state: state as UnknownRecord,
      qualityGap,
      warningDetails,
    });
    finalization = collectedFinalization.finalization;
    finalizationDecisionFact = collectedFinalization.decisionFact;
  }
  const contractDiagnostics = await contractDecisionDiagnostics(snapshot, state);
  const diagnostics = [
    ...decisionDiagnosticsForCollectedFacts({
      guidance,
      packetDiagnostics,
      scaffoldHealth,
      sourceCleanliness,
      warningDetails,
      hasFreshPacketAuthority: packetFreshness?.fresh === true,
    }),
    ...contractDiagnostics,
    ...(overrides.diagnostics || []),
  ];
  return {
    finalization,
    finalizationDecisionFact,
    finalizationClaimRequired: overrides.finalizationClaimRequired === true,
    diagnostics,
    scaffoldHealth,
    warningDetails,
    sourceCleanliness,
    packetDiagnostics,
    packetFreshness,
    guidance,
    qualityGap,
  };
}

export function packetFreshnessFromSnapshot(
  snapshot: CoherentSessionSnapshot,
): UnknownRecord | null {
  const packet = snapshot.lastRunPacket;
  if (!packet) return null;
  const state = stateFromSessionRecords(snapshot.workDir, snapshot.records);
  return lastRunPacketFreshnessFromFacts({
    workDir: snapshot.workDir,
    packet: packet as LastRunPacket,
    runtimeConfig: snapshot.config,
    state,
    actualGit: snapshot.gitTrust || {
      inside: snapshot.git.head !== "not-a-repository",
      head: snapshot.git.head === "unborn" ? "" : snapshot.git.head.slice(0, 7),
      statusHash: snapshot.git.statusHash,
    },
  }) as UnknownRecord;
}

function diagnosticsFromSnapshot(
  snapshot: CoherentSessionSnapshot,
  state: ReturnType<typeof sessionLedger>,
  packetFreshness: UnknownRecord | null = packetFreshnessFromSnapshot(snapshot),
  legacyContractDiagnosticPresent = false,
): DecisionDiagnostic[] {
  const diagnostics: DecisionDiagnostic[] = [];
  const commands = continuationCommands(snapshot.workDir);
  const ledgerHealth = analyzeLedgerHealth(snapshot.records, {
    parseErrors: snapshot.sourceDiagnostics.ledgerIssues,
  });
  if (!ledgerHealth.ok) {
    diagnostics.push(
      decisionDiagnostic("ledger-integrity", {
        message: ledgerHealth.warnings[0] || "The session ledger is not structurally sound.",
        command: commands.ledgerDoctor,
      }),
    );
  }
  const approvalLedger = buildApprovalLedgerStatus({
    entries: snapshot.records,
    required: approvalRequirementsFromLaneResults(snapshot.records),
  });
  if (approvalLedger.status === "blocked") {
    diagnostics.push(
      decisionDiagnostic("approval-required", {
        message: approvalLedger.blockers[0] || "A required approval is missing.",
        semantic: {
          requirements: approvalLedger.required
            .map(({ gate, scope }) => ({ gate, scope }))
            .sort((left, right) =>
              `${left.gate}:${left.scope}`.localeCompare(`${right.gate}:${right.scope}`),
            ),
        },
      }),
    );
  }
  if (
    !legacyContractDiagnosticPresent &&
    (!state.config.name || !state.config.metricName || !snapshot.semanticFacts.contractDigest)
  ) {
    diagnostics.push(
      decisionDiagnostic("setup-required", {
        message:
          "Create or repair a complete accepted experiment contract before running a packet.",
        command: commands.setupPlan,
      }),
    );
  } else if (state.baseline == null) {
    diagnostics.push(
      decisionDiagnostic("needs-baseline", {
        message: "Run and log a baseline under the accepted experiment contract.",
        command: commands.next,
      }),
    );
  }
  if (packetFreshness) {
    const logDisposition =
      packetFreshness.fresh === true ? packetLogDisposition(snapshot.lastRunPacket) : null;
    if (logDisposition?.valid === false) {
      diagnostics.push(
        decisionDiagnostic("packet-status-authority-invalid", {
          message: logDisposition.reason,
          command: commands.next,
          semantic: { disposition: "invalid", reason: logDisposition.code },
        }),
      );
      diagnostics.push(
        decisionDiagnostic("packet-keep-not-authorized", {
          message: "Malformed packet status authority cannot authorize a keep.",
          semantic: { allowedStatuses: [], disposition: "invalid" },
        }),
      );
    } else {
      diagnostics.push(
        decisionDiagnostic(packetFreshness.fresh === true ? "pending-packet" : "stale-packet", {
          message: stringValue(packetFreshness.reason),
          command:
            packetFreshness.fresh === true && logDisposition?.valid === true
              ? continuationLogCommand(snapshot.workDir, logDisposition.selected)
              : commands.next,
          ...(logDisposition?.valid === true
            ? {
                semantic: {
                  allowedStatuses: logDisposition.allowed,
                  selectedStatus: logDisposition.selected,
                },
              }
            : {}),
        }),
      );
      if (logDisposition?.valid === true && !logDisposition.allowed.includes("keep")) {
        diagnostics.push(
          decisionDiagnostic("packet-keep-not-authorized", {
            message: "The accepted packet evidence does not authorize a keep.",
            semantic: { allowedStatuses: logDisposition.allowed },
          }),
        );
      }
    }
  }
  const process = snapshot.processProgress;
  if (process?.exitState === "termination_failed" || process?.terminationFailed === true) {
    diagnostics.push(
      decisionDiagnostic("process-integrity", {
        message: "Process-tree termination is not proven for the latest session process.",
        command: commands.processRecover,
      }),
    );
  } else if (process?.exitState === "running") {
    diagnostics.push(
      decisionDiagnostic("active-process", {
        message: "A session process is still running.",
        command: commands.stateCompact,
      }),
    );
  }
  return diagnostics;
}

type PacketLogDisposition =
  | {
      valid: true;
      allowed: ContinuationLogStatus[];
      selected: ContinuationLogStatus;
    }
  | {
      valid: false;
      code: "missing-status-authority" | "empty-status-authority" | "invalid-status-authority";
      reason: string;
    };

function packetLogDisposition(packet: UnknownRecord | null): PacketLogDisposition {
  const decision = object(packet?.decision);
  if (!Array.isArray(decision.allowedStatuses)) {
    return {
      valid: false,
      code: "missing-status-authority",
      reason:
        "The fresh packet has no validated status authority. Inspect or replace the packet before logging.",
    };
  }
  if (decision.allowedStatuses.length === 0) {
    return {
      valid: false,
      code: "empty-status-authority",
      reason:
        "The fresh packet has an empty status authority. Inspect or replace the packet before logging.",
    };
  }
  if (
    !decision.allowedStatuses.every(
      (status): status is ContinuationLogStatus =>
        typeof status === "string" && isContinuationLogStatus(status),
    )
  ) {
    return {
      valid: false,
      code: "invalid-status-authority",
      reason:
        "The fresh packet has an invalid status authority. Inspect or replace the packet before logging.",
    };
  }
  const allowed = [...new Set(decision.allowedStatuses)];
  const preferred = [
    decision.safeSuggestedStatus,
    decision.suggestedStatus,
    decision.rawSuggestedStatus,
  ]
    .map(String)
    .find(
      (status): status is ContinuationLogStatus =>
        isContinuationLogStatus(status) && allowed.includes(status),
    );
  return { valid: true, allowed, selected: preferred ?? allowed[0] };
}

function isContinuationLogStatus(value: string): value is ContinuationLogStatus {
  return ["keep", "discard", "crash", "checks_failed", "measure"].includes(value);
}

async function contractDecisionDiagnostics(
  snapshot: CoherentSessionSnapshot,
  state: ReturnType<typeof stateFromSessionRecords>,
): Promise<DecisionDiagnostic[]> {
  const derivation = await deriveExperimentContract({
    workDir: snapshot.workDir,
    config: snapshot.config,
    entries: snapshot.records,
    packet: snapshot.lastRunPacket,
  });
  if (derivation.status === "accepted") {
    const { contract } = derivation;
    const resourceStatus = contractStopStatus(derivation.contract, {
      acceptedAt: derivation.event.timestamp,
      currentRuns: state.current,
    });
    if (resourceStatus.status === "allowed") {
      if (state.baseline == null) return [];
      const { remaining: remainingRepeats } = contractReference(contract, state);
      return remainingRepeats
        ? [
            decisionDiagnostic("needs-baseline", {
              message: "Repeat the unchanged baseline before testing a change.",
              command: continuationCommands(snapshot.workDir).next,
              semantic: { remainingRepeats },
            }),
          ]
        : [];
    }
    return [
      decisionDiagnostic(
        resourceStatus.dimension === "packets" ? "packet-budget-exhausted" : "resource-exhausted",
        {
          message: resourceStatus.message,
          command: continuationCommands(snapshot.workDir).stateCompact,
          semantic: {
            dimension: resourceStatus.dimension,
            limit: resourceStatus.limit,
          },
        },
      ),
    ];
  }
  if (derivation.status === "derived") {
    return [
      decisionDiagnostic("legacy-contract-acceptance-required", {
        message:
          "Accept the complete legacy experiment contract exactly once before running this packet.",
        command: continuationCommands(snapshot.workDir).next,
        semantic: { contractDigest: derivation.contract.contractDigest },
      }),
    ];
  }
  if (derivation.status === "invalid" && derivation.missing.length === 0) {
    return [
      decisionDiagnostic("legacy-contract-conflict", {
        message: contractDerivationError(derivation).message,
        command: continuationCommands(snapshot.workDir).stateCompact,
        semantic: {
          conflicts: derivation.conflicts.map(({ field, sources }) => ({ field, sources })),
        },
      }),
    ];
  }
  return [];
}

export function finalizationDecisionDiagnostics(
  facts: SessionDecisionFacts,
  workDir = "",
  hasKeep?: boolean,
): DecisionDiagnostic[] {
  const finalization = facts.finalization;
  if (!finalization) return [];
  const decisionFact = facts.finalizationDecisionFact;
  if (decisionFact?.code === "finalization-ready") {
    return [
      decisionDiagnostic(
        "finalization-ready",
        workDir
          ? {
              message: "Review the accepted changes and evidence before finalizing.",
              command: continuationCommands(workDir).finalizePreview,
            }
          : {},
      ),
    ];
  }
  if (decisionFact?.code === "current-tree-finalization") {
    return [
      decisionDiagnostic("current-tree-finalization", {
        message: "Package the current non-session tree through the exceptional finalization route.",
        ...(workDir ? { command: continuationCommands(workDir).finalizeCurrentTree } : {}),
        semantic: { actionCode: "current-tree-finalization" },
      }),
    ];
  }
  const code = facts.finalizationClaimRequired
    ? "finalization-claim-blocked"
    : "finalization-blocked";
  if (!workDir || hasKeep == null || facts.finalizationClaimRequired)
    return [decisionDiagnostic(code)];
  return [
    decisionDiagnostic(
      code,
      hasKeep
        ? {
            message: "Review what prevents the accepted change from being finalized.",
            command: continuationCommands(workDir).finalizePreview,
          }
        : {
            message:
              "No change has qualified yet. Finish any required repeats before testing a different change.",
          },
    ),
  ];
}

async function collectFinalizationFacts({
  snapshot,
  state,
  qualityGap,
  warningDetails,
}: {
  snapshot: CoherentSessionSnapshot;
  state: UnknownRecord;
  qualityGap: UnknownRecord | null;
  warningDetails: UnknownRecord[];
}): Promise<{
  finalization: UnknownRecord;
  decisionFact: FinalizationDecisionFact;
}> {
  const cheap = buildCheapFinalizationPressure({
    state,
    qualityGap,
    warningDetails,
  }) as UnknownRecord;
  const runs = Array.isArray(state.results)
    ? state.results
    : Array.isArray(state.current)
      ? state.current
      : [];
  if (!runs.some((run) => isUnknownRecord(run) && isAcceptedCurrentRun(run))) {
    return {
      finalization: cheap,
      decisionFact: blockedFinalizationDecisionFact(),
    };
  }
  try {
    const { finalizePreview } = await import("./finalize-preview.js");
    let decisionFact = blockedFinalizationDecisionFact();
    const finalization = (await finalizePreview({
      cwd: snapshot.workDir,
      capturedRecords: snapshot.records,
      canonicalDecisionProjection: false,
      captureCanonicalDecisionFact: (captured: unknown) => {
        if (isFinalizationDecisionFact(captured)) decisionFact = captured;
      },
    })) as UnknownRecord;
    return { finalization, decisionFact };
  } catch (error: unknown) {
    return {
      finalization: {
        ...cheap,
        ok: false,
        ready: false,
        warnings: [
          ...(Array.isArray(cheap.warnings) ? cheap.warnings : []),
          error instanceof Error ? error.message : String(error),
        ],
        actionCode: "preview-error",
      },
      decisionFact: blockedFinalizationDecisionFact(),
    };
  }
}

function decisionDiagnosticsForCollectedFacts({
  guidance,
  packetDiagnostics,
  scaffoldHealth,
  sourceCleanliness,
  warningDetails,
  hasFreshPacketAuthority,
}: {
  guidance: UnknownRecord;
  packetDiagnostics: UnknownRecord;
  scaffoldHealth: UnknownRecord;
  sourceCleanliness: UnknownRecord;
  warningDetails: UnknownRecord[];
  hasFreshPacketAuthority: boolean;
}): DecisionDiagnostic[] {
  const diagnostics: DecisionDiagnostic[] = [];
  const runtimeAuthority = object(guidance.runtimeAuthority);
  if (runtimeAuthority.blocking === true) {
    diagnostics.push(
      decisionDiagnostic("runtime-integrity", {
        message: stringValue(runtimeAuthority.blocker) || "Runtime authority is not proven.",
      }),
    );
  }
  if (
    (Array.isArray(scaffoldHealth.checks) ? scaffoldHealth.checks : []).some(
      (value) => object(value).severity === "blocker",
    )
  ) {
    diagnostics.push(
      decisionDiagnostic("scaffold-invalid", {
        message: "The session scaffold has a blocking integrity issue.",
      }),
    );
  }
  if (sourceCleanliness.sourceDirty === true && !hasFreshPacketAuthority) {
    diagnostics.push(
      decisionDiagnostic("dirty-source", {
        message:
          "Review the source diff. If it is the candidate awaiting a repeat, leave it unchanged for that measurement.",
      }),
    );
  }
  const evaluatorDrift = warningDetails.find((warning) => {
    const code = stringValue(warning.code);
    return (
      code === "benchmark_contract_changed" ||
      (code.startsWith("protected_benchmark_") && warning.severity === "error")
    );
  });
  if (evaluatorDrift) {
    diagnostics.push(
      decisionDiagnostic("evaluator-drift", {
        message: stringValue(evaluatorDrift.message) || "The accepted evaluator has drifted.",
      }),
    );
  }
  if (packetDiagnostics.unresolved === true && packetDiagnostics.primaryStage) {
    diagnostics.push(
      decisionDiagnostic("packet-diagnostic", {
        message:
          stringValue(packetDiagnostics.recommendation) || "Resolve the latest packet diagnostic.",
        command: stringValue(packetDiagnostics.command),
        semantic: { primaryStage: stringValue(packetDiagnostics.primaryStage) },
      }),
    );
  }
  return diagnostics;
}

function object(value: unknown): UnknownRecord {
  return objectOrNull(value) || {};
}

function objectOrNull(value: unknown): UnknownRecord | null {
  return isUnknownRecord(value) ? value : null;
}

function stringValue(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}
