/**
 * Hard-coded budget ceiling — the EXPERIMENT FRAME (S1.7). Tracks total USD
 * spent across Plexa fees + gas + swap notional; guards BEFORE each operation so
 * we STOP before spending, not after (NOT clause). Pure logic → unit-tested (T7.2).
 */
export class BudgetExceeded extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BudgetExceeded";
  }
}

/** Pure: would spending `nextUsd` on top of `spentUsd` exceed `capUsd`? */
export function wouldExceed(spentUsd: number, nextUsd: number, capUsd: number): boolean {
  return spentUsd + nextUsd > capUsd + 1e-9;
}

export class Budget {
  private spent = 0;
  private readonly items: Array<{ label: string; usd: number }> = [];
  constructor(readonly capUsd: number) {}

  get spentUsd(): number {
    return this.spent;
  }
  remaining(): number {
    return Math.max(0, this.capUsd - this.spent);
  }
  ledger(): ReadonlyArray<{ label: string; usd: number }> {
    return this.items;
  }

  /** Guard BEFORE an op: throw if it would breach the cap (STOP before spend). */
  guard(nextUsd: number, label: string): void {
    if (wouldExceed(this.spent, nextUsd, this.capUsd)) {
      throw new BudgetExceeded(
        `budget cap $${this.capUsd} would be exceeded by "${label}" ` +
          `($${nextUsd.toFixed(4)}; already spent $${this.spent.toFixed(4)}) — STOP`,
      );
    }
  }

  /** Record an actual spend AFTER it happened. */
  record(usd: number, label: string): void {
    this.spent += usd;
    this.items.push({ label, usd });
  }

  /** Guard + record in one step (use when the spend is committed immediately). */
  spend(usd: number, label: string): void {
    this.guard(usd, label);
    this.record(usd, label);
  }
}
