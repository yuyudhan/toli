// omp's supported `tool_result` hook (omp docs: hooks.md, "Post-execution"): a handler may return a patched `content`
// and `details` for a tool result before omp records it in its session log. .omp/extensions/toli.ts registers this one,
// so a command's output reaches omp's log masked (src/jawans/redact.ts), the way src/jawans/redact-run.ts masks it in
// toli's run log. Masked are the tools that print what a jawan found rather than a file it is about to edit: a command's
// output (`bash`, `eval`, `debug`, `ssh`), a background job's or worker session's output relayed later (`wait`, the
// `vibe_*` tools), a search's matching lines (`grep`, `ast_grep`: a secret scan's hits) and a subagent's report
// (`task`). Every string in the result is masked, in `content` and anywhere inside `details` (bash keeps a script trace
// there, with the lines of each file a command sourced). A file `read` keeps its content, because an edit built on a
// masked read would write the mask into the file. config/redact.json `toolResults: false` turns the hook off.
import { redactsToolResults, redactText } from "../jawans/redact-config.ts";

const OUTPUT_TOOLS: Readonly<Record<string, true>> = {
    bash: true,
    eval: true,
    debug: true,
    ssh: true,
    wait: true,
    vibe_spawn: true,
    vibe_send: true,
    vibe_wait: true,
    vibe_kill: true,
    vibe_list: true,
    grep: true,
    ast_grep: true,
    task: true,
};

export type ToolResultEvent = { toolName: string; content?: unknown; details?: unknown };

/** The fields of a tool result the hook replaces; a field is present only when masking changed it. */
export type ToolResultPatch = { content?: unknown[]; details?: unknown };

/** An object literal (from any realm), as opposed to an array, a class instance or a built-in like Map or Date. */
function isPlainObject(value: object): boolean {
    const proto: unknown = Object.getPrototypeOf(value);
    return proto === null || Object.getPrototypeOf(proto) === null;
}

/**
 * `value` with every string inside it masked, walking arrays and plain objects (their values, never their keys). An
 * unchanged value comes back as the same reference, and a container is copied only on the path to a changed string,
 * so a result with nothing to mask costs no allocation.
 */
function masked(value: unknown): unknown {
    if (typeof value === "string") return redactText(value);
    if (typeof value !== "object" || value === null) return value;
    if (Array.isArray(value)) {
        let copy: unknown[] | undefined;
        for (let index = 0; index < value.length; index++) {
            const item: unknown = value[index];
            const next = masked(item);
            if (next === item) continue;
            copy ??= value.slice();
            copy[index] = next;
        }
        return copy ?? value;
    }
    if (!isPlainObject(value)) return value;
    // An image block's base64 data holds no readable secret, and masking it would break the image.
    if (Reflect.get(value, "type") === "image" && typeof Reflect.get(value, "data") === "string") return value;
    let copy: Record<string, unknown> | undefined;
    for (const [key, item] of Object.entries(value)) {
        const next = masked(item);
        if (next === item) continue;
        copy ??= { ...value };
        copy[key] = next;
    }
    return copy ?? value;
}

/** The result's masked `content` and `details`, or undefined when nothing needs changing (leave the result alone). */
export function maskedToolResult(event: ToolResultEvent): ToolResultPatch | undefined {
    if (!Object.hasOwn(OUTPUT_TOOLS, event.toolName) || !redactsToolResults()) return undefined;
    const patch: ToolResultPatch = {};
    if (Array.isArray(event.content)) {
        const content = masked(event.content);
        if (content !== event.content) patch.content = content as unknown[];
    }
    const details = masked(event.details);
    if (details !== event.details) patch.details = details;
    return patch.content === undefined && patch.details === undefined ? undefined : patch;
}

/** The part of omp's extension API the redaction hook needs. */
export type ToolResultHost = {
    on(event: "tool_result", handler: (event: ToolResultEvent) => ToolResultPatch | undefined): void;
};

/** Registers the `tool_result` hook that masks a command's output before omp records it. */
export function registerToolRedaction(pi: ToolResultHost): void {
    pi.on("tool_result", maskedToolResult);
}
