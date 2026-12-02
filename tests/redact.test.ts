import { describe, expect, test } from "bun:test";
import { createRedactor, mask, RedactStream, redact } from "../src/jawans/redact.ts";
import { pumpRedacted } from "../src/jawans/redact-pump.ts";
import { FAKE, LEAKY, ORDINARY, PEM } from "./redact-fixture.ts";

/** Feed `text` through a stream in `size`-char chunks and return everything it emitted. */
function streamed(text: string, size: number, redactor = redact): string {
    const stream = new RedactStream(redactor);
    let out = "";
    for (let at = 0; at < text.length; at += size) out += stream.push(text.slice(at, at + size));
    return out + stream.flush();
}

describe("redact: secret-shaped values", () => {
    for (const { line, secret, rule } of LEAKY) {
        test(`${rule}: ${line.slice(0, 28)}…`, () => {
            const masked = redact(line);
            expect(masked).not.toContain(secret);
            expect(masked).toContain(mask(rule));
        });
    }

    test("a JSON listing keeps its keys and masks the password and api_key values", () => {
        const listing = JSON.stringify(
            [{ id: 1, user: "ana", password: FAKE.password, api_key: FAKE.apiKey, role: "admin" }],
            null,
            2,
        );
        expect(redact(listing)).toBe(
            [
                "[",
                "  {",
                '    "id": 1,',
                '    "user": "ana",',
                `    "password": "${mask("secret-field")}",`,
                `    "api_key": "${mask("secret-field")}",`,
                '    "role": "admin"',
                "  }",
                "]",
            ].join("\n"),
        );
    });

    test("a bearer header keeps its scheme and names the rule", () => {
        expect(redact(`Authorization: Bearer ${FAKE.bearer}`)).toBe(
            `Authorization: Bearer ${mask("authorization-header")}`,
        );
        expect(redact(`got Bearer ${FAKE.bearer} back`)).toBe(`got Bearer ${mask("bearer-token")} back`);
    });

    test("a private key block, one line or many, is masked from BEGIN through END", () => {
        expect(redact(`before\n${PEM}\nafter`)).toBe(`before\n${mask("private-key")}\nafter`);
        const oneLine = JSON.stringify({ private_key: `${PEM}\n`, client_email: "svc@example.test" });
        const masked = redact(oneLine);
        expect(masked).not.toContain(FAKE.pemBody.slice(0, 32));
        expect(masked).toContain("client_email");
    });

    test("an unfinished private key block is masked to the end of the text", () => {
        const cut = PEM.split("\n").slice(0, 3).join("\n");
        expect(redact(`x\n${cut}`)).toBe(`x\n${mask("private-key")}`);
    });

    test("a URL's password is masked, its user and host stay", () => {
        expect(redact(`postgres://app:${FAKE.dbPassword}@db.internal:5432/main`)).toBe(
            `postgres://app:${mask("url-credentials")}@db.internal:5432/main`,
        );
    });

    test("masking twice changes nothing", () => {
        const all = [...LEAKY.map((entry) => entry.line), PEM].join("\n");
        const once = redact(all);
        expect(redact(once)).toBe(once);
    });
});

describe("redact: ordinary output is unchanged", () => {
    for (const sample of ORDINARY) {
        test(JSON.stringify(sample).slice(0, 50), () => {
            expect(redact(sample)).toBe(sample);
        });
    }

    test("short quoted values and placeholders under secret-looking keys stay", () => {
        const samples = ['"token": "abc"', "password=$PASSWORD", `secret: "$${"{SECRET}"}"`, 'api_key: "<redacted>"'];
        for (const sample of samples) expect(redact(sample)).toBe(sample);
    });
});

describe("redact: key names", () => {
    test("a counter keyed `*_tokens` keeps its number, a credential `token` key does not", () => {
        const counters = '"input_tokens": 12345678, "cache_creation_input_tokens": 40000000, max_tokens=99999999';
        expect(redact(counters)).toBe(counters);
        expect(redact(`refresh_token: ${FAKE.apiKey}`)).toBe(`refresh_token: ${mask("secret-field")}`);
        expect(redact(`access_tokens=${FAKE.apiKey}`)).toBe(`access_tokens=${mask("secret-field")}`);
    });

    test("`pass`, `pwd` and `auth` are keys on their own, after a separator or a camel-case hump, not inside a word", () => {
        for (const key of ["pass", "db_pass", "dbPass", "DB_PWD", "pwd", "auth", "basicAuth"])
            expect(redact(`${key}: ${FAKE.password}`)).toBe(`${key}: ${mask("secret-field")}`);
        for (const key of ["bypass", "compass", "oauth", "author"]) {
            const line = `${key}: ${FAKE.password}`;
            expect(redact(line)).toBe(line);
        }
    });

    test("a value with no digit is masked for a credential key, a code identifier or a status word is not", () => {
        expect(redact(`password: ${FAKE.plain}`)).toBe(`password: ${mask("secret-field")}`);
        const code = [
            "password: getPassword",
            "token = nextToken(stream)",
            "secret: token_expired",
            "password: invalid",
        ];
        for (const line of code) expect(redact(line)).toBe(line);
    });

    test("a secret flag is masked as a whole word, not as the tail of a longer flag or word", () => {
        expect(redact(`run --token ${FAKE.password} now`)).toBe(`run --token ${mask("cli-secret-flag")} now`);
        expect(redact(`--client-secret ${FAKE.password}`)).toBe(`--client-secret ${mask("cli-secret-flag")}`);
        for (const line of [
            `run --max-token ${FAKE.password}`,
            `x--token ${FAKE.password}`,
            `---password ${FAKE.password}`,
        ])
            expect(redact(line)).toBe(line);
    });

    test("a keychain command's `-w` value is masked, a Freshdesk key there by its own rule", () => {
        const store = (value: string): string => `security add-generic-password -U -a ana -s freshdesk -w '${value}'`;
        expect(redact(store(FAKE.freshdesk))).toBe(store(mask("freshdesk-api-key")));
        expect(redact(store(FAKE.freshdeskClassic))).toBe(store(mask("keychain-password")));
    });
});

describe("RedactStream", () => {
    const text = [
        ...LEAKY.map((entry) => entry.line),
        ...ORDINARY.filter((sample) => !sample.includes("\r")),
        PEM,
        `tail ${FAKE.apiKey}`,
    ].join("\n");

    test("any chunking gives what masking the whole text gives", () => {
        const whole = redact(text);
        for (const size of [1, 2, 3, 7, 16, 61, 500]) expect(streamed(text, size)).toBe(whole);
    });

    test("a secret split across two chunks is caught", () => {
        const line = `  "password": "${FAKE.password}",\n`;
        for (let cut = 1; cut < line.length; cut++) {
            const stream = new RedactStream(redact);
            const out = stream.push(line.slice(0, cut)) + stream.push(line.slice(cut)) + stream.flush();
            expect(out).not.toContain(FAKE.password);
            expect(out).toContain(mask("secret-field"));
        }
    });

    test("a private key block spanning chunks is held back whole", () => {
        const stream = new RedactStream(redact);
        const lines = `${PEM}\nnext line\n`.split(/(?<=\n)/);
        let out = "";
        for (const line of lines) out += stream.push(line);
        out += stream.flush();
        expect(out).toBe(`${mask("private-key")}\nnext line\n`);
    });

    test("an incomplete trailing line is held until its line ends or the stream does", () => {
        const stream = new RedactStream(redact);
        expect(stream.push("first\nsecond, no newline")).toBe("first\n");
        expect(stream.push(" yet")).toBe("");
        expect(stream.flush()).toBe("second, no newline yet");
        expect(stream.flush()).toBe("");
    });

    test("a very long line without a newline is released in pieces, not held forever", () => {
        const stream = new RedactStream(redact);
        const word = "lorem ";
        let out = "";
        for (let index = 0; index < 40; index++) out += stream.push(word.repeat(2_000));
        expect(out.length).toBeGreaterThan(0);
        out += stream.flush();
        expect(out).toBe(word.repeat(80_000));
    });

    test("a private key that never ends is masked and its body never leaks", () => {
        const stream = new RedactStream(redact);
        const body = FAKE.pemBody.repeat(1_000);
        let out = stream.push(`${PEM.split("\n")[0]}\n`);
        for (let index = 0; index < 20; index++) out += stream.push(`${body}\n`);
        out += stream.flush();
        expect(out).toBe(mask("private-key"));
    });
});

describe("pumpRedacted", () => {
    const toStream = (...chunks: Uint8Array[]): ReadableStream<Uint8Array> =>
        new ReadableStream({
            start(controller) {
                for (const chunk of chunks) controller.enqueue(chunk);
                controller.close();
            },
        });

    test("bytes that are not UTF-8 pass through untouched", async () => {
        const raw = Uint8Array.from([0x68, 0x69, 0xff, 0xfe, 0x0a, 0xc3, 0x28, 0x0a, 0x80]);
        const got: Buffer[] = [];
        await pumpRedacted(toStream(raw.slice(0, 3), raw.slice(3)), (bytes) => got.push(Buffer.from(bytes)));
        expect(Buffer.concat(got).equals(Buffer.from(raw))).toBe(true);
    });

    test("masks a secret split across chunks and flushes the last line", async () => {
        const text = Buffer.from(`ok\n"password": "${FAKE.password}"`);
        const got: Buffer[] = [];
        await pumpRedacted(toStream(text.subarray(0, 15), text.subarray(15)), (bytes) => got.push(Buffer.from(bytes)));
        expect(Buffer.concat(got).toString()).toBe(`ok\n"password": "${mask("secret-field")}"`);
    });
});

describe("redact: speed", () => {
    const log = Array.from(
        { length: 60_000 },
        (_, index) =>
            `2026-11-27T10:${String(index % 60).padStart(2, "0")}:00Z INFO worker-${index % 7} handled request ${index} in ${index % 90}ms path=/api/items/${index} status=200 token_count=${index % 5}`,
    ).join("\n");

    test("several MB of ordinary log text pass in well under two seconds", () => {
        expect(log.length).toBeGreaterThan(5_000_000);
        const started = performance.now();
        const out = redact(log);
        const seconds = (performance.now() - started) / 1000;
        expect(out).toBe(log);
        expect(seconds).toBeLessThan(2);
    });

    test("so does the same text through a stream in 64 KB chunks", () => {
        const started = performance.now();
        const out = streamed(log, 65_536);
        const seconds = (performance.now() - started) / 1000;
        expect(out).toBe(log);
        expect(seconds).toBeLessThan(2.5);
    });

    test("and text full of secret-looking keys", () => {
        const noisy = Array.from(
            { length: 40_000 },
            (_, index) =>
                `{"token_type":"bearer","expires_in":${index},"password_policy":"strict","note":"secrets are in the vault"}`,
        ).join("\n");
        const started = performance.now();
        const out = redact(noisy);
        expect(performance.now() - started).toBeLessThan(2_000);
        expect(out).toBe(noisy);
    });
});

describe("createRedactor: extra rules and exact values", () => {
    test("an extra named rule masks its match", () => {
        const custom = createRedactor({
            rules: [{ name: "ticket-key", pattern: /\bINT-\d{6}\b/dg, group: 0 }],
        });
        expect(custom("see INT-123456 and INT-12")).toBe(`see ${mask("ticket-key")} and INT-12`);
    });

    test("an exact value is masked wherever it appears, under its rule name", () => {
        const custom = createRedactor({ exact: [{ name: "file-value", values: [FAKE.password, FAKE.apiKey] }] });
        expect(custom(`plain ${FAKE.password} text ${FAKE.apiKey}`)).toBe(
            `plain ${mask("file-value")} text ${mask("file-value")}`,
        );
        expect(custom(custom(`x ${FAKE.password}`))).toBe(`x ${mask("file-value")}`);
    });
});
