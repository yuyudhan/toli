// What a `talk` message is for (docs/sardars.md "Questions for the user"): `sardar`, the default, is a status ask, a
// chase, an order or news for the receiving machine's lead, who answers it with `talk` or does it, and never holds it
// for the user; `user-question` (`talk --for-user`) asks for the receiving machine's user's word, and toli holds it in
// the Needs-you queue on arrival. talk writes the kind as a `- kind:` footer line; a message from a toli before the
// kind existed has none.

export type TalkKind = "sardar" | "user-question";

/** The footer line naming `kind`, with what the receiving lead does with the message. */
export function kindLine(kind: TalkKind, from: string): string {
    return kind === "user-question"
        ? "- kind: user-question (asks for this machine's user's word: toli holds it in `bin/toli needs`)"
        : `- kind: sardar (for this machine's lead: answer it with \`bin/toli talk ${from}\` or do it; never a hold for the user)`;
}

/** The kind a stored message or `talk` body names (its last `- kind:` line, the footer talk wrote), else null. */
export function talkKind(body: string): TalkKind | null {
    const kinds = [...body.matchAll(/^- kind: (sardar|user-question)\b/gm)];
    return (kinds.at(-1)?.[1] as TalkKind | undefined) ?? null;
}
