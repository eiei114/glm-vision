import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  COLON_COMMAND_ALIASES,
  DEFAULT_CONFIG,
  MAX_REQUEST_TIMEOUT_MS,
  MIN_REQUEST_TIMEOUT_MS,
  MODELS,
  PRESET_NAMES,
  PRESET_PROMPTS,
  createGlmVisionExtension,
  describeImage,
  extractImage,
  hasImageContent,
  loadCache,
  loadConfig,
  makeCacheEntry,
  normalizeRequestTimeoutMs,
  saveCache,
  saveConfig,
} from "../src/index";

// Wrap the real fs functions so failure-injection tests can mock single calls
// (the node:fs ESM namespace itself cannot be spied on).
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, renameSync: vi.fn(actual.renameSync), writeFileSync: vi.fn(actual.writeFileSync) };
});

const tempDirs: string[] = [];

function tempConfigPath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "glm-vision-"));
  tempDirs.push(dir);
  return path.join(dir, "nested", "glm-vision.json");
}

function setupExtension(configPath = tempConfigPath()) {
  const handlers = new Map<string, (...args: any[]) => any>();
  const commands = new Map<string, any>();
  const pi = {
    on: vi.fn((event: string, handler: (...args: any[]) => any) => {
      handlers.set(event, handler);
    }),
    registerCommand: vi.fn((name: string, command: any) => {
      commands.set(name, command);
    }),
  };

  // Isolate the cache alongside the config so tests never read or write
  // the user's real ~/.pi/glm-vision-cache.json. Both files live under the
  // same temp dir, cleaned up by afterEach.
  const cachePath = path.join(path.dirname(configPath), "glm-vision-cache.json");
  createGlmVisionExtension({ configPath, cachePath })(pi as any);
  return { handlers, commands, configPath, cachePath };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("image extraction", () => {
  it("extracts Pi image blocks with source data", () => {
    expect(
      extractImage([
        { type: "text", text: "ignored" },
        { type: "image", source: { data: "abc", mediaType: "image/jpeg" } },
      ]),
    ).toEqual({ base64: "abc", mediaType: "image/jpeg" });
  });

  it("extracts legacy image blocks and data URLs", () => {
    expect(extractImage([{ type: "image", data: "xyz" }])).toEqual({
      base64: "xyz",
      mediaType: "image/png",
    });
    expect(
      extractImage([{ type: "image_url", image_url: { url: "data:image/webp;base64,webpdata" } }]),
    ).toEqual({ base64: "webpdata", mediaType: "image/webp" });
  });

  it("detects image-bearing content", () => {
    expect(hasImageContent([{ type: "text", text: "no image" }])).toBe(false);
    expect(hasImageContent([{ type: "image_url", image_url: { url: "https://example.com/a.png" } }])).toBe(
      true,
    );
  });
});

describe("config", () => {
  it("returns defaults when config is absent or invalid", () => {
    const configPath = tempConfigPath();
    expect(loadConfig(configPath)).toEqual(DEFAULT_CONFIG);

    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, "not json");
    expect(loadConfig(configPath)).toEqual(DEFAULT_CONFIG);
  });

  it("reads and writes config while preserving defaults", () => {
    const configPath = tempConfigPath();
    saveConfig({ model: "glm-4.6v-flash", enabled: false }, configPath);

    expect(loadConfig(configPath)).toMatchObject({
      ...DEFAULT_CONFIG,
      model: "glm-4.6v-flash",
      enabled: false,
    });
  });

  it("persists a custom request timeout", () => {
    const configPath = tempConfigPath();
    saveConfig({ model: "glm-4.6v", requestTimeoutMs: 180_000 }, configPath);

    expect(loadConfig(configPath)).toMatchObject({ ...DEFAULT_CONFIG, requestTimeoutMs: 180_000 });
  });

  it("writes the exact pretty-printed JSON of the normalized config", () => {
    const configPath = tempConfigPath();
    saveConfig({ ...DEFAULT_CONFIG }, configPath);

    expect(fs.readFileSync(configPath, "utf-8")).toBe(JSON.stringify(DEFAULT_CONFIG, null, 2));
  });

  it("keeps the previous config readable when the rename step fails", () => {
    const configPath = tempConfigPath();
    saveConfig({ model: "glm-4.6v-flash", enabled: false, cacheMaxEntries: 7 }, configPath);
    vi.mocked(fs.renameSync).mockImplementationOnce(() => {
      throw new Error("rename failed");
    });

    expect(() => saveConfig({ ...DEFAULT_CONFIG }, configPath)).toThrow("rename failed");

    expect(loadConfig(configPath)).toMatchObject({
      model: "glm-4.6v-flash",
      enabled: false,
      cacheMaxEntries: 7,
    });
    expect(fs.readdirSync(path.dirname(configPath)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("removes the temp file and keeps the previous config when the write step fails", () => {
    const configPath = tempConfigPath();
    saveConfig({ model: "glm-4.6v-flash" }, configPath);
    const realWriteFileSync = vi.mocked(fs.writeFileSync).getMockImplementation()!;
    vi.mocked(fs.writeFileSync).mockImplementationOnce((file, _data) => {
      realWriteFileSync(file, "{ truncated");
      throw new Error("disk full");
    });

    expect(() => saveConfig({ ...DEFAULT_CONFIG }, configPath)).toThrow("disk full");

    expect(loadConfig(configPath).model).toBe("glm-4.6v-flash");
    expect(fs.readdirSync(path.dirname(configPath)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("normalizes invalid request timeouts to the default and clamps out-of-range values", () => {
    expect(normalizeRequestTimeoutMs(undefined)).toBe(DEFAULT_CONFIG.requestTimeoutMs);
    expect(normalizeRequestTimeoutMs("30" as unknown)).toBe(DEFAULT_CONFIG.requestTimeoutMs);
    expect(normalizeRequestTimeoutMs(Number.NaN)).toBe(DEFAULT_CONFIG.requestTimeoutMs);
    expect(normalizeRequestTimeoutMs(0)).toBe(MIN_REQUEST_TIMEOUT_MS);
    expect(normalizeRequestTimeoutMs(10_000_000)).toBe(MAX_REQUEST_TIMEOUT_MS);
    expect(normalizeRequestTimeoutMs(90_500.4)).toBe(90_500);
  });

  it("warns when requestTimeoutMs is invalid in the config file", () => {
    const configPath = tempConfigPath();
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify({ requestTimeoutMs: "soon" }));

    expect(loadConfig(configPath)).toMatchObject({
      requestTimeoutMs: DEFAULT_CONFIG.requestTimeoutMs,
    });
  });
});

describe("vision API", () => {
  it("sends image data to GLM vision and returns text", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => ({
      ok: true,
      json: async () => ({ choices: [{ message: { content: "image description" } }] }),
    }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      describeImage(
        { base64: "abc", mediaType: "image/png" },
        "glm-4.6v",
        "describe it",
        "secret",
      ),
    ).resolves.toBe("image description");

    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.z.ai/api/coding/paas/v4/chat/completions",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ Authorization: "Bearer secret" }),
      }),
    );
    const [, requestInit] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    const body = JSON.parse(requestInit.body as string);
    expect(body).toMatchObject({ model: "glm-4.6v", max_tokens: 4096 });
    expect(body.messages[0].content[2].image_url.url).toBe("data:image/png;base64,abc");
  });

  it("preserves the parser error as the cause for invalid JSON responses", async () => {
    const parseError = new SyntaxError("unexpected token");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        json: async () => {
          throw parseError;
        },
      })),
    );

    await expect(
      describeImage(
        { base64: "abc", mediaType: "image/png" },
        "glm-4.6v",
        "describe it",
        "secret",
      ),
    ).rejects.toMatchObject({
      message: "Z.AI returned invalid JSON: unexpected token",
      cause: parseError,
    });
  });
});

describe("extension behavior", () => {
  const before = { type: "text", text: "Read context before image" };
  const imageBlock = { type: "image", data: "abc", mediaType: "image/png" };
  const after = { type: "text", text: "Read context after image" };
  const mixedRead = {
    toolName: "read",
    content: [null, before, { type: "text", text: 42 }, imageBlock, { type: "image" }, after, []],
  };

  it("keeps original text and image in order when the GLM API fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: false, status: 500, headers: new Headers(), text: async () => "upstream down" })),
    );
    const { handlers } = setupExtension();

    const result = await handlers.get("tool_result")?.(
      mixedRead,
      {
        model: { provider: "zai" },
        modelRegistry: { getApiKeyForProvider: vi.fn(async () => "secret") },
      },
    );

    expect(result.content).toEqual([
      {
        type: "text",
        text: "[glm-vision error: Z.AI service error (HTTP 500). Retried automatically; try again later if it persists: upstream down]",
      },
      before,
      imageBlock,
      after,
    ]);
  });

  it("keeps original text and image in order when there is no API key", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const { handlers } = setupExtension();

    const result = await handlers.get("tool_result")?.(mixedRead, {
      model: { provider: "zai" },
      modelRegistry: { getApiKeyForProvider: vi.fn(async () => undefined) },
    });

    expect(result.content).toEqual([
      {
        type: "text",
        text: "[glm-vision error: no zai API key found. Authenticate or configure the zai provider in Pi, then retry the read.]",
      },
      before,
      imageBlock,
      after,
    ]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("replaces mixed read content with only the fresh or cached description on success", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => ({
      ok: true,
      json: async () => ({ choices: [{ message: { content: "image description" } }] }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    const { handlers } = setupExtension();
    const ctx = {
      model: { provider: "zai" },
      modelRegistry: { getApiKeyForProvider: vi.fn(async () => "secret") },
    };

    const result = await handlers.get("tool_result")?.(mixedRead, ctx);

    expect(result.content).toEqual([
      { type: "text", text: "[glm-vision: glm-4.6v | images: 1]\n\nimage description" },
    ]);
    const cached = await handlers.get("tool_result")?.(mixedRead, ctx);
    expect(cached.content).toEqual([
      { type: "text", text: "[glm-vision: glm-4.6v, prompt=default, cache hit]\n\nimage description" },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const requestInit = fetchMock.mock.calls[0][1];
    const requestContent = JSON.parse(requestInit?.body as string).messages[0].content;
    expect(requestContent.at(-1).image_url.url).toBe("data:image/png;base64,abc");
  });

  it("does not intercept non-zai models", async () => {
    const { handlers } = setupExtension();

    await expect(
      handlers.get("tool_result")?.(
        { toolName: "read", content: [{ type: "image", data: "abc" }] },
        { model: { provider: "openai" } },
      ),
    ).resolves.toBeUndefined();
  });

  it("handles command status, toggles, model switching, and completions", async () => {
    const { commands, configPath } = setupExtension();
    const command = commands.get("glm-vision");
    const notify = vi.fn();
    const ctx = { ui: { notify } };

    expect(command.getArgumentCompletions("glm-4.6v-f")).toEqual([
      { value: "glm-4.6v-flash", label: "glm-4.6v-flash" },
      { value: "glm-4.6v-flashx", label: "glm-4.6v-flashx" },
    ]);

    await command.handler("", ctx);
    expect(notify.mock.lastCall?.[0]).toContain("glm-vision: ON");
    expect(notify.mock.lastCall?.[0]).toContain("prompt: default");
    expect(notify.mock.lastCall?.[0]).toContain("cache: ON");
    expect(notify.mock.lastCall?.[0]).toContain("request timeout: 30s");
    expect(notify.mock.lastCall?.[1]).toBe("info");

    await command.handler("off", ctx);
    expect(loadConfig(configPath).enabled).toBe(false);
    expect(notify).toHaveBeenLastCalledWith("glm-vision: OFF", "info");

    await command.handler("glm-4.6v-flash", ctx);
    expect(loadConfig(configPath)).toMatchObject({ model: "glm-4.6v-flash", enabled: true });
    expect(notify).toHaveBeenLastCalledWith("glm-vision model -> glm-4.6v-flash", "info");

    await command.handler("ocr", ctx);
    expect(loadConfig(configPath)).toMatchObject({ promptMode: "ocr" });
    expect(loadConfig(configPath)).not.toHaveProperty("prompt");
    expect(notify).toHaveBeenLastCalledWith("glm-vision prompt mode -> ocr", "info");

    await command.handler("cache off", ctx);
    expect(loadConfig(configPath).cacheEnabled).toBe(false);
    expect(notify).toHaveBeenLastCalledWith("glm-vision cache: OFF", "info");

    await command.handler("timeout", ctx);
    expect(notify).toHaveBeenLastCalledWith(
      expect.stringContaining("glm-vision request timeout: 30s"),
      "info",
    );

    await command.handler("timeout 180", ctx);
    expect(loadConfig(configPath).requestTimeoutMs).toBe(180_000);
    expect(notify).toHaveBeenLastCalledWith("glm-vision request timeout -> 180s", "info");

    await command.handler("timeout 0.5", ctx);
    expect(loadConfig(configPath).requestTimeoutMs).toBe(MIN_REQUEST_TIMEOUT_MS);
    expect(notify).toHaveBeenLastCalledWith(
      expect.stringContaining("clamped to 1-600s"),
      "warning",
    );

    await command.handler("timeout forever", ctx);
    expect(notify).toHaveBeenLastCalledWith("Usage: /glm-vision:timeout <seconds>", "error");

    await command.handler("unknown", ctx);
    expect(notify).toHaveBeenLastCalledWith(
      "Unknown command: unknown. Try /glm-vision:model, /glm-vision:mode, or /glm-vision:status.",
      "error",
    );
  });

  it("registers colon flat commands and delegates to the shared handler", async () => {
    const { commands, configPath } = setupExtension();
    const notify = vi.fn();
    const ctx = { ui: { notify } };

    for (const alias of COLON_COMMAND_ALIASES) {
      expect(commands.has(alias.name)).toBe(true);
      expect(commands.get(alias.name)?.description).toContain(alias.description);
    }

    await commands.get("glm-vision:off")?.handler("", ctx);
    expect(loadConfig(configPath).enabled).toBe(false);
    expect(notify).toHaveBeenLastCalledWith("glm-vision: OFF", "info");

    await commands.get("glm-vision:ocr")?.handler("", ctx);
    expect(loadConfig(configPath).promptMode).toBe("ocr");

    await commands.get("glm-vision:prompt-set")?.handler("Describe UI layout", ctx);
    expect(loadConfig(configPath)).toMatchObject({
      promptMode: "custom",
      prompt: "Describe UI layout",
    });

    await commands.get("glm-vision:cache-max")?.handler("42", ctx);
    expect(loadConfig(configPath).cacheMaxEntries).toBe(42);
    expect(notify).toHaveBeenLastCalledWith("glm-vision cache max -> 42", "info");

    await commands.get("glm-vision:timeout")?.handler("90", ctx);
    expect(loadConfig(configPath).requestTimeoutMs).toBe(90_000);
    expect(notify).toHaveBeenLastCalledWith("glm-vision request timeout -> 90s", "info");
  });

  it("selects model and prompt mode via colon commands when TUI is available", async () => {
    const { commands, configPath } = setupExtension();
    const notify = vi.fn();
    const select = vi.fn();
    const ctx = { ui: { notify, select }, hasUI: true };

    select.mockResolvedValueOnce("glm-4.6v-flash");
    await commands.get("glm-vision:model")?.handler("", ctx);
    expect(select).toHaveBeenCalledWith("Select vision model", [
      "glm-4.6v",
      "glm-4.6v-flash",
      "glm-4.6v-flashx",
      "glm-5v-turbo",
    ], { signal: undefined });
    expect(loadConfig(configPath)).toMatchObject({ model: "glm-4.6v-flash", enabled: true });
    expect(notify).toHaveBeenLastCalledWith("glm-vision model -> glm-4.6v-flash", "info");

    select.mockResolvedValueOnce("ocr");
    await commands.get("glm-vision:mode")?.handler("", ctx);
    expect(select).toHaveBeenCalledWith("Select prompt preset", [
      "default",
      "ocr",
      "ui",
      "code",
      "diagram",
      "brief",
    ], { signal: undefined });
    expect(loadConfig(configPath)).toMatchObject({ promptMode: "ocr" });
    expect(loadConfig(configPath)).not.toHaveProperty("prompt");
    expect(notify).toHaveBeenLastCalledWith("glm-vision prompt mode -> ocr", "info");
  });

  it("does not collide multi-image cache entries sharing the same first image", async () => {
    // Regression: cache key was derived from images[0] only. Two reads
    // sharing image[0] but differing in image[1] collided, returning the
    // first description for the second request. Key must cover all images.
    const callDescriptions = ["first pair description", "second pair description"];
    let callIndex = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        json: async () => ({ choices: [{ message: { content: callDescriptions[callIndex++] } }] }),
      })),
    );
    const { handlers } = setupExtension();
    const ctx = {
      model: { provider: "zai" },
      modelRegistry: { getApiKeyForProvider: vi.fn(async () => "secret") },
    };

    // Pair A: shared image, then "a".
    const resultA = await handlers.get("tool_result")?.(
      {
        toolName: "read",
        content: [
          { type: "image", data: "c2hhcmVkLWJ5dGVz", mediaType: "image/png" },
          { type: "image", data: "cGl4ZWxzLWE=", mediaType: "image/png" },
        ],
      },
      ctx,
    );
    expect(resultA.content[0].text).toContain("first pair description");

    // Pair B: SAME first image, different second image "b".
    const resultB = await handlers.get("tool_result")?.(
      {
        toolName: "read",
        content: [
          { type: "image", data: "c2hhcmVkLWJ5dGVz", mediaType: "image/png" },
          { type: "image", data: "cGl4ZWxzLWI=", mediaType: "image/png" },
        ],
      },
      ctx,
    );
    expect(resultB.content[0].text).toContain("second pair description");
    expect(resultB.content[0].text).not.toContain("cache hit");
  });

  it("requires TUI for selection-driven model and mode colon commands", async () => {
    const { commands } = setupExtension();
    const notify = vi.fn();
    const select = vi.fn();
    const ctx = { ui: { notify, select }, hasUI: false };

    await commands.get("glm-vision:model")?.handler("", ctx);
    expect(select).not.toHaveBeenCalled();
    expect(notify).toHaveBeenLastCalledWith(
      "glm-vision:model requires the Pi TUI. In non-interactive mode use /glm-vision <model>.",
      "warning",
    );

    await commands.get("glm-vision:mode")?.handler("", ctx);
    expect(notify).toHaveBeenLastCalledWith(
      "glm-vision:mode requires the Pi TUI. In non-interactive mode use /glm-vision mode <preset>.",
      "warning",
    );
  });
});

describe("previously untested colon commands", () => {
  function seedConfigFile(configPath: string, raw: Record<string, unknown>) {
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify(raw));
  }

  function seedCacheEntry(cachePath: string, key: string, description: string) {
    const cache = fs.existsSync(cachePath)
      ? JSON.parse(fs.readFileSync(cachePath, "utf-8"))
      : { version: 1, entries: {} };
    cache.entries[key] = makeCacheEntry(
      [{ base64: "c2VlZGVk", mediaType: "image/png" }],
      DEFAULT_CONFIG.model,
      "describe it",
      "default",
      description,
    );
    saveCache(cache, cachePath);
  }

  it("cache-status reports ON with the entry count, configured max, and cache path", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const { commands, cachePath } = setupExtension();
    seedCacheEntry(cachePath, "seed", "seeded description");
    const notify = vi.fn();

    await commands.get("glm-vision:cache-status")?.handler("", { ui: { notify } });

    expect(notify).toHaveBeenLastCalledWith(
      `glm-vision cache: ON, 1 entries, max ${DEFAULT_CONFIG.cacheMaxEntries}\n${cachePath}`,
      "info",
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("cache-status reports OFF with the configured cacheMaxEntries", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const configPath = tempConfigPath();
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify({ cacheEnabled: false, cacheMaxEntries: 7 }));
    const { commands, cachePath } = setupExtension(configPath);
    seedCacheEntry(cachePath, "seed-a", "first seeded description");
    seedCacheEntry(cachePath, "seed-b", "second seeded description");
    const notify = vi.fn();

    await commands.get("glm-vision:cache-status")?.handler("", { ui: { notify } });

    expect(notify).toHaveBeenLastCalledWith(
      `glm-vision cache: OFF, 2 entries, max 7\n${cachePath}`,
      "info",
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects an unknown cache subcommand through the legacy space form", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const { commands } = setupExtension();
    const notify = vi.fn();

    await commands.get("glm-vision")?.handler("cache bogus", { ui: { notify } });

    expect(notify).toHaveBeenLastCalledWith(
      "Unknown cache command. Try /glm-vision:cache-status, /glm-vision:cache-clear, /glm-vision:cache-max, /glm-vision:cache-on, or /glm-vision:cache-off.",
      "error",
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("cache help lists every registered cache command", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const { commands } = setupExtension();
    const notify = vi.fn();

    await commands.get("glm-vision")?.handler("cache bogus", { ui: { notify } });

    const message = String(notify.mock.lastCall?.[0]);
    const cacheAliases = COLON_COMMAND_ALIASES.filter((alias) => alias.command.startsWith("cache "));
    expect(cacheAliases.length).toBeGreaterThan(0);
    for (const alias of cacheAliases) {
      expect(message).toContain(`/${alias.name}`);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects invalid cache-max input without changing cacheMaxEntries", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const configPath = tempConfigPath();
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify({ cacheMaxEntries: 7 }));
    const { commands, cachePath } = setupExtension(configPath);
    seedCacheEntry(cachePath, "seed", "seeded description");
    const notify = vi.fn();

    for (const invalid of ["0", "-3", "1.5", "many", ""]) {
      await commands.get("glm-vision:cache-max")?.handler(invalid, { ui: { notify } });

      expect(notify).toHaveBeenLastCalledWith(
        "Usage: /glm-vision:cache-max <positive integer>",
        "error",
      );
      expect(loadConfig(configPath).cacheMaxEntries).toBe(7);
    }

    // The legacy space form reports the same usage error for a missing value.
    await commands.get("glm-vision")?.handler("cache max", { ui: { notify } });
    expect(notify).toHaveBeenLastCalledWith(
      "Usage: /glm-vision:cache-max <positive integer>",
      "error",
    );

    expect(loadConfig(configPath).cacheMaxEntries).toBe(7);
    expect(JSON.parse(fs.readFileSync(cachePath, "utf-8")).entries.seed).toBeDefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("on re-enables image description and persists enabled: true", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const { commands, configPath } = setupExtension();
    const notify = vi.fn();
    const ctx = { ui: { notify } };

    await commands.get("glm-vision:off")?.handler("", ctx);
    expect(loadConfig(configPath).enabled).toBe(false);

    await commands.get("glm-vision:on")?.handler("", ctx);

    expect(notify).toHaveBeenLastCalledWith(`glm-vision: ON (${DEFAULT_CONFIG.model})`, "info");
    expect(loadConfig(configPath).enabled).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("reset restores DEFAULT_CONFIG after a modified prompt, model, and timeout", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const { commands, configPath } = setupExtension();
    const notify = vi.fn();
    const ctx = { ui: { notify } };

    await commands.get("glm-vision:prompt-set")?.handler("Describe UI layout", ctx);
    await commands.get("glm-vision:glm-4.6v-flash")?.handler("", ctx);
    await commands.get("glm-vision:timeout")?.handler("180", ctx);
    expect(loadConfig(configPath)).not.toEqual(DEFAULT_CONFIG);

    await commands.get("glm-vision:reset")?.handler("", ctx);

    expect(notify).toHaveBeenLastCalledWith("glm-vision: reset to defaults", "info");
    expect(loadConfig(configPath)).toEqual(DEFAULT_CONFIG);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects an unknown model name and leaves the stored config untouched", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const configPath = tempConfigPath();
    seedConfigFile(configPath, { model: "glm-4.6v-flash", promptMode: "ocr", enabled: false });
    const { commands } = setupExtension(configPath);
    const notify = vi.fn();
    const configBefore = loadConfig(configPath);

    await commands.get("glm-vision:model")?.handler("not-a-model", { ui: { notify } });

    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenLastCalledWith(`Unknown model. Available: ${MODELS.join(", ")}`, "error");
    expect(loadConfig(configPath)).toEqual(configBefore);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects an unknown prompt mode and leaves the stored config untouched", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const configPath = tempConfigPath();
    seedConfigFile(configPath, { model: "glm-4.6v-flashx", promptMode: "brief" });
    const { commands } = setupExtension(configPath);
    const notify = vi.fn();
    const configBefore = loadConfig(configPath);

    await commands.get("glm-vision:mode")?.handler("not-a-preset", { ui: { notify } });

    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenLastCalledWith(
      `Unknown prompt mode. Available: ${PRESET_NAMES.join(", ")}`,
      "error",
    );
    expect(loadConfig(configPath)).toEqual(configBefore);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // More entries are seeded than any rejected maximum, so an unexpected prune
  // would drop entries and fail the assertion below.
  it.each(["0", "-5", "2.5"])(
    "rejects cache-max %s without changing cacheMaxEntries or pruning the cache",
    async (invalidMax) => {
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);
      const configPath = tempConfigPath();
      seedConfigFile(configPath, { cacheMaxEntries: 7 });
      const { commands, cachePath } = setupExtension(configPath);
      const seededKeys = ["seed-a", "seed-b", "seed-c"];
      for (const key of seededKeys) {
        seedCacheEntry(cachePath, key, `seeded ${key} description`);
      }
      const notify = vi.fn();
      const configBefore = loadConfig(configPath);

      await commands.get("glm-vision:cache-max")?.handler(invalidMax, { ui: { notify } });

      expect(notify).toHaveBeenCalledTimes(1);
      expect(notify).toHaveBeenLastCalledWith("Usage: /glm-vision:cache-max <positive integer>", "error");
      expect(loadConfig(configPath).cacheMaxEntries).toBe(7);
      expect(loadConfig(configPath)).toEqual(configBefore);
      expect(Object.keys(loadCache(cachePath).entries).sort()).toEqual([...seededKeys].sort());
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it("rejects an unrecognised command through the legacy space form", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const configPath = tempConfigPath();
    seedConfigFile(configPath, { model: "glm-5v-turbo", promptMode: "code" });
    const { commands } = setupExtension(configPath);
    const notify = vi.fn();
    const configBefore = loadConfig(configPath);

    await commands.get("glm-vision")?.handler("definitely not a command", { ui: { notify } });

    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenLastCalledWith(
      "Unknown command: definitely not a command. Try /glm-vision:model, /glm-vision:mode, or /glm-vision:status.",
      "error",
    );
    expect(loadConfig(configPath)).toEqual(configBefore);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("/glm-vision:prompt shows the active prompt text", () => {
  it("reports the default preset prompt text when no prompt is configured", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const configPath = tempConfigPath();
    const { commands } = setupExtension(configPath);
    const notify = vi.fn();

    await commands.get("glm-vision:prompt")?.handler("", { ui: { notify } });

    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenLastCalledWith(PRESET_PROMPTS.default, "info");
    // Showing the active prompt is read-only: no config file is written.
    expect(fs.existsSync(configPath)).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("reports the custom prompt text after it is saved", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const configPath = tempConfigPath();
    const { commands } = setupExtension(configPath);
    const notify = vi.fn();
    const ctx = { ui: { notify } };
    const customPrompt = "List only the visible button labels, one per line.";

    await commands.get("glm-vision:prompt-set")?.handler(customPrompt, ctx);
    expect(notify).toHaveBeenLastCalledWith("glm-vision prompt: custom prompt saved", "info");
    expect(loadConfig(configPath)).toMatchObject({ promptMode: "custom", prompt: customPrompt });

    await commands.get("glm-vision:prompt")?.handler("", ctx);
    expect(notify).toHaveBeenLastCalledWith(customPrompt, "info");
    expect(notify.mock.lastCall?.[0]).not.toBe(PRESET_PROMPTS.default);

    // The legacy space form reports the same active text.
    await commands.get("glm-vision")?.handler("prompt", ctx);
    expect(notify).toHaveBeenLastCalledWith(customPrompt, "info");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // A custom prompt is saved first so each preset switch has to drop it
  // before the reported text can match the preset.
  it.each(PRESET_NAMES)(
    "reports the %s preset prompt text after switching to that preset",
    async (preset) => {
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);
      const configPath = tempConfigPath();
      const { commands } = setupExtension(configPath);
      const notify = vi.fn();
      const ctx = { ui: { notify } };

      await commands.get("glm-vision:prompt-set")?.handler("Describe only the diagram arrows.", ctx);
      await commands.get("glm-vision:mode")?.handler(preset, ctx);
      expect(notify).toHaveBeenLastCalledWith(`glm-vision prompt mode -> ${preset}`, "info");
      expect(loadConfig(configPath)).toMatchObject({ promptMode: preset });
      expect(loadConfig(configPath)).not.toHaveProperty("prompt");

      await commands.get("glm-vision:prompt")?.handler("", ctx);
      expect(notify).toHaveBeenLastCalledWith(PRESET_PROMPTS[preset], "info");

      // A freshly loaded extension reports the same persisted preset text.
      const reloadedNotify = vi.fn();
      const reloaded = setupExtension(configPath);
      await reloaded.commands.get("glm-vision:prompt")?.handler("", { ui: { notify: reloadedNotify } });
      expect(reloadedNotify).toHaveBeenCalledTimes(1);
      expect(reloadedNotify).toHaveBeenLastCalledWith(PRESET_PROMPTS[preset], "info");
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );
});
describe("command persist failure handling", () => {
  function seedConfigFile(configPath: string, raw: Record<string, unknown>) {
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify(raw));
  }

  it("reports a save failure on /glm-vision:on without mutating config", async () => {
    const configPath = tempConfigPath();
    seedConfigFile(configPath, { enabled: false, model: "glm-4.6v" });
    const { commands, configPath: cfg } = setupExtension(configPath);
    const notify = vi.fn();
    const ctx = { ui: { notify } };

    vi.mocked(fs.writeFileSync).mockImplementationOnce(() => {
      throw new Error("EACCES: permission denied");
    });

    await expect(commands.get("glm-vision:on")?.handler("", ctx)).resolves.toBeUndefined();

    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(
      `glm-vision: could not save ${cfg}: EACCES: permission denied`,
      "error",
    );
    expect(loadConfig(cfg).enabled).toBe(false);

    notify.mockClear();
    await commands.get("glm-vision:status")?.handler("", ctx);
    expect(notify.mock.lastCall?.[0]).toContain("glm-vision: OFF");
  });

  it.each([
    {
      name: "/glm-vision:off",
      setup: { enabled: true },
      invoke: (commands: Map<string, any>, ctx: any) => commands.get("glm-vision:off")?.handler("", ctx),
      assert: (cfg: string) => expect(loadConfig(cfg).enabled).toBe(true),
    },
    {
      name: "/glm-vision:reset",
      setup: { model: "glm-4.6v-flash", promptMode: "ocr", enabled: false, cacheMaxEntries: 9 },
      invoke: (commands: Map<string, any>, ctx: any) => commands.get("glm-vision:reset")?.handler("", ctx),
      assert: (cfg: string) => expect(loadConfig(cfg)).toMatchObject({ model: "glm-4.6v-flash", promptMode: "ocr", enabled: false, cacheMaxEntries: 9 }),
    },
    {
      name: "/glm-vision:model <model>",
      setup: { model: "glm-4.6v", enabled: false },
      invoke: (commands: Map<string, any>, ctx: any) => commands.get("glm-vision:model")?.handler("glm-4.6v-flash", ctx),
      assert: (cfg: string) => expect(loadConfig(cfg)).toMatchObject({ model: "glm-4.6v", enabled: false }),
    },
    {
      name: "/glm-vision:mode <preset>",
      setup: { promptMode: "default" },
      invoke: (commands: Map<string, any>, ctx: any) => commands.get("glm-vision:mode")?.handler("ocr", ctx),
      assert: (cfg: string) => expect(loadConfig(cfg).promptMode).toBe("default"),
    },
    {
      name: "/glm-vision:prompt-set <text>",
      setup: { promptMode: "default" },
      invoke: (commands: Map<string, any>, ctx: any) => commands.get("glm-vision:prompt-set")?.handler("custom prompt", ctx),
      assert: (cfg: string) => {
        const loaded = loadConfig(cfg);
        expect(loaded.promptMode).toBe("default");
        expect(loaded.prompt).toBeUndefined();
      },
    },
    {
      name: "/glm-vision:timeout 45",
      setup: { requestTimeoutMs: 30_000 },
      invoke: (commands: Map<string, any>, ctx: any) => commands.get("glm-vision:timeout")?.handler("45", ctx),
      assert: (cfg: string) => expect(loadConfig(cfg).requestTimeoutMs).toBe(30_000),
    },
    {
      name: "/glm-vision:cache-on",
      setup: { cacheEnabled: false },
      invoke: (commands: Map<string, any>, ctx: any) => commands.get("glm-vision:cache-on")?.handler("", ctx),
      assert: (cfg: string) => expect(loadConfig(cfg).cacheEnabled).toBe(false),
    },
    {
      name: "/glm-vision:cache-off",
      setup: { cacheEnabled: true },
      invoke: (commands: Map<string, any>, ctx: any) => commands.get("glm-vision:cache-off")?.handler("", ctx),
      assert: (cfg: string) => expect(loadConfig(cfg).cacheEnabled).toBe(true),
    },
  ])("reports a save failure for $name without mutating config", async ({ setup, invoke, assert }) => {
    const configPath = tempConfigPath();
    seedConfigFile(configPath, setup);
    const { commands, configPath: cfg } = setupExtension(configPath);
    const notify = vi.fn();
    const ctx = { ui: { notify } };

    vi.mocked(fs.writeFileSync).mockImplementationOnce(() => {
      throw new Error("disk full");
    });

    await expect(invoke(commands, ctx)).resolves.toBeUndefined();

    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(
      `glm-vision: could not save ${cfg}: disk full`,
      "error",
    );
    assert(cfg);
  });

  it("keeps saved cacheMaxEntries and warns when cache pruning write fails", async () => {
    const configPath = tempConfigPath();
    seedConfigFile(configPath, { cacheMaxEntries: 50 });
    const { commands, configPath: cfg, cachePath } = setupExtension(configPath);
    saveCache(
      {
        version: 1,
        entries: {
          a: { createdAt: "2026-01-01T00:00:00.000Z", description: "a", imageHash: "a", imageHashes: ["a"], mediaType: "image/png", mediaTypes: ["image/png"], model: "glm-4.6v", promptHash: "p", promptMode: "default" },
          b: { createdAt: "2026-01-02T00:00:00.000Z", description: "b", imageHash: "b", imageHashes: ["b"], mediaType: "image/png", mediaTypes: ["image/png"], model: "glm-4.6v", promptHash: "p", promptMode: "default" },
        },
      },
      cachePath,
    );
    const cacheBefore = fs.readFileSync(cachePath, "utf-8");
    const notify = vi.fn();
    const ctx = { ui: { notify } };

    const realWrite = vi.mocked(fs.writeFileSync).getMockImplementation();
    vi.mocked(fs.writeFileSync).mockImplementation((file: any, data: any, options: any) => {
      if (String(file).startsWith(String(cachePath))) {
        throw new Error("read-only cache");
      }
      return (realWrite as any)(file, data, options);
    });

    try {
      await expect(commands.get("glm-vision:cache-max")?.handler("5", ctx)).resolves.toBeUndefined();

      expect(loadConfig(cfg).cacheMaxEntries).toBe(5);
      expect(notify).toHaveBeenCalledTimes(1);
      expect(notify).toHaveBeenCalledWith(
        expect.stringContaining(`glm-vision: could not save ${cachePath}: read-only cache`),
        "warning",
      );
      expect(notify.mock.calls[0][0]).toContain("pruning did not run");
      expect(fs.readFileSync(cachePath, "utf-8")).toBe(cacheBefore);
    } finally {
      vi.mocked(fs.writeFileSync).mockImplementation(realWrite as any);
    }
  });

  it("reports an error and never notifies cleared when cache-clear write fails", async () => {
    const configPath = tempConfigPath();
    const { commands, cachePath } = setupExtension(configPath);
    saveCache(
      {
        version: 1,
        entries: {
          keep: { createdAt: "2026-01-01T00:00:00.000Z", description: "keep", imageHash: "k", imageHashes: ["k"], mediaType: "image/png", mediaTypes: ["image/png"], model: "glm-4.6v", promptHash: "p", promptMode: "default" },
        },
      },
      cachePath,
    );
    const notify = vi.fn();
    const ctx = { ui: { notify } };

    vi.mocked(fs.writeFileSync).mockImplementationOnce(() => {
      throw new Error("EPERM: operation not permitted");
    });

    await expect(commands.get("glm-vision:cache-clear")?.handler("", ctx)).resolves.toBeUndefined();

    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(
      `glm-vision: could not save ${cachePath}: EPERM: operation not permitted`,
      "error",
    );
    expect(notify).not.toHaveBeenCalledWith("glm-vision cache: cleared", "info");
    expect(Object.keys(loadCache(cachePath).entries)).toEqual(["keep"]);
  });
});
