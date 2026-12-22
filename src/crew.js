import { agentStep, defineWorkflow, tool, toolStep } from "@future-agi/omega-core";

export const CREW_STEP_ORDER = Object.freeze(["scout", "triage", "fixer", "gatekeeper", "sonar", "report"]);

export function logAgentForStep(step) {
  return step === "sonar" ? "gatekeeper" : step;
}

export const CREW_STEP_ROLES = Object.freeze({
  scout:
    "Scout: crawl each site on the same origin, run axe-core accessibility and link checks, and collect findings with a page score.",
  triage:
    "Triage: rank findings, queue safe accessibility and broken-link fixes, mark risky items needs-human, and write a short model triage note.",
  fixer:
    "Fixer: apply one queued fix at a time in the cloned target repo using headless Tirion, skip edits in dry-run mode, and push kept fixes.",
  gatekeeper:
    "Gatekeeper: re-check each affected page, keep the fix only when the target issue is gone with no new violations, otherwise revert it.",
  sonar:
    "Gatekeeper's second check: start a SonarQube Cloud scan of the fix branch, wait for the quality gate, and only mark the pull request ready to merge when it passes.",
  report:
    "Report: write the Markdown and HTML morning report, summarize the night with a model, and store a short summary in Omega memory."
});

const TOOL_NAMES = Object.freeze({
  scout: "nightlight_scout",
  fixer: "nightlight_fixer",
  gatekeeper: "nightlight_gatekeeper",
  sonar: "nightlight_sonar"
});

function stepToolDefinition(step, handlers) {
  return tool({
    name: TOOL_NAMES[step],
    description: CREW_STEP_ROLES[step],
    inputSchema: { type: "object", properties: {}, additionalProperties: true },
    execute: async (input, context) => {
      const handler = handlers[step];
      if (typeof handler !== "function") {
        throw new Error(`${step} tool handler is not configured`);
      }
      return handler(input, context);
    }
  });
}

function stepAgent(step, modelSpec) {
  return {
    id: step,
    name: `${step[0].toUpperCase()}${step.slice(1)}`,
    instructions: CREW_STEP_ROLES[step],
    model: modelSpec,
    tools: []
  };
}

export function createCrewWorkflow({ modelSpec = "echo", handlers = {} } = {}) {
  return defineWorkflow({
    id: "nightlight-crew",
    name: "Nightlight crew",
    description: "Five-agent overnight website audit, safe-fix, SonarQube gate and morning-report crew.",
    steps: [
      toolStep("scout", stepToolDefinition("scout", handlers), {
        description: CREW_STEP_ROLES.scout
      }),
      agentStep("triage", stepAgent("triage", modelSpec), {
        description: CREW_STEP_ROLES.triage
      }),
      toolStep("fixer", stepToolDefinition("fixer", handlers), {
        description: CREW_STEP_ROLES.fixer
      }),
      toolStep("gatekeeper", stepToolDefinition("gatekeeper", handlers), {
        description: CREW_STEP_ROLES.gatekeeper
      }),
      toolStep("sonar", stepToolDefinition("sonar", handlers), {
        description: CREW_STEP_ROLES.sonar
      }),
      agentStep("report", stepAgent("report", modelSpec), {
        description: CREW_STEP_ROLES.report
      })
    ]
  });
}

export function crewNodeDescriptions(crew) {
  const descriptions = {};
  for (const node of crew.workflow.nodes) {
    if (Object.hasOwn(TOOL_NAMES, node.id) || node.id === "triage" || node.id === "report") {
      descriptions[node.id] = node.description ?? CREW_STEP_ROLES[node.id];
    }
  }
  return descriptions;
}
