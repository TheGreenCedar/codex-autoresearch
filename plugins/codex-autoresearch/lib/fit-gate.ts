import type { ExperimentContract as AcceptedExperimentContract } from "./experiment-contract.js";

export type SessionRelation = "none" | "matching" | "unrelated" | "replacement-requested";

export type ContractField =
  | "goal"
  | "repository"
  | "evaluator"
  | "checks"
  | "benchmark_command"
  | "metric_name"
  | "metric_unit"
  | "direction"
  | "checks_command"
  | "scope"
  | "max_iterations";

export interface ExperimentContractCandidate {
  goal: string;
  benchmarkCommand: string;
  metricName: string;
  metricUnit: string;
  direction: "lower" | "higher";
  checksCommand: string;
  filesInScope: string[];
  commitPaths?: string[];
  maxIterations: number;
}

/** @deprecated Use ExperimentContractCandidate for fit-gate output. */
export type ExperimentContract = ExperimentContractCandidate;

export interface ContractConflict {
  field: ContractField | string;
  existing?: string | string[] | number;
  requested?: string | string[] | number;
  sources?: string[];
  message?: string;
}

export interface DirectEvidenceCapsule {
  outcome: string;
  mainUncertainty: string;
  cheapestDiscriminatingEvidence: string;
  directAction: string;
  verification: string;
  claimBoundary: string;
}

export interface DirectAction {
  kind: "direct-evidence";
  capsule: DirectEvidenceCapsule;
}

export interface LoopAction {
  kind: "contract-candidate";
  message: string;
}

export interface AskAction {
  kind: "clarify-fit";
  question: string;
  discovery?: {
    mode: "read-only";
    fields: ContractField[];
    maxFiles: number;
    maxBytes: number;
    accepted: false;
  };
}

export type FitDecision =
  | {
      disposition: "plan-investigation";
      mode: "bounded-investigation";
      nextAction:
        | {
            kind: "prepare-outcome";
            budgetOptions: ["actions", "executionSeconds", "deadline"];
            message: string;
          }
        | { kind: "inspect-outcome"; command: "state"; message: string };
    }
  | {
      disposition: "continue-direct";
      mode: "assist-only";
      sessionRelation: "none" | "matching" | "unrelated";
      reasons: string[];
      nextAction: DirectAction;
    }
  | {
      disposition: "run-loop";
      mode: "full-loop";
      sessionRelation: "none" | "matching" | "replacement-requested";
      contract: ExperimentContractCandidate;
      nextAction: LoopAction;
    }
  | {
      disposition: "needs-user";
      mode: null;
      sessionRelation: SessionRelation;
      reasons: string[];
      missing: ContractField[];
      conflicts: ContractConflict[];
      nextAction: AskAction;
    };

export interface LegacySessionMetadata {
  status: "complete" | "incomplete";
  name: string;
  compatibility: {
    status: "verified";
    contractDigest: string;
    repositoryIdentity: string;
    worktreeIdentity: string;
    evaluatorExecutionDigest: string;
    checkExecutionDigests: string[];
    scopeDigest: string;
  } | null;
  compatibilityConflicts: ContractConflict[];
  contract:
    | (Omit<ExperimentContractCandidate, "maxIterations"> & { maxIterations?: number })
    | null;
}

export interface FitInput {
  prompt: string;
  session: LegacySessionMetadata | null;
  investigation?: boolean;
}

const REQUIRED_FIELDS: ContractField[] = [
  "goal",
  "benchmark_command",
  "metric_name",
  "direction",
  "checks_command",
  "scope",
  "max_iterations",
];

export function adaptLegacySessionMetadata(
  config: Record<string, unknown>,
): LegacySessionMetadata | null {
  if (Object.keys(config).length === 0) return null;

  const name = text(config.name);
  const goal = text(config.goal);
  const benchmarkCommand = text(config.benchmarkCommand ?? config.benchmark_command);
  const metricName = text(config.metricName ?? config.metric_name);
  const metricUnit = text(config.metricUnit ?? config.metric_unit);
  const direction = directionValue(config.bestDirection ?? config.direction);
  const checksCommand = text(config.checksCommand ?? config.checks_command);
  const filesInScope = stringList(config.filesInScope ?? config.files_in_scope);
  const commitPaths = stringList(config.commitPaths ?? config.commit_paths);
  const maxIterations = positiveInteger(config.maxIterations ?? config.max_iterations);
  const complete = Boolean(
    name &&
    goal &&
    benchmarkCommand &&
    metricName &&
    direction &&
    checksCommand &&
    filesInScope.length,
  );

  return {
    status: complete ? "complete" : "incomplete",
    name,
    compatibility: null,
    compatibilityConflicts: [],
    contract: complete
      ? {
          goal,
          benchmarkCommand,
          metricName,
          metricUnit,
          direction: direction as ExperimentContractCandidate["direction"],
          checksCommand,
          filesInScope,
          ...(commitPaths.length ? { commitPaths } : {}),
          ...(maxIterations ? { maxIterations } : {}),
        }
      : null,
  };
}

export function adaptAcceptedSessionMetadata(
  config: Record<string, unknown>,
  accepted: AcceptedExperimentContract,
): LegacySessionMetadata {
  const direction =
    accepted.metric.kind === "minimize"
      ? "lower"
      : accepted.metric.kind === "maximize"
        ? "higher"
        : "";
  const authoritativeChecks = accepted.checks.filter(
    (check) => check.authority === "authoritative",
  );
  const maxIterations = positiveInteger(
    config.maxIterations ?? config.max_iterations ?? accepted.stopPolicy.packets.limit,
  );
  const complete = Boolean(direction && authoritativeChecks.length > 0 && maxIterations);
  return {
    status: complete ? "complete" : "incomplete",
    name: text(config.name) || "Autoresearch",
    compatibility: {
      status: "verified",
      contractDigest: accepted.contractDigest,
      repositoryIdentity: accepted.repository.repositoryIdentity,
      worktreeIdentity: accepted.repository.worktreeIdentity,
      evaluatorExecutionDigest: accepted.evaluator.execution.executionDigest,
      checkExecutionDigests: authoritativeChecks
        .map((check) => check.execution.executionDigest)
        .sort(),
      scopeDigest: JSON.stringify({
        editable: [...accepted.scope.editable].sort(),
        protected: [...accepted.scope.protected].sort(),
      }),
    },
    compatibilityConflicts: [],
    contract: complete
      ? {
          goal: accepted.goal.objective,
          benchmarkCommand: executableCommandText(accepted.evaluator.execution.command),
          metricName: accepted.metric.metricName,
          metricUnit: accepted.metric.unit,
          direction: direction as ExperimentContractCandidate["direction"],
          checksCommand: authoritativeChecks
            .map((check) => executableCommandText(check.execution.command))
            .join(" && "),
          filesInScope: accepted.scope.editable,
          commitPaths: accepted.scope.editable,
          maxIterations: maxIterations as number,
        }
      : null,
  };
}

export function withFitCompatibilityConflicts(
  session: LegacySessionMetadata,
  conflicts: ContractConflict[],
): LegacySessionMetadata {
  return { ...session, compatibility: null, compatibilityConflicts: conflicts };
}

export function requestsNamedSessionContinuation(prompt: string, name: string): boolean {
  return explicitlyNamesSession(splitPrompt(prompt).instructions, name);
}

export function classifyFit({ prompt, session, investigation = false }: FitInput): FitDecision {
  const { instructions, fields } = splitPrompt(prompt);
  const named = session && explicitlyNamesSession(instructions, session.name);
  const verified =
    named && session.status === "complete" && session.compatibility?.status === "verified";
  if (!hasExplicitRepeatedMeasuredLoop(instructions, fields)) {
    if (requestsInvestigation(instructions, investigation)) return investigationDecision(false);
    return directDecision(!session ? "none" : verified ? "matching" : "unrelated");
  }

  const limits = new Set(
    [...instructions.matchAll(ITERATION_LIMIT)].map((match) => Number(match[1])),
  );
  const request = parsePromptContract(instructions, fields, limits);
  const missing = missingFields(request);
  const replacement = hasReplacementIntent(instructions, session);
  if (!session || replacement) {
    const relation = replacement ? "replacement-requested" : "none";
    const { direction, maxIterations } = request;
    if (missing.length || !direction || !maxIterations) {
      return clarificationDecision(relation, missing, []);
    }
    return loopDecision(relation, { ...request, direction, maxIterations });
  }

  const conflicts = [
    ...session.compatibilityConflicts,
    ...contractConflicts(
      session.contract,
      request,
      named ? fields.get("goal") || continuationGoal(instructions, session.name) : "",
    ),
  ];
  if (!verified || !session.contract || conflicts.length) {
    return clarificationDecision("unrelated", missing, conflicts);
  }
  // A continuation can inherit omitted fields, but never conflicting or empty ones.
  if ([...fields.values()].includes("") || (limits.size && !request.maxIterations)) {
    return clarificationDecision("unrelated", missing, []);
  }
  const maxIterations = request.maxIterations ?? session.contract.maxIterations;
  return maxIterations
    ? loopDecision("matching", { ...session.contract, maxIterations })
    : clarificationDecision("unrelated", ["max_iterations"], []);
}

export function investigationDecision(existing: boolean): FitDecision {
  return {
    disposition: "plan-investigation",
    mode: "bounded-investigation",
    nextAction: existing
      ? {
          kind: "inspect-outcome",
          command: "state",
          message:
            "Check the existing objective and remaining allowance with state. Follow its decision only for matching work. Do not restart or reset the budget.",
        }
      : {
          kind: "prepare-outcome",
          budgetOptions: ["actions", "executionSeconds", "deadline"],
          message:
            "Carry forward the objective, success criteria, authorized scope, delivery and explicit cumulative limit. Ask only for missing decisions before starting. Adopt legacy work only with a confirmed remaining allowance.",
        },
  };
}

function directDecision(sessionRelation: "none" | "matching" | "unrelated"): FitDecision {
  const capsule: DirectEvidenceCapsule = {
    outcome: "Treat the request as direct work, not an Autoresearch loop.",
    mainUncertainty: "Whether repeated measurement would change the recommended direct action.",
    cheapestDiscriminatingEvidence:
      "Inspect the named surface and run its smallest relevant existing check, if one exists.",
    directAction: "Answer or implement the bounded request directly.",
    verification:
      "Verify the requested result on the affected surface before making a broader claim.",
    claimBoundary:
      "Do not claim a measured improvement, benchmark result, or reusable session contract.",
  };
  return {
    disposition: "continue-direct",
    mode: "assist-only",
    sessionRelation,
    reasons: ["No delegated investigation or measured loop was requested."],
    nextAction: { kind: "direct-evidence", capsule },
  };
}

function loopDecision(
  sessionRelation: "none" | "matching" | "replacement-requested",
  contract: ExperimentContractCandidate,
): FitDecision {
  return {
    disposition: "run-loop",
    mode: "full-loop",
    sessionRelation,
    contract,
    nextAction: {
      kind: "contract-candidate",
      message:
        "This is an in-memory candidate only. Establish it through setup or an explicit segment transition, then execute only after state reports an accepted contract.",
    },
  };
}

function clarificationDecision(
  sessionRelation: SessionRelation,
  missing: ContractField[],
  conflicts: ContractConflict[],
): FitDecision {
  const reasons = [
    ...(missing.length ? [`The loop request is missing: ${missing.join(", ")}.`] : []),
    ...(conflicts.length
      ? ["The requested loop conflicts with the active session; explicit replacement is required."]
      : []),
  ];
  if (!reasons.length)
    reasons.push("The active session cannot be proven compatible with this loop.");
  return {
    disposition: "needs-user",
    mode: null,
    sessionRelation,
    reasons,
    missing,
    conflicts,
    nextAction: {
      kind: "clarify-fit",
      question:
        conflicts.length || !missing.length
          ? "Name the session to continue, or explicitly request a replacement contract."
          : `Confirm the missing contract fields: ${missing.join(", ")}.`,
      ...(sessionRelation === "none" || sessionRelation === "replacement-requested"
        ? {
            discovery: {
              mode: "read-only" as const,
              fields: missing.filter((field) =>
                ["benchmark_command", "checks_command", "scope"].includes(field),
              ),
              maxFiles: 5,
              maxBytes: 64 * 1024,
              accepted: false as const,
            },
          }
        : {}),
    },
  };
}

function explicitlyNamesSession(prompt: string, name: string): boolean {
  const trimmedName = name.trim();
  if (!trimmedName || !/\bcontinue\b/i.test(prompt)) return false;
  const escapedName = escapeRegExp(trimmedName);
  return new RegExp(
    `(?:["']${escapedName}["']|\\bsession\\s+(?:named\\s+)?${escapedName}\\b)`,
    "i",
  ).test(prompt);
}

function hasReplacementIntent(prompt: string, session: LegacySessionMetadata | null): boolean {
  if (
    /\b(?:replace|abandon)\s+(?:the\s+)?(?:active|current)\s+(?:autoresearch\s+)?session\b/i.test(
      prompt,
    ) ||
    /\bstart(?:ing)?\s+(?:a\s+)?new\s+(?:autoresearch\s+)?session\b/i.test(prompt)
  ) {
    return true;
  }
  const name = session?.name.trim();
  if (!name) return false;
  const escapedName = escapeRegExp(name);
  return new RegExp(
    `\\b(?:replace|abandon)\\s+(?:the\\s+)?(?:["']${escapedName}["']|(?:autoresearch\\s+)?session\\s+(?:named\\s+)?${escapedName})\\b`,
    "i",
  ).test(prompt);
}

const ITERATION_LIMIT =
  /\b(?:for\s+)?(?<![.,+\-/])(\d{1,4})[ \t]+(?:repeated[ \t]+)?(?:measured[ \t]+)?(?:optimization[ \t]+)?(?:times|attempts?|iterations?|runs?|packets?)\b/gi;

function splitPrompt(prompt: string) {
  const fields = new Map<string, string>();
  const instructions: string[] = [];
  for (const line of prompt.split(/\r?\n/)) {
    const field = line.match(/^\s*(goal|benchmark|metric|checks|scope):\s*(.*)$/i);
    if (!field) {
      instructions.push(line);
      continue;
    }
    const name = field[1].toLowerCase();
    const value = field[2].trim();
    fields.set(name, fields.has(name) && fields.get(name) !== value ? "" : value);
  }
  return { instructions: instructions.join("\n").trim(), fields };
}

export function requestsContinuation(prompt: string): boolean {
  return /^(?:please\s+)?(?:keep going|continue|resume|carry on)(?:,?\s+(?:same budget|investigating|researching))?[.!\s]*$/i.test(
    prompt.trim(),
  );
}

function directOnly(text: string): boolean {
  return (
    /^(?:(?:can|could|would)\s+you\s+)?(?:please\s+)?(?:explain|describe|review|critique|audit|summari[sz]e|how|why)\b/i.test(
      text,
    ) || /\bread[ -]only\b/i.test(text)
  );
}

function requestsInvestigation(instructions: string, fromContext: boolean): boolean {
  const text = instructions
    .replace(/"[^"]*"|“[^”]*”|‘[^’]*’|\x60[^\x60]*\x60|\B'[^'\n]*'\B/g, " ")
    .replace(/^(?:\/goal\s+)?@Codex Autoresearch\b/i, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  // A question can introduce a follow-up, but never cancel a read-only instruction.
  const request = text.replace(/^why (?:don['’]t you |[^?]*\? )/, "");
  if (!request || directOnly(request) || /\bread[ -]only\b/.test(text)) return false;
  if (
    /\b(?:do not|don['’]t|never) (?:automatically |autonomously )?(?:research|investigate|explore|experiment|try|keep|continue|resume|(?:run|plan|start)\b[^.?!]{0,32}\binvestigation)\b/.test(
      text,
    )
  )
    return false;

  if (fromContext) return true;

  // Match directives, so "build a tool to research" and "the research menu" stay direct.
  const directives = request
    .split(/[.!?;:]\s+|\b(?:why don['’]t you|i need you to|please)\s+/)
    .map((part) => part.replace(/^(?:(?:can|could|would) you |just )/, ""));
  const persistent = /\bkeep (?:going|trying|testing)\b/.test(text);
  const autonomous =
    /\b(?:autonomously|on your own|(?:until|only (?:ask|contact|bother|interrupt) me (?:if|when))\b[^.?!]{0,48}\b(?:stuck|blocked))\b/.test(
      text,
    );
  if (persistent && autonomous && /\b(?:test|compare|evaluate)\b/.test(request)) return true;
  return directives.some((part) => {
    if (
      /^(?:start|run|resume|continue|plan) (?:a |an |the |our |this )?(?:bounded |autonomous )?investigation\b/.test(
        part,
      )
    )
      return true;
    if (
      /^(?:automatically (?:research|investigate|explore|experiment)|keep (?:searching|researching|investigating|exploring|experimenting))\b/.test(
        part,
      )
    )
      return true;
    if (!persistent && !autonomous) return false;
    return (
      /^(?:research|investigate|explore|experiment)\b/.test(part) ||
      /^(?:keep )?(?:try|trying|test|compare) (?:different |other |multiple |new )?(?:approaches|options|alternatives|methods|strategies)\b/.test(
        part,
      )
    );
  });
}

function hasExplicitRepeatedMeasuredLoop(
  instructionText: string,
  fields: Map<string, string>,
): boolean {
  if (
    directOnly(instructionText) ||
    /\b(?:do not|don['’]t|never)\s+(?:run|start|execute|perform|continue)\b/i.test(instructionText)
  )
    return false;
  const loopRequest =
    /\b(?:run(?:ning)?|continue|start|perform|execute|repeat(?:ed)?)\b[^.\n]{0,96}\b(?:loop|iterations?)\b/i.test(
      instructionText,
    );
  const measured =
    fields.has("benchmark") ||
    fields.has("metric") ||
    /\b(?:measured|measure|benchmark|metric|optimi[sz](?:e|ation)?|improv(?:e|ement))\b/i.test(
      instructionText,
    );
  const boundedPluginRequest =
    /^(?:\/goal\s+)?@Codex Autoresearch\b/i.test(instructionText) &&
    ["benchmark", "metric", "checks", "scope"].every((key) => fields.has(key)) &&
    /\bstop after\b/i.test(instructionText);
  return (loopRequest && measured) || boundedPluginRequest;
}

interface PromptContract extends Omit<ExperimentContractCandidate, "direction" | "maxIterations"> {
  direction: "lower" | "higher" | "";
  maxIterations: number | null;
}

function parsePromptContract(
  instructions: string,
  fields: Map<string, string>,
  limits: Set<number>,
): PromptContract {
  const metricText = fields.get("metric") || "";
  const metricMatch = metricText.match(
    /^([A-Za-z_][A-Za-z0-9_.:-]*)(?:\s*\(([^)]+)\))?(?:\s*,\s*(lower|higher)\s+is\s+better)?/i,
  );
  return {
    goal: fields.get("goal") ?? instructions.replaceAll("\n", " "),
    benchmarkCommand: fields.get("benchmark") || "",
    metricName: metricMatch?.[1] || "",
    metricUnit: metricMatch?.[2] || "",
    direction: directionValue(metricMatch?.[3]) || "",
    checksCommand: fields.get("checks") || "",
    filesInScope: splitList(fields.get("scope")),
    maxIterations: limits.size === 1 ? positiveInteger([...limits][0]) : null,
  };
}

function missingFields(contract: PromptContract): ContractField[] {
  return REQUIRED_FIELDS.filter((field) => {
    if (field === "goal") return !contract.goal;
    if (field === "benchmark_command") return !contract.benchmarkCommand;
    if (field === "metric_name") return !contract.metricName;
    if (field === "direction") return !contract.direction;
    if (field === "checks_command") return !contract.checksCommand;
    if (field === "scope") return contract.filesInScope.length === 0;
    return !contract.maxIterations;
  });
}

function contractConflicts(
  existing: LegacySessionMetadata["contract"],
  requested: PromptContract,
  requestedGoal = "",
): ContractConflict[] {
  if (!existing) return [];
  const pairs: Array<[ContractField, string | string[] | number, string | string[] | number]> = [];
  if (requestedGoal && normalizeGoal(requestedGoal) !== normalizeGoal(existing.goal)) {
    pairs.push(["goal", existing.goal, requestedGoal]);
  }
  if (requested.benchmarkCommand && requested.benchmarkCommand !== existing.benchmarkCommand) {
    pairs.push(["benchmark_command", existing.benchmarkCommand, requested.benchmarkCommand]);
  }
  if (requested.metricName && requested.metricName !== existing.metricName) {
    pairs.push(["metric_name", existing.metricName, requested.metricName]);
  }
  if (requested.metricUnit && requested.metricUnit !== existing.metricUnit) {
    pairs.push(["metric_unit", existing.metricUnit, requested.metricUnit]);
  }
  if (requested.direction && requested.direction !== existing.direction) {
    pairs.push(["direction", existing.direction, requested.direction]);
  }
  if (requested.checksCommand && requested.checksCommand !== existing.checksCommand) {
    pairs.push(["checks_command", existing.checksCommand, requested.checksCommand]);
  }
  if (
    requested.filesInScope.length &&
    JSON.stringify(requested.filesInScope) !== JSON.stringify(existing.filesInScope)
  ) {
    pairs.push(["scope", existing.filesInScope, requested.filesInScope]);
  }
  if (
    requested.maxIterations &&
    existing.maxIterations &&
    requested.maxIterations !== existing.maxIterations
  ) {
    pairs.push(["max_iterations", existing.maxIterations, requested.maxIterations]);
  }
  return pairs.map(([field, current, requestedValue]) => ({
    field,
    existing: current,
    requested: requestedValue,
  }));
}

function continuationGoal(prose: string, sessionName: string): string {
  const index = prose.toLowerCase().indexOf(sessionName.toLowerCase());
  if (index < 0) return "";
  return prose
    .slice(index + sessionName.length)
    .replace(/^["']?\s*(?:autoresearch\s+)?session\b/i, "")
    .replace(ITERATION_LIMIT, " ")
    .replace(/[.;,:]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeGoal(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function executableCommandText(
  command: AcceptedExperimentContract["evaluator"]["execution"]["command"],
): string {
  return command.kind === "shell"
    ? command.script
    : [command.executable, ...command.args].join(" ");
}

function directionValue(value: unknown): "lower" | "higher" | "" {
  const normalized = text(value).toLowerCase();
  return normalized === "lower" || normalized === "higher" ? normalized : "";
}

function positiveInteger(value: unknown): number | null {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

function splitList(value: unknown): string[] {
  return text(value)
    .split(/\r?\n|,|;|\band\b/i)
    .map((item) => item.trim())
    .filter(Boolean);
}

function stringList(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(text).filter(Boolean);
  return splitList(value);
}

function text(value: unknown): string {
  return String(value || "").trim();
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
