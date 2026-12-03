import { describe, expect, test } from "bun:test";
import redactExtension from "../src/harness/redact-extension.ts";
import { maskedToolResult, type ToolResultEvent, type ToolResultPatch } from "../src/harness/tool-redact.ts";
import { mask } from "../src/jawans/redact.ts";
import { redactText } from "../src/jawans/redact-config.ts";
import { FAKE } from "./redact-fixture.ts";

/** A staging-style env name, built at runtime so no source line looks like a committed credential. */
const PASSWORD_VAR = ["FOO", "PASSWORD"].join("_");

describe("omp tool_result masking", () => {
    const listing = JSON.stringify({ user: "ana", password: FAKE.password });

    test("a command's output is masked, other blocks and fields kept", () => {
        const image = { type: "image", data: "AAAA" };
        const patch = maskedToolResult({
            toolName: "bash",
            content: [{ type: "text", text: listing, extra: 1 }, image],
        });
        expect(patch).toEqual({
            content: [{ type: "text", text: `{"user":"ana","password":"${mask("secret-field")}"}`, extra: 1 }, image],
        });
        expect(patch?.content?.[1]).toBe(image);
    });

    test("a result with nothing to mask is left alone (undefined: no patch)", () => {
        expect(
            maskedToolResult({ toolName: "bash", content: [{ type: "text", text: "12 pass, 0 fail" }] }),
        ).toBeUndefined();
        expect(maskedToolResult({ toolName: "bash", content: "not a list" })).toBeUndefined();
        expect(maskedToolResult({ toolName: "bash" })).toBeUndefined();
    });

    test("a file read keeps its content: an edit built on a masked read would write the mask", () => {
        expect(maskedToolResult({ toolName: "read", content: [{ type: "text", text: listing }] })).toBeUndefined();
        expect(maskedToolResult({ toolName: "read", details: { text: listing } })).toBeUndefined();
    });

    test("a search's matching lines and a subagent's report are masked: a secret scan never lands in the transcript", () => {
        const hit = `config/app.env:3:MONGO_URI=mongodb://app:${FAKE.password}@db.internal:27017/main`;
        for (const toolName of ["grep", "ast_grep", "task"]) {
            const content = [{ type: "text", text: hit }];
            // No patch (undefined) means omp records the hit as it is.
            const recorded = JSON.stringify(maskedToolResult({ toolName, content })?.content ?? content);
            expect(recorded).not.toContain(FAKE.password);
            expect(recorded).toContain("<redacted:");
        }
    });

    test("a bash script trace in details is masked: a sourced env file's passwords never reach the log", () => {
        const content = [{ type: "text", text: "12 pass, 0 fail" }];
        const source = `export ${PASSWORD_VAR}='${FAKE.password}'\nbun test`;
        const details = { exitCode: 0, trace: [{ host: "local", source, ms: 12 }] };
        const patch = maskedToolResult({ toolName: "bash", content, details });
        expect(patch).toEqual({
            details: { exitCode: 0, trace: [{ host: "local", source: redactText(source), ms: 12 }] },
        });
        expect(JSON.stringify(patch)).not.toContain(FAKE.password);
        expect(JSON.stringify(patch)).toContain(mask("secret-field"));
        // The event is not mutated: omp keeps its own copy until the patch replaces it.
        expect(details.trace[0]?.source).toBe(source);
    });

    test("a wait result relaying a background job's output is masked, content and details", () => {
        const output = `curl -H 'Authorization: Bearer ${FAKE.bearer}' https://api.internal/v1/me`;
        const patch = maskedToolResult({
            toolName: "wait",
            content: [{ type: "text", text: `job bg_3 finished:\n${output}` }],
            details: { jobs: [{ id: "bg_3", label: output, status: "done", output }] },
        });
        const recorded = JSON.stringify(patch);
        expect(recorded).not.toContain(FAKE.bearer);
        expect(patch?.content).toBeDefined();
        expect(patch?.details).toEqual({
            jobs: [{ id: "bg_3", label: redactText(output), status: "done", output: redactText(output) }],
        });
    });

    test("nested details are walked; unchanged branches, keys, non-strings and images are kept as they are", () => {
        const untouched = { note: "12 pass", counts: [1, 2, 3], ok: true, none: null };
        const image = { type: "image", data: "AAAA", mimeType: "image/png" };
        const details = {
            untouched,
            image,
            [`password`]: "kept-key-name",
            deep: { list: [{ inner: [{ env: `DB_PASSWORD=${FAKE.dbPassword}` }] }, "plain"] },
        };
        const patch = maskedToolResult({ toolName: "eval", details });
        expect(patch?.content).toBeUndefined();
        const masked = patch?.details as typeof details;
        expect(masked.untouched).toBe(untouched);
        expect(masked.image).toBe(image);
        expect(Object.keys(masked)).toEqual(Object.keys(details));
        expect(masked.deep.list[1]).toBe("plain");
        expect(JSON.stringify(masked)).not.toContain(FAKE.dbPassword);
        expect(JSON.stringify(masked)).toContain("<redacted:");
    });

    test("a result whose content and details hold nothing to mask is no patch at all", () => {
        const details = { exitCode: 0, trace: [{ host: "local", source: "bun test", ms: 12 }], jobs: [] };
        expect(
            maskedToolResult({ toolName: "bash", content: [{ type: "text", text: "12 pass" }], details }),
        ).toBeUndefined();
    });

    test("masking twice changes nothing", () => {
        const details = { trace: [{ source: `export ${PASSWORD_VAR}='${FAKE.password}'` }] };
        const once = maskedToolResult({ toolName: "bash", details });
        expect(once).toBeDefined();
        expect(maskedToolResult({ toolName: "bash", details: once?.details })).toBeUndefined();
    });

    test("the redaction-only extension omp loads with -e registers one hook that does the same", () => {
        const handlers: Array<(event: ToolResultEvent) => ToolResultPatch | undefined> = [];
        redactExtension({ on: (_event, handler) => handlers.push(handler) });
        expect(handlers).toHaveLength(1);
        const [handler] = handlers;
        expect(handler?.({ toolName: "bash", content: [{ type: "text", text: listing }] })).toEqual({
            content: [{ type: "text", text: `{"user":"ana","password":"${mask("secret-field")}"}` }],
        });
        expect(handler?.({ toolName: "bash", details: { trace: [{ source: listing }] } })).toEqual({
            details: { trace: [{ source: `{"user":"ana","password":"${mask("secret-field")}"}` }] },
        });
        expect(handler?.({ toolName: "bash", content: [{ type: "text", text: "12 pass" }] })).toBeUndefined();
    });
});
