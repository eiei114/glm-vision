import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_CONFIG,
  TRUNCATED_RESPONSE_MARKER,
  createGlmVisionExtension,
} from "../src/index";

const tempDirs: string[] = [];

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "glm-vision-truncated-"));
  tempDirs.push(dir);
  return dir;
}

function tempConfigPath(dir = tempDir()) {
  return path.join(dir, "nested", "glm-vision.json");
}

function setupExtension(configPath = tempConfigPath()) {
  const handlers = new Map<string, (...args: any[]) => any>();
  const pi = {
    on: vi.fn((event: string, handler: (...args: any[]) => any) => {
      handlers.set(event, handler);
    }),
    registerCommand: vi.fn(),
  };

  const cachePath = path.join(path.dirname(configPath), "glm-vision-cache.json");
  createGlmVisionExtension({ configPath, cachePath })(pi as any);
  return { handlers, configPath, cachePath };
}

function zaiContext() {
  return {
    model: { provider: "zai" },
    modelRegistry: { getApiKeyForProvider: vi.fn(async () => "secret") },
  };
}

function stubFetchWithChoice(choice: Record<string, unknown>) {
  const fetchMock = vi.fn(async () => ({
    ok: true,
    json: async () => ({ choices: [choice] }),
  }));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const IMAGE_BLOCK = { type: "image", data: "c2FtcGxlLWltYWdlLWJ5dGVz", mediaType: "image/png" };

describe("truncated vision responses", () => {
  it("marks a length-truncated response and does not cache it", async () => {
    const fetchMock = stubFetchWithChoice({
      message: { content: "partial transcript" },
      finish_reason: "length",
    });
    const { handlers, cachePath } = setupExtension();
    const ctx = zaiContext();
    const event = { toolName: "read", content: [IMAGE_BLOCK] };

    const result = await handlers.get("tool_result")?.(event, ctx);

    expect(result.content[0].text).toContain("partial transcript");
    expect(result.content[0].text).toContain(TRUNCATED_RESPONSE_MARKER);
    expect(result.content[0].text).toContain("truncated at the model token limit");
    expect(result.content[0].text).toContain("Re-read a smaller region to get the rest.");
    expect(fs.existsSync(cachePath)).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // A later read must retry the API (no cached truncated answer).
    const second = await handlers.get("tool_result")?.(event, ctx);
    expect(second.content[0].text).toContain("partial transcript");
    expect(second.content[0].text).toContain(TRUNCATED_RESPONSE_MARKER);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("keeps stop responses byte-for-byte and caches them", async () => {
    const fetchMock = stubFetchWithChoice({
      message: { content: "complete description" },
      finish_reason: "stop",
    });
    const { handlers, cachePath } = setupExtension();
    const ctx = zaiContext();
    const event = { toolName: "read", content: [IMAGE_BLOCK] };

    const first = await handlers.get("tool_result")?.(event, ctx);
    expect(first.content[0].text).toBe(
      `[glm-vision: ${DEFAULT_CONFIG.model} | images: 1]\n\ncomplete description`,
    );
    expect(first.content[0].text).not.toContain("truncated");
    expect(fs.existsSync(cachePath)).toBe(true);

    const second = await handlers.get("tool_result")?.(event, ctx);
    expect(second.content[0].text).toBe(
      `[glm-vision: ${DEFAULT_CONFIG.model}, prompt=default, cache hit]\n\ncomplete description`,
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("treats a missing finish_reason like stop (no marker, cached)", async () => {
    const fetchMock = stubFetchWithChoice({
      message: { content: "complete description" },
    });
    const { handlers, cachePath } = setupExtension();
    const ctx = zaiContext();
    const event = { toolName: "read", content: [IMAGE_BLOCK] };

    const first = await handlers.get("tool_result")?.(event, ctx);
    expect(first.content[0].text).toBe(
      `[glm-vision: ${DEFAULT_CONFIG.model} | images: 1]\n\ncomplete description`,
    );
    expect(first.content[0].text).not.toContain("truncated");

    const second = await handlers.get("tool_result")?.(event, ctx);
    expect(second.content[0].text).toContain("cache hit");
    expect(second.content[0].text).toContain("complete description");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(cachePath)).toBe(true);
  });

  it("keeps a previously cached complete entry on the cache-hit path", async () => {
    const fetchMock = stubFetchWithChoice({
      message: { content: "cached complete description" },
      finish_reason: "stop",
    });
    const { handlers } = setupExtension();
    const ctx = zaiContext();
    const event = { toolName: "read", content: [IMAGE_BLOCK] };

    await handlers.get("tool_result")?.(event, ctx);
    const second = await handlers.get("tool_result")?.(event, ctx);

    expect(second.content[0].text).toBe(
      `[glm-vision: ${DEFAULT_CONFIG.model}, prompt=default, cache hit]\n\ncached complete description`,
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
