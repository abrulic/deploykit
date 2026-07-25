import { basename, join } from "node:path";
import * as p from "@clack/prompts";
import {
  cloudflareTokenSetupUrl,
  listCloudflareZones,
  verifyToken,
} from "./cloudflare.js";
import {
  type AppConfig,
  type AppEnvironment,
  type CloudflareConfig,
  type DeploykitConfig,
  type EnvironmentKind,
  extraRegions,
  type ProviderConfig,
} from "./config.js";
import type { DetectedApp, Detection } from "./detect.js";
import { listFlyOrgs } from "./fly.js";
import { readCredential, saveCredential } from "./secrets-file.js";
import { readJson } from "./util/fsx.js";
import { link, pc } from "./util/log.js";
import { defaultMemory } from "./vm.js";

/** Custom hostnames keyed by app name → environment. */
type HostMap = Record<string, Partial<Record<EnvironmentKind, string>>>;

export interface InitOptions {
  yes: boolean;
  org?: string;
  region?: string;
  /**
   * Full desired Fly region set from `--region a,b,c` (first is the primary).
   * Extra regions beyond the primary become `provider.regions`. Unset or a
   * single region → single-region (byte-identical output).
   */
  regions?: string[];
  /** Environments to configure (skips the prompt). Defaults to all in --yes mode. */
  envs?: EnvironmentKind[];
  dryRun: boolean;
  provision: boolean;
  /** Deploy the staging app(s) to Fly at the end of the run. */
  deploy: boolean;
  pr: boolean;
  /** Overwrite files that already exist instead of skipping them. */
  force: boolean;
  cwd: string;
  /** `rollback` only: which app to roll back (defaults to the sole app). */
  app?: string;
  /** `rollback` only: which environment to roll back (staging/production). */
  env?: EnvironmentKind;
  /** `rollback` only: target release version, for non-interactive rollback. */
  to?: string;
}

const COMMON_REGIONS = [
  { value: "iad", label: "iad — Ashburn, Virginia (US)" },
  { value: "sjc", label: "sjc — San Jose, California (US)" },
  { value: "ord", label: "ord — Chicago, Illinois (US)" },
  { value: "lhr", label: "lhr — London (UK)" },
  { value: "fra", label: "fra — Frankfurt (DE)" },
  { value: "ams", label: "ams — Amsterdam (NL)" },
  { value: "syd", label: "syd — Sydney (AU)" },
  { value: "nrt", label: "nrt — Tokyo (JP)" },
];

const ENV_OPTIONS: { value: EnvironmentKind; label: string; hint: string }[] = [
  {
    value: "preview",
    label: "PR previews",
    hint: "one app per pull request, auto torn down",
  },
  { value: "staging", label: "Staging", hint: "deploys on merge to main" },
  { value: "production", label: "Production", hint: "manual approval gate" },
];

const ALL_ENVS: EnvironmentKind[] = ["preview", "staging", "production"];

/**
 * Phase 2 — turn a Detection into a finished config. Interactive by default;
 * with `--yes` it accepts detected defaults and reads org/region from flags.
 * Returns null if the user cancels.
 */
export async function buildConfig({
  detection,
  opts,
  flyReady = false,
}: {
  detection: Detection;
  opts: InitOptions;
  /** Whether flyctl is authenticated — enables the org picker. */
  flyReady?: boolean;
}) {
  const deployable = detection.apps.filter((a) => a.deployable);

  if (opts.yes) return buildFromDefaults({ detection, deployable, opts });

  const chosenApps = await pickApps(deployable);
  if (!chosenApps) return cancel();

  const memory = await pickMemory(chosenApps);
  if (!memory) return cancel();

  // --envs picks the environments up front; otherwise ask.
  const envs = opts.envs ?? (await pickEnvironments());
  if (!envs) return cancel();

  const provider = await pickProvider(opts, flyReady);
  if (!provider) return cancel();

  const namePrefix = await pickNamePrefix(opts.cwd);
  if (namePrefix === null) return cancel();

  const cf = await pickCloudflare({ apps: chosenApps, envs, cwd: opts.cwd });
  if (!cf) return cancel();

  noteSecrets(chosenApps);

  return assemble({
    detection,
    apps: chosenApps,
    envs,
    provider,
    namePrefix,
    cloudflare: cf.cloudflare,
    hostnames: cf.hostnames,
    memory,
  });
}

function buildFromDefaults({
  detection,
  deployable,
  opts,
}: {
  detection: Detection;
  deployable: DetectedApp[];
  opts: InitOptions;
}) {
  const org = opts.org ?? process.env.FLY_ORG;
  if (!org) {
    p.log.error(
      "Non-interactive mode needs a Fly org: pass --org <slug> or set FLY_ORG.",
    );
    return null;
  }
  return assemble({
    detection,
    apps: deployable,
    envs: opts.envs ?? ALL_ENVS,
    provider: { org, region: opts.region ?? "iad", regions: opts.regions },
    namePrefix: defaultNamePrefix(opts.cwd),
  });
}

/**
 * Sanitize a candidate into a valid Fly app-name fragment: lowercase
 * alphanumerics and hyphens (scopes stripped), capped so the full generated
 * name ("<prefix>-<app>-staging") stays well under Fly's length limit.
 */
export function sanitizeFlyName(raw: string): string {
  const lastSegment = raw.toLowerCase().split("/").at(-1) ?? "";
  return lastSegment
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 30)
    .replace(/-$/, "");
}

/**
 * Default Fly app-name prefix: the root package.json name (scope stripped),
 * falling back to the repo directory name. Fly app names are globally unique
 * across all Fly users, so bare names like "web-staging" are almost always
 * taken — a project-specific prefix keeps them claimable.
 */
export function defaultNamePrefix(cwd: string): string {
  const rootName = readJson<{ name?: string }>(join(cwd, "package.json"))?.name;
  return sanitizeFlyName(rootName || basename(cwd));
}

/** Ask for the Fly app-name prefix (blank to opt out). Null on cancel. */
async function pickNamePrefix(cwd: string): Promise<string | null> {
  const suggestion = defaultNamePrefix(cwd);
  const input = await p.text({
    message: `Fly app name prefix ${pc.dim(
      '(Fly names are global — a unique prefix avoids "name taken"; blank for none)',
    )}`,
    initialValue: suggestion,
    placeholder: suggestion,
    validate: (v) => {
      const t = v.trim();
      if (!t) return undefined; // blank = no prefix, at the user's own risk
      return /^[a-z0-9][a-z0-9-]*$/.test(t)
        ? undefined
        : "Lowercase letters, digits and hyphens only (must start with a letter or digit)";
    },
  });
  if (p.isCancel(input)) return null;
  return input.trim();
}

async function pickApps(deployable: DetectedApp[]) {
  const choice = await p.multiselect({
    message: "Which apps should deploykit deploy?",
    options: deployable.map((a) => ({
      value: a.name,
      label: `${a.name} ${pc.dim(`(${a.framework} · ${a.serve}, port ${a.port})`)}`,
      hint: a.root,
    })),
    initialValues: deployable.map((a) => a.name),
    required: true,
  });
  if (p.isCancel(choice)) return null;
  return deployable.filter((a) => choice.includes(a.name));
}

/**
 * Fly VM memory per app, pre-filled with the workload-aware suggestion — hit
 * Enter to accept it, or type another value (e.g. "2gb"). Memory maps directly
 * to cost and to whether an app OOMs, so it's an explicit choice rather than a
 * silent default; the CPU stays shared-cpu-1x. Returns a name→memory map, or
 * null on cancel. (`--yes` skips this and takes the suggestion for every app.)
 */
async function pickMemory(
  apps: DetectedApp[],
): Promise<Record<string, string> | null> {
  const memory: Record<string, string> = {};
  for (const app of apps) {
    const suggestion = defaultMemory(app);
    const input = await p.text({
      message: `Memory for ${pc.bold(app.name)} ${pc.dim(`(${app.framework} · ${app.serve})`)}`,
      initialValue: suggestion,
      placeholder: suggestion,
      validate: (v) =>
        /^\d+(mb|gb)$/i.test(v.trim())
          ? undefined
          : 'A Fly memory size like "512mb", "1024mb" or "2gb".',
    });
    if (p.isCancel(input)) return null;
    memory[app.name] = input.trim().toLowerCase();
  }
  return memory;
}

async function pickEnvironments() {
  // No pre-selection: the chosen set is exactly what the user checks, so
  // highlighting "Staging" and hitting enter yields staging only.
  const choice = await p.multiselect({
    message: "Which environments? (space to toggle, enter to confirm)",
    options: ENV_OPTIONS,
    required: true,
  });
  if (p.isCancel(choice)) return null;
  // clack widens the result when there's no initialValues to infer from, so
  // narrow it back to the known kinds by filtering the canonical list.
  return ALL_ENVS.filter((kind) => choice.includes(kind));
}

const MANUAL_ORG = "__manual__";

async function pickProvider(opts: InitOptions, flyReady: boolean) {
  const org = await pickOrg(opts, flyReady);
  if (org === null) return null;

  const region = await p.select({
    message: "Default Fly region",
    options: COMMON_REGIONS,
    initialValue: opts.region ?? "iad",
  });
  if (p.isCancel(region)) return null;

  // Extra regions aren't prompted (keeps the flow unchanged); they come from
  // `--region a,b,c` or hand-editing deploykit.config.ts.
  return { org, region, regions: opts.regions };
}

/**
 * Pick a Fly org. When flyctl is authenticated we list the orgs on the account
 * so the user can select instead of remembering slugs; otherwise (or if the
 * user picks "enter manually") we fall back to a free-text slug.
 */
async function pickOrg(
  opts: InitOptions,
  flyReady: boolean,
): Promise<string | null> {
  const orgs = flyReady ? await listFlyOrgs(opts.cwd) : null;
  if (!orgs) return typeOrg(opts);

  const sel = await p.select({
    message: "Fly organization",
    options: [
      ...orgs.map((o) => ({
        value: o.slug,
        label:
          o.name && o.name !== o.slug
            ? `${o.slug} ${pc.dim(`— ${o.name}`)}`
            : o.slug,
      })),
      { value: MANUAL_ORG, label: pc.dim("Enter a slug manually…") },
    ],
    initialValue:
      opts.org && orgs.some((o) => o.slug === opts.org)
        ? opts.org
        : orgs[0]?.slug,
  });
  if (p.isCancel(sel)) return null;
  return sel === MANUAL_ORG ? typeOrg(opts) : sel;
}

async function typeOrg(opts: InitOptions): Promise<string | null> {
  const org = await p.text({
    message: "Fly organization slug",
    placeholder: opts.org ?? "personal",
    initialValue: opts.org ?? "",
    validate: (v) => (v.trim() ? undefined : "Required"),
  });
  return p.isCancel(org) ? null : org.trim();
}

const MANUAL_ZONE = "__manual_zone__";

/**
 * Ask whether to wire custom domains through Cloudflare, and if so resolve a
 * token, pick the zone, and collect a hostname per staging/production
 * environment. Returns `{ hostnames }` with no `cloudflare` when the user
 * declines, or null on cancel.
 */
async function pickCloudflare({
  apps,
  envs,
  cwd,
}: {
  apps: DetectedApp[];
  envs: EnvironmentKind[];
  cwd: string;
}): Promise<{ cloudflare?: CloudflareConfig; hostnames: HostMap } | null> {
  // Only staging/production get custom domains — previews stay on *.fly.dev.
  const domainKinds = (["staging", "production"] as const).filter((k) =>
    envs.includes(k),
  );
  if (domainKinds.length === 0) return { hostnames: {} };

  const enable = await p.confirm({
    message: "Wire up custom domains through Cloudflare?",
    initialValue: false,
  });
  if (p.isCancel(enable)) return null;
  if (!enable) return { hostnames: {} };

  const token = await resolveCloudflareToken(cwd);
  if (token === null) return null; // cancelled
  if (!token) {
    p.log.warn(
      "No Cloudflare token — recording the domains in the config; provisioning is skipped until CLOUDFLARE_API_TOKEN is set.",
    );
  }

  const zone = await pickZone(token);
  if (zone === null) return null;

  const hostnames: HostMap = {};
  for (const app of apps) {
    for (const kind of domainKinds) {
      const suggestion = kind === "production" ? zone : `${kind}.${zone}`;
      const host = await p.text({
        message: `${pc.bold(app.name)} · ${kind} hostname ${pc.dim("(blank to skip)")}`,
        placeholder: suggestion,
        initialValue: suggestion,
      });
      if (p.isCancel(host)) return null;
      const h = host.trim();
      if (h) (hostnames[app.name] ??= {})[kind] = h;
    }
  }

  const cloudflare: CloudflareConfig = {
    zone,
    proxied: true,
    ssl: "strict",
    alwaysUseHttps: true,
    minTlsVersion: "1.2",
    security: true,
    cache: true,
  };

  // Close the section with a recap so scrolling back shows the choices at a glance.
  const mapped = Object.entries(hostnames).flatMap(([app, m]) =>
    Object.entries(m).map(([kind, host]) => `${app} ${pc.dim(kind)} ${host}`),
  );
  if (mapped.length) {
    p.log.success(
      pc.green(
        `Cloudflare ready · zone ${pc.bold(zone)} · ${mapped.length} domain${mapped.length === 1 ? "" : "s"}`,
      ),
    );
    p.log.message(mapped.join("\n"));
  } else {
    p.log.info(
      `Cloudflare zone ${pc.bold(zone)} recorded — no custom hostnames entered.`,
    );
  }
  return { cloudflare, hostnames };
}

/**
 * Resolve a Cloudflare API token: env var → saved credentials file → masked
 * prompt (offering to save it for next time). Returns the token, "" when the
 * user opts to skip provisioning, or null on cancel. When found via file or
 * prompt it's exported to the process so the provisioning step picks it up.
 */
async function resolveCloudflareToken(cwd: string): Promise<string | null> {
  const fromEnv = process.env.CLOUDFLARE_API_TOKEN?.trim();
  if (fromEnv) return fromEnv;

  const fromFile = readCredential(cwd, "CLOUDFLARE_API_TOKEN");
  if (fromFile) {
    process.env.CLOUDFLARE_API_TOKEN = fromFile;
    p.log.info("Using the Cloudflare token saved in .deploykit/credentials.");
    return fromFile;
  }

  // No token yet — point the user at a pre-scoped creation link so they don't
  // have to guess which permissions to tick.
  p.note(
    [
      "A Cloudflare API token lets deploykit set up DNS for your zone.",
      "The link below opens Cloudflare with permissions pre-filled — just",
      `pick your domain under ${pc.bold('"Zone Resources"')} and create it.`,
    ].join("\n"),
    "Cloudflare",
  );
  // Rendered outside the note: an OSC 8 hyperlink's hidden URL bytes would
  // otherwise blow out clack's box-width calculation.
  p.log.message(
    `${pc.cyan("→")} ${pc.cyan(link("Create a pre-scoped Cloudflare token", cloudflareTokenSetupUrl()))}`,
  );

  // Up to three tries so a mistyped/expired paste is caught here, not mid-provision.
  for (let attempt = 0; attempt < 3; attempt++) {
    const pasted = await p.password({
      message:
        "Paste your Cloudflare API token (blank to skip provisioning now)",
    });
    if (p.isCancel(pasted)) return null;
    const token = pasted.trim();
    if (!token) return "";

    const s = p.spinner();
    s.start("Verifying token with Cloudflare");
    const check = await verifyToken({ token });
    s.stop(
      check.ok
        ? pc.green("Cloudflare token verified")
        : pc.yellow("Cloudflare token check failed"),
    );
    if (!check.ok) {
      p.log.warn(
        `Cloudflare rejected the token (${check.detail ?? "invalid or inactive"}). Check it was copied whole, then try again.`,
      );
      continue;
    }

    process.env.CLOUDFLARE_API_TOKEN = token;
    const save = await p.confirm({
      message:
        "Save this token to .deploykit/credentials (gitignored) for next time?",
      initialValue: true,
    });
    if (!p.isCancel(save) && save) {
      const res = saveCredential(cwd, "CLOUDFLARE_API_TOKEN", token);
      p.log.success(pc.green(`Saved token → ${res.path}`));
      if (!res.gitignored)
        p.log.warn(
          `Add ${res.path} to .gitignore — couldn't do it automatically.`,
        );
    }
    return token;
  }

  p.log.warn(
    "Couldn't verify a Cloudflare token after a few tries — skipping the custom-domain step.",
  );
  return "";
}

/**
 * Pick the Cloudflare zone. With a token we list the account's zones for a
 * select (mirrors the Fly org picker); otherwise fall back to typing.
 */
async function pickZone(token: string): Promise<string | null> {
  const zones = token ? await listCloudflareZones({ token }) : null;
  if (!zones || zones.length === 0) return typeZone();

  const sel = await p.select({
    message: "Cloudflare zone (root domain)",
    options: [
      ...zones.map((z) => ({ value: z.name, label: z.name })),
      { value: MANUAL_ZONE, label: pc.dim("Enter a domain manually…") },
    ],
    initialValue: zones[0]?.name,
  });
  if (p.isCancel(sel)) return null;
  return sel === MANUAL_ZONE ? typeZone() : sel;
}

async function typeZone(): Promise<string | null> {
  const zoneInput = await p.text({
    message: "Cloudflare zone (root domain)",
    placeholder: "example.com",
    validate: (v) => (v.trim() ? undefined : "Required"),
  });
  return p.isCancel(zoneInput) ? null : zoneInput.trim();
}

/** Surface detected env var names so the user knows what they'll need to set. */
function noteSecrets(apps: DetectedApp[]) {
  const withVars = apps.filter((a) => a.secrets.length || a.buildEnv.length);
  if (!withVars.length) return;
  p.note(
    withVars
      .map((a) => {
        const parts = [];
        if (a.secrets.length) parts.push(a.secrets.join(", "));
        if (a.buildEnv.length)
          parts.push(`${pc.dim("build-time:")} ${a.buildEnv.join(", ")}`);
        return `${pc.bold(a.name)}: ${parts.join(" · ")}`;
      })
      .join("\n"),
    "Detected env vars (names only — set these as GitHub secrets)",
  );
}

function assemble({
  detection,
  apps,
  envs,
  provider,
  namePrefix = "",
  cloudflare,
  hostnames,
  memory,
}: {
  detection: Detection;
  apps: DetectedApp[];
  envs: EnvironmentKind[];
  provider: { org: string; region: string; regions?: string[] };
  /** Prefix for every Fly app name; "" → no prefix. */
  namePrefix?: string;
  cloudflare?: CloudflareConfig;
  hostnames?: HostMap;
  /** Chosen VM memory per app name; unset entries take the workload default. */
  memory?: Record<string, string>;
}) {
  const appMap: Record<string, AppConfig> = {};
  for (const a of apps)
    appMap[a.name] = appConfigFor({
      app: a,
      envs,
      namePrefix,
      hosts: hostnames?.[a.name],
      memory: memory?.[a.name],
    });

  const providerConfig: ProviderConfig = {
    type: "fly",
    org: provider.org,
    region: provider.region,
  };
  // Only record regions when there's a real extra beyond the primary, so a
  // single-region config stays byte-identical to before this field existed.
  if (extraRegions({ ...providerConfig, regions: provider.regions }).length)
    providerConfig.regions = provider.regions;

  const config: DeploykitConfig = {
    tool: detection.tool,
    packageManager: detection.packageManager,
    nodeVersion: detection.nodeVersion,
    provider: providerConfig,
    apps: appMap,
  };
  if (namePrefix) config.namePrefix = namePrefix;
  if (cloudflare) config.cloudflare = cloudflare;
  if (detection.installEnv) config.installEnv = detection.installEnv;
  if (detection.nxIntegrated !== undefined)
    config.nxIntegrated = detection.nxIntegrated;
  return config;
}

function appConfigFor({
  app,
  envs,
  namePrefix,
  hosts,
  memory,
}: {
  app: DetectedApp;
  envs: EnvironmentKind[];
  namePrefix: string;
  hosts?: Partial<Record<EnvironmentKind, string>>;
  /** Chosen VM memory; unset → the workload-aware default. */
  memory?: string;
}) {
  // Base of every Fly app name for this app, e.g. "acme-shop-web".
  const base = namePrefix ? `${namePrefix}-${app.name}` : app.name;
  const environments: Partial<Record<EnvironmentKind, AppEnvironment>> = {};
  if (envs.includes("preview"))
    environments.preview = { name: `${base}-pr-{pr}`, trigger: "pr" };
  if (envs.includes("staging"))
    environments.staging = withHost(
      { name: `${base}-staging`, trigger: "push:main" },
      hosts?.staging,
    );
  if (envs.includes("production"))
    environments.production = withHost(
      { name: `${base}-prod`, trigger: "manual" },
      hosts?.production,
    );

  const config: AppConfig = {
    root: app.root,
    packageName: app.packageName,
    framework: app.framework,
    serve: app.serve,
    port: app.port,
    internalDeps: app.internalDeps,
    watchPaths: app.watchPaths,
    environments,
    secrets: app.secrets,
  };
  // Only persist the runner-shaping fields when they carry information, so the
  // generated config stays minimal for the common case.
  if (app.startCommand) config.startCommand = app.startCommand;
  if (app.outputDir) config.outputDir = app.outputDir;
  if (app.spa) config.spa = true;
  if (app.prisma?.length) config.prisma = app.prisma;
  if (app.buildEnv.length) config.buildEnv = app.buildEnv;
  // Memory is always recorded (an explicit choice, not a silent default), so
  // regenerating never surprises the user with a resized VM.
  config.vm = { memory: memory ?? defaultMemory(app) };
  return config;
}

const withHost = (env: AppEnvironment, hostname?: string): AppEnvironment =>
  hostname ? { ...env, hostname } : env;

function cancel() {
  p.cancel("Cancelled.");
  return null;
}
