// A project's git URL as it may travel to another machine (`bin/toli delegate --project`, docs/sardars.md): never with
// a credential in it. Both sides apply it, so neither a token the delegator registered nor one an older delegator
// sent reaches a peer's records.

/**
 * An http(s) URL's `<user>[:<password>]@` part, where a clone URL can hold a token (`https://x-token-auth:<t>@host/`).
 * Up to the authority's last `@`, so a password with a stray `@` goes whole.
 */
const HTTP_USERINFO = /^(https?:\/\/)[^/]*@/i;
/** The `:<password>` of another scheme's `<user>:<password>@`: the user (`ssh://git@host/`) is the login and stays. */
const OTHER_PASSWORD = /^([a-z][a-z0-9+.-]*:\/\/[^/:@]*):[^/]*@/i;

/**
 * `url` without a credential: an http(s) URL loses its userinfo, another scheme's URL only its password. An ssh user
 * (`ssh://git@host/p.git`, scp-style `git@host:p.git`) is the login the clone needs and stays unchanged.
 */
export function withoutCredentials(url: string): string {
    return url.replace(HTTP_USERINFO, "$1").replace(OTHER_PASSWORD, "$1@");
}
