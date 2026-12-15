import * as contract from '@internal/contract';
import type {
  Doctor, ForgetParticipant, HookHandler, Install, ProjectRef, PurgeParticipant, Result, Uninstall,
} from '@internal/contract';
import { expect, expectTypeOf, it } from 'vitest';

it('lets a consumer implement the participant slots with the public types', () => {
  expect(contract).toHaveProperty('ok');
  const forget: ForgetParticipant = {
    prepare: (_p, sessionIds) => contract.ok({ token: sessionIds.join(',') }),
    complete: (_p, _token, outcome) => outcome.ok ? contract.ok(undefined) : contract.err('LOCK_BUSY'),
    match: (_p, regex, deadlineMs) => contract.ok({
      hits: regex.test('fixture') ? [{ itemId: 'fixture' }] : [], complete: deadlineMs > 0,
    }),
  };
  const purge: PurgeParticipant = { purge: () => contract.ok(undefined) };
  expectTypeOf(forget.prepare).toEqualTypeOf<
    (p: ProjectRef, sessionIds: readonly string[]) => Result<{ token: string }>
  >();
  expectTypeOf(forget.complete).toEqualTypeOf<
    (p: ProjectRef, token: string, outcome: { ok: boolean }) => Result<void>
  >();
  expectTypeOf(forget.match).toEqualTypeOf<
    (p: ProjectRef, regex: RegExp, deadlineMs: number) => Result<{ hits: { itemId: string }[]; complete: boolean }>
  >();
  expectTypeOf(purge.purge).toEqualTypeOf<(p: ProjectRef) => Result<void>>();
});

it('lets a consumer implement lifecycle functions and return hook context', () => {
  expect(contract).toHaveProperty('parseHookPayload');
  const install: Install = () => contract.ok(undefined);
  const uninstall: Uninstall = () => contract.ok(undefined);
  const doctor: Doctor<{ valid: boolean }> = () => contract.ok({ valid: true });
  const hook: HookHandler = (_event, _payload, _p, timeBudgetMs) => timeBudgetMs > 0
    ? contract.ok({ additionalContext: 'fixture' })
    : contract.ok({});
  expectTypeOf(install).returns.toEqualTypeOf<Result<void>>();
  expectTypeOf(uninstall).returns.toEqualTypeOf<Result<void>>();
  // A doctor may load its code at the first call, so its result may be a Promise.
  expectTypeOf(doctor).returns.toEqualTypeOf<Result<{ valid: boolean }> | Promise<Result<{ valid: boolean }>>>();
  // A hook handler that waits on the disk answers with a Promise, so the budget timer can end it.
  expectTypeOf(hook).returns.toEqualTypeOf<
    Result<{ additionalContext?: string }> | Promise<Result<{ additionalContext?: string }>>
  >();
  expectTypeOf<{ root: string; projectId: ProjectRef['projectId'] }>().not.toExtend<ProjectRef>();
});
