// What the agent may do on the user's machine, decided outside the model.
//
// The organization's policy arrives with agent/bootstrap and can only be
// tightened here. Built-in rules refuse actions no approval can make safe, so
// they are never shown as a prompt. This is a net, not a sandbox: a script the
// agent writes and then runs can do things these rules never see.

import type { AgentPolicy } from "./contracts.js";

export type PolicyDecision =
  | { readonly decision: "allow" }
  | { readonly decision: "ask"; readonly reason: string; readonly everyTime: boolean }
  | { readonly decision: "deny"; readonly reason: string };

export interface ResolvedPolicy {
  readonly writeApproval: "ask" | "allow" | "deny";
  readonly executeApproval: "ask" | "allow" | "deny";
  readonly commandDenyPatterns: ReadonlyArray<string>;
  readonly networkCommands: "ask" | "deny";
  readonly allowedNetworkHosts: ReadonlyArray<string>;
  readonly maxInvocationsPerTask: number | null;
  readonly maxToolCallsPerTask: number | null;
  readonly maxTaskDurationSeconds: number | null;
  readonly mcpTools: "allow" | "deny";
}

// Matches the backend's TenantAgentPolicy.Default: ask before every change and command.
export const DefaultPolicy: ResolvedPolicy = {
  writeApproval: "ask",
  executeApproval: "ask",
  commandDenyPatterns: [],
  networkCommands: "ask",
  allowedNetworkHosts: [],
  maxInvocationsPerTask: null,
  maxToolCallsPerTask: null,
  maxTaskDurationSeconds: null,
  mcpTools: "allow",
};

const approvalMode = (value: unknown): "ask" | "allow" | "deny" | undefined =>
  value === "ask" || value === "allow" || value === "deny" ? value : undefined;

const positive = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.trunc(value) : null;

const strings = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    : [];

/** An absent or malformed policy falls back to the safe default, never to "allow". */
export function resolvePolicy(policy: AgentPolicy | null | undefined): ResolvedPolicy {
  if (policy === null || policy === undefined || typeof policy !== "object") return DefaultPolicy;
  return {
    writeApproval: approvalMode(policy.writeApproval) ?? DefaultPolicy.writeApproval,
    executeApproval: approvalMode(policy.executeApproval) ?? DefaultPolicy.executeApproval,
    commandDenyPatterns: strings(policy.commandDenyPatterns),
    networkCommands: policy.networkCommands === "deny" ? "deny" : "ask",
    allowedNetworkHosts: strings(policy.allowedNetworkHosts).map((host) => host.toLowerCase()),
    maxInvocationsPerTask: positive(policy.maxInvocationsPerTask),
    maxToolCallsPerTask: positive(policy.maxToolCallsPerTask),
    maxTaskDurationSeconds: positive(policy.maxTaskDurationSeconds),
    mcpTools: policy.mcpTools === "deny" ? "deny" : "allow",
  };
}

export function evaluateWrite(policy: ResolvedPolicy): PolicyDecision {
  switch (policy.writeApproval) {
    case "deny":
      return {
        decision: "deny",
        reason: "Your organization does not allow the agent to change files.",
      };
    case "ask":
      return {
        decision: "ask",
        reason: "Your organization asks before each file change.",
        everyTime: false,
      };
    case "allow":
      return { decision: "allow" };
  }
}

/** Read-only MCP tools (browser status, snapshots) run freely; the rest are treated like commands. */
export function evaluateMcpTool(readOnly: boolean, policy: ResolvedPolicy): PolicyDecision {
  if (policy.mcpTools === "deny") {
    return { decision: "deny", reason: "Your organization does not allow MCP tools." };
  }
  if (readOnly) return { decision: "allow" };
  switch (policy.executeApproval) {
    case "deny":
      return {
        decision: "deny",
        reason: "Your organization does not allow the agent to run tools.",
      };
    case "ask":
      return {
        decision: "ask",
        reason: "Your organization asks before each tool that can change things.",
        everyTime: false,
      };
    case "allow":
      return { decision: "allow" };
  }
}

export function evaluateCommand(command: string, policy: ResolvedPolicy): PolicyDecision {
  const normalized = normalizeCommand(command);
  const segments = commandSegments(normalized);

  const builtin = builtinDenyReason(normalized, segments);
  if (builtin !== null) return { decision: "deny", reason: builtin };

  const pattern = policy.commandDenyPatterns.find((candidate) =>
    [normalized, ...segments].some((text) => wildcardMatches(candidate, text)),
  );
  if (pattern !== undefined) {
    return { decision: "deny", reason: `Your organization blocks commands matching "${pattern}".` };
  }

  if (policy.executeApproval === "deny") {
    return {
      decision: "deny",
      reason: "Your organization does not allow the agent to run commands.",
    };
  }

  if (segments.some(isNetworkSegment)) {
    if (policy.networkCommands === "deny") {
      return {
        decision: "deny",
        reason: "Your organization does not allow commands that use the network.",
      };
    }
    if (policy.allowedNetworkHosts.length > 0) {
      const outside = namedHosts(normalized).find(
        (host) => !hostAllowed(host, policy.allowedNetworkHosts),
      );
      if (outside !== undefined) {
        return {
          decision: "deny",
          reason: `${outside} is not on your organization's allowed hosts.`,
        };
      }
    }
    return { decision: "ask", reason: "This command uses the network.", everyTime: true };
  }

  if (policy.executeApproval === "ask") {
    return {
      decision: "ask",
      reason: "Your organization asks before each command.",
      everyTime: false,
    };
  }
  return { decision: "allow" };
}

// --- Normalization ---

/** Quotes and backslashes are removed first, so `su\do` and `"sudo"` are judged as `sudo`. */
export function normalizeCommand(command: string): string {
  return command
    .replace(/["'\\`]/g, (match) => (match === "`" ? " ` " : ""))
    .replace(/\s+/g, " ")
    .trim();
}

/** Each part of a pipeline, chain or substitution is judged on its own as well as the whole. */
export function commandSegments(normalized: string): string[] {
  return normalized
    .replace(/\$\(/g, ";")
    .replace(/\)/g, ";")
    .split(/\|\||&&|[|;&\n`]/)
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);
}

function wildcardMatches(pattern: string, text: string): boolean {
  const escaped = pattern
    .trim()
    .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`, "i").test(text);
}

// --- Built-in rules ---

const HOME = String.raw`(?:~|\$HOME|\$\{HOME\}|/Users/[^/\s]+|/home/[^/\s]+|/root)`;

const BuiltinRules: ReadonlyArray<{ readonly reason: string; readonly pattern: RegExp }> = [
  {
    reason: "Privilege escalation is never allowed.",
    // Only in program position (after env vars or a launcher), so `grep 'su '` is fine.
    pattern:
      /^(\w+=\S*\s+)*((env|xargs|nohup|exec|command|time|nice)\s+(-\S+\s+)*)*(sudo|su|doas|pkexec|runas)(\s|$)|chmod\s+[^\s]*[ug]?\+s\b/,
  },
  {
    reason: "Downloading and running a script in one step is never allowed.",
    pattern:
      /(curl|wget|fetch|iwr|invoke-webrequest)\b[^;]*\|\s*(ba|z|da|k|fi)?sh\b|(curl|wget)\b[^;]*\|\s*(python\d?|node|perl|ruby|php)\b|(ba|z)?sh\s+(-c\s+)?(\$\(|<\()\s*(curl|wget)/,
  },
  {
    reason: "Recursively deleting the root or home directory is never allowed.",
    pattern: new RegExp(
      String.raw`\brm\s+(-[a-zA-Z]*[rR][a-zA-Z]*\s+|--recursive\s+|-[a-zA-Z]+\s+)*(-[a-zA-Z]*[rR][a-zA-Z]*|--recursive)\b[^;|&]*\s(/|/\*|${HOME}/?|${HOME}/\*|/Users|/home)(\s|$)`,
    ),
  },
  {
    reason: "Writing to disks or filesystems is never allowed.",
    pattern:
      /\bdd\b[^;|&]*\bof=\/dev\/|\bmkfs(\.\w+)?\b|\bdiskutil\s+(erase\w*|partition\w*|zero\w*|reformat)|\b(fdisk|sfdisk|parted|wipefs)\b|>\s*\/dev\/(sd|hd|nvme|disk|rdisk)/,
  },
  {
    reason: "Reverse shells are never allowed.",
    pattern:
      /\b(nc|ncat|netcat)\b[^;|&]*\s-[a-zA-Z]*[ec]\b|\/dev\/(tcp|udp)\/|\bsocat\b[^;|&]*\bexec:|\bsh\s+-i\s*[<>]/,
  },
  {
    reason: "Reading or changing credential stores is never allowed.",
    pattern: new RegExp(
      String.raw`${HOME}/\.(ssh|aws|gnupg|kube|azure|docker/config\.json|netrc|git-credentials|npmrc|pypirc|config/gcloud|config/gh)|\bsecurity\s+(find|dump|export)-|\bdump-keychain\b|Library/Keychains|\.ssh/id_|\bFORGE_TOKEN|forge-refresh\.enc|forge-token-broker`,
    ),
  },
  {
    reason: "Changing shell startup files or persistent jobs is never allowed.",
    pattern: new RegExp(
      String.raw`>>?\s*${HOME}/\.(bashrc|zshrc|profile|bash_profile|zprofile|zshenv|zlogin|config/fish/config\.fish)\b|\b(tee|sed\s+-i)\b[^;|&]*${HOME}/\.(bashrc|zshrc|profile|bash_profile|zprofile|zshenv)\b|\bcrontab\b|\blaunchctl\s+(load|bootstrap|submit)|Library/LaunchAgents|Library/LaunchDaemons|/etc/(cron|systemd)`,
    ),
  },
];

function builtinDenyReason(normalized: string, segments: ReadonlyArray<string>): string | null {
  for (const rule of BuiltinRules) {
    if (rule.pattern.test(normalized) || segments.some((segment) => rule.pattern.test(segment))) {
      return rule.reason;
    }
  }
  return null;
}

// --- Network ---

const NetworkPrograms = new Set([
  "curl",
  "wget",
  "ssh",
  "scp",
  "sftp",
  "rsync",
  "nc",
  "ncat",
  "netcat",
  "telnet",
  "ftp",
  "ping",
  "dig",
  "nslookup",
  "host",
  "http",
  "https",
  "gh",
  "npx",
  "pnpx",
  "bunx",
  "aria2c",
]);

const NetworkSubcommands: ReadonlyArray<readonly [string, ReadonlySet<string>]> = [
  ["git", new Set(["push", "pull", "fetch", "clone", "ls-remote", "submodule"])],
  [
    "npm",
    new Set([
      "install",
      "i",
      "add",
      "ci",
      "update",
      "publish",
      "exec",
      "dlx",
      "login",
      "create",
      "init",
    ]),
  ],
  ["pnpm", new Set(["install", "i", "add", "update", "up", "publish", "dlx", "fetch", "create"])],
  ["yarn", new Set(["install", "add", "upgrade", "up", "publish", "dlx", "create"])],
  ["bun", new Set(["install", "i", "add", "update", "publish", "x", "create"])],
  ["pip", new Set(["install", "download"])],
  ["pip3", new Set(["install", "download"])],
  ["uv", new Set(["pip", "add", "sync", "tool"])],
  ["poetry", new Set(["add", "install", "update", "publish"])],
  ["gem", new Set(["install", "update", "push"])],
  ["cargo", new Set(["install", "add", "update", "publish", "fetch"])],
  ["go", new Set(["get", "install", "mod"])],
  ["brew", new Set(["install", "upgrade", "update", "tap"])],
  ["apt", new Set(["install", "update", "upgrade"])],
  ["apt-get", new Set(["install", "update", "upgrade"])],
  ["docker", new Set(["pull", "push", "login", "run", "build"])],
  ["dotnet", new Set(["add", "restore", "tool"])],
];

function isNetworkSegment(segment: string): boolean {
  const words = segment.split(" ").filter((word) => !/^\w+=/.test(word));
  const program = (words[0] ?? "").split("/").pop() ?? "";
  if (NetworkPrograms.has(program)) return true;
  const subcommands = NetworkSubcommands.find(([name]) => name === program)?.[1];
  if (subcommands === undefined) return /\b[a-z][a-z0-9+.-]*:\/\/[^\s/]+/i.test(segment);
  const subcommand = words.slice(1).find((word) => !word.startsWith("-"));
  return subcommand !== undefined && subcommands.has(subcommand);
}

/** Hosts a command names: URLs, `user@host`, `git@host:`, and bare targets of curl/ping/nc. */
export function namedHosts(normalized: string): string[] {
  const hosts = new Set<string>();
  for (const match of normalized.matchAll(/\b[a-z][a-z0-9+.-]*:\/\/(?:[^@\s/]+@)?([^\s/:?#]+)/gi)) {
    hosts.add(match[1]!.toLowerCase());
  }
  for (const match of normalized.matchAll(
    /(?:^|\s)[\w.-]+@([a-z0-9.-]+\.[a-z]{2,})(?=[:\s/]|$)/gi,
  )) {
    hosts.add(match[1]!.toLowerCase());
  }
  for (const segment of commandSegments(normalized)) {
    const [program, ...args] = segment.split(" ");
    if (
      ![
        "curl",
        "wget",
        "ping",
        "nc",
        "ncat",
        "netcat",
        "telnet",
        "dig",
        "nslookup",
        "host",
      ].includes(program ?? "")
    ) {
      continue;
    }
    for (const arg of args) {
      if (!arg.startsWith("-") && /^[a-z0-9-]+(\.[a-z0-9-]+)+(:\d+)?$/i.test(arg)) {
        hosts.add(arg.replace(/:\d+$/, "").toLowerCase());
      }
    }
  }
  return [...hosts];
}

export function hostAllowed(host: string, allowed: ReadonlyArray<string>): boolean {
  const target = host.toLowerCase();
  return allowed.some((entry) =>
    entry.startsWith("*.") ? target.endsWith(entry.slice(1)) : target === entry,
  );
}
