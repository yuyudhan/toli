// The outbox hook: run with the receiver's printed answer once an item landed (the minute tick's delivery, a pull's
// acknowledgement, a flush). A delegation is recorded and wakes this lead (src/fleet/delegate.ts); an introduction's
// answer, what the box applied, goes on the introducer's books for `peer introduce --status` (src/peer/introducer.ts).
import { onDelegationDelivered } from "../fleet/delegate.ts";
import { noteIntroductionReply } from "../peer/introducer.ts";
import type { Delivered } from "./outbox.ts";

export function onOutboxDelivered(delivered: Delivered): void {
    if (delivered.item.kind === "delegation") onDelegationDelivered(delivered);
    else if (delivered.item.kind === "introduction") noteIntroductionReply(delivered.item, delivered.stdout);
}
