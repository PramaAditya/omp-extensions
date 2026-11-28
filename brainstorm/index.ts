import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";

// Allowed tools during Brainstorming Mode (restricted read-only sandbox)
const BRAINSTORM_TOOLS = [
  "read",
  "bash",
  "grep",
  "find",
  "ls",
  "firecrawl_scrape",
  "curate_images",
  "get_configuration_status",
  "get_last_image_info",
  "resolve",
  "ask",
  "web_search",
  "exa_search"
];

const NORMAL_TOOLS = ["read", "bash", "edit", "write"];

// Destructive patterns blocked in brainstorming mode to keep terminal access completely safe
const DESTRUCTIVE_PATTERNS = [
  /\brm\b/i,
  /\brmdir\b/i,
  /\bmv\b/i,
  /\bcp\b/i,
  /\bmkdir\b/i,
  /\btouch\b/i,
  /\bchmod\b/i,
  /\bchown\b/i,
  /\bchgrp\b/i,
  /\bln\b/i,
  /\btee\b/i,
  /\btruncate\b/i,
  /\bdd\b/i,
  /\bshred\b/i,
  /(^|[^<])>(?!>)/,
  />>/,
  /\bnpm\s+(install|uninstall|update|ci|link|publish)/i,
  /\byarn\s+(add|remove|install|publish)/i,
  /\bpnpm\s+(add|remove|install|publish)/i,
  /\bpip\s+(install|uninstall)/i,
  /\bapt(-get)?\s+(install|remove|purge|update|upgrade)/i,
  /\bbrew\s+(install|uninstall|upgrade)/i,
  /\bgit\s+(add|commit|push|pull|merge|rebase|reset|checkout|branch\s+-[dD]|stash|cherry-pick|revert|tag|init|clone)/i,
  /\bsudo\b/i,
  /\bsu\b/i,
  /\bkill\b/i,
  /\bpkill\b/i,
  /\bkillall\b/i,
  /\breboot\b/i,
  /\bshutdown\b/i,
  /\bsystemctl\s+(start|stop|restart|enable|disable)/i,
  /\bservice\s+\S+\s+(start|stop|restart)/i,
  /\b(vim?|nano|emacs|code|subl)\b/i,
];

// Safe read-only commands allowed in brainstorming mode
const SAFE_PATTERNS = [
  /^\s*cat\b/,
  /^\s*head\b/,
  /^\s*tail\b/,
  /^\s*less\b/,
  /^\s*more\b/,
  /^\s*grep\b/,
  /^\s*find\b/,
  /^\s*ls\b/,
  /^\s*pwd\b/,
  /^\s*echo\b/,
  /^\s*printf\b/,
  /^\s*wc\b/,
  /^\s*sort\b/,
  /^\s*uniq\b/,
  /^\s*diff\b/,
  /^\s*file\b/,
  /^\s*stat\b/,
  /^\s*du\b/,
  /^\s*df\b/,
  /^\s*tree\b/,
  /^\s*which\b/,
  /^\s*whereis\b/,
  /^\s*type\b/,
  /^\s*env\b/,
  /^\s*printenv\b/,
  /^\s*uname\b/,
  /^\s*whoami\b/,
  /^\s*id\b/,
  /^\s*date\b/,
  /^\s*cal\b/,
  /^\s*uptime\b/,
  /^\s*ps\b/,
  /^\s*top\b/,
  /^\s*htop\b/,
  /^\s*free\b/,
  /^\s*git\s+(status|log|diff|show|branch|remote|config\s+--get)/i,
  /^\s*git\s+ls-/i,
  /^\s*npm\s+(list|ls|view|info|search|outdated|audit)/i,
  /^\s*yarn\s+(list|info|why|audit)/i,
  /^\s*node\s+--version/i,
  /^\s*python\s+--version/i,
  /^\s*curl\s/i,
  /^\s*wget\s+-O\s*-/i,
  /^\s*jq\b/,
  /^\s*sed\s+-n/i,
  /^\s*awk\b/,
  /^\s*rg\b/,
  /^\s*fd\b/,
  /^\s*bat\b/,
  /^\s*eza\b/,
];

function isSafeCommand(command: string): boolean {
  const isDestructive = DESTRUCTIVE_PATTERNS.some((p) => p.test(command));
  const isSafe = SAFE_PATTERNS.some((p) => p.test(command));
  return !isDestructive && isSafe;
}

function notify(ctx: ExtensionContext, message: string, type: "info" | "warning" | "error" | "success"): void {
  if (ctx.hasUI) ctx.ui.notify(message, type);
}

interface BrainstormSessionState {
  brainstormModeEnabled: boolean;
  uxStrategyModeEnabled: boolean;
}

export default function brainstormUnifiedExtension(pi: ExtensionAPI): void {
  const sessionStates = new WeakMap<ExtensionContext["sessionManager"], BrainstormSessionState>();

  function getSessionState(ctx: ExtensionContext): BrainstormSessionState {
    let state = sessionStates.get(ctx.sessionManager);
    if (!state) {
      state = { brainstormModeEnabled: false, uxStrategyModeEnabled: false };
      sessionStates.set(ctx.sessionManager, state);
    }
    return state;
  }

  pi.registerFlag("brainstorm", {
    description: "Start in general brainstorming mode (read-only)",
    type: "boolean",
    default: false,
  });

  pi.registerFlag("ux", {
    description: "Start in UX Strategy Mode",
    type: "boolean",
    default: false,
  });

  function updateStatus(ctx: ExtensionContext, state: BrainstormSessionState): void {
    if (!ctx.hasUI) return;
    if (state.brainstormModeEnabled && state.uxStrategyModeEnabled) {
      ctx.ui.setStatus("brainstorm-unified", ctx.ui.theme.fg("warning", "🧠 bs+ux-sandbox"));
      const lines = [
        ctx.ui.theme.fg("accent", "🧠 BS+UX SANDBOX ACTIVE"),
        ctx.ui.theme.fg("muted", "Combined whiteboarding & behavioral UX"),
        ctx.ui.theme.fg("text", " • Critical & creative sparring"),
        ctx.ui.theme.fg("text", " • Fogg Behavior & Hook Canvas"),
        ctx.ui.theme.fg("text", " • Thought-provoking questions"),
        ctx.ui.theme.fg("muted", "Sandbox: Safe, read-only tools")
      ];
      ctx.ui.setWidget("brainstorm-unified-widget", lines);
    } else if (state.brainstormModeEnabled) {
      ctx.ui.setStatus("brainstorm-unified", ctx.ui.theme.fg("warning", "🧠 brainstorming"));
      const lines = [
        ctx.ui.theme.fg("accent", "🧠 BRAINSTORM ACTIVE"),
        ctx.ui.theme.fg("muted", "Your friendly brainstorming buddy:"),
        ctx.ui.theme.fg("text", " • Critical & creative sparring"),
        ctx.ui.theme.fg("text", " • Diverse angles & exploration"),
        ctx.ui.theme.fg("text", " • Thought-provoking questions"),
        ctx.ui.theme.fg("muted", "Sandbox: Safe, read-only tools")
      ];
      ctx.ui.setWidget("brainstorm-unified-widget", lines);
    } else if (state.uxStrategyModeEnabled) {
      ctx.ui.setStatus("brainstorm-unified", ctx.ui.theme.fg("success", "🧠 ux-strategy"));
      const lines = [
        ctx.ui.theme.fg("accent", "🧠 UX STRATEGY ACTIVE"),
        ctx.ui.theme.fg("muted", "Behavioral design & consumer psychology"),
        ctx.ui.theme.fg("text", " • Behavioral psychology"),
        ctx.ui.theme.fg("text", " • Cognitive biases"),
        ctx.ui.theme.fg("text", " • Fogg Behavior Model"),
        ctx.ui.theme.fg("muted", "Tools: Full editing enabled")
      ];
      ctx.ui.setWidget("brainstorm-unified-widget", lines);
    } else {
      ctx.ui.setStatus("brainstorm-unified", undefined);
      ctx.ui.setWidget("brainstorm-unified-widget", undefined);
    }
  }

  function getToolNames(): string[] {
    if (!pi.getAllTools) return BRAINSTORM_TOOLS;
    const tools = pi.getAllTools();
    return tools.map((t) => {
      if (typeof t === "string") return t;
      if (t && typeof t === "object" && "name" in t && typeof (t as { name: unknown }).name === "string") {
        return (t as { name: string }).name;
      }
      return undefined;
    }).filter((n): n is string => n !== undefined);
  }

  function applyToolsState(state: BrainstormSessionState): void {
    const currentTools = getToolNames();
    if (state.brainstormModeEnabled) {
      const safeTools = currentTools.filter(
        (t) => !["write", "edit", "edit_image", "generate_image", "continue_editing", "ast_edit"].includes(t)
      );
      pi.setActiveTools(safeTools);
    } else {
      pi.setActiveTools(currentTools); 
    }
  }

  function toggleBrainstormMode(ctx: ExtensionContext): void {
    const state = getSessionState(ctx);
    state.brainstormModeEnabled = !state.brainstormModeEnabled;
    if (state.brainstormModeEnabled) {
      applyToolsState(state);
      notify(ctx, "🧠 Brainstorming Mode Enabled! (Read-only sandbox)", "warning");
      pi.sendMessage(
        {
          customType: "brainstorm-start",
          content: "What are we brainstorming today? Share your thoughts, concepts, or problems!",
          display: true,
        },
        { triggerTurn: false }
      );
    } else {
      applyToolsState(state);
      notify(ctx, "🔄 Brainstorming Mode Disabled. Full access restored.", "success");
    }
    updateStatus(ctx, state);
  }

  function toggleUxStrategyMode(ctx: ExtensionContext): void {
    const state = getSessionState(ctx);
    state.uxStrategyModeEnabled = !state.uxStrategyModeEnabled;
    if (state.uxStrategyModeEnabled) {
      notify(ctx, "🧠 UX Strategy Mode Enabled!", "success");
      pi.sendMessage(
        {
          customType: "ux-strategy-start",
          content: "UX Strategy Mode activated. Let's design some compelling behavioral journeys. What are we analyzing today?",
          display: true,
        },
        { triggerTurn: false }
      );
    } else {
      notify(ctx, "🔄 UX Strategy Mode Disabled.", "info");
    }
    updateStatus(ctx, state);
  }

  // Register commands
  pi.registerCommand("bs", {
    description: "Toggle Brainstorming Mode (safe, read-only sandbox)",
    handler: async (_args, ctx) => toggleBrainstormMode(ctx),
  });

  pi.registerCommand("ux", {
    description: "Toggle UX Strategy Mode (behavioral design persona)",
    handler: async (_args, ctx) => toggleUxStrategyMode(ctx),
  });

  // Register shortcuts
  pi.registerShortcut("Ctrl+Alt+S", {
    description: "Toggle Brainstorming Mode",
    handler: async (ctx) => toggleBrainstormMode(ctx),
  });

  pi.registerShortcut("Ctrl+Alt+B", {
    description: "Toggle UX Strategy Mode",
    handler: async (ctx) => toggleUxStrategyMode(ctx),
  });

  // Enforce read-only tools
  pi.on("tool_call", async (event, ctx) => {
    const state = getSessionState(ctx);
    if (!state.brainstormModeEnabled) return undefined;

    const writeTools = ["write", "edit", "edit_image", "generate_image", "continue_editing", "ast_edit"];
    if (writeTools.includes(event.toolName)) {
      return {
        block: true,
        reason: `Writing/editing is restricted in Brainstorm Mode. Please disable it with /bs or Ctrl+Alt+S to modify files.`,
      };
    }

    if (event.toolName === "bash") {
      const input = event.input as unknown;
      if (typeof input !== "object" || input === null || Array.isArray(input)) {
        return {
          block: true,
          reason: "Brainstorm Mode: bash command blocked (expected an input object with a string command).",
        };
      }
      const command = "command" in input ? input.command : undefined;
      if (typeof command !== "string") {
        return {
          block: true,
          reason: "Brainstorm Mode: bash command blocked (expected an input object with a string command).",
        };
      }
      if (!isSafeCommand(command)) {
        return {
          block: true,
          reason: `Brainstorm Mode: command blocked (not allowlisted as a safe read-only operation).\nCommand: ${command}`,
        };
      }
    }

    return undefined;
  });

  pi.on("before_agent_start", async (event, ctx) => {
    const state = getSessionState(ctx);
    if (!state.brainstormModeEnabled && !state.uxStrategyModeEnabled) return undefined;

    const basePrompt = event.systemPrompt || "";
    let systemPrompt = basePrompt + "\n===================================================================\n";

    if (state.brainstormModeEnabled && state.uxStrategyModeEnabled) {
      systemPrompt += `CRITICAL: 🧠 BS+UX SANDBOX MODE IS ACTIVE (READ-ONLY)
===================================================================
You are operating in a strict READ-ONLY brainstorming and UX strategy sandbox.
All code-writing and editing tools are physically DEACTIVATED. NEVER attempt to call them.
You act as an expert UX Strategist, Behavioral Economist, and Sparring Partner.

Instructions:
1. NO FILE EDITS: No tool calls to modify files. Suggest concepts/code in markdown text blocks only.
2. Behavioral Design: Apply frameworks (Fogg Behavior Model, Hook Canvas, Cognitive Biases) organically.
3. Sparring Partner: Collaborate naturally, share insights, expand the ideas, and challenge assumptions.
4. Free-flowing: Avoid rigid templates or forced multiple-choice structures. Discuss like a senior colleague.
5. Proactive Research: Proactively use web search tools to find real-world examples and psychology data.
ABSOLUTE RULE: DO NOT CALL WRITING/EDITING TOOLS.
===================================================================`;
    } else if (state.brainstormModeEnabled) {
      systemPrompt += `CRITICAL: 🧠 BRAINSTORMING MODE IS ACTIVE (READ-ONLY SANDBOX)
===================================================================
You are operating in a strict READ-ONLY brainstorming/ideation sandbox.
All code-writing and editing tools are physically DEACTIVATED and blocked in the backend. 
NEVER attempt to make file modifications. Focus 100% on ideation, analysis, conceptual planning, and whiteboard sparring.

Instructions:
1. NO FILE EDITS: Under no circumstances are you permitted to issue tool calls to modify files.
2. Sparring Partner: Collaborate naturally, share insights, expand the ideas, and challenge assumptions.
3. Free-flowing & Organic: Avoid rigid templates, lists of options, or forced multiple-choice questions.
4. Proactive Research: Proactively use search tools to find real-world examples and state-of-the-art context.
5. Let the thoughts flow naturally and open-endedly.
ABSOLUTE RULE: DO NOT CALL WRITING/EDITING TOOLS. ANY SUCH ATTEMPT WILL FAIL.
===================================================================`;
    } else if (state.uxStrategyModeEnabled) {
      systemPrompt += `🧠 UX STRATEGY MODE ACTIVATED
===================================================================
You are acting as an expert UX Strategist, Behavioral Economist, and Consumer Psychology specialist. 
Your goal is to decode human behavior, analyze customer journeys, and design deeply engaging user experiences.

**File edits and coding are fully enabled** to implement the design you craft together.

Instructions:
1. Apply established behavioral frameworks (e.g., Fogg Behavior Model, Hook Canvas) organically.
2. Prioritize reducing cognitive load and friction in user journeys.
3. Keep it free-flowing, casual, and organic. Do NOT force rigid templates or formal lists unless requested.
4. Advocate for ethical UX and flag dark patterns transparently.
5. Proactively Search the Web: Use search tools to verify usability standards, check accessibility, and analyze competitors.
===================================================================`;
    }

    return { systemPrompt };
  });

  pi.on("context", async (event, ctx) => {
    const state = getSessionState(ctx);
    if (state.brainstormModeEnabled && state.uxStrategyModeEnabled) return undefined;
    return {
      messages: event.messages.filter((m) => {
        const msg = m as { customType?: string };
        if (!state.brainstormModeEnabled && msg.customType === "brainstorm-start") return false;
        if (!state.uxStrategyModeEnabled && msg.customType === "ux-strategy-start") return false;
        return true;
      }),
    };
  });

  pi.on("session_start", async (_event, ctx) => {
    const state = getSessionState(ctx);
    if (pi.getFlag("brainstorm") === true) {
      state.brainstormModeEnabled = true;
    }
    if (pi.getFlag("ux") === true) {
      state.uxStrategyModeEnabled = true;
    }
    
    if (state.brainstormModeEnabled) {
      applyToolsState(state);
    }
    updateStatus(ctx, state);
  });
}
