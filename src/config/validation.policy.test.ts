import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { validateConfigObjectRaw, validateConfigObjectWithPlugins } from "./validation.js";

vi.mock("../channels/plugins/legacy-config.js", () => ({
  collectChannelLegacyConfigRules: () => [],
}));

vi.mock("../plugins/doctor-contract-registry.js", () => ({
  collectRelevantDoctorPluginIds: () => [],
  listPluginDoctorLegacyConfigRules: () => [],
}));

vi.mock("../secrets/unsupported-surface-policy.js", async () => {
  const { isRecord } = await import("../utils.js");

  return {
    collectUnsupportedSecretRefConfigCandidates: (raw: unknown) => {
      if (!isRecord(raw)) {
        return [];
      }
      const candidates: Array<{ path: string; value: unknown }> = [];

      const hooks = isRecord(raw.hooks) ? raw.hooks : null;
      if (hooks) {
        candidates.push({ path: "hooks.token", value: hooks.token });
      }

      const channels = isRecord(raw.channels) ? raw.channels : null;
      const discord = channels && isRecord(channels.discord) ? channels.discord : null;
      const threadBindings =
        discord && isRecord(discord.threadBindings) ? discord.threadBindings : null;
      if (threadBindings) {
        candidates.push({
          path: "channels.discord.threadBindings.webhookToken",
          value: threadBindings.webhookToken,
        });
      }

      return candidates;
    },
  };
});

describe("gateway memory watch config warnings", () => {
  function withMemoryFiles<T>(
    count: number,
    run: (workspaceDir: string, memoryDir: string) => T,
  ): T {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-memory-watch-warning-"));
    const dir = path.join(root, "memory");
    try {
      fs.mkdirSync(dir, { recursive: true });
      for (let i = 0; i < count; i += 1) {
        fs.writeFileSync(path.join(dir, `${i}.md`), "");
      }
      return run(root, dir);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  it("warns when gateway memory watching stays enabled for a large memory tree", () => {
    withMemoryFiles(2_001, (workspaceDir, memoryDir) => {
      const result = validateConfigObjectWithPlugins(
        {
          gateway: { mode: "local" },
          agents: {
            defaults: {
              workspace: workspaceDir,
              memorySearch: {
                extraPaths: [memoryDir],
              },
            },
          },
        },
        { pluginValidation: "skip" },
      );

      expect(result.ok).toBe(true);
      expect(result.warnings).toContainEqual(
        expect.objectContaining({
          path: "agents.defaults.memorySearch.sync.watch",
          message: expect.stringContaining("too many files open"),
        }),
      );
    });
  });

  it("does not warn at the memory file threshold", () => {
    withMemoryFiles(2_000, (workspaceDir) => {
      const result = validateConfigObjectWithPlugins(
        {
          gateway: { mode: "local" },
          agents: {
            defaults: {
              workspace: workspaceDir,
            },
          },
        },
        { pluginValidation: "skip" },
      );

      expect(result.ok).toBe(true);
      expect(result.warnings).not.toContainEqual(
        expect.objectContaining({
          path: "agents.defaults.memorySearch.sync.watch",
        }),
      );
    });
  });

  it("does not warn for default QMD memory watching without many files", () => {
    withMemoryFiles(0, (workspaceDir) => {
      const result = validateConfigObjectWithPlugins(
        {
          gateway: { mode: "local" },
          memory: { backend: "qmd" },
          agents: {
            defaults: {
              workspace: workspaceDir,
            },
          },
        },
        { pluginValidation: "skip" },
      );

      expect(result.ok).toBe(true);
      expect(result.warnings).not.toContainEqual(
        expect.objectContaining({
          path: "agents.defaults.memorySearch.sync.watch",
        }),
      );
    });
  });

  it("does not warn when gateway memory watching is disabled explicitly", () => {
    withMemoryFiles(2_001, (workspaceDir, memoryDir) => {
      const result = validateConfigObjectWithPlugins(
        {
          gateway: { mode: "local" },
          agents: {
            defaults: {
              workspace: workspaceDir,
              memorySearch: {
                extraPaths: [memoryDir],
                sync: { watch: false },
              },
            },
          },
        },
        { pluginValidation: "skip" },
      );

      expect(result.ok).toBe(true);
      expect(result.warnings).not.toContainEqual(
        expect.objectContaining({
          path: "agents.defaults.memorySearch.sync.watch",
        }),
      );
    });
  });

  it("does not warn for remote client configs", () => {
    withMemoryFiles(2_001, (workspaceDir, memoryDir) => {
      const result = validateConfigObjectWithPlugins(
        {
          gateway: { mode: "remote", remote: { url: "wss://gateway.example/ws" } },
          agents: {
            defaults: {
              workspace: workspaceDir,
              memorySearch: {
                extraPaths: [memoryDir],
                sync: { watch: true },
              },
            },
          },
        },
        { pluginValidation: "skip" },
      );

      expect(result.ok).toBe(true);
      expect(result.warnings).not.toContainEqual(
        expect.objectContaining({
          path: "agents.defaults.memorySearch.sync.watch",
        }),
      );
    });
  });

  it("warns for explicit per-agent watcher overrides with many files", () => {
    withMemoryFiles(2_001, (workspaceDir, memoryDir) => {
      const result = validateConfigObjectWithPlugins(
        {
          gateway: { mode: "local" },
          agents: {
            defaults: {
              workspace: workspaceDir,
              memorySearch: {
                sync: { watch: false },
              },
            },
            list: [
              { id: "main", memorySearch: { sync: { watch: false } } },
              { id: "ops", memorySearch: { extraPaths: [memoryDir], sync: { watch: true } } },
            ],
          },
        },
        { pluginValidation: "skip" },
      );

      expect(result.ok).toBe(true);
      expect(result.warnings).toContainEqual(
        expect.objectContaining({
          path: "agents.list.1.memorySearch.sync.watch",
          message: expect.stringContaining("too many files open"),
        }),
      );
    });
  });
});

function requireIssue<T extends { path: string }>(issues: T[], path: string): T {
  const issue = issues.find((entry) => entry.path === path);
  if (!issue) {
    throw new Error(`expected validation issue at ${path}`);
  }
  return issue;
}

describe("config validation SecretRef policy guards", () => {
  it("surfaces a policy error for hooks.token SecretRef objects", () => {
    const result = validateConfigObjectRaw({
      hooks: {
        token: {
          source: "env",
          provider: "default",
          id: "HOOK_TOKEN",
        },
      },
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      const issue = requireIssue(result.issues, "hooks.token");
      expect(issue.message).toContain("SecretRef objects are not supported at hooks.token");
      expect(issue.message).toContain(
        "https://docs.openclaw.ai/reference/secretref-credential-surface",
      );
      expect(
        result.issues.some(
          (entry) =>
            entry.path === "hooks.token" &&
            entry.message.includes("Invalid input: expected string, received object"),
        ),
      ).toBe(false);
    }
  });

  it("keeps standard schema errors for non-SecretRef objects", () => {
    const result = validateConfigObjectRaw({
      hooks: {
        token: {
          unexpected: "value",
        },
      },
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      const issue = requireIssue(result.issues, "hooks.token");
      expect(issue.message).toBe("Invalid input: expected string, received object");
    }
  });

  it("allows env-template strings on unsupported mutable paths", () => {
    const result = validateConfigObjectRaw({
      hooks: {
        token: "${HOOK_TOKEN}",
      },
    });

    expect(result.ok).toBe(true);
  });

  it("leaves legacy secretref-env marker migration to doctor", () => {
    const result = validateConfigObjectRaw({
      secrets: {
        defaults: {
          env: "gateway-env",
        },
      },
      channels: {
        discord: {
          token: "secretref-env:DISCORD_BOT_TOKEN",
        },
      },
    });

    expect(result.ok).toBe(true);
  });

  it("does not reject invalid legacy secretref-env markers during raw validation", () => {
    const result = validateConfigObjectRaw({
      channels: {
        discord: {
          token: "secretref-env:not-valid",
        },
      },
    });

    expect(result.ok).toBe(true);
  });

  it("replaces derived unrecognized-key errors with policy guidance for discord thread binding webhookToken", () => {
    const result = validateConfigObjectRaw({
      channels: {
        discord: {
          threadBindings: {
            webhookToken: {
              source: "env",
              provider: "default",
              id: "DISCORD_THREAD_BINDING_WEBHOOK_TOKEN",
            },
          },
        },
      },
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      const policyIssue = requireIssue(
        result.issues,
        "channels.discord.threadBindings.webhookToken",
      );
      expect(policyIssue.message).toContain(
        "SecretRef objects are not supported at channels.discord.threadBindings.webhookToken",
      );
      expect(
        result.issues.some(
          (entry) =>
            entry.path === "channels.discord.threadBindings" &&
            entry.message.includes('Unrecognized key: "webhookToken"'),
        ),
      ).toBe(false);
    }
  });

  it("preserves unrelated unknown-key errors when policy and typos coexist", () => {
    const result = validateConfigObjectRaw({
      channels: {
        discord: {
          threadBindings: {
            webhookToken: {
              source: "env",
              provider: "default",
              id: "DISCORD_THREAD_BINDING_WEBHOOK_TOKEN",
            },
            webhookTokne: "typo",
          },
        },
      },
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(
        result.issues.some(
          (entry) =>
            entry.path === "channels.discord.threadBindings.webhookToken" &&
            entry.message.includes("SecretRef objects are not supported"),
        ),
      ).toBe(true);
      expect(
        result.issues.some(
          (entry) =>
            entry.path === "channels.discord.threadBindings" &&
            entry.message.includes("webhookTokne"),
        ),
      ).toBe(true);
      const schemaIssue = requireIssue(result.issues, "channels.discord.threadBindings");
      expect(schemaIssue.message).toContain("webhookTokne");
      expect(schemaIssue.message).not.toContain("webhookToken");
    }
  });
});
