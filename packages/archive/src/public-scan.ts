import { ok } from '@internal/contract';
import type { Result } from '@internal/contract';
import { scanSecrets as scanSpans } from './redact/scan.js';

// The public secret scan (contract section 7). It lives apart from the package index and the guards, so that the
// redaction rules stay out of a bundle that does not call it, such as the hook path.

export function scanSecrets(text: string): Result<{ hits: { ruleId: string; start: number; end: number }[] }> {
  const result = scanSpans(text);
  return result.ok ? ok({ hits: [...result.value] }) : result;
}
