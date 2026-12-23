#!/usr/bin/env node
// Checks text files against a list of patterns and terms. The list is not
// kept in this repository: CI passes it in TEXT_LINT_RULES, and a local run
// can pass a file with --rules.
//
//   node lint-text.mjs                    scan every tracked file
//   node lint-text.mjs a b                scan the given paths
//   node lint-text.mjs --rules f.json …   read the rules from a file
//   node lint-text.mjs --show …           print the matched text too
//   node lint-text.mjs --self-test        run the built-in assertions
//
// Rules (JSON):
//   patterns  regular expressions, matched case-insensitively
//   terms     words or two-word phrases, matched as whole tokens
//   allow     [{ path: glob, rule: <a pattern or term>,
//                match?: <exact token>, lineIncludes?: <text> }]
//
// A hit is reported as path:line and a rule id (p1… for patterns, t1… for
// terms). With TEXT_LINT_REQUIRED=true a run with no rules fails.

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const BINARY_EXT =
  /\.(png|jpe?g|gif|webp|ico|icns|pdf|zip|gz|tgz|tar|wasm|woff2?|ttf|otf|eot|mp[34]|mov|webm)$/i;

const SKIP = new Set(["yarn.lock"]);

const normalise = (t) => t.toLowerCase().trim().replace(/\s+/g, " ");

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

// Parses and validates a rules object.
export function compileRules(raw) {
  const patterns = (raw.patterns ?? []).map((source, i) => {
    if (typeof source !== "string") throw new Error(`patterns[${i}] is not a string`);
    return { id: `p${i + 1}`, source, re: new RegExp(source, "gi") };
  });
  const terms = new Map();
  (raw.terms ?? []).forEach((term, i) => {
    if (typeof term !== "string") throw new Error(`terms[${i}] is not a string`);
    const t = normalise(term);
    if (!t || t.split(" ").length > 2) throw new Error(`terms[${i}] must be one or two words`);
    terms.set(t, { id: `t${i + 1}`, source: term });
  });
  const ids = new Map();
  for (const p of patterns) ids.set(p.source, p.id);
  for (const t of terms.values()) ids.set(t.source, t.id);
  const allow = (raw.allow ?? []).map((e, i) => {
    if (typeof e.path !== "string" || !ids.has(e.rule)) {
      throw new Error(`allow[${i}] needs a path and a rule from the list`);
    }
    return { re: globToRegExp(e.path), id: ids.get(e.rule), match: e.match, lineIncludes: e.lineIncludes };
  });
  return { patterns, terms, allow };
}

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

// Returns [{ line, id, token, text }] for one text.
export function scanText(text, rules) {
  const hits = [];
  text.split(/\r?\n/).forEach((line, idx) => {
    for (const p of rules.patterns) {
      p.re.lastIndex = 0;
      let m;
      while ((m = p.re.exec(line)) !== null) {
        hits.push({ line: idx + 1, id: p.id, token: m[0], text: line });
        if (m[0] === "") p.re.lastIndex++;
      }
    }
    for (const token of tokensOf(line)) {
      const t = rules.terms.get(token);
      if (t) hits.push({ line: idx + 1, id: t.id, token, text: line });
    }
  });
  return hits;
}

function isAllowed(allow, path, hit) {
  return allow.some(
    (e) =>
      e.re.test(path) &&
      e.id === hit.id &&
      (e.match === undefined || e.match === hit.token) &&
      (e.lineIncludes === undefined || hit.text.includes(e.lineIncludes)),
  );
}

function isBinary(buf, path) {
  if (BINARY_EXT.test(path)) return true;
  return buf.subarray(0, 8192).includes(0);
}

// Scans files (paths relative to cwd); returns the hits not allowed.
export function scanFiles(paths, rules) {
  const found = [];
  for (const path of paths) {
    if (SKIP.has(path)) continue;
    let buf;
    try {
      buf = readFileSync(path);
    } catch {
      continue;
    }
    if (isBinary(buf, path)) continue;
    for (const hit of scanText(buf.toString("utf8"), rules)) {
      if (!isAllowed(rules.allow, path, hit)) found.push({ path, ...hit });
    }
  }
  return found;
}

function selfTest() {
  const failures = [];
  const check = (name, ok) => {
    if (!ok) failures.push(name);
  };
  const rules = compileRules({
    patterns: ["\\bQX-\\d+\\b", "\\b[a-z0-9-]+\\.example\\.test\\b"],
    terms: ["zq-web", "zqd", "lorem ipsum", "zz.qq"],
    allow: [{ path: "a/**", rule: "\\bQX-\\d+\\b", match: "QX-1" }],
  });
  const ids = (line) => new Set(scanText(line, rules).map((h) => h.id));
  const has = (line, id) => ids(line).has(id);

  check("pattern", has("see QX-12 for more", "p1"));
  check("pattern case", has("see qx-12", "p1"));
  check("other keys pass", !has("UTF-8 and SHA-256", "p1"));
  check("second pattern", has("a.example.test", "p2"));

  check("hyphenated host label", has("zq-web.example.test", "t1"));
  check("scoped package", has("@zq-web/agent", "t1"));
  check("longer name is not a hit", !has("zq-web-agent", "t1"));

  check("possessive", has("zqd's thing", "t2"));
  check("env style", has("ZQD_EVENTS_URL", "t2"));
  check("dot dir", has("~/.zqd/", "t2"));

  check("two words, hyphen", has("lorem-ipsum", "t3"));
  check("two words, case", has("LOREM Ipsum", "t3"));
  check("one word alone", !has("lorem only", "t3"));

  check("dotted prefix", has("zz.qq.v1.items", "t4"));
  check("dotted exact", has("zz.qq", "t4"));
  check("dotted partial", !has("zz.qqx", "t4"));

  const hit = { id: "p1", token: "QX-1", text: "QX-1" };
  check("allow glob", isAllowed(rules.allow, "a/b/c.md", hit));
  check("allow path", !isAllowed(rules.allow, "b/c.md", hit));
  check("allow token", !isAllowed(rules.allow, "a/c.md", { ...hit, token: "QX-2" }));

  let threw = false;
  try {
    compileRules({ terms: ["one two three"] });
  } catch {
    threw = true;
  }
  check("three-word term rejected", threw);

  const dir = mkdtempSync(join(tmpdir(), "lint-text-"));
  try {
    const f = join(dir, "planted.txt");
    writeFileSync(f, "planted QX-7\n");
    check("planted file fails", scanFiles([f], rules).length > 0);
    writeFileSync(f, "clean text\n");
    check("clean file passes", scanFiles([f], rules).length === 0);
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

function loadRules(file) {
  const text = file !== undefined ? readFileSync(file, "utf8") : process.env.TEXT_LINT_RULES;
  if (!text || !text.trim()) return null;
  return compileRules(JSON.parse(text));
}

function main(argv) {
  if (argv[0] === "--self-test") return selfTest();

  let rulesFile;
  let show = false;
  const paths = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--rules") rulesFile = argv[++i];
    else if (argv[i] === "--show") show = true;
    else paths.push(argv[i]);
  }

  let rules;
  try {
    rules = loadRules(rulesFile);
  } catch (err) {
    console.error(`text lint: the rules could not be read (${err.message})`);
    return 2;
  }
  if (!rules) {
    if (process.env.TEXT_LINT_REQUIRED === "true") {
      console.error("text lint: no rules (TEXT_LINT_RULES is empty)");
      return 1;
    }
    console.log("text lint: no rules, skipped");
    return 0;
  }

  if (paths.length === 0) {
    const out = execFileSync("git", ["ls-files", "-z"], {
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
    });
    paths.push(...out.split("\0").filter(Boolean));
  }
  const hits = scanFiles(paths, rules);
  for (const h of hits) {
    console.log(`${h.path}:${h.line}: rule ${h.id}${show ? `: ${h.token}` : ""}`);
  }
  if (hits.length) {
    const files = new Set(hits.map((h) => h.path)).size;
    console.error(`text lint failed: ${hits.length} hit(s) in ${files} file(s)`);
    return 1;
  }
  console.log("text lint ok");
  return 0;
}

process.exit(main(process.argv.slice(2)));
