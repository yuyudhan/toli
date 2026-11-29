// A delegated brief's task ids (docs/sardars.md "Delegation"): on the receiving machine the delegator's `T<n>` is
// another, unrelated task, so `bin/toli delegation receive` (src/fleet/delegation-receive.ts) rewrites the delegator's
// own ids before it saves the brief, leaving file paths and inlined patch text byte for byte.
import { fleetId } from "../records/delegation-report.ts";
import type { Delegation } from "./delegation-receive.ts";

/** A task id as a delegator's senderTasks lists it. */
export const TASK_ID = /^T\d+$/;

/**
 * A task id in a brief: `T<n>`, optionally after `<word>/` (a fleet id when the word names a machine, else a path such
 * as `reports/T<n>.md`). `T<n>` inside a longer word (`T21x`, a timestamp's `16T10`) is not an id.
 */
const BRIEF_TASK_ID = /(?:\b([\w.-]+)\/)?\bT(\d+)\b/g;
/** A path character right before a brief id (or its `<word>/`): `a/b/T<n>`, `fix-T<n>`, `x.T<n>`. */
const PATH_BEFORE = /[/.-]/;
/** A path character right after a brief id: `T<n>/`, `T<n>-on-main`, `T<n>.patch`. */
const PATH_AFTER = /^(?:[/-]|\.\w)/;

/** The first line of a `git format-patch` mail. */
const PATCH_MAIL = /^From [0-9a-f]{40} /;
/** A hunk header; an omitted count is one line. */
const HUNK_HEADER = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/;
/** A git diff line outside its hunks: a file's extended headers, or the no-newline marker after a hunk's last line. */
const DIFF_HEADER =
    /^(?:diff --git |index |--- |\+\+\+ |(?:old|new|deleted file|new file) mode |(?:similarity|dissimilarity) index |(?:rename|copy) (?:from|to) |Binary files |\\ )/;
/** A line of a `GIT binary patch` body: a `literal`/`delta` header, a base85 data line, or the blank line after one. */
const BINARY_LINE = /^(?:(?:literal|delta) \d+|[A-Za-z][0-9A-Za-z!#$%&()*+;<=>?@^_`{|}~-]*|)$/;

/**
 * Which lines of a brief are patch text, which must reach the receiver byte for byte (`git am` and `git apply` check
 * it against the patch's blob ids): a `## PATCH (begin)` .. `## PATCH (end)` section, and every inlined
 * `git format-patch` mail or git diff. A mail runs from its `From <sha>` line through its diffs to the `-- ` signature
 * and the version line after it; a diff runs from `diff --git` through its file headers and hunks, each hunk exactly as
 * many lines as its header counts, so the first other line after a diff (a code fence, prose, even a `- ` list) ends it.
 */
function patchLines(lines: readonly string[]): boolean[] {
    const patch: boolean[] = [];
    let state: "prose" | "section" | "mail" | "diff" | "binary" | "signature" = "prose";
    let oldLeft = 0;
    let newLeft = 0;
    for (const raw of lines) {
        const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
        if (oldLeft > 0 || newLeft > 0) {
            // A hunk line: context (an editor may strip a blank one to empty), removal, addition, or "\ No newline".
            const mark = line[0] ?? " ";
            if (mark === " " || mark === "-") oldLeft -= 1;
            if (mark === " " || mark === "+") newLeft -= 1;
            patch.push(true);
            continue;
        }
        if (state === "section") {
            if (/^#+ PATCH \(end\)/.test(line)) state = "prose";
            patch.push(true);
            continue;
        }
        if (state === "signature") {
            // The git version line after `-- ` closes a format-patch mail.
            state = "prose";
            patch.push(true);
            continue;
        }
        if (state === "binary" && BINARY_LINE.test(line)) {
            patch.push(true);
            continue;
        }
        const hunk = HUNK_HEADER.exec(line);
        if (/^#+ PATCH \(begin\)/.test(line)) state = "section";
        else if (PATCH_MAIL.test(line)) state = "mail";
        else if (state === "prose") {
            if (line.startsWith("diff --git ")) state = "diff";
        } else if (line === "-- ") state = "signature";
        else if (state === "mail") {
            // The commit message and diffstat, up to the first diff.
            if (line.startsWith("diff --git ")) state = "diff";
        } else if (hunk !== null) {
            state = "diff";
            oldLeft = hunk[1] === undefined ? 1 : Number(hunk[1]);
            newLeft = hunk[2] === undefined ? 1 : Number(hunk[2]);
        } else if (line === "GIT binary patch") state = "binary";
        else if (DIFF_HEADER.test(line)) state = "diff";
        else state = "prose";
        patch.push(state !== "prose");
    }
    return patch;
}

/**
 * The delegator's brief with its task ids made safe here, where the same `T<n>` is another, unrelated task: the
 * `--for` task becomes `localId` (the task this delegation made), every other bare id of the delegator's own tasks
 * (senderTasks) its fleet id `<from>/T<n>`, which no command on this machine changes. Ids that are not the
 * delegator's tasks stay as written (a brief names another machine's task qualified, `<machine>/T<n>`), and so do ids
 * already qualified by a machine, ids that are part of a longer path or filename (`outbox/T<n>/T<n>-on-main.patch`),
 * which name files as they are, and patch text (patchLines), which must apply unchanged. The task's report path,
 * `reports/T<n>.md`, is still rewritten: it names the report this machine's task writes. Returns the brief and each
 * rewrite, `T<n> -> <id>`: the `--for` task's first, then the rest in order of first appearance.
 */
export function rewriteBriefIds(
    delegation: Pick<Delegation, "brief" | "from" | "fromTask" | "senderTasks">,
    localId: string,
    machines: ReadonlySet<string>,
): { brief: string; rewrites: string[] } {
    const mapping = new Map<string, string>();
    const senderTasks = delegation.senderTasks === undefined ? undefined : new Set(delegation.senderTasks);
    const rewrite = (match: string, prefix: string | undefined, n: string, offset: number, line: string): string => {
        if (prefix !== undefined && machines.has(prefix)) return match;
        const id = `T${n}`;
        if (id !== delegation.fromTask && senderTasks !== undefined && !senderTasks.has(id)) return match;
        const after = line.slice(offset + match.length);
        const report = prefix === "reports" && after.startsWith(".md");
        if (!report && (PATH_BEFORE.test(line.charAt(offset - 1)) || PATH_AFTER.test(after))) return match;
        const to = id === delegation.fromTask ? localId : fleetId(delegation.from, id);
        mapping.set(id, to);
        return prefix === undefined ? to : `${prefix}/${to}`;
    };
    const lines = delegation.brief.split("\n");
    const patch = patchLines(lines);
    const brief = lines
        .map((line, index) => (patch[index] === true ? line : line.replace(BRIEF_TASK_ID, rewrite)))
        .join("\n");
    const own = [...mapping].filter(([, to]) => to === localId);
    const rest = [...mapping].filter(([, to]) => to !== localId);
    const rewrites = [...own, ...rest].map(([id, to]) => `${id} -> ${to}${to === localId ? " (this task)" : ""}`);
    return { brief, rewrites };
}
