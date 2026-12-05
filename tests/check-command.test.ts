import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CHECK_MODELS, createGlmVisionExtension } from "../src/index";

/**
 * Contract cover for the `/glm-vision:check` branch of
 * `handleGlmVisionCommand` (`src/index.ts`): the Coding Plan probe report and
 * its error paths.
 *
 * Pinned behaviour:
 * - a missing or throwing `getApiKeyForProvider("zai")` lookup reports
 *   `glm-vision check: no zai API key found` at level `error` and never calls
 *   `fetch`;
 * - a key probes `CHECK_MODELS` by default, or exactly the models supplied as
 *   comma-and-space separated arguments, in the requested order;
 * - each probe renders one line from `checkModelAvailability`:
 *   `OK <model>: available (<status>)` / `NO <model>: <message> (<status>)`,
 *   and a thrown request renders `NO <model>: <message>` with no status
 *   suffix (that status suffix is appended to `OK` lines too, because
 *   `checkModelAvailability` returns `res.status` on success);
 * - a non-ok probe body is whitespace-collapsed and truncated to 160
 *   characters before it is shown, falling back to `statusText`;
 * - the whole report is delivered as `glm-vision Coding Plan check\n<lines>`
 *   at level `info`.
 *
 * Everything here is offline: global `fetch` is stubbed with synthetic
 * responses and each case runs against a temp config/cache directory, so no
 * request reaches the real Z.AI endpoint.
 */

const API_URL = "https://api.z.ai/api/coding/paas/v4/chat/completions";
const API_KEY = "secret";
const NO_KEY_MESSAGE = "glm-vision check: no zai API key found";
const PROGRESS_MESSAGE = "glm-vision check: probing z.ai Coding Plan models...";
const REPORT_PREFIX = "glm-vision Coding Plan check\n";

const tempDirs: string[] = [];

function tempConfigPath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "glm-vision-"));
  tempDirs.push(dir);
  return path.join(dir, "nested", "glm-vision.json");
}

function setupExtension(configPath = tempConfigPath()) {
  const commands = new Map<string, any>();
  const pi = {
    on: vi.fn(),
    registerCommand: vi.fn((name: string, command: any) => {
      commands.set(name, command);
    }),
  };

  // Keep the cache next to the config so no case reads or writes the real
  // ~/.pi/glm-vision-cache.json.
  const cachePath = path.join(path.dirname(configPath), "glm-vision-cache.json");
  createGlmVisionExtension({ configPath, cachePath })(pi as any);
  return { commands, configPath, cachePath };
}

/** Command context with a notifying UI and the given zai key lookup. */
function makeCtx(getApiKeyForProvider: any) {
  const notify = vi.fn();
  const ctx = { ui: { notify }, modelRegistry: { getApiKeyForProvider } };
  return { ctx, notify };
}

function keyedCtx() {
  return makeCtx(vi.fn(async () => API_KEY));
}

/** 200 response, as the probe sees it. */
function okResponse(status = 200) {
  return { ok: true, status, text: async () => "", statusText: "OK" };
}

/** Error response with a raw body; `text()` is what the probe reads. */
function errorResponse(status: number, body: string, statusText = "") {
  return { ok: false, status, text: async () => body, statusText };
}

/** Record every request so the probe payload and ordering are asserted. */
function stubFetch(respond: (model: string) => any) {
  const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(init?.body as string);
    return respond(body.model);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function requestedModelOf(call: unknown[]) {
  const init = call[1] as RequestInit;
  return JSON.parse(init.body as string).model as string;
}

function reportOf(notify: ReturnType<typeof vi.fn>) {
  return notify.mock.lastCall?.[0] as string;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("check without a zai API key", () => {
  it("reports the missing key at error level and probes nothing", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const { commands } = setupExtension();
    const { ctx, notify } = makeCtx(vi.fn(async () => undefined));

    await commands.get("glm-vision")?.handler("check", ctx);

    // Exactly one notification: no progress line and no report.
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(NO_KEY_MESSAGE, "error");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("treats a throwing key lookup as no key", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const { commands } = setupExtension();
    const { ctx, notify } = makeCtx(
      vi.fn(async () => {
        throw new Error("provider not authenticated");
      }),
    );

    await commands.get("glm-vision:check")?.handler("", ctx);

    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(NO_KEY_MESSAGE, "error");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("treats an absent modelRegistry as no key", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const { commands } = setupExtension();
    const notify = vi.fn();

    await commands.get("glm-vision")?.handler("check", { ui: { notify } });

    expect(notify).toHaveBeenCalledWith(NO_KEY_MESSAGE, "error");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("check with a zai API key", () => {
  it("probes CHECK_MODELS and renders the whole report", async () => {
    const fetchMock = stubFetch((model) => {
      switch (model) {
        // reachable model: the status suffix is appended to OK lines too
        case "glm-4.6v":
        case "glm-4.6v-flash":
          return okResponse(200);
        // error body that needs whitespace collapsing
        case "glm-4.6v-flashx":
          return errorResponse(400, "  invalid \n request \t payload  ");
        // thrown request: no status suffix
        case "glm-5v-turbo":
          throw new Error("socket hang up");
        // empty body falls back to statusText
        case "glm-4.5v":
          return errorResponse(403, "", "Forbidden");
        default:
          throw new Error(`unexpected probe for ${model}`);
      }
    });
    const { commands } = setupExtension();
    const { ctx, notify } = keyedCtx();

    await commands.get("glm-vision")?.handler("check", ctx);

    const report =
      `${REPORT_PREFIX}OK glm-4.6v: available (200)\n` +
      "OK glm-4.6v-flash: available (200)\n" +
      "NO glm-4.6v-flashx: invalid request payload (400)\n" +
      "NO glm-5v-turbo: socket hang up\n" +
      "NO glm-4.5v: Forbidden (403)";

    expect(notify).toHaveBeenCalledTimes(2);
    expect(notify).toHaveBeenNthCalledWith(1, PROGRESS_MESSAGE, "info");
    expect(notify).toHaveBeenNthCalledWith(2, report, "info");
    expect(reportOf(notify)).toBe(report);

    // One probe per default model, in CHECK_MODELS order.
    expect(fetchMock).toHaveBeenCalledTimes(CHECK_MODELS.length);
    expect(fetchMock.mock.calls.map(requestedModelOf)).toEqual([...CHECK_MODELS]);

    // The probe request itself is pinned: endpoint, bearer key, 1-token ping.
    for (const call of fetchMock.mock.calls) {
      expect(call[0]).toBe(API_URL);
      expect(call[1]).toMatchObject({
        method: "POST",
        headers: expect.objectContaining({
          "Content-Type": "application/json",
          Authorization: `Bearer ${API_KEY}`,
        }),
      });
      expect(JSON.parse((call[1] as RequestInit).body as string)).toEqual({
        model: requestedModelOf(call),
        messages: [{ role: "user", content: "ping" }],
        max_tokens: 1,
      });
    }
  });

  it("probes only the supplied comma-and-space separated models", async () => {
    const fetchMock = stubFetch((model) =>
      model === "glm-4.6v" ? okResponse(200) : errorResponse(402, "over quota"),
    );
    const { commands } = setupExtension();
    const { ctx, notify } = keyedCtx();

    await commands.get("glm-vision")?.handler("check glm-4.6v, glm-4.5v", ctx);

    const custom = ["glm-4.6v", "glm-4.5v"];
    expect(fetchMock).toHaveBeenCalledTimes(custom.length);
    expect(fetchMock.mock.calls.map(requestedModelOf)).toEqual(custom);
    expect(notify).toHaveBeenLastCalledWith(
      `${REPORT_PREFIX}OK glm-4.6v: available (200)\nNO glm-4.5v: over quota (402)`,
      "info",
    );
    // The CHECK_MODELS default is not used once models are supplied.
    expect(fetchMock.mock.calls.map(requestedModelOf)).not.toContain("glm-5v-turbo");
  });

  it("accepts repeated commas and mixed whitespace between custom models", async () => {
    const fetchMock = stubFetch(() => okResponse(204));
    const { commands } = setupExtension();
    const { ctx, notify } = keyedCtx();

    await commands.get("glm-vision")?.handler("check  glm-4.6v,,glm-4.5v", ctx);

    expect(fetchMock.mock.calls.map(requestedModelOf)).toEqual(["glm-4.6v", "glm-4.5v"]);
    expect(notify).toHaveBeenLastCalledWith(
      `${REPORT_PREFIX}OK glm-4.6v: available (204)\nOK glm-4.5v: available (204)`,
      "info",
    );
  });

  it("keeps the requested model order when probes resolve out of order", async () => {
    const delays: Record<string, number> = { first: 30, second: 0, third: 10 };
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const model = JSON.parse(init?.body as string).model as string;
      const delay = delays[model.split("-")[1]] ?? 0;
      await new Promise((resolve) => setTimeout(resolve, delay));
      return okResponse(200);
    });
    vi.stubGlobal("fetch", fetchMock);
    const { commands } = setupExtension();
    const { ctx, notify } = keyedCtx();

    await commands.get("glm-vision")?.handler("check slow-first, fast-second, mid-third", ctx);

    expect(notify).toHaveBeenLastCalledWith(
      `${REPORT_PREFIX}OK slow-first: available (200)\n` +
        "OK fast-second: available (200)\n" +
        "OK mid-third: available (200)",
      "info",
    );
  });

  it("truncates a long error body to 160 collapsed characters", async () => {
    const body = `${"failure detail ".repeat(40)}END-MARKER`;
    const collapsed = body.replace(/\s+/g, " ").trim().slice(0, 160);
    expect(collapsed).toHaveLength(160);
    expect(body).toContain("END-MARKER");

    const fetchMock = stubFetch(() => errorResponse(500, body));
    const { commands } = setupExtension();
    const { ctx, notify } = keyedCtx();

    await commands.get("glm-vision")?.handler("check glm-4.6v", ctx);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenLastCalledWith(
      `${REPORT_PREFIX}NO glm-4.6v: ${collapsed} (500)`,
      "info",
    );
    expect(reportOf(notify)).not.toContain("END-MARKER");
  });

  it("drops an emoji whole when the 160-character cutoff lands inside its surrogate pair", async () => {
    // The high surrogate sits at index 159, so a plain slice(0, 160) would
    // keep a lone high surrogate in the report line.
    const body = `${"x".repeat(159)}🚀tail`;
    stubFetch(() => errorResponse(500, body));
    const { commands } = setupExtension();
    const { ctx, notify } = keyedCtx();

    await commands.get("glm-vision")?.handler("check glm-4.6v", ctx);

    const report = reportOf(notify);
    expect(report.isWellFormed()).toBe(true);
    expect(report).toBe(`${REPORT_PREFIX}NO glm-4.6v: ${"x".repeat(159)} (500)`);
    expect(report).not.toContain("🚀");
  });

  it("keeps an emoji whole at the 160-character boundary with whitespace collapsing unchanged", async () => {
    // Collapsed: 157 x + " " + pair = exactly 160 units, so the pair survives.
    const body = `${"x".repeat(157)}\n 🚀 tail`;
    stubFetch(() => errorResponse(500, body));
    const { commands } = setupExtension();
    const { ctx, notify } = keyedCtx();

    await commands.get("glm-vision")?.handler("check glm-4.6v", ctx);

    const report = reportOf(notify);
    expect(report.isWellFormed()).toBe(true);
    expect(report).toBe(`${REPORT_PREFIX}NO glm-4.6v: ${"x".repeat(157)} 🚀 (500)`);
    expect(report).not.toContain("tail");
  });

  it("falls back to a generic message when a thrown error carries none", async () => {
    const fetchMock = stubFetch(() => {
      throw { message: "" };
    });
    const { commands } = setupExtension();
    const { ctx, notify } = keyedCtx();

    await commands.get("glm-vision")?.handler("check glm-4.6v", ctx);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenLastCalledWith(`${REPORT_PREFIX}NO glm-4.6v: request failed`, "info");
  });
});
