import { createProviderFromModel, priceTokensUsd } from "@future-agi/omega-core";
import { runAgent } from "@future-agi/omega-sdk";

const VENDOR_KEY_ENV = Object.freeze({
  gemini: "GEMINI_API_KEY",
  google: "GEMINI_API_KEY",
  openrouter: "OPENROUTER_API_KEY"
});

export class ModelBudgetExceededError extends Error {
  constructor({ maxCalls, used }) {
    super(`Model call budget exhausted (${used}/${maxCalls})`);
    this.name = "ModelBudgetExceededError";
    this.code = "MODEL_BUDGET_EXCEEDED";
    this.maxCalls = maxCalls;
    this.used = used;
  }
}

export function isModelBudgetExceeded(error) {
  return (
    error instanceof ModelBudgetExceededError ||
    error?.code === "MODEL_BUDGET_EXCEEDED" ||
    error?.cause?.code === "MODEL_BUDGET_EXCEEDED"
  );
}

export class ModelBudget {
  constructor({ maxCalls = Infinity, used = 0 } = {}) {
    this.maxCalls = maxCalls;
    this.used = used;
  }

  get remaining() {
    return Math.max(0, this.maxCalls - this.used);
  }

  consume() {
    if (this.used >= this.maxCalls) {
      throw new ModelBudgetExceededError({ maxCalls: this.maxCalls, used: this.used });
    }
    this.used += 1;
  }
}

function vendorOf(modelSpec) {
  return String(modelSpec ?? "").split(":")[0].toLowerCase();
}

export function modelAvailability(modelSpec, env = process.env, maxCalls = Infinity) {
  if (!modelSpec || modelSpec === "echo") {
    return { available: false, reason: "model is unset or set to echo" };
  }
  if (maxCalls === 0) {
    return { available: false, reason: "MAX_MODEL_CALLS=0 (deterministic mode)" };
  }
  const keyEnv = VENDOR_KEY_ENV[vendorOf(modelSpec)];
  if (keyEnv && !env[keyEnv]) {
    return { available: false, reason: `${keyEnv} is not set` };
  }
  return { available: true, reason: null };
}

export function wrapProviderWithBudget(provider, budget) {
  return new Proxy(provider, {
    get(target, property) {
      if (property === "generate") {
        return async (request) => {
          budget.consume();
          return target.generate(request);
        };
      }
      if (property === "stream") {
        if (typeof target.stream !== "function") return undefined;
        return async function* streamWithBudget(request) {
          budget.consume();
          yield* target.stream(request);
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    }
  });
}

function contentText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (typeof part === "string") return part;
      return part?.type === "text" ? part.text ?? "" : "";
    })
    .join("");
}

export function createModelClient({
  modelSpec,
  maxCalls = Infinity,
  used = 0,
  env = process.env,
  runAgentImpl = runAgent,
  createProviderImpl = createProviderFromModel
}) {
  const availability = modelAvailability(modelSpec, env, maxCalls);
  const budget = new ModelBudget({ maxCalls, used });
  let guarded = null;
  let unavailableReason = availability.reason;
  if (availability.available) {
    try {
      guarded = wrapProviderWithBudget(createProviderImpl(modelSpec), budget);
    } catch (err) {
      unavailableReason = err.message;
    }
  }
  return {
    modelSpec,
    available: guarded !== null,
    unavailableReason,
    budget,
    async ask({ agentName, instructions, input }) {
      if (!guarded) return null;
      const before = budget.used;
      try {
        const result = await runAgentImpl(
          { name: agentName, instructions, model: modelSpec, tools: [] },
          input,
          { providers: [guarded], maxModelCalls: 1, maxTurns: 1 }
        );
        return {
          text: contentText(result.content).trim(),
          usage: result.usage ?? {},
          calls: budget.used - before
        };
      } catch (err) {
        if (isModelBudgetExceeded(err)) throw err;
        return { error: err.message, usage: {}, calls: budget.used - before };
      }
    }
  };
}

export function applyModelUsage(state, result) {
  state.modelCalls += result?.calls ?? 0;
  state.inputTokens = (state.inputTokens ?? 0) + (result?.usage?.inputTokens ?? 0);
  state.outputTokens = (state.outputTokens ?? 0) + (result?.usage?.outputTokens ?? 0);
  const cost = priceTokensUsd(state.inputTokens, state.outputTokens, state.modelSpec);
  state.estimatedCostUsd = typeof cost === "number" ? Math.round(cost * 1e6) / 1e6 : 0;
}
