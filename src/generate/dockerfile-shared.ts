import type {
  AppConfig,
  BuildStep,
  DeploykitConfig,
  PackageManager,
  ServeModel,
} from "../config.js";

export interface PmCommands {
  /** Run a locally-installed binary: pnpm | npx | yarn | bunx. */
  run: string;
  /** Run a package's own binary, resolving node_modules/.bin (`pnpm exec`, `npx`). */
  exec: string;
  /** Fetch and run a binary without a prior install (e.g. `turbo prune`). */
  dlx: string;
  /** Frozen install from the lockfile. */
  install: string;
  /**
   * BuildKit cache mount for the install layer — the manager's package
   * store/cache dir, persisted across builds so re-installs skip re-downloading.
   * `id` namespaces the cache; `dir` is the mount target. `flag`, when set, pins
   * the manager's cache to `dir` (yarn/bun default it elsewhere); pnpm's store
   * already lands in `/pnpm` (PNPM_HOME) and npm caches in `/root/.npm`, so they
   * need none. The `# syntax` directive enables the mount; without BuildKit it's
   * ignored, not an error.
   */
  cacheId: string;
  cacheDir: string;
  cacheFlag?: string;
  /**
   * Command that drops devDependencies from the existing install *in place* —
   * used to slim a generic server app's runtime image before it copies the built
   * workspace. It must prune, not reinstall: a reinstall would wipe build-time
   * artifacts already in node_modules (the generated Prisma client). `undefined`
   * for managers without such a command (yarn/bun), so their output is unchanged.
   */
  prodPrune?: string;
}

export const PM: Record<PackageManager, PmCommands> = {
  pnpm: {
    run: "pnpm",
    exec: "pnpm exec",
    dlx: "pnpm dlx",
    install: "pnpm install --frozen-lockfile",
    cacheId: "pnpm",
    cacheDir: "/pnpm/store",
    prodPrune: "pnpm prune --prod",
  },
  npm: {
    run: "npx",
    exec: "npx",
    dlx: "npx --yes",
    install: "npm ci",
    cacheId: "npm",
    cacheDir: "/root/.npm",
    prodPrune: "npm prune --omit=dev",
  },
  yarn: {
    run: "yarn",
    exec: "yarn exec",
    dlx: "yarn dlx",
    install: "yarn install --frozen-lockfile",
    cacheId: "yarn",
    cacheDir: "/root/.yarn-cache",
    cacheFlag: "--cache-folder /root/.yarn-cache",
  },
  bun: {
    run: "bunx",
    exec: "bunx",
    dlx: "bunx",
    install: "bun install",
    cacheId: "bun",
    cacheDir: "/root/.bun/install/cache",
  },
};

/**
 * How the runner serves an app. Prefers the detected `serve` field; falls back
 * to the framework for configs generated before that field existed.
 */
export const serveModel = (
  app: Pick<AppConfig, "serve" | "framework">,
): ServeModel =>
  app.serve ??
  (app.framework === "next" ||
  app.framework === "remix" ||
  app.framework === "react-router" ||
  app.framework === "node-server"
    ? "server"
    : "static");

/**
 * The install command, adjusted to neutralize `prepare` git-hook installers
 * that would otherwise fail without `git` in the image.
 *
 * Husky honors `HUSKY=0` before touching git, so an env prefix suffices and
 * dependency install-scripts still run. Lefthook resolves the git repository
 * *before* honoring `LEFTHOOK=0`, so the env var can't stop `lefthook install`
 * from crashing on the missing binary — for it we skip lifecycle scripts on the
 * install instead (`--ignore-scripts`). Prisma generate and the build run as
 * their own steps, so nothing needed at build time depends on those scripts.
 */
const installLine = (pm: PmCommands, config: DeploykitConfig) => {
  const env = { ...config.installEnv };
  const ignoreScripts = "LEFTHOOK" in env;
  delete env.LEFTHOOK; // no-op at install time — dropped in favor of --ignore-scripts
  const prefix = Object.keys(env).length
    ? `${Object.entries(env)
        .map(([k, v]) => `${k}=${v}`)
        .join(" ")} `
    : "";
  const cacheFlag = pm.cacheFlag ? ` ${pm.cacheFlag}` : "";
  return `${prefix}${pm.install}${cacheFlag}${ignoreScripts ? " --ignore-scripts" : ""}`;
};

/**
 * The workspace install as a `RUN` with a BuildKit cache mount on the package
 * manager's store/cache, so re-installs reuse already-downloaded packages across
 * builds — the biggest build-speed lever in a monorepo. The mount needs BuildKit
 * (enabled by the Dockerfile's `# syntax` directive) and is ignored otherwise.
 */
export const installStep = ({
  pm,
  config,
}: {
  pm: PmCommands;
  config: DeploykitConfig;
}) =>
  `RUN --mount=type=cache,id=${pm.cacheId},target=${pm.cacheDir} ${installLine(pm, config)}`;

/**
 * After the build, drop devDependencies so a generic *server* runner doesn't
 * ship the toolchain (vite, typescript, …) in its runtime image — that runner
 * copies the whole built workspace, node_modules and all. Runs after the build
 * (and any `prisma generate`), and prunes rather than reinstalls, so the built
 * output and the generated Prisma client survive.
 *
 * Empty for the paths that don't copy node_modules — Next (standalone output)
 * and static apps (built files only) — and for yarn/bun, which lack a safe
 * in-place prune, so all of those stay byte-for-byte unchanged.
 */
export const prodPruneStep = ({
  app,
  pm,
}: {
  app: AppConfig;
  pm: PmCommands;
}) => {
  const generalServer =
    app.framework !== "next" && serveModel(app) === "server";
  if (!generalServer || !pm.prodPrune) return "";
  return `# Drop devDependencies so the runner ships prod deps only.\nRUN ${pm.prodPrune}\n`;
};

/**
 * ARG/ENV lines for the app's build-time vars (NEXT_PUBLIC_*, VITE_*, and all
 * vars of a static app). Declared in the build stage so `--build-arg` values
 * from CI are visible to the framework build and baked into the bundle —
 * setting them as Fly *runtime* secrets would be too late for these.
 */
export const buildEnvLines = (app: AppConfig): string => {
  const names = app.buildEnv ?? [];
  if (names.length === 0) return "";
  return `${names.map((n) => `ARG ${n}\nENV ${n}=$${n}`).join("\n")}\n`;
};

/** Render one build-stage step: `RUN cd <workdir> && <run>`, or `RUN <run>`. */
const renderBuildStep = (step: BuildStep) =>
  step.workdir ? `RUN cd ${step.workdir} && ${step.run}` : `RUN ${step.run}`;

/**
 * Build-stage codegen: commands run after install and before the framework
 * build. Detected Prisma targets and any user-declared `buildSteps` render
 * through the same path — Prisma is the auto-detected default, not a special
 * case in the Dockerfile, so a Drizzle/GraphQL/proto generator is a config edit,
 * not a code change here.
 *
 * The Prisma client isn't generated on install under pnpm 10 / Prisma 7 (and
 * workspace packages fail to build without it), so each target generates before
 * the build. A throwaway build-time DATABASE_URL is set because Prisma 7's
 * config/adapters may read it at load (generate never connects). Empty when
 * there's no codegen, so those apps stay byte-for-byte unchanged.
 */
export const preBuildSteps = ({
  app,
  pm,
}: {
  app: AppConfig;
  pm: PmCommands;
}) => {
  const url = "postgresql://build:build@localhost:5432/build";
  const prismaSteps: BuildStep[] = (app.prisma ?? []).map((t) => ({
    workdir: t.root,
    run: `DATABASE_URL="${url}" ${pm.exec} prisma generate${
      t.hasConfig ? "" : ` --schema ./${t.schema}`
    }`,
  }));
  const steps = [...prismaSteps, ...(app.buildSteps ?? [])];
  if (steps.length === 0) return "";
  return `${steps.map(renderBuildStep).join("\n")}\n`;
};

/**
 * The runner CMD for a server app. Prefers the detected start command; falls
 * back to `npm start`, which runs the app's own `start` script. The runner is a
 * bare node image without the project's package manager (pnpm/yarn/bun), so we
 * can't use `<pm> start` there — but `npm`/`npx` ship with every node image, and
 * `npm start` runs a `start` script with `node_modules/.bin` on PATH regardless
 * of which manager built the workspace.
 */
export const serverCmd = (app: AppConfig): string =>
  JSON.stringify(app.startCommand ?? ["npm", "start"]);

export const nodeImage = (config: DeploykitConfig) =>
  `node:${config.nodeVersion}-slim`;

/**
 * Shared base stage: node image + corepack for pnpm/yarn. Corepack does not
 * manage bun, so a bun workspace installs it explicitly (bun's npm package
 * ships the binary — no curl needed on the slim image).
 */
export const baseStage = (config: DeploykitConfig) => {
  const bun = config.packageManager === "bun" ? "\nRUN npm install -g bun" : "";
  return `FROM ${nodeImage(config)} AS base
ENV PNPM_HOME="/pnpm" PATH="/pnpm:$PATH"
RUN corepack enable || true${bun}`;
};

/** Shared runner-stage header: image, workdir, env, non-root user, port. */
export const runnerHeader = ({ node, port }: { node: string; port: number }) =>
  `# ── runner ───────────────────────────────────────────────────────────────────
FROM ${node} AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=${port}
RUN addgroup --system --gid 1001 nodejs \\
 && adduser --system --uid 1001 --ingroup nodejs appuser
EXPOSE ${port}`;

/** File header shared by both generators. */
export const fileHeader = ({ root, base }: { root: string; base: string }) =>
  `# syntax=docker/dockerfile:1
# Generated by deploykit — safe to edit and commit.
# Build context is the repo ROOT, e.g.:
#   flyctl deploy . --config ${root}/fly.toml --dockerfile ${root}/Dockerfile --app <app>

${base}`;
