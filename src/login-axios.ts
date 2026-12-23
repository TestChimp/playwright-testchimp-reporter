import type { AxiosInstance } from 'axios';
import type { LoginSession } from './testchimp-auth';

export type { LoginSession };

/** Adds a current login token to each request of this client. */
export function useLogin(client: AxiosInstance, login: LoginSession): void {
  client.interceptors.request.use(async (config) => {
    const base = config.baseURL ?? client.defaults.baseURL ?? '';
    const target = new URL(config.url ?? '', base.endsWith('/') ? base : `${base}/`);
    for (const [name, value] of Object.entries(await login.headers(target.href))) {
      config.headers.set(name, value);
    }
    return config;
  });
}
