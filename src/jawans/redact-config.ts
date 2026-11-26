// The redactor a process uses: the built-in rules (src/jawans/redact-rules.ts) plus what this machine adds.
//   - config/redact.json (optional): `{"rules": [{"name", "pattern", "flags"?, "group"?}], "secretsDirs": ["~/dir"],
//     "toolResults": false}`. `rules` are extra named regexes (`group` is the capture group masked, 0 the whole match);
//     `secretsDirs` replaces the default ~/.config/toli-secrets; `toolResults: false` leaves omp's tool results alone.
//   - the values in the files under each secrets dir (`file-value`) and in toli's own root `.env*` files (`env-value`),
//     masked exactly wherever they appear, but only the values that look like secrets (src/jawans/secret-shape.ts):
//     a role name, an email or a staging URL in those files stays readable.
// A missing file or dir is nothing; a malformed config or rule is skipped with a note on stderr, never an error.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { paths } from "../core/paths.ts";
import { createRedactor, type ExactValues, type Redactor, type Rule } from "./redact.ts";
import { looksLikeSecret } from "./secret-shape.ts";

export type RedactConfig = { rules: Rule[]; secretsDirs: string[]; toolResults: boolean; warnings: string[] };

const RULE_NAME = /^[a-z0-9][a-z0-9-]{0,40}$/;
const MAX_FILE = 256 * 1024;
const MAX_FILES = 200;
const MAX_VALUES = 1000;
const MAX_DEPTH = 3;

export function defaultSecretsDir(): string {
    return join(homedir(), ".config", "toli-secrets");
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

function expandHome(path: string): string {
    return path === "~" || path.startsWith("~/") ? join(homedir(), path.slice(1)) : path;
}

function parseRule(entry: unknown, index: number): { rule?: Rule; warning?: string } {
    const where = `rules[${index}]`;
    if (!isObject(entry)) return { warning: `${where} is not an object` };
    const { name, pattern, flags, group } = entry;
    if (typeof name !== "string" || !RULE_NAME.test(name)) return { warning: `${where}: name must be [a-z0-9-]` };
    if (typeof pattern !== "string" || pattern === "") return { warning: `${where} (${name}): pattern is empty` };
    if (flags !== undefined && (typeof flags !== "string" || !/^[ims]*$/.test(flags)))
        return { warning: `${where} (${name}): flags may only be i, m, s` };
    if (group !== undefined && (!Number.isInteger(group) || (group as number) < 0))
        return { warning: `${where} (${name}): group must be a capture group number` };
    try {
        return {
            rule: {
                name,
                pattern: new RegExp(pattern, `${flags ?? ""}gd`),
                group: typeof group === "number" ? group : 0,
            },
        };
    } catch (error) {
        return { warning: `${where} (${name}): ${error instanceof Error ? error.message : String(error)}` };
    }
}

/** The settings in a parsed config/redact.json; an absent or malformed part is skipped with a warning. */
export function parseRedactConfig(value: unknown): RedactConfig {
    const config: RedactConfig = { rules: [], secretsDirs: [defaultSecretsDir()], toolResults: true, warnings: [] };
    if (value === undefined) return config;
    if (!isObject(value)) return { ...config, warnings: ["the config is not a JSON object"] };
    const { rules, secretsDirs, toolResults } = value;
    if (Array.isArray(rules))
        rules.forEach((entry, index) => {
            const parsed = parseRule(entry, index);
            if (parsed.rule !== undefined) config.rules.push(parsed.rule);
            if (parsed.warning !== undefined) config.warnings.push(parsed.warning);
        });
    else if (rules !== undefined) config.warnings.push("rules must be a list");
    if (Array.isArray(secretsDirs) && secretsDirs.every((dir) => typeof dir === "string"))
        config.secretsDirs = secretsDirs.map((dir) => expandHome(String(dir)));
    else if (secretsDirs !== undefined) config.warnings.push("secretsDirs must be a list of paths");
    if (typeof toolResults === "boolean") config.toolResults = toolResults;
    else if (toolResults !== undefined) config.warnings.push("toolResults must be true or false");
    return config;
}

/** The config at `path`, or the defaults when it is absent or unreadable (with a stderr note for the latter). */
export function readRedactConfig(path: string = join(paths.root(), "config", "redact.json")): RedactConfig {
    if (!existsSync(path)) return parseRedactConfig(undefined);
    try {
        const config = parseRedactConfig(JSON.parse(readFileSync(path, "utf8")));
        for (const warning of config.warnings) process.stderr.write(`toli: config/redact.json: ${warning}; skipped\n`);
        return config;
    } catch (error) {
        process.stderr.write(
            `toli: config/redact.json: ${error instanceof Error ? error.message : String(error)}; ignored\n`,
        );
        return parseRedactConfig(undefined);
    }
}

const CREDENTIAL_NAME = /key|secret|token|pass|pwd|credential|auth|private|cookie/i;
const ASSIGNMENT = /^\s*(?:export\s+)?([A-Za-z_][\w.-]*)\s*(?:=|:\s)\s*(.*?)\s*$/;

function unquote(raw: string): string {
    const quote = raw.charAt(0);
    if ((quote === '"' || quote === "'") && raw.length >= 2 && raw.endsWith(quote)) return raw.slice(1, -1);
    return raw.replace(/\s+#.*$/, "");
}

type Entry = { key: string; value: string };

function jsonEntries(value: unknown, key: string, depth: number, out: Entry[]): void {
    if (typeof value === "string") out.push({ key, value });
    else if (depth < 8 && Array.isArray(value)) for (const item of value) jsonEntries(item, key, depth + 1, out);
    else if (depth < 8 && isObject(value))
        for (const [name, item] of Object.entries(value)) jsonEntries(item, name, depth + 1, out);
}

/**
 * The secret values in one file's text: every string in a JSON file, every `KEY=value` / `key: value` line, or a lone
 * token on a line. A `trusted` file (under a secrets dir) gives all of them; any other (a `.env`) only the ones whose
 * key names a credential. The JSON-escaped form of a value is added, as session logs hold values escaped.
 */
export function secretValues(text: string, trusted: boolean): string[] {
    const entries: Entry[] = [];
    try {
        jsonEntries(JSON.parse(text), "", 0, entries);
    } catch {
        for (const line of text.split("\n")) {
            const assignment = ASSIGNMENT.exec(line);
            if (assignment?.[1] !== undefined && assignment[2] !== undefined)
                entries.push({ key: assignment[1], value: unquote(assignment[2]) });
            else if (trusted && /^\S{8,}$/.test(line.trim())) entries.push({ key: "", value: line.trim() });
        }
    }
    const values = new Set<string>();
    for (const { key, value } of entries) {
        if (!(trusted || CREDENTIAL_NAME.test(key)) || !looksLikeSecret(value)) continue;
        values.add(value);
        const escaped = JSON.stringify(value).slice(1, -1);
        if (escaped !== value) values.add(escaped);
    }
    return [...values];
}

/** The files under `dir`; a folder or file that cannot be read is added to `unreadable` and skipped, never an error. */
function filesUnder(dir: string, unreadable: string[], depth = 0): string[] {
    if (!existsSync(dir)) return [];
    const files: string[] = [];
    try {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
            const path = join(dir, entry.name);
            if (entry.isDirectory()) {
                if (depth < MAX_DEPTH) files.push(...filesUnder(path, unreadable, depth + 1));
            } else if (entry.isFile()) files.push(path);
        }
    } catch {
        unreadable.push(dir);
    }
    return files;
}

function readValues(files: string[], trusted: boolean, unreadable: string[]): string[] {
    const values: string[] = [];
    for (const file of files.slice(0, MAX_FILES)) {
        try {
            if (statSync(file).size > MAX_FILE) continue;
            const text = readFileSync(file, "utf8");
            if (!text.includes("\0")) values.push(...secretValues(text, trusted));
        } catch {
            // Unreadable (permissions, vanished): its values cannot be masked, nothing else is affected.
            unreadable.push(file);
        }
    }
    return values;
}

/** The root's own `.env` and `.env.<name>` files, less the ones that only document the names. */
function rootEnvFiles(root: string): string[] {
    try {
        return readdirSync(root)
            .filter(
                (name) => /^\.env(?:\..+)?$/.test(name) && !/\.(?:example|sample|template|dist|defaults)$/.test(name),
            )
            .map((name) => join(root, name));
    } catch {
        return [];
    }
}

/** The exact-value sets for `config`: values from its secrets dirs, and from the `.env*` files of toli's root. */
export function exactValueSets(
    config: RedactConfig,
    root: string = paths.root(),
    unreadable: string[] = [],
): ExactValues[] {
    const fileValues = config.secretsDirs.flatMap((dir) => readValues(filesUnder(dir, unreadable), true, unreadable));
    const envValues = readValues(rootEnvFiles(root), false, unreadable);
    return [
        { name: "file-value", values: fileValues.slice(0, MAX_VALUES) },
        { name: "env-value", values: envValues.slice(0, MAX_VALUES) },
    ].filter((set) => set.values.length > 0);
}

type Loaded = { config: RedactConfig; redactor: Redactor; unreadable: string[] };
let cached: Loaded | undefined;

function load(): Loaded {
    if (cached === undefined) {
        const config = readRedactConfig();
        const unreadable: string[] = [];
        const exact = exactValueSets(config, paths.root(), unreadable);
        cached = { config, redactor: createRedactor({ rules: config.rules, exact }), unreadable };
    }
    return cached;
}

/** The secrets files and folders that could not be read (their values are not masked); doctor names them. */
export function unreadableSecretPaths(): string[] {
    return load().unreadable;
}

/** This process's redactor, built on first use. */
export function loadRedactor(): Redactor {
    return load().redactor;
}

/** Whether omp's tool results are to be masked (config/redact.json `toolResults`, on unless set false). */
export function redactsToolResults(): boolean {
    return load().config.toolResults;
}

/** Forget the loaded redactor (a test that changes the root, or a config edited mid-process). */
export function resetRedactor(): void {
    cached = undefined;
}

/** `text` with its secrets masked, by this process's redactor. */
export function redactText(text: string): string {
    return loadRedactor()(text);
}
