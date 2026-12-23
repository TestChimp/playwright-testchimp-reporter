/**
 * Uses the developer's `testchimp login` for the project named in `.testchimp/project.json`.
 *
 * Reads and refreshes `~/.testchimp/auth.json` exactly as `@testchimp/cli` does (src/auth/tokenStore.ts and
 * session.ts there are canonical). This file is copied as-is into ai-wright: keep the copies identical.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const DEFAULT_BACKEND = 'https://featureservice.testchimp.io';
const KEYRING_SERVICE = 'testchimp-cli';
const REFRESH_MARGIN_MS = 60_000;
const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_MS = 45_000;

type LoginRecord = {
  clientId: string;
  tokenEndpoint: string;
  accessToken: string;
  expiresAtMs: number;
  refreshToken?: string;
  refreshTokenStore: 'keychain' | 'file';
  hosts: string[];
};

export type LoginSession = {
  projectId: string;
  backendUrl: string;
  ingressUrl?: string;
  /** Request headers for `targetUrl`, refreshing the token if needed. Refuses hosts not approved at login. */
  headers(targetUrl: string): Promise<Record<string, string>>;
};

type Env = Record<string, string | undefined>;

function testchimpHome(env: Env): string {
  return env.TESTCHIMP_HOME?.trim() || path.join(os.homedir(), '.testchimp');
}

function readLogins(home: string): Record<string, LoginRecord> {
  try {
    return JSON.parse(fs.readFileSync(path.join(home, 'auth.json'), 'utf8')).logins ?? {};
  } catch {
    return {};
  }
}

function writeLogins(home: string, logins: Record<string, LoginRecord>): void {
  const file = path.join(home, 'auth.json');
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify({ version: 1, logins }, null, 2)}\n`, { mode: 0o600 });
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= 20 || (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY')) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
}

/** Throws when the folder is not writable, so a refresh token is never spent if its replacement cannot be saved. */
async function withLock<T>(home: string, fn: () => Promise<T>): Promise<T> {
  const lock = path.join(home, 'auth.lock');
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      fs.closeSync(fs.openSync(lock, 'wx', 0o600));
      break;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const busy = code === 'EEXIST' || (process.platform === 'win32' && code === 'EPERM');
      if (!busy) throw new Error(`Cannot write ${home} (${code}); TestChimp cannot refresh your login from here`);
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) fs.unlinkSync(lock);
      } catch {
        /* released meanwhile */
      }
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${lock}`);
      await new Promise((done) => setTimeout(done, 50));
    }
  }
  try {
    return await fn();
  } finally {
    try {
      fs.unlinkSync(lock);
    } catch {
      /* already removed as stale */
    }
  }
}

function keychainEntry(origin: string): { getPassword(): string | null; setPassword(v: string): void } {
  const moduleName: string = '@napi-rs/keyring';
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { Entry } = require(moduleName);
  return new Entry(KEYRING_SERVICE, origin);
}

function loginRequired(origin: string): Error {
  return new Error(`Your TestChimp login for ${origin} has ended. Run: testchimp login --backend ${origin}`);
}

async function accessToken(home: string, origin: string): Promise<string> {
  const fresh = (r: LoginRecord) => r.expiresAtMs - Date.now() > REFRESH_MARGIN_MS;
  const current = readLogins(home)[origin];
  if (!current) throw loginRequired(origin);
  if (fresh(current)) return current.accessToken;

  return withLock(home, async () => {
    const logins = readLogins(home);
    const record = logins[origin];
    if (!record) throw loginRequired(origin);
    if (fresh(record)) return record.accessToken; // another process refreshed while we waited
    const inKeychain = record.refreshTokenStore === 'keychain';
    const refreshToken = inKeychain ? keychainEntry(origin).getPassword() : record.refreshToken;
    if (!refreshToken) throw loginRequired(origin);
    const res = await fetch(record.tokenEndpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        client_id: record.clientId,
      }).toString(),
    });
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      if (body.error === 'invalid_grant') {
        delete logins[origin];
        writeLogins(home, logins);
        throw loginRequired(origin);
      }
      throw new Error(`Refreshing your TestChimp login failed (${res.status})`);
    }
    if (typeof body.access_token !== 'string' || typeof body.refresh_token !== 'string') {
      throw new Error('Refreshing your TestChimp login returned an incomplete response');
    }
    const ttl = typeof body.expires_in === 'number' && body.expires_in > 0 ? body.expires_in : 900;
    const next: LoginRecord = { ...record, accessToken: body.access_token, expiresAtMs: Date.now() + ttl * 1000 };
    if (inKeychain) keychainEntry(origin).setPassword(body.refresh_token);
    else next.refreshToken = body.refresh_token;
    logins[origin] = next;
    writeLogins(home, logins);
    return next.accessToken;
  });
}

function findProject(startDir: string): { projectId: string; backendUrl?: string; ingressUrl?: string } | null {
  let dir = path.resolve(startDir);
  for (;;) {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(dir, '.testchimp', 'project.json'), 'utf8'));
      if (/^[A-Za-z0-9_-]{1,64}$/.test(String(raw?.projectId ?? ''))) return raw;
    } catch {
      /* absent or unreadable: keep walking */
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** Null unless there is a project.json at or above `cwd` and a login for its server. */
export function findLoginSession(cwd: string = process.cwd(), env: Env = process.env): LoginSession | null {
  const project = findProject(cwd);
  if (!project) return null;
  const backendUrl = (env.TESTCHIMP_BACKEND_URL?.trim() || project.backendUrl || DEFAULT_BACKEND).replace(/\/+$/, '');
  let origin: string;
  try {
    origin = new URL(backendUrl).origin;
  } catch {
    return null;
  }
  const home = testchimpHome(env);
  const record = readLogins(home)[origin];
  if (!record) return null;
  const approved = (url: string) => {
    try {
      return record.hosts.includes(new URL(url).origin);
    } catch {
      return false;
    }
  };
  return {
    projectId: project.projectId,
    backendUrl,
    ...(project.ingressUrl && approved(project.ingressUrl) ? { ingressUrl: project.ingressUrl } : {}),
    async headers(targetUrl: string) {
      if (!approved(targetUrl)) {
        throw new Error(`${targetUrl} is not approved for your TestChimp login (see testchimp login --ingress-url)`);
      }
      return {
        Authorization: `Bearer ${await accessToken(home, origin)}`,
        'TestChimp-Project-Id': project.projectId,
      };
    },
  };
}
