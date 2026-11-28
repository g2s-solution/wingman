export const FAILURE_REASONS = [
  'quota',
  'rate_limit',
  'auth',
  'timeout',
  'spawn',
  'other',
] as const;
export type FailureReason = (typeof FAILURE_REASONS)[number];

const AUTH_ERROR =
  /not logged in|please run \/?login|login required|authentication|unauthori[sz]ed|invalid (?:api[ _-]?)?key|\b401\b|credentials|token (?:has )?expired|oauth/i;
const QUOTA_ERROR =
  /exhausted their quota|(?:daily|weekly|monthly|usage) quota|quota (?:exceeded|exhausted|reached)|out of credits|credit balance/i;
const RATE_LIMIT_ERROR =
  /\(429\)|api error:?\s*429|status(?: code)?:?\s*429|\brate[ _-]?limit(?:ed)?\b|too many requests/i;

/** An API error is one short line; a long report that merely mentions a limit is the task's own text. */
const LIMIT_TEXT_CHARS = 1000;

/**
 * Why a run failed, from its final error text. Quota and rate-limit texts are read from the head only
 * (the provider's own error is short); auth is read from the whole text. Wingman's own marker texts
 * decide `timeout` and `spawn`. Never returns the text itself.
 */
export function classifyFailure(text: string): FailureReason {
  if (/agent exceeded the time limit/i.test(text)) return 'timeout';
  if (/could not start:/i.test(text)) return 'spawn';
  const head = text.slice(0, LIMIT_TEXT_CHARS);
  if (QUOTA_ERROR.test(head)) return 'quota';
  if (RATE_LIMIT_ERROR.test(head)) return 'rate_limit';
  if (AUTH_ERROR.test(text)) return 'auth';
  return 'other';
}

export function isLimitReason(reason: FailureReason | undefined): boolean {
  return reason === 'quota' || reason === 'rate_limit';
}

const UNIT_MS: Record<string, number> = {
  d: 86_400_000,
  h: 3_600_000,
  m: 60_000,
  s: 1000,
};
const DURATION_PART =
  '(\\d+(?:\\.\\d+)?)\\s*(days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\\b';
const DURATION_RUN = `(?:${DURATION_PART}[\\s,]*(?:and\\s+)?)+`;
const AFTER_KEYWORD = new RegExp(
  `(?:resets?|retry|try again)(?:\\s+(?:again|will happen))?\\s+(?:after|in)\\s+(${DURATION_RUN})`,
  'i',
);
const AFTER_IN = new RegExp(`\\bin\\s+(${DURATION_RUN})`, 'i');

function sumDuration(run: string): number {
  let total = 0;
  for (const m of run.matchAll(new RegExp(DURATION_PART, 'gi'))) {
    total += Number(m[1]) * UNIT_MS[m[2]!.charAt(0).toLowerCase()]!;
  }
  return total;
}

/** "reset after 23h 45m 11s", "resets in 30m", "try again in 2 hours": the wait in milliseconds, or undefined. */
export function parseResetDuration(text: string): number | undefined {
  const run = AFTER_KEYWORD.exec(text)?.[1] ?? AFTER_IN.exec(text)?.[1];
  if (run === undefined) return undefined;
  const ms = Math.round(sumDuration(run));
  return ms > 0 ? ms : undefined;
}

export const DEFAULT_LIMIT_MS = 60 * 60 * 1000;
const LIMIT_MARGIN_MS = 60 * 1000;
/** A provider that quotes a longer wait (a weekly limit) is still retried after a day. */
export const MAX_LIMIT_MS = 24 * 60 * 60 * 1000 + LIMIT_MARGIN_MS;

/** How long to keep an account out after a limit error: the quoted wait plus a minute, one hour when none is quoted, never over a day. */
export function limitDurationMs(text: string): number {
  const parsed = parseResetDuration(text);
  const ms = parsed === undefined ? DEFAULT_LIMIT_MS : parsed + LIMIT_MARGIN_MS;
  return Math.min(ms, MAX_LIMIT_MS);
}
