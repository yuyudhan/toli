// The redactor `bin/toli issue` runs over a title and body before anything leaves the machine: a public issue must
// carry no secrets, hosts, addresses, emails, paths or the names of the people, machines and projects toli knows
// here. Each finding becomes a placeholder (`<secret>`, `<url>`, `<email>`, `<path>`, `<ip>`, `<host>`, `<name>`).
// It errs toward removing too much: a report that lost a word is still readable, one that kept a name is not private.
// Paths inside toli's own code (src/, tests/, docs/, bin/, scripts/) are kept, relative to the checkout.
import { redact as maskSecrets, type Redactor } from "../jawans/redact.ts";
import { TOLI_GITHUB_REPO } from "../release/release.ts";

/**
 * What the redactor knows about this machine: names to remove, home directories, and toli's checkout; `mask` is the
 * secret masker to run first (default: the built-in jawan-output rules, src/jawans/redact.ts).
 */
export type RedactContext = { names: string[]; homes: string[]; toliRoot: string; mask?: Redactor };

export type Redacted = { text: string; count: number };

/** Every placeholder the redactor writes. */
const PLACEHOLDER = /<(?:secret|url|email|path|ip|host|name)>/g;

/** toli's public repository: its URLs say nothing about the reporter, so they stay. */
const TOLI_URL = new RegExp(`^https?://github\\.com/${escapeRegex(TOLI_GITHUB_REPO)}(?:[/?#]|$)`, "i");

/** The checkout's own code folders: a path into one is kept, relative to the checkout. */
const TOLI_CODE_DIRS = "(?:src|tests|docs|bin|scripts)/";

/** A path continues until whitespace, a quote, a bracket or a list separator. */
const PATH_REST = "[^\\s\"'`<>()\\[\\],;]*";

/** An absolute path of two segments or more; a leading word, dot, `~`, `/` or `:` means it is part of something else. */
const ABSOLUTE_PATH = /(?<![\w.~/:<>$@%+=-])(?:\/[\w.@%+=,-]+){2,}\/?/g;

/** The operating system's own folders: a path into one names nobody. */
const SYSTEM_PATH =
    /^\/(?:usr|bin|sbin|etc|dev|proc|sys|lib\w*|run|boot|nix|snap|tmp|var\/(?:log|tmp|run|folders|cache))(?:\/|$)/;

/** Last labels that make a dotted word a file name, never a host. */
const FILE_EXTENSIONS = new Set(
    (
        "ts tsx mts cts js jsx mjs cjs json jsonl md mdx txt log rs go py rb java kt swift c h cc cpp hpp cs sh bash " +
        "zsh fish ps1 toml yml yaml lock xml html htm css scss sql patch diff png jpg jpeg svg gif webp pdf zip tar gz " +
        "tgz xz env ini conf cfg plist csv tsv wasm sha256 service timer socket desktop pem pub"
    ).split(" "),
);

/** Last labels (as written, lower case) that make a dotted word a host. */
const HOST_SUFFIXES = new Set(
    (
        "com net org io dev app ai co in us uk de fr nl eu me cloud tech xyz info biz site online local localhost " +
        "internal intranet lan corp home arpa test example invalid systems network team services solutions group " +
        "ltd inc pro"
    ).split(" "),
);

/** First labels of a dotted word that is code (`os.path.join`, `config.machine.name`), never a host. */
const CODE_ROOTS = new Set(
    "os path fs process console config paths args options opts this self window document module exports util git bun node std sys env".split(
        " ",
    ),
);

/** Public hosts that identify nobody. */
const PUBLIC_HOSTS = new Set(["github.com", "gitlab.com", "bitbucket.org"]);

// The secret rules. The jawan-output redactor's (src/jawans/redact.ts: token shapes, key blocks, JWTs, credential
// fields, authorization headers, and on this machine config/redact.json and its secrets files) run first and are not
// repeated here. What follows is stricter, since an issue is public: it masks what they leave for readability.

/** What the jawan-output redactor writes for a value it masked. */
const MASK = /<redacted:[^>\s]*>/g;

/** Token shapes the jawan-output rules do not know. */
const EXTRA_TOKENS =
    /(?<![A-Za-z0-9])(?:sk-[\w-]{20,}|ya29\.[\w-]{20,}|dop_v1_[0-9a-f]{40,}|shpat_[0-9a-f]{20,}|AGE-SECRET-KEY-1[0-9A-Z]{50,})/g;

/**
 * An authorization header and its whole value, whatever its scheme (`Bearer`, `Digest username="..."`, `AWS4-HMAC-...`,
 * `ApiKey ...`): `quote` is the quote just before the name (`-H 'Authorization: ...'`), `separator` the `:`/`=` and
 * any quote closing the name, `value` the rest of the line.
 */
const AUTHORIZATION_HEADER = /(["']?)((?<![\w-])(?:proxy-)?authorization)(["']?[ \t]*[:=][ \t]*)([^\n]*)/gi;

/** A `.pgpass` line, `host:port:database:user:password` (never a MAC address): the user and password go. */
const PGPASS_LINE =
    /(?<![\w.*-])(?![0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){5}(?![\w:]))((?=[\w.*-]*[A-Za-z*])[\w.*-]+:(?:\d{1,5}|\*):[\w.*-]+:)[^\s:]+:\S+/g;

/** Invisible format characters (zero-width spaces and joiners, soft hyphens, word joiners, direction marks). */
const INVISIBLE = /\p{Cf}/gu;

/** Cyrillic and Greek letters that look like Latin ones, each followed by its Latin letter. */
const CONFUSABLE_PAIRS =
    "аaеeоoрpсcуyхxѕsіiјjԁdһhӏlԛqԝwАAВBЕEКKМMНHОOРPСCТTХXІIЈJЅSҮYαaοoνvιiκkρpτtυuχxΑAΒBΕEΖZΗHΙIΚKΜMΝNΟOΡPΤTΥYΧX";
const CONFUSABLES = new Map<string, string>(
    Array.from(CONFUSABLE_PAIRS.matchAll(/(.)(.)/gu), ([, look, latin]) => [look as string, latin as string]),
);

/**
 * The text the rules read: compatibility forms folded (full-width `ｐａｓｓｗｏｒｄ` is `password`), invisible characters
 * dropped, and in a word mixing Latin with Cyrillic or Greek letters the look-alikes made Latin, so no zero-width space
 * or homoglyph splits a secret, a key name or a name away from the rules. A word wholly in another script stays.
 */
function plain(text: string): string {
    return text
        .normalize("NFKC")
        .replace(INVISIBLE, "")
        .replace(/[\p{L}\p{N}_]+/gu, (word) =>
            /\p{Script=Latin}/u.test(word) && /[\p{Script=Cyrillic}\p{Script=Greek}]/u.test(word)
                ? word.replace(/[\p{Script=Cyrillic}\p{Script=Greek}]/gu, (letter) => CONFUSABLES.get(letter) ?? letter)
                : word,
        );
}

/**
 * An authorization header's value as `<secret>`, its quotes kept: a quoted value to its closing quote, else the line.
 * A `Bearer`, `Basic` or `Token` scheme word stays readable; any other scheme (`Digest`, `AWS4-HMAC-...`) goes too.
 */
function maskAuthorization(quote: string, name: string, separator: string, value: string): string {
    if (value.trim() === "") return `${quote}${name}${separator}${value}`;
    const opened = /^["']/.exec(value)?.[0] ?? "";
    const scheme = /^(?:Bearer|Basic|Token)[ \t]+/i.exec(value.slice(opened.length))?.[0] ?? "";
    const closer = opened || (quote !== "" && !separator.includes(quote) ? quote : "");
    const end = closer === "" ? -1 : value.indexOf(closer, opened.length);
    const rest = end < 0 ? "" : value.slice(end + opened.length);
    return `${quote}${name}${separator}${opened}${scheme}<secret>${opened}${rest}`;
}

/** Names that say a value is a credential. */
const CREDENTIAL =
    "(?:password|passwd|pwd|passphrase|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|auth(?:orization)?|credentials?|cookie|session(?:[_-]?(?:id|key|token))?|signature)";

/**
 * `name: value`, `name=value` and `"name": "value"` where the name says it holds a credential, an auth scheme word
 * (`Bearer`, ...) kept before the value. The scheme is matched in a lookahead and read back, so it never backtracks
 * into being part of the value.
 */
const KEY_VALUE = new RegExp(
    `(?<![\\w.-])([\\w.-]*?${CREDENTIAL}[\\w.-]*)(["']?\\s*[:=]\\s*)(?=((?:(?:Bearer|Basic|Token|Digest)\\s+)?))\\3("[^"\\n]*"|'[^'\\n]*'|(?!<)[^\\s"',;]+)`,
    "gi",
);

/** `--password hunter2`: a credential flag and the word after it. */
const CREDENTIAL_FLAG = new RegExp(`(--[\\w-]*${CREDENTIAL}[\\w-]*)(\\s+)(?![-<])\\S+`, "gi");

/** A hex run of 32 characters or more: a hash or a session id. A 40-character git commit id is kept. */
const LONG_HEX = /(?<![\w/+=-])(?:[0-9a-fA-F]{32,39}|[0-9a-fA-F]{41,})(?![\w/+=-])/g;

/** A long run of letters and digits mixing upper case, lower case and digits: generated, not written by a person. */
const MIXED_TOKEN = /(?<![\w/+=-])(?=[\w/+=-]*[a-z])(?=[\w/+=-]*[A-Z])(?=[\w/+=-]*\d)[\w/+=-]{32,}(?![\w/+=-])/g;

/**
 * `pass` as a whole key part (`DB_PASS`, `pass:`; never `bypass`, `compass`, `passed`) and its value: four characters
 * or more that are not a flag word, so a test log's `pass: 12` or `pass: ok` stays.
 */
const PASS_VALUE =
    /(?<![\w.-])([\w.-]*?(?<![A-Za-z])pass(?![A-Za-z])[\w.-]*)(["']?[ \t]*[:=][ \t]*)("[^"\n]{4,}"|'[^'\n]{4,}'|(?!<|(?:true|false|null|none|yes|no|ok)(?![\w-]))[^\s"',;]{4,})/gi;

/** `--db-pass hunter2`: the flag and the word after it. */
const PASS_FLAG = /(--[\w-]*(?<![A-Za-z])pass(?![A-Za-z])[\w-]*)([ \t]+)(?![-<])\S{4,}/gi;

/** `docker login -u me -p hunter2`: the password flag of a login command (within one line and 200 characters). */
const LOGIN_PASSWORD_FLAG = /\b(login\b[^\n;&|]{0,200}?[ \t](?:-p|--password)(?:[ \t]+|=))(?![-<])\S+/gi;

/** One `.netrc` line: pairs of `machine|login|password|account <value>`, or `default`. */
const NETRC_LINE = /^[ \t]*(?:(?:machine|login|password|account)[ \t]+\S+[ \t]*|default[ \t]*)+$/i;

/** An AWS account id in an ARN, and a bare one after the word `account` / `AccountId`. */
const ARN_ACCOUNT = /\b(arn:aws[\w-]*:[\w-]*:[\w-]*:)\d{12}(?=:)/g;
const ACCOUNT_ID = /\b(account(?:[ _-]?id)?["']?[ \t]*[:=]?[ \t]*["']?)\d{12}(?!\d)/gi;

/** A hardware serial number after the word `serial`, and a Windows network path (`\\server\share\dir`). */
const SERIAL = /\b(serial(?:[ _-]?(?:number|no\.?))?[ \t]*[:=#]?[ \t]*)(?=[A-Z0-9-]*\d)[A-Z0-9-]{6,}(?![\w-])/gi;
const UNC_PATH = /(?<![\w\\])\\\\[\w.-]+(?:\\[^\s\\"'`<>]+)+/g;

/** A name no one chose for toli: `<team>-<thing>-svc`, `-backend`, `-api`, `-worker`, ... (not a file name). */
const SERVICE_NAME =
    /(?<![\w./-])[a-z0-9]+(?:-[a-z0-9]+)+-(?:svc|service|services|backend|frontend|api|engine|worker|workers|app)(?![\w-]|\.[a-z])/g;

/**
 * A `.netrc` block: consecutive lines of `machine|login|password|account <value>` pairs that name a `machine` (or
 * `default`) and carry a login or password. Every value in it becomes `<secret>`.
 */
function maskNetrc(text: string): string {
    const lines = text.split("\n");
    let from = 0;
    const flush = (to: number): void => {
        const block = lines.slice(from, to).join(" ");
        if (to > from && /\b(?:machine|default)\b/i.test(block) && /\b(?:login|password)\b/i.test(block))
            for (let index = from; index < to; index += 1)
                lines[index] = (lines[index] as string).replace(
                    /\b(machine|login|password|account)([ \t]+)\S+/gi,
                    "$1$2<secret>",
                );
    };
    for (let index = 0; index < lines.length; index += 1) {
        if (NETRC_LINE.test(lines[index] as string)) continue;
        flush(index);
        from = index + 1;
    }
    flush(lines.length);
    return lines.join("\n");
}

function escapeRegex(text: string): string {
    return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** A dotted word as a host: a known suffix, or three lower-case labels or more; file names, code and public hosts stay. */
function isHost(word: string): boolean {
    const lower = word.toLowerCase();
    const labels = word.split(".");
    const last = labels[labels.length - 1] ?? "";
    if (FILE_EXTENSIONS.has(last.toLowerCase()) || PUBLIC_HOSTS.has(lower)) return false;
    if (last === last.toLowerCase() && HOST_SUFFIXES.has(last)) return true;
    return labels.length >= 3 && word === lower && !CODE_ROOTS.has(labels[0] ?? "");
}

/** An IPv6 candidate is an address when it compresses (`::`) or has 3+ colons and a hex letter (never a time). */
function isIpv6(word: string): boolean {
    return word.includes("::") || ((word.match(/:/g)?.length ?? 0) >= 3 && /[a-f]/i.test(word));
}

/**
 * Redact `text`: secrets, URLs (toli's own repository's stay), emails, paths, IP addresses, hosts and `context.names`
 * become placeholders. `count` is how many findings were replaced.
 */
export function redact(text: string, context: RedactContext): Redacted {
    let count = 0;
    let result = plain(text);
    const replace = (pattern: RegExp, replacement: (match: string, ...groups: string[]) => string): void => {
        result = result.replace(pattern, (match: string, ...groups: string[]) => {
            const replaced = replacement(match, ...groups);
            if (replaced !== match) count += 1;
            return replaced;
        });
    };
    // URLs and scp remotes go whole before the secret masker rewrites their password: its placeholder would end the
    // URL early and leave the host and path behind.
    replace(/(?<![a-z0-9+.-])[a-z][a-z0-9+.-]*:\/\/[^\s<>"'`)\]]+/gi, (url) => (TOLI_URL.test(url) ? url : "<url>"));
    replace(/(?<![\w.-])[\w.-]+@[\w.-]+:[\w.~/-]+/g, () => "<url>");
    // `host:/path` (an NFS mount, an rsync or scp target without a user); a one-letter "host" is a Windows drive.
    replace(/(?<![\w.@/-])[A-Za-z][\w.-]+:\/(?!\/)[\w.~/-]+/g, () => "<url>");
    result = (context.mask ?? maskSecrets)(result);
    replace(MASK, () => "<secret>");
    replace(AUTHORIZATION_HEADER, (_match, quote: string, name: string, separator: string, value: string) =>
        maskAuthorization(quote, name, separator, value),
    );
    // toli's own code paths, relative: they help the report and say nothing about the reporter.
    const root = context.toliRoot.replace(/\/+$/, "");
    if (root !== "")
        result = result.replace(
            new RegExp(`${escapeRegex(root)}/(${TOLI_CODE_DIRS}${PATH_REST})`, "g"),
            (_match, rest: string) => rest,
        );
    const before = result;
    result = maskNetrc(result);
    if (result !== before) count += 1;
    replace(PGPASS_LINE, (_match, head: string) => `${head}<secret>`);
    replace(LOGIN_PASSWORD_FLAG, (_match, head: string) => `${head}<secret>`);
    replace(ARN_ACCOUNT, (_match, head: string) => `${head}<secret>`);
    replace(ACCOUNT_ID, (_match, head: string) => `${head}<secret>`);
    replace(SERIAL, (_match, head: string) => `${head}<secret>`);
    replace(UNC_PATH, () => "<path>");
    replace(EXTRA_TOKENS, () => "<secret>");
    replace(/\b(Bearer)\s+(?!<)[A-Za-z0-9._~+/=-]{8,}/g, (_match, scheme: string) => `${scheme} <secret>`);
    replace(
        /\b(Basic)\s+(?!<)(?=[A-Za-z0-9._~+/=-]*[A-Z\d=+/])[A-Za-z0-9._~+/=-]{8,}/g,
        (_m, scheme: string) => `${scheme} <secret>`,
    );
    replace(
        KEY_VALUE,
        (_match, key: string, separator: string, scheme: string, value: string) =>
            `${key}${separator}${scheme}${/^["']/.test(value) ? `${value[0]}<secret>${value[0]}` : "<secret>"}`,
    );
    replace(CREDENTIAL_FLAG, (_match, flag: string, space: string) => `${flag}${space}<secret>`);
    replace(PASS_FLAG, (_match, flag: string, space: string) => `${flag}${space}<secret>`);
    replace(
        PASS_VALUE,
        (_match, key: string, separator: string, value: string) =>
            `${key}${separator}${/^["']/.test(value) ? `${value[0]}<secret>${value[0]}` : "<secret>"}`,
    );
    replace(LONG_HEX, () => "<secret>");
    replace(MIXED_TOKEN, () => "<secret>");
    replace(/(?<![\w.%+-])[\w.%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*/g, () => "<email>");
    for (const home of [...context.homes].sort((a, b) => b.length - a.length)) {
        const bare = home.replace(/\/+$/, "");
        if (bare === "") continue;
        replace(new RegExp(`${escapeRegex(bare)}(?![\\w.-])${PATH_REST}`, "g"), () => "<path>");
    }
    replace(
        new RegExp(`(?<![\\w.-])(?:(?:/home|/Users)/[^/\\s"'\`<>]+|/root(?![\\w.-]))${PATH_REST}`, "g"),
        () => "<path>",
    );
    replace(new RegExp(`(?<![\\w~])~(?:[A-Za-z][\\w.-]*)?/${PATH_REST}`, "g"), () => "<path>");
    replace(new RegExp(`(?<![\\w])\\$\\{?HOME\\}?/${PATH_REST}`, "g"), () => "<path>");
    // Windows: any path from a drive (`C:\Users\<user>\...`, `c:/users/...`, `D:\Projects\...`)
    replace(/(?<![\w:/\\])[A-Za-z]:[\\/][^\s"'`<>,;]*/g, () => "<path>");
    replace(ABSOLUTE_PATH, (path) => (SYSTEM_PATH.test(path) ? path : "<path>"));
    replace(/(?<![\w.])(?:\d{1,3}\.){3}\d{1,3}(?:\/\d{1,2})?(?::\d{1,5})?(?!\w|\.\d)/g, () => "<ip>");
    replace(/(?<![\w:])(?:[0-9A-Fa-f]{0,4}:){2,7}[0-9A-Fa-f]{0,4}(?![\w:])/g, (word) => (isIpv6(word) ? "<ip>" : word));
    replace(/(?<![\w.@/-])(?:[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\.)+[A-Za-z][A-Za-z0-9-]*(?![\w-]|\()/g, (word) =>
        isHost(word) ? "<host>" : word,
    );
    const names = [...new Set(context.names.map((name) => name.trim().toLowerCase()))]
        .filter((name) => name.length >= 2 && name !== "toli")
        .sort((a, b) => b.length - a.length);
    for (const name of names)
        replace(new RegExp(`(?<![\\p{L}\\p{N}<])${escapeRegex(name)}(?![\\p{L}\\p{N}>])`, "giu"), () => "<name>");
    replace(SERVICE_NAME, () => "<name>");
    return { text: result, count };
}

/** Whether redacted text still says something: at least two words of two letters or more outside the placeholders. */
export function hasSubstance(text: string): boolean {
    return (text.replace(PLACEHOLDER, " ").match(/\p{L}{2,}/gu) ?? []).length >= 2;
}
