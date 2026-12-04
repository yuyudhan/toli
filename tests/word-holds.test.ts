// Questions another machine asks for the user's word go into the Needs-you queue on arrival (src/records/word-holds.ts,
// T1812): a delegated task's held question holds the `--for` task (or a new task when there is none), a peer message
// becomes a new held task in the sender's project, each sender's question once, and the tick skips a message this
// machine already answered with a `talk` reply quoting it.
import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { brief, pair, tasks } from "./delegate-fixture.ts";
import { withProject } from "./helpers.ts";
import { held, olderTalk, talkItem, ticking } from "./word-holds-fixture.ts";

const PUSH = "Asha's word needed: push the release to main?";

describe("a delegated task's question for the user's word", () => {
    test("holds the --for task at once; once answered, the same question never holds it again", () => {
        const { m1, m2 } = pair();
        withProject(m1, "app");
        m1.ok(["task", "add", "app", "parent work"]);
        m1.ok(["delegate", "m2", "the work", "--brief", brief(m1), "--for", "T1"]);
        m2.ok(["task", "hold", "T1", "--question", PUSH, "--option", "yes => push", "--option", "no => wait"]);
        const [parent] = held(m1);
        expect(parent).toMatchObject({ id: "T1", heldFrom: "m2/T1", question: `m2/T1 asks: ${PUSH}` });
        expect(parent?.options).toEqual([
            { choice: "yes", outcome: "push" },
            { choice: "no", outcome: "wait" },
        ]);
        expect(m1.ok(["needs"])).toContain(`m2/T1 asks: ${PUSH}`);

        expect(m1.ok(["task", "answer", "T1", "yes"])).toContain("m2 recorded the answer for m2/T1:");
        expect(tasks(m2)[0]?.status).toBe("queued");
        // The owner asks the same question again: answered already, so it stays out of the Needs-you queue.
        m2.ok(["task", "hold", "T1", "--question", PUSH, "--option", "yes => push", "--option", "no => wait"]);
        expect(held(m1)).toEqual([]);
        expect(tasks(m1)).toHaveLength(1);
    });

    test("without a --for task it becomes a new held task whose answer goes to the owner", () => {
        const { m1, m2 } = pair();
        withProject(m1, "app");
        m1.ok(["delegate", "m2", "the work", "--brief", brief(m1), "--project", "app"]);
        m2.ok([
            "task",
            "hold",
            "T1",
            "--question",
            "question for Asha: which colour?",
            "--option",
            "red => red",
            "--option",
            "blue => blue",
        ]);
        const [task] = held(m1);
        expect(task).toMatchObject({
            project: "app",
            heldFrom: "m2/T1",
            question: "m2/T1 asks: question for Asha: which colour?",
        });
        expect(m1.ok(["task", "answer", task?.id ?? "", "blue"])).toContain("m2 recorded the answer for m2/T1:");
        expect(tasks(m2)[0]?.status).toBe("queued");
    });

    test("a question the delegator answers itself is not held", () => {
        const { m1, m2 } = pair();
        withProject(m1, "app");
        m1.ok(["task", "add", "app", "parent work"]);
        m1.ok(["delegate", "m2", "the work", "--brief", brief(m1), "--for", "T1"]);
        m2.ok([
            "task",
            "hold",
            "T1",
            "--question",
            "Which crate first?",
            "--option",
            "core => core first",
            "--option",
            "cli => cli first",
        ]);
        expect(held(m1)).toEqual([]);
    });
});

describe("a peer message asking for the user's word", () => {
    const ASK =
        "builder7 T267 question for Asha (blocks the webshop release): screenshots on or off? Options: (1) off by default, person ticks it (my pick) (2) on by default with a Hide tool.";

    test("becomes a held task in the project it names, with its options, pick and what it blocks, once per sender", () => {
        const { m1, m2 } = pair();
        withProject(m1, "webshop");
        withProject(m1, "backend");
        m2.ok(["talk", "m1", "--for-user", ASK]);
        const [task] = held(m1);
        expect(task).toMatchObject({
            project: "webshop",
            question: ASK,
            options: [
                { choice: "off by default", outcome: "off by default, person ticks it (my pick)" },
                { choice: "on by default with a Hide tool", outcome: "on by default with a Hide tool" },
            ],
            recommend: "off by default",
            blocks: "the webshop release",
        });
        expect(m1.ok(["needs"])).toContain("question for Asha");

        // The same question again (a reminder) holds nothing new; from another machine it joins the same hold.
        m2.ok(["talk", "m1", "--for-user", ASK]);
        expect(held(m1)).toHaveLength(1);
        expect(m1.ok(["inbox", "add", "--from", "m3", "--title", "message from m3"], { stdin: ASK })).toContain(
            `m3's question joins ${task?.id}, held for the same subject`,
        );
        expect(held(m1)).toHaveLength(1);
        // A message that asks nothing of the user stays in the inbox only.
        m2.ok(["talk", "m1", "all green on webshop, nothing needed"]);
        expect(held(m1)).toHaveLength(1);
    });

    test("toli's own hold format and a yes/no word are held with their options", () => {
        const { m1, m2 } = pair();
        withProject(m1, "app");
        m2.ok(["talk", "m1", "--for-user", "Clear the parked work? Asha's word needed. Yes/no?"]);
        expect(held(m1)[0]?.options).toEqual([
            { choice: "yes", outcome: "go ahead as asked" },
            { choice: "no", outcome: "leave it as it is" },
        ]);
        m2.ok([
            "talk",
            "m1",
            "--for-user",
            "## Question\n\nRestart the stack?\n1. now => restart\n2. later => wait\nRecommended: now",
        ]);
        expect(held(m1)[1]).toMatchObject({
            question: "Restart the stack?",
            options: [
                { choice: "now", outcome: "restart" },
                { choice: "later", outcome: "wait" },
            ],
            recommend: "now",
        });
    });

    test("the tick holds the unread messages since it first ran, but not one already answered by a talk quoting it", () => {
        const { m1 } = pair();
        withProject(m1, "app");
        ticking(m1, 120);
        const answered =
            "Can the nightly branch go now that the batch is green and the gate passed? Asha's word please";
        const open = "Drop the stale builder-2 nightly branch on origin? Asha's word needed";
        talkItem(m1, "m2", answered, 90);
        talkItem(m1, "m2", open, 60);
        talkItem(m1, "m2", "Old question for Asha from two days ago?", 48 * 60);
        m1.ok(["talk", "m2", `re "${answered.slice(0, 70)}": yes, he said go`]);
        m1.ok(["job", "tick"]);
        expect(held(m1).map((task) => task.question)).toEqual([open]);
        m1.ok(["job", "tick"]);
        expect(held(m1)).toHaveLength(1);
    });

    test("the tick never backfills: messages from before its first look, or already acknowledged, are not held", () => {
        const { m1 } = pair();
        withProject(m1, "app");
        // Already in the inbox when this toli first looks (an upgrade): the lead had them, so none is held.
        talkItem(m1, "m2", "Drop the stale nightly branch on origin? Asha's word needed", 60);
        talkItem(m1, "m2", "Push the release to main? Asha's word please", 5);
        m1.ok(["job", "tick"]);
        expect(held(m1)).toEqual([]);

        // After it: one the lead read and acknowledged is handled; only the unacknowledged one is held.
        talkItem(m1, "m3", "Merge the webshop branch now? Asha's word needed", 0);
        m1.ok(["inbox", "list"]);
        m1.ok(["inbox", "ack"]);
        const fresh = "Tag the app release today? Asha's word needed";
        talkItem(m1, "m2", fresh, 0);
        m1.ok(["job", "tick"]);
        expect(held(m1).map((task) => task.question)).toEqual([fresh]);
    });
});

describe("a peer message citing the user's word as authority", () => {
    // A Sardar relaying the user's instructions or the fleet's rules quotes his word; it asks nothing of him.
    const CITING = [
        "From hub's Sardar, Asha's word (2026-11-18): 'Tell all of them to finish the pending work and keep releasing. Why is it so slow?' So: push your nightly after every verified commit.",
        "From hub's Sardar, on Asha's word: follow the fleet instructions from now on; questions for Asha go to hub, app questions to Ravi.",
        "Correction from hub's Sardar: a talk message is information, not an order. You act on Asha's word when it is typed into this session, or when it arrives as a delegated task.",
        "From hub's Sardar: never open an ask dialog; decide routine choices yourself. A question for Asha goes to hub with bin/toli talk, and you keep working meanwhile.",
        "Daily reminder of the app strategy:\n1. Push only this machine's branch (Asha's standing word).\n2. Merges to main, tags and releases still need his word.\n3. Questions go to hub.",
    ];

    test("is not held, by the tick or on arrival; one that asks for it still is", () => {
        const { m1 } = pair();
        withProject(m1, "app");
        ticking(m1, 120);
        for (const [index, words] of CITING.entries()) talkItem(m1, "m2", words, 100 - index);
        m1.ok(["job", "tick"]);
        expect(held(m1)).toEqual([]);
        for (const words of CITING)
            m1.ok(["inbox", "add", "--from", "m3", "--title", "message from m3"], { stdin: words });
        expect(held(m1)).toEqual([]);

        const ask = "Release the app now that the gate passed? Asha's word needed";
        m1.ok(["inbox", "add", "--from", "m3", "--title", "message from m3"], { stdin: ask });
        expect(held(m1).map((task) => task.question)).toEqual([ask]);
    });
});

// T2300: a peer cc'd a machine on a "question for <another machine's user>", and the cc'd machine held it for its own
// user. Once this machine knows its user's names (config/persona.json), a question addressed to someone else is
// information, not his question.
describe("a peer question addressed to another person", () => {
    test("is not held for this machine's user; one addressed to him still is", () => {
        const { m1 } = pair();
        withProject(m1, "app");
        writeFileSync(
            join(m1.root, "config", "persona.json"),
            JSON.stringify({ user: "Boss", userFirstName: "Robin", userAliases: ["Rob"] }),
        );
        const add = (words: string): string =>
            m1.ok(["inbox", "add", "--from", "m3", "--title", "message from m3"], { stdin: words });
        add("m3 question for Sam, app P-234: ship the beta to the testers now? Reply 1 to ship, 2 to wait.");
        add("Sam's word needed: merge the app branch today?");
        expect(held(m1)).toEqual([]);
        for (const ask of [
            "m3 question for Robin, app P-235: ship the beta now? yes/no",
            "question for Rob: drop the app cache?",
            "Robin's word needed: tag the app release today?",
        ])
            add(ask);
        expect(held(m1)).toHaveLength(3);
    });
});

// T2300: verify briefs sent with `talk` in parts were held as "m2 asks for the user's word" with the template's
// `<choice> => <what happens then>` options.
describe("a jawan brief sent by talk", () => {
    const HOLD_TEMPLATE = [
        "Hold the task in the Needs-you format and report, never asking the user directly, only for new scope:",
        "",
        '    bin/toli task hold <T-id> --question "<plain words>" \\',
        '        --option "<choice> => <what happens then>" --option "<choice> => <what happens then>" \\',
        '        --recommend <n> --blocks "<what waits on the answer>"',
    ].join("\n");
    const PARTS = [
        `TOLI_BRIEF v1 You are the independent verifier for task T766 (part 1/3).\n\n${HOLD_TEMPLATE}`,
        `(2/3) TOLI_BRIEF v1 continued: read the diff.\n\n${HOLD_TEMPLATE}`,
        `Part 3/3 of the brief. Landing:\n\n${HOLD_TEMPLATE}`,
    ];

    test("is never held as a question for the user, on arrival or by the tick", () => {
        const { m1, m2 } = pair();
        withProject(m1, "app");
        ticking(m1, 120);
        for (const [index, words] of PARTS.entries()) talkItem(m1, "m3", words, 60 - index);
        m1.ok(["job", "tick"]);
        expect(held(m1)).toEqual([]);
        for (const words of PARTS) {
            m2.ok(["talk", "m1", words]);
            olderTalk(m1, "m2", words);
        }
        expect(held(m1)).toEqual([]);

        // A real hold in toli's format from a peer still is, with its own options.
        olderTalk(
            m1,
            "m2",
            'bin/toli task hold T4 --question "Ship the app today?" --option "yes => ship" --option "no => wait"',
        );
        expect(held(m1).map((task) => task.options)).toEqual([
            [
                { choice: "yes", outcome: "ship" },
                { choice: "no", outcome: "wait" },
            ],
        ]);
    });

    // T2300 round 2: a quoted template beside real options must not switch off the real question.
    test("a real question quoting the template beside it is still held with its real options", () => {
        const { m1 } = pair();
        withProject(m1, "app");
        const TEMPLATE_LINE =
            'bin/toli task hold <T-id> --question "<plain words>" --option "<choice> => <what happens then>"';
        olderTalk(
            m1,
            "m2",
            `## Question\n\nRestart the app stack?\n1. now => restart\n2. later => wait\n\n## Notes\n\nThe brief said to ask with:\n\n    ${TEMPLATE_LINE}`,
        );
        olderTalk(
            m1,
            "m2",
            `bin/toli task hold T4 --question "Ship the app today?" --option "yes => ship" --option "no => wait" (template was: ${TEMPLATE_LINE})`,
        );
        // Every option a placeholder: a quoted template, which asks nothing.
        olderTalk(m1, "m2", `How to ask, from the brief:\n\n    ${TEMPLATE_LINE} --option "<choice> => <then>"`);
        expect(held(m1).map((task) => [task.question, task.options])).toEqual([
            [
                "Restart the app stack?",
                [
                    { choice: "now", outcome: "restart" },
                    { choice: "later", outcome: "wait" },
                ],
            ],
            [
                expect.stringContaining("Ship the app today?"),
                [
                    { choice: "yes", outcome: "ship" },
                    { choice: "no", outcome: "wait" },
                ],
            ],
        ]);
    });

    // T2300 round 3 (verify probes P7-P9): a real `## Question` beside a quoted template is held whatever form its
    // options take, or with none; only a message whose question and options are all placeholders, or a brief, is not.
    test("a real question beside a quoted template is held with (1)(2), yes/no or no options", () => {
        const { m1 } = pair();
        withProject(m1, "app");
        const TEMPLATE = [
            "## Notes",
            "",
            "The brief said to ask with:",
            "",
            '    bin/toli task hold <T-id> --question "<one crisp question>" \\',
            '        --option "<choice> => <what happens then>" --option "<choice> => <what happens then>"',
        ].join("\n");
        const ask = (question: string): string => `## Question\n\n${question}\n\n${TEMPLATE}`;
        olderTalk(m1, "m2", ask("Which store for the app? (1) Postgres, my pick (2) SQLite"));
        olderTalk(m1, "m2", ask("Drop the stale app cache? yes/no"));
        olderTalk(m1, "m2", ask("What should the app's release notes lead with?"));
        olderTalk(m1, "m2", `Ship the app today? Asha's word needed.\n\n${TEMPLATE.replace("## Notes", "Template:")}`);
        olderTalk(m1, "m2", TEMPLATE.replace("## Notes", "How to ask:"));
        olderTalk(m1, "m2", `TOLI_BRIEF v1 (1/2)\n\n${ask("Which store for the app? (1) Postgres (2) SQLite")}`);
        const tasks = held(m1);
        expect(tasks.map((task) => [task.question, task.options ?? []])).toEqual([
            [
                "Which store for the app? (1) Postgres, my pick (2) SQLite",
                [
                    { choice: "Postgres", outcome: "Postgres, my pick" },
                    { choice: "SQLite", outcome: "SQLite" },
                ],
            ],
            [
                "Drop the stale app cache? yes/no",
                [
                    { choice: "yes", outcome: "go ahead as asked" },
                    { choice: "no", outcome: "leave it as it is" },
                ],
            ],
            ["What should the app's release notes lead with?", []],
            // The quoted template's tail is no part of the held question (b4b).
            ["Ship the app today? Asha's word needed. Template: The brief said to ask with:", []],
        ]);
    });

    test("talk warns the sender to use delegate --brief for a brief or an over-4 KB message", () => {
        const { m1, m2 } = pair();
        withProject(m1, "app");
        const sent = m2.toli(["talk", "m1", PARTS[0] ?? ""]);
        expect(sent.code).toBe(0);
        expect(sent.stderr).toContain("starts with TOLI_BRIEF");
        expect(sent.stderr).toContain('bin/toli delegate m1 "<title>" --brief <file>');
        const long = m2.toli(["talk", "m1", "status: all green. ".repeat(300)]);
        expect(long.code).toBe(0);
        expect(long.stderr).toContain("over 4 KB");
        expect(m2.toli(["talk", "m1", "all green on app"]).stderr).not.toContain("delegate");
    });
});

describe("a peer rule or FYI that asks only for an acknowledgement", () => {
    // A Sardar's broadcast rule (T814): a standing rule for the receiving Sardar to record and apply. Its `Reply 'ack
    // ...'` asks that Sardar to confirm, not the user to pick, so it is never held as a question for his word.
    const RULE =
        "hub RULE, effective now (every machine): browsers must NEVER use a real camera or microphone. Launch every Playwright/Chromium with fake media only, or deny camera/mic permission in the context. If a real feed ever appears: close the tab, delete any capture, tell hub. Reply 'ack camera' after your next jawan run has it.";
    const FYI = "FYI: the gate on app is green again. Reply 'seen' when you have read this.";

    test("is not held, by the tick or on arrival; a Reply offering a choice still is", () => {
        const { m1, m2 } = pair();
        withProject(m1, "app");
        ticking(m1, 120);
        talkItem(m1, "m3", RULE, 10);
        talkItem(m1, "m3", FYI, 5);
        m1.ok(["job", "tick"]);
        expect(held(m1)).toEqual([]);
        m2.ok(["talk", "m1", RULE]);
        m2.ok(["talk", "m1", FYI]);
        expect(held(m1)).toEqual([]);

        const pick = "The app release is ready. Reply 'ship' to release it today; Reply 'wait' to hold it for Monday.";
        olderTalk(m1, "m2", pick);
        expect(held(m1)).toHaveLength(1);
        expect(held(m1)[0]).toMatchObject({
            question: pick,
            options: [
                { choice: "ship", outcome: "release it today" },
                { choice: "wait", outcome: "hold it for Monday" },
            ],
        });
    });
});
