/**
 * User-written regular expressions are untrusted: a pattern like (a+)+$ can run for years.
 * Everything here runs inside a vm context with a time limit, which V8 can interrupt.
 */
import { runInNewContext } from 'node:vm';

const PROBES = ['a'.repeat(32) + '!', 'ab'.repeat(20) + '!', ' '.repeat(32) + '!', '1'.repeat(32) + 'x'];
const problems = new Map<string, string | null>();

/** Explains why a pattern cannot be used, or returns null. Used when config is saved or loaded. */
export function regexProblem(pattern: string): string | null {
  const known = problems.get(pattern);
  if (known !== undefined) return known;

  let problem: string | null = null;
  try {
    new RegExp(pattern, 'i');
    try {
      runInNewContext('probes.some((s) => new RegExp(p, "i").test(s))', { p: pattern, probes: PROBES }, { timeout: 50 });
    } catch {
      problem = 'regular expression is too slow (avoid nested repetition such as (a+)+)';
    }
  } catch (error) {
    problem = `invalid regular expression: ${(error as Error).message.replace(/^Invalid regular expression: /, '')}`;
  }
  if (problems.size > 500) problems.clear();
  problems.set(pattern, problem);
  return problem;
}

/** Tests every text against the pattern (case-insensitive). Returns null if it ran out of time. */
export function matchAll(pattern: string, texts: string[], timeoutMs = 100): boolean[] | null {
  try {
    const result = runInNewContext('const re = new RegExp(p, "i"); texts.map((s) => re.test(s))', { p: pattern, texts }, { timeout: timeoutMs });
    return Array.from(result as boolean[]);
  } catch {
    return null;
  }
}
