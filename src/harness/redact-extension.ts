// A redaction-only omp extension, for the headless omp runs that work outside toli's folder (src/harness/omp-args.ts
// passes it with `-e`): they do not discover .omp/extensions/toli.ts, which carries the same hook for the lead and for
// jawans in toli's own folder. It registers omp's `tool_result` hook and nothing else, so a command's output is masked
// (src/jawans/redact.ts) before omp records it in its session log. On an error omp passes the unmasked result on.
import { registerToolRedaction, type ToolResultHost } from "./tool-redact.ts";

export default function redactExtension(pi: ToolResultHost): void {
    registerToolRedaction(pi);
}
