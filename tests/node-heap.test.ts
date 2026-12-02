import { describe, expect, test } from "bun:test";
import { nodeHeapEnv } from "../src/fleet/node-heap.ts";

describe("nodeHeapEnv", () => {
    test("a slot never lowers a heap the project set, whichever order the flags come in (T4710)", () => {
        const heap = (options: string): string | undefined => nodeHeapEnv({ NODE_OPTIONS: options }, 6000).NODE_OPTIONS;
        // No explicit value: toli's share is added.
        expect(heap("--enable-source-maps")).toBe("--enable-source-maps --max-old-space-size=3000");
        // A larger explicit heap is kept, whether the project's flag comes before or after toli's.
        expect(heap("--max-old-space-size=6144")).toBeUndefined();
        expect(heap("--max-old-space-size=6144 --require x.cjs --max-old-space-size=3000")).toBe(
            "--require x.cjs --max-old-space-size=6144",
        );
        expect(heap("--max-old-space-size=3000 --max_old_space_size 6144")).toBe("--max-old-space-size=6144");
        // A smaller explicit heap stays as the project set it.
        expect(heap("--max-old-space-size=100")).toBeUndefined();
    });
});
