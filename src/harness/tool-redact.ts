// omp's supported `tool_result` hook (omp docs: hooks.md, "Post-execution"): a handler may return a patched `content`
// for a tool result before omp records it in its session log. .omp/extensions/toli.ts registers this one, so a command's
// output reaches omp's log masked (src/jawans/redact.ts), the way src/jawans/redact-run.ts masks it in toli's run log.
// Masked are the tools that print what a jawan found rather than a file it is about to edit: a command's output
// (`bash`, `eval`, `debug`, `ssh`), a search's matching lines (`grep`, `ast_grep`: a secret scan's hits) and a
// subagent's report (`task`). A file `read` keeps its content, because an edit built on a masked read would write the
// mask into the file. config/redact.json `toolResults: false` turns the hook off.
import { redactsToolResults, redactText } from "../jawans/redact-config.ts";

const OUTPUT_TOOLS: Readonly<Record<string, true>> = {
    bash: true,
    eval: true,
    debug: true,
    ssh: true,
    grep: true,
    ast_grep: true,
    task: true,
};

export type ToolResultEvent = { toolName: string; content?: unknown };

function textBlock(block: unknown): (Record<string, unknown> & { text: string }) | null {
    if (typeof block !== "object" || block === null) return null;
    const text: unknown = Reflect.get(block, "text");
    return Reflect.get(block, "type") === "text" && typeof text === "string" ? { ...block, text } : null;
}

/** The result's content with its text blocks masked, or undefined when nothing needs changing (leave the result alone). */
export function maskedToolContent(event: ToolResultEvent): unknown[] | undefined {
    if (!Object.hasOwn(OUTPUT_TOOLS, event.toolName) || !Array.isArray(event.content) || !redactsToolResults())
        return undefined;
    let changed = false;
    const content = event.content.map((block: unknown) => {
        const text = textBlock(block);
        if (text === null) return block;
        const masked = redactText(text.text);
        if (masked === text.text) return block;
        changed = true;
        return { ...text, text: masked };
    });
    return changed ? content : undefined;
}

/** The part of omp's extension API the redaction hook needs. */
export type ToolResultHost = {
    on(event: "tool_result", handler: (event: ToolResultEvent) => { content: unknown[] } | undefined): void;
};

/** Registers the `tool_result` hook that masks a command's output before omp records it. */
export function registerToolRedaction(pi: ToolResultHost): void {
    pi.on("tool_result", (event) => {
        const content = maskedToolContent(event);
        return content === undefined ? undefined : { content };
    });
}
