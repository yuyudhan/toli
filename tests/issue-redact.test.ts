import { describe, expect, test } from "bun:test";
import { hasSubstance, type RedactContext, redact } from "../src/forge/issue-redact.ts";

const CONTEXT: RedactContext = {
    names: ["alice", "build-box-7", "acme-billing", "k9", "priya"],
    homes: ["/srv/people/alice"],
    toliRoot: "/home/alice/code/toli",
};

const clean = (text: string): string => redact(text, CONTEXT).text;

// Fake secrets, assembled at run time so no secret scanner reads this file as holding one.
const GH_TOKEN = ["gh", "p_", "A1b2C3d4E5".repeat(4)].join("");
const AWS_KEY = ["AK", "IA", "ABCDEFGHIJKLMNOP"].join("");
const STRIPE_KEY = ["sk", "_live_", "4eC39HqLyjWDarjtT1zdp7dc"].join("");
const KEY_BLOCK = ["BEGIN", "END"].map((edge) => `-----${edge} OPENSSH PRIVATE KEY-----`).join("\nAAAA\n");
const HEX_32 = "5f4dcc3b5aa765d61d8327deb882cf99";
const HEX_64 = "6a2da20943931e9834fc12cfc3a7de4ef2ec2cd2d6dbb6d2a8a2e9d1b1e5f1c2";
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const CURL_AUTH = ["Author", "ization: token"].join("");
const JWT = [
    "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
    "eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4gRG9lIn0",
    "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJVadQssw5c",
].join(".");
// Token shapes the jawan-output rules (src/jawans/redact-rules.ts) do not know, so the issue redactor adds them.
const EXTRA_SHAPES = [
    ["ya", "29.", "a0AfH6SMBx-1234567890abcdefghij"],
    ["do", "p_v1_", "0123456789abcdef".repeat(4)],
    ["shp", "at_", "0123456789abcdef0123456789abcdef"],
    ["sk", "-proj-", "abcdefghijklmnopqrstuvwx"],
].map((parts) => parts.join(""));

describe("redact: secrets", () => {
    test("known token shapes, private keys and long generated strings become <secret>", () => {
        expect(clean(`push failed with ${GH_TOKEN} set`)).toBe("push failed with <secret> set");
        expect(clean(`key ${AWS_KEY} and ${STRIPE_KEY} here`)).toBe("key <secret> and <secret> here");
        expect(clean(`key ${KEY_BLOCK} end`)).toBe("key <secret> end");
        expect(clean(`jwt ${JWT} here`)).toBe("jwt <secret> here");
        expect(clean("cookie aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zQ7 here")).toBe("cookie <secret> here");
        expect(clean("secret wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY")).toBe("secret <secret>");
    });

    test("shapes the jawan-output rules miss, and bare Bearer and Basic credentials, go too", () => {
        for (const token of EXTRA_SHAPES) expect(clean(`token shape ${token} here`)).toBe("token shape <secret> here");
        expect(clean("sent Bearer abcdefghijklmnop and Basic dXNlcjpwYXNz")).toBe(
            "sent Bearer <secret> and Basic <secret>",
        );
        expect(clean("Basic usage and a basic configuration")).toBe("Basic usage and a basic configuration");
    });

    test("the context's own masker runs first: a machine's secret files and rules count as secrets", () => {
        const mask = (text: string): string => text.replaceAll("walrus-9", "<redacted:file-value>");
        const result = redact("the walrus-9 value leaked into a log", { ...CONTEXT, mask });
        expect(result).toEqual({ text: "the <secret> value leaked into a log", count: 1 });
    });

    test("hex runs of 32 characters or more go (a sha-256, an md5, a session id), a 40-character commit id stays", () => {
        expect(clean(`sha256 ${HEX_64} mismatch`)).toBe("sha256 <secret> mismatch");
        expect(clean(`header ${HEX_32} sent`)).toBe("header <secret> sent");
        expect(clean(`commit ${COMMIT} and 5dc7df0 broke it`)).toBe(`commit ${COMMIT} and 5dc7df0 broke it`);
    });

    test("values behind a credential name go: key=value, JSON, quoted, flags and auth schemes", () => {
        expect(clean("export API_KEY=abc123 and password: hunter22")).toBe(
            "export API_KEY=<secret> and password: <secret>",
        );
        expect(clean("password: 'p@ss word here' failed")).toBe("password: '<secret>' failed");
        expect(clean('{"password": "hunter2", "mode": "ssh"}')).toBe('{"password": "<secret>", "mode": "ssh"}');
        expect(clean("Authorization: Bearer abcdefgh12345678")).toBe("Authorization: Bearer <secret>");
        expect(clean(`curl -H '${CURL_AUTH} abc123def456' now`)).toBe(`curl -H '${CURL_AUTH} <secret>' now`);
        expect(clean("run with --token abcd1234 and --password=hunter2")).toBe(
            "run with --token <secret> and --password=<secret>",
        );
        expect(clean("session=3f2a9c1be4d84a7f")).toBe("session=<secret>");
    });

    test("a credential word with no value after it is left alone", () => {
        expect(clean("the token expired after the auth step")).toBe("the token expired after the auth step");
        expect(clean("gh auth status says not logged in")).toBe("gh auth status says not logged in");
    });
});

describe("redact: addresses, hosts and URLs", () => {
    test("URLs go whole (a path can name a project), except toli's own repository", () => {
        expect(clean("see https://ci.example.com/job/acme/42?x=1 and https://github.com/yuyudhan/toli/issues/3")).toBe(
            "see <url> and https://github.com/yuyudhan/toli/issues/3",
        );
        expect(clean("clone https://me:pw@git.example.com/a/b.git and https://github.com/someone/toli-fork")).toBe(
            "clone <url> and <url>",
        );
        expect(clean("https://github.com/yuyudhan/toli-private/issues/1")).toBe("<url>");
        expect(clean("DATABASE_URL=postgres://app:pw@db-1.internal:5432/billing")).toBe("DATABASE_URL=<url>");
    });

    test("scp-style remotes and user@host go", () => {
        expect(clean("clone git@code.example.org:team/app.git")).toBe("clone <url>");
        expect(clean("ssh -i ~/.ssh/id_ed25519 deploy@billing-prod now")).toBe("ssh -i <path> <email> now");
        expect(clean("mail bob.smith@example.com please")).toBe("mail <email> please");
    });

    test("IPv4, IPv6 and MAC addresses go; times, versions and UUIDs stay", () => {
        expect(clean("from 10.1.2.3:8080 and fe80::1ff:fe23:4567:890a and ::1")).toBe("from <ip> and <ip> and <ip>");
        expect(clean("mac aa:bb:cc:dd:ee:ff")).toBe("mac <ip>");
        expect(clean("v0.7.5 at 12:30:45 on bun 1.3.14, node v22.1.0")).toBe(
            "v0.7.5 at 12:30:45 on bun 1.3.14, node v22.1.0",
        );
        expect(clean("run 123e4567-e89b-12d3-a456-426614174000 at 2026-11-27T01:47:39.123Z")).toBe(
            "run 123e4567-e89b-12d3-a456-426614174000 at 2026-11-27T01:47:39.123Z",
        );
    });

    test("host names go, with their whole domain; file names, identifiers and public forges stay", () => {
        expect(clean("ssh to build-01.corp.example.com and db.internal failed")).toBe(
            "ssh to <host> and <host> failed",
        );
        expect(clean("connect to builder.acme.systems:8443 timed out")).toBe("connect to <host>:8443 timed out");
        expect(clean("on dana-laptop.local with macOS 15.1")).toBe("on <host> with macOS 15.1");
        expect(clean("broke src/core/util.ts and README.md on github.com and gitlab.com")).toBe(
            "broke src/core/util.ts and README.md on github.com and gitlab.com",
        );
        expect(clean("process.env.HOME is unset so os.path.join(a, b) fails; see config.machine.name")).toBe(
            "process.env.HOME is unset so os.path.join(a, b) fails; see config.machine.name",
        );
    });
});

describe("redact: paths and names", () => {
    test("home-directory paths go whole, in every spelling", () => {
        expect(clean("read /home/bob/notes.txt, /Users/bob/x and ~/code/thing")).toBe("read <path>, <path> and <path>");
        expect(clean("open C:\\Users\\Bob\\code\\x.json and $HOME/.config/toli and /root/x")).toBe(
            "open <path> and <path> and <path>",
        );
        expect(clean("log at /srv/people/alice/run.log")).toBe("log at <path>");
    });

    test("other absolute paths go unless they are the operating system's own", () => {
        expect(clean("cd /srv/acme/billing/releases/2026 && ls /opt/acme/bin/run")).toBe("cd <path> && ls <path>");
        expect(clean("see /usr/local/bin/bun, /etc/hosts, /tmp/x/y and /var/log/syslog:12")).toBe(
            "see /usr/local/bin/bun, /etc/hosts, /tmp/x/y and /var/log/syslog:12",
        );
        expect(clean("use the /ship command and 1/2 of and/or tcp/ip")).toBe(
            "use the /ship command and 1/2 of and/or tcp/ip",
        );
    });

    test("paths into toli's own code are kept, relative to the checkout", () => {
        expect(clean("crash in /home/alice/code/toli/src/core/util.ts:12 reading /home/alice/code/toli/data/x")).toBe(
            "crash in src/core/util.ts:12 reading <path>",
        );
    });

    test("names toli knows on the machine go as whole words, in any case; other words stay", () => {
        expect(clean("Alice saw it on build-box-7 for acme-billing and on k9; malice is a word")).toBe(
            "<name> saw it on <name> for <name> and on <name>; malice is a word",
        );
        expect(clean("ALICE's jawan, the Priya-bot and alice-laptop")).toBe(
            "<name>'s jawan, the <name>-bot and <name>-laptop",
        );
    });

    test("toli itself is not a name to hide", () => {
        const withToli: RedactContext = { ...CONTEXT, names: [...CONTEXT.names, "toli"] };
        expect(redact("bin/toli task add toli", withToli).text).toBe("bin/toli task add toli");
    });
});

describe("redact: counting and substance", () => {
    test("counts what it removed", () => {
        expect(redact("plain words only", CONTEXT)).toEqual({ text: "plain words only", count: 0 });
        expect(redact(`alice ${GH_TOKEN}`, CONTEXT).count).toBe(2);
        expect(redact("password=<secret>", CONTEXT).count).toBe(0);
    });

    test("substance needs two real words left outside the placeholders", () => {
        expect(hasSubstance(clean(`${GH_TOKEN} alice 10.0.0.1`))).toBe(false);
        expect(hasSubstance(clean("digest crashes"))).toBe(true);
        expect(hasSubstance(clean(`crashes ${GH_TOKEN}`))).toBe(false);
        expect(hasSubstance("a b !!")).toBe(false);
        expect(hasSubstance("")).toBe(false);
    });
});

describe("redact: cost", () => {
    test.each([
        ["dotted and hyphenated words", "a.b-".repeat(50_000)],
        ["dotted words", "a.".repeat(100_000)],
        ["a long generated run", "Ab3/".repeat(50_000)],
        ["unfinished credential flags", 'token="'.repeat(30_000)],
        ["login words", "login ".repeat(40_000)],
        ["netrc-looking lines", "machine a login b\n".repeat(12_000)],
        ["pass keys", "pass=".repeat(40_000)],
        ["serial words", "serial ".repeat(30_000)],
        ["backslashes", "\\\\a\\".repeat(60_000)],
        ["service-style words", "a-b-".repeat(50_000)],
    ])("a 200 KB report of %s is redacted in linear time", (_name, text) => {
        const start = performance.now();
        redact(text, CONTEXT);
        expect(performance.now() - start).toBeLessThan(3000);
    });
});

describe("redact: realistic bug reports", () => {
    const REPORTS: [string, string][] = [
        [
            'Running `bin/toli task add acme-billing "x"` on build-box-7 fails: unknown project',
            'Running `bin/toli task add <name> "x"` on <name> fails: unknown project',
        ],
        [
            "Error: ENOENT: no such file or directory, open '/home/alice/code/toli/data/backlog.json'",
            "Error: ENOENT: no such file or directory, open '<path>'",
        ],
        [
            "at loadBacklog (/home/alice/code/toli/src/records/backlog.ts:52:11)",
            "at loadBacklog (src/records/backlog.ts:52:11)",
        ],
        [
            "ssh alice@10.20.0.7 'toli digest' hangs; connect to host orchard-2.corp.example.net port 22: timed out",
            "ssh <email> 'toli digest' hangs; connect to host <host> port 22: timed out",
        ],
        [
            `export GITHUB_TOKEN=${GH_TOKEN} ; gh auth status says logged in`,
            "export GITHUB_TOKEN=<secret> ; gh auth status says logged in",
        ],
        ["Peer unreachable at 192.168.1.40:7777 (alice's laptop)", "Peer unreachable at <ip> (<name>'s laptop)"],
        ["Tests: 1512 pass, 16 fail; timing 2.31s at 12:30:45", "Tests: 1512 pass, 16 fail; timing 2.31s at 12:30:45"],
        [
            "task T123 queued: error in src/fleet/build-slots.ts:250, see docs/fleet.md, https://github.com/yuyudhan/toli/issues/12",
            "task T123 queued: error in src/fleet/build-slots.ts:250, see docs/fleet.md, https://github.com/yuyudhan/toli/issues/12",
        ],
        ["Slack webhook https://hooks.slack.com/services/T0000/B0000/XXXXXXXXXXXXXXXXXXXX", "Slack webhook <url>"],
        [
            "My user is alice and the project acme-billing is at ~/code/acme-billing/src/x.ts",
            "My user is <name> and the project <name> is at <path>",
        ],
        ["email: <alice@acme-example.com>; password: 'p@ss word'", "email: <<email>>; password: '<secret>'"],
        ["npm ERR! request to https://registry.npmjs.org/foo failed", "npm ERR! request to <url> failed"],
        [
            'Wrong: `bin/toli task add toli` refused: unknown project "toli"',
            'Wrong: `bin/toli task add toli` refused: unknown project "toli"',
        ],
    ];
    test.each(REPORTS)("%s", (input, expected) => {
        expect(clean(input)).toBe(expected);
    });
});
// Passwords long enough for the secret masker to act on, built at run time so no scanner reads this file as holding one.
const LONG_PASSWORD = ["Sup3r", "S3cret", "Passw0rd", "xyz"].join("");

describe("redact: credentialed URLs go whole, whatever the masker did to the password first", () => {
    test.each([
        [`git clone https://oauth2:${LONG_PASSWORD}@forge.acme.io/grp/ledgerx.git`, "git clone <url>"],
        [`DATABASE_URL=postgres://app:${LONG_PASSWORD}@db.prod.internal:5432/app`, "DATABASE_URL=<url>"],
        [`export REDIS_URL="redis://:${LONG_PASSWORD}@cache.corp:6379/0"`, 'export REDIS_URL="<url>"'],
        [`remote ssh://deploy:${LONG_PASSWORD}@git.acme.io:2222/ops/infra.git failed`, "remote <url> failed"],
        [
            `pushed to https://me:${LONG_PASSWORD}@git.acme.io/x/y.git and https://me:pw@git.acme.io/x/y.git`,
            "pushed to <url> and <url>",
        ],
    ])("%s", (input, expected) => {
        const out = clean(input);
        expect(out).toBe(expected);
        for (const leak of ["acme", "ledgerx", "db.prod", "cache.corp", LONG_PASSWORD]) expect(out).not.toContain(leak);
    });

    test("an scp remote with a credential-looking user still goes whole", () => {
        expect(clean(`fetch ${["git", "hub-user"].join("")}@git.acme.io:grp/ledgerx.git failed`)).toBe(
            "fetch <url> failed",
        );
    });
});

describe("redact: pass-style credentials", () => {
    test("DB_PASS=value, pass: value and --pass value go, the prose and flags around them stay", () => {
        expect(clean("env DB_PASS=hunter22 and MYSQL_PASS: 'two words'")).toBe(
            "env DB_PASS=<secret> and MYSQL_PASS: '<secret>'",
        );
        expect(clean("run with --db-pass hunter22 now")).toBe("run with --db-pass <secret> now");
        expect(clean("tests: pass: 12 fail: 0, bypass=1, compass: north, pass: ok, passed=true")).toBe(
            "tests: pass: 12 fail: 0, bypass=1, compass: north, pass: ok, passed=true",
        );
    });

    test("a netrc file and docker login -p lose their user names and passwords", () => {
        expect(clean("~/.netrc has:\nmachine registry\nlogin deployer\npassword hunter22\n")).toBe(
            "<path> has:\nmachine <secret>\nlogin <secret>\npassword <secret>\n",
        );
        expect(clean("machine registry login deployer password hunter22")).toBe(
            "machine <secret> login <secret> password <secret>",
        );
        expect(clean("docker login -u deployer -p hunter22 registry.local")).toBe(
            "docker login -u deployer -p <secret> <host>",
        );
        expect(clean("the login page fails and the password field is empty")).toBe(
            "the login page fails and the password field is empty",
        );
    });
});

describe("redact: AWS account ids", () => {
    test("an id inside an ARN, and a bare id after `account`, go; other 12-digit numbers stay", () => {
        expect(clean("role arn:aws:iam::123456789012:role/admin denied")).toBe(
            "role arn:aws:iam::<secret>:role/admin denied",
        );
        expect(clean("arn:aws:sts:eu-west-1:123456789012:assumed-role/x/y")).toBe(
            "arn:aws:sts:eu-west-1:<secret>:assumed-role/x/y",
        );
        expect(clean('AccountId: "123456789012" and account 123456789012 and Account=123456789012')).toBe(
            'AccountId: "<secret>" and account <secret> and Account=<secret>',
        );
        expect(clean("took 123456789012 ns")).toBe("took 123456789012 ns");
    });
});

describe("redact: service-style project names", () => {
    test("a hyphenated word ending in svc, backend, api, worker, ... is a name even when toli does not know it", () => {
        expect(clean("fleet lists orchard-notification-svc and billing-core-api here")).toBe(
            "fleet lists <name> and <name> here",
        );
        expect(clean("the batch-sync-workers crashed")).toBe("the <name> crashed");
    });

    test("ordinary words, file names and two-part words stay", () => {
        expect(clean("see group-run-worker.ts, lead-service and web-app, x-bitbucket-api-token-auth")).toBe(
            "see group-run-worker.ts, lead-service and web-app, x-bitbucket-api-token-auth",
        );
    });
});

describe("redact: hardware serials and network shares", () => {
    test("a serial after the word serial and a UNC path go; the word alone stays", () => {
        expect(clean("hardware serial C02XK0XYJGH5 and Serial Number: ABC12345678 seen")).toBe(
            "hardware serial <secret> and Serial Number: <secret> seen",
        );
        expect(clean("the serial port is busy and serial output is empty")).toBe(
            "the serial port is busy and serial output is empty",
        );
        expect(clean("mount \\\\fileserver\\share\\dir\\x.txt failed")).toBe("mount <path> failed");
    });
});

describe("redact: invisible characters and look-alike letters do not hide a secret or a name", () => {
    const ZERO_WIDTH = "\u200b";

    test("a zero-width space, joiner, word joiner or soft hyphen inside a token, key name or name is dropped first", () => {
        const split = `${GH_TOKEN.slice(0, 10)}${ZERO_WIDTH}${GH_TOKEN.slice(10)}`;
        expect(clean(`token ${split} leaked`)).toBe("token <secret> leaked");
        expect(clean(`pass${ZERO_WIDTH}word=hunter2hunter2`)).toBe("password=<secret>");
        expect(clean("api\u2060_key: s3cretvalue")).toBe("api_key: <secret>");
        expect(clean("Al\u200cice and bu\u00adild-box-7 saw 10.0.\u200b0.1")).toBe("<name> and <name> saw <ip>");
    });

    test("full-width letters, and Cyrillic or Greek look-alikes inside a Latin word, read as Latin", () => {
        expect(clean("\uff50\uff41\uff53\uff53\uff57\uff4f\uff52\uff44=hunter2hunter2")).toBe("password=<secret>");
        expect(clean("p\u0430ssword=hunter2hunter2 and \u0430lice")).toBe("password=<secret> and <name>");
        expect(clean("\u03c1riya reported it")).toBe("<name> reported it");
        expect(clean("a word wholly in Cyrillic stays: \u043f\u0440\u0438\u0432\u0435\u0442")).toBe(
            "a word wholly in Cyrillic stays: \u043f\u0440\u0438\u0432\u0435\u0442",
        );
    });
});

describe("redact: authorization headers lose their whole value, whatever the scheme", () => {
    test("Digest, AWS signatures, ApiKey and unknown schemes go; Bearer/Basic/Token and quotes stay", () => {
        const header = ["Author", "ization"].join("");
        expect(clean(`${header}: Digest username="dana", realm="orchard", nonce="abc"`)).toBe(`${header}: <secret>`);
        expect(clean(`${header}: ApiKey c2lnbnp5OmtleQ==`)).toBe(`${header}: <secret>`);
        expect(clean(`Proxy-${header}: Basic dXNlcjpwYXNz`)).toBe(`Proxy-${header}: Basic <secret>`);
        expect(clean(`curl -H '${header.toLowerCase()}: bearer abc' -X GET`)).toBe(
            `curl -H '${header.toLowerCase()}: bearer <secret>' -X GET`,
        );
        expect(clean(`headers: {'${header}': 'Bearer abc'}`)).toBe(`headers: {'${header}': '<secret>'}`);
        expect(clean(`the ${header} header is missing`)).toBe(`the ${header} header is missing`);
    });
});

describe("redact: more paths, hosts and credential files", () => {
    test("Windows paths from any drive, either slash, any case, go", () => {
        expect(clean("open c:/users/dana/Desktop/x.txt and C:\\users\\dana\\x and D:\\Projects\\orchard\\x.cs")).toBe(
            "open <path> and <path> and <path>",
        );
    });

    test("~user paths and host:/path targets go", () => {
        expect(clean("read ~dana/.ssh/config and ~/x")).toBe("read <path> and <path>");
        expect(clean("load ~80/12 cpus")).toBe("load ~80/12 cpus");
        expect(clean("nfs mount fileserver01:/export/home/dana failed; rsync to backup-3:/srv/x")).toBe(
            "nfs mount <url> failed; rsync to <url>",
        );
        expect(clean("PATH=/usr/local/bin:/usr/bin:/bin")).toBe("PATH=/usr/local/bin:/usr/bin:/bin");
    });

    test("a .pgpass line loses its user and password, an age secret key goes", () => {
        expect(clean("pgdb:5432:orders:orders_user:pg#pass")).toBe("pgdb:5432:orders:<secret>");
        const ageKey = ["AGE-SECRET-", "KEY-1", "Q".repeat(58)].join("");
        expect(clean(`age key ${ageKey} here`)).toBe("age key <secret> here");
        expect(clean("at 12:30:45 the job ran")).toBe("at 12:30:45 the job ran");
        expect(clean("MAC a4:83:e7:12:34:56, next")).toBe("MAC <ip>, next");
    });
});
