/**
 * Masks secrets in captured calls before anything is attached or uploaded. Names, their places and their JSON
 * types stay, so schema coverage does not change. Always on; nothing here logs a value.
 */

const MASK = '***';

/** Compared without case, `_`, `-` and spaces, against the whole name and its `[...]` and `.` parts. */
const SECRET_NAMES = [
  'password', 'passwd', 'pwd', 'passcode', 'secret', 'clientsecret', 'token', 'accesstoken', 'refreshtoken',
  'idtoken', 'authtoken', 'apikey', 'privatekey', 'authorization', 'cookie', 'setcookie', 'sessionid', 'otp', 'pin',
  'cvv', 'cardnumber',
];

const normalise = (name: string): string => name.toLowerCase().replace(/[_\-\s]/g, '');

/** The built-in names and those in TESTCHIMP_API_COVERAGE_MASK_FIELDS (comma separated). */
function secretNames(): Set<string> {
  const extra = (process.env.TESTCHIMP_API_COVERAGE_MASK_FIELDS || '').split(',').map(normalise).filter(Boolean);
  return new Set([...SECRET_NAMES, ...extra]);
}

function isSecretName(name: string, names: Set<string>): boolean {
  return names.has(normalise(name)) || name.split(/[[\].]+/).some((part) => names.has(normalise(part)));
}

/** A JWT (or the longer encrypted form), or a bearer credential. */
export function isSecretValue(value: string): boolean {
  return /^\s*bearer\s/i.test(value) || /^\s*eyJ[\w-]*\.[\w-]+\.[\w-]*(\.[\w-]*){0,2}\s*$/.test(value);
}

/** For text we cannot take apart: whether it names a secret, or carries a JWT or bearer credential anywhere. */
export function mentionsSecret(text: string): boolean {
  const plain = text.replace(/\\u([0-9a-fA-F]{4})|%([0-9a-fA-F]{2})/g, (_m, u, p) => String.fromCharCode(parseInt(u ?? p, 16)));
  if (/eyJ[\w-]*\.[\w-]+\./.test(plain) || /\bbearer\s+[\w.~+/=-]{4}/i.test(plain)) return true;
  const names = secretNames();
  const word = /[A-Za-z][\w-]*/g;
  let previous = '';
  let previousEnd = -2;
  for (let m = word.exec(plain); m; m = word.exec(plain)) {
    const current = normalise(m[0]);
    // Two words with one space between them, for names like "card number".
    if (names.has(current) || (m.index === previousEnd + 1 && plain[previousEnd] === ' ' && names.has(previous + current))) {
      return true;
    }
    previous = current;
    previousEnd = word.lastIndex;
  }
  return false;
}

/**
 * Masks JSON that is known to parse. Only the masked values are rewritten, so the rest of the text (number
 * precision, spacing, repeated keys) is as it was.
 */
export function maskJson(text: string): string {
  const names = secretNames();
  const stack: { object: boolean; secret: boolean; next: boolean; expectKey: boolean }[] = [];
  const token = /"[^"\\]*(?:\\[\s\S][^"\\]*)*"|-?\d[\d.eE+-]*|[{}[\]:,]/g;
  const parts: string[] = [];
  let copied = 0;
  const secretHere = (): boolean => {
    const top = stack[stack.length - 1];
    return !!top && (top.object ? top.next : top.secret);
  };
  const replace = (start: number, end: number, value: string): void => {
    parts.push(text.slice(copied, start), value);
    copied = end;
  };
  for (let m = token.exec(text); m; m = token.exec(text)) {
    const t = m[0];
    const top = stack[stack.length - 1];
    if (t === '{' || t === '[') {
      const secret = secretHere();
      stack.push({ object: t === '{', secret, next: secret, expectKey: t === '{' });
    } else if (t === '}' || t === ']') {
      stack.pop();
    } else if (t === ',') {
      if (top?.object) top.expectKey = true;
    } else if (t[0] === '"') {
      if (top?.object && top.expectKey) {
        top.expectKey = false;
        top.next = top.secret || isSecretName(JSON.parse(t), names);
      } else if (secretHere() || isSecretValue(JSON.parse(t))) {
        replace(m.index, token.lastIndex, `"${MASK}"`);
      }
    } else if (t !== ':' && secretHere()) {
      replace(m.index, token.lastIndex, '0');
    }
  }
  return parts.join('') + text.slice(copied);
}

/** One named value from a form or a query string. */
export function maskField(name: string, value: string): string {
  return isSecretName(name, secretNames()) || isSecretValue(value) ? MASK : value;
}

export function maskQueryParams(params: Record<string, string> | undefined): Record<string, string> | undefined {
  if (!params) return undefined;
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(params)) {
    out[isSecretValue(name) ? MASK : name] = maskField(name, value);
  }
  return out;
}

/** Masks path segments that are themselves tokens, such as a reset link. */
export function maskPath(path: string): string {
  return path
    .split('/')
    .map((segment) => {
      try {
        return isSecretValue(decodeURIComponent(segment)) ? MASK : segment;
      } catch {
        return isSecretValue(segment) ? MASK : segment;
      }
    })
    .join('/');
}
