import { describe, expect, it } from "vitest";
import {
  costUsdToMicroUsd,
  createRunCallBudget,
  runBudgetMicroUsd,
  RunBudgetError,
  RunCallBudget,
} from "../../pipeline/src/run-budget";

const UNCONSTRAINED = 1_000_000_000;

function usd(value: number): number {
  return costUsdToMicroUsd(value);
}

function expectCode(run: () => unknown, code: string): void {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(RunBudgetError);
    expect((error as RunBudgetError).code).toBe(code);
    return;
  }
  throw new Error(`expected ${code} to be thrown`);
}

describe("run dispatch ceiling", () => {
  it("allows reservations up to the ceiling and refuses the one past it", () => {
    const budget = createRunCallBudget({ maxDispatches: 3, budgetMicroUsd: UNCONSTRAINED });
    expect(budget.reserve("source_leads")).toEqual({ stage: "source_leads", sequence: 1 });
    expect(budget.reserve("employment_validation")).toEqual({ stage: "employment_validation", sequence: 2 });
    expect(budget.reserve("email_verification")).toEqual({ stage: "email_verification", sequence: 3 });
    expect(budget.remaining).toBe(0);
    expectCode(() => budget.reserve("instantly_lead_upload"), "proof_total_call_cap_exceeded");
    expect(budget.dispatches).toBe(3);
  });

  it("refuses before the caller can dispatch, not after", () => {
    const budget = createRunCallBudget({ maxDispatches: 1, budgetMicroUsd: UNCONSTRAINED });
    const dispatched: string[] = [];
    const dispatch = (stage: string) => {
      budget.reserve(stage);
      dispatched.push(stage);
    };
    dispatch("source_leads");
    expectCode(() => dispatch("employment_validation"), "proof_total_call_cap_exceeded");
    expect(dispatched).toEqual(["source_leads"]);
  });

  it("consumes a reservation for a reused result, because reuse is only known afterwards", () => {
    const budget = createRunCallBudget({ maxDispatches: 2, budgetMicroUsd: UNCONSTRAINED });
    budget.reserve("source_leads");
    budget.reserve("employment_validation");
    expect(budget.dispatches).toBe(2);
    expectCode(() => budget.reserve("email_verification"), "proof_total_call_cap_exceeded");
  });

  it("keeps a full run of reused dispatches legal at exactly the ceiling", () => {
    const budget = createRunCallBudget({ maxDispatches: 5, budgetMicroUsd: UNCONSTRAINED });
    for (const stage of [
      "source_leads", "employment_validation", "email_enrichment", "email_verification", "instantly_lead_upload",
    ]) {
      expect(() => budget.reserve(stage)).not.toThrow();
    }
    expect(budget.dispatches).toBe(5);
    expect(budget.remaining).toBe(0);
  });

  it("never releases a reservation when the dispatch itself fails", () => {
    const budget = createRunCallBudget({ maxDispatches: 2, budgetMicroUsd: UNCONSTRAINED });
    const failingDispatch = (stage: string) => {
      budget.reserve(stage);
      throw new Error("provider exploded");
    };
    expect(() => failingDispatch("source_leads")).toThrow("provider exploded");
    expect(budget.dispatches).toBe(1);
    expect(() => failingDispatch("employment_validation")).toThrow("provider exploded");
    expectCode(() => budget.reserve("email_verification"), "proof_total_call_cap_exceeded");
  });

  it("rejects an invalid ceiling or stage label", () => {
    expectCode(() => createRunCallBudget({ maxDispatches: 0, budgetMicroUsd: 0 }), "run_dispatch_ceiling_invalid");
    expectCode(() => createRunCallBudget({ maxDispatches: -1, budgetMicroUsd: 0 }), "run_dispatch_ceiling_invalid");
    expectCode(() => createRunCallBudget({ maxDispatches: 1.5, budgetMicroUsd: 0 }), "run_dispatch_ceiling_invalid");
    expectCode(() => new RunCallBudget({ maxDispatches: Number.NaN, budgetMicroUsd: 0 }), "run_dispatch_ceiling_invalid");
    expectCode(() => createRunCallBudget({ maxDispatches: 5, budgetMicroUsd: UNCONSTRAINED }).reserve("   "), "run_dispatch_stage_invalid");
  });

  it("exposes reservations as a copy so a caller cannot rewrite history", () => {
    const budget = createRunCallBudget({ maxDispatches: 2, budgetMicroUsd: UNCONSTRAINED });
    budget.reserve("source_leads");
    (budget.reserved as Array<{ stage: string; sequence: number }>).push({ stage: "smuggled", sequence: 99 });
    expect(budget.dispatches).toBe(1);
    expect(budget.reserved.map((entry) => entry.stage)).toEqual(["source_leads"]);
  });
});

describe("run money budget", () => {
  it("requires an explicit budget and rejects an unreadable one", () => {
    expectCode(() => new RunCallBudget({ maxDispatches: 5, budgetMicroUsd: -1 }), "run_budget_invalid");
    expectCode(() => new RunCallBudget({ maxDispatches: 5, budgetMicroUsd: 1.5 }), "run_budget_invalid");
    expectCode(() => new RunCallBudget({ maxDispatches: 5, budgetMicroUsd: Number.NaN }), "run_budget_invalid");
    expectCode(() => new RunCallBudget({ maxDispatches: 5, budgetMicroUsd: undefined as unknown as number }), "run_budget_invalid");
  });

  it("treats a zero, absent, or negative campaign ceiling as no permitted spend", () => {
    expect(runBudgetMicroUsd(0)).toBe(0);
    expect(runBudgetMicroUsd(-5)).toBe(0);
    expect(runBudgetMicroUsd(undefined)).toBe(0);
    expect(runBudgetMicroUsd(null)).toBe(0);
    expect(runBudgetMicroUsd("2.00")).toBe(0);
    expect(runBudgetMicroUsd(Number.NaN)).toBe(0);
    expect(runBudgetMicroUsd(Number.POSITIVE_INFINITY)).toBe(0);
    expect(runBudgetMicroUsd(2)).toBe(2_000_000);
    expect(runBudgetMicroUsd(0.1)).toBe(100_000);
  });

  it("permits no paid call at all when the budget is zero", () => {
    const budget = createRunCallBudget({ maxDispatches: 5, budgetMicroUsd: 0 });
    expectCode(() => budget.reserveCost("source_leads", 1), "proof_run_budget_exceeded");
    expect(budget.committedMicroUsd).toBe(0);
    expect(budget.spentMicroUsd).toBe(0);
    // A genuinely free call is still allowed; zero means no *spend*, not no calls.
    expect(() => budget.reserveCost("instantly_lead_upload", 0)).not.toThrow();
  });

  it("books the full approved ceiling before dispatch and refuses what will not fit", () => {
    const budget = createRunCallBudget({ maxDispatches: 5, budgetMicroUsd: usd(0.6) });
    const first = budget.reserveCost("source_leads", usd(0.5));
    expect(budget.committedMicroUsd).toBe(usd(0.5));
    expect(budget.remainingMicroUsd).toBe(usd(0.1));
    expectCode(() => budget.reserveCost("employment_validation", usd(0.25)), "proof_run_budget_exceeded");
    // The refused reservation left the ledger untouched.
    expect(budget.committedMicroUsd).toBe(usd(0.5));
    expect(budget.spentMicroUsd).toBe(0);
    budget.settleCost(first, usd(0.5));
  });

  it("refuses before the caller can dispatch, not after", () => {
    const budget = createRunCallBudget({ maxDispatches: 5, budgetMicroUsd: usd(0.1) });
    const dispatched: string[] = [];
    const dispatch = (stage: string, ceiling: number) => {
      budget.reserveCost(stage, ceiling);
      dispatched.push(stage);
    };
    expectCode(() => dispatch("source_leads", usd(0.5)), "proof_run_budget_exceeded");
    expect(dispatched).toEqual([]);
  });

  it("reconciles a known actual cost and frees the unused difference", () => {
    const budget = createRunCallBudget({ maxDispatches: 5, budgetMicroUsd: usd(0.6) });
    const source = budget.reserveCost("source_leads", usd(0.5));
    budget.settleCost(source, usd(0.01));
    expect(budget.committedMicroUsd).toBe(0);
    expect(budget.spentMicroUsd).toBe(usd(0.01));
    // The ceiling-based reservation would not have fitted; the reconciled actual does.
    expect(() => budget.reserveCost("employment_validation", usd(0.25))).not.toThrow();
  });

  it("charges an unknown cost at the full ceiling so an uncertain outcome frees nothing", () => {
    for (const unknown of [null, undefined, Number.NaN, -1, 0.5] as Array<number | null | undefined>) {
      const budget = createRunCallBudget({ maxDispatches: 5, budgetMicroUsd: usd(0.6) });
      const source = budget.reserveCost("source_leads", usd(0.5));
      budget.settleCost(source, unknown);
      expect(budget.committedMicroUsd).toBe(0);
      expect(budget.spentMicroUsd).toBe(usd(0.5));
      expectCode(() => budget.reserveCost("employment_validation", usd(0.25)), "proof_run_budget_exceeded");
    }
  });

  it("records an actual that overran its ceiling rather than capping the ledger", () => {
    const budget = createRunCallBudget({ maxDispatches: 5, budgetMicroUsd: usd(0.6) });
    const source = budget.reserveCost("source_leads", usd(0.5));
    budget.settleCost(source, usd(0.58));
    expect(budget.spentMicroUsd).toBe(usd(0.58));
    expectCode(() => budget.reserveCost("employment_validation", usd(0.05)), "proof_run_budget_exceeded");
  });

  it("refuses to settle an unknown or already-settled reservation", () => {
    const budget = createRunCallBudget({ maxDispatches: 5, budgetMicroUsd: usd(1) });
    const source = budget.reserveCost("source_leads", usd(0.5));
    budget.settleCost(source, usd(0.5));
    expectCode(() => budget.settleCost(source, usd(0.5)), "run_cost_reservation_not_open");
    expectCode(
      () => budget.settleCost({ stage: "forged", sequence: 1, ceilingMicroUsd: 0 }, 0),
      "run_cost_reservation_not_open",
    );
  });

  it("rejects an unreadable provider ceiling", () => {
    const budget = createRunCallBudget({ maxDispatches: 5, budgetMicroUsd: usd(1) });
    expectCode(() => budget.reserveCost("source_leads", -1), "run_cost_ceiling_invalid");
    expectCode(() => budget.reserveCost("source_leads", 1.5), "run_cost_ceiling_invalid");
    expectCode(() => costUsdToMicroUsd(-1), "run_cost_value_invalid");
    expectCode(() => costUsdToMicroUsd(Number.NaN), "run_cost_value_invalid");
  });

  it("keeps the dispatch ceiling and the money budget independent", () => {
    const budget = createRunCallBudget({ maxDispatches: 5, budgetMicroUsd: usd(0.1) });
    // Five free dispatches exhaust the call ceiling without spending anything.
    for (const stage of ["a", "b", "c", "d", "e"]) {
      budget.reserve(stage);
      budget.settleCost(budget.reserveCost(stage, 0), 0);
    }
    expect(budget.dispatches).toBe(5);
    expect(budget.spentMicroUsd).toBe(0);
    expect(budget.remainingMicroUsd).toBe(usd(0.1));
    expectCode(() => budget.reserve("f"), "proof_total_call_cap_exceeded");
  });
});
