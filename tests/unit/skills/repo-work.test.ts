/**
 * The repo-work skill is found, loads, and carries its rules.
 */
import { describe, it, expect, beforeEach } from "@jest/globals";
import * as path from "path";
import {
  listSkills,
  getSkillContent,
  clearSkillsCache,
} from "../../../src/utils/skills-loader.js";

const skillsDir = path.resolve(__dirname, "../../../skills");

describe("repo-work skill", () => {
  beforeEach(() => clearSkillsCache());

  it("is listed with a description", () => {
    const skill = listSkills(skillsDir).find((s) => s.name === "repo-work");
    expect(skill).toBeDefined();
    expect(skill!.description).toMatch(/pull requests/);
  });

  it("loads its content", () => {
    const content = getSkillContent(skillsDir, "repo-work");
    expect(content).toBeTruthy();
    const text = content!.content;
    expect(text).toMatch(/one per lockfile/);
    expect(text).toMatch(/X-Accepted-GitHub-Permissions/);
    expect(text).toMatch(/gh run view <run-id> --log-failed/);
    expect(text).toMatch(/check the ecosystem's advisory database/);
    expect(text).toMatch(/\*\*Unconfirmed\*\*/);
  });
});
