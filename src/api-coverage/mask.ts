/**
 * Masks secrets in captured calls before anything is attached or uploaded. Names, their places and their JSON
 * types stay, so schema coverage does not change. Always on; nothing here logs a value.
 *
 * This runs in the test's own process: everything must stay linear in the size of the body.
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
  'lifetime', 'required', 'enabled', 'reset', 'consent', 'format', 'kind',
]);

/**
 * A word of a name (`confirmpassword`, `x-csrftoken`, `JSESSIONID`) is also secret when it ends with one of these.
 * The short secret words are not here, so that `spin` and `topt` stay.
 */
const WORD_ENDINGS = [
  'password', 'passwd', 'passcode', 'passphrase', 'token', 'secret', 'cookie', 'apikey', 'secretkey', 'privatekey',
  'accesskey', 'authorization', 'credential', 'signature', 'sessionid', 'sessid',
];

/** The word, or what it is the plural of, when that is in the set. */
const listed = (set: Set<string>, word: string): boolean => set.has(word) || (word.endsWith('s') && set.has(word.slice(0, -1)));

/** Splits at camelCase, and at anything that is not a letter (`_`, `-`, `.`, spaces, digits). */
function wordsOf(name: string): string[] {
  return name
    .replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2')
    .replace(/(\p{Lu})(?=\p{Lu}\p{Ll})/gu, '$1 ')
    .toLowerCase()
    .split(/[^\p{L}]+/u)
    .filter(Boolean);
}

function isBuiltInSecret(name: string): boolean {
  const words = wordsOf(name);
  const whole = words.join('');
  // The whole name run together is for names like `p_w_d`; `sid` counts only as the whole name.
  if (listed(SECRET_WORDS, whole) || whole === 'sid') return true;
  if (DESCRIBING.has(words[words.length - 1] ?? '')) return false;
  return words.some(
    (word, i) =>
      listed(SECRET_WORDS, word) ||
      listed(SECRET_PAIRS, `${word} ${words[i + 1]}`) ||
      WORD_ENDINGS.some((end) => word.endsWith(end) || word.endsWith(`${end}s`)),
  );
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

/** Longer values are not tested in full: one that starts like a secret is masked. */
const VALUE_MAX = 16_384;

/** A JWT (or the longer encrypted form), or a bearer credential. */
export function isSecretValue(value: string): boolean {
  if (value.length > VALUE_MAX) return /^\s{0,64}(bearer\s|eyJ)/i.test(value);
  return /^\s*bearer\s/i.test(value) || /^\s*eyJ[\w-]*\.[\w-]+\.[\w-]*(\.[\w-]*){0,2}\s*$/.test(value);
}

/** A JWT anywhere in a text. Each run is looked at once: one regex for the whole shape backtracks. */
function carriesJwt(text: string): boolean {
  return (text.match(/[\w.-]+/g) ?? []).some((run) => {
    const parts = run.split('.');
    return parts.some((part, i) => i + 2 < parts.length && parts[i + 1] !== '' && part.includes('eyJ'));
  });
}

/** For text we cannot take apart: whether it names a secret, or carries a JWT or bearer credential anywhere. */
export function mentionsSecret(text: string): boolean {
  const plain = text.replace(/\\u([0-9a-fA-F]{4})|%([0-9a-fA-F]{2})/g, (_m, u, p) => String.fromCharCode(parseInt(u ?? p, 16)));
  if (carriesJwt(plain) || /\bbearer\s+[\w.~+/=-]{4}/i.test(plain)) return true;
  const isSecret = secretNames();
  const word = /[A-Za-z][\w-]*/g;
  let previous = '';
  let previousEnd = -2;
  for (let m = word.exec(plain); m; m = word.exec(plain)) {
    const current = m[0];
    // Two words with one space between them, for names like "card number".
    const pair = m.index === previousEnd + 1 && plain[previousEnd] === ' ' ? `${previous} ${current}` : undefined;
    if (isSecret(current) || (pair && isSecret(pair))) return true;
    previous = current;
    previousEnd = word.lastIndex;
  }
  return false;
}

/** `isSecretName`, worked out once for each name in a body. */
function secretNames(): (name: string) => boolean {
  const extra = extraNames();
  const known = new Map<string, boolean>();
  return (name) => {
    let secret = known.get(name);
    if (secret === undefined) known.set(name, (secret = isSecretName(name, extra)));
    return secret;
  };
}

/**
 * Masks a parsed body, in place. When nothing is masked the text is kept as it was; otherwise the body is written
 * out again. Walks with its own stack, so that nesting cannot overflow here; a body too deep to write out throws,
 * and is left out.
 */
export function maskJson(text: string, parsed: unknown): string {
  const isSecret = secretNames();
  const root = [parsed];
  let masked = false;
  const stack: [Record<string, unknown>, boolean][] = [[root as unknown as Record<string, unknown>, false]];
  while (stack.length) {
    const [node, secret] = stack.pop()!;
    const named = !Array.isArray(node);
    for (const key of Object.keys(node)) {
      const under = secret || (named && isSecret(key));
      const value = node[key];
      if (value && typeof value === 'object') stack.push([value as Record<string, unknown>, under]);
      else {
        let mask = value;
        if (typeof value === 'string') mask = under || isSecretValue(value) ? MASK : value;
        else if (under && typeof value === 'number') mask = 0;
        if (mask !== value) {
          node[key] = mask;
          masked = true;
        }
      }
    }
  }
  return masked ? JSON.stringify(root[0]) : text;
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
