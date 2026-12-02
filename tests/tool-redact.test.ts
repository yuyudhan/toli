import { describe, expect, test } from "bun:test";
import redactExtension from "../src/harness/redact-extension.ts";
import { maskedToolContent, type ToolResultEvent } from "../src/harness/tool-redact.ts";
import { mask } from "../src/jawans/redact.ts";
import { FAKE } from "./redact-fixture.ts";

describe("omp tool_result masking", () => {
    const listing = JSON.stringify({ user: "ana", password: FAKE.password });

    test("a command's output is masked, other blocks and fields kept", () => {
        const image = { type: "image", data: "AAAA" };
        const content = maskedToolContent({
            toolName: "bash",
            content: [{ type: "text", text: listing, extra: 1 }, image],
        });
        expect(content).toEqual([
            { type: "text", text: `{"user":"ana","password":"${mask("secret-field")}"}`, extra: 1 },
            image,
        ]);
    });

    test("a result with nothing to mask is left alone (undefined: no patch)", () => {
        expect(
            maskedToolContent({ toolName: "bash", content: [{ type: "text", text: "12 pass, 0 fail" }] }),
        ).toBeUndefined();
        expect(maskedToolContent({ toolName: "bash", content: "not a list" })).toBeUndefined();
        expect(maskedToolContent({ toolName: "bash" })).toBeUndefined();
    });

    test("a file read keeps its content: an edit built on a masked read would write the mask", () => {
        expect(maskedToolContent({ toolName: "read", content: [{ type: "text", text: listing }] })).toBeUndefined();
    });

    test("a search's matching lines and a subagent's report are masked: a secret scan never lands in the transcript", () => {
        const hit = `config/app.env:3:MONGO_URI=mongodb://app:${FAKE.password}@db.internal:27017/main`;
        for (const toolName of ["grep", "ast_grep", "task"]) {
            const content = [{ type: "text", text: hit }];
            // No patch (undefined) means omp records the hit as it is.
            const recorded = JSON.stringify(maskedToolContent({ toolName, content }) ?? content);
            expect(recorded).not.toContain(FAKE.password);
            expect(recorded).toContain("<redacted:");
        }
    });

    test("the redaction-only extension omp loads with -e registers one hook that does the same", () => {
        const handlers: Array<(event: ToolResultEvent) => { content: unknown[] } | undefined> = [];
        redactExtension({ on: (_event, handler) => handlers.push(handler) });
        expect(handlers).toHaveLength(1);
        const [handler] = handlers;
        expect(handler?.({ toolName: "bash", content: [{ type: "text", text: listing }] })).toEqual({
            content: [{ type: "text", text: `{"user":"ana","password":"${mask("secret-field")}"}` }],
        });
        expect(handler?.({ toolName: "bash", content: [{ type: "text", text: "12 pass" }] })).toBeUndefined();
    });
});
