/**
 * What we log about a failed request: the HTTP status (or network error code) and the message.
 * Do not pass the error object to the console; it carries the whole request.
 */
export function describeRequestError(err: unknown): string {
  const e = err as { message?: unknown; code?: unknown; response?: { status?: number } } | null | undefined;
  const status = e?.response?.status;
  const code = typeof e?.code === 'string' ? e.code : '';
  const message = typeof e?.message === 'string' ? e.message : typeof err === 'string' ? err : '';
  if (status) return `HTTP ${status}: ${message}`;
  if (code && !message.includes(code)) return message ? `${code}: ${message}` : code;
  return message || 'unknown error';
}
