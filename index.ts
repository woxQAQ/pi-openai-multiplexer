import {
  getAgentDir,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
} from "@mariozechner/pi-coding-agent";
import type { Api, Model } from "@mariozechner/pi-ai";
import { openaiCodexOAuthProvider } from "@mariozechner/pi-ai/oauth";
import { mkdir, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

const CONFIG_PATH = join(getAgentDir(), "openai-multiplexer.json");
const STATUS_KEY = "openai-multiplexer";

type MultiplexerState = {
  aliases: string[];
  activeAlias?: string;
};

function providerId(alias: string): string {
  return `openai-mux-${alias}`;
}

function providerLabel(alias: string): string {
  return `OpenAI Plus/Pro (${alias})`;
}

function normalizeAlias(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, "-");
}

function isValidAlias(value: string): boolean {
  return /^[a-z0-9][a-z0-9_-]*$/.test(value);
}

function loadState(): MultiplexerState {
  try {
    if (!existsSync(CONFIG_PATH)) return { aliases: [] };
    const raw = readFileSync(CONFIG_PATH, "utf8");
    const parsed = JSON.parse(raw) as Partial<MultiplexerState>;
    const aliases = Array.isArray(parsed.aliases)
      ? parsed.aliases
          .map((alias) => normalizeAlias(String(alias)))
          .filter(isValidAlias)
      : [];
    const uniqueAliases = Array.from(new Set(aliases));
    const activeAlias = parsed.activeAlias
      ? normalizeAlias(String(parsed.activeAlias))
      : undefined;
    return {
      aliases: uniqueAliases,
      activeAlias:
        activeAlias && uniqueAliases.includes(activeAlias)
          ? activeAlias
          : undefined,
    };
  } catch {
    return { aliases: [] };
  }
}

async function saveState(state: MultiplexerState): Promise<void> {
  const normalized = Array.from(
    new Set(state.aliases.map(normalizeAlias).filter(isValidAlias)),
  );
  const nextState: MultiplexerState = {
    aliases: normalized,
    activeAlias:
      state.activeAlias && normalized.includes(state.activeAlias)
        ? state.activeAlias
        : undefined,
  };
  await mkdir(dirname(CONFIG_PATH), { recursive: true });
  await writeFile(
    CONFIG_PATH,
    `${JSON.stringify(nextState, null, 2)}\n`,
    "utf8",
  );
}

function getAliasFromProvider(provider?: string): string | undefined {
  if (!provider?.startsWith("openai-mux-")) return undefined;
  return provider.slice("openai-mux-".length);
}

function getProviderModels(
  ctx: ExtensionContext,
  provider: string,
): Model<Api>[] {
  return ctx.modelRegistry
    .getAll()
    .filter((model) => model.provider === provider);
}

function getBaseOpenAIModels(ctx: ExtensionContext): Model<Api>[] {
  return getProviderModels(ctx, "openai-codex");
}

function buildProviderModels(baseModels: Model<Api>[]) {
  return baseModels.map((model) => ({
    id: model.id,
    name: model.name,
    api: model.api as "openai-codex-responses",
    baseUrl: model.baseUrl,
    reasoning: model.reasoning,
    input: model.input,
    cost: model.cost,
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
    headers: model.headers,
    compat: model.compat,
  }));
}

function pickProviderModel(
  ctx: ExtensionContext,
  provider: string,
  preferredModelId?: string,
): Model<Api> | undefined {
  if (preferredModelId) {
    const preferred = ctx.modelRegistry.find(provider, preferredModelId);
    if (preferred) return preferred;
  }

  return getProviderModels(ctx, provider)[0];
}

function pickFallbackModel(
  ctx: ExtensionContext,
  preferredModelId?: string,
): Model<Api> | undefined {
  return (
    pickProviderModel(ctx, "openai-codex", preferredModelId) ??
    ctx.modelRegistry
      .getAvailable()
      .find((model) => !getAliasFromProvider(model.provider))
  );
}

async function openBrowser(pi: ExtensionAPI, url: string): Promise<void> {
  const platform = process.platform;
  try {
    if (platform === "darwin") {
      await pi.exec("open", [url], { timeout: 3000 });
      return;
    }
    if (platform === "win32") {
      await pi.exec("cmd", ["/c", "start", "", url], { timeout: 3000 });
      return;
    }
    await pi.exec("xdg-open", [url], { timeout: 3000 });
  } catch {
    // The URL is still shown in the UI, so browser launch failure is not fatal.
  }
}

async function ensureProviders(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  registeredAliases: Set<string>,
): Promise<void> {
  const state = loadState();
  const baseModels = getBaseOpenAIModels(ctx);
  if (baseModels.length === 0) return;

  for (const alias of Array.from(registeredAliases)) {
    if (!state.aliases.includes(alias)) {
      pi.unregisterProvider(providerId(alias));
      registeredAliases.delete(alias);
    }
  }

  const models = buildProviderModels(baseModels);
  const providerBaseUrl = baseModels.find((model) => model.baseUrl)?.baseUrl;

  for (const alias of state.aliases) {
    pi.registerProvider(providerId(alias), {
      baseUrl: providerBaseUrl,
      api: "openai-codex-responses",
      models,
      oauth: {
        name: providerLabel(alias),
        usesCallbackServer: openaiCodexOAuthProvider.usesCallbackServer,
        login: openaiCodexOAuthProvider.login,
        refreshToken: openaiCodexOAuthProvider.refreshToken,
        getApiKey: openaiCodexOAuthProvider.getApiKey,
        modifyModels: openaiCodexOAuthProvider.modifyModels,
      },
    });
    registeredAliases.add(alias);
  }
}

function updateStatus(ctx: ExtensionContext): void {
  const alias = getAliasFromProvider(ctx.model?.provider);
  if (!alias) {
    ctx.ui.setStatus(STATUS_KEY, undefined);
    return;
  }
  ctx.ui.setStatus(STATUS_KEY, `OpenAI: ${alias}`);
}

async function promptAlias(
  ctx: ExtensionCommandContext,
  initialValue?: string,
  title = "OpenAI account alias",
): Promise<string | undefined> {
  const value = initialValue?.trim()
    ? initialValue.trim()
    : await ctx.ui.input(title, "work / personal / backup");
  if (!value) return undefined;

  const alias = normalizeAlias(value);
  if (!isValidAlias(alias)) {
    ctx.ui.notify("Alias must use letters, numbers, _ or -", "error");
    return undefined;
  }
  return alias;
}

async function runLogin(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
  alias: string,
): Promise<boolean> {
  const targetProvider = providerId(alias);
  await ensureProviders(pi, ctx, new Set(loadState().aliases));

  try {
    await ctx.modelRegistry.authStorage.login(targetProvider, {
      onAuth: (info) => {
        void openBrowser(pi, info.url);
        const instructions = info.instructions ? `\n${info.instructions}` : "";
        ctx.ui.notify(
          `Open browser to login for ${alias}:${instructions}`,
          "info",
        );
      },
      onPrompt: async (prompt) => {
        const message = `${providerLabel(alias)}\n${prompt.message}`;
        const answer = await ctx.ui.input(message, prompt.placeholder);
        if (!answer && !prompt.allowEmpty) throw new Error("Login cancelled");
        return answer ?? "";
      },
      onProgress: (message) => {
        ctx.ui.notify(`${alias}: ${message}`, "info");
      },
    });

    ctx.ui.notify(`Logged in as ${alias}`, "info");
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    ctx.ui.notify(`Login failed for ${alias}: ${message}`, "error");
    return false;
  }
}

async function switchToAlias(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
  alias: string,
): Promise<boolean> {
  const state = loadState();
  if (!state.aliases.includes(alias)) {
    ctx.ui.notify(`Alias not found: ${alias}`, "error");
    return false;
  }

  const targetProvider = providerId(alias);
  if (!ctx.modelRegistry.authStorage.hasAuth(targetProvider)) {
    const shouldLogin = await ctx.ui.confirm(
      "Missing login",
      `No login saved for ${alias}. Login now?`,
    );
    if (!shouldLogin) return false;
    const loggedIn = await runLogin(pi, ctx, alias);
    if (!loggedIn) return false;
  }

  const targetModel = pickProviderModel(ctx, targetProvider, ctx.model?.id);

  if (!targetModel) {
    ctx.ui.notify(`No OpenAI models found for ${alias}`, "error");
    return false;
  }

  const success = await pi.setModel(targetModel);
  if (!success) {
    ctx.ui.notify(
      `Unable to activate ${alias}. Try /oa-login ${alias}`,
      "error",
    );
    return false;
  }

  await saveState({ ...state, activeAlias: alias });
  updateStatus(ctx);
  ctx.ui.notify(`Switched to ${alias} (${targetModel.name})`, "info");
  return true;
}

function getAliasCompletions(): string[] {
  return loadState().aliases;
}

export default function openAIMultiplexer(pi: ExtensionAPI) {
  const registeredAliases = new Set<string>();

  pi.on("session_start", async (_event, ctx) => {
    await ensureProviders(pi, ctx, registeredAliases);
    updateStatus(ctx);
  });

  pi.on("model_select", async (event, ctx) => {
    const alias = getAliasFromProvider(event.model.provider);
    updateStatus(ctx);
    if (!alias) return;

    const state = loadState();
    if (state.activeAlias === alias) return;
    await saveState({ ...state, activeAlias: alias });
  });

  pi.registerCommand("oa-list", {
    description: "List saved OpenAI Plus/Pro accounts",
    handler: async (_args, ctx) => {
      await ensureProviders(pi, ctx, registeredAliases);
      const state = loadState();
      if (state.aliases.length === 0) {
        ctx.ui.notify("No OpenAI accounts saved. Use /oa-add <alias>", "info");
        return;
      }

      const currentAlias = getAliasFromProvider(ctx.model?.provider);
      const summary = state.aliases
        .map((alias) => {
          const flags = [
            alias === currentAlias ? "current" : "",
            state.activeAlias === alias ? "active" : "",
            ctx.modelRegistry.authStorage.hasAuth(providerId(alias))
              ? "logged-in"
              : "logged-out",
          ].filter(Boolean);
          return `${alias}${flags.length > 0 ? ` [${flags.join(", ")}]` : ""}`;
        })
        .join(" | ");

      ctx.ui.notify(summary, "info");
    },
  });

  pi.registerCommand("oa-add", {
    description: "Add an OpenAI Plus/Pro account alias and login",
    getArgumentCompletions: (prefix) => {
      const items = getAliasCompletions().filter((alias) =>
        alias.startsWith(prefix),
      );
      return items.length > 0
        ? items.map((alias) => ({ value: alias, label: alias }))
        : null;
    },
    handler: async (args, ctx) => {
      const alias = await promptAlias(ctx, args);
      if (!alias) return;

      const state = loadState();
      if (state.aliases.includes(alias)) {
        const relogin = await ctx.ui.confirm(
          "Alias exists",
          `Re-login account ${alias}?`,
        );
        if (!relogin) return;
        const loggedIn = await runLogin(pi, ctx, alias);
        if (loggedIn) await switchToAlias(pi, ctx, alias);
        return;
      }

      await ensureProviders(pi, ctx, registeredAliases);
      const baseModels = getBaseOpenAIModels(ctx);
      if (baseModels.length === 0) {
        ctx.ui.notify(
          "Built-in openai-codex models are not available",
          "error",
        );
        return;
      }

      pi.registerProvider(providerId(alias), {
        baseUrl: baseModels.find((model) => model.baseUrl)?.baseUrl,
        api: "openai-codex-responses",
        models: buildProviderModels(baseModels),
        oauth: {
          name: providerLabel(alias),
          usesCallbackServer: openaiCodexOAuthProvider.usesCallbackServer,
          login: openaiCodexOAuthProvider.login,
          refreshToken: openaiCodexOAuthProvider.refreshToken,
          getApiKey: openaiCodexOAuthProvider.getApiKey,
          modifyModels: openaiCodexOAuthProvider.modifyModels,
        },
      });
      registeredAliases.add(alias);

      const loggedIn = await runLogin(pi, ctx, alias);
      if (!loggedIn) {
        pi.unregisterProvider(providerId(alias));
        registeredAliases.delete(alias);
        return;
      }

      await saveState({
        aliases: [...state.aliases, alias],
        activeAlias: alias,
      });
      await ensureProviders(pi, ctx, registeredAliases);
      await switchToAlias(pi, ctx, alias);
    },
  });

  pi.registerCommand("oa-login", {
    description: "Re-login an existing OpenAI account alias",
    getArgumentCompletions: (prefix) => {
      const items = getAliasCompletions().filter((alias) =>
        alias.startsWith(prefix),
      );
      return items.length > 0
        ? items.map((alias) => ({ value: alias, label: alias }))
        : null;
    },
    handler: async (args, ctx) => {
      const alias = await promptAlias(ctx, args, "Alias to login");
      if (!alias) return;

      const state = loadState();
      if (!state.aliases.includes(alias)) {
        ctx.ui.notify(`Alias not found: ${alias}`, "error");
        return;
      }

      const loggedIn = await runLogin(pi, ctx, alias);
      if (loggedIn) await switchToAlias(pi, ctx, alias);
    },
  });

  pi.registerCommand("oa-use", {
    description: "Switch to a saved OpenAI account alias",
    getArgumentCompletions: (prefix) => {
      const items = getAliasCompletions().filter((alias) =>
        alias.startsWith(prefix),
      );
      return items.length > 0
        ? items.map((alias) => ({ value: alias, label: alias }))
        : null;
    },
    handler: async (args, ctx) => {
      const state = loadState();
      if (state.aliases.length === 0) {
        ctx.ui.notify("No OpenAI accounts saved. Use /oa-add <alias>", "info");
        return;
      }

      let alias = normalizeAlias(args.trim());
      if (!alias) {
        const picked = await ctx.ui.select(
          "Choose OpenAI account",
          state.aliases,
        );
        if (!picked) return;
        alias = picked;
      }

      if (!state.aliases.includes(alias)) {
        ctx.ui.notify(`Alias not found: ${alias}`, "error");
        return;
      }

      await ensureProviders(pi, ctx, registeredAliases);
      await switchToAlias(pi, ctx, alias);
    },
  });

  pi.registerCommand("oa-remove", {
    description: "Remove a saved OpenAI account alias",
    getArgumentCompletions: (prefix) => {
      const items = getAliasCompletions().filter((alias) =>
        alias.startsWith(prefix),
      );
      return items.length > 0
        ? items.map((alias) => ({ value: alias, label: alias }))
        : null;
    },
    handler: async (args, ctx) => {
      const state = loadState();
      if (state.aliases.length === 0) {
        ctx.ui.notify("No OpenAI accounts saved", "info");
        return;
      }

      let alias = normalizeAlias(args.trim());
      if (!alias) {
        const picked = await ctx.ui.select(
          "Remove which OpenAI account?",
          state.aliases,
        );
        if (!picked) return;
        alias = picked;
      }

      if (!state.aliases.includes(alias)) {
        ctx.ui.notify(`Alias not found: ${alias}`, "error");
        return;
      }

      const confirmed = await ctx.ui.confirm(
        "Remove account",
        `Remove ${alias} and delete its saved login?`,
      );
      if (!confirmed) return;

      const nextAliases = state.aliases.filter((item) => item !== alias);
      await saveState({
        aliases: nextAliases,
        activeAlias:
          state.activeAlias === alias ? undefined : state.activeAlias,
      });
      ctx.modelRegistry.authStorage.remove(providerId(alias));
      pi.unregisterProvider(providerId(alias));
      registeredAliases.delete(alias);

      if (ctx.model?.provider === providerId(alias)) {
        const fallback = pickFallbackModel(ctx, ctx.model?.id);
        if (fallback) await pi.setModel(fallback);
      }

      updateStatus(ctx);
      ctx.ui.notify(`Removed ${alias}`, "info");
    },
  });
}
