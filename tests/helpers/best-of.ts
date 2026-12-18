type Attempt = number | boolean | void;

/** Return the fastest time from up to three checks. False discards a check. A number gives its measured time. */
export async function bestOf(budgetMs: number, check: () => Attempt | Promise<Attempt>): Promise<number> {
  let fastest = Number.POSITIVE_INFINITY;
  for (let attempt = 0; attempt < 3 && fastest >= budgetMs; attempt += 1) {
    const start = performance.now();
    const checked = await check();
    if (checked === false) continue;
    const elapsed = typeof checked === 'number' ? checked : performance.now() - start;
    fastest = Math.min(fastest, elapsed);
  }
  return fastest;
}
