/**
 * Report the budget failure promptly, but do not let the caller treat a
 * timed-out task as settled while its already-started work can still run.
 * The deadline is not cancellation and cannot undo an in-flight RPC.
 * A fulfilled work promise only describes the promise's settlement; callers
 * must still establish whether its effects are known before releasing a hold.
 */
export type ReportBudgetOutcome = { work: "fulfilled" | "rejected"; timedOut: boolean };

export async function runWithBudget(
  start: () => Promise<void>,
  budgetMs: number,
  onFailure: (error: unknown) => Promise<void>,
): Promise<ReportBudgetOutcome> {
  if (!Number.isSafeInteger(budgetMs) || budgetMs <= 0) throw new Error("Invalid report budget");
  const work = Promise.resolve().then(start);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  let settlement: ReportBudgetOutcome["work"] = "rejected";
  try {
    await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => { timedOut = true; reject(new Error("Report budget exceeded")); }, budgetMs);
      }),
    ]);
  } catch (error) {
    await onFailure(error);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    // A timeout does not cancel a pending Durable Object call. Keep the
    // caller's lifetime tied to the original work, including late failures.
    settlement = await work.then(() => "fulfilled" as const, () => "rejected" as const);
  }
  return { work: settlement, timedOut };
}
