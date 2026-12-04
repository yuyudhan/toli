// Plain causes for a failed connection to a peer (T5042): the socket and TLS errors Bun reports ("socket disconnected
// before secure TLS connection was established", "unknown certificate verification error", a timeout) say nothing to
// the person reading them. `peer add`, `peer ping` and `peer list` show the cause and the next step instead, and the
// raw error only with --verbose.
export type CauseKind = "needs-pairing" | "certificate" | "old-version" | "port-blocked" | "asleep";

/** What went wrong, in words, and what to do about it. */
export type PlainCause = { kind: CauseKind; cause: string; next: string };

/**
 * Most telling first, as in src/peer/connectivity.ts: an answer from the host says more than a silence, so with
 * several addresses one refusing while stale ones time out reads as a blocked port, not a sleeping host.
 */
const PATTERNS: ReadonlyArray<[CauseKind, RegExp]> = [
    ["needs-pairing", /unknown peer key|is revoked here|introduced pin expired here/i],
    [
        "certificate",
        /certificate|CERT_|self[- ]signed|altnames|DEPTH_ZERO|UNABLE_TO_VERIFY|vouches for|not addressed to this machine/i,
    ],
    [
        "old-version",
        /disconnected before secure TLS|hello: no \w+|refused the request \(404\)|JSON Parse error|Unexpected token/i,
    ],
    ["port-blocked", /ECONNREFUSED|connection refused|ConnectionRefused|ECONNRESET|socket hang up|connection reset/i],
    [
        "asleep",
        /did not answer within|no TLS handshake within|timed? ?out|TimeoutError|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|EHOSTDOWN|no route to host|network is unreachable|ENOTFOUND|getaddrinfo|not tried, \d+ ms spent/i,
    ],
];

/**
 * The plain cause of `raw`, a connection failure to `name` (a peer's name, or the host `peer add` was given), or null
 * when the text matches none: an error toli itself worded is shown as it is.
 */
export function plainCause(raw: string, name: string): PlainCause | null {
    const kind = PATTERNS.find(([, pattern]) => pattern.test(raw))?.[0];
    switch (kind) {
        case undefined:
            return null;
        case "needs-pairing":
            return {
                kind,
                cause: `${name} does not know this machine's key (never paired, removed there, or an introduced pin that expired)`,
                next: `pair again: bin/toli peer add <its host>, and have its owner read you the code from bin/toli peer accept there`,
            };
        case "certificate":
            return {
                kind,
                cause: `${name} answered with a certificate or key that is not the one expected: it was reinstalled or rotated its key, or another program answers on that address`,
                next: `compare fingerprints with its owner (bin/toli peer status there); if it changed, bin/toli peer remove ${name} here and pair again`,
            };
        case "old-version":
            return {
                kind,
                cause: `${name}'s listener dropped the handshake or answered in a form this toli does not read: it most likely runs an older toli, or a listener left on old code`,
                next: "on that machine: bin/toli upgrade, then bin/toli doctor (it names a listener left on old code)",
            };
        case "port-blocked":
            return {
                kind,
                cause: `${name} is up, but nothing accepts on toli's port: its listener is off, or a firewall blocks the port`,
                next: "on that machine: bin/toli peer status (its listener line); bin/toli peer listen on if it is off, else open the port in its firewall",
            };
        case "asleep":
            return {
                kind,
                cause: `${name} did not answer: it is asleep, offline, or off the shared network (VPN)`,
                next: `wake it and check it is on the VPN (netbird status there), then bin/toli peer ping ${name}`,
            };
    }
}

/** `cause; next: step` and, with `verbose`, the raw error on a line of its own after `indent`. */
export function causeText(cause: PlainCause, raw: string, verbose: boolean, indent = ""): string {
    const text = `${cause.cause}; next: ${cause.next}`;
    return verbose ? `${text}\n${indent}raw: ${raw}` : text;
}
