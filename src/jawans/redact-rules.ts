// The built-in secret-shaped patterns (src/jawans/redact.ts runs them). Each is named: the mask is `<redacted:name>`.
// Order matters only for naming: a value two rules could take is masked by the first, so specific token shapes come
// before the generic key/value rules. A rule never masks a placeholder (`${VAR}`, `<your key>`) or a short ordinary word.
import type { Rule } from "./redact.ts";

/** Field names whose value is a credential, matched as the end of a key (`db_password`, `X-Api-Key`, `refresh_token`). */
const KEY =
    "(?:passwords?|passwd|passphrase|secrets?|tokens?|api[_-]?keys?|access[_-]?keys?|private[_-]?keys?|credentials?|authorization|cookie)";
/** A quote closing a key, possibly escaped (`\"password\"` inside a JSON string, as a session log holds it). */
const KEY_END = String.raw`\\?["']?[ \t]*`;
const TOKEN_CHARS = "[A-Za-z0-9._~+/=-]";

const KEY_HINTS = [
    "password",
    "passwd",
    "passphrase",
    "secret",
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
/** An unquoted value is a secret when it holds a digit (random tokens do, identifiers rarely) or is long base64-ish. */
const bare = (value: string): boolean =>
    value.length >= 8 && !placeholder(value) && (/\d/.test(value) || (value.length >= 16 && /[+/=]/.test(value)));
const flagValue = (value: string): boolean => !placeholder(value) && (/\d/.test(value) || value.length >= 12);
const credential = (value: string): boolean => value.length >= 3 && !placeholder(value);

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
    {
        name: "url-credentials",
        hints: ["://"],
        keep: credential,
        pattern: /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@"'<>]+:(?<val>[^\s@/"'<>]+)(?=@)/dg,
    },
    {
        // `"password": "…"`, `password = '…'`: the quoted value, whatever it holds but a placeholder.
        name: "secret-field",
        hints: KEY_HINTS,
        keep: quoted,
        pattern: new RegExp(
            String.raw`${KEY}${KEY_END}[:=][ \t]*(?<q>["'])(?<val>(?:\\.|(?!\k<q>)[^\\\r\n])+)(?=\k<q>)`,
            "gid",
        ),
    },
    {
        // The same inside a JSON string (a session log): `\"password\": \"…\"`.
        name: "secret-field",
        hints: KEY_HINTS,
        keep: quoted,
        pattern: new RegExp(String.raw`${KEY}\\"[ \t]*:[ \t]*\\"(?<val>(?:(?!\\")[^\r\n])+)(?=\\")`, "gid"),
    },
    {
        // `SECRET_TOKEN=…`, `db_password: …`, `?access_token=…`: an unquoted value.
        name: "secret-field",
        hints: KEY_HINTS,
        keep: bare,
        pattern: new RegExp(String.raw`${KEY}${KEY_END}(?:=[ \t]*|:[ \t]+)(?<val>[A-Za-z0-9_+/=@%^~!#-]{8,})`, "gid"),
    },
    {
        name: "cli-secret-flag",
        hints: ["password", "secret", "token", "key"],
        keep: flagValue,
        pattern:
            /(?<![\w-])--?(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|client[_-]?secret|auth[_-]?token)(?:=|[ \t]+)(?<val>[^\s"'<>$|&;()\\-][^\s"'<>$|&;()\\]{5,})/dgi,
    },
];
