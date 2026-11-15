export const BUDGET_EXHAUSTED = Object.freeze({ ok: false as const, reason: "budget exhausted" as const });
export type BudgetCharge = { ok: true } | typeof BUDGET_EXHAUSTED;

export class BudgetMeter {
  private usedWeight = 0;
  private exhaustedLatch = false;

  constructor(private readonly limit: number) {
    if (!Number.isSafeInteger(limit) || limit < 0) throw new Error("invalid tool budget");
  }

  get used(): number {
    return this.usedWeight;
  }

  get remaining(): number {
    return this.limit - this.usedWeight;
  }

  get exhausted(): boolean {
    return this.exhaustedLatch || this.remaining <= 0;
  }

  charge(weight: number): BudgetCharge {
    if (!Number.isSafeInteger(weight) || weight <= 0) throw new Error("invalid tool weight");
    if (this.exhausted || weight > this.remaining) {
      this.exhaustedLatch = true;
      return BUDGET_EXHAUSTED;
    }
    this.usedWeight += weight;
    return { ok: true };
  }
}
