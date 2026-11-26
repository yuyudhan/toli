import { ToliError } from "../core/util.ts";
import type { Shape } from "./backlog.ts";

/** `--shape`: ship or scout; `fallback` when the flag is absent. */
export function parseShape(value: string | undefined, fallback: Shape): Shape {
    if (value === undefined) return fallback;
    if (value !== "ship" && value !== "scout") throw new ToliError("--shape must be ship or scout");
    return value;
}

/**
 * `task add --shape`: ship, scout or verify; ship when absent. Verify work checks ship work another jawan made, so it
 * is recorded as ship shape marked `verify` (as `delegate --verify` records it), which its spawn runs as `--work verify`.
 */
export function parseTaskShape(value: string | undefined): { shape: Shape; verify: boolean } {
    if (value === "verify") return { shape: "ship", verify: true };
    if (value !== undefined && value !== "ship" && value !== "scout")
        throw new ToliError("--shape must be ship, scout or verify");
    return { shape: value ?? "ship", verify: false };
}
