// Every Bun that toli starts itself (the supervisor, the gate runner, detached holders and keepers, the scheduled tick
// and lead service, one-off probes) runs with --no-env-file. Without it Bun loads `.env` (and `.env.local`, ...) from
// its working directory into process.env, and everything that Bun then starts inherits it: toli's own `.env` (forge
// credentials) or a project's would leak into every jawan, build and gate command. toli reads the values it needs
// from its `.env` itself (src/forge/bitbucket.ts). scripts/guard/bun-env-file.ts keeps new spawns on this helper.

/** Bun's flag that turns off its automatic `.env` loading. */
export const NO_ENV_FILE = "--no-env-file";

/** The argv that runs `bun` (default: the Bun running toli) with `args`, never loading a `.env`. */
export function bunArgv(args: readonly string[], bun: string = process.execPath): [string, ...string[]] {
    return [bun, NO_ENV_FILE, ...args];
}

/** bunArgv split as node:child_process spawn(command, args) takes it. */
export function bunCommand(args: readonly string[]): [command: string, args: string[]] {
    return [process.execPath, [NO_ENV_FILE, ...args]];
}
