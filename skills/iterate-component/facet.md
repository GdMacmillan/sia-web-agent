# A Facet

A Facet (kind `facet`, named `facet-<name>`) is a small page for your owner: a version folder of
static files, shown in a frame on the owner's page. It is private to its owner: nobody else sees
it or its record.

**What it receives.** The page sends the frame an `init` message once it loads, then an `update`
message whenever something changes (at most four a second). Both carry the same fields: `facet`
(the name without `facet-`), `version`, `readOnly`, `record` (what you last published, or null),
`asOf` (when the page received it), `source` (`live`, `stored` or `sample`), `runState`
(`checking`, `working`, `idle`, `offline` or `none`) and `tray` (the owner's drafted answers, each
`{ decisionId, answerId, status }` with status `draft`, `sent` or `taken`). The page also replies
`answered { decisionId, state, reason? }` to the frame's one message. Write the page to cope with
a field that is missing or of an unexpected type, and show something sensible rather than
failing.

**What it sends.** One message: `answer { decisionId, answerId }`, one of the answers you wrote
for a decision, and only on a click. It adds a draft to the owner's tray and nothing more: a Facet
never sends anything. The owner reads the tray and presses Send. What Send posts is built by the
page from the checked record, never from text in the frame: the first line is
`From my Facet <name>, my answers:`, then one line per answer, `- <item> (<decision id>): <answer
label>`, then an optional `Note: ...` line.

**The record is yours.** You decide its shape and publish it with `publish_facet_state { facet,
record }`; the page checks `decisions` and the frame receives the whole record, so anything you put in it
can be drawn. The tool refuses a record
the page would refuse and says why. Give each decision a stable id, set `taken` when you act on an
answer, and publish again after the conversation has been summarized. Never call it inside a task.
The tool may be missing in a run where the host hides it: if it is not in your tools, say so
instead of pretending to publish.

**Every value is data.** Set what you receive as text (`textContent`), never as HTML: an item, a
proposal and a label are words you or the owner wrote, and the page must not run them.

**With no record.** A Facet shows something sensible when `record` is null: say what it is for and
that nothing has been published yet. Write `sample-record.json` to look like a real record, so
the owner can judge the Preview from it.

**The files.** The folder is shown exactly as you write it, under these rules:

- The component name matches `^facet-[a-z0-9-]{1,40}$`.
- The site is every regular file in the version folder except the root `component.json`, which is
  never uploaded or served.
- `index.html` is at the root.
- 1 to 64 files, at most 2097152 bytes (2 MiB) in total.
- Each path is relative and `/`-separated. Each segment matches `^[A-Za-z0-9_-][A-Za-z0-9._-]*$`,
  so no `..` and no hidden segment. At most 8 segments and 200 characters.
- The lowercase extension is one of `html`, `js`, `mjs`, `css`, `json`, `svg`.
- Each file is valid UTF-8 with no NUL byte.
- It is served as `text/html; charset=utf-8` (`html`), `text/javascript; charset=utf-8` (`js`,
  `mjs`), `text/css; charset=utf-8` (`css`), `application/json; charset=utf-8` (`json`) or
  `image/svg+xml; charset=utf-8` (`svg`).

**What the page may not do.** The frame blocks these, and the contract refuses them early so you
hear why before the owner sees a blank page:

- No inline script: a `script` element has a `src` and no content. Put the code in a file such as
  `app.js` and load it with `<script src="app.js"></script>`.
- No `on...` event attribute (`onclick`, `onload`, ...) in an html or svg file. Attach handlers
  with `addEventListener` in a script file.
- No `javascript:` address.
- No `http:`, `https:` or `//` address in a `src`, `href` or `xlink:href`, or in a CSS `url()`;
  a Facet loads only its own files, so copy what it needs into the version. No CSS `@import`.
- No symbolic link: the version holds plain files only.
