import { run } from "./util.ts";

/** This process and its ancestors, nearest first, from one `ps` listing; just this process when `ps` fails. */
export function ancestry(): number[] {
    return ancestryOf(process.pid);
}

/** Process `pid` and its ancestors, nearest first, from one `ps` listing; just `pid` when `ps` fails. */
export function ancestryOf(pid: number): number[] {
    const ps = run(["ps", "-A", "-o", "pid=,ppid="], { timeoutMs: 20_000 });
    const parents = new Map<number, number>();
    if (ps.code === 0)
        for (const line of ps.stdout.split("\n")) {
            const [child, parent] = line.trim().split(/\s+/).map(Number);
            if (child !== undefined && parent !== undefined && child > 0) parents.set(child, parent);
        }
    const chain: number[] = [];
    for (let at: number | undefined = pid; at !== undefined && at > 1 && !chain.includes(at); ) {
        chain.push(at);
        at = parents.get(at);
    }
    return chain;
}
