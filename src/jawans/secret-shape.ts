// Whether a value read from a secrets file or a `.env` looks like a secret, so that it may become an exact-value rule
// (`file-value`, `env-value`: src/jawans/redact-config.ts). A secrets file also holds role names, emails, hosts and
// staging URLs; those appear thousands of times in ordinary logs and must stay readable. The predicate is deterministic
// and needs only the value:
//   - at least 12 characters, one line, not a placeholder (`${X}`, `<key>`) or a boolean;
//   - not an email, a path, a host name, a UUID, an ISO date or time, or a URL without credentials (a URL with
//     `user:password@` is kept);
//   - not made only of ordinary words (`staging-readonly-role`, `my.service.account`, `readOnlyRoleName`);
//   - and either mixed character classes (at least three of lower case, upper case, digit, other symbol) or, for two
//     classes, at least 20 characters of high entropy (a hex or base64 token).
const MIN_LENGTH = 12;
const MAX_LENGTH = 4096;
const WIDE_LENGTH = 20;
/** Shannon entropy, in bits per character, from which a two-class value counts as random. */
const MIN_ENTROPY = 3.5;
const MIN_CLASSES = 3;

const PLACEHOLDER = /^(?:[<$%{*]|(?:true|false|null|none|nil|undefined|localhost)$)/i;
const EMAIL = /^[^\s@:/]+@[^\s@:/]+\.[A-Za-z]{2,}$/;
const URL_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;
const URL_CREDENTIALS = /^[a-z][a-z0-9+.-]*:\/\/[^\s/@:]+:[^\s/@]+@/i;
const PATH = /^(?:~|\.{1,2})?\/[\w@%+=:.,/-]+$/;
const HOST = /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$/;
/** A UUID, or an ISO 8601 date or timestamp: an id or a time (`token_expires_utc`), not a secret. */
const IDENTIFIER_VALUE =
    /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?)$/i;
const SEPARATORS = /[-_. :/]+/;
/** One ordinary segment: a word, a Capitalised word, an acronym, or a short number. */
const WORD = /^(?:[A-Za-z]?[a-z]+|[A-Z]+|\d{1,6})$/;
/** A camelCase identifier whose humps are words: `readOnlyRoleName`. */
const CAMEL = /^[a-z]+(?:[A-Z][a-z]{2,})+$/;

function entropy(value: string): number {
    const counts = new Map<string, number>();
    for (const char of value) counts.set(char, (counts.get(char) ?? 0) + 1);
    let bits = 0;
    for (const count of counts.values()) {
        const share = count / value.length;
        bits -= share * Math.log2(share);
    }
    return bits;
}

function characterClasses(value: string): number {
    return (
        Number(/[a-z]/.test(value)) +
        Number(/[A-Z]/.test(value)) +
        Number(/\d/.test(value)) +
        Number(/[^A-Za-z0-9\-_. ]/.test(value))
    );
}

/** Whether `value` is a plain name or identifier (role, service, host label) rather than a random string. */
function ordinary(value: string): boolean {
    return CAMEL.test(value) || value.split(SEPARATORS).every((part) => part === "" || WORD.test(part));
}

export function looksLikeSecret(value: string): boolean {
    if (value.length < MIN_LENGTH || value.length > MAX_LENGTH || /[\r\n]/.test(value)) return false;
    if (PLACEHOLDER.test(value) || EMAIL.test(value) || PATH.test(value) || IDENTIFIER_VALUE.test(value)) return false;
    if (URL_SCHEME.test(value)) return URL_CREDENTIALS.test(value);
    if (HOST.test(value) || ordinary(value)) return false;
    const classes = characterClasses(value);
    return classes >= MIN_CLASSES || (classes === 2 && value.length >= WIDE_LENGTH && entropy(value) >= MIN_ENTROPY);
}
