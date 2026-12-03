// A job result forwarded from a worker to the coordinator's inbox, within the peer body limit (src/peer/envelope.ts
// `bodyLimit("inbox")`): a longer body is refused by the peer and cancelled, so the coordinator would never see it.
import { relative } from "node:path";
import type { Machine } from "../core/config.ts";
import { paths } from "../core/paths.ts";
import { bodyLimit } from "../peer/envelope.ts";

/**
 * `text` itself when it fits bodyLimit("inbox"), else as much of its head as fits and a line naming the full result
 * file `path` on `machine`.
 */
export function forwardedResult(text: string, path: string, machine: Machine): string {
    const limit = bodyLimit("inbox");
    const bytes = Buffer.from(text, "utf8");
    if (bytes.length <= limit) return text;
    const note = `\n\n[cut at ${limit / 1024} KiB: the full result (${bytes.length} bytes) is on ${machine.name}: ${relative(paths.root(), path)}]\n`;
    let end = limit - Buffer.byteLength(note);
    // Back up to a character boundary: a UTF-8 continuation byte (10xxxxxx) would split a character.
    while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
    return `${bytes.subarray(0, end).toString("utf8")}${note}`;
}
