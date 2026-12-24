import { err, ok } from '@internal/contract';
import type { Result } from '@internal/contract';

const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

declare const modelId: unique symbol;
export type CuratorModel = string & { readonly [modelId]: true };

export function parseCuratorModel(input: unknown): Result<CuratorModel> {
  return typeof input === 'string' && MODEL_ID.test(input) ? ok(input as CuratorModel) : err('BAD_INPUT');
}
