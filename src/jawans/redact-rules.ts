// The built-in secret-shaped patterns (src/jawans/redact.ts runs them). Each is named: the mask is `<redacted:name>`.
// Order matters only for naming: a value two rules could take is masked by the first, so specific token shapes come
// before the generic key/value rules. A rule never masks a placeholder (`${VAR}`, `<your key>`) or a short ordinary word.
import type { Rule } from "./redact.ts";

/**
 * Field names whose value is a credential, matched as the end of a key (`db_password`, `X-Api-Key`, `refresh_token`,
 * `secretKey`, `MYSQL_PWD`). `notCredential` drops what the name only looks like: `bypass`, and a `tokens` counter.
 */
const KEY =
    "(?:passwords?|passwd|passphrase|secrets?|secret[_-]?keys?|signing[_-]?keys?|tokens?|api[_-]?keys?|access[_-]?keys?|private[_-]?keys?|credentials?|authorization|cookie)";
/** `pass` and `pwd` read as prose too often (`this pass: …`) for a value without a digit; `notCredential` drops `bypass`. */
const WEAK_KEY = "(?:pass|pwd)";
/** An unquoted value of eight or more characters: `keep` decides from it and the text after it. */
const BARE_VALUE = "(?<val>[A-Za-z0-9_+/=@%^~!#$-]{8,})";
const FLAG = "(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|client[_-]?secret|auth[_-]?token)";
/** A secret flag as a whole word: the dashes follow the start or a character that is no part of a name. */
const FLAG_START = new RegExp(String.raw`(?:^|[^\w-])-{1,2}${FLAG}(?:=|[ \t]+)$`, "i");
const COUNTER = "(?:input|output|prompt|completion|reasoning|thinking|max|total|cache|read|creation|write|context)";
/** `bypass: …`, `compass = …`: `pass` or `pwd` closing a longer word. A camel-case `dbPass` is a key. */
const INSIDE_WORD = /[A-Za-z](?:pass|pwd)\W*[:=]\W*$/;
/** `input_tokens: 51335897`, `max_tokens: 128000`: a count of tokens, not a token. */
const COUNTER_KEY = new RegExp(`${COUNTER}[_-]?tokens\\W*[:=]\\W*$`, "i");
/** Declines a value from the text just before it (the key and its punctuation) when that key names no credential. */
const notCredential = (before: string): boolean => INSIDE_WORD.test(before) || COUNTER_KEY.test(before);
/** A quote closing a key, possibly escaped (`\"password\"` inside a JSON string, as a session log holds it). */
const KEY_END = String.raw`\\?["']?[ \t]*`;
const TOKEN_CHARS = "[A-Za-z0-9._~+/=-]";

const KEY_HINTS = [
    "password",
    "passwd",
    "passphrase",
    "secret",
    "signing",
    "token",
    "api_key",
    "api-key",
    "apikey",
    "access_key",
    "access-key",
    "accesskey",
    "private_key",
    "private-key",
    "privatekey",
    "credential",
    "authorization",
    "cookie",
];

const PLACEHOLDER =
    /^(?:[<$%{*]|(?:x+|\.+|-+|true|false|null|none|nil|undefined|string|number|boolean|object|required|optional|empty)$)/i;

/** A value that stands for a secret rather than being one. */
function placeholder(value: string): boolean {
    return PLACEHOLDER.test(value);
}

const quoted = (value: string): boolean => value.length >= 4 && !placeholder(value);
/** A code identifier (`getToken`, `API_KEY_NAME`, `my_secret_name`, `a-b-c`): a name, not a value. */
const IDENTIFIER =
    /^(?:[a-z]+(?:[A-Z][a-z]+)+|[A-Z][a-z]+(?:[A-Z][a-z]+)+|[a-z0-9]+(?:_[a-z0-9]+)+|[A-Z0-9]+(?:_[A-Z0-9]+)*|[A-Za-z]+(?:-[A-Za-z]+)+)$/;
/** What a log says about a credential without giving it (`token: expired`). */
const STATE_WORD =
    /^(?:expired|invalid|incorrect|mismatch|malformed|missing|redacted|hidden|masked|unknown|unset|changed|rotated|refreshed|encrypted|disabled|enabled|generated|provided|supplied|verified|accepted|rejected|required|confidential)$/i;
/** A path (`PWD=/home/ana/code`): a location, not a value. */
const PATH = /^(?:~|\.{1,2})?\/[\w./-]*$/;
/** A name that continues into code: `getToken(`, `list[0]`, `credentials.password`. */
const CODE_AFTER = /^(?:[([{]|\.\w)/;
/** The end of a field: the end of the line, or a comma, bracket, quote or comment after the value. */
const FIELD_END = /^[ \t]*(?:$|[\r\n,;})\]"'#\\])/;
const hasDigitOrBase64 = (value: string): boolean => /\d/.test(value) || (value.length >= 16 && /[+/=]/.test(value));
const flagValue = (value: string): boolean => !placeholder(value) && (/\d/.test(value) || value.length >= 12);
const credential = (value: string): boolean => value.length >= 3 && !placeholder(value);
/** A value with a digit or a symbol and no code-identifier shape, from six characters: for keys too common to mask a word. */
const credentialish = (value: string): boolean =>
    value.length >= 6 && !placeholder(value) && !IDENTIFIER.test(value) && /\d|[+/=@%^~!#]/.test(value);

/** A run of letters: not a code identifier, a status word or a path. */
const plainWord = (value: string): boolean => !PATH.test(value) && !IDENTIFIER.test(value) && !STATE_WORD.test(value);

/** An unquoted value of eight or more characters that does not start an expression, and holds a digit or is long base64. */
const unquotedWithDigit = (value: string, after: string): boolean =>
    value.length >= 8 && !placeholder(value) && !PATH.test(value) && !CODE_AFTER.test(after) && hasDigitOrBase64(value);

/**
 * The same, or a plain run of letters that ends the field (`password: hunterhunter`): a sentence (`holds a secret:
 * gitleaks over the index`) is not a field.
 */
const unquoted = (value: string, after: string): boolean =>
    unquotedWithDigit(value, after) ||
    (value.length >= 8 && !placeholder(value) && !CODE_AFTER.test(after) && FIELD_END.test(after) && plainWord(value));

/** The three shapes of `key … value`: quoted, quoted inside a JSON string (a session log), and unquoted. */
function fieldRules(
    key: string,
    hints: readonly string[],
    unquotedKeep: (value: string, after: string) => boolean,
): Rule[] {
    const common = { name: "secret-field", hints, skip: notCredential };
    return [
        {
            // `"password": "…"`, `password = '…'`: the quoted value, whatever it holds but a placeholder.
            ...common,
            keep: quoted,
            pattern: new RegExp(
                String.raw`${key}${KEY_END}[:=][ \t]*(?<q>["'])(?<val>(?:\\.|(?!\k<q>)[^\\\r\n])+)(?=\k<q>)`,
                "gid",
            ),
        },
        {
            // The same inside a JSON string (a session log): `\"password\": \"…\"`.
            ...common,
            keep: quoted,
            pattern: new RegExp(String.raw`${key}\\"[ \t]*:[ \t]*\\"(?<val>(?:(?!\\")[^\r\n])+)(?=\\")`, "gid"),
        },
        {
            // `SECRET_TOKEN=…`, `db_password: …`, `?access_token=…`: an unquoted value.
            ...common,
            keep: unquotedKeep,
            pattern: new RegExp(String.raw`${key}${KEY_END}(?:=[ \t]*|:[ \t]+)${BARE_VALUE}`, "gid"),
        },
    ];
}

/** A token whose shape alone gives it away. */
function shape(name: string, hints: string[], pattern: string): Rule {
    return { name, hints, pattern: new RegExp(String.raw`\b(?<val>${pattern})`, "gd") };
}

export const BUILTIN_RULES: readonly Rule[] = [
    {
        name: "private-key",
        hints: ["private key"],
        // From BEGIN through END; a block that never ends is masked to the end of the text.
        pattern:
            /(?<val>-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$))/dg,
    },
    {
        name: "authorization-header",
        hints: ["authorization"],
        pattern:
            /authorization\\?["']?[ \t]*[:=][ \t]*\\?["']?(?:bearer|basic|digest|token)[ \t]+(?<val>[A-Za-z0-9+/=._~-]{8,})/dgi,
    },
    {
        name: "bearer-token",
        hints: ["bearer"],
        pattern: new RegExp(String.raw`\b[Bb]earer[ \t]+(?<val>(?=${TOKEN_CHARS}*\d)${TOKEN_CHARS}{20,})`, "gd"),
    },
    {
        name: "cookie-header",
        hints: ["cookie"],
        pattern: /\bcookie\\?["']?[ \t]*[:=][ \t]*(?<val>[A-Za-z0-9_.-]+=[^\r\n"'\\]{4,})/dgi,
    },
    shape("aws-access-key-id", ["akia", "asia", "abia", "acca"], String.raw`(?:AKIA|ASIA|ABIA|ACCA)[A-Z2-7]{16}\b`),
    shape(
        "github-token",
        ["ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_"],
        String.raw`(?:gh[pousr]_[A-Za-z0-9]{36,255}|github_pat_[A-Za-z0-9_]{22,255})\b`,
    ),
    shape("gitlab-token", ["glpat-"], "glpat-[A-Za-z0-9_-]{20,}"),
    shape("slack-token", ["xox"], "xox[abprs]-[A-Za-z0-9-]{10,}"),
    shape("stripe-key", ["k_live_", "k_test_"], String.raw`[sr]k_(?:live|test)_[A-Za-z0-9]{16,}\b`),
    shape("google-api-key", ["aiza"], "AIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])"),
    shape("jwt", ["eyj"], String.raw`eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}`),
    shape("npm-token", ["npm_"], String.raw`npm_[A-Za-z0-9]{36}\b`),
    shape("atlassian-token", ["atatt", "atbb"], "AT(?:ATT|BB)[A-Za-z0-9_=-]{20,}"),
    shape("sendgrid-key", ["sg."], String.raw`SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}`),
    shape("huggingface-token", ["hf_"], String.raw`hf_[A-Za-z0-9]{34,}\b`),
    shape("llm-api-key", ["sk-"], String.raw`sk-(?:ant-|proj-)?(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{32,}`),
    shape("freshdesk-api-key", ["fwapi_"], String.raw`fwapi_[A-Za-z0-9]{16,64}_[0-9]{12,32}_[0-9a-fA-F]{6,16}\b`),
    {
        name: "url-credentials",
        hints: ["://"],
        keep: credential,
        pattern: /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@"'<>]+:(?<val>[^\s@/"'<>]+)(?=@)/dg,
    },
    ...fieldRules(KEY, KEY_HINTS, unquoted),
    ...fieldRules(WEAK_KEY, ["pass", "pwd"], unquotedWithDigit),
    {
        // `--password x`, `-token=x`; `skip` drops one that ends a longer flag (`--max-token`).
        name: "cli-secret-flag",
        hints: [
            "password",
            "passwd",
            "secret",
            "token",
            "api-key",
            "api_key",
            "apikey",
            "access-key",
            "access_key",
            "accesskey",
        ],
        keep: flagValue,
        skip: (before) => !FLAG_START.test(before),
        pattern: new RegExp(
            String.raw`-{1,2}${FLAG}(?:=|[ \t]+)(?<val>[^\s"'<>$|&;()\\-][^\s"'<>$|&;()\\]{5,})`,
            "gid",
        ),
    },
    {
        // `auth: …`, `"auth": "…"`: too common a word for any value, so only one that looks random. `oauth` is a
        // different word.
        name: "secret-field",
        hints: ["auth"],
        keep: (value, after) => credentialish(value) && !CODE_AFTER.test(after),
        skip: (before) => /[a-z]auth\W*[:=]\W*$/.test(before),
        pattern: new RegExp(String.raw`auth${KEY_END}[:=][ \t]*\\?["']?${BARE_VALUE}`, "gid"),
    },
    {
        name: "curl-user",
        hints: ["curl"],
        keep: credential,
        // The user never starts a mask (`-u <redacted:freshdesk-api-key>:X`), so masking twice changes nothing.
        pattern: /\bcurl\b[^\n|;&]*?[ \t](?:-u|--user|--proxy-user)(?:[ \t]+|=)["']?[^\s:"'<]+:(?<val>[^\s"']+)/dg,
    },
    {
        // Freshdesk's classic key is the curl user, with `X` as the password: `curl -u <key>:X`.
        name: "freshdesk-api-key",
        hints: ["curl"],
        keep: credentialish,
        pattern: /\bcurl\b[^\n|;&]*?[ \t](?:-u|--user)(?:[ \t]+|=)["']?(?<val>[A-Za-z0-9]{16,40}):X(?![^\s"'])/dg,
    },
    {
        // `security add-generic-password … -w SECRET`: the macOS keychain password given on the command line.
        name: "keychain-password",
        hints: ["add-generic-password", "add-internet-password"],
        keep: credential,
        pattern:
            /\bsecurity[ \t]+add-(?:generic|internet)-password\b[^\n|;&]*?[ \t]-w[ \t]+["']?(?<val>[^\s"'-][^\s"']*)/dg,
    },
    {
        // `mysql -pSECRET` (no space: with one, mysql asks for the password); `-P` is the port.
        name: "mysql-password",
        hints: ["mysql"],
        keep: credential,
        pattern: /\bmysql(?:dump|admin|import)?\b[^\n|;&]*?[ \t]-p(?<val>[^\s"'<>$|&;-][^\s"'<>$|&;]{2,})/dg,
    },
    {
        name: "docker-login",
        hints: ["login"],
        keep: credential,
        pattern: /\b(?:docker|podman)[ \t]+login\b[^\n|;&]*?[ \t](?:-p|--password)(?:[ \t]+|=)["']?(?<val>[^\s"']+)/dg,
    },
    {
        // `echo SECRET | docker login --password-stdin`
        name: "docker-login",
        hints: ["--password-stdin"],
        keep: credential,
        pattern:
            /\b(?:echo|printf)(?:[ \t]+-n)?[ \t]+["']?(?<val>[^\s"'|]+)["']?[ \t]*\|[ \t]*(?:docker|podman)[ \t]+login\b(?=[^\n]*--password-stdin)/dg,
    },
    {
        // A `.netrc` password: after `login <user>` on one line, or on a line of its own.
        name: "netrc-password",
        hints: ["password"],
        keep: credentialish,
        pattern: /(?:\blogin[ \t]+\S+[ \t]+password[ \t]+|^[ \t]*password[ \t]+)(?<val>[^\s"']+)[ \t]*$/dgim,
    },
    {
        name: "slack-webhook",
        hints: ["hooks.slack.com"],
        pattern: /hooks\.slack\.com\/(?:services|workflows|triggers)\/(?<val>[A-Za-z0-9/_-]{16,})/dgi,
    },
    {
        name: "discord-webhook",
        hints: ["webhooks"],
        pattern: /discord(?:app)?\.com\/api\/webhooks\/\d+\/(?<val>[A-Za-z0-9_-]{20,})/dgi,
    },
    {
        // Azure storage and service bus connection strings, and the `sig=` of a SAS URL.
        name: "azure-key",
        hints: ["accountkey=", "sharedaccesskey=", "sig="],
        pattern: /(?:\b(?:AccountKey|SharedAccessKey)=|[?&;]sig=)(?<val>[A-Za-z0-9%+/=]{20,})/dg,
    },
];
