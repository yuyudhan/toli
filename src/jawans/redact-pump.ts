// Redacting a byte stream on its way to a log (and, for `bin/toli exec`, to the caller). Bytes are viewed as latin1, which
// maps every byte to one character and back, so text that is not UTF-8 (or a multibyte character cut by a chunk edge)
// passes unchanged; the secret shapes are ASCII, so the view loses nothing.

import { type Redactor, RedactStream } from "./redact.ts";
import { loadRedactor } from "./redact-config.ts";

/** Read `source` to its end, handing `write` the masked bytes: whole lines as they complete, the rest at the end. */
export async function pumpRedacted(
    source: AsyncIterable<Uint8Array>,
    write: (bytes: Buffer) => void,
    redactor: Redactor = loadRedactor(),
): Promise<void> {
    const stream = new RedactStream(redactor);
    const emit = (text: string): void => {
        if (text !== "") write(Buffer.from(text, "latin1"));
    };
    try {
        for await (const chunk of source)
            emit(stream.push(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).toString("latin1")));
    } catch (error) {
        // A source destroyed by its owner (redact-run.ts, once the pipes' grace after the harness exit is over) ends so.
        if ((error as NodeJS.ErrnoException).code !== "ERR_STREAM_PREMATURE_CLOSE") throw error;
    }
    emit(stream.flush());
}
