/**
 * User-written regular expressions are untrusted: a pattern like (a+)+$ can run for years.
 * Everything here runs inside a vm context with a time limit, which V8 can interrupt.
 */
import { Script, createContext, runInNewContext } from 'node:vm';

// Runs of every length up to 32: a pattern such as (.*a){20} is only slow on texts that just miss a match (19 times "a").
const RUNS = Array.from({ length: 32 }, (_, i) => 'a'.repeat(i + 1) + '!');
const PROBES = [...RUNS, 'ab'.repeat(20) + '!', ' '.repeat(32) + '!', '1'.repeat(32) + 'x'];
const problems = new Map<string, string | null>();

/** Explains why a pattern cannot be used, or returns null. Used when config is saved or loaded. */
export function regexProblem(pattern: string): string | null {
  const known = problems.get(pattern);
  if (known !== undefined) return known;

  let problem: string | null = null;
  try {
    new RegExp(pattern, 'i');
    try {
      runInNewContext('const re = new RegExp(p, "i"); for (const s of probes) re.test(s)', { p: pattern, probes: PROBES }, { timeout: 50 });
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

// Only the pattern and the texts are untrusted, never the script, so one context can serve every call.
// Creating a context per rule cost more than the matching itself.
const sandbox = createContext({ p: '', texts: [] as string[] });
const matchScript = new Script('(() => { const re = new RegExp(p, "i"); return texts.map((s) => re.test(s)); })()');

/** Tests every text against the pattern (case-insensitive). Returns null if it ran out of time. */
export function matchAll(pattern: string, texts: string[], timeoutMs = 100): boolean[] | null {
  try {
    Object.assign(sandbox, { p: pattern, texts });
    return Array.from(matchScript.runInContext(sandbox, { timeout: timeoutMs }) as boolean[]);
  } catch {
    return null;
  } finally {
    Object.assign(sandbox, { p: '', texts: [] });
  }
}
