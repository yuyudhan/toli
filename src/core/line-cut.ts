// Shortening long text for a chat message (a jawan's final output, a wake's item body) on line boundaries: a line is
// kept whole or left out, never cut inside, and the caller's marker names the file holding the whole text.

/**
 * The longest run of whole lines from the start of `text` within `limit` characters; null when it fits as is. Empty
 * when even the first line is longer than `limit`.
 */
export function headLines(text: string, limit: number): string | null {
    if (text.length <= limit) return null;
    const end = text.lastIndexOf("\n", limit);
    return end === -1 ? "" : text.slice(0, end);
}

/**
 * The longest run of whole lines from the end of `text` within `limit` characters; null when it fits as is. Empty when
 * even the last line is longer than `limit`.
 */
export function tailLines(text: string, limit: number): string | null {
    if (text.length <= limit) return null;
    const start = text.indexOf("\n", text.length - limit - 1);
    return start === -1 ? "" : text.slice(start + 1);
}
