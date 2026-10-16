/**
 * Per-run ceilings on provider dispatches and on provider spend.
 *
 * Both ceilings are claimed *before* a dispatch, never counted after one: a guard
 * that reports an overrun once the calls have already been made protects nothing.
 *
 * The two are tracked independently and must not be conflated. A dispatch slot
 * bounds how many times a run may contact a provider; the money budget bounds what
 * those contacts may cost. A reused result consumes a dispatch slot but no money; a
 * free provider call consumes a slot and nothing else.
 *
 * A dispatch reservation is permanent. There is deliberately no release: a dispatch
 * that failed, timed out, or returned an ambiguous outcome still happened, and a run
 * that could reclaim it would be able to retry past the ceiling.
 *
 * A cost reservation books the provider's full approved ceiling up front and is
 * reconciled to the actual cost only once that cost is *known*. An unknown or
 * unreadable cost is charged at the full ceiling, so an uncertain outcome never
 * frees budget for a later call.
 */

export class RunBudgetError extends Error {
  constructor(public readonly code: string) {
    super(code);
    this.name = "RunBudgetError";
  }
}

export type DispatchReservation = {
  stage: string;
  sequence: number;
};

export type CostReservation = {
  stage: string;
  sequence: number;
  ceilingMicroUsd: number;
};

export type RunCallBudgetOptions = {
  /** Maximum provider dispatches for the run, from the approved sourcing envelope. */
  maxDispatches: number;
  /**
   * Approved spend ceiling for the whole run, in micro-USD. Required: a run budget
   * with no declared money ceiling is meaningless, and `0` means no paid provider
   * call is permitted rather than "unlimited".
   */
  budgetMicroUsd: number;
};

/** Convert an approved USD ceiling to the integer micro-USD unit used throughout. */
export function costUsdToMicroUsd(valueUsd: number): number {
  if (typeof valueUsd !== "number" || !Number.isFinite(valueUsd) || valueUsd < 0) {
    throw new RunBudgetError("run_cost_value_invalid");
  }
  const microUsd = Math.round(valueUsd * 1_000_000);
  if (!Number.isSafeInteger(microUsd) || microUsd < 0) throw new RunBudgetError("run_cost_value_invalid");
  return microUsd;
}

/**
 * The run's approved spend ceiling, read from campaign config. Anything absent,
 * negative, or unreadable is treated as zero, which permits no paid call.
 */
export function runBudgetMicroUsd(maxCostUsd: unknown): number {
  if (typeof maxCostUsd !== "number" || !Number.isFinite(maxCostUsd) || maxCostUsd <= 0) return 0;
  return costUsdToMicroUsd(maxCostUsd);
}

export class RunCallBudget {
  private readonly maxDispatches: number;
  private readonly budget: number;
  private readonly reservations: DispatchReservation[] = [];
  private readonly openCostReservations = new Set<CostReservation>();
  private committed = 0;
  private settled = 0;
  private costSequence = 0;

  constructor(options: RunCallBudgetOptions) {
    const maxDispatches = options?.maxDispatches;
    if (!Number.isSafeInteger(maxDispatches) || maxDispatches < 1) {
      throw new RunBudgetError("run_dispatch_ceiling_invalid");
    }
    const budgetMicroUsd = options?.budgetMicroUsd;
    if (!Number.isSafeInteger(budgetMicroUsd) || (budgetMicroUsd as number) < 0) {
      throw new RunBudgetError("run_budget_invalid");
    }
    this.maxDispatches = maxDispatches as number;
    this.budget = budgetMicroUsd as number;
  }

  get ceiling(): number {
    return this.maxDispatches;
  }

  get dispatches(): number {
    return this.reservations.length;
  }

  get remaining(): number {
    return this.maxDispatches - this.reservations.length;
  }

  get reserved(): readonly DispatchReservation[] {
    return [...this.reservations];
  }

  get budgetMicroUsd(): number {
    return this.budget;
  }

  get committedMicroUsd(): number {
    return this.committed;
  }

  /** Cost of resolved calls, including calls charged at their ceiling for lack of a known cost. */
  get spentMicroUsd(): number {
    return this.settled;
  }

  get remainingMicroUsd(): number {
    return this.budget - this.settled - this.committed;
  }

  /**
   * Claim one dispatch for `stage`. Throws before the caller may contact a
   * provider once the dispatch ceiling is reached.
   */
  reserve(stage: string): DispatchReservation {
    const label = this.stageLabel(stage);
    if (this.reservations.length >= this.maxDispatches) {
      throw new RunBudgetError("proof_total_call_cap_exceeded");
    }
    const reservation = { stage: label, sequence: this.reservations.length + 1 };
    this.reservations.push(reservation);
    return reservation;
  }

  /**
   * Book a provider's full approved cost ceiling before dispatching it. Throws
   * before the caller may contact the provider when the run budget cannot cover it.
   */
  reserveCost(stage: string, ceilingMicroUsd: number): CostReservation {
    const label = this.stageLabel(stage);
    if (!Number.isSafeInteger(ceilingMicroUsd) || ceilingMicroUsd < 0) {
      throw new RunBudgetError("run_cost_ceiling_invalid");
    }
    if (this.settled + this.committed + ceilingMicroUsd > this.budget) {
      throw new RunBudgetError("proof_run_budget_exceeded");
    }
    this.costSequence += 1;
    const reservation: CostReservation = { stage: label, sequence: this.costSequence, ceilingMicroUsd };
    this.openCostReservations.add(reservation);
    this.committed += ceilingMicroUsd;
    return reservation;
  }

  /**
   * Reconcile a reservation once the call has resolved. A known cost replaces the
   * booked ceiling; an unknown or unreadable cost is charged at the full ceiling so
   * that an uncertain outcome never returns budget to the run.
   */
  settleCost(reservation: CostReservation, actualMicroUsd: number | null | undefined): void {
    if (!this.openCostReservations.has(reservation)) {
      throw new RunBudgetError("run_cost_reservation_not_open");
    }
    this.openCostReservations.delete(reservation);
    this.committed -= reservation.ceilingMicroUsd;
    const known = typeof actualMicroUsd === "number"
      && Number.isSafeInteger(actualMicroUsd)
      && actualMicroUsd >= 0;
    this.settled += known ? (actualMicroUsd as number) : reservation.ceilingMicroUsd;
  }

  private stageLabel(stage: string): string {
    if (typeof stage !== "string" || !stage.trim()) throw new RunBudgetError("run_dispatch_stage_invalid");
    return stage.trim();
  }
}

export function createRunCallBudget(options: RunCallBudgetOptions): RunCallBudget {
  return new RunCallBudget(options);
}
