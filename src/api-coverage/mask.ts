/**
 * Masks secrets in captured calls before anything is attached or uploaded. Names, their places and their JSON
 * types stay, so schema coverage does not change. Always on; nothing here logs a value.
 */

const MASK = '***';

/** A name is masked when any of its words is one of these (the last line: two words written as one), */
const SECRET_WORDS = new Set([
  'password', 'passwd', 'pwd', 'passcode', 'passphrase', 'secret', 'token', 'otp', 'pin', 'cvv', 'cvc', 'cookie',
  'authorization', 'credential', 'credentials', 'signature', 'jwt',
  'apikey', 'sessionid', 'setcookie', 'accesstoken', 'refreshtoken', 'idtoken', 'authtoken', 'clientsecret',
  'privatekey', 'cardnumber',
]);
/** or two words in a row are one of these, */
const SECRET_PAIRS = new Set([
  'api key', 'private key', 'access key', 'secret key', 'session id', 'card number', 'client secret',
]);
/** unless its last word is one of these: such a name is about a secret and does not hold one. */
const DESCRIBING = new Set([
  'policy', 'rules', 'length', 'strength', 'hint', 'type', 'count', 'changed', 'at', 'expires', 'expiry', 'ttl',
  'lifetime', 'required', 'enabled', 'reset', 'consent', 'format', 'kind', 'url', 'endpoint',
]);

/** Splits at camelCase, and at anything that is not a letter (`_`, `-`, `.`, spaces, digits). */
function wordsOf(name: string): string[] {
  return name
    .replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2')
    .replace(/(\p{Lu}+)(\p{Lu}\p{Ll})/gu, '$1 $2')
    .toLowerCase()
    .split(/[^\p{L}]+/u)
    .filter(Boolean);
}

function isBuiltInSecret(name: string): boolean {
  const words = wordsOf(name);
  const whole = words.join('');
  // The whole name run together is for names like `p_w_d`; `sid` counts only as the whole name.
  if (SECRET_WORDS.has(whole) || whole === 'sid') return true;
  if (DESCRIBING.has(words[words.length - 1] ?? '')) return false;
  return words.some((word, i) => SECRET_WORDS.has(word) || SECRET_PAIRS.has(`${word} ${words[i + 1]}`));
}

const normalise = (name: string): string => name.toLowerCase().replace(/[_\-\s]/g, '');

/** The names in TESTCHIMP_API_COVERAGE_MASK_FIELDS (comma separated), compared without case, `_`, `-`, spaces. */
function extraNames(): Set<string> {
  return new Set((process.env.TESTCHIMP_API_COVERAGE_MASK_FIELDS || '').split(',').map(normalise).filter(Boolean));
}

/** Each `[...]` part of a name is a level of nesting, so a secret part covers what is under it, as in JSON. */
function isSecretName(name: string, extra: Set<string>): boolean {
  return (
    isBuiltInSecret(name) ||
    name.split(/[[\]]+/).some(isBuiltInSecret) ||
    extra.has(normalise(name)) ||
    name.split(/[[\].]+/).some((part) => extra.has(normalise(part)))
  );
}

/** A JWT (or the longer encrypted form), or a bearer credential. */
export function isSecretValue(value: string): boolean {
  return /^\s*bearer\s/i.test(value) || /^\s*eyJ[\w-]*\.[\w-]+\.[\w-]*(\.[\w-]*){0,2}\s*$/.test(value);
}

/** For text we cannot take apart: whether it names a secret, or carries a JWT or bearer credential anywhere. */
export function mentionsSecret(text: string): boolean {
  const plain = text.replace(/\\u([0-9a-fA-F]{4})|%([0-9a-fA-F]{2})/g, (_m, u, p) => String.fromCharCode(parseInt(u ?? p, 16)));
  if (/eyJ[\w-]*\.[\w-]+\./.test(plain) || /\bbearer\s+[\w.~+/=-]{4}/i.test(plain)) return true;
  const extra = extraNames();
  const word = /[A-Za-z][\w-]*/g;
  let previous = '';
  let previousEnd = -2;
  for (let m = word.exec(plain); m; m = word.exec(plain)) {
    const current = m[0];
    // Two words with one space between them, for names like "card number".
    const pair = m.index === previousEnd + 1 && plain[previousEnd] === ' ' ? `${previous} ${current}` : undefined;
    if (isSecretName(current, extra) || (pair && isSecretName(pair, extra))) return true;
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
  const extra = extraNames();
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
        top.next = top.secret || isSecretName(JSON.parse(t), extra);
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
  return isSecretName(name, extraNames()) || isSecretValue(value) ? MASK : value;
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
