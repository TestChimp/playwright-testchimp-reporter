import type { CodeCoverageSession } from './session';

/** One slot per process, shared across module copies (the config's teardown may load its own copy of this file). */
const KEY = Symbol.for('testchimp.codeCoverage.activeSession');
const STARTING_KEY = Symbol.for('testchimp.codeCoverage.starting');

export function setActiveCodeCoverageSession(session: CodeCoverageSession | null): void {
  (globalThis as any)[KEY] = session;
}

/** The reporter's coverage start-up, which may still be running when a short suite reaches globalTeardown. */
export function setStartingCodeCoverage(starting: Promise<void> | null): void {
  (globalThis as any)[STARTING_KEY] = starting;
}

/** Reads the server collectors of the running batch now. A no-op when code coverage is off. Never throws. */
export async function collectServerCoverageNow(): Promise<void> {
  const starting = (globalThis as any)[STARTING_KEY] as Promise<void> | null | undefined;
  if (starting) await starting.catch(() => undefined);
  const session = (globalThis as any)[KEY] as CodeCoverageSession | null | undefined;
  if (!session) return;
  try {
    await session.collectServersNow();
  } catch {
    // finish() reports the problem
  }
}
