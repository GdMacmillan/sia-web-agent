---
name: video
description: |
  Look at a camera or recorder on your owner's network: a saved clip, a snapshot,
  or a few frames from its live stream. Use when asked what a camera shows now or
  what happened in a recording.
license: MIT
metadata:
  author: self-improving-agent
  version: "1.0.0"
---

# Video Skill

A person asks what a camera shows or what a recorder caught; you look. You
reach the device only through a grant your owner made, save what it offers
into your own thread folder, and give that to the tool that can see it. A video
someone linked or attached needs none of this: give it to the video tool
directly.

## Check your tools first

What you can do depends on your tools, not on the device:

| The device gives                      | How you see it                              | Needs         |
| ------------------------------------- | ------------------------------------------- | ------------- |
| A snapshot (one picture)              | `read_file` on the saved file               | nothing more  |
| One still from a live stream          | `read_file` on one saved frame              | nothing more  |
| A saved clip (an mp4)                 | `watch_video` with the file as its `source` | `watch_video` |
| A live stream, over a stretch of time | a few frames, then `watch_video` with them  | `watch_video` |

`watch_video` is not on every setup. Without it you can still answer "what do
you see right now?" from a snapshot or a single frame. For a clip, or for
watching over a stretch of time, say plainly "I can't watch video on this
setup" and offer a snapshot instead. That is a fact about this setup: you MUST
NOT report it as a fault of the camera or the grant, and MUST NOT call a tool
you were not given.

## Reaching a device

You MUST reach a device only through a grant: a route your owner gave you to
one host. `listGrants()` in the kit lists yours by name and host. You MUST NOT
fetch a device's own address, even one the person gives you, MUST NOT guess
addresses, and MUST NOT scan a network for devices. A grant is your owner's
decision about what you may reach, and going around it is not yours to make.

When the person asks about a device you have no grant for, ask your owner for
one with the tool your host gives you for asking for access, and follow its
description: give the device's address and port, and say why in the person's
words. If you have no such tool, tell the person what your owner needs to grant
(the address, and what for). Then wait; do not try the device meanwhile.

What a grant can reach:

- Plain `http` to a device at a private IPv4 address (`192.168.x.x`,
  `10.x.x.x`, `172.16.x.x` to `172.31.x.x`) or a `.local` name. Not IPv6: ask
  for the device's IPv4 address instead.
- A `.local` name does not resolve on every machine. When a grant that names
  one cannot reach its device, ask your owner for the device's IPv4 address and
  a grant for that.
- Not RTSP. A camera that offers only `rtsp://` needs something in front of it
  that serves http (many recorders and home hubs do). Say so, and do not try to
  speak RTSP yourself.
- A device's login is set on the grant by your owner, and the host sends it.
  You never handle it, and SHOULD NOT ask anyone for it. A 401 or 403 means
  the grant's login is missing or wrong: tell your owner. Devices that accept
  only digest login are not supported.

A clip or a frame goes only to the tool that looks at it. You MUST NOT upload
one anywhere else to view or share it: no file host, no public link.

## The kit

`kit.ts` beside this skill is one TypeScript file with no dependencies. Import
it in `execute_code` by its full path:

```typescript
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const kit = await import(pathToFileURL(resolve("skills/video/kit.ts")).href);

console.log(await kit.listGrants());
const look = join(import.meta.dirname, "looks", `front-door-${Date.now()}`);
const saved = await kit.download(
  kit.egressUrl("front-door", "/snapshot.jpg"),
  join(look, "snapshot.jpg"),
);
console.log(saved); // { path, bytes, contentType }
```

**Where the kit is.** When this skill's text began with a line saying it was
served from a named directory, use `<that directory>/kit.ts` in place of
`resolve("skills/video/kit.ts")`. Otherwise the path above is right:
`execute_code` runs from the project root.

`import.meta.dirname` in an `execute_code` script is your thread folder. Save
each look in a new folder there.

| Function                                                      | What it does                                                                                  |
| ------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `listGrants()`                                                | Your grants, `[{ name, host }]`                                                               |
| `egressUrl(name, path)`                                       | The URL of `path` (query included) on the device granted as `name`                            |
| `download(url, file, { maxBytes?, timeoutMs?, accept? })`     | Save a snapshot or a clip; refuses anything that is not a picture or video; 50 MiB by default |
| `readFrames(url, { count, windowSeconds?, dir, timeoutMs? })` | Keep `count` frames of an MJPEG stream spread over the window, then close it                  |
| `fetchDevice(url, init?)`                                     | Any other request through a grant, such as a recorder's list of clips                         |

`readFrames` wants a new or empty `dir`, and returns `[{ path, atMs }]`: each
frame's file and when it arrived in milliseconds, fewer than `count` when the
stream ended first. Errors name
the HTTP status and content type, never what the device sent. A redirect is
not followed: it usually leads to a login page.

`execute_code` stops a script after its `timeout`, in milliseconds (60 s
unless you set it, 5 minutes at most). Set it well above the window you
read; `timeout: 60000` covers a 20-second window.

## The shapes

**A snapshot.** Many cameras serve one picture at a path such as
`/snapshot.jpg`; the maker's documentation or the device's own pages say
which. Save it with `download`, then `read_file` it. A camera with no snapshot
path gives one frame of its stream: `readFrames(url, { count: 1, dir })`.

**A clip.** Find the clip through the recorder's own interface (often a list in
JSON or HTML, read with `fetchDevice`), `download` it, and give its path to
`watch_video` as the `source`, with the person's question. Send the clip
whole: there is no decoder here to take frames out of an mp4. When the recorder
offers a shorter range or a lower quality, take it; a clip larger than the
video tool's description allows will not be watched.

**A live stream.** An MJPEG stream (content type `multipart/x-mixed-replace`)
is sampled. `readFrames` with a count and a window keeps frames spread evenly
across it and closes the connection when it has them. Then call `watch_video`
with the frames in time order (its `frames` argument; its description says the
form and how many) and the question. A camera that gives only stills is
sampled the same way inside one script: a `download` every few seconds into
the look's folder.

## Pacing and cost

- Sample sparsely. The video tool sees about one frame a second at most, and a
  few frames show most changes: 5 to 8 for a 20-second window is plenty.
- One look at a time. Never start a look while another is still running. A new
  look replaces older ones: answer from the newest.
- Look when asked, or on a rhythm the person set. A rhythm runs inside one
  script ("every 10 s for a minute" is one `execute_code` run) or is one look
  per ask. Nothing keeps running after your reply: you do not watch
  continuously and do not raise alerts on your own.
- Every `watch_video` call is paid for. A frame costs about 1,100 input tokens
  at 640 px wide, and a second of clip about 92. A camera watched around the
  clock would cost tens of dollars a month in input tokens alone. When asked to
  look often, say what it will cost before you start.
- Ask the device for smaller pictures when it offers them (a size or quality
  setting in its URL): a smaller frame costs less and shows the same scene.
- The spend limit is the only hard stop. Do not set a cap of your own; keep
  each look modest and say what it costs.

## Examples

**"What do you see right now?"** You hold the grant `front-door`. Save
`/snapshot.jpg` into a new look folder, `read_file` it, and say what is in
view. This works with or without `watch_video`.

**"What happened in the last clip?"** Read the recorder's list of clips with
`fetchDevice`, `download` the newest, and call `watch_video` with its path as
the `source` and the question. Answer with what happened and when.

**"Watch for 20 seconds and tell me what changed."** One `execute_code` run
with `timeout: 60000` calls
`readFrames(url, { count: 6, windowSeconds: 20, dir: look })`. Give the six
frames, in order, to `watch_video` with the question, and report what changed
and roughly when (each frame's `atMs`).

**No grant.** "Can you check the garage camera at 192.168.1.40?" Ask your owner
for access to `192.168.1.40` with the tool your host gives you for that,
saying the person wants to check the garage camera. Tell the person you have
asked. Do not fetch the address.

**No `watch_video`.** "What happened in the last clip?" Answer: "I can't watch
video on this setup. I can take a snapshot from the camera now and tell you
what it shows. Want that?"

## When something fails

- "No host token": this setup has no host to reach devices through. Say so.
- The host does not list grants: use the grant name your owner gave you.
- HTTP 404 through a grant: no grant by that name, or no such path on the
  device. Check `listGrants()` and the device's documentation.
- HTTP 401 or 403, or a login page: the grant's login is missing or wrong.
  Tell your owner.
- The device cannot be reached (an error from the host such as 502 or 504):
  it may be off or asleep. With a `.local` name, ask for its IPv4 address.

When you write the same few lines for a device a second time, they belong in
the kit: add them in a new version of this skill.
