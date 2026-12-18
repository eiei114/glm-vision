import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// -- Config -----------------------------------------------------
/** Default path for the glm-vision user config file (`~/.pi/glm-vision.json`). */
export const getConfigPath = () => path.join(os.homedir(), ".pi", "glm-vision.json");
/** Default path for the glm-vision response cache file (`~/.pi/glm-vision-cache.json`). */
export const getCachePath = () => path.join(os.homedir(), ".pi", "glm-vision-cache.json");

const BASE_URL = "https://api.z.ai/api/coding/paas/v4";
/** Default per-attempt timeout for Z.AI vision requests. */
export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
/** Lower bound for a configured request timeout. */
export const MIN_REQUEST_TIMEOUT_MS = 1_000;
/** Upper bound for a configured request timeout. */
export const MAX_REQUEST_TIMEOUT_MS = 600_000;
const MAX_ATTEMPTS = 3;
const RETRY_BASE_DELAY_MS = 500;
/** Cap for a server-provided Retry-After hint so a bad header cannot stall retries. */
const RETRY_MAX_DELAY_MS = 60_000;
const DEFAULT_CACHE_MAX_ENTRIES = 100;
const DEFAULT_MAX_IMAGES = 4;

/** Built-in prompt presets selectable via `/glm-vision:<preset>` commands. */
export const PRESET_PROMPTS = {
  default:
    "Describe this image in detail. If it contains text, transcribe it exactly. If it shows code, reproduce the code. If it shows a UI, describe the layout and elements. Respond in the same language as any text in the image.",
  ocr:
    "Transcribe all visible text exactly. Preserve line breaks, ordering, punctuation, and layout as much as possible. If text is unclear, mark it as [unclear]. Do not summarize unless needed to explain ambiguous layout.",
  ui:
    "Analyze this user interface screenshot. Describe the layout, visual hierarchy, controls, labels, states, navigation, and any notable UX issues. Include exact visible text when relevant.",
  code:
    "Extract and reproduce any visible code exactly. Identify the language if possible, preserve indentation, and mention file names, line numbers, errors, or UI context visible in the image.",
  diagram:
    "Explain this diagram. Identify nodes, labels, arrows, relationships, flow direction, legends, and any implied process. Summarize the core idea after describing the structure.",
  brief:
    "Briefly describe the image in 2-4 concise sentences. Include important text, UI state, code error, or diagram meaning if present.",
} as const;

export type PresetPromptMode = keyof typeof PRESET_PROMPTS;
export type PromptMode = PresetPromptMode | "custom";

export interface VisionConfig {
  model: string;
  prompt?: string;
  promptMode?: PromptMode;
  enabled?: boolean;
  cacheEnabled?: boolean;
  cacheMaxEntries?: number;
  maxImages?: number;
  /** Per-attempt timeout for Z.AI vision requests, in milliseconds. */
  requestTimeoutMs?: number;
}

export interface CacheEntry {
  createdAt: string;
  description: string;
  imageHash: string;
  imageHashes: string[];
  mediaType: string;
  mediaTypes: string[];
  model: string;
  promptHash: string;
  promptMode: PromptMode;
}

export interface CacheFile {
  version: 1;
  entries: Record<string, CacheEntry>;
}

interface LoadedConfig {
  config: VisionConfig;
  warning?: string;
}

/** Default glm-vision settings applied when no config file exists or fields are invalid. */
export const DEFAULT_CONFIG: VisionConfig = {
  model: "glm-4.6v",
  promptMode: "default",
  enabled: true,
  cacheEnabled: true,
  cacheMaxEntries: DEFAULT_CACHE_MAX_ENTRIES,
  maxImages: DEFAULT_MAX_IMAGES,
  requestTimeoutMs: DEFAULT_REQUEST_TIMEOUT_MS,
};

/** Vision models users can select for image description. */
export const MODELS = ["glm-4.6v", "glm-4.6v-flash", "glm-4.6v-flashx", "glm-5v-turbo"];
/** Models probed by the `/glm-vision:check` Coding Plan availability command. */
export const CHECK_MODELS = [...MODELS, "glm-4.5v"];
/** Names of built-in prompt presets derived from {@link PRESET_PROMPTS}. */
export const PRESET_NAMES = Object.keys(PRESET_PROMPTS) as PresetPromptMode[];

/**
 * Mapping of flat colon-style Pi commands (e.g. `/glm-vision:status`) to their
 * corresponding slash-command arguments and human-readable descriptions.
 * Used to register individual Pi commands that delegate to the unified
 * `handleGlmVisionCommand` handler.
 */
const COLON_COMMAND_ALIASES = [
  { name: "glm-vision:status", command: "status", description: "show status, model, prompt mode, and cache stats" },
  { name: "glm-vision:on", command: "on", description: "enable image description" },
  { name: "glm-vision:off", command: "off", description: "disable image description" },
  { name: "glm-vision:check", command: "check", description: "probe z.ai Coding Plan model availability" },
  { name: "glm-vision:reset", command: "reset", description: "reset model, prompt mode, and cache settings" },
  { name: "glm-vision:prompt", command: "prompt", description: "show active prompt text" },
  { name: "glm-vision:prompt-set", command: "prompt", description: "save and use a custom prompt" },
  { name: "glm-vision:cache-status", command: "cache status", description: "show cache status and cache file path" },
  { name: "glm-vision:cache-on", command: "cache on", description: "enable response cache" },
  { name: "glm-vision:cache-off", command: "cache off", description: "disable response cache" },
  { name: "glm-vision:cache-clear", command: "cache clear", description: "clear cached responses" },
  { name: "glm-vision:cache-max", command: "cache max", description: "set maximum cache entries" },
  { name: "glm-vision:model", command: "model", description: "select vision model from a list" },
  { name: "glm-vision:mode", command: "mode", description: "select prompt preset from a list" },
  {
    name: "glm-vision:timeout",
    command: "timeout",
    description: "show or set the request timeout in seconds",
  },
  ...PRESET_NAMES.map((preset) => ({
    name: `glm-vision:${preset}`,
    command: preset,
    description: `switch to the ${preset} prompt preset`,
  })),
  ...MODELS.map((model) => ({
    name: `glm-vision:${model}`,
    command: model,
    description: `switch to the ${model} model`,
  })),
] as const;

export { COLON_COMMAND_ALIASES };

function isVisionModel(value: unknown): value is string {
  return typeof value === "string" && MODELS.includes(value);
}

function isPresetPromptMode(value: unknown): value is PresetPromptMode {
  return typeof value === "string" && PRESET_NAMES.includes(value as PresetPromptMode);
}

function isPromptMode(value: unknown): value is PromptMode {
  return value === "custom" || isPresetPromptMode(value);
}

function normalizeConfig(raw: Partial<VisionConfig>, warnings: string[] = []): VisionConfig {
  const config: VisionConfig = { ...DEFAULT_CONFIG };

  if ("model" in raw) {
    if (isVisionModel(raw.model)) {
      config.model = raw.model;
    } else if (raw.model !== undefined) {
      warnings.push(
        `Unknown model "${String(raw.model)}". Available: ${MODELS.join(", ")}. Using ${DEFAULT_CONFIG.model}.`,
      );
    }
  }

  if ("prompt" in raw) {
    if (typeof raw.prompt === "string") {
      config.prompt = raw.prompt;
    } else if (raw.prompt !== undefined) {
      warnings.push("prompt must be a string. Using the active preset prompt.");
    }
  }

  if ("promptMode" in raw) {
    if (isPromptMode(raw.promptMode)) {
      config.promptMode = raw.promptMode;
    } else if (raw.promptMode !== undefined) {
      warnings.push(`Unknown promptMode "${String(raw.promptMode)}". Using default.`);
    }
  } else if (typeof raw.prompt === "string") {
    config.promptMode = "custom";
  }

  if ("enabled" in raw) {
    if (typeof raw.enabled === "boolean") {
      config.enabled = raw.enabled;
    } else if (raw.enabled !== undefined) {
      warnings.push("enabled must be true or false. Using enabled=true.");
    }
  }

  if ("cacheEnabled" in raw) {
    if (typeof raw.cacheEnabled === "boolean") {
      config.cacheEnabled = raw.cacheEnabled;
    } else if (raw.cacheEnabled !== undefined) {
      warnings.push("cacheEnabled must be true or false. Using cacheEnabled=true.");
    }
  }

  if ("cacheMaxEntries" in raw) {
    if (Number.isInteger(raw.cacheMaxEntries) && (raw.cacheMaxEntries || 0) > 0) {
      config.cacheMaxEntries = raw.cacheMaxEntries;
    } else if (raw.cacheMaxEntries !== undefined) {
      warnings.push(`cacheMaxEntries must be a positive integer. Using ${DEFAULT_CACHE_MAX_ENTRIES}.`);
    }
  }

  if ("maxImages" in raw) {
    const normalized = normalizeMaxImages(raw.maxImages);
    config.maxImages = normalized;
    if (raw.maxImages !== normalized) {
      warnings.push(`maxImages must be a positive integer. Using ${normalized}.`);
    }
  }

  if ("requestTimeoutMs" in raw) {
    const normalized = normalizeRequestTimeoutMs(raw.requestTimeoutMs);
    config.requestTimeoutMs = normalized;
    if (raw.requestTimeoutMs !== normalized) {
      warnings.push(
        `requestTimeoutMs must be an integer between ${MIN_REQUEST_TIMEOUT_MS} and ${MAX_REQUEST_TIMEOUT_MS} milliseconds. Using ${normalized} ms.`,
      );
    }
  }

  return config;
}

function loadConfigResult(configPath = getConfigPath()): LoadedConfig {
  try {
    const rawText = fs.readFileSync(configPath, "utf-8");
    const raw = JSON.parse(rawText);

    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return {
        config: { ...DEFAULT_CONFIG },
        warning: `Config ${configPath} must be a JSON object. Using defaults.`,
      };
    }

    const warnings: string[] = [];
    const config = normalizeConfig(raw, warnings);
    return {
      config,
      warning: warnings.length ? `Invalid ${configPath}: ${warnings.join(" ")}` : undefined,
    };
  } catch (err: any) {
    if (err?.code === "ENOENT") {
      return { config: { ...DEFAULT_CONFIG } };
    }

    return {
      config: { ...DEFAULT_CONFIG },
      warning: `Could not read ${configPath}: ${err?.message || String(err)}. Using defaults.`,
    };
  }
}

/** Load glm-vision config from disk, falling back to {@link DEFAULT_CONFIG} for missing or invalid fields. */
export function loadConfig(configPath = getConfigPath()): VisionConfig {
  return loadConfigResult(configPath).config;
}

let tempWriteCounter = 0;

/**
 * Persist JSON through a sibling temp file and rename so a failed write
 * cannot truncate the target. The temp file lives in the same directory
 * so the rename cannot cross a device boundary, and it is removed when
 * the write or rename fails.
 */
function writeJsonAtomically(file: string, value: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tempPath = `${file}.${process.pid}-${tempWriteCounter++}.tmp`;
  try {
    fs.writeFileSync(tempPath, JSON.stringify(value, null, 2));
    fs.renameSync(tempPath, file);
  } catch (err) {
    try {
      fs.unlinkSync(tempPath);
    } catch {
      // Temp file may not exist if the write failed before creating it.
    }
    throw err;
  }
}

/** Persist glm-vision config to the path returned by {@link getConfigPath}. */
export function saveConfig(c: VisionConfig, configPath = getConfigPath()) {
  writeJsonAtomically(configPath, normalizeConfig(c));
}

function trySaveConfig(c: VisionConfig, configPath = getConfigPath()): string | undefined {
  try {
    saveConfig(c, configPath);
    return undefined;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return `glm-vision: could not save ${configPath}: ${message}`;
  }
}

// -- Cache ------------------------------------------------------
function isUsableCacheEntry(entry: unknown): boolean {
  // Only the description and timestamp are needed; legacy v1 rows lack image arrays.
  return entry !== null && typeof entry === "object" && !Array.isArray(entry) &&
    "description" in entry && typeof entry.description === "string" && entry.description.trim().length > 0 &&
    "createdAt" in entry && typeof entry.createdAt === "string" && Number.isFinite(Date.parse(entry.createdAt));
}

export function loadCache(cachePath = getCachePath()): CacheFile {
  try {
    const raw = JSON.parse(fs.readFileSync(cachePath, "utf-8"));
    if (raw?.version === 1 && raw.entries && typeof raw.entries === "object" && !Array.isArray(raw.entries)) {
      return {
        version: 1,
        entries: Object.fromEntries(Object.entries<CacheEntry>(raw.entries).filter(([, entry]) => isUsableCacheEntry(entry))),
      };
    }
  } catch {
    // Empty or invalid cache: start fresh.
  }
  return { version: 1, entries: {} };
}

export function saveCache(cache: CacheFile, cachePath = getCachePath()) {
  writeJsonAtomically(cachePath, cache);
}

function trySaveCache(cache: CacheFile, cachePath = getCachePath()): string | undefined {
  try {
    saveCache(cache, cachePath);
    return undefined;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return `glm-vision: could not save ${cachePath}: ${message}`;
  }
}

function hash(value: string | Buffer): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function getActivePrompt(c: VisionConfig): string {
  if (c.promptMode === "custom") return c.prompt || PRESET_PROMPTS.default;
  return PRESET_PROMPTS[(c.promptMode || "default") as PresetPromptMode] || PRESET_PROMPTS.default;
}

function getPromptLabel(c: VisionConfig): PromptMode {
  if (c.promptMode === "custom") return "custom";
  if (isPresetPromptMode(c.promptMode)) return c.promptMode;
  return "default";
}

// Derive a cache key from ALL images in a request. Keying on images[0]
// only caused multi-image collisions: two requests sharing the same
// first image but differing in images[1..n] hit the same cache entry.
function hashImage(img: ImageData): string {
  return hash(Buffer.from(img.base64 || "", "base64"));
}

export function makeCacheKey(images: ImageData[], model: string, prompt: string, skippedCount = 0): string {
  const imageHashes = images.map(hashImage);
  const mediaTypes = images.map((img) => img.mediaType || "unknown");
  const urls = images.map((img) => img.url);
  // Only positive counts change visionPrompt. Keep the existing key for zero omissions.
  return hash(JSON.stringify({
    imageHashes, mediaTypes, urls, model, prompt,
    skippedCount: skippedCount > 0 ? skippedCount : undefined,
  }));
}

export function makeCacheEntry(images: ImageData[], model: string, prompt: string, mode: PromptMode, description: string): CacheEntry {
  const imageHashes = images.map(hashImage);
  return {
    createdAt: new Date().toISOString(),
    description,
    // Backward-compat scalars for the single-image case (introspection /
    // old tooling). Arrays are the source of truth.
    imageHash: imageHashes[0] ?? "",
    mediaType: images[0]?.mediaType || "unknown",
    imageHashes,
    mediaTypes: images.map((img) => img.mediaType || "unknown"),
    model,
    promptHash: hash(prompt),
    promptMode: mode,
  };
}

export function pruneCache(cache: CacheFile, maxEntries: number) {
  const entries = Object.entries(cache.entries)
    .filter(([, entry]) => isUsableCacheEntry(entry))
    .sort(([, a], [, b]) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  cache.entries = Object.fromEntries(entries.slice(0, maxEntries));
}

export function cacheStats(cachePath = getCachePath()): { entries: number; path: string } {
  return { entries: Object.keys(loadCache(cachePath).entries).length, path: cachePath };
}

export function clearCache(cachePath = getCachePath()) {
  saveCache({ version: 1, entries: {} }, cachePath);
}

function statusText(c: VisionConfig, configPath: string, cachePath: string, warning?: string): string {
  const stats = cacheStats(cachePath);
  const prompt = getActivePrompt(c);
  return [
    `glm-vision: ${c.enabled !== false ? "ON" : "OFF"}`,
    `model: ${c.model}`,
    `prompt: ${getPromptLabel(c)}`,
    `cache: ${c.cacheEnabled !== false ? "ON" : "OFF"} (${stats.entries} entries, max ${c.cacheMaxEntries})`,
    `config: ${configPath}`,
    `cache file: ${stats.path}`,
    warning ? `warning: ${warning}` : undefined,
    `maxImages: ${c.maxImages || DEFAULT_MAX_IMAGES}`,
    `request timeout: ${(c.requestTimeoutMs || DEFAULT_REQUEST_TIMEOUT_MS) / 1000}s`,
    `active prompt: ${prompt}`,
  ]
    .filter(Boolean)
    .join("\n");
}

// -- Image extraction ------------------------------------------
/** Normalized image payload extracted from Pi message content blocks. */
export interface ImageData {
  base64?: string;
  mediaType?: string;
  url?: string;
}

/** {@link ImageData} with a stable label for multi-image vision requests. */
export interface LabeledImageData extends ImageData {
  index: number;
  label: string;
}

/** Coerce a config value to a positive integer image limit, defaulting to {@link DEFAULT_MAX_IMAGES}. */
export function normalizeMaxImages(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_MAX_IMAGES;
  return Math.max(1, Math.floor(value));
}

/** Coerce a config value to a bounded per-attempt request timeout, defaulting to {@link DEFAULT_REQUEST_TIMEOUT_MS}. */
export function normalizeRequestTimeoutMs(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_REQUEST_TIMEOUT_MS;
  return Math.min(Math.max(Math.round(value), MIN_REQUEST_TIMEOUT_MS), MAX_REQUEST_TIMEOUT_MS);
}

function isContentBlock(value: unknown): value is Record<string, any> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function extractImageFromBlock(block: any): ImageData | null {
  if (!isContentBlock(block)) return null;

  if (block.type === "image") {
    const sourceData = block.source?.data;
    if (typeof sourceData === "string" && sourceData) {
      return {
        base64: sourceData,
        mediaType: block.source.mediaType || block.source.media_type || "image/png",
      };
    }
    const data = block.data;
    if (typeof data === "string" && data) {
      return {
        base64: data,
        mediaType: block.mediaType || block.media_type || "image/png",
      };
    }
  }
  if (block.type === "image_url") {
    const url = block.image_url?.url;
    if (typeof url !== "string" || !url) return null;
    if (url.startsWith("data:")) {
      const match = url.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/s);
      if (match) return { base64: match[2], mediaType: match[1] };
      return null;
    }
    return { url };
  }
  return null;
}

/** Return the first extractable image from Pi message content blocks, if any. */
export function extractImage(content: any[]): ImageData | null {
  for (const block of content) {
    const img = extractImageFromBlock(block);
    if (img) return img;
  }
  return null;
}

/** Extract up to `limit` labeled images from Pi message content blocks. */
export function extractImages(content: any[], limit = Number.POSITIVE_INFINITY): LabeledImageData[] {
  const images: LabeledImageData[] = [];
  for (const block of content) {
    const image = extractImageFromBlock(block);
    if (!image) continue;
    const index = images.length + 1;
    images.push({ ...image, index, label: `Image ${index}` });
    if (images.length >= limit) break;
  }
  return images;
}

/** Count how many images can be extracted from Pi message content blocks. */
export function countExtractableImages(content: any[]): number {
  return extractImages(content).length;
}

/** Return whether Pi message content includes image or image_url blocks. */
export function hasImageContent(content: any[]): boolean {
  return content.some(
    (block) => isContentBlock(block) && (block.type === "image" || block.type === "image_url"),
  );
}

/** Build the user prompt sent to the vision model, including image labels and skip notes. */
export function visionPrompt(prompt: string, images: LabeledImageData[], skippedCount = 0): string {
  const labels = images.map((img) => img.label).join(", ");
  const skipped = skippedCount > 0 ? ` ${skippedCount} additional image(s) were omitted due to the configured limit.` : "";
  return `${prompt}\n\nYou are receiving ${images.length} image(s), in the same order Pi provided them: ${labels}. Use these exact labels in the answer. Give per-image observations first, then any cross-image comparison or combined conclusion.${skipped}`;
}

function imageUrl(img: ImageData): string {
  if (img.url) return img.url;
  return `data:${img.mediaType || "image/png"};base64,${img.base64 || ""}`;
}

/** Build Z.AI chat-completions content blocks for a multi-image vision request. */
export function buildVisionRequestContent(prompt: string, images: LabeledImageData[], skippedCount = 0): any[] {
  const requestContent: any[] = [
    { type: "text", text: visionPrompt(prompt, images, skippedCount) },
  ];
  for (const img of images) {
    requestContent.push({ type: "text", text: `${img.label}:` });
    requestContent.push({ type: "image_url", image_url: { url: imageUrl(img) } });
  }
  return requestContent;
}

/** Format a vision model response for injection back into Pi chat context. */
export function formatVisionResult(model: string, description: string, imageCount: number, skippedCount = 0): string {
  const skipped = skippedCount > 0 ? `, skipped: ${skippedCount}` : "";
  return `[glm-vision: ${model} | images: ${imageCount}${skipped}]\n\n${description}`;
}

// -- Vision API call -------------------------------------------
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timeout);
      reject(new Error("request cancelled"));
    };

    const timeout = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);

    if (signal?.aborted) return onAbort();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function createTimeoutSignal(
  parentSignal: AbortSignal | undefined,
  timeoutMs: number,
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(new Error("request timed out")), timeoutMs);

  const onAbort = () => controller.abort(parentSignal?.reason || new Error("request cancelled"));
  if (parentSignal) {
    if (parentSignal.aborted) onAbort();
    else parentSignal.addEventListener("abort", onAbort, { once: true });
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timeout);
      parentSignal?.removeEventListener("abort", onAbort);
    },
  };
}

async function readErrorBody(res: Response): Promise<string> {
  let text: string;
  try {
    text = await res.text();
  } catch (err: any) {
    // Let abort/timeout/cancel propagate so the caller can classify and retry it.
    const msg = err?.message || String(err);
    if (err?.name === "AbortError" || /timed out|cancelled|aborted/i.test(msg)) throw err;
    return "";
  }
  if (!text) return "";

  try {
    const json = JSON.parse(text);
    return json?.error?.message || json?.message || text;
  } catch {
    return text;
  }
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 409 || status === 425 || status === 429 || status >= 500;
}

/** Retry-After header value in seconds as a capped delay; undefined when absent or not a number of seconds. */
function retryAfterDelayMs(res: Response): number | undefined {
  const value = res.headers.get("retry-after")?.trim();
  if (!value) return undefined;
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds < 0) return undefined;
  return Math.min(seconds * 1000, RETRY_MAX_DELAY_MS);
}

/** Slice to at most `maxChars` UTF-16 units, dropping a trailing lone high surrogate. */
function truncateWellFormed(text: string, maxChars: number): string {
  const sliced = text.slice(0, maxChars);
  const last = sliced.charCodeAt(sliced.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? sliced.slice(0, -1) : sliced;
}

function explainHttpError(status: number, body: string, model: string): string {
  const detail = body ? `: ${truncateWellFormed(body, 500)}` : "";

  if (status === 401 || status === 403) {
    return `Z.AI rejected the zai API key (HTTP ${status}). Reauthenticate or update the zai provider API key in Pi${detail}`;
  }
  if (status === 400 || status === 404) {
    return `Z.AI rejected model "${model}" (HTTP ${status}). Switch models with colon commands (e.g. ${MODELS.map((m) => `/glm-vision:${m}`).join(", ")}), and check your Coding Plan access${detail}`;
  }
  if (status === 429) {
    return `Z.AI rate limited the request (HTTP 429). Try again later${detail}`;
  }
  if (status >= 500) {
    return `Z.AI service error (HTTP ${status}). Retried automatically; try again later if it persists${detail}`;
  }

  return `Z.AI request failed (HTTP ${status})${detail}`;
}

function explainFetchError(err: any, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS): string {
  const message = err?.message || String(err);
  if (err?.name === "AbortError" || /timed out/i.test(message)) {
    return `Z.AI request timed out after ${timeoutMs / 1000}s`;
  }
  if (/cancelled|aborted/i.test(message)) {
    return "Z.AI request was cancelled";
  }
  return `Z.AI network request failed: ${message}`;
}

async function fetchWithRetry<T>(
  url: string,
  init: RequestInit,
  model: string,
  timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  consume: (res: Response) => Promise<T>,
): Promise<T> {
  let lastError: string | undefined;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    const callerSignal = init.signal || undefined;
    const { signal, cleanup } = createTimeoutSignal(callerSignal, timeoutMs);
    let retryDelayMs: number | undefined;

    try {
      const res = await fetch(url, { ...init, signal });

      if (res.ok || !isRetryableStatus(res.status) || attempt === MAX_ATTEMPTS) {
        return await consume(res);
      }

      lastError = explainHttpError(res.status, await readErrorBody(res), model);
      retryDelayMs = retryAfterDelayMs(res);
    } catch (err: any) {
      // A caller abort and a per-attempt timeout both reject with an
      // AbortError, so the caller signal decides which message the user sees.
      if (callerSignal?.aborted) {
        throw new Error("Z.AI request was cancelled", { cause: err });
      }
      if ((err as any)?.noRetry) {
        throw err;
      }

      lastError = explainFetchError(err, timeoutMs);
      if (attempt === MAX_ATTEMPTS || /cancelled|aborted/i.test(lastError)) {
        throw new Error(`${lastError} after ${attempt} attempt${attempt === 1 ? "" : "s"}.`, {
          cause: err,
        });
      }
    } finally {
      cleanup();
    }

    try {
      await sleep(retryDelayMs ?? RETRY_BASE_DELAY_MS * 2 ** (attempt - 1), callerSignal);
    } catch (err: any) {
      throw new Error("Z.AI request was cancelled", { cause: err });
    }
  }

  throw new Error(lastError || "Z.AI request failed.");
}

/** Marker appended when the model stopped because it hit the response token limit. */
export const TRUNCATED_RESPONSE_MARKER =
  "\n\n[glm-vision: response truncated at the model token limit. Re-read a smaller region to get the rest.]";

export interface VisionResult {
  description: string;
  truncated: boolean;
}

/** Describe a single image via the Z.AI vision API. */
export async function describeImage(
  img: ImageData,
  model: string,
  prompt: string,
  apiKey: string,
  signal?: AbortSignal,
  requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
): Promise<string> {
  const images: LabeledImageData[] = [{ ...img, index: 1, label: "Image 1" }];
  return describeImages(images, model, prompt, apiKey, 0, signal, requestTimeoutMs);
}

/** Describe one or more labeled images via the Z.AI vision API. */
export async function describeImages(
  images: LabeledImageData[],
  model: string,
  prompt: string,
  apiKey: string,
  skippedCount = 0,
  signal?: AbortSignal,
  requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
): Promise<string> {
  return (await describeImagesResult(images, model, prompt, apiKey, skippedCount, signal, requestTimeoutMs)).description;
}

/** Describe one or more labeled images and report whether the response was truncated. */
export async function describeImagesResult(
  images: LabeledImageData[],
  model: string,
  prompt: string,
  apiKey: string,
  skippedCount = 0,
  signal?: AbortSignal,
  requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
): Promise<VisionResult> {
  const url = `${BASE_URL}/chat/completions`;
  const requestContent = buildVisionRequestContent(prompt, images, skippedCount);

  const json = await fetchWithRetry(
    url,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        messages: [
          {
            role: "user",
            content: requestContent,
          },
        ],
        max_tokens: 4096,
      }),
      signal,
    },
    model,
    requestTimeoutMs,
    async (res) => {
      if (!res.ok) {
        const body = await readErrorBody(res);
        throw Object.assign(new Error(explainHttpError(res.status, body, model)), { noRetry: true });
      }

      let parsed: any;
      try {
        parsed = await res.json();
      } catch (err: any) {
        // A body-read timeout/cancel surfaces as AbortError (or a timeout-shaped
        // error from our signal reason); let fetchWithRetry classify it and apply
        // retry/cap rules instead of relabelling it as invalid JSON.
        const msg = err?.message || String(err);
        if (err?.name === "AbortError" || /timed out|cancelled|aborted/i.test(msg)) throw err;
        throw Object.assign(
          new Error(`Z.AI returned invalid JSON: ${msg}`, { cause: err }),
          { noRetry: true },
        );
      }
      return parsed;
    },
  );

  const choice = json?.choices?.[0];
  const description = choice?.message?.content;
  if (typeof description !== "string" || !description.trim()) {
    throw new Error(
      "Z.AI returned an empty response. The original image was left attached; try again or switch models with colon commands (e.g. /glm-vision:glm-4.6v).",
    );
  }

  const truncated = choice?.finish_reason === "length";
  return {
    description: truncated ? description + TRUNCATED_RESPONSE_MARKER : description,
    truncated,
  };
}

/** Optional override paths for glm-vision config and cache files in tests or custom installs. */
export interface GlmVisionExtensionOptions {
  configPath?: string;
  cachePath?: string;
}

async function checkModelAvailability(
  model: string,
  apiKey: string,
  signal?: AbortSignal,
  timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
): Promise<{ model: string; ok: boolean; status?: number; message: string }> {
  const url = `${BASE_URL}/chat/completions`;
  // Each probe gets its own deadline so one hung model cannot block the
  // whole report; there is deliberately no retry here.
  const { signal: probeSignal, cleanup } = createTimeoutSignal(signal, timeoutMs);

  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: "ping" }],
        max_tokens: 1,
      }),
      signal: probeSignal,
    });

    if (res.ok) {
      return { model, ok: true, status: res.status, message: "available" };
    }

    // 429/5xx are serving problems (rate limit or outage), not evidence that
    // the Coding Plan rejects the model. Keep the status but report the
    // condition distinctly so maintainers don't prune a valid model.
    if (res.status === 429) {
      return { model, ok: false, status: res.status, message: "rate limited (serving problem, not a model verdict)" };
    }
    if (res.status >= 500) {
      return { model, ok: false, status: res.status, message: "service error (serving problem, not a model verdict)" };
    }

    const text = await res.text();
    const firstLine = truncateWellFormed(text.replace(/\s+/g, " ").trim(), 160);
    return {
      model,
      ok: false,
      status: res.status,
      message: firstLine || res.statusText || "unavailable",
    };
  } catch (err: any) {
    // A caller abort and a probe timeout both reject with an AbortError,
    // so the caller signal decides the verdict (same as fetchWithRetry).
    if (signal?.aborted) {
      return { model, ok: false, message: "Z.AI request was cancelled" };
    }
    if (err?.name === "AbortError" || /timed out/i.test(err?.message || "")) {
      return { model, ok: false, message: `timed out after ${timeoutMs / 1000}s (no response)` };
    }
    return { model, ok: false, message: err.message || "request failed" };
  } finally {
    cleanup();
  }
}

async function checkCodingPlanModels(
  models: string[],
  apiKey: string,
  signal?: AbortSignal,
  timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
): Promise<string> {
  // Bound fan-out so a burst of probes doesn't trigger rate limits that look
  // like model rejection. At most 2 in flight; total time stays within
  // ceil(models / 2) * timeout when probes hang.
  const results: Array<{ model: string; ok: boolean; status?: number; message: string }> = new Array(models.length);
  let next = 0;
  const worker = async () => {
    while (next < models.length) {
      const index = next++;
      results[index] = await checkModelAvailability(models[index]!, apiKey, signal, timeoutMs);
    }
  };
  const workerCount = Math.min(2, models.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  return results
    .map((result) => {
      const mark = result.ok ? "OK" : "NO";
      const status = result.status ? ` (${result.status})` : "";
      return `${mark} ${result.model}: ${result.message}${status}`;
    })
    .join("\n");
}

// -- Extension --------------------------------------------------
/** Create the Pi extension that intercepts image messages and runs glm-vision. */
export function createGlmVisionExtension(options: GlmVisionExtensionOptions = {}) {
  const configPath = options.configPath || getConfigPath();
  const cachePath = options.cachePath || getCachePath();

  return function glmVisionExtension(pi: ExtensionAPI) {
    let { config, warning: configWarning } = loadConfigResult(configPath);

    // Reload config on session start.
    pi.on("session_start", async () => {
      const loaded = loadConfigResult(configPath);
      config = loaded.config;
      configWarning = loaded.warning;
    });

    // Intercept read tool results containing images (zai provider only).
    pi.on("tool_result", async (event, ctx) => {
      if (event.toolName !== "read") return;
      if (config.enabled === false) return;

      const currentModel = ctx.model;
      if (!currentModel || currentModel.provider !== "zai") return;

      const content = event.content as any[];
      if (!Array.isArray(content) || !hasImageContent(content)) return;

      const maxImages = normalizeMaxImages(config.maxImages);
      const totalImages = countExtractableImages(content);
      const images = extractImages(content, maxImages);
      if (!images.length) return;
      const skippedCount = Math.max(0, totalImages - images.length);

      const fallback = (text: string) => ({
        content: [
          { type: "text" as const, text },
          ...content.filter((block: unknown) =>
            isContentBlock(block) &&
            ((block.type === "text" && typeof block.text === "string") ||
              extractImageFromBlock(block) !== null),
          ),
        ],
      });

      if (configWarning) {
        return fallback(`[glm-vision config warning: ${configWarning}]`);
      }

      const prompt = getActivePrompt(config);
      const promptMode = getPromptLabel(config);

      const cacheKey = makeCacheKey(images, config.model, prompt, skippedCount);

      if (config.cacheEnabled !== false) {
        const cache = loadCache(cachePath);
        const hit = cache.entries[cacheKey];
        if (hit) {
          return {
            content: [
              {
                type: "text",
                text: `[glm-vision: ${config.model}, prompt=${promptMode}, cache hit]\n\n${hit.description}`,
              },
            ],
          };
        }
      }

      // Get API key from pi's model registry (same auth as main zai provider).
      let apiKey: string | undefined;
      try {
        apiKey = await (ctx as any).modelRegistry?.getApiKeyForProvider?.("zai");
      } catch {
        // fall through
      }

      if (!apiKey) {
        return fallback(
          "[glm-vision error: no zai API key found. Authenticate or configure the zai provider in Pi, then retry the read.]",
        );
      }

      try {
        const result = await describeImagesResult(
          images,
          config.model,
          prompt,
          apiKey,
          skippedCount,
          ctx.signal,
          config.requestTimeoutMs || DEFAULT_REQUEST_TIMEOUT_MS,
        );
        const description = result.description;
        if (!result.truncated && config.cacheEnabled !== false) {
          const cache = loadCache(cachePath);
          cache.entries[cacheKey] = makeCacheEntry(images, config.model, prompt, promptMode, description);
          pruneCache(cache, config.cacheMaxEntries || DEFAULT_CACHE_MAX_ENTRIES);
          try {
            saveCache(cache, cachePath);
          } catch {
            // Cache persistence is best-effort; the description is already available.
          }
        }
        return {
          content: [
            {
              type: "text",
              text: formatVisionResult(config.model, description, images.length, skippedCount),
            },
          ],
        };
      } catch (err: any) {
        return fallback(`[glm-vision error: ${err.message}]`);
      }
    });

    /**
     * Unified handler for all `/glm-vision` sub-commands (status, on, off,
     * check, reset, prompt, mode, cache, model switching, and prompt presets).
     *
     * @param args - Raw argument string after the command name (e.g. `"status"`, `"cache on"`, a model name).
     * @param ctx  - Pi command context providing `ui.notify` for user feedback,
     *               `modelRegistry` for API-key lookup, and `signal` for abort support.
     */
    const handleGlmVisionCommand = async (args: string, ctx: any) => {
      const trimmed = args.trim();
      const [command, ...rest] = trimmed.split(/\s+/).filter(Boolean);

      if (!trimmed || command === "status") {
        ctx.ui.notify(statusText(config, configPath, cachePath, configWarning), configWarning ? "warning" : "info");
        return;
      }

      if (command === "on") {
        const prevEnabled = config.enabled;
        const prevWarning = configWarning;
        config.enabled = true;
        configWarning = undefined;
        const saveErr = trySaveConfig(config, configPath);
        if (saveErr) {
          config.enabled = prevEnabled;
          configWarning = prevWarning;
          ctx.ui.notify(saveErr, "error");
          return;
        }
        ctx.ui.notify(`glm-vision: ON (${config.model})`, "info");
        return;
      }

      if (command === "off") {
        const prevEnabled = config.enabled;
        const prevWarning = configWarning;
        config.enabled = false;
        configWarning = undefined;
        const saveErr = trySaveConfig(config, configPath);
        if (saveErr) {
          config.enabled = prevEnabled;
          configWarning = prevWarning;
          ctx.ui.notify(saveErr, "error");
          return;
        }
        ctx.ui.notify("glm-vision: OFF", "info");
        return;
      }

      if (command === "check") {
        let apiKey: string | undefined;
        try {
          apiKey = await (ctx as any).modelRegistry?.getApiKeyForProvider?.("zai");
        } catch {
          // fall through
        }

        if (!apiKey) {
          ctx.ui.notify("glm-vision check: no zai API key found", "error");
          return;
        }

        const customModels = rest
          .join(" ")
          .split(/[\s,]+/)
          .map((model) => model.trim())
          .filter(Boolean);
        const modelsToCheck = customModels.length > 0 ? customModels : CHECK_MODELS;

        ctx.ui.notify("glm-vision check: probing z.ai Coding Plan models...", "info");
        const report = await checkCodingPlanModels(
          modelsToCheck,
          apiKey,
          ctx.signal,
          config.requestTimeoutMs || DEFAULT_REQUEST_TIMEOUT_MS,
        );
        ctx.ui.notify(`glm-vision Coding Plan check\n${report}`, "info");
        return;
      }

      if (command === "reset") {
        const prevConfig = config;
        const prevWarning = configWarning;
        config = { ...DEFAULT_CONFIG };
        configWarning = undefined;
        const saveErr = trySaveConfig(config, configPath);
        if (saveErr) {
          config = prevConfig;
          configWarning = prevWarning;
          ctx.ui.notify(saveErr, "error");
          return;
        }
        ctx.ui.notify("glm-vision: reset to defaults", "info");
        return;
      }

      if (command === "prompt") {
        const nextPrompt = rest.join(" ").trim();
        if (!nextPrompt) {
          ctx.ui.notify(getActivePrompt(config), "info");
          return;
        }
        const prevPrompt = config.prompt;
        const prevPromptMode = config.promptMode;
        const prevWarning = configWarning;
        config.prompt = nextPrompt;
        config.promptMode = "custom";
        configWarning = undefined;
        const saveErr = trySaveConfig(config, configPath);
        if (saveErr) {
          config.prompt = prevPrompt;
          config.promptMode = prevPromptMode;
          configWarning = prevWarning;
          ctx.ui.notify(saveErr, "error");
          return;
        }
        ctx.ui.notify("glm-vision prompt: custom prompt saved", "info");
        return;
      }

      if (command === "model") {
        const modelArg = rest.join(" ").trim();
        if (modelArg) {
          if (isVisionModel(modelArg)) {
            const prevModel = config.model;
            const prevEnabled = config.enabled;
            const prevWarning = configWarning;
            config.model = modelArg;
            config.enabled = true;
            configWarning = undefined;
            const saveErr = trySaveConfig(config, configPath);
            if (saveErr) {
              config.model = prevModel;
              config.enabled = prevEnabled;
              configWarning = prevWarning;
              ctx.ui.notify(saveErr, "error");
              return;
            }
            ctx.ui.notify(`glm-vision model -> ${config.model}`, "info");
          } else {
            ctx.ui.notify(`Unknown model. Available: ${MODELS.join(", ")}`, "error");
          }
          return;
        }

        if (!ctx.hasUI) {
          ctx.ui.notify(
            "glm-vision:model requires the Pi TUI. In non-interactive mode use /glm-vision <model>.",
            "warning",
          );
          return;
        }

        const selected = await ctx.ui.select("Select vision model", [...MODELS], { signal: ctx.signal });
        if (!selected || !isVisionModel(selected)) return;

        const prevModel = config.model;
        const prevEnabled = config.enabled;
        const prevWarning = configWarning;
        config.model = selected;
        config.enabled = true;
        configWarning = undefined;
        const saveErr = trySaveConfig(config, configPath);
        if (saveErr) {
          config.model = prevModel;
          config.enabled = prevEnabled;
          configWarning = prevWarning;
          ctx.ui.notify(saveErr, "error");
          return;
        }
        ctx.ui.notify(`glm-vision model -> ${config.model}`, "info");
        return;
      }

      if (command === "mode") {
        const mode = rest.join(" ").trim();
        if (!mode) {
          if (!ctx.hasUI) {
            ctx.ui.notify(
              "glm-vision:mode requires the Pi TUI. In non-interactive mode use /glm-vision mode <preset>.",
              "warning",
            );
            return;
          }

          const selected = await ctx.ui.select("Select prompt preset", [...PRESET_NAMES], { signal: ctx.signal });
          if (!selected || !isPresetPromptMode(selected)) return;

          const prevPromptMode = config.promptMode;
          const prevPrompt = config.prompt;
          const prevWarning = configWarning;
          config.promptMode = selected;
          config.prompt = undefined;
          configWarning = undefined;
          const saveErr = trySaveConfig(config, configPath);
          if (saveErr) {
            config.promptMode = prevPromptMode;
            config.prompt = prevPrompt;
            configWarning = prevWarning;
            ctx.ui.notify(saveErr, "error");
            return;
          }
          ctx.ui.notify(`glm-vision prompt mode -> ${selected}`, "info");
          return;
        }

        if (isPresetPromptMode(mode)) {
          const prevPromptMode = config.promptMode;
          const prevPrompt = config.prompt;
          const prevWarning = configWarning;
          config.promptMode = mode;
          config.prompt = undefined;
          configWarning = undefined;
          const saveErr = trySaveConfig(config, configPath);
          if (saveErr) {
            config.promptMode = prevPromptMode;
            config.prompt = prevPrompt;
            configWarning = prevWarning;
            ctx.ui.notify(saveErr, "error");
            return;
          }
          ctx.ui.notify(`glm-vision prompt mode -> ${mode}`, "info");
        } else {
          ctx.ui.notify(`Unknown prompt mode. Available: ${PRESET_NAMES.join(", ")}`, "error");
        }
        return;
      }

      if (command === "timeout") {
        const secondsArg = rest[0];
        if (!secondsArg) {
          const seconds = (config.requestTimeoutMs || DEFAULT_REQUEST_TIMEOUT_MS) / 1000;
          ctx.ui.notify(
            `glm-vision request timeout: ${seconds}s. Set with /glm-vision:timeout <seconds> (range ${
              MIN_REQUEST_TIMEOUT_MS / 1000
            }-${MAX_REQUEST_TIMEOUT_MS / 1000}s).`,
            "info",
          );
          return;
        }

        const seconds = Number(secondsArg);
        if (Number.isFinite(seconds) && seconds > 0) {
          const requestedMs = Math.round(seconds * 1000);
          const normalized = normalizeRequestTimeoutMs(requestedMs);
          const prevTimeout = config.requestTimeoutMs;
          const prevWarning = configWarning;
          config.requestTimeoutMs = normalized;
          configWarning = undefined;
          const saveErr = trySaveConfig(config, configPath);
          if (saveErr) {
            config.requestTimeoutMs = prevTimeout;
            configWarning = prevWarning;
            ctx.ui.notify(saveErr, "error");
            return;
          }
          if (normalized === requestedMs) {
            ctx.ui.notify(`glm-vision request timeout -> ${normalized / 1000}s`, "info");
          } else {
            ctx.ui.notify(
              `glm-vision request timeout -> ${normalized / 1000}s (clamped to ${MIN_REQUEST_TIMEOUT_MS / 1000}-${
                MAX_REQUEST_TIMEOUT_MS / 1000
              }s)`,
              "warning",
            );
          }
        } else {
          ctx.ui.notify("Usage: /glm-vision:timeout <seconds>", "error");
        }
        return;
      }

      if (command === "cache") {
        const subcommand = rest[0];
        if (!subcommand || subcommand === "status") {
          const stats = cacheStats(cachePath);
          ctx.ui.notify(
            `glm-vision cache: ${config.cacheEnabled !== false ? "ON" : "OFF"}, ${stats.entries} entries, max ${config.cacheMaxEntries}\n${stats.path}`,
            "info",
          );
          return;
        }
        if (subcommand === "on") {
          const prevCacheEnabled = config.cacheEnabled;
          const prevWarning = configWarning;
          config.cacheEnabled = true;
          configWarning = undefined;
          const saveErr = trySaveConfig(config, configPath);
          if (saveErr) {
            config.cacheEnabled = prevCacheEnabled;
            configWarning = prevWarning;
            ctx.ui.notify(saveErr, "error");
            return;
          }
          ctx.ui.notify("glm-vision cache: ON", "info");
          return;
        }
        if (subcommand === "off") {
          const prevCacheEnabled = config.cacheEnabled;
          const prevWarning = configWarning;
          config.cacheEnabled = false;
          configWarning = undefined;
          const saveErr = trySaveConfig(config, configPath);
          if (saveErr) {
            config.cacheEnabled = prevCacheEnabled;
            configWarning = prevWarning;
            ctx.ui.notify(saveErr, "error");
            return;
          }
          ctx.ui.notify("glm-vision cache: OFF", "info");
          return;
        }
        if (subcommand === "clear") {
          const cacheErr = trySaveCache({ version: 1, entries: {} }, cachePath);
          if (cacheErr) {
            ctx.ui.notify(cacheErr, "error");
            return;
          }
          ctx.ui.notify("glm-vision cache: cleared", "info");
          return;
        }
        if (subcommand === "max") {
          const maxEntries = Number(rest[1]);
          if (Number.isInteger(maxEntries) && maxEntries > 0) {
            const prevMaxEntries = config.cacheMaxEntries;
            const prevWarning = configWarning;
            config.cacheMaxEntries = maxEntries;
            configWarning = undefined;
            const saveErr = trySaveConfig(config, configPath);
            if (saveErr) {
              config.cacheMaxEntries = prevMaxEntries;
              configWarning = prevWarning;
              ctx.ui.notify(saveErr, "error");
              return;
            }
            const cache = loadCache(cachePath);
            pruneCache(cache, maxEntries);
            const cacheErr = trySaveCache(cache, cachePath);
            if (cacheErr) {
              ctx.ui.notify(`${cacheErr}; cache max was saved but pruning did not run`, "warning");
              return;
            }
            ctx.ui.notify(`glm-vision cache max -> ${maxEntries}`, "info");
          } else {
            ctx.ui.notify("Usage: /glm-vision:cache-max <positive integer>", "error");
          }
          return;
        }
        ctx.ui.notify(
          'Unknown cache command. Try /glm-vision:cache-status, /glm-vision:cache-clear, /glm-vision:cache-max, /glm-vision:cache-on, or /glm-vision:cache-off.',
          "error",
        );
        return;
      }

      if (isPresetPromptMode(command)) {
        const prevPromptMode = config.promptMode;
        const prevPrompt = config.prompt;
        const prevWarning = configWarning;
        config.promptMode = command;
        config.prompt = undefined;
        configWarning = undefined;
        const saveErr = trySaveConfig(config, configPath);
        if (saveErr) {
          config.promptMode = prevPromptMode;
          config.prompt = prevPrompt;
          configWarning = prevWarning;
          ctx.ui.notify(saveErr, "error");
          return;
        }
        ctx.ui.notify(`glm-vision prompt mode -> ${command}`, "info");
        return;
      }

      if (MODELS.includes(trimmed)) {
        const prevModel = config.model;
        const prevEnabled = config.enabled;
        const prevWarning = configWarning;
        config.model = trimmed;
        config.enabled = true;
        configWarning = undefined;
        const saveErr = trySaveConfig(config, configPath);
        if (saveErr) {
          config.model = prevModel;
          config.enabled = prevEnabled;
          configWarning = prevWarning;
          ctx.ui.notify(saveErr, "error");
          return;
        }
        ctx.ui.notify(`glm-vision model -> ${config.model}`, "info");
      } else {
        ctx.ui.notify(
          `Unknown command: ${trimmed}. Try /glm-vision:model, /glm-vision:mode, or /glm-vision:status.`,
          "error",
        );
      }
    };

    // Legacy /glm-vision space-dispatch (kept for backward compatibility).
    pi.registerCommand("glm-vision", {
      description:
        'Configure GLM vision model, prompt presets, response cache, and Coding Plan checks. Prefer colon commands such as /glm-vision:status.',
      getArgumentCompletions(prefix: string) {
        const options = [
          "status",
          "on",
          "off",
          "check",
          "reset",
          "prompt",
          "cache on",
          "cache off",
          "cache clear",
          "cache status",
          "cache max ",
          "timeout ",
          ...MODELS,
          ...PRESET_NAMES,
          ...PRESET_NAMES.map((m) => `mode ${m}`),
        ];
        return options
          .filter((m) => m.startsWith(prefix))
          .map((m) => ({ value: m, label: m }));
      },
      handler: async (args, ctx) => {
        await handleGlmVisionCommand(String(args ?? "").trim(), ctx);
      },
    });

    for (const alias of COLON_COMMAND_ALIASES) {
      pi.registerCommand(alias.name, {
        description: `GLM vision: ${alias.description}. Alias for /glm-vision ${alias.command}.`,
        handler: async (args, ctx) => {
          const value = String(args ?? "").trim();
          await handleGlmVisionCommand(value ? `${alias.command} ${value}` : alias.command, ctx);
        },
      });
    }
  };
}

export default createGlmVisionExtension();
