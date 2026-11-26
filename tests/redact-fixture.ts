// Fake secrets for the redaction tests. Each is assembled at runtime from fragments so that no source line holds a
// string that looks like a real credential: this repo's own secret scanner (.gitleaks.toml) reads the test files.
const j = (...parts: string[]): string => parts.join("");

export const FAKE = {
    password: j("Zx9", "Qw3", "Lm7", "Rt5", "Vb2"),
    apiKey: j("k7Hd", "9sLq", "2xPw", "Z4mN", "8vTc"),
    clientSecret: j("c1Ie", "nT5e", "cR3t", "V4l7", "ue99"),
    bearer: j("t0k3", "nAbC", "dEfG", "h1J2", "kLmN", "oP4q"),
    basic: j("dXNl", "cjpw", "YXNz", "d29y", "ZDEy", "Mw=="),
    cookie: j("sess", "ion", "=Ab12", "Cd34", "Ef56"),
    aws: j("AKI", "A", "QYLP", "MN5H", "HHHH", "HHHH"),
    awsTemp: j("ASI", "A", "QYLP", "MN5H", "HHHH", "HHHH"),
    github: j("gh", "p_", "A1b2", "C3d4", "E5f6", "G7h8", "I9j0", "K1l2", "M3n4", "O5p6", "Q7r8"),
    githubPat: j("github", "_pat_", "11AB", "CDEF", "G0aB", "cDeF", "gH_ij", "KlMn"),
    slack: j("xo", "xb-", "1234", "5678", "90-abc", "DEFghi"),
    stripe: j("sk", "_live_", "4eC3", "9Hq1", "Lyjw", "Jh8z", "Tx2Q"),
    stripeRestricted: j("rk", "_live_", "4eC3", "9Hq1", "Lyjw", "Jh8z", "Tx2Q"),
    google: j("AI", "za", "SyA-", "1234", "5678", "90ab", "cdef", "ghij", "klmn", "opqr", "stu"),
    jwt: j("ey", "JhbGciOiJIUzI1NiJ9", ".", "ey", "JzdWIiOiIxMjM0NTY3ODkwIn0", ".", "dBjftJeZ4CVPmB92K27uhbUJU1p1r"),
    npm: j("npm", "_", "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8"),
    atlassian: j("AT", "ATT", "3xFfGF0abc", "DEF1234567890", "ghijklmnopqrst"),
    sendgrid: j("S", "G.", "abcdefghij", "KLMNOP12", ".", "qrstuvwxyz", "0123456789", "ABCD"),
    gitlab: j("glp", "at-", "abcDEF1234", "567890ghij"),
    openai: j("sk", "-proj-", "Ab12", "Cd34", "Ef56", "Gh78", "Ij90", "Kl12", "Mn34", "Op56"),
    dbPassword: j("p4ss", "W0rd", "Xy"),
    pemBody: j(
        "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC",
        "BKcwggSjAgEAAoIBAQC7VJTUt9Us8cKj",
        "MzEfYyjiWA4R4/M2bS1GB4t7NXp98C3S",
    ),
};

const BEGIN = j("-----BEGIN ", "RSA PRIVATE", " KEY-----");
const END = j("-----END ", "RSA PRIVATE", " KEY-----");

/** A multi-line private key block around the fake body. */
export const PEM = [BEGIN, FAKE.pemBody.slice(0, 32), FAKE.pemBody.slice(32, 64), FAKE.pemBody.slice(64), END].join(
    "\n",
);

/** Every secret above in a shape a log would show it, one per line, with the substring that must not survive. */
export const LEAKY: Array<{ line: string; secret: string; rule: string }> = [
    { line: `  "password": "${FAKE.password}",`, secret: FAKE.password, rule: "secret-field" },
    { line: `  "api_key": "${FAKE.apiKey}"`, secret: FAKE.apiKey, rule: "secret-field" },
    { line: `{"client_secret":"${FAKE.clientSecret}","id":7}`, secret: FAKE.clientSecret, rule: "secret-field" },
    { line: `Authorization: Bearer ${FAKE.bearer}`, secret: FAKE.bearer, rule: "authorization-header" },
    {
        line: `curl -H "Authorization: Basic ${FAKE.basic}" https://x.test`,
        secret: FAKE.basic,
        rule: "authorization-header",
    },
    { line: `Cookie: ${FAKE.cookie}; theme=dark`, secret: FAKE.cookie.slice(8), rule: "cookie-header" },
    { line: `AWS_ACCESS_KEY_ID=${FAKE.aws}`, secret: FAKE.aws, rule: "aws-access-key-id" },
    { line: `temp ${FAKE.awsTemp} issued`, secret: FAKE.awsTemp, rule: "aws-access-key-id" },
    { line: `GITHUB_TOKEN ${FAKE.github} here`, secret: FAKE.github, rule: "github-token" },
    { line: `pat ${FAKE.githubPat}`, secret: FAKE.githubPat, rule: "github-token" },
    { line: `slack ${FAKE.slack}`, secret: FAKE.slack, rule: "slack-token" },
    { line: `stripe ${FAKE.stripe} and ${FAKE.stripeRestricted}`, secret: FAKE.stripe, rule: "stripe-key" },
    { line: `key=${FAKE.google}`, secret: FAKE.google, rule: "google-api-key" },
    { line: `token ${FAKE.jwt}`, secret: FAKE.jwt, rule: "jwt" },
    { line: `//registry.npmjs.org/:_authToken=${FAKE.npm}`, secret: FAKE.npm, rule: "npm-token" },
    { line: `jira ${FAKE.atlassian}`, secret: FAKE.atlassian, rule: "atlassian-token" },
    { line: `sendgrid ${FAKE.sendgrid}`, secret: FAKE.sendgrid, rule: "sendgrid-key" },
    { line: `gitlab ${FAKE.gitlab}`, secret: FAKE.gitlab, rule: "gitlab-token" },
    { line: `OPENAI ${FAKE.openai}`, secret: FAKE.openai, rule: "llm-api-key" },
    {
        line: `DATABASE_URL=postgres://app:${FAKE.dbPassword}@db.internal:5432/main`,
        secret: FAKE.dbPassword,
        rule: "url-credentials",
    },
    { line: `run --password ${FAKE.password} --verbose`, secret: FAKE.password, rule: "cli-secret-flag" },
    { line: `db_password: ${FAKE.password}`, secret: FAKE.password, rule: "secret-field" },
    { line: `SECRET_TOKEN=${FAKE.apiKey}`, secret: FAKE.apiKey, rule: "secret-field" },
    { line: `\\"password\\": \\"${FAKE.password}\\"`, secret: FAKE.password, rule: "secret-field" },
];

/** Output a jawan prints all day: it must come through byte for byte. */
export const ORDINARY = [
    "$ bun test tests/foo.test.ts",
    "tests/foo.test.ts:",
    "(pass) parses a brief [0.42ms]",
    " 12 pass\n 0 fail\nRan 12 tests across 1 file. [88.00ms]",
    "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,3 +1,3 @@\n-const total = items.length;\n+const total = items.filter(Boolean).length;",
    "const apiKey = loadKey(config);",
    "const token = nextToken(stream);",
    "const password = readline.question(prompt);",
    "this.secret = options.secret;",
    'if (!token) throw new Error("token missing");',
    '{"name":"toli","version":"0.7.5","max_tokens": 4096,"tokenizer":"llama-3-tokenizer"}',
    '{\n  "id": 7,\n  "title": "Fix the build",\n  "tags": ["a", "b"],\n  "done": false\n}',
    "commit 3cfaf13078478ae6b77dcbd5328703ca5dc399bf",
    "sha256: e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    "see https://example.com/docs/page?x=1#top and git@github.com:org/repo.git",
    "http://localhost:3000/api and postgres://localhost/main",
    "password_hash is stored with argon2; the token endpoint is /oauth/token",
    "Bearer authentication is described in the RFC",
    "PWD=/Users/someone/code/toli",
    "tokens used: 12,345 (input 10,000, output 2,345)",
    "Authorization: required",
    ["api_key: ", "$", "{API_KEY}"].join(""),
    'password: "<your password here>"',
    "export const PASSWORD_FIELD = 'password';",
    "-----BEGIN PUBLIC KEY-----\nMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE\n-----END PUBLIC KEY-----",
    "    at Object.<anonymous> (/work/src/index.ts:10:5)\n    at Module._compile (node:internal/modules/cjs/loader:1554:14)",
    "naïve café — ünïcode and emoji 🎉 stay as they are",
    "",
    "  \t trailing   \r\nCRLF line\r\n",
];
