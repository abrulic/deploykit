import { describe, expect, it } from "vitest";
import type { AppConfig, DeploykitConfig, Framework } from "../config.js";
import { sampleConfig } from "../testing/fixtures.js";
import { generateDockerfile } from "./dockerfile.js";

const appWith = (framework: Framework): AppConfig => ({
  root: "apps/app",
  packageName: "@acme/app",
  framework,
  port: 3000,
  internalDeps: [],
  watchPaths: [],
  environments: {},
  secrets: [],
});

const gen = (framework: Framework, config: DeploykitConfig = sampleConfig) =>
  generateDockerfile({ name: "app", app: appWith(framework), config });

describe("generateDockerfile", () => {
  it("prunes the workspace by package name", () => {
    expect(gen("next")).toContain("turbo prune @acme/app --docker");
  });

  it("uses the detected package manager commands", () => {
    expect(gen("next")).toContain("pnpm install --frozen-lockfile");
    const npmConfig: DeploykitConfig = {
      ...sampleConfig,
      packageManager: "npm",
    };
    expect(gen("next", npmConfig)).toContain("npx --yes turbo prune");
    // Frozen install from the lockfile — `npm install` may rewrite it.
    expect(gen("next", npmConfig)).toContain(
      "RUN --mount=type=cache,id=npm,target=/root/.npm npm ci",
    );
  });

  it("mounts a per-manager BuildKit cache on the install layer", () => {
    // The `# syntax` directive that enables the mount is always emitted.
    expect(gen("next")).toContain("# syntax=docker/dockerfile:1");
    expect(gen("next")).toContain(
      "RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm install --frozen-lockfile",
    );
    const yarn = gen("next", { ...sampleConfig, packageManager: "yarn" });
    // yarn defaults its cache elsewhere, so the target is pinned with a flag.
    expect(yarn).toContain(
      "RUN --mount=type=cache,id=yarn,target=/root/.yarn-cache yarn install --frozen-lockfile --cache-folder /root/.yarn-cache",
    );
  });

  it("prunes devDependencies for a generic server app to slim the runtime image", () => {
    // The server runner copies the whole built workspace, so drop the toolchain.
    expect(gen("node-server")).toContain("RUN pnpm prune --prod");
    // Next (standalone) and static (built files only) don't copy node_modules.
    expect(gen("next")).not.toContain("prune --prod");
    expect(gen("astro")).not.toContain("prune --prod");
    // npm prunes too; yarn/bun have no safe in-place prune, so they're unchanged.
    expect(
      gen("node-server", { ...sampleConfig, packageManager: "npm" }),
    ).toContain("RUN npm prune --omit=dev");
    const bun = gen("node-server", { ...sampleConfig, packageManager: "bun" });
    expect(bun).not.toContain("prune --prod");
    expect(bun).not.toContain("prune --omit");
  });

  it("installs bun in the base stage (corepack doesn't provide it)", () => {
    const bunConfig: DeploykitConfig = {
      ...sampleConfig,
      packageManager: "bun",
    };
    const out = gen("next", bunConfig);
    expect(out).toContain("RUN npm install -g bun");
    expect(out).toContain(
      "RUN --mount=type=cache,id=bun,target=/root/.bun/install/cache bun install",
    );
    // bun must be installed before the workspace install runs.
    expect(out.indexOf("npm install -g bun")).toBeLessThan(
      out.indexOf("bun install"),
    );
  });

  it("does not install bun for other package managers", () => {
    expect(gen("next")).not.toContain("npm install -g bun");
  });

  it("emits a Next standalone runner", () => {
    const out = gen("next");
    expect(out).toContain(".next/standalone");
    expect(out).toContain('CMD ["node", "apps/app/server.js"]');
  });

  it("emits a server runner that runs the start script", () => {
    const out = gen("node-server");
    // The runner has no project package manager; npm (always present) runs the
    // app's own `start` script.
    expect(out).toContain('CMD ["npm","start"]');
  });

  it("emits a static server runner for astro/vite", () => {
    expect(gen("astro")).toContain("serve");
    expect(gen("vite")).toContain('"-s"'); // SPA fallback
  });

  it("honors the configured node version", () => {
    const config: DeploykitConfig = { ...sampleConfig, nodeVersion: "22" };
    expect(gen("next", config)).toContain("FROM node:22-slim AS base");
  });

  it("prefixes install env and injects prisma generate before build", () => {
    const app: AppConfig = {
      ...appWith("node-server"),
      prisma: [
        {
          packageName: "@acme/db",
          root: "packages/db",
          schema: "prisma/schema.prisma",
          hasConfig: false,
        },
      ],
    };
    const config: DeploykitConfig = {
      ...sampleConfig,
      installEnv: { LEFTHOOK: "0" },
    };
    const out = generateDockerfile({ name: "app", app, config });
    // Lefthook's `prepare` hook can't be neutralized by LEFTHOOK=0 (it shells
    // out to git first), so lifecycle scripts are skipped on the install.
    expect(out).toContain(
      "RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm install --frozen-lockfile --ignore-scripts",
    );
    // No prisma.config → the --schema flag is present.
    expect(out).toContain(
      'RUN cd packages/db && DATABASE_URL="postgresql://build:build@localhost:5432/build" pnpm exec prisma generate --schema ./prisma/schema.prisma',
    );
    // prisma generate must land before the build step.
    expect(out.indexOf("prisma generate")).toBeLessThan(
      out.indexOf("turbo run build"),
    );
  });

  it("runs generic buildSteps (any codegen, not just Prisma) before the build", () => {
    const app: AppConfig = {
      ...appWith("node-server"),
      buildSteps: [
        { run: "pnpm exec drizzle-kit generate", workdir: "packages/db" },
        { run: "pnpm codegen" },
      ],
    };
    const out = generateDockerfile({ name: "app", app, config: sampleConfig });
    expect(out).toContain(
      "RUN cd packages/db && pnpm exec drizzle-kit generate",
    );
    // No workdir → a bare RUN at the build root.
    expect(out).toContain("RUN pnpm codegen");
    expect(out.indexOf("drizzle-kit generate")).toBeLessThan(
      out.indexOf("turbo run build"),
    );
  });

  it("renders detected Prisma and user buildSteps through one path, prisma first", () => {
    const app: AppConfig = {
      ...appWith("node-server"),
      prisma: [
        {
          packageName: "@acme/db",
          root: "packages/db",
          schema: "prisma/schema.prisma",
          hasConfig: true,
        },
      ],
      buildSteps: [{ run: "pnpm codegen" }],
    };
    const out = generateDockerfile({ name: "app", app, config: sampleConfig });
    expect(out.indexOf("prisma generate")).toBeLessThan(
      out.indexOf("pnpm codegen"),
    );
  });

  it("keeps husky surgical: env prefix, dependency scripts still run", () => {
    const config: DeploykitConfig = {
      ...sampleConfig,
      installEnv: { HUSKY: "0" },
    };
    const out = generateDockerfile({
      name: "app",
      app: appWith("node-server"),
      config,
    });
    expect(out).toContain(
      "RUN --mount=type=cache,id=pnpm,target=/pnpm/store HUSKY=0 pnpm install --frozen-lockfile",
    );
    expect(out).not.toContain("--ignore-scripts");
  });

  it("declares build-time vars as ARG/ENV before the build step", () => {
    const app: AppConfig = {
      ...appWith("vite"),
      serve: "static",
      buildEnv: ["VITE_API_URL", "VITE_SENTRY_DSN"],
    };
    const out = generateDockerfile({ name: "app", app, config: sampleConfig });
    expect(out).toContain("ARG VITE_API_URL\nENV VITE_API_URL=$VITE_API_URL");
    expect(out).toContain("ARG VITE_SENTRY_DSN");
    // Declared before the build runs, so the bundle sees the values.
    expect(out.indexOf("ARG VITE_API_URL")).toBeLessThan(
      out.indexOf("turbo run build"),
    );
  });

  it("honors an explicit startCommand for a server app", () => {
    const app: AppConfig = {
      ...appWith("react-router"),
      serve: "server",
      startCommand: ["node", "./build/server/index.js"],
    };
    const out = generateDockerfile({ name: "app", app, config: sampleConfig });
    expect(out).toContain('CMD ["node","./build/server/index.js"]');
  });
});
