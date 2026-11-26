import { describe, expect, test } from "bun:test";
import { looksLikeSecret } from "../src/jawans/secret-shape.ts";
import { FAKE } from "./redact-fixture.ts";

const j = (...parts: string[]): string => parts.join("");

describe("looksLikeSecret: what may become an exact-value rule", () => {
    test("random-looking values do", () => {
        const secrets = [
            FAKE.password,
            FAKE.apiKey,
            FAKE.clientSecret,
            FAKE.bearer,
            FAKE.basic,
            FAKE.dbPassword + FAKE.clientSecret,
            j("9f86d081884c7d659a2feaa0", "c55ad015a3bf4f1b2b0b822cd15d6c15"),
            j("a1B2c3D4e5F6", "g7H8i9J0k1L2m3N4o5P6"),
            j("postgres://app:", FAKE.dbPassword, "@db.internal:5432/main"),
        ];
        for (const secret of secrets) expect(looksLikeSecret(secret)).toBe(true);
    });

    test("role names, emails and URLs without credentials do not", () => {
        const ordinary = [
            "acmecorp-staging-readonly",
            "staging_readonly_role",
            "Admin_Role_2",
            "my.service.account",
            "readOnlyRoleName",
            "ana.lopez@example.test",
            "https://staging.example.test/api/v2/items?limit=10",
            "ssh://git@example.test/org/repo.git",
            "db.staging.internal.example.test",
            "ec2-12-34-56-78.compute-1.amazonaws.com",
            "/Users/someone/code/toli/config",
            "~/.config/toli-secrets/team.json",
            "1234567890123456",
            "administrators-only",
        ];
        for (const value of ordinary) expect(looksLikeSecret(value)).toBe(false);
    });

    test("UUIDs and ISO dates or timestamps do not (ids and `token_expires_utc`, not secrets)", () => {
        const ids = [
            "123e4567-e89b-42d3-a456-426614174000",
            "123E4567-E89B-42D3-A456-426614174000",
            "2026-11-27T10:15:30Z",
            "2026-11-27T10:15:30.123+05:30",
            "2026-11-27 10:15:30",
            "2026-11-27",
        ];
        for (const value of ids) expect(looksLikeSecret(value)).toBe(false);
        // A token that merely contains a UUID or date is still judged on its own shape.
        expect(looksLikeSecret(`${FAKE.apiKey}-123e4567-e89b-42d3-a456-426614174000`)).toBe(true);
    });

    test("short values, booleans and placeholders do not", () => {
        for (const value of ["p4ssW0rdXy", "", "true", "localhost", "${API_KEY_VALUE_HERE}", "<your-api-key-here>"])
            expect(looksLikeSecret(value)).toBe(false);
    });

    test("a multi-line or oversized value does not", () => {
        expect(looksLikeSecret(`${FAKE.apiKey}\n${FAKE.password}`)).toBe(false);
        expect(looksLikeSecret(FAKE.apiKey.repeat(400))).toBe(false);
    });

    test("is deterministic", () => {
        for (const value of [FAKE.apiKey, "acmecorp-staging-readonly"])
            expect(looksLikeSecret(value)).toBe(looksLikeSecret(value));
    });
});
