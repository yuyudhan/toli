// What `bin/toli issue` redacts besides patterns (src/forge/issue-redact.ts): the names, home directories and checkout
// of this machine: its OS user and host, toli's machine and fleet (and the projects the fleet last reported), its peers
// and their people, the persona, git's identity and every registered project with the owner and host its repository
// lives under; and the machine's own secret masker (src/jawans/redact-config.ts: the built-in rules,
// config/redact.json and the values in its secrets files). A source that cannot be read fails the report instead of
// thinking the names unknown: an issue is public. Words toli itself uses (a command, a subcommand) are never names.
import { readFileSync } from "node:fs";
import { homedir, hostname, userInfo } from "node:os";
import { join } from "node:path";
import { loadFleet, machineSettings } from "../core/config.ts";
import { git } from "../core/git.ts";
import { paths } from "../core/paths.ts";
import { userNames } from "../core/persona.ts";
import { isJsonObject, readJson, warn } from "../core/util.ts";
import type { Redactor } from "../jawans/redact.ts";
import { loadRedactor } from "../jawans/redact-config.ts";
import { loadPeers } from "../peer/store.ts";
import { loadProjects } from "../projects/projects.ts";
import { TOLI_GITHUB_REPO } from "../release/release.ts";
import type { RedactContext } from "./issue-redact.ts";

/** Words that name nothing private even when they are somebody's user or host name. */
const GENERIC = new Set(["root", "localhost", "local", "home", "user", "users", "admin", "unknown"]);

/** Words of a device's name that say what it is, not whose it is: `macOS-Ana-MacBook-Pro`. */
const DEVICE_WORDS = new Set(
    "mac macos macbook mbp mba pro air book imac mini laptop desktop pc server host node box machine ubuntu debian linux windows win lan vm dev prod staging test".split(
        " ",
    ),
);

/** Public mail providers: their name says nothing about the owner of an address. */
const MAIL_PROVIDERS = new Set(
    "gmail googlemail yahoo outlook hotmail live msn icloud me mac aol proton protonmail pm gmx fastmail hey zoho yandex mail qq".split(
        " ",
    ),
);

/** Labels of a host name that say what a forge is, and path words of forge URLs: not the owner's name. */
const FORGE_WORDS = new Set(
    "github gitlab bitbucket git www scm svn hg code src ci build vpn corp int internal intranet".split(" "),
);
const URL_PATH_WORDS = new Set("scm git projects repos tree src browse orgs _git r p".split(" "));

/** Second-level labels under a country code (`example.co.uk`). */
const SECOND_LEVEL = new Set(["co", "com", "org", "net", "gov", "ac", "edu"]);

let toliSynopsisWords: Set<string> | undefined;

/**
 * The words docs/cli.md's command synopsis uses (its indented lines): toli's commands, subcommands and flags. Read from
 * the checkout this code runs from; when it cannot be read, nothing is allowed (a name wipes more, never less).
 */
function toliWords(): Set<string> {
    if (toliSynopsisWords !== undefined) return toliSynopsisWords;
    const words = new Set<string>();
    try {
        for (const line of readFileSync(join(import.meta.dir, "..", "..", "docs", "cli.md"), "utf8").split("\n"))
            if (/^ {4}[a-z]/.test(line))
                // commands and subcommands, not the flags, `<placeholders>` and quoted words around them
                for (const word of line.replace(/--?[\w-]+|<[^>]*>|"[^"]*"/g, " ").match(/[a-z][a-z0-9-]*/g) ?? []) {
                    words.add(word);
                    for (const piece of word.split("-")) words.add(piece);
                }
    } catch {
        // nothing allowed
    }
    toliSynopsisWords = words;
    return words;
}

/**
 * A name worth removing: two characters or more, with a letter in it. `shielded` names (a machine, host, project or
 * forge's) are never a word toli itself uses; a person's name is removed even when it is one (`max`).
 */
function usable(name: string, shielded = false): boolean {
    const lower = name.toLowerCase();
    return name.length >= 2 && /\p{L}/u.test(name) && !GENERIC.has(lower) && !(shielded && toliWords().has(lower));
}

/**
 * The words of a person's or machine's name worth removing: the whole name, each word of it, and the first label of a
 * dotted host or email domain (never its suffix, which says nothing on its own).
 */
function nameParts(name: string | undefined, shielded = false): string[] {
    const whole = name?.trim() ?? "";
    if (whole === "") return [];
    const words = whole.split(/[\s@]+/);
    return [whole, ...words, ...words.map((word) => word.split(".")[0] ?? "")].filter((part) => usable(part, shielded));
}

/** Device words that are glued to a person's name in a peer's name (`danamac`, `ronanmbp`). */
const DEVICE_SUFFIXES = ["macbook", "laptop", "imac", "mac", "mbp", "mba"];

/**
 * A peer's or host's name: as `nameParts`, and its dash- and underscore-separated pieces of three letters or more,
 * without the words that only say what the device is (`macOS-Tamsin-MacBook-Pro` gives `Tamsin`; `Tamsins-...` too;
 * `tamsinmac` gives `tamsin`).
 */
export function hostParts(name: string | undefined): string[] {
    const pieces: string[] = [];
    for (const word of (name?.trim() ?? "").split(/[\s@]+/)) {
        for (const piece of (word.split(".")[0] ?? "").split(/[-_]+/)) {
            if (piece.length < 3 || DEVICE_WORDS.has(piece.toLowerCase())) continue;
            pieces.push(piece);
            if (piece.length >= 5 && piece.toLowerCase().endsWith("s")) pieces.push(piece.slice(0, -1));
            const suffix = DEVICE_SUFFIXES.find((device) => piece.toLowerCase().endsWith(device));
            if (suffix !== undefined && piece.length - suffix.length >= 3) pieces.push(piece.slice(0, -suffix.length));
        }
    }
    return [...nameParts(name, true), ...pieces.filter((piece) => usable(piece, true))];
}

/** The label before a host's suffix (`orchardco` for `forge.orchardco.io`), unless it names a forge. */
export function domainLabel(host: string | undefined): string[] {
    const labels = (host?.trim().toLowerCase() ?? "")
        .replace(/:\d+$/, "")
        .replace(/^\[|\]$/g, "")
        .split(".");
    if (labels.length < 2) return [];
    let at = labels.length - 2;
    if (
        labels.length >= 3 &&
        SECOND_LEVEL.has(labels[at] as string) &&
        (labels[labels.length - 1] as string).length === 2
    )
        at -= 1;
    const label = labels[at] as string;
    return usable(label, true) && !FORGE_WORDS.has(label) ? [label] : [];
}

/** An email address: itself, its local part, and its domain's name unless a public mail provider hosts it. */
export function emailParts(email: string | undefined): string[] {
    const whole = email?.trim() ?? "";
    const at = whole.lastIndexOf("@");
    if (at < 0) return nameParts(whole);
    const domain = whole.slice(at + 1);
    const provider = MAIL_PROVIDERS.has((domain.split(".")[0] ?? "").toLowerCase());
    return [whole, whole.slice(0, at), ...(provider ? [] : domainLabel(domain))].filter((part) => usable(part));
}

/** The names in a repository URL (`https://`, `ssh://` or scp style): owner, groups, repository, and the host's name. */
export function urlNames(url: string | undefined): string[] {
    const text = url?.trim() ?? "";
    const scp = /^(?:[\w.-]+@)?([\w.-]+):(?!\/\/)(.+)$/.exec(text);
    let host = "";
    let path = text;
    if (scp !== null) {
        host = scp[1] as string;
        path = scp[2] as string;
    } else {
        try {
            const parsed = new URL(text);
            host = parsed.hostname;
            path = decodeURIComponent(parsed.pathname);
        } catch {
            // a local path: its last segment only
            path = text
                .split(/[\\/]/)
                .filter((segment) => segment !== "")
                .slice(-1)
                .join("");
        }
    }
    const own = TOLI_GITHUB_REPO.toLowerCase().split("/");
    const segments = path
        .split(/[\\/]+/)
        .map((segment) => segment.replace(/\.git$/, ""))
        .filter(
            (segment) =>
                segment !== "" && !URL_PATH_WORDS.has(segment.toLowerCase()) && !own.includes(segment.toLowerCase()),
        );
    return [...segments.filter((segment) => usable(segment, true)), ...domainLabel(host)];
}

/** The OS account name; empty where the system has no entry for this user (the environment still names it). */
function osUser(): string {
    try {
        return userInfo().username;
    } catch {
        return "";
    }
}

/** A peer address `host:port` or `[v6]:port` as its host. */
function addressHost(address: string): string {
    return address.replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
}

/** An ssh target `user@host`: the user and the host's names. */
function sshParts(target: string | undefined): string[] {
    const text = target?.trim() ?? "";
    const at = text.lastIndexOf("@");
    const host = text.slice(at + 1);
    return [...(at < 0 ? [] : nameParts(text.slice(0, at))), ...hostParts(host), ...domainLabel(host)];
}

/** The projects other machines reported to `fleet status`, as last seen here (state/fleet-seen.json), and the machines. */
function seenNames(): string[] {
    const names: string[] = [];
    for (const [machine, snapshot] of Object.entries(readJson<Record<string, unknown>>(paths.fleetSeen(), {}))) {
        names.push(...hostParts(machine));
        if (!isJsonObject(snapshot)) continue;
        for (const key of ["machine", "projects", "verifyOnly"]) {
            const value = snapshot[key];
            for (const entry of Array.isArray(value) ? value : [value])
                if (typeof entry === "string")
                    names.push(...(key === "machine" ? hostParts(entry) : nameParts(entry, true)));
        }
    }
    return names;
}

/**
 * The machine's secret masker; the built-in rules alone (and a note on stderr) when it cannot be built, say a secrets
 * folder it may not read: a report must still be filed.
 */
function machineMask(): Redactor | undefined {
    try {
        return loadRedactor();
    } catch (error) {
        const why = (error instanceof Error ? error.message : String(error)).split("\n")[0];
        warn(`toli: this machine's secret rules could not be loaded (${why}); only the built-in rules were applied`);
        return undefined;
    }
}

/**
 * This machine's redaction context: the OS user and host, toli's machine and fleet names (with their ssh targets and
 * what the fleet last reported), paired peers and their people, the persona's names, git's user name and email, every
 * registered project's name, repository owner and forge host, the home directory, and toli's checkout.
 */
export function localRedactContext(): RedactContext {
    const user = osUser();
    const names: string[] = [];
    for (const name of [user, process.env.USER, process.env.LOGNAME]) names.push(...nameParts(name));
    names.push(...hostParts(hostname()), ...domainLabel(hostname()));
    const machine = machineSettings();
    names.push(...hostParts(machine.name), ...sshParts(machine.coordinator?.ssh));
    for (const entry of loadFleet().machines) names.push(...hostParts(entry.name), ...sshParts(entry.ssh));
    names.push(...seenNames());
    for (const peer of loadPeers()) {
        names.push(...hostParts(peer.name), ...nameParts(peer.person));
        for (const address of peer.addrs ?? []) names.push(...hostParts(addressHost(address)));
    }
    for (const name of userNames()) names.push(...nameParts(name));
    for (const key of ["user.name", "user.email"]) {
        const value = git(paths.root(), ["config", "--get", key]);
        if (value.code === 0)
            names.push(...(key === "user.email" ? emailParts(value.stdout) : nameParts(value.stdout)));
    }
    for (const project of loadProjects())
        names.push(...nameParts(project.name, true), ...urlNames(project.url), ...domainLabel(project.forgeHost));
    const homes = [
        homedir(),
        process.env.HOME ?? "",
        ...(user === "" ? [] : [join("/home", user), join("/Users", user)]),
    ];
    const mask = machineMask();
    return {
        names,
        homes: homes.filter((home) => home !== "" && home !== "/"),
        toliRoot: paths.root(),
        ...(mask === undefined ? {} : { mask }),
    };
}
