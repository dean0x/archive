import { NAMES, err, ok } from '@internal/contract';
import { DAILY_USAGE_UNAVAILABLE, FULL_PACK_TOKEN_ESTIMATE, costsNothing } from '../core/daily-budget.js';
import type { DailyUsage } from '../core/daily-budget.js';
import type { ShellResult } from '../core/errors.js';
import { SLOT_DAY_MS, within } from '../core/schedule.js';
import { scanCalls, unreadableCallLog } from './call-history.js';
import type { ReadTx, Store } from './db.js';
import { damaged, int } from './rows.js';

const MAX_SLOT_ROWS = 1_000;
// Before 0.2.3 the log had the child start time, up to one worker run after the slot time.
const LEGACY_START_MS = 300_000;
const dayOf = (ms: number): number => Math.floor(ms / SLOT_DAY_MS);

function countsToday(now: number, at: number): boolean {
  return dayOf(at) === dayOf(now) || (at > now && within(now, at, SLOT_DAY_MS));
}

/** Why today’s usage is unknown, and what the user can do: the log file that refuses the read, else the database. */
export function dailyUsageFault(store: Store): string {
  const name = unreadableCallLog(store.project, store.archive);
  if (name === undefined) return DAILY_USAGE_UNAVAILABLE;
  return `The curator cannot read ${NAMES.curationDir}/${name} in the archive store. ` +
    'Delete that file. The curator then starts a new one.';
}

/** Count actual usage once. A used slot with no complete usage still costs a full pack. */
export function readDailyUsage(store: Store, tx: ReadTx, nowMs: number): ShellResult<DailyUsage> {
  if (!Number.isSafeInteger(nowMs) || nowMs < 0 || nowMs >= Date.UTC(10_000, 0, 1)) return err('BAD_INPUT');
  try {
    return readUsage(store, tx, nowMs);
  } catch {
    // A database read can throw before it supplies a row. Do not turn it into a batch failure.
    return err('IO_ERROR');
  }
}

function readUsage(store: Store, tx: ReadTx, nowMs: number): ShellResult<DailyUsage> {
  const slots = tx.all(`SELECT reserved_ms FROM slots WHERE state = 'used' AND reserved_ms >= ? AND reserved_ms < ?
    ORDER BY reserved_ms LIMIT ?`, dayOf(nowMs) * SLOT_DAY_MS - LEGACY_START_MS, nowMs + SLOT_DAY_MS, MAX_SLOT_ROWS + 1);
  if (slots.length > MAX_SLOT_ROWS) return damaged();
  const unmatched: number[] = [];
  for (const slot of slots) {
    const stamp = int(slot, 'reserved_ms');
    if (stamp === undefined) return damaged();
    unmatched.push(stamp);
  }
  let calls = 0;
  let tokens = 0;
  let damagedToday = 0;
  const scanned = scanCalls(store.project, store.archive, ({ at, code, inputTokens, outputTokens }) => {
    const stamp = Date.parse(at);
    // A free call is not counted. Its slot is freed, or is still used when the run ended first. So its line takes
    // the slot of its own time only, never the slot of another call.
    const free = costsNothing(code, { inputTokens, outputTokens });
    // New rows match exactly. Match each old row at most once, within the old worker run time.
    const index = unmatched.findIndex(slot => free ? slot === stamp : slot <= stamp && stamp - slot <= LEGACY_START_MS);
    const [matched] = index < 0 ? [] : unmatched.splice(index, 1);
    if (free) return;
    if (!countsToday(nowMs, stamp) && (matched === undefined || !countsToday(nowMs, matched))) return;
    calls += 1;
    tokens += inputTokens === null || outputTokens === null ? FULL_PACK_TOKEN_ESTIMATE : inputTokens + outputTokens;
  }, {
    // A good line of an earlier day shows that each damaged line before it is of an earlier day too.
    good: at => { if (dayOf(Date.parse(at)) < dayOf(nowMs)) damagedToday = 0; },
    // A file that was last changed on another day holds no line of today.
    damaged: changedMs => { if (countsToday(nowMs, changedMs)) damagedToday += 1; },
  });
  if (!scanned.ok) return scanned;
  // A damaged line and a used slot with no line can be the same call. Count the larger number, not the sum.
  const lost = Math.max(unmatched.filter(stamp => countsToday(nowMs, stamp)).length, damagedToday);
  calls += lost;
  tokens += lost * FULL_PACK_TOKEN_ESTIMATE;
  return ok(Object.freeze({ calls, tokens }));
}
