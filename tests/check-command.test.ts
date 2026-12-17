import { getEventListeners } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CHECK_MODELS, createGlmVisionExtension, DEFAULT_REQUEST_TIMEOUT_MS } from "../src/index";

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
 * - each probe is bounded by the configured request timeout: a probe that
 *   never answers renders `NO <model>: timed out after <N>s (no response)`
 *   without a retry, while a caller abort renders
 *   `NO <model>: Z.AI request was cancelled`;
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

    const fetchMock = stubFetch(() => errorResponse(400, body));
    const { commands } = setupExtension();
    const { ctx, notify } = keyedCtx();

    await commands.get("glm-vision")?.handler("check glm-4.6v", ctx);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenLastCalledWith(
      `${REPORT_PREFIX}NO glm-4.6v: ${collapsed} (400)`,
      "info",
    );
    expect(reportOf(notify)).not.toContain("END-MARKER");
  });

  it("drops an emoji whole when the 160-character cutoff lands inside its surrogate pair", async () => {
    // The high surrogate sits at index 159, so a plain slice(0, 160) would
    // keep a lone high surrogate in the report line.
    const body = `${"x".repeat(159)}🚀tail`;
    stubFetch(() => errorResponse(400, body));
    const { commands } = setupExtension();
    const { ctx, notify } = keyedCtx();

    await commands.get("glm-vision")?.handler("check glm-4.6v", ctx);

    const report = reportOf(notify);
    expect(report.isWellFormed()).toBe(true);
    expect(report).toBe(`${REPORT_PREFIX}NO glm-4.6v: ${"x".repeat(159)} (400)`);
    expect(report).not.toContain("🚀");
  });

  it("keeps an emoji whole at the 160-character boundary with whitespace collapsing unchanged", async () => {
    // Collapsed: 157 x + " " + pair = exactly 160 units, so the pair survives.
    const body = `${"x".repeat(157)}\n 🚀 tail`;
    stubFetch(() => errorResponse(400, body));
    const { commands } = setupExtension();
    const { ctx, notify } = keyedCtx();

    await commands.get("glm-vision")?.handler("check glm-4.6v", ctx);

    const report = reportOf(notify);
    expect(report.isWellFormed()).toBe(true);
    expect(report).toBe(`${REPORT_PREFIX}NO glm-4.6v: ${"x".repeat(157)} 🚀 (400)`);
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

/** A probe that never answers until its per-probe signal aborts. */
function hangUntilAborted(init?: RequestInit) {
  const signal = init!.signal!;
  return new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

/** Like `stubFetch`, but the responder also sees the request init/signal. */
function stubProbeFetch(respond: (model: string, init?: RequestInit) => any) {
  const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(init?.body as string);
    return respond(body.model, init);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

describe("check probe deadline", () => {
  it("reports a hung probe as a timeout while the other models keep their verdicts", async () => {
    vi.useFakeTimers();
    const fetchMock = stubProbeFetch((model, init) => {
      if (model === "glm-4.6v-flash") return hangUntilAborted(init);
      return model === "glm-4.6v" ? okResponse(200) : errorResponse(402, "over quota");
    });
    const { commands } = setupExtension();
    const { ctx, notify } = keyedCtx();

    const done = commands.get("glm-vision:check")?.handler("", ctx);
    await vi.advanceTimersByTimeAsync(DEFAULT_REQUEST_TIMEOUT_MS);
    await done;

    expect(notify).toHaveBeenLastCalledWith(
      `${REPORT_PREFIX}OK glm-4.6v: available (200)\n` +
        `NO glm-4.6v-flash: timed out after ${DEFAULT_REQUEST_TIMEOUT_MS / 1000}s (no response)\n` +
        "NO glm-4.6v-flashx: over quota (402)\n" +
        "NO glm-5v-turbo: over quota (402)\n" +
        "NO glm-4.5v: over quota (402)",
      "info",
    );
    // One probe per model: the timed-out probe is not retried.
    expect(fetchMock).toHaveBeenCalledTimes(CHECK_MODELS.length);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps the requested model order when an earlier probe times out after later ones resolve", async () => {
    vi.useFakeTimers();
    const caller = new AbortController();
    stubProbeFetch((model, init) => (model === "hang-first" ? hangUntilAborted(init) : okResponse(200)));
    const { commands } = setupExtension();
    const { ctx, notify } = keyedCtx();
    (ctx as any).signal = caller.signal;

    const done = commands.get("glm-vision")?.handler("check hang-first, fast-second, mid-third", ctx);
    // The fast probes resolve first; only the progress line is out so far.
    await vi.advanceTimersByTimeAsync(0);
    expect(notify).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(DEFAULT_REQUEST_TIMEOUT_MS);
    await done;

    expect(notify).toHaveBeenLastCalledWith(
      `${REPORT_PREFIX}NO hang-first: timed out after ${DEFAULT_REQUEST_TIMEOUT_MS / 1000}s (no response)\n` +
        "OK fast-second: available (200)\n" +
        "OK mid-third: available (200)",
      "info",
    );
    // A timed-out probe leaves neither its timer nor a listener behind.
    expect(vi.getTimerCount()).toBe(0);
    expect(getEventListeners(caller.signal, "abort")).toHaveLength(0);
  });

  it("reports cancellation on a caller abort and leaves no listener on ctx.signal", async () => {
    vi.useFakeTimers();
    const caller = new AbortController();
    const fetchMock = stubProbeFetch((_model, init) => hangUntilAborted(init));
    const { commands } = setupExtension();
    const { ctx, notify } = keyedCtx();
    (ctx as any).signal = caller.signal;

    const done = commands.get("glm-vision")?.handler("check glm-4.6v, glm-4.5v", ctx);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    caller.abort();
    await done;

    expect(notify).toHaveBeenLastCalledWith(
      `${REPORT_PREFIX}NO glm-4.6v: Z.AI request was cancelled\nNO glm-4.5v: Z.AI request was cancelled`,
      "info",
    );
    expect(reportOf(notify)).not.toContain("timed out");
    expect(getEventListeners(caller.signal, "abort")).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("uses the timeout set via /glm-vision:timeout for the probe deadline", async () => {
    vi.useFakeTimers();
    stubProbeFetch((_model, init) => hangUntilAborted(init));
    const { commands } = setupExtension();
    const { ctx, notify } = keyedCtx();

    await commands.get("glm-vision:timeout")?.handler("2", ctx);
    expect(notify).toHaveBeenCalledWith("glm-vision request timeout -> 2s", "info");
    notify.mockClear();

    const done = commands.get("glm-vision:check")?.handler("glm-4.6v", ctx);
    await vi.advanceTimersByTimeAsync(1_999);
    // Still probing just before the configured 2s deadline.
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(PROGRESS_MESSAGE, "info");

    await vi.advanceTimersByTimeAsync(1);
    await done;

    expect(notify).toHaveBeenLastCalledWith(
      `${REPORT_PREFIX}NO glm-4.6v: timed out after 2s (no response)`,
      "info",
    );
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("check probe classification and bounded concurrency", () => {
  it("bounds probe fan-out to at most 2 in flight for a 5-model run", async () => {
    vi.useFakeTimers();
    let inFlight = 0;
    let peak = 0;
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      // Hold the probe briefly so overlap is observable.
      await new Promise((resolve) => setTimeout(resolve, 10));
      inFlight--;
      const body = JSON.parse(init?.body as string);
      // Sanity: it's a real probe request.
      expect(body.messages?.[0]?.content).toBe("ping");
      return okResponse(200);
    });
    vi.stubGlobal("fetch", fetchMock);
    const { commands } = setupExtension();
    const { ctx, notify } = keyedCtx();

    const done = commands.get("glm-vision:check")?.handler("", ctx);
    await vi.advanceTimersByTimeAsync(100);
    await done;

    expect(fetchMock).toHaveBeenCalledTimes(CHECK_MODELS.length);
    expect(peak).toBe(2);
    expect(inFlight).toBe(0);
    // All five models still reported in order.
    expect(notify).toHaveBeenLastCalledWith(
      `${REPORT_PREFIX}${CHECK_MODELS.map((m) => `OK ${m}: available (200)`).join("\n")}`,
      "info",
    );
  });

  it("reports a 429 as a rate limit without claiming the model is unavailable", async () => {
    const fetchMock = stubFetch((model) => {
      if (model === "glm-4.6v-flashx") return errorResponse(429, "rate limit exceeded");
      return okResponse(200);
    });
    const { commands } = setupExtension();
    const { ctx, notify } = keyedCtx();

    await commands.get("glm-vision:check")?.handler("", ctx);

    const report = reportOf(notify);
    expect(report).toContain("NO glm-4.6v-flashx: rate limited (serving problem, not a model verdict) (429)");
    expect(report).not.toMatch(/glm-4.6v-flashx.*unavailable/i);
    expect(report).not.toMatch(/glm-4.6v-flashx.*not accepted/i);
    // Other models still get their own verdicts.
    expect(report).toContain("OK glm-4.6v: available (200)");
    expect(report).toContain("OK glm-4.6v-flash: available (200)");
    expect(report).toContain("OK glm-5v-turbo: available (200)");
    expect(report).toContain("OK glm-4.5v: available (200)");
    expect(fetchMock).toHaveBeenCalledTimes(CHECK_MODELS.length);
  });

  it("reports a 503 as a service error without claiming the model is unavailable", async () => {
    const fetchMock = stubFetch((model) => {
      if (model === "glm-4.5v") return errorResponse(503, "service unavailable");
      return okResponse(200);
    });
    const { commands } = setupExtension();
    const { ctx, notify } = keyedCtx();

    await commands.get("glm-vision:check")?.handler("glm-4.6v, glm-4.5v", ctx);

    const report = reportOf(notify);
    expect(report).toContain("NO glm-4.5v: service error (serving problem, not a model verdict) (503)");
    expect(report).not.toMatch(/glm-4.5v.*unavailable/i);
    expect(report).not.toMatch(/glm-4.5v.*not accepted/i);
    expect(report).toContain("OK glm-4.6v: available (200)");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
