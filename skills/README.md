# Skills

A skill is a workflow or body of know-how the agent loads when a task calls for it. Only a short
description of each skill is always in context; the full text is read on demand, so the library
can grow without growing every request.

## Layout

One directory per skill, one level deep. The directory name is the skill's name.

```
skills/
├── README.md                 # this file (not a skill)
├── <name>/
│   ├── SKILL.md              # required: frontmatter + instructions
│   └── …                     # optional supporting files
```

Supporting files sit beside `SKILL.md`, for example `image/kit.ts` (a toolkit the agent imports
in `execute_code`), `solid/references/*.md` (reference notes the skill points to) and
`code-execution/examples/*.ts`. They may be `.md`, `.ts`, `.js` or `.json`.

## SKILL.md

```markdown
---
name: <name> # must equal the directory name
description: | # required: what the skill is for and when to load it
  One or two sentences an agent can match a task against.
---

# Title

Principles, examples and the workflow, in that spirit: guidance over rigid steps.
```

`name` and `description` are the only fields the loader uses. Plain, quoted and block-scalar
(`|`, `>`) values all work. Other fields (`license`, `metadata`) are kept for people.

## How the agent uses them

1. At startup the loader (`src/utils/skills-loader.ts`) reads each `skills/<name>/SKILL.md`
   frontmatter.
2. The list of names and descriptions reaches the model as a context message at the head of each
   request (`src/middleware/skills.ts`), tagged `<host-context source="host" kind="skills">`.
3. When a task matches, the agent calls `load_skill` with the name and gets the full `SKILL.md`.
   The body says which version and directory it came from, so the agent can read the skill's
   supporting files there.

The list is read once per process, so a new or changed skill is picked up on the next restart.

## Skills are components

Each skill is also a component, `skill-<name>`. The files in this directory are its seed. A host
may serve a newer version of a skill from the directory where it keeps component versions, and
that version is checked against a built-in content contract (frontmatter, file types, size
budgets) before it is served. See `docs/COMPONENTS.md` §10.

So the agent never edits this directory to change itself. A new or changed skill is a component
version made in a self-task (`start_self_task` with the `iterate-component` skill), and it governs
only after the agent's keeper accepts it. A person changing the repository edits these files
directly, like any other source.

## Writing a good skill

- Say when to use it in the `description`; that is all the agent sees before loading it.
- Prefer principles and examples to numbered procedures.
- Keep one skill to one job; split it rather than letting it sprawl.
- Don't duplicate another skill; point to it.
- Refer to real paths and tool names, and check they still exist.
