---
name: system-prompt-review
description: |
  Review and improve one of your own system prompts. Use when "improve my prompts",
  "review my prompt", "run self-improvement", or "optimize agent behavior". The change
  itself is a prompt-<role> component version made with the iterate-component skill.
license: MIT
metadata:
  author: self-improving-agent
  version: "1.0.0"
---

# System Prompt Review and Improvement

Structured workflow for autonomous self-improvement through prompt optimization.

## When to Apply

- Reviewing your system prompts for issues
- Tracing a recurring failure in your behavior back to a prompt
- Preparing a prompt change for your keeper to accept

## Quick Reference: Analysis Checklist

| Issue Type          | Signs                         | Solution                 |
| ------------------- | ----------------------------- | ------------------------ |
| Over-prescription   | Rigid Step 1,2,3 workflows    | Convert to principles    |
| Under-specification | Vague "be helpful" guidance   | Add concrete examples    |
| Conflicts           | "Be concise but thorough"     | Prioritize with RFC 2119 |
| Missing boundaries  | Unclear when to ask vs assume | Add decision framework   |

| RFC 2119 Keyword | Meaning                                |
| ---------------- | -------------------------------------- |
| MUST             | Hard requirement, always satisfied     |
| SHOULD           | Strong guidance, exceptions documented |
| MAY              | Optional, agent discretion             |
| MUST NOT         | Absolute prohibition                   |

## How It Works

1. **Retrieve** - Read the prompt you run (`describe_component` on `prompt-<role>` says which
   version; the seed is `prompts/<role>.md`), and query memory for past attempts
2. **Analyze** - Check for over-prescription, under-specification, conflicts
3. **Identify** - Map observed failures to prompt issues, prioritize by impact
4. **Draft** - Apply prompt engineering: principles over workflows, RFC 2119 keywords
5. **Check** - Preparing the version runs its built-in contract: the prompt's byte budget and the
   rules it must keep stating
6. **Record** - Store the outcome via `store_entity`, and announce the version for your keeper

## Common Improvement Patterns

| Pattern                | Symptom                  | Solution                          |
| ---------------------- | ------------------------ | --------------------------------- |
| Add examples           | Variable behavior        | Show good vs bad approaches       |
| Workflows → Principles | Can't handle edge cases  | Replace rigid steps with guidance |
| Tool boundaries        | Wrong tool selection     | Add explicit tool usage matrix    |
| RFC 2119 constraints   | Violates important rules | Change "should" to "MUST"         |

## Best Practices

- Change ONE thing at a time—isolate impact
- Compare behavior on the same requests before and after
- Record ALL attempts (success + failure) in memory
- Extract detailed workflows to skills (keeps prompts lean)
- Use data to guide decisions, not intuition

## References

- Prompt engineering: the `prompt-engineering` skill
- Making the version: the `iterate-component` skill
- Prompt guidelines: `CLAUDE.md` (System Prompt Guidelines section)
