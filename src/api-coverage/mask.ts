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
  'privatekey', 'cardnumber', 'creditcard', 'creditcardnumber', 'cardno',
]);
/** or two words in a row are one of these, */
const SECRET_PAIRS = new Set([
  'api key', 'private key', 'access key', 'secret key', 'session id', 'card number', 'client secret', 'credit card', 'card no',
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
  'accesskey', 'authorization', 'credential', 'signature', 'sessionid', 'sessid', 'cardnumber', 'creditcard',
  'creditcardnumber', 'cardno',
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
  // The whole name run together is for names like `p_w_d` and `card_no`.
  if (listed(SECRET_WORDS, whole)) return true;
  if (DESCRIBING.has(words[words.length - 1] ?? '')) return false;
  return words.some(
    (word, i) =>
      // Not in the list: its plural, and its use as an ending, would take in too much.
      word === 'sid' ||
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

/** A value that starts as a bearer credential or a JWT, whole or cut, also URL encoded. */
export function isSecretValue(value: string): boolean {
  return /^(?:\s|%20|\+)*(?:[Bb][Ee][Aa][Rr][Ee][Rr](?:\s|%20|\+)|eyJ)/.test(value);
}

const lowerAscii = (text: string): string => text.replace(/[A-Z]/g, (c) => c.toLowerCase());

/** What may stand between `Bearer` and its token. */
const BEARER_GAP = [' ', '\t', '%20', '+'];
const TOKEN_CHAR = /[\w.~+/=%-]/;
const JWT_CHAR = /[\w.-]/;

/** Every secret word as it may be written before `=` or `:`. One that ends in another is found by that one. */
const ASSIGNED_WORDS = [
  ...SECRET_WORDS,
  ...WORD_ENDINGS,
  'sid',
  ...[...SECRET_PAIRS].flatMap((pair) => ['_', '-', ' ', ''].map((joint) => pair.replace(' ', joint))),
].filter((word, i, all) => all.indexOf(word) === i && !all.some((other) => other !== word && word.endsWith(other)));
/** What may stand between a secret word and its `=` or `:`, three at most. */
const BEFORE_ASSIGN = ['"', "'", ' ', '\t', '\\', '%22', '%27', '%20', '+'];
const ASSIGN = ['=', ':', '%3d', '%3a'];

/** A name is read this far back from its `=` or `:`. */
const NAME_MAX = 128;
const NAME_CHAR = /[\p{L}\d_.[\]-]/u;
/** `[` and `]`, URL encoded. */
const ENCODED_BRACKET = /^%5[bd]$/i;
const HOLDS_SECRET_WORD = new RegExp(ASSIGNED_WORDS.join('|'), 'i');
const SIGN = /[=:]|%3[da]/gi;

/** Where the name that ends at `end` starts. An escape such as `%3D` is not part of it. */
function nameStart(text: string, end: number): number {
  let start = end;
  while (start > 0 && end - start < NAME_MAX) {
    const escape = text[start - 3] === '%' ? text.slice(start - 3, start) : '';
    if (ENCODED_BRACKET.test(escape)) start -= 3;
    else if (NAME_CHAR.test(text[start - 1]!) && !/^%[\da-f]{2}$/i.test(escape)) start -= 1;
    else break;
  }
  return start;
}

/**
 * Whether the text gives a secret name a value: `password=x`, `"tokenValue": "x"`, also URL encoded. One pass over
 * the `=` and `:` signs; the whole name before each is judged by the name rule.
 */
function assignsSecret(text: string, isSecret: NameRule): boolean {
  if (!isSecret.holds.test(text)) return false;
  const lower = lowerAscii(text);
  SIGN.lastIndex = 0;
  for (let sign = SIGN.exec(text); sign; sign = SIGN.exec(text)) {
    let end = sign.index;
    for (let skipped = 0; skipped < 3; skipped += 1) {
      const gap = BEFORE_ASSIGN.find((unit) => lower.endsWith(unit, end));
      if (!gap) break;
      end -= gap.length;
    }
    const start = nameStart(text, end);
    let name = text.slice(start, end);
    // Also with the word before it, one space away, for names like "card number".
    const names = [name];
    if (text[start - 1] === ' ') names.push(`${text.slice(nameStart(text, start - 1), start - 1)} ${name}`);
    for (const each of names) {
      if (!isSecret.holds.test(each)) continue;
      name = each.replace(/%5b/gi, '[').replace(/%5d/gi, ']');
      // `Oldpwd=` in a connection string: `pwd` counts at the end of a word too.
      if (isSecret(name) || /pwds?$/i.test(name)) return true;
    }
  }
  return false;
}

function endOfRun(text: string, from: number, char: RegExp): number {
  let end = from;
  while (end < text.length && char.test(text[end]!)) end += 1;
  return end;
}

/** Replaces the ranges, given in order, with the mask. */
function maskRanges(text: string, ranges: [number, number][]): string {
  if (!ranges.length) return text;
  let out = '';
  let copied = 0;
  for (const [start, end] of ranges) {
    out += text.slice(copied, start) + MASK;
    copied = end;
  }
  return out + text.slice(copied);
}

function maskBearers(text: string): string {
  if (!/bearer/i.test(text)) return text;
  const lower = lowerAscii(text);
  const ranges: [number, number][] = [];
  for (let at = lower.indexOf('bearer'); at >= 0; ) {
    let start = at + 6;
    for (let gap; (gap = BEARER_GAP.find((unit) => text.startsWith(unit, start))); ) start += gap.length;
    const end = start > at + 6 ? endOfRun(text, start, TOKEN_CHAR) : start;
    if (end > start) ranges.push([start, end]);
    at = lower.indexOf('bearer', end);
  }
  return maskRanges(text, ranges);
}

/** Each run is looked at once: one regex for the whole shape of a JWT backtracks. */
function maskJwts(text: string): string {
  const ranges: [number, number][] = [];
  for (let at = text.indexOf('eyJ'); at >= 0; ) {
    const end = endOfRun(text, at, JWT_CHAR);
    const parts = text.slice(at, end).split('.');
    let offset = at;
    for (let i = 0; i + 2 < parts.length; i += 1) {
      const start = parts[i]!.indexOf('eyJ');
      if (start >= 0 && parts[i + 1] !== '') {
        ranges.push([offset + start, end]);
        break;
      }
      offset += parts[i]!.length + 1;
    }
    at = text.indexOf('eyJ', end);
  }
  return maskRanges(text, ranges);
}

/** `{"name": "Cookie", "value": "..."}`, as in header lists: a secret name under one of these covers those. */
const NAMING_KEYS = new Set(['name', 'key', 'field', 'param', 'parameter', 'header', 'label']);
const HELD_KEYS = new Set(['value', 'val', 'values', 'content', 'data', 'text']);

/** How deep JSON held in strings is walked. */
const NESTED_MAX = 3;

/**
 * A string value: JSON held in it is masked like a body; otherwise the whole value when it starts like a secret or
 * gives a secret word a value, and if not, the tokens inside it.
 */
function maskValue(value: string, isSecret: NameRule, depth = 0): string {
  if (isSecretValue(value)) return MASK;
  if (depth < NESTED_MAX && /^\s*[[{]/.test(value)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(value);
    } catch {
      parsed = undefined;
    }
    if (parsed !== undefined) return maskParsed(value, parsed, isSecret, depth + 1);
  }
  return assignsSecret(value, isSecret) ? MASK : maskJwts(maskBearers(value));
}

/** For text we cannot take apart: whether it names a secret, or carries a JWT or bearer credential anywhere. */
export function mentionsSecret(text: string): boolean {
  const plain = text.replace(/\\u([0-9a-fA-F]{4})|%([0-9a-fA-F]{2})/g, (_m, u, p) => String.fromCharCode(parseInt(u ?? p, 16)));
  const isSecret = secretNames();
  // Any `eyJ`: a token in a body we cannot take apart may be cut.
  if (plain.includes('eyJ') || /\bbearer[\s+]+[\w.~/=-]/i.test(plain) || assignsSecret(text, isSecret)) return true;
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

/** The name rule for one body; `holds` finds text that has any word or extra name the rule could mask. */
type NameRule = ((name: string) => boolean) & { holds: RegExp };

/** `isSecretName`, worked out once for each name in a body. */
function secretNames(): NameRule {
  const extra = extraNames();
  const known = new Map<string, boolean>();
  // An extra name is kept without `_`, `-` and spaces, so any of them may stand between its letters.
  const written = [...extra].map((name) => [...name].map((c) => c.replace(/[.*+?^${}()|[\]\\]/, '\\$&')).join('[_\\s-]?'));
  const rule = (name: string): boolean => {
    let secret = known.get(name);
    if (secret === undefined) known.set(name, (secret = isSecretName(name, extra)));
    return secret;
  };
  return Object.assign(rule, {
    holds: written.length ? new RegExp([HOLDS_SECRET_WORD.source, ...written].join('|'), 'i') : HOLDS_SECRET_WORD,
  });
}

/** How many `name: value` pairs the text of a valid JSON body has. More than were parsed: a name is repeated. */
function pairsIn(text: string): number {
  let pairs = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === ':') pairs += 1;
    else if (text[i] === '"') for (i += 1; i < text.length && text[i] !== '"'; i += 1) if (text[i] === '\\') i += 1;
  }
  return pairs;
}

/**
 * Masks a parsed body, in place. When nothing is masked and no name is repeated (parsing hides all but the last
 * value) the text is kept as it was; otherwise the body is written out again. Walks with its own stack, so that nesting cannot overflow here; a body too deep to write out throws,
 * and is left out.
 */
export function maskJson(text: string, parsed: unknown): string {
  return maskParsed(text, parsed, secretNames(), 0);
}

function maskParsed(text: string, parsed: unknown, isSecret: NameRule, depth: number): string {
  const root = [parsed];
  let masked = false;
  let pairs = 0;
  const stack: [Record<string, unknown>, boolean][] = [[root as unknown as Record<string, unknown>, false]];
  while (stack.length) {
    const [node, secret] = stack.pop()!;
    const named = !Array.isArray(node);
    const keys = Object.keys(node);
    if (named) pairs += keys.length;
    const namesSecret =
      named &&
      keys.some((key) => {
        const name = node[key];
        return typeof name === 'string' && NAMING_KEYS.has(key.toLowerCase()) && isSecret(name);
      });
    for (const key of keys) {
      const under = secret || (named && (isSecret(key) || (namesSecret && HELD_KEYS.has(key.toLowerCase()))));
      const value = node[key];
      if (value && typeof value === 'object') stack.push([value as Record<string, unknown>, under]);
      else {
        let mask = value;
        if (typeof value === 'string') mask = under ? MASK : maskValue(value, isSecret, depth);
        else if (under && typeof value === 'number') mask = 0;
        if (mask !== value) {
          node[key] = mask;
          masked = true;
        }
      }
    }
  }
  return masked || pairsIn(text) !== pairs ? JSON.stringify(root[0]) : text;
}

/** One named value from a form or a query string. */
export function maskField(name: string, value: string): string {
  const isSecret = secretNames();
  return isSecret(name) ? MASK : maskValue(value, isSecret);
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
