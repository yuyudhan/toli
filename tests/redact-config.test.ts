import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createRedactor } from "../src/jawans/redact.ts";
import { exactValueSets, parseRedactConfig, secretValues } from "../src/jawans/redact-config.ts";
import { tempDir } from "./helpers.ts";
import { FAKE } from "./redact-fixture.ts";

const ACCOUNT = {
    role: "acmecorp-staging-readonly",
    admin: "Administrator",
    email: "ana.lopez@example.test",
    url: "https://staging.example.test/api/v2",
    password: FAKE.password,
    apiKey: FAKE.apiKey,
};

describe("secretValues: only values that look like secrets become exact rules", () => {
    test("a trusted JSON file gives its secrets, not its role names, emails or URLs", () => {
        expect(secretValues(JSON.stringify(ACCOUNT), true).sort()).toEqual([FAKE.apiKey, FAKE.password].sort());
    });

    test("a trusted env-style file gives the same", () => {
        const text = Object.entries(ACCOUNT)
            .map(([key, value]) => `${key.toUpperCase()}=${value}`)
            .join("\n");
        expect(secretValues(text, true).sort()).toEqual([FAKE.apiKey, FAKE.password].sort());
    });

    test("a .env file gives only credential-named values that look like secrets", () => {
        const text = `APP_ROLE=${ACCOUNT.role}\nFORGE_API_TOKEN=${FAKE.apiKey}\nDB_PASSWORD=${ACCOUNT.admin}\nOTHER=${FAKE.password}\n`;
        expect(secretValues(text, false)).toEqual([FAKE.apiKey]);
    });

    test("an ordinary line of a log is not masked by the rules built from such a file", () => {
        const secretsDir = tempDir("secrets");
        writeFileSync(join(secretsDir, "account.json"), JSON.stringify(ACCOUNT));
        const redact = createRedactor({
            exact: exactValueSets(parseRedactConfig({ secretsDirs: [secretsDir] }), tempDir("root")),
        });
        const ordinary = `assume ${ACCOUNT.role} as ${ACCOUNT.email} at ${ACCOUNT.url} (${ACCOUNT.admin})`;
        expect(redact(ordinary)).toBe(ordinary);
        expect(redact(`pw ${FAKE.password}`)).not.toContain(FAKE.password);
    });
});

describe("exactValueSets: unreadable paths", () => {
    test("an unreadable folder under a secrets dir is skipped and named, not thrown", () => {
        const secretsDir = tempDir("secrets");
        writeFileSync(join(secretsDir, "ok.json"), JSON.stringify({ key: FAKE.apiKey }));
        const locked = join(secretsDir, "locked");
        mkdirSync(locked);
        writeFileSync(join(locked, "hidden.json"), JSON.stringify({ key: FAKE.password }));
        chmodSync(locked, 0o000);
        try {
            const unreadable: string[] = [];
            const sets = exactValueSets(parseRedactConfig({ secretsDirs: [secretsDir] }), tempDir("root"), unreadable);
            expect(sets).toEqual([{ name: "file-value", values: [FAKE.apiKey] }]);
            expect(unreadable).toEqual([locked]);
        } finally {
            chmodSync(locked, 0o700);
        }
    });

    test("an unreadable file is named too", () => {
        const secretsDir = tempDir("secrets");
        const file = join(secretsDir, "closed.json");
        writeFileSync(file, JSON.stringify({ key: FAKE.apiKey }));
        chmodSync(file, 0o000);
        try {
            const unreadable: string[] = [];
            expect(
                exactValueSets(parseRedactConfig({ secretsDirs: [secretsDir] }), tempDir("root"), unreadable),
            ).toEqual([]);
            expect(unreadable).toEqual([file]);
        } finally {
            chmodSync(file, 0o600);
        }
    });
});
