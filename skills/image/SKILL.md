---
name: image
description: |
  Make an image from a text prompt, look at an image, and edit a PNG (crop, resize,
  round mask, color, blur, layer). Use when a task needs a picture made, checked or
  changed: an avatar or thumbnail, an illustration, a mock-up, a smaller copy of an
  existing image.
license: MIT
metadata:
  author: self-improving-agent
  version: "1.0.0"
---

# Image Skill

Three jobs, three tools:

| Job    | Tool                                                     |
| ------ | -------------------------------------------------------- |
| Make   | `generate_image` (and `list_image_models` to pick one)   |
| Look   | `read_file` on the image's path                          |
| Change | the image kit, `kit.ts` in this skill, in `execute_code` |

Loading this skill is what makes `generate_image` and `list_image_models`
available. They exist only when the provider is OpenRouter and a key is set: an
agent whose provider is Anthropic cannot generate images, and switching its
provider to OpenRouter brings them back. If they are not in your tools after
loading, say that image generation is not available here and why; looking and
editing still work.

## Make an image

`generate_image({ prompt })` saves one image to a file and returns its path,
type, pixel size, the model and what it cost. When the provider reports that
cost, the tool also reports it to the host, which records it with the agent's
other usage; you do not need to report it yourself. When the user asks what
an image cost, quote the result.

**Every call spends the user's money** (about a cent with the default model, a
lot more with some others). So make one image, look at it, then decide. Do not
generate a batch of variations unless the user asked for options. When a result
says the credit or the key's limit has run out, tell the user; retrying will
not help.

**Writing the prompt.** Describe the picture, not the task. Say what the
subject is, the style (flat vector, 3D render, watercolor, photo), the
composition (centered, close-up, plenty of empty space), the colors, and the
background. Say "no text, no letters" unless you want text; most models draw
text badly. One clear subject works better than a list of things.

```
generate_image({
  prompt: "A small friendly robot holding a wrench, flat vector icon, centered, " +
    "thick outlines, teal and orange on a dark navy background, no text"
})
```

**Options** (all optional):

- `aspect_ratio`: `"1:1"` (default), `"16:9"`, `"3:4"` and so on.
- `resolution`: `"1K"` by default. Bigger costs more and is rarely needed.
- `seed`: the same seed and prompt give much the same picture, so you can
  change one detail and keep the rest.
- `input_images`: paths of up to 16 images to work from. Use it to restyle or
  alter an existing picture ("the same robot, now waving").
- `file_name`: a name for the saved file.
- `model`, `output_format`, `background`: see below.

**Picking another model.** The default is a cheap general model that returns a
PNG. For a transparent background, an SVG, sharp text, a photo look or a
different price, call `list_image_models()` for the list, then
`list_image_models({ model: "<id>" })` for the parameters that model accepts
and its price per image. A model other than the default is sent only the
parameters you pass, so pass the ones you need.

## Look at an image

`read_file` on the path shows you the picture. Look at every image before you
call it done: check the subject, the framing, stray text and the edges.

An image of more than a few megabytes is not shown. Make a smaller copy with
the kit (`resize` to 1024 wide is plenty) and read that. When you cannot be
shown images at all, check with numbers: `info()` for the size and `stats()`
for the average color, brightness and how much is transparent.

## Change an image

The kit is one TypeScript file with no dependencies. Import it in
`execute_code` by its full path:

```typescript
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const kit = await import(pathToFileURL(resolve("skills/image/kit.ts")).href);

const image = kit.readPng("/full/path/from/generate_image.png");
const avatar = kit.circleMask(kit.resize(kit.cropSquare(image), 256));
console.log(kit.writePng("/full/path/avatar-256.png", avatar));
console.log(kit.stats(avatar));
```

**Where the kit is.** When this skill's text began with a line saying it was
served from a named directory, use `<that directory>/kit.ts` in place of
`resolve("skills/image/kit.ts")`. Otherwise the path above is right:
`execute_code` runs from the project root.

Write the result next to the source image, under a new name. Every operation
returns a new image and leaves its input alone.

| Function                                              | What it does                                                         |
| ----------------------------------------------------- | -------------------------------------------------------------------- |
| `readPng(path)`, `writePng(path, image)`              | Read and write a PNG file                                            |
| `decodePng(bytes)`, `encodePng(image)`                | The same on bytes                                                    |
| `info(path)`                                          | Format, width, height, bytes of a PNG, JPEG, WebP or GIF             |
| `create(width, height, color?)`                       | A blank image, transparent by default                                |
| `crop(image, x, y, width, height)`                    | Cut out a rectangle                                                  |
| `cropSquare(image)`                                   | The largest centered square                                          |
| `resize(image, width, height?)`                       | Scale; leave `height` out to keep the proportions                    |
| `flip(image, "horizontal" \| "vertical")`             | Mirror                                                               |
| `rotate90(image, turns?)`                             | Quarter turns clockwise                                              |
| `pad(image, pixels, color?)`                          | Add a border; `pixels` is a number or `{ top, right, bottom, left }` |
| `circleMask(image)`                                   | Keep a centered circle, the rest transparent                         |
| `grayscale(image)`                                    | Shades of grey                                                       |
| `adjust(image, { brightness, contrast, saturation })` | Multipliers; 1 leaves it as it is                                    |
| `blur(image, radius)`                                 | Soften                                                               |
| `composite(base, top, x?, y?, opacity?)`              | Draw one image over another                                          |
| `stats(image)`                                        | Average color, brightness, share that is visible                     |

An image is `{ width, height, data }` with `data` as RGBA bytes, four a pixel,
row by row from the top left, so anything the kit lacks is a short loop over
`data`. A color is `[red, green, blue, alpha?]`, each 0 to 255.

**Limits.** The kit reads and writes PNG only (not interlaced). To edit a JPEG
or WebP, generate it again as a PNG, or pass it to `generate_image` as an input
image with `output_format: "png"`. The kit does not draw shapes or text; for
those, describe them in a prompt.

When you find yourself writing the same pixel loop a second time, it belongs
in the kit: add it in a new version of this skill.
