// The heavy-build slots' line (docs/fleet.md "Heavy-build slots"): a waiter holds a numbered ticket in
// state/build-slots/queue/, a flock(2) on `<n>.wait`, so a waiter that dies leaves the line with it, and only the oldest
// live ticket may take a free slot (src/fleet/build-queue.ts `takeInTurn`). A waiter's number is its place in line: the
// queue's counter, past every ticket in the queue, taken once as it arrives. A waiter that gives way to a
// release-priority run keeps its ticket, naming that run in it, and is passed only while that run lasts (T2321).
import {
    closeSync,
    ftruncateSync,
    mkdirSync,
    openSync,
    readdirSync,
    readFileSync,
    unlinkSync,
    writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { paths } from "../core/paths.ts";
import { ToliError } from "../core/util.ts";
import { type Flock, LOCK_EX, LOCK_NB, LOCK_UN } from "./cargo-lock.ts";

const queueDir = (): string => join(paths.buildSlotsDir(), "queue");
const queueLockFile = (): string => join(paths.buildSlotsDir(), "queue.lock");
const TICKET = /^(\d+)\.wait$/;
const ticketFile = (seq: number): string => join(queueDir(), `${seq}.wait`);

/** A waiter's place in line: its number and the fd holding the flock on its ticket file. */
export type Ticket = { seq: number; fd: number };

/**
 * Run `body` holding the queue lock, which every ticket taken, checked or left goes through, so a ticket is never
 * seen between its file's creation and its owner's flock on it.
 */
function withQueueLock<T>(lock: Flock, body: () => T): T {
    mkdirSync(queueDir(), { recursive: true });
    const fd = openSync(queueLockFile(), "a");
    try {
        if (lock(fd, LOCK_EX) !== 0) throw new ToliError(`toli: cannot lock ${queueLockFile()}`);
        return body();
    } finally {
        closeSync(fd);
    }
}

/**
 * The next number in line, the queue lock held: past the queue's counter and past every ticket in the queue, so a lost
 * or stale counter never gives a newcomer a number ahead of a waiter's.
 */
function nextSeq(): number {
    const counter = join(queueDir(), "next");
    let text = "";
    try {
        text = readFileSync(counter, "utf8").trim();
    } catch {
        // No ticket taken yet on this machine: start at 0.
    }
    const waiting = readdirSync(queueDir()).flatMap((name) => {
        const match = TICKET.exec(name);
        return match === null ? [] : [Number(match[1]) + 1];
    });
    const seq = Math.max(/^\d+$/.test(text) ? Number(text) : 0, ...waiting);
    writeFileSync(counter, `${seq + 1}\n`);
    return seq;
}

/** A newcomer's place in line: the next number, which a waiter that asked on a build's behalf passes on (`takeTicket`). */
export function placeInLine(lock: Flock): number {
    return withQueueLock(lock, nextSeq);
}

/**
 * Join the line at `place` (the waiter's arrival number): its ticket file created, emptied (a dead owner's file may name
 * a run it gave way to) and flocked by this process. A live owner of that number (only a lost counter makes one repeat)
 * keeps it, and this waiter takes the next.
 */
export function takeTicket(lock: Flock, place: number): Ticket {
    return withQueueLock(lock, () => {
        let seq = place;
        for (;;) {
            const fd = openSync(ticketFile(seq), "a");
            if (lock(fd, LOCK_EX | LOCK_NB) === 0) {
                ftruncateSync(fd, 0);
                return { seq, fd };
            }
            closeSync(fd);
            seq = nextSeq();
        }
    });
}

/**
 * Mark `ticket` as giving way to release run `run` (its id), or as waiting for its turn again (null): while that run
 * lasts, later waiters pass it (`firstInLine`); once it ends, none passes it until its owner takes its turn back.
 */
export function giveWayInLine(ticket: Ticket, lock: Flock, run: string | null): void {
    withQueueLock(lock, () => writeFileSync(ticketFile(ticket.seq), run === null ? "" : `${run}\n`));
}

/**
 * Whether `ticket` is the oldest live one, passing every ticket that gives way to a release run `running` says still
 * runs. A ticket ahead whose owner died (its flock is free) is removed.
 */
export function firstInLine(ticket: Ticket, lock: Flock, running: (run: string) => boolean): boolean {
    return withQueueLock(lock, () => {
        const ahead = readdirSync(queueDir())
            .flatMap((name) => {
                const match = TICKET.exec(name);
                return match === null ? [] : [Number(match[1])];
            })
            .filter((seq) => seq < ticket.seq)
            .sort((a, b) => a - b);
        for (const seq of ahead) {
            let fd: number;
            try {
                fd = openSync(ticketFile(seq), "r");
            } catch {
                continue; // Left the line meanwhile.
            }
            const dead = lock(fd, LOCK_EX | LOCK_NB) === 0;
            if (dead) unlinkSync(ticketFile(seq));
            const passed = !dead && passes(fd, running);
            closeSync(fd);
            if (!dead && !passed) return false;
        }
        return true;
    });
}

/**
 * Whether a live ticket (its open file) gives way to a release run (`giveWayInLine`, its id in the file) that `running`
 * says still runs.
 */
function passes(fd: number, running: (run: string) => boolean): boolean {
    const run = readFileSync(fd, "utf8").trim();
    return run !== "" && running(run);
}

/** Leave the line: the ticket file removed and its flock released. */
export function leaveLine(ticket: Ticket, lock: Flock): void {
    withQueueLock(lock, () => {
        unlinkSync(ticketFile(ticket.seq));
        closeSync(ticket.fd);
    });
}

/**
 * Whether a build waits in line for a slot: a ticket in the queue whose owner is alive (its flock is held) and does not
 * give way to a release run that `running` says still runs.
 */
export function slotWaiters(lock: Flock, running: (run: string) => boolean): boolean {
    return withQueueLock(lock, () =>
        readdirSync(queueDir()).some((name) => {
            if (!TICKET.test(name)) return false;
            let fd: number;
            try {
                fd = openSync(join(queueDir(), name), "r");
            } catch {
                return false; // Left the line meanwhile.
            }
            const alive = lock(fd, LOCK_EX | LOCK_NB) !== 0;
            if (!alive) lock(fd, LOCK_UN);
            const waits = alive && !passes(fd, running);
            closeSync(fd);
            return waits;
        }),
    );
}
