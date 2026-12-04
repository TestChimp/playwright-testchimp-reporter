import { collectServerCoverageNow } from './code-coverage/active';

/**
 * Playwright `globalTeardown` for projects whose `webServer` starts the backend under test. Playwright stops the
 * web server before the reporter's `onEnd`, so server coverage has to be read here, while the server is still up:
 *
 *   globalTeardown: require.resolve('@testchimp/playwright/coverage-teardown')
 */
export default async function globalTeardown(): Promise<void> {
  await collectServerCoverageNow();
}
