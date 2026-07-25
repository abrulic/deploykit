import type { AppConfig } from "./config.js";
import { serveModel } from "./generate/dockerfile-shared.js";

/**
 * Workload-aware default runner memory. Two consumers share it so they can't
 * drift: `deploykit init` pre-fills its per-app memory prompt with this, and the
 * fly.toml generator falls back to it when `vm.memory` is unset (older or
 * hand-written configs). A static file server needs little; a Next SSR server
 * needs headroom (Next commonly OOMs at 512mb); other Node servers sit between.
 */
export function defaultMemory(app: Pick<AppConfig, "serve" | "framework">) {
  if (serveModel(app) === "static") return "256mb";
  return app.framework === "next" ? "1024mb" : "512mb";
}
