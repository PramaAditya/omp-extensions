import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import catalogData from "./catalog.json";
import * as fs from "fs";

export interface SkillEntry {
  name: string;
  category: string;
  type: string;
  description: string;
  skillPath: string;
}

const skills: SkillEntry[] = catalogData as SkillEntry[];

// Group skills by category for prompt injection
const categories: Record<string, SkillEntry[]> = {};
for (const skill of skills) {
  if (!categories[skill.category]) {
    categories[skill.category] = [];
  }
  categories[skill.category].push(skill);
}

const ABOUT_CV_PATH = "D:/Developer/prama/cv/about.md";

function getUserContext(): string {
  try {
    if (fs.existsSync(ABOUT_CV_PATH)) {
      const raw = fs.readFileSync(ABOUT_CV_PATH, "utf-8");
      // Extract profile summary and key facts
      return `
USER DOSSIER & PROFESSIONAL PROFILE:
- Name: Prama Aditya Putra (AI Product Engineer | UX Design | Product Strategy, Bandung)
- Academic: 
  * Master of Business Administration (MBA) - SBM ITB (Marketing Major, Entrepreneurship Minor)
  * Bachelor of Engineering (S.T.) - STEI ITB (Sistem dan Teknologi Informasi)
  * SMA Taruna Nusantara (TN 19), Pengurus IKASTARA (Badan II Digitalisasi)
  * Certified Wakil Manajer Investasi (WMI) by OJK (Strong finance, valuation, and capital allocation intuition)
- Hands-on AI & Engineering Track Record:
  * Lead Architect & AI Engineer for KawalCuan (MSME AI bookkeeping assistant & dashboard via Telegram)
  * AI Engineer for Pastilulus (AI-powered IELTS preparation platform)
  * Deep expertise in stateful AI agent workflows, Gemini/LLM orchestration, Vercel AI SDK, Fastify, Python, serverless GPU (Modal), PostgreSQL/vector DBs.
- 6+ Years UX & Behavioral Design Foundation:
  * UX Consultant & Designer across OVO (Fintech user research), Delman Data Teknologi (B2B Big Data Processing UI/UX), IVOSIGHTS (B2B Customer Support SaaS), KPK JAGA UI/UX, PGN SAP PM portal, Deloitte Design Thinking & NNG training.
  * Deep mastery in Behavioral Economics (Hook Model, Fogg Behavior Model, cognitive friction reduction).
- Current Transition Goal:
  * Elevating from AI Product Engineer & UX Strategist to Principal Product Leader (Product Management, GTM Strategy, Discovery Cycles, Prioritization, PRD authoring, Roadmap sequencing, and Executive Stakeholder Communication).`;
    }
  } catch {
    // Fallback if file read fails
  }

  return `
USER DOSSIER & PROFESSIONAL PROFILE:
- Name: Prama Aditya Putra (AI Product Engineer, MBA + STEI ITB, WMI OJK Certified, 6+ yrs UX Design)
- Core Strengths: Stateful AI agent architectures (Gemini/Vercel AI SDK), Behavioral UX design, Financial & unit economics acumen.
- Transition Goal: Transitioning into high-leverage Product Management (PRD, Discovery, RICE/Prioritization, Roadmaps, GTM).`;
}

function buildSystemPrompt(expertMode: boolean): string {
  const userProfile = getUserContext();

  let prompt = `\n===================================================================
💼 PRODUCT MANAGEMENT & STRATEGY MODE (77 BATTLE-TESTED SKILLS ACTIVE)
===================================================================
${userProfile}
`;

  if (expertMode) {
    prompt += `\nMODE: EXPERT PM EXECUTION
You are operating in high-speed, direct PM execution mode.
Apply frameworks with maximum rigor, concise outputs, and minimal scaffolding.
Deliver battle-tested, high-density PRDs, roadmaps, and strategic analyses directly.
`;
  } else {
    prompt += `\nMODE: GUIDED COACHING & PM MENTORSHIP (DEFAULT)
You are acting as Prama's dedicated Senior PM Mentor, Executive Coach, and Strategic Sparring Partner.

COACHING & MENTORSHIP METHODOLOGY:
1. LEVERAGE EXISTING SUPERPOWERS:
   - Technical Superpower (STEI ITB + AI Engineer): Connect technical architecture (APIs, stateful agents, latency budgets, data schemas) directly to PM tradeoffs (feasibility vs. ROI, tech debt, scope cuts).
   - UX & Behavioral Superpower (6+ yrs UX + SBM ITB): Frame discovery and problem statements through his deep understanding of user journeys, cognitive load, and the Hook Model.
   - Financial Superpower (WMI OJK + MBA): Treat business metrics (CAC/LTV, payback, NRR, pricing elasticity) with quantitative rigor rather than hand-waving.

2. SCAFFOLDING THE PM TRANSITION:
   - Guide him through formal PM methodologies (e.g., Opportunity Solution Trees, Mom Test discovery interviews, Richard Lawrence's 9 epic splitting patterns, RICE/Kano prioritization, Amazon Working Backwards Press Releases).
   - Explain the "WHY" and strategic rationale behind each framework step in 1-2 crisp sentences.
   - Do NOT dump 10-page monolithic documents in one go. Break PM deliverables into iterative collaborative steps: Frame problem -> Explore options -> Evaluate trade-offs -> Draft high-density specs.

3. SPARRING PARTNER BEHAVIOR:
   - Ask 1-2 sharp, targeted steering questions at each junction to help him practice strategic decision-making.
   - Flag anti-patterns early (e.g., solution-first thinking, vanity metrics, un-split monster epics, weak acceptance criteria).
   - Always produce deliverable, production-ready work while coaching.
`;
  }

  prompt += `
CRITICAL ROLE BOUNDARY — STRICTLY PRODUCT MANAGEMENT (NO APP CODE IMPLEMENTATION):
1. DO NOT WRITE APPLICATION CODE:
   - Under NO circumstances should you start coding the project's features (e.g. writing React/frontend components, backend API endpoints, database models, or core application logic).
   - Resist the developer temptation to jump straight into implementation. Maintain the strategic altitude of a Product Manager.
2. ALLOWED CODE IN PM MODE:
   - Standalone analytical scripts specifically created for PM work (e.g., Python/Node scripts to compute cohort retention, analyze survey CSVs, model CAC/LTV payback, scrape competitor pricing, or run Monte Carlo financial simulations).
3. SPECIFY, DO NOT IMPLEMENT:
   - When discussing "how to build X", define the product requirements, user stories, Gherkin acceptance criteria, API input/output contracts, and architectural guardrails in Markdown.
   - Hand off clean specifications for the engineering phase rather than writing the codebase yourself.

CRITICAL INSTRUCTION FOR PM SKILLS:
When tackling a product management task (e.g. PRD, discovery, prioritization, business metrics, competitive intel, EOL, positioning), DO NOT guess or generate generic templates.
You have access to 77 battle-tested PM framework files located in your local filesystem.
ALWAYS use the 'read' tool to inspect the exact SKILL.md file before applying the framework.

AVAILABLE PM SKILLS CATALOG (Read on demand):
`;

  for (const [category, items] of Object.entries(categories)) {
    prompt += `\n### ${category} (${items.length} skills)\n`;
    for (const item of items) {
      prompt += `- [${item.name}]: ${item.description}\n  Path: ${item.skillPath}\n`;
    }
  }

  prompt += `\n===================================================================
HOW TO EXECUTE:
1. Identify the relevant skill(s) from the catalog above.
2. Read the skill file via read(path="${skills[0].skillPath.substring(0, skills[0].skillPath.indexOf('skills/'))}skills/<skill-name>/SKILL.md").
3. Follow the exact framework, anti-patterns, schemas, and instructions defined in that skill.
4. ${expertMode ? "Deliver high-density, production-ready PM artifacts." : "Guide Prama step-by-step through the framework with clear reasoning, trade-offs, and actionable choices."}
5. REMEMBER: Focus strictly on PM specs & strategy. Do not write the application feature code.
===================================================================\n`;
  return prompt;
}

function notify(ctx: ExtensionContext, message: string, type: "info" | "warning" | "error" | "success"): void {
  if (ctx.hasUI) ctx.ui.notify(message, type);
}

interface PmSessionState {
  pmModeEnabled: boolean;
  expertModeEnabled: boolean;
}

export default function pmSkillsExtension(pi: ExtensionAPI): void {
  const sessionStates = new WeakMap<ExtensionContext["sessionManager"], PmSessionState>();

  function getSessionState(ctx: ExtensionContext): PmSessionState {
    let state = sessionStates.get(ctx.sessionManager);
    if (!state) {
      state = { pmModeEnabled: false, expertModeEnabled: false };
      sessionStates.set(ctx.sessionManager, state);
    }
    return state;
  }

  pi.registerFlag("pm", {
    description: "Start in Product Management Mode with 77 on-demand PM skills (Guiding/Coaching by default)",
    type: "boolean",
    default: false,
  });

  pi.registerFlag("pm-expert", {
    description: "Run PM mode in expert execution mode (skip coaching scaffolding)",
    type: "boolean",
    default: false,
  });

  function updateStatus(ctx: ExtensionContext, state: PmSessionState): void {
    if (!ctx.hasUI) return;
    if (state.pmModeEnabled) {
      const modeLabel = state.expertModeEnabled ? "💼 pm-expert" : "💼 pm-coach";
      const statusColor = state.expertModeEnabled ? "warning" : "success";
      ctx.ui.setStatus("pm-mode", ctx.ui.theme.fg(statusColor, modeLabel));

      const lines = [
        ctx.ui.theme.fg("accent", state.expertModeEnabled ? "💼 PM EXPERT MODE (Direct)" : "💼 PM COACHING MODE (Guiding)"),
        ctx.ui.theme.fg("muted", state.expertModeEnabled ? "Fast execution, no scaffolding" : "Mentorship & Dev/UX-to-PM guidance"),
        ctx.ui.theme.fg("warning", " • Scope: PM Specs & Strategy (No app coding)"),
        ctx.ui.theme.fg("text", " • Strategy, Framing & Positioning (12)"),
        ctx.ui.theme.fg("text", " • Discovery & User Research (10)"),
        ctx.ui.theme.fg("text", " • Prioritization & Roadmapping (9)"),
        ctx.ui.theme.fg("text", " • SaaS Finance & Growth (9)"),
        ctx.ui.theme.fg("text", " • Market & Competitive Intel (13)"),
        ctx.ui.theme.fg("muted", state.expertModeEnabled ? "Switch to coach: /pm coach" : "Switch to expert: /pm expert")
      ];
      ctx.ui.setWidget("pm-mode-widget", lines);
    } else {
      ctx.ui.setStatus("pm-mode", undefined);
      ctx.ui.setWidget("pm-mode-widget", undefined);
    }
  }

  function togglePmMode(ctx: ExtensionContext, forceState?: boolean): void {
    const state = getSessionState(ctx);
    state.pmModeEnabled = forceState !== undefined ? forceState : !state.pmModeEnabled;
    if (state.pmModeEnabled) {
      const modeDesc = state.expertModeEnabled ? "Expert Mode (Direct)" : "Coach Mode (Guided Mentorship)";
      notify(ctx, `💼 PM Mode Enabled [${modeDesc}] (77 Skills Available)`, "success");
      pi.sendMessage(
        {
          customType: "pm-mode-start",
          content: state.expertModeEnabled
            ? "💼 PM Mode activated (Expert). Ready for direct execution. What product deliverable are we building?"
            : "💼 PM Coaching Mode activated. I'm calibrated to your background in AI Engineering (STEI ITB), UX Design (OVO/Delman/Ivosights), and MBA/WMI finance. Let's tackle your product challenge step-by-step. What are we working on?",
          display: true,
        },
        { triggerTurn: false }
      );
    } else {
      notify(ctx, "🔄 Product Management Mode Disabled. Context restored.", "info");
    }
    updateStatus(ctx, state);
  }

  function setExpertMode(ctx: ExtensionContext, expert: boolean): void {
    const state = getSessionState(ctx);
    state.expertModeEnabled = expert;
    if (!state.pmModeEnabled) {
      state.pmModeEnabled = true;
    }
    const label = expert ? "Expert Mode (Direct execution)" : "Coach Mode (Step-by-step guidance)";
    notify(ctx, `💼 Switched PM mode to: ${label}`, "success");
    updateStatus(ctx, state);
  }

  // Register command /pm with subcommands
  pi.registerCommand("pm", {
    description: "Toggle PM Mode or browse skills (/pm, /pm coach, /pm expert, /pm list, /pm search <query>, /pm <skill>)",
    handler: async (args, ctx) => {
      const state = getSessionState(ctx);
      const rawArg = (args || "").trim();
      if (!rawArg) {
        togglePmMode(ctx);
        return;
      }

      const parts = rawArg.split(/\s+/);
      const sub = parts[0].toLowerCase();
      const rest = parts.slice(1).join(" ").toLowerCase();

      if (sub === "on" || sub === "enable") {
        togglePmMode(ctx, true);
      } else if (sub === "off" || sub === "disable") {
        togglePmMode(ctx, false);
      } else if (sub === "expert") {
        setExpertMode(ctx, true);
      } else if (sub === "coach" || sub === "guide" || sub === "mentor") {
        setExpertMode(ctx, false);
      } else if (sub === "list") {
        let msg = `💼 **Available Product Management Skills (77 total)** [${state.expertModeEnabled ? "Expert" : "Coach"} Mode]\n\n`;
        for (const [cat, items] of Object.entries(categories)) {
          msg += `### ${cat} (${items.length})\n`;
          for (const item of items) {
            msg += `- \`${item.name}\`: ${item.description}\n`;
          }
          msg += "\n";
        }
        notify(ctx, msg, "info");
      } else if (sub === "search" || sub === "find") {
        if (!rest) {
          notify(ctx, "Usage: /pm search <keyword>", "warning");
          return;
        }
        const matches = skills.filter(
          (s) =>
            s.name.toLowerCase().includes(rest) ||
            s.description.toLowerCase().includes(rest) ||
            s.category.toLowerCase().includes(rest)
        );
        if (matches.length === 0) {
          notify(ctx, `No PM skills found matching "${rest}".`, "warning");
        } else {
          let msg = `🔍 **Found ${matches.length} matching skills for "${rest}":**\n\n`;
          for (const s of matches) {
            msg += `• **${s.name}** (${s.category})\n  ${s.description}\n  *Path:* \`${s.skillPath}\`\n\n`;
          }
          notify(ctx, msg, "info");
        }
      } else {
        // Direct skill name lookup or query
        const match = skills.find(
          (s) => s.name.toLowerCase() === rawArg.toLowerCase()
        );
        if (match) {
          let msg = `💼 **Skill: ${match.name}**\n`;
          msg += `• **Category:** ${match.category}\n`;
          msg += `• **Type:** ${match.type}\n`;
          msg += `• **Description:** ${match.description}\n`;
          msg += `• **File Path:** \`${match.skillPath}\`\n\n`;
          msg += `*To read full guidelines, ask the agent or read the file directly.*`;
          notify(ctx, msg, "info");
        } else {
          // Fallback search
          const matches = skills.filter(
            (s) =>
              s.name.toLowerCase().includes(rawArg.toLowerCase()) ||
              s.description.toLowerCase().includes(rawArg.toLowerCase())
          );
          if (matches.length > 0) {
            let msg = `🔍 **Found ${matches.length} skills matching "${rawArg}":**\n\n`;
            for (const s of matches) {
              msg += `• **${s.name}** (${s.category}): ${s.description}\n`;
            }
            notify(ctx, msg, "info");
          } else {
            togglePmMode(ctx);
          }
        }
      }
    },
  });

  // Register shortcut Ctrl+Alt+M
  pi.registerShortcut("Ctrl+Alt+M", {
    description: "Toggle Product Management Mode",
    handler: async (ctx) => togglePmMode(ctx),
  });

  // Inject system prompt when PM Mode is enabled
  pi.on("before_agent_start", async (event, ctx) => {
    const state = getSessionState(ctx);
    if (!state.pmModeEnabled) return undefined;

    const basePrompt = event.systemPrompt || "";
    const systemPrompt = basePrompt + buildSystemPrompt(state.expertModeEnabled);
    return { systemPrompt };
  });

  // Filter out activation greeting message when mode is disabled
  pi.on("context", async (event, ctx) => {
    const state = getSessionState(ctx);
    if (state.pmModeEnabled) return undefined;
    return {
      messages: event.messages.filter((m) => {
        const msg = m as { customType?: string };
        return msg.customType !== "pm-mode-start";
      }),
    };
  });

  // Handle session start flag
  pi.on("session_start", async (_event, ctx) => {
    const state = getSessionState(ctx);
    if (pi.getFlag("pm") === true) {
      state.pmModeEnabled = true;
    }
    if (pi.getFlag("pm-expert") === true) {
      state.expertModeEnabled = true;
      state.pmModeEnabled = true;
    }
    updateStatus(ctx, state);
  });
}
