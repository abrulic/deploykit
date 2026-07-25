import { describe, expect, it } from "vitest";
import { sampleConfig, sampleWebApp } from "../testing/fixtures.js";
import { generateFlyToml } from "./flytoml.js";

describe("generateFlyToml", () => {
  const toml = generateFlyToml({
    name: "web",
    app: sampleWebApp,
    config: sampleConfig,
  });

  it("sets the base app name and region", () => {
    expect(toml).toContain('app = "web"');
    expect(toml).toContain('primary_region = "iad"');
  });

  it("sets the internal port from the app config", () => {
    expect(toml).toContain("internal_port = 3000");
  });

  it("declares a single app process and vm", () => {
    expect(toml).toContain('processes = ["app"]');
    expect(toml).toContain("[[vm]]");
  });

  it("adds an HTTP health check on / by default (gates Fly auto-rollback)", () => {
    expect(toml).toContain("[[http_service.checks]]");
    expect(toml).toContain('method = "GET"');
    expect(toml).toContain('path = "/"');
    expect(toml).toContain('grace_period = "30s"');
  });

  it("uses a configured healthCheckPath when set", () => {
    const custom = generateFlyToml({
      name: "api",
      app: { ...sampleWebApp, healthCheckPath: "/health" },
      config: sampleConfig,
    });
    expect(custom).toContain('path = "/health"');
    expect(custom).not.toContain('path = "/"');
  });

  it("emits no migration hook for an app without Prisma", () => {
    // sampleWebApp has no prisma target, so nothing DB-related is added.
    expect(toml).not.toContain("release_command");
    expect(toml).not.toContain("migrate deploy");
  });

  it("emits a COMMENTED, opt-in Prisma migration hook when detected", () => {
    const withPrisma = generateFlyToml({
      name: "web",
      app: {
        ...sampleWebApp,
        prisma: [
          {
            packageName: "@acme/db",
            root: "packages/db",
            schema: "prisma/schema.prisma",
            hasConfig: false,
          },
        ],
      },
      config: sampleConfig,
    });
    // The hook is present but entirely commented out — deploykit never runs it.
    expect(withPrisma).toContain("# [deploy]");
    expect(withPrisma).toContain(
      '#   release_command = "(cd packages/db && npx prisma migrate deploy --schema ./prisma/schema.prisma)"',
    );
    for (const line of withPrisma.split("\n")) {
      expect(line).not.toMatch(/^\s*release_command/); // never uncommented
      expect(line).not.toMatch(/^\s*\[deploy\]/);
    }
  });

  it("omits --schema in the hook when the package has a prisma config", () => {
    const withCfg = generateFlyToml({
      name: "web",
      app: {
        ...sampleWebApp,
        prisma: [
          {
            packageName: "@acme/db",
            root: "packages/db",
            schema: "prisma/schema.prisma",
            hasConfig: true,
          },
        ],
      },
      config: sampleConfig,
    });
    expect(withCfg).toContain("migrate deploy)");
    expect(withCfg).not.toContain("--schema");
  });

  it("sizes the VM by workload: Next SSR gets more memory than a static app", () => {
    // sampleWebApp is Next (server) → 1024mb, since Next commonly OOMs at 512.
    expect(toml).toContain('size = "shared-cpu-1x"');
    expect(toml).toContain('memory = "1024mb"');

    const staticApp = generateFlyToml({
      name: "site",
      app: { ...sampleWebApp, framework: "astro", serve: "static" },
      config: sampleConfig,
    });
    expect(staticApp).toContain('memory = "256mb"');

    const nodeServer = generateFlyToml({
      name: "api",
      app: { ...sampleWebApp, framework: "node-server" },
      config: sampleConfig,
    });
    expect(nodeServer).toContain('memory = "512mb"');
  });

  it("emits a workload-aware http_service.concurrency block", () => {
    // A server caps by requests; a static app by connections.
    expect(toml).toContain("[http_service.concurrency]");
    expect(toml).toContain('type = "requests"');
    expect(toml).toContain("soft_limit = 200");
    expect(toml).toContain("hard_limit = 250");

    const staticApp = generateFlyToml({
      name: "site",
      app: { ...sampleWebApp, framework: "astro", serve: "static" },
      config: sampleConfig,
    });
    expect(staticApp).toContain('type = "connections"');
    expect(staticApp).toContain("soft_limit = 400");
    expect(staticApp).toContain("hard_limit = 500");
  });

  it("lets the config override VM size and concurrency", () => {
    const custom = generateFlyToml({
      name: "web",
      app: {
        ...sampleWebApp,
        vm: { size: "performance-2x", memory: "4096mb" },
        concurrency: { type: "connections", softLimit: 1000, hardLimit: 1200 },
      },
      config: sampleConfig,
    });
    expect(custom).toContain('size = "performance-2x"');
    expect(custom).toContain('memory = "4096mb"');
    expect(custom).not.toContain('memory = "1024mb"');
    expect(custom).toContain('type = "connections"');
    expect(custom).toContain("soft_limit = 1000");
    expect(custom).toContain("hard_limit = 1200");
  });
});
