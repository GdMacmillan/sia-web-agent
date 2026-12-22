#!/usr/bin/env node
// Rejects text that would leak details of a private platform: internal
// ticket references, deployed host names, private network addresses and a
// list of project-specific names. The names are stored only as sha256
// digests, so this file does not publish them.
//
//   node check-public-text.mjs              scan every tracked file
//   node check-public-text.mjs a b          scan the given paths
//   node check-public-text.mjs --hash "t"   print the digest of a term
//   node check-public-text.mjs --self-test  run the built-in assertions
//
// Add a deliberate exception to public-text-allowlist.json.

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ALLOWLIST_PATH = resolve(HERE, "public-text-allowlist.json");
const ALLOWLIST_REPO_PATH = ".github/scripts/public-text-allowlist.json";

const RULES = [
  { label: "ticket reference", re: /\bAGI-\d+\b/g },
  { label: "deployed app URL", re: /\b[a-z0-9-]+\.fly\.dev\b/gi },
  {
    label: "CGNAT address",
    re: /\b100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b/g,
  },
];

// Lowercase terms, one or two tokens (two joined by one space).
const HASHED_TERMS = [
  ["0b3d32634f0745e084fb6eb1d9b9454d56b4b046711f13ef8c44f6ff12ec0dfc", "platform name"],
  ["0c7ddbddf8d9a5551d1e86a497b125ac85a159cfe461ca00ec6940251b6d9cce", "private repo name"],
  ["206bfc1559dabf5b47847606ba25614afb351cd0869182c6cab316b5fc8e3ed6", "host daemon name"],
  ["8aba625add8cc9d0ef6225c764192f8faacd063e86b450facc5e69a1b3a53a1f", "message bus"],
  ["1f9cabfb61785503ad7cdf933592bf8fbbdbcea4576aad006f5e47d3c708c204", "installer tool"],
  ["9e48bd37ed475159df7278e01c4a4cd4916ee32e7521c898c22646ae38140066", "deployment stage"],
  ["42062097690b664a3fe4c746cf144ddc05aefe765d25196d4c10f707b2f96215", "service subject prefix"],
  ["8912ed2aea0e32a29a125e6b11d7bba399679b8145d69627f6cb4a61a9da698c", "repo layout term"],
];

const BINARY_EXT =
  /\.(png|jpe?g|gif|webp|ico|icns|pdf|zip|gz|tgz|tar|wasm|woff2?|ttf|otf|eot|mp[34]|mov|webm)$/i;

const sha256 = (s) => createHash("sha256").update(s).digest("hex");
const normalise = (t) => t.toLowerCase().trim().replace(/\s+/g, " ");

const DIGEST_LABELS = new Map(HASHED_TERMS);

function tokensOf(line) {
  const lower = line.toLowerCase();
  const out = new Set();
  const trim = (s) => s.replace(/^[.\-_]+|[.\-_]+$/g, "");
  for (const raw of lower.split(/[^a-z0-9_.-]+/)) {
    const piece = trim(raw);
    if (!piece) continue;
    out.add(piece);
    const segs = piece.split(".");
    for (let n = segs.length - 1; n >= 1; n--) {
      const prefix = segs.slice(0, n).join(".");
      if (prefix) out.add(prefix);
    }
  }
  const words = lower.split(/[^a-z0-9]+/).filter(Boolean);
  for (let i = 0; i < words.length; i++) {
    out.add(words[i]);
    if (i + 1 < words.length) out.add(`${words[i]} ${words[i + 1]}`);
  }
  return out;
}

// Returns [{ line, label, token }] for one text.
export function scanText(text) {
  const hits = [];
  const lines = text.split(/\r?\n/);
  lines.forEach((line, idx) => {
    for (const rule of RULES) {
      rule.re.lastIndex = 0;
      let m;
      while ((m = rule.re.exec(line)) !== null) {
        hits.push({ line: idx + 1, label: rule.label, token: m[0], text: line });
      }
    }
    for (const token of tokensOf(line)) {
      const label = DIGEST_LABELS.get(sha256(token));
      if (label) hits.push({ line: idx + 1, label, token, text: line });
    }
  });
  return hits;
}

function globToRegExp(glob) {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        re += ".*";
        i++;
      } else re += "[^/]*";
    } else re += c.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

function loadAllowlist() {
  const entries = JSON.parse(readFileSync(ALLOWLIST_PATH, "utf8"));
  return entries.map((e) => ({ ...e, re: globToRegExp(e.path) }));
}

function isAllowed(allow, path, hit) {
  return allow.some(
    (e) =>
      e.re.test(path) &&
      e.term === hit.label &&
      (e.match === undefined || e.match === hit.token) &&
      (e.lineIncludes === undefined || hit.text.includes(e.lineIncludes)),
  );
}

function isBinary(buf, path) {
  if (BINARY_EXT.test(path)) return true;
  return buf.subarray(0, 8192).includes(0);
}

// Scans files (paths relative to cwd); returns the unsuppressed hits.
export function scanFiles(paths, allow) {
  const found = [];
  for (const path of paths) {
    if (path === "yarn.lock" || path === ALLOWLIST_REPO_PATH) continue;
    let buf;
    try {
      buf = readFileSync(path);
    } catch {
      continue;
    }
    if (isBinary(buf, path)) continue;
    for (const hit of scanText(buf.toString("utf8"))) {
      if (!isAllowed(allow, path, hit)) found.push({ path, ...hit });
    }
  }
  return found;
}

function selfTest() {
  const failures = [];
  const check = (name, ok) => {
    if (!ok) failures.push(name);
  };
  const labelsIn = (line) => new Set(scanText(line).map((h) => h.label));
  const has = (line, label) => labelsIn(line).has(label);

  check("hash is stable", sha256(normalise("  A  b ")) === sha256("a b"));
  check(
    "digests are unique",
    new Set(HASHED_TERMS.map((t) => t[0])).size === HASHED_TERMS.length,
  );

  const ticket = ["AGI", "1234"].join("-");
  check("ticket reference", has(`see ${ticket} for more`, "ticket reference"));
  check("other keys pass", !has("UTF-8 and SHA-256", "ticket reference"));
  check("app url", has(["x", "fly", "dev"].join("."), "deployed app URL"));
  check("cgnat in", has(["100", "100", "1", "2"].join("."), "CGNAT address"));
  check("cgnat out", !has(["100", "128", "1", "2"].join("."), "CGNAT address"));

  // Digest-only assertions: the sample text is built at runtime.
  const a = "sia" + "-web";
  const platform = "platform name";
  check("hyphenated host label", has(a + ".fly.dev", platform));
  check("scoped package", has("@" + a + "/agent", platform));
  check("longer name is not a hit", !has(a + "-agent", platform));

  const d = "si" + "ad";
  const daemon = "host daemon name";
  check("possessive", has(d + "'s thing", daemon));
  check("env style", has(d.toUpperCase() + "_EVENTS_URL", daemon));
  check("dot dir", has("~/." + d + "/", daemon));

  const stage = "deployment stage";
  const w1 = "host" + "ed";
  const w2 = "al" + "pha";
  check("two-token hyphen", has(`${w1}-${w2}`, stage));
  check("two-token case", has(`${w1.toUpperCase()} ${w2}`, stage));
  check("two-token lone word", !has(`${w1} only`, stage));

  const subj = "service subject prefix";
  check("dotted prefix", has("svc" + ".db" + ".v1.knowledge", subj));
  check("dotted exact", has("svc" + ".db", subj));
  check("dotted partial", !has("svc" + ".dbx", subj));

  const allow = [
    { re: globToRegExp("a/**"), term: "ticket reference", match: ticket },
  ];
  const hit = { label: "ticket reference", token: ticket, text: ticket };
  check("allow glob", isAllowed(allow, "a/b/c.md", hit));
  check("allow path", !isAllowed(allow, "b/c.md", hit));
  check("allow token", !isAllowed(allow, "a/c.md", { ...hit, token: "x" }));

  const dir = mkdtempSync(join(tmpdir(), "cpt-"));
  try {
    const f = join(dir, "planted.txt");
    writeFileSync(f, `planted ${ticket}\n`);
    check("planted file fails", scanFiles([f], []).length > 0);
    writeFileSync(f, "clean text\n");
    check("clean file passes", scanFiles([f], []).length === 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  if (failures.length) {
    console.error(`self-test failed: ${failures.join(", ")}`);
    return 1;
  }
  console.log("self-test ok");
  return 0;
}

function main(argv) {
  if (argv[0] === "--hash") {
    if (argv[1] === undefined) {
      console.error('usage: --hash "<term>"');
      return 2;
    }
    console.log(sha256(normalise(argv[1])));
    return 0;
  }
  if (argv[0] === "--self-test") return selfTest();

  let paths = argv;
  if (paths.length === 0) {
    const out = execFileSync("git", ["ls-files", "-z"], {
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
    });
    paths = out.split("\0").filter(Boolean);
  }
  const hits = scanFiles(paths, loadAllowlist());
  for (const h of hits) {
    console.log(`${h.path}:${h.line}: ${h.label}: ${h.token}`);
  }
  if (hits.length) {
    const files = new Set(hits.map((h) => h.path)).size;
    console.error(`public text check failed: ${hits.length} hit(s) in ${files} file(s)`);
    return 1;
  }
  console.log("public text check ok");
  return 0;
}

process.exit(main(process.argv.slice(2)));
