import type { CodeCoverageSession } from './session';

/** One slot per process, shared across module copies (the config's teardown may load its own copy of this file). */
const KEY = Symbol.for('testchimp.codeCoverage.activeSession');

export function setActiveCodeCoverageSession(session: CodeCoverageSession | null): void {
  (globalThis as any)[KEY] = session;
}

/** Reads the server collectors of the running batch now. A no-op when code coverage is off. Never throws. */
export async function collectServerCoverageNow(): Promise<void> {
  const session = (globalThis as any)[KEY] as CodeCoverageSession | null | undefined;
  if (!session) return;
  try {
    await session.collectServersNow();
  } catch {
    // finish() reports the problem
  }
}
