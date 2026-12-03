import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { COLON_COMMAND_ALIASES, MODELS, PRESET_NAMES } from "../src/index";

/**
 * Contract cover for the README command table: every colon command that
 * `src/index.ts` registers must stay discoverable from README.md, either as a
 * table row or through a link to the `docs/usage.md` section that documents
 * the preset and model shortcuts. The reverse direction is pinned too, so a
 * removed alias cannot linger in the table.
 */

const readme = readFileSync("README.md", "utf8");
const usage = readFileSync("docs/usage.md", "utf8");

const tableCommands = new Set(
  readme
    .split(/\r?\n/)
    .map((line) => /^\| `(\/glm-vision:[^`]+)` \|/.exec(line)?.[1])
    .filter((command): command is string => command !== undefined),
);

const shortcutCommands = new Set([
  ...PRESET_NAMES.map((preset) => `/glm-vision:${preset}`),
  ...MODELS.map((model) => `/glm-vision:${model}`),
]);

const registeredCommands = new Set(COLON_COMMAND_ALIASES.map((alias) => `/${alias.name}`));

const SHORTCUT_DOC_LINKS = [
  { anchor: "docs/usage.md#commands", heading: "## Commands" },
  { anchor: "docs/usage.md#prompt-presets", heading: "## Prompt presets" },
  { anchor: "docs/usage.md#available-vision-models", heading: "## Available vision models" },
] as const;

describe("README command table", () => {
  it("lists every registered command that is not a preset or model shortcut", () => {
    const missing = [...registeredCommands].filter(
      (command) => !shortcutCommands.has(command) && !tableCommands.has(command),
    );

    expect(missing).toEqual([]);
  });

  it("lists no command that src/index.ts stopped registering", () => {
    const stale = [...tableCommands].filter((command) => !registeredCommands.has(command));

    expect(stale).toEqual([]);
  });

  it.each(SHORTCUT_DOC_LINKS)(
    "points preset and model shortcuts at $anchor",
    ({ anchor, heading }) => {
      expect(readme, `README should link ${anchor}`).toContain(`](${anchor})`);
      expect(usage.split(/\r?\n/), `${anchor} should document ${heading}`).toContain(heading);
    },
  );
});
