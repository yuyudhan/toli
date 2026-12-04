// A project's git URL as it may travel to another machine (`bin/toli delegate --project`, docs/sardars.md): never with
// a credential in it. Both sides apply it, so neither a token the delegator registered nor one an older delegator
// sent reaches a peer's records.

/** `<scheme>://` at the start of a URL. */
const SCHEME = /^([a-z][a-z0-9+.-]*:\/\/)/i;

/**
 * `url` without a credential: an http(s) URL loses its userinfo, another scheme's URL only its password. An ssh user
 * (`ssh://git@host/p.git`, scp-style `git@host:p.git`) is the login the clone needs and stays unchanged. A URL that
 * does not parse (a password holding `/`, a bad host) is cut textually up to its last `@`, so no password survives.
 */
export function withoutCredentials(url: string): string {
    const scheme = SCHEME.exec(url)?.[1];
    if (scheme === undefined) return withoutLooseCredentials(url);
    const http = /^https?:\/\/$/i.test(scheme);
    let at: number;
    if (URL.canParse(url)) {
        const parsed = new URL(url);
        if (parsed.password === "" && (!http || parsed.username === "")) return url;
        // The userinfo of a parsed URL ends at the last `@` of its authority (everything before the path).
        const slash = url.indexOf("/", scheme.length);
        at = url.lastIndexOf("@", slash === -1 ? url.length : slash);
    } else {
        at = url.lastIndexOf("@");
    }
    if (at < scheme.length) return url;
    const user = http ? "" : `${url.slice(scheme.length, at).split(":")[0]}@`;
    return `${scheme}${user}${url.slice(at + 1)}`;
}

/** A leading `scheme:` and slashes short of a proper `scheme://` (`https:/u:pw@h`). */
const LOOSE_PREFIX = /^(?:[a-z][a-z0-9+.-]*:(?=\/))?\/*/i;

/**
 * `url` with no `scheme://`: a `:`-holding userinfo before the last `@` (after any `scheme:` and slashes) is a
 * password and goes with its user. The scp form `user@host:path` (its `:` after the `@`) stays unchanged.
 */
function withoutLooseCredentials(url: string): string {
    const at = url.lastIndexOf("@");
    if (at === -1) return url;
    const prefix = LOOSE_PREFIX.exec(url)?.[0] ?? "";
    if (prefix.length > at || !url.slice(prefix.length, at).includes(":")) return url;
    return `${prefix}${url.slice(at + 1)}`;
}
