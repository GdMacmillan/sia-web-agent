/**
 * The built-in contract of a facet version: a small web page its owner
 * opens, made of text files. The file rules below are the ones the host
 * enforces when it stores and serves a facet, so a version that passes them
 * here is never refused there. The markup rules are the agent's own early
 * warning: the page runs in a frame whose policy blocks inline script,
 * event attributes, `javascript:` addresses and anything loaded from
 * outside, and each rule says why a page would not run. See
 * `docs/COMPONENTS.md` §Facets.
 *
 * Local and deterministic, like the rest of the content contract: no model,
 * no network, nothing imported from the version. Never throws.
 */

import { readFileSync } from "node:fs";
import { FACET_NAME_PATTERN, CONTENT_ENTRY_FILES } from "./manifest.js";
import type { ContentSource } from "./content.js";

/** Identifies the built-in checks a facet version was held to (reported as the contract file). */
export const FACET_CONTRACT_LABEL = "(built-in facet contract)";
/** Bumped whenever the facet checks change, so a result names what judged it. */
export const FACET_CONTRACT_REVISION = "1";

/** Most files in one facet version. */
export const FACET_MAX_FILES = 64;
/** Most bytes in one facet version, all files together. */
export const FACET_MAX_TOTAL_BYTES = 2_097_152;
/** Most path segments in a file path. */
export const FACET_MAX_PATH_SEGMENTS = 8;
/** Longest file path, in characters. */
export const FACET_MAX_PATH_CHARS = 200;
/** What one path segment looks like: no `..`, nothing hidden. */
export const FACET_SEGMENT_PATTERN = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/;

/** The content type a facet file is served as, by lower-case extension. */
export const FACET_CONTENT_TYPES: Readonly<Record<string, string>> = {
  html: "text/html; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
  json: "application/json; charset=utf-8",
  svg: "image/svg+xml; charset=utf-8",
};

/** The extensions a facet file may have. */
export const FACET_ALLOWED_EXTENSIONS: readonly string[] =
  Object.keys(FACET_CONTENT_TYPES);

/** The extension in lower case, without the dot, or "" when the name has none. */
function extensionOf(rel: string): string {
  const base = rel.slice(rel.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  return dot <= 0 ? "" : base.slice(dot + 1).toLowerCase();
}

/** The reason `rel` is not a servable path, or null when it is. */
function pathProblem(rel: string): string | null {
  const segments = rel.split("/");
  if (rel.length > FACET_MAX_PATH_CHARS) {
    return `${rel.slice(0, 40)}...: the path is longer than ${FACET_MAX_PATH_CHARS} characters`;
  }
  if (segments.length > FACET_MAX_PATH_SEGMENTS) {
    return `${rel}: the path is nested more than ${FACET_MAX_PATH_SEGMENTS} folders deep`;
  }
  for (const segment of segments) {
    if (segment === "..") {
      return `${rel}: a path may not contain ".."`;
    }
    if (segment.startsWith(".")) {
      return `${rel}: a file or folder name may not start with a dot (hidden files are not served)`;
    }
    if (!FACET_SEGMENT_PATTERN.test(segment)) {
      return `${rel}: "${segment}" may use only letters, digits, "_", "-" and "." in a name that does not start with a dot`;
    }
  }
  return null;
}

/** Strict UTF-8 decode, or null. */
function decodeUtf8(bytes: Buffer): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      bytes,
    );
  } catch (_error) {
    return null;
  }
}

/** The named references a browser reads inside an attribute and that can hide an address or a quote. */
const NAMED_REFERENCES: Readonly<Record<string, string>> = {
  colon: ":",
  tab: "\t",
  newline: "\n",
  sol: "/",
  bsol: "\\",
  quot: '"',
  apos: "'",
  lpar: "(",
  rpar: ")",
  lt: "<",
  gt: ">",
  period: ".",
  num: "#",
  semi: ";",
  comma: ",",
  excl: "!",
  equals: "=",
};

/** The named entities and numeric references a browser reads inside an attribute. */
function decodeEntities(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);?/gi, (_m, hex: string) =>
      safeCodePoint(Number.parseInt(hex, 16)),
    )
    .replace(/&#(\d+);?/g, (_m, dec: string) =>
      safeCodePoint(Number.parseInt(dec, 10)),
    )
    .replace(/&([a-z]+);/gi, (m, name: string) => {
      const known = NAMED_REFERENCES[name.toLowerCase()];
      return known !== undefined && name.toLowerCase() !== "amp" ? known : m;
    })
    .replace(/&amp;/gi, "&");
}

function safeCodePoint(code: number): string {
  try {
    return String.fromCodePoint(code);
  } catch (_error) {
    return "";
  }
}

/** An attribute value as a browser reads an address: decoded, control characters and spaces dropped. */
function addressOf(value: string): string {
  // eslint-disable-next-line no-control-regex
  return decodeEntities(value).replace(/[\u0000- \u007f]+/g, "").toLowerCase();
}

/** Whether an address leaves the page: `http:`, `https:` or a `//` start. */
function isOutsideAddress(address: string): boolean {
  return /^(https?:|\/\/)/.test(address);
}

/** Attributes whose value is an address a page can be sent to or load from. */
const ADDRESS_ATTRIBUTES = new Set([
  "src",
  "href",
  "xlink:href",
  "action",
  "formaction",
  "poster",
  "data",
]);
/** The attributes the outside-address rule covers. */
const LOADING_ATTRIBUTES = new Set(["src", "href", "xlink:href"]);

interface Attribute {
  name: string;
  value: string;
}

interface Tag {
  name: string;
  attributes: Attribute[];
  /** Offset just past the opening tag. */
  end: number;
}

const TAG_PATTERN =
  /<([a-zA-Z][a-zA-Z0-9:-]*)((?:"[^"]*"|'[^']*'|[^'">])*)>/g;
const ATTRIBUTE_PATTERN =
  /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;

function parseAttributes(source: string): Attribute[] {
  const out: Attribute[] = [];
  for (const m of source.matchAll(ATTRIBUTE_PATTERN)) {
    out.push({
      name: m[1].toLowerCase(),
      value: m[2] ?? m[3] ?? m[4] ?? "",
    });
  }
  return out;
}

function parseTags(markup: string): Tag[] {
  const tags: Tag[] = [];
  for (const m of markup.matchAll(TAG_PATTERN)) {
    tags.push({
      name: m[1].toLowerCase(),
      attributes: parseAttributes(m[2]),
      end: (m.index ?? 0) + m[0].length,
    });
  }
  return tags;
}

/** `url(...)` targets in CSS text. */
function cssUrls(css: string): string[] {
  const out: string[] = [];
  for (const m of css.matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)"']*))\s*\)/gi)) {
    out.push(m[1] ?? m[2] ?? m[3] ?? "");
  }
  return out;
}

/** The sentence for a CSS outside address, or null when none. */
function cssProblem(file: string, css: string): string | null {
  if (/@import/i.test(css)) {
    return `${file}: has a CSS @import, which loads another stylesheet; a facet loads only its own files, so link the stylesheet from the page instead.`;
  }
  for (const target of cssUrls(css)) {
    if (isOutsideAddress(addressOf(target))) {
      return `${file}: a CSS url() points outside the page ("${clip(target)}"); a facet loads only its own files.`;
    }
  }
  return null;
}

function clip(value: string): string {
  const flat = value.replace(/\s+/g, " ").trim();
  return flat.length > 60 ? `${flat.slice(0, 59)}...` : flat;
}

/** The markup rules for one html or svg file, one sentence per rule broken. */
function markupProblems(file: string, text: string): string[] {
  const problems: string[] = [];
  const markup = text.replace(/<!--(?:-?>|[\s\S]*?(?:--!?>|$))/g, " ");
  const tags = parseTags(markup);
  let inlineScript = false;
  let eventAttribute: string | null = null;
  let scriptUrl = false;
  let outside: { attribute: string; value: string } | null = null;
  let styleProblem: string | null = null;

  for (const tag of tags) {
    if (tag.name === "script") {
      const hasSrc = tag.attributes.some((a) => a.name === "src");
      const close = markup.slice(tag.end).search(/<\/script/i);
      const body = close < 0 ? "" : markup.slice(tag.end, tag.end + close);
      if (!hasSrc || body.trim() !== "") {
        inlineScript = true;
      }
    }
    if (tag.name === "style") {
      const close = markup.slice(tag.end).search(/<\/style/i);
      const body =
        close < 0 ? markup.slice(tag.end) : markup.slice(tag.end, tag.end + close);
      styleProblem = styleProblem ?? cssProblem(file, body);
    }
    for (const attribute of tag.attributes) {
      const attributeName = decodeEntities(attribute.name);
      if (/^on[a-z]/.test(attributeName) && eventAttribute === null) {
        eventAttribute = attributeName;
      }
      if (attribute.name === "style") {
        styleProblem = styleProblem ?? cssProblem(file, decodeEntities(attribute.value));
      }
      const address = addressOf(attribute.value);
      if (
        ADDRESS_ATTRIBUTES.has(attribute.name) &&
        address.startsWith("javascript:")
      ) {
        scriptUrl = true;
      }
      if (
        LOADING_ATTRIBUTES.has(attribute.name) &&
        isOutsideAddress(address) &&
        outside === null
      ) {
        outside = { attribute: attribute.name, value: attribute.value };
      }
    }
  }

  if (inlineScript) {
    problems.push(
      `${file}: has an inline script, which the page's frame blocks; put the code in a file such as app.js and load it with <script src="app.js"></script>.`,
    );
  }
  if (eventAttribute !== null) {
    problems.push(
      `${file}: has an inline event attribute (${eventAttribute}), which the page's frame blocks; attach the handler in a script file with addEventListener.`,
    );
  }
  if (scriptUrl) {
    problems.push(
      `${file}: has a javascript: address, which the page's frame blocks; use a script file and addEventListener instead.`,
    );
  }
  if (outside !== null) {
    problems.push(
      `${file}: ${outside.attribute}="${clip(outside.value)}" points outside the page; a facet loads only its own files, so copy what it needs into the version.`,
    );
  }
  if (styleProblem !== null) {
    problems.push(styleProblem);
  }
  return problems;
}

/**
 * Hold a facet version to its contract. Returns every problem, one plain
 * sentence each, naming the file; empty means it passes. Never throws.
 */
export function checkFacet(source: ContentSource): string[] {
  const problems: string[] = [];
  const entry = CONTENT_ENTRY_FILES.facet;

  if (!FACET_NAME_PATTERN.test(source.name)) {
    problems.push(
      `The name "${source.name}" must be "facet-" followed by 1 to 40 lower-case letters, digits or hyphens.`,
    );
  }
  if (source.files.length > FACET_MAX_FILES) {
    problems.push(
      `The version has ${source.files.length} files and a facet may have at most ${FACET_MAX_FILES}.`,
    );
  }
  if (!source.files.some((f) => f.rel === entry && !f.symlink)) {
    problems.push(
      `There is no ${entry} at the top of the version; it is the page the owner opens.`,
    );
  }

  let total = 0;
  let largest: { rel: string; bytes: number } | null = null;
  for (const file of source.files) {
    const rel = file.rel;
    const badPath = pathProblem(rel);
    if (badPath !== null) {
      problems.push(badPath);
      continue;
    }
    if (file.symlink) {
      problems.push(`${rel}: is a symbolic link; a facet holds plain files only.`);
      continue;
    }
    const ext = extensionOf(rel);
    if (!FACET_ALLOWED_EXTENSIONS.includes(ext)) {
      problems.push(
        `${rel}: the file type is not allowed; a facet holds only ${FACET_ALLOWED_EXTENSIONS.join(", ")} files.`,
      );
      continue;
    }
    let bytes: Buffer;
    try {
      bytes = readFileSync(file.abs);
    } catch (error: unknown) {
      problems.push(
        `${rel}: could not be read (${error instanceof Error ? error.message : String(error)}).`,
      );
      continue;
    }
    total += bytes.length;
    if (largest === null || bytes.length > largest.bytes) {
      largest = { rel, bytes: bytes.length };
    }
    if (bytes.includes(0)) {
      problems.push(`${rel}: contains a NUL byte, so it is not a text file.`);
      continue;
    }
    const text = decodeUtf8(bytes);
    if (text === null) {
      problems.push(`${rel}: is not valid UTF-8 text.`);
      continue;
    }
    if (ext === "html" || ext === "svg") {
      problems.push(...markupProblems(rel, text));
    } else if (ext === "css") {
      const css = cssProblem(rel, text);
      if (css !== null) {
        problems.push(css);
      }
    }
  }
  if (total > FACET_MAX_TOTAL_BYTES) {
    problems.push(
      `The files hold ${total} bytes in all and a facet may hold at most ${FACET_MAX_TOTAL_BYTES}${largest !== null ? `; the largest is ${largest.rel}` : ""}.`,
    );
  }
  return problems;
}
