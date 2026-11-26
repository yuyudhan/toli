// `bin/toli build-slot` refuses a long-running dev server or watcher (`just dev`, `npm run dev`, `cargo watch`, `vite`,
// `tsc --watch`, ...): such a command never exits after its build step, so it would hold a heavy-build slot until
// someone stops it while every other build on the machine waits (T3148: a `just dev` held one for 3 h 25 min). The
// build goes under the slot and the app runs outside it. The check reads the command's words only, through the
// wrappers that start another command (`env`, `nice`, `nohup`, `time`, `exec`, `command`, `sh -c`), so it never runs
// or inspects a recipe.
import { basename } from "node:path";
import { ToliError } from "../core/util.ts";

/** A recipe or package script that serves or watches by convention: `dev`, `serve`, `watch`, `start`, `dev:web`. */
const SERVE_SCRIPT = /^(dev|serve|watch|start)(:[\w:.-]+)?$/;
/** Options that start a tool's watch mode wherever they appear (`tsc --watch`, `bun test --watch`, `jest --watchAll`). */
const WATCH_FLAG = /^--watch(All)?(=.*)?$/;
const WATCH_OFF = /^--watch(All)?=(false|0|no)$/;

/** Recipe runners and their options that take a value, skipped when looking for the recipe. */
const RECIPE_RUNNERS: Record<string, ReadonlySet<string>> = {
    just: new Set(["-f", "--justfile", "-d", "--working-directory", "--dotenv-filename", "--dotenv-path", "--shell"]),
    make: new Set(["-C", "--directory", "-f", "--file", "--makefile", "-I", "--include-dir", "-o", "-W"]),
    gmake: new Set(["-C", "--directory", "-f", "--file", "--makefile", "-I", "--include-dir", "-o", "-W"]),
    task: new Set(["-d", "--dir", "-t", "--taskfile"]),
};

/** Package managers whose `run <script>` (and, but for npm, bare `<script>`) runs a package.json script. */
const PACKAGE_VALUE_OPTIONS = new Set(["-C", "--dir", "--prefix", "--cwd", "--filter", "-F", "--workspace", "-w"]);
const PACKAGE_MANAGERS = new Set(["npm", "pnpm", "yarn", "bun"]);
/** Package-manager words that run a package's binary: `npx vite`, `bunx next dev`, `pnpm exec vite`. */
const PACKAGE_EXEC = new Set(["exec", "dlx", "x"]);

/** Tools that serve or watch: with no subcommand (null) or the listed ones. */
const SERVERS: Record<string, ReadonlySet<string> | null> = {
    next: new Set(["dev", "start"]),
    nuxt: new Set(["dev"]),
    nuxi: new Set(["dev"]),
    astro: new Set(["dev"]),
    "react-scripts": new Set(["start"]),
    webpack: new Set(["serve"]),
    "webpack-dev-server": null,
    nodemon: null,
    wrangler: new Set(["dev"]),
    trunk: new Set(["serve", "watch"]),
    deno: new Set(["serve"]),
};
/** Vite serves unless told to build: bare `vite` (with any options), `vite dev`, `vite serve`, `vite preview`. */
const VITE_ONE_SHOT = new Set(["build", "optimize"]);

/** Wrappers that run the rest of their words as the command, with the options that take a value. */
const WRAPPERS: Record<string, ReadonlySet<string>> = {
    env: new Set(["-u", "--unset", "-C", "--chdir", "-S", "--split-string"]),
    nice: new Set(["-n", "--adjustment"]),
    nohup: new Set(),
    time: new Set(["-f", "--format", "-o", "--output"]),
    exec: new Set(["-a"]),
    command: new Set(),
    npx: new Set(["-p", "--package"]),
    bunx: new Set(["-p", "--package"]),
    pnpx: new Set(),
};

const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
/** Cargo's global options that take a value, and `cargo leptos`'s subcommands that serve. */
const CARGO_VALUE_OPTIONS = new Set(["--color", "--config", "-C", "-Z"]);
const LEPTOS_SERVE = new Set(["watch", "serve"]);
const NO_VALUES: ReadonlySet<string> = new Set();

/** The first word after `words[from..]`'s options (skipping the values of `valued` ones and `NAME=value` words). */
function firstWord(words: string[], from: number, valued: ReadonlySet<string>): number {
    let i = from;
    while (i < words.length) {
        const word = words[i] ?? "";
        if (word === "--") return i + 1;
        if (word.startsWith("-")) {
            i += valued.has(word) ? 2 : 1;
            continue;
        }
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) {
            i += 1;
            continue;
        }
        return i;
    }
    return i;
}

/** The commands of a `sh -c` script, split at `;`, `&`, `|`, `&&`, `||`, newlines and parentheses into word lists. */
function scriptCommands(script: string): string[][] {
    return script
        .split(/[;&|()\n]+/)
        .map((part) =>
            part
                .trim()
                .split(/\s+/)
                .map((word) => word.replace(/^['"]|['"]$/g, ""))
                .filter((word) => word !== ""),
        )
        .filter((words) => words.length > 0);
}

/** Whether `words` (one command and its arguments) is a long-running dev server or watcher; `depth` bounds nesting. */
function serves(words: string[], depth: number): boolean {
    if (depth > 8 || words.length === 0) return false;
    if (words.some((word) => WATCH_FLAG.test(word) && !WATCH_OFF.test(word))) return true;
    const tool = basename(words[0] ?? "");
    const wrapper = WRAPPERS[tool];
    if (wrapper !== undefined) return serves(words.slice(firstWord(words, 1, wrapper)), depth + 1);
    if (SHELLS.has(tool)) {
        const flag = words.findIndex((word, i) => i > 0 && /^-[a-z]*c[a-z]*$/.test(word));
        const script = flag === -1 ? undefined : words[flag + 1];
        return script !== undefined && scriptCommands(script).some((command) => serves(command, depth + 1));
    }
    const runner = RECIPE_RUNNERS[tool];
    if (runner !== undefined) {
        const recipe = words[firstWord(words, 1, runner)];
        return recipe !== undefined && SERVE_SCRIPT.test(recipe);
    }
    if (PACKAGE_MANAGERS.has(tool)) {
        const at = firstWord(words, 1, PACKAGE_VALUE_OPTIONS);
        const sub = words[at];
        if (sub === undefined) return false;
        if (sub === "run" || sub === "run-script") {
            const script = words[firstWord(words, at + 1, PACKAGE_VALUE_OPTIONS)];
            return script !== undefined && SERVE_SCRIPT.test(script);
        }
        if (PACKAGE_EXEC.has(sub)) return serves(words.slice(firstWord(words, at + 1, NO_VALUES)), depth + 1);
        // npm runs only `start` without `run`; the others run any script by its bare name.
        return tool === "npm" ? sub === "start" : SERVE_SCRIPT.test(sub);
    }
    if (tool === "deno") {
        const at = firstWord(words, 1, NO_VALUES);
        if (words[at] === "task") {
            const script = words[firstWord(words, at + 1, NO_VALUES)];
            return script !== undefined && SERVE_SCRIPT.test(script);
        }
    }
    if (tool === "cargo-watch") return true;
    if (tool === "cargo-leptos") return LEPTOS_SERVE.has(words[firstWord(words, 1, NO_VALUES)] ?? "");
    if (tool === "cargo") {
        const at = firstWord(words, 1, CARGO_VALUE_OPTIONS);
        const sub = words[at];
        if (sub === "watch") return true;
        return sub === "leptos" && LEPTOS_SERVE.has(words[firstWord(words, at + 1, NO_VALUES)] ?? "");
    }
    if (tool === "vite") return !words.slice(1).some((word) => VITE_ONE_SHOT.has(word));
    const server = SERVERS[tool];
    if (server === undefined) return false;
    if (server === null) return true;
    return server.has(words[firstWord(words, 1, NO_VALUES)] ?? "");
}

/** Whether `command` is a long-running dev server or watcher (`just dev`, `npm run dev`, `cargo watch`, ...). */
export function isLongLivedCommand(command: string[]): boolean {
    return serves(command, 0);
}

/**
 * Refuse (ToliError) to run `command` in a heavy-build slot when it is a long-running dev server or watcher: it would
 * hold the slot until stopped. The message says to build under the slot and run the app outside it.
 */
export function checkNotLongLived(command: string[]): void {
    if (!isLongLivedCommand(command)) return;
    const shown = command.join(" ");
    throw new ToliError(
        `refusing to run "${shown}" in a heavy-build slot: it looks like a dev server or watcher, which never exits ` +
            "after its build, so it would hold the slot until stopped while every other build on this machine waits. " +
            "Run its build step under the slot (bin/toli build-slot -- just build, or cargo build), then start " +
            `"${shown}" without build-slot.`,
    );
}
