/**
 * pi-models-respect — a pi package that keeps your model list tidy.
 *
 * Why it exists
 * -------------
 * pi's models.json is additive: built-in providers keep their full catalog
 * and your explicit `models` entries are merged on top (applyModelsJson).
 * For providers such as openrouter this means hundreds of built-in models
 * show up even though you only configured a handful.
 *
 * What it does
 * ------------
 * This extension gently narrows the model views exposed by
 * ModelRuntime / ModelRegistry (getModels / getAvailable /
 * getAvailableSnapshot / getAll / find) so that — for providers that have an
 * explicit `models` list in models.json — only those explicitly configured
 * models remain visible. Providers without an explicit `models` list (e.g.
 * sensenova relying on its built-in catalog) are left completely untouched.
 *
 * Nothing is deleted: provider definitions, model definitions, and
 * credentials are all preserved. This only affects which models are *shown*.
 *
 * Configuration
 * -------------
 * There is no separate config file. The allowlist is generated 100% from
 * ~/.pi/agent/models.json (re-read automatically by mtime). Add or remove
 * models via your model wizard and the next query reflects the change —
 * no extension edits, no restarts.
 *
 * Inspired by @zigai/pi-model-filter (same monkey-patch idea) and the
 * extension-layer model replacement pattern from opencode-go.ts.
 */
import { getAgentDir, ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const MODELS_PATH = join(getAgentDir(), "models.json");

/** provider → the model ids explicitly configured in models.json */
let providerAllowlist: Map<string, Set<string>> = new Map();
let modelsMtimeMs = -1;

function loadAllowlist(): Map<string, Set<string>> {
  try {
    const st = statSync(MODELS_PATH);
    if (st.mtimeMs === modelsMtimeMs) return providerAllowlist;
    const parsed = JSON.parse(readFileSync(MODELS_PATH, "utf8"));
    const map = new Map<string, Set<string>>();
    for (const [providerId, cfg] of Object.entries(parsed.providers ?? {})) {
      const models = (cfg as { models?: { id: string }[] })?.models;
      if (Array.isArray(models) && models.length > 0) {
        map.set(providerId, new Set(models.map((m) => m.id)));
      }
    }
    providerAllowlist = map;
    modelsMtimeMs = st.mtimeMs;
    return map;
  } catch {
    // If models.json is unreadable, fall back to the last known list
    // rather than hiding everything unexpectedly.
    return providerAllowlist;
  }
}

/** Keep a model only when its provider has an allowlist and the id is in it. */
function isVisibleModel(model: { provider: string; id: string }): boolean {
  const allow = loadAllowlist().get(model.provider);
  if (allow === undefined) return true; // provider not restricted → leave untouched
  return allow.has(model.id);
}

function filterModels<T extends { provider: string; id: string }>(models: T[]): T[] {
  return models.filter(isVisibleModel);
}

const ORIG = "__piModelsRespectOrig";

/**
 * Wrap a prototype method so its result is filtered.
 * Handles both synchronous arrays and Promises resolving to arrays.
 * Idempotent: a method already wrapped by this extension is skipped.
 */
function patchInstanceMethod(proto: any, method: string) {
  if (typeof proto[method] !== "function") return;
  if (proto[ORIG + method]) return;
  const orig = proto[method];
  proto[ORIG + method] = orig;
  proto[method] = function (this: any, ...args: unknown[]) {
    const result = orig.apply(this, args);
    if (result && typeof result.then === "function") {
      return result.then((res: unknown) => (Array.isArray(res) ? filterModels(res) : res));
    }
    return Array.isArray(result) ? filterModels(result) : result;
  };
}

/**
 * Wrap ModelRegistry.find: it returns a single model object, so check
 * visibility directly on the returned model.
 */
function patchFind(proto: any) {
  if (typeof proto.find !== "function") return;
  if (proto[ORIG + "find"]) return;
  const orig = proto.find;
  proto[ORIG + "find"] = orig;
  proto.find = function (this: any, provider: string, modelId: string) {
    const model = orig.call(this, provider, modelId);
    if (model === undefined) return undefined;
    return isVisibleModel(model) ? model : undefined;
  };
}

export default function piModelsRespect(_pi: any) {
  // ModelRuntime — used by pi-web /api/models and agent sessions
  patchInstanceMethod(ModelRuntime.prototype as any, "getModels");
  patchInstanceMethod(ModelRuntime.prototype as any, "getAvailable");
  patchInstanceMethod(ModelRuntime.prototype as any, "getAvailableSnapshot");
  // ModelRegistry — used by the pi TUI /model and model cycling
  patchInstanceMethod(ModelRegistry.prototype as any, "getAll");
  patchInstanceMethod(ModelRegistry.prototype as any, "getAvailable");
  patchFind(ModelRegistry.prototype as any);
}
