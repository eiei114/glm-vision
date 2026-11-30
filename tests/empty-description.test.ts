import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { describeImage, describeImages } from "../src/index";

/**
 * Contract cover for the successful-response validation branch in
 * `describeImages`: after HTTP 200 and a parsed JSON body, the helper only
 * accepts a non-blank string at `choices[0].message.content`. Missing
 * `choices`, a missing `message`, non-string content and whitespace-only
 * content must all raise the actionable empty-response diagnostic instead of
 * injecting an empty description into the Pi chat context (docs/usage.md:
 * "Authentication, model-access, invalid JSON, and empty-response failures
 * return clear glm-vision error messages while preserving the original image
 * content.").
 *
 * `tests/http-retry.test.ts` covers transport retries and HTTP status mapping;
 * this file pins the branch that runs on a successful response. Everything is
 * offline: global `fetch` is stubbed and the image payload is synthetic, so no
 * network call, credentials or real image is involved.
 */

const MODEL = "glm-4.6v";
const PROMPT = "describe it";
const API_KEY = "secret";
// Synthetic 1x1 PNG payload; never decoded or sent over the network here.
const IMAGES = [{ base64: "YWJj", mediaType: "image/png", index: 1, label: "Image 1" }];
const EMPTY_RESPONSE_MESSAGE =
  "Z.AI returned an empty response. The original image was left attached; try again or switch models with colon commands (e.g. /glm-vision:glm-4.6v).";

type JsonPayload = unknown;

/** HTTP 200 response whose parsed JSON body is `payload`. */
function okResponse(payload: JsonPayload) {
  return {
    ok: true,
    status: 200,
    json: async () => payload,
    text: async () => JSON.stringify(payload),
  };
}

/** Build a `choices[0].message.content` success payload. */
function contentPayload(content: unknown) {
  return { choices: [{ message: { content } }] };
}

/** Stub global fetch with a fixed response and count the attempts. */
function stubFetch(response: ReturnType<typeof okResponse>) {
  const fetchMock = vi.fn(async () => response);
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

async function captureError(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected the promise to reject");
}

function runDescribe() {
  return describeImages(IMAGES, MODEL, PROMPT, API_KEY);
}

beforeEach(() => {
  // No timers are needed: a successful response never enters the retry loop.
  vi.useRealTimers();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("empty descriptions from a successful response", () => {
  it.each<[string, JsonPayload]>([
    ["no choices key", {}],
    ["an empty choices array", { choices: [] }],
    ["a choices entry without message", { choices: [{ finish_reason: "stop" }] }],
    ["a message without content", { choices: [{ message: { role: "assistant" } }] }],
  ])("rejects %s with the actionable diagnostic", async (_label, payload) => {
    const fetchMock = stubFetch(okResponse(payload));

    const error = await captureError(runDescribe());

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(error.message).toBe(EMPTY_RESPONSE_MESSAGE);
  });

  it.each<[string, unknown]>([
    ["whitespace-only content", " \n\t "],
    ["an empty string", ""],
    ["numeric content", 42],
    ["array content", [{ type: "text", text: "hi" }]],
    ["object content", { text: "hi" }],
    ["null content", null],
  ])("rejects %s instead of returning it", async (_label, content) => {
    const fetchMock = stubFetch(okResponse(contentPayload(content)));

    const error = await captureError(runDescribe());

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(error.message).toBe(EMPTY_RESPONSE_MESSAGE);
  });

  it("does not retry a 200 response with an empty description", async () => {
    const payloads: JsonPayload[] = [{}, contentPayload(""), contentPayload("   ")];
    let index = 0;
    const fetchMock = vi.fn(async () => okResponse(payloads[Math.min(index++, payloads.length - 1)]) as any);
    vi.stubGlobal("fetch", fetchMock);

    for (let attempt = 0; attempt < payloads.length; attempt += 1) {
      await captureError(runDescribe());
    }

    // One fetch per case: only transport/HTTP failures are retried.
    expect(fetchMock).toHaveBeenCalledTimes(payloads.length);
  });

  it("returns a valid description unchanged", async () => {
    const description = "Synthetic fixture: a 1x1 PNG whose pixels were never fetched.";
    const fetchMock = stubFetch(okResponse(contentPayload(description)));

    await expect(runDescribe()).resolves.toBe(description);

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("preserves surrounding whitespace in a valid description", async () => {
    const description = "  padded description\n";
    const fetchMock = stubFetch(okResponse(contentPayload(description)));

    // The guard trims only to test emptiness; the returned text is untouched.
    await expect(runDescribe()).resolves.toBe(description);

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("keeps the single-image helper on the same validation contract", async () => {
    const fetchMock = stubFetch(okResponse(contentPayload("   ")));

    const error = await captureError(
      describeImage({ base64: "YWJj", mediaType: "image/png" }, MODEL, PROMPT, API_KEY),
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(error.message).toBe(EMPTY_RESPONSE_MESSAGE);
  });
});
