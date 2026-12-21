import assert from "node:assert/strict";
import test from "node:test";
import {
  ModelBudget,
  ModelBudgetExceededError,
  applyModelUsage,
  createModelClient,
  isModelBudgetExceeded,
  modelAvailability,
  wrapProviderWithBudget
} from "../src/model.js";

test("model budget consumes calls and throws when exhausted", () => {
  const budget = new ModelBudget({ maxCalls: 2, used: 1 });
  assert.equal(budget.remaining, 1);
  budget.consume();
  assert.equal(budget.remaining, 0);
  assert.throws(() => budget.consume(), ModelBudgetExceededError);
  try {
    budget.consume();
  } catch (err) {
    assert.equal(isModelBudgetExceeded(err), true);
    assert.equal(err.code, "MODEL_BUDGET_EXCEEDED");
    assert.equal(err.message, "Model call budget exhausted (2/2)");
  }
});

test("model availability checks API keys and zero-call mode", () => {
  assert.equal(modelAvailability("echo", {}, 10).available, false);
  assert.equal(modelAvailability("gemini:gemini-3.5-flash", {}, 10).reason, "GEMINI_API_KEY is not set");
  assert.equal(
    modelAvailability("gemini:gemini-3.5-flash", { GEMINI_API_KEY: "test-key" }, 10).available,
    true
  );
  assert.equal(
    modelAvailability("openrouter:openai/gpt-4o-mini", { OPENROUTER_API_KEY: "test-key" }, 10).available,
    true
  );
  assert.match(
    modelAvailability("openrouter:openai/gpt-4o-mini", { OPENROUTER_API_KEY: "test-key" }, 0).reason,
    /deterministic/
  );
});

test("wrapped provider counts generate and stream calls against the budget", async () => {
  const inner = {
    id: "fake:model",
    async generate() {
      return { content: "ok" };
    },
    async *stream() {
      yield { type: "text", text: "ok" };
    }
  };
  const budget = new ModelBudget({ maxCalls: 1 });
  const provider = wrapProviderWithBudget(inner, budget);
  assert.equal(provider.id, "fake:model");
  assert.deepEqual(await provider.generate({}), { content: "ok" });
  await assert.rejects(async () => {
    const stream = provider.stream({});
    await stream.next();
  }, ModelBudgetExceededError);
});

test("model client asks through Omega runAgent and applies usage and cost", async () => {
  const fakeProvider = {
    id: "openrouter:openai/gpt-4o-mini",
    async generate() {
      return {
        content: "Short summary.",
        usage: { inputTokens: 1000, outputTokens: 500 }
      };
    }
  };
  const runAgentImpl = async (_agent, _input, options) => {
    const provider = options.providers[0];
    const response = await provider.generate({});
    return { content: response.content, usage: response.usage };
  };
  const client = createModelClient({
    modelSpec: "openrouter:openai/gpt-4o-mini",
    maxCalls: 1,
    env: { OPENROUTER_API_KEY: "test-key" },
    runAgentImpl,
    createProviderImpl: () => fakeProvider
  });
  assert.equal(client.available, true);
  const result = await client.ask({
    agentName: "Reporter",
    instructions: "Summarize.",
    input: "Audit complete."
  });
  assert.equal(result.text, "Short summary.");
  assert.equal(result.calls, 1);
  const state = {
    modelCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    estimatedCostUsd: 0,
    modelSpec: "openrouter:openai/gpt-4o-mini"
  };
  applyModelUsage(state, result);
  assert.equal(state.modelCalls, 1);
  assert.equal(state.inputTokens, 1000);
  assert.equal(state.outputTokens, 500);
  assert.equal(state.estimatedCostUsd, 0.00045);
  await assert.rejects(
    client.ask({ agentName: "Reporter", instructions: "Again.", input: "Again." }),
    ModelBudgetExceededError
  );
});

test("model client is unavailable without a key and returns null", async () => {
  const client = createModelClient({
    modelSpec: "gemini:gemini-3.5-flash",
    maxCalls: 5,
    env: {},
    runAgentImpl: async () => {
      throw new Error("should not be called");
    }
  });
  assert.equal(client.available, false);
  assert.equal(client.unavailableReason, "GEMINI_API_KEY is not set");
  assert.equal(
    await client.ask({ agentName: "Triage", instructions: "x", input: "y" }),
    null
  );
});

test("model client converts provider errors into a result without throwing", async () => {
  const client = createModelClient({
    modelSpec: "gemini:gemini-3.5-flash",
    maxCalls: 5,
    env: { GEMINI_API_KEY: "test-key" },
    createProviderImpl: () => ({ id: "gemini:gemini-3.5-flash" }),
    runAgentImpl: async () => {
      throw new Error("provider unavailable");
    }
  });
  const result = await client.ask({ agentName: "Triage", instructions: "x", input: "y" });
  assert.equal(result.error, "provider unavailable");
  assert.equal(result.calls, 0);
});
