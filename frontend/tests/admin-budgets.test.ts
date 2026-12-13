import assert from "node:assert/strict";
import test from "node:test";

process.env.NEXT_PUBLIC_AUTH_MODE = "mock";

test("budgetLeft: cap minus committed and held, never below zero", async () => {
  const { budgetLeft, dollarAmount } = await import("../lib/admin");
  assert.equal(budgetLeft("30000000", "1250000", "160000"), "28590000");
  assert.equal(
    dollarAmount(budgetLeft("30000000", "1250000", "160000")),
    "$28.59",
  );
  assert.equal(budgetLeft("1000000", "900000", "200000"), "0");
  assert.equal(budgetLeft("0", "0", "0"), "0");
});

test("providerBudgetLabel names the services on OpenRouter", async () => {
  const { providerBudgetLabel } = await import("../lib/admin");
  assert.equal(
    providerBudgetLabel("openrouter"),
    "Sound effects and Music · OpenRouter",
  );
  assert.equal(providerBudgetLabel("other"), "other");
});
