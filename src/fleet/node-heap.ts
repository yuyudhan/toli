// The Node heap a heavy build's Node processes get (`--max-old-space-size` in NODE_OPTIONS), sized from its scope's
// memory cap, never below a heap the project set itself (T4710).
import { warn } from "../core/util.ts";

/** The share of a build's memory cap one Node process's heap may take (`--max-old-space-size`). */
const NODE_HEAP_SHARE = 0.5;
const NODE_HEAP_FLAG = /(^|\s)--max[-_]old[-_]space[-_]size(?:=|\s+)(\d+)(?=\s|$)/g;

/**
 * `NODE_OPTIONS` capping each Node process's heap at `NODE_HEAP_SHARE` of a build's memory cap `memoryMaxMB`, added to
 * the caller's `base` options; none when there is no cap. Node sizes its heap from the machine's RAM, not the build's
 * cap, so uncapped it grows until the cap's OOM kill takes it. A heap size the caller set is never lowered: Node takes
 * the last `--max-old-space-size`, so where `base` holds several (a project's prepended to toli's of an enclosing
 * slot) they become the largest alone; one set below toli's share stays as set (a project may want a small heap).
 * One above `memoryMaxMB` is kept and reported, since the scope's OOM kill may take it.
 */
export function nodeHeapEnv(base: Record<string, string | undefined>, memoryMaxMB: number): Record<string, string> {
    const options = (base.NODE_OPTIONS ?? "").trim();
    if (memoryMaxMB === 0) return {};
    const set = [...options.matchAll(NODE_HEAP_FLAG)].map((match) => Number(match[2]));
    if (set.length === 0) {
        const cap = `--max-old-space-size=${Math.max(1, Math.floor(memoryMaxMB * NODE_HEAP_SHARE))}`;
        return { NODE_OPTIONS: options === "" ? cap : `${options} ${cap}` };
    }
    const largest = Math.max(...set);
    if (largest > memoryMaxMB) {
        warn(
            `toli: NODE_OPTIONS heap ${largest} MB exceeds this build's ${memoryMaxMB} MB memory cap; kept (raise the project's need: project set --build-memory)`,
        );
    }
    if (set.length === 1) return {};
    const rest = options.replace(NODE_HEAP_FLAG, "$1").replace(/\s+/g, " ").trim();
    const heap = `--max-old-space-size=${largest}`;
    return { NODE_OPTIONS: rest === "" ? heap : `${rest} ${heap}` };
}
