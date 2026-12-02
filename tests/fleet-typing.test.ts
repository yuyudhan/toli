import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { LEAD_PANES_SH, parseSections } from "../src/fleet/machine-script.ts";
import { SAY_SEND_SECONDS, type SayOptions, sayResult, sayScript } from "../src/fleet/say.ts";
import { type StartOptions, startScript } from "../src/fleet/start.ts";
import { SPECS } from "../src/harness/harness.ts";
import { sandbox } from "./helpers.ts";

// What `fleet say` and `fleet start` type into a lead's tmux pane, against a fake tmux.
describe("typing into a lead in tmux", () => {
    // What a pane in the toli root shows: a shell whose prompt draws its own bar line (powerline themes do), and the
    // same pane once omp has drawn its status bar below it.
    const SHELL_SCREEN = " ~/code/toli ────────────────\n❯ omp";
    const OMP_SCREEN = `${SHELL_SCREEN}\n Opus · ~/code/toli ──────────────── 5%\n╰─`;
    // A Claude Code lead started by its command line (no `drawnInput`: that echo is how its pane counts as drawn).
    const CLAUDE_SCREEN = " ~/code/toli ────────────────\n❯ claude\n╭────────────────╮\n│ >              │";

    // A fake tmux: one lead pane running `harness` in the toli root, or none. The pane shows `initial` (OMP_SCREEN
    // with a harness, SHELL_SCREEN without), which becomes `launched` once a command line is submitted with Enter
    // (unless null), and below it an input still holding `held.text` until Ctrl+S was pressed `held.presses` times.
    // `display -p '#{pane_current_command}'` answers the pane's foreground process: `foreground` one answer per call
    // (the last one repeats; default the harness, or the shell `zsh` without one), and after a command line is
    // submitted with Enter, `afterLaunch` (default the command it launched). Every send-keys call's arguments are
    // recorded one line each.
    type FakePane = {
        launched?: string | null;
        initial?: string;
        held?: { text: string; presses: number };
        foreground?: string[];
        afterLaunch?: string[];
    };
    function fakeTmux(
        harness: string | null,
        pane: FakePane = {},
    ): { run: (script: string) => string[]; output: () => string } {
        const box = sandbox();
        const root = Bun.spawnSync(["pwd", "-P"], { cwd: box.root }).stdout.toString().trim();
        const log = `${box.root}/keys.log`;
        const screen = `${box.root}/screen`;
        const next = `${box.root}/launched`;
        const front = `${box.root}/foreground`;
        const launched = pane.launched === undefined ? OMP_SCREEN : pane.launched;
        writeFileSync(screen, pane.initial ?? (harness === null ? SHELL_SCREEN : OMP_SCREEN));
        if (launched !== null) writeFileSync(next, launched);
        writeFileSync(front, `${(pane.foreground ?? [harness ?? "zsh"]).join("\n")}\n`);
        const list = harness === null ? ":" : `printf '%s\\n' '%1|lead:toli|${harness}|${root}|11'`;
        const held =
            pane.held === undefined
                ? ""
                : `; n=$(grep -c 'C-s$' '${log}' 2>/dev/null); [ "\${n:-0}" -lt ${pane.held.presses} ] && printf '╰─ %s\\n' '${pane.held.text}'`;
        const relaunch =
            pane.afterLaunch === undefined
                ? `printf '%s\\n' "$*" | awk '{ print $(NF - 1) }' > '${front}'`
                : `printf '%s\\n' ${pane.afterLaunch.map((name) => `'${name}'`).join(" ")} > '${front}'`;
        box.stub(
            "tmux",
            [
                'case "$1" in',
                `  list-panes) ${list} ;;`,
                "  has-session) exit 1 ;;",
                `  capture-pane) cat '${screen}'${held}; : ;;`,
                `  display) head -n 1 '${front}'; [ "$(wc -l < '${front}')" -gt 1 ] && sed -i.bak 1d '${front}'; : ;;`,
                `  send-keys) shift; printf '%s\\n' "$*" >> '${log}'`,
                `    case "$*" in *" Enter") [ -f '${next}' ] && cp '${next}' '${screen}'; ${relaunch} ;; esac ;;`,
                "esac",
            ].join("\n"),
        );
        box.stub("sleep", ":");
        let stdout = "";
        return {
            run: (script) => {
                const result = Bun.spawnSync(["sh", "-c", script], {
                    cwd: box.root,
                    env: { ...process.env, PATH: `${box.stubs}:/usr/bin:/bin` },
                });
                expect(result.exitCode).toBe(0);
                stdout = result.stdout.toString();
                return existsSync(log) ? readFileSync(log, "utf8").trimEnd().split("\n") : [];
            },
            output: () => stdout,
        };
    }
    const say = (options: Partial<SayOptions>): SayOptions => ({
        text: "hello",
        key: null,
        os: null,
        waitSeconds: 0,
        ...options,
    });
    const start = (options: Partial<StartOptions>): StartOptions => ({
        session: "toli",
        window: "lead",
        harness: "omp",
        key: null,
        message: "hi",
        attach: null,
        os: null,
        ...options,
    });

    test("say waits for a ready lead only what --wait leaves after typing and confirming (T2086)", () => {
        expect(sayScript(say({ waitSeconds: 60 }))).toContain(`deadline=$(( $(date +%s) + ${60 - SAY_SEND_SECONDS} ))`);
        expect(sayScript(say({ waitSeconds: 3 }))).toContain("deadline=$(( $(date +%s) + 0 ))");
    });

    test("say submits into an omp lead with Ctrl+S, the fleet's omp submit key, never Ctrl+Q or Enter (T2086)", () => {
        expect(SPECS.omp.submitKey).toBe("C-s");
        expect(fakeTmux("omp").run(sayScript(say({})))).toEqual(["-t %1 -l hello", "-t %1 C-s"]);
    });

    test("say keeps Enter for a harness that submits on it, and --key overrides any default (T1960)", () => {
        expect(fakeTmux("claude", { initial: CLAUDE_SCREEN }).run(sayScript(say({})))).toEqual([
            "-t %1 -l hello",
            "-t %1 Enter",
        ]);
        expect(fakeTmux("omp").run(sayScript(say({ key: "M-Enter" })))).toEqual(["-t %1 -l hello", "-t %1 M-Enter"]);
    });

    test("start launches the harness with Enter and submits the first message with its submit key (T2086)", () => {
        expect(fakeTmux(null).run(startScript(start({})))).toEqual([
            "-t toli:lead omp Enter",
            "-t toli:lead -l hi",
            "-t toli:lead C-s",
        ]);
        expect(fakeTmux(null, { launched: CLAUDE_SCREEN }).run(startScript(start({ harness: "claude" })))).toEqual([
            "-t toli:lead claude Enter",
            "-t toli:lead -l hi",
            "-t toli:lead Enter",
        ]);
    });

    test("start never types into a pane whose only bar is the shell prompt's own line (T2086)", () => {
        const tmux = fakeTmux(null, { launched: null });
        expect(tmux.run(startScript(start({})))).toEqual(["-t toli:lead omp Enter"]);
        expect(tmux.output()).toContain("@@failed omp drew no status bar in 90 s in toli:lead");
    }, 30_000);

    test("start presses the submit key again while omp, drawn but still starting, holds the message (T2086)", () => {
        const tmux = fakeTmux(null, { held: { text: "hi", presses: 2 } });
        expect(tmux.run(startScript(start({})))).toEqual([
            "-t toli:lead omp Enter",
            "-t toli:lead -l hi",
            "-t toli:lead C-s",
            "-t toli:lead C-s",
        ]);
        expect(tmux.output()).toBe("@@started toli:lead\n");
    });

    // omp exits at once (its sign-in service unreachable at boot, T4600): the pane is back at the shell, whose fresh
    // prompt draws a bar line below the echoed `omp`. Typing there would hand the message to the shell.
    const EXITED_SCREEN = `${SHELL_SCREEN}\nauth broker unreachable\n ~/code/toli ────────────────\n❯`;

    test("start never types into a pane whose harness exited back to the shell, and says so (T4600)", () => {
        const tmux = fakeTmux(null, { launched: EXITED_SCREEN, afterLaunch: ["zsh"] });
        expect(tmux.run(startScript(start({})))).toEqual(["-t toli:lead omp Enter"]);
        expect(tmux.output()).toBe(
            "@@failed omp is not running in toli:lead: the shell zsh is in front, so nothing was typed\n",
        );
    });

    test("say never types into a lead pane whose harness exited back to the shell (T4600)", () => {
        const tmux = fakeTmux("omp", { foreground: ["zsh"] });
        expect(tmux.run(sayScript(say({})))).toEqual([]);
        expect(tmux.output()).toBe("@@none\n");
    });

    test("say stops typing when the harness exits between finding its pane and sending, and alerts (T4600)", () => {
        const tmux = fakeTmux("omp", { foreground: ["omp", "-zsh"] });
        expect(tmux.run(sayScript(say({})))).toEqual([]);
        const outcome = sayResult({ machine: "x", local: false, ok: true, sections: parseSections(tmux.output()) });
        expect(outcome).toEqual({
            machine: "x",
            status: "fail",
            outcome: "harness not running",
            detail: "lead:toli: the shell zsh is in front of omp, so nothing was sent",
        });
    });

    test("say never types into a lead pane that shows only the shell prompt's bar: its harness is still starting (T2086)", () => {
        const tmux = fakeTmux("omp", { launched: null, initial: SHELL_SCREEN });
        expect(tmux.run(sayScript(say({})))).toEqual([]);
        expect(tmux.output()).toBe("@@none\n");
    });

    // No pane line ends in the bare word `omp`: the lead was started as `omp -c`, or its command line scrolled off.
    // Only omp's own bottom (its bar line, then its input line `╰─`) counts then, never a bar line anywhere.
    test("say without the harness's command line on screen never takes a prompt's bar for omp's (T2086)", () => {
        const prompts = [
            " ~/code/toli ────────────────\n❯ omp -c",
            "╭─ ~/code/toli ────────────────\n╰─❯ omp -c",
            " ~/code/toli ────────────────\n❯",
        ];
        for (const initial of prompts) {
            const tmux = fakeTmux("omp", { launched: null, initial });
            expect(tmux.run(sayScript(say({})))).toEqual([]);
            expect(tmux.output()).toBe("@@none\n");
        }
        const drawn = [
            "❯ omp -c\n Opus · ~/code/toli ──────────────── 5%\n╰─",
            " earlier output\n Opus · ~/code/toli ──────────────── 5%\n╰─ half-typed",
        ];
        for (const initial of drawn)
            expect(fakeTmux("omp", { launched: null, initial }).run(sayScript(say({})))).toEqual([
                "-t %1 -l hello",
                "-t %1 C-s",
            ]);
    });

    test("say presses the submit key until the text leaves the input, and fails when it never does (T2086)", () => {
        const later = fakeTmux("omp", { held: { text: "hello", presses: 2 } });
        expect(later.run(sayScript(say({ waitSeconds: 60 })))).toEqual(["-t %1 -l hello", "-t %1 C-s", "-t %1 C-s"]);
        expect(later.output()).not.toContain("@@pending");
        const never = fakeTmux("omp", { held: { text: "hello", presses: 99 } });
        expect(never.run(sayScript(say({ waitSeconds: 1 })))).toEqual(["-t %1 -l hello", "-t %1 C-s"]);
        const outcome = sayResult({ machine: "x", local: false, ok: true, sections: parseSections(never.output()) });
        expect(outcome.outcome).toBe("typed, not submitted");
        expect(outcome.status).toBe("fail");
    });
});

describe("lead panes", () => {
    test("a harness pane in the toli root counts, also when a runtime runs the harness's script", () => {
        const box = sandbox();
        const root = Bun.spawnSync(["pwd", "-P"], { cwd: box.root }).stdout.toString().trim();
        box.stub(
            "tmux",
            [
                "printf '%s\\n'",
                `  '%1|lead:main|omp|${root}|11'`,
                `  '%2|lead:bun|bun|${root}|22'`,
                `  '%3|other:bun|bun|${root}|33'`,
                `  '%4|lead:elsewhere|omp|/tmp|44'`,
                `  '%5|lead:shell|zsh|${root}|55'`,
            ].join(" \\\n"),
        );
        box.stub("ps", "printf '%s\\n' '22 bun /home/u/.bun/bin/omp' '33 bun /srv/app/server.js'");
        const result = Bun.spawnSync(["sh", "-c", `${LEAD_PANES_SH}\nlead_panes`], {
            cwd: box.root,
            env: { ...process.env, PATH: `${box.stubs}:/usr/bin:/bin` },
        });
        expect(result.stdout.toString()).toBe("%1|lead:main|omp\n%2|lead:bun|omp\n");
    });
});
