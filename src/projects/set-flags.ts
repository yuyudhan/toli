// The flag values `bin/toli project set` accepts (src/projects/set.ts applies them): each parser returns `undefined`
// for a flag that was not passed, `null` for one cleared with `none`, else the value as it is stored.
import { run, ToliError } from "../core/util.ts";
import { TRAILER_FIELDS } from "./catch-up-merge.ts";
import { FORGES, type Forge } from "./projects.ts";

/** `--forge`: one of FORGES, or `none` (null) to clear the override. */
export function parseForge(value: string | undefined): Forge | null | undefined {
    if (value === undefined) return undefined;
    if (value === "none") return null;
    if (!(FORGES as readonly string[]).includes(value))
        throw new ToliError(`--forge must be one of ${FORGES.join(", ")}, or none`);
    return value as Forge;
}

/** `--branch` / `--base-branch`: a valid branch name, or `none` (null) to clear it. */
export function parseBranch(value: string | undefined, flag = "--branch"): string | null | undefined {
    if (value === undefined) return undefined;
    if (value === "none") return null;
    if (run(["git", "check-ref-format", "--branch", value]).code !== 0)
        throw new ToliError(`${flag} "${value}" is not a valid branch name`);
    return value;
}

/**
 * `--base-branch`: the branch task branches start from, named as on origin (they start from origin's copy, fetched
 * first), or `none` (null) to start from `--branch` again.
 */
export function parseBaseBranch(value: string | undefined): string | null | undefined {
    if (value?.startsWith("origin/") === true)
        throw new ToliError(
            `--base-branch takes the branch name ("${value.slice("origin/".length)}"): task branches already start from origin's copy of it`,
        );
    return parseBranch(value, "--base-branch");
}

/** `--forge-host`: a bare host name (no scheme, path or user), or `none` (null) to clear it. */
export function parseForgeHost(value: string | undefined): string | null | undefined {
    if (value === undefined) return undefined;
    if (value === "none") return null;
    if (!/^[A-Za-z0-9.-]+(:\d+)?$/.test(value))
        throw new ToliError(`--forge-host must be a host name such as gitlab.example.com, got "${value}"`);
    return value.toLowerCase();
}

/** `--standing-push` / `--standing-pr` / `--live-stack` / `--release-priority` / `--slot-at-heavy-step`: yes or no. */
export function parseYesNo(value: string | undefined, flag: string): boolean | undefined {
    if (value === undefined) return undefined;
    if (value !== "yes" && value !== "no") throw new ToliError(`${flag} must be yes or no, got "${value}"`);
    return value === "yes";
}

/** A Docker container name, as `docker ps` shows it. */
export const CONTAINER_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

/**
 * `--pause-during-builds` / `--stop-during-builds`: container names separated by commas (backticks dropped), or
 * `none` (empty) to clear the list. Each item must be one container name: anything else is refused whole.
 */
export function parseContainers(value: string | undefined, flag: string): string[] | undefined {
    if (value === undefined) return undefined;
    if (value.trim() === "none") return [];
    const names = value.split(",").map((item) => item.replaceAll("`", "").trim());
    const bad = names.find((name) => !CONTAINER_NAME.test(name));
    if (bad !== undefined)
        throw new ToliError(`${flag}: "${bad}" is not a container name (names separated by commas, or none)`);
    return [...new Set(names)];
}

/** `project set --role`: `full` (the default, stored as no role) or `verify-only`. */
const ROLES = ["full", "verify-only"] as const;

/** `--role`: full or verify-only; full is stored as no role. */
export function parseRole(value: string | undefined): (typeof ROLES)[number] | undefined {
    if (value === undefined) return undefined;
    const role = ROLES.find((entry) => entry === value);
    if (role === undefined) throw new ToliError(`--role must be one of ${ROLES.join(", ")}, got "${value}"`);
    return role;
}

/** `--catch-up`: yes or no, or `default` (null) for on (docs/projects.md "Release catch-up"). */
export function parseCatchUp(value: string | undefined): boolean | null | undefined {
    if (value === "default") return null;
    if (value !== undefined && value !== "yes" && value !== "no")
        throw new ToliError(`--catch-up must be yes, no or default, got "${value}"`);
    return parseYesNo(value, "--catch-up");
}

/**
 * `--check` / `--catch-up-checks`: a command, or `none` (null) to clear it: the project's build check, or the catch-up
 * jawan's quick checks (absent: the notes' checks).
 */
export function parseCommand(value: string | undefined, flag: string): string | null | undefined {
    if (value === "none") return null;
    if (value?.trim() === "") throw new ToliError(`${flag} needs a command, or "none"`);
    return value?.trim();
}

/** `--build-memory`: the MB one heavy build of the project needs, a positive whole number, or `none` (null) to clear it. */
export function parseBuildMemory(value: string | undefined): number | null | undefined {
    if (value === undefined) return undefined;
    if (value === "none") return null;
    const parsed = /^\d+$/.test(value) ? Number(value) : 0;
    if (parsed <= 0 || !Number.isSafeInteger(parsed))
        throw new ToliError(`--build-memory must be a positive whole number of MB or none, got "${value}"`);
    return parsed;
}

/**
 * `--catch-up-trailer`: one `Key: text` git trailer line the catch-up merge message ends with, its text free to use
 * `{tag}`, `{base}` and `{branch}`; or `none` (null) to drop it.
 */
export function parseCatchUpTrailer(value: string | undefined): string | null | undefined {
    if (value === undefined) return undefined;
    if (value === "none") return null;
    const trailer = value.trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9-]*: \S[^\r\n]*$/.test(trailer))
        throw new ToliError(
            `--catch-up-trailer must be one "<Key>: <text>" line (e.g. "Reviewed-by: catch-up of {tag}"), or "none", got "${value}"`,
        );
    const unknown = [...trailer.matchAll(/\{([^{}]*)\}/g)]
        .map((match) => match[1] ?? "")
        .filter((field) => !(TRAILER_FIELDS as readonly string[]).includes(field));
    if (unknown.length > 0)
        throw new ToliError(`--catch-up-trailer knows {${TRAILER_FIELDS.join("}, {")}}, not {${unknown.join("}, {")}}`);
    return trailer;
}
