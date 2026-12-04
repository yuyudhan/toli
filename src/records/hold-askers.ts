// Answering a hold answers every machine that asked it (docs/sardars.md "Questions for the user"): a question several
// peers asked is held once (src/records/word-holds.ts), each further asker recorded on the task (`askedBy`). The
// user's one `task answer` goes to each of them: a peer by a `talk` quoting the question, a delegated task (its fleet
// id) as its owner's answer (`task answer <owner>/T<n>`), so no lead has to pass it on by hand.
import { loadMachine } from "../core/config.ts";
import { out, warn } from "../core/util.ts";
import { talkTo } from "../fleet/talk.ts";
import { forwardEscalatedAnswer } from "./delegated-answer.ts";
import { collapse } from "./word-question.ts";

/** At most this much of the question is quoted in the answer a peer gets. */
const QUOTED_MAX = 200;

/**
 * Send `reply`, the user's answer to `question`, to each machine in `askedBy` but `heldFrom` (whose answer goes by
 * `task escalate`'s forward). A send that fails is warned with the command to send it by hand; the rest still go.
 */
export function answerAskers(askedBy: string[], heldFrom: string | undefined, question: string, reply: string): void {
    const self = loadMachine().name;
    const quoted = collapse(question).slice(0, QUOTED_MAX);
    for (const asker of askedBy) {
        if (asker === heldFrom) continue;
        if (asker.includes("/")) {
            try {
                forwardEscalatedAnswer(asker, reply);
            } catch (error) {
                warn(error instanceof Error ? error.message : String(error));
            }
            continue;
        }
        const words = `The user's answer to your question "${quoted}": ${reply}`;
        try {
            out(`answer sent to ${asker}: ${talkTo(self, asker, words)}`);
        } catch (error) {
            warn(
                `answer not sent to ${asker} (${error instanceof Error ? error.message : String(error)}): bin/toli talk ${asker} "${words}"`,
            );
        }
    }
}
