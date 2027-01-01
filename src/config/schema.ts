/**
 * Centralized, type-safe configuration schema for the agent.
 *
 * All environment variables are parsed, validated, and typed here.
 * This is the single source of truth for configuration shape.
 */

import type { LLMProvider } from "./llm-providers.js";

// ============================================================================
// Top-Level Config
// ============================================================================

export interface AgentConfig {
  /** LLM provider and model configuration */
  llm: LLMConfig;

  /** Feature toggles and settings */
  features: FeaturesConfig;

  /** Middleware configuration */
  middleware: MiddlewareConfig;

  /** External service configuration */
  services: ServicesConfig;

  /** Runtime configuration */
  runtime: RuntimeConfig;
}

// ============================================================================
// LLM Configuration
// ============================================================================

export type { LLMProvider } from "./llm-providers.js";

/**
 * Capability-based model tiers.
 *
 * Instead of mapping models to agent roles (planner, researcher),
 * we map them to capability tiers. Agents then declare which tier
 * they need, making the mapping explicit and configurable.
 *
 * - smallFast: Quick, cheap models for routing, simple tasks
 * - midtier: Balanced cost/capability for most agent work
 * - heavyThinking: Most capable models for complex reasoning
 */
export interface ModelTiers {
  /** Quick, cheap model for routing and simple tasks */
  smallFast: string;
  /** Balanced cost/capability for most agent work */
  midtier: string;
  /** Most capable model for complex reasoning and planning */
  heavyThinking: string;
}

/**
 * Per-model endpoint configuration
 */
export interface ModelEndpoint {
  /** Model identifier (e.g., "openai/gpt-4o-mini") */
  model: string;
  /** API key for this endpoint */
  apiKey: string;
  /** Base URL for the API endpoint */
  baseUrl: string;
}

/**
 * Full LLM configuration
 */
export interface LLMConfig {
  /** Active LLM provider */
  provider: LLMProvider;

  /** Provider-specific env prefix (e.g., "OPENROUTER") */
  envPrefix: string;

  /** Default API key for the provider */
  apiKey: string;

  /** Default base URL for the provider */
  baseUrl: string;

  /** Default model for the provider */
  model: string;

  /** Capability-based model tiers */
  tiers: ModelTiers;

  /**
   * Anthropic workspace to bill (`ANTHROPIC_WORKSPACE_ID`), sent as the
   * `anthropic-workspace-id` header. Needed only for a key scoped to a whole
   * organization rather than one workspace. Read only when the provider is
   * `anthropic`.
   */
  anthropicWorkspaceId?: string;

  /**
   * Per-agent model overrides (legacy role-based).
   *
   * These map agent roles to specific models/keys. They take
   * precedence over tier-based defaults for backward compatibility.
   *
   * New code should prefer tier-based configuration.
   */
  agentOverrides: {
    orchestrator?: Partial<ModelEndpoint>;
    planner?: Partial<ModelEndpoint>;
    researcher?: Partial<ModelEndpoint>;
    memory?: Partial<ModelEndpoint>;
    answer?: Partial<ModelEndpoint>;
    toolUse?: Partial<ModelEndpoint>;
  };
}

// ============================================================================
// Agent-to-Tier Mapping
// ============================================================================

/**
 * Default mapping of agent roles to capability tiers.
 *
 * This determines which tier each agent uses when no explicit
 * per-agent override is configured.
 */
export type ModelTier = keyof ModelTiers;

export const AGENT_TIER_DEFAULTS: Record<string, ModelTier> = {
  orchestrator: "midtier",
  planner: "heavyThinking",
  researcher: "midtier",
  memory: "smallFast",
  answer: "midtier",
  toolUse: "midtier",
};

// ============================================================================
// Features Configuration
// ============================================================================

export interface FeaturesConfig {
  knowledgeFormation: KnowledgeFormationConfig;
  outcomeTracking: OutcomeTrackingConfig;
  codeInterpreter: CodeInterpreterConfig;
  memoryAugmentation: MemoryAugmentationConfig;
  sourceEditNote: SourceEditNoteConfig;
}

export interface SourceEditNoteConfig {
  /**
   * Append a short note to a successful `write_file` / `edit_file` result
   * whose path lies in the agent's installed source tree, saying that the
   * next install replaces the edit and that it runs unreviewed until then.
   * Never shown in a version-controlled working tree. Default: true.
   * Opt-out via `SOURCE_EDIT_NOTE_ENABLED=false`.
   */
  enabled: boolean;
}

export interface MemoryAugmentationConfig {
  /**
   * Attach related graph-memory entries to the results of search-type
   * tools (`grep`, `glob`, `search`, and `bash` invocations of
   * `rg`/`grep`/`find`). Default: true. Opt-out via
   * `MEMORY_AUGMENTATION_ENABLED=false`. Silently inactive when graph
   * memory is not available (no workspace / no host).
   */
  enabled: boolean;
  /** Hard ceiling on the lookup in ms (default: 500). A slow lookup yields no context. */
  budgetMs: number;
}

export interface CodeInterpreterConfig {
  /**
   * Enable the QuickJS-sandboxed `eval` code interpreter middleware
   * (default: false). Opt-in — the tsx-based `execute_code` tool remains
   * the default code-execution surface. See
   * `src/code-interpreter/` and `docs/ARCHITECTURE.md`.
   */
  enabled: boolean;
}

export interface KnowledgeFormationConfig {
  /** Enable/disable knowledge extraction (default: true) */
  enabled: boolean;
  /** Sensitivity preset: aggressive | balanced | conservative */
  sensitivity: "aggressive" | "balanced" | "conservative";
  /** Minimum confidence score to store learning (0-1, default: 0.7) */
  minConfidence: number;
  /** Maximum learnings to extract per task (default: 3) */
  maxLearningsPerTask: number;
  /** Similarity threshold for deduplication (0-1, default: 0.9) */
  deduplicationThreshold: number;
  /** Agent types to exclude from extraction */
  excludeAgentTypes: string[];
  /** Enable debug logging (default: false) */
  debugLogging: boolean;
}

export interface OutcomeTrackingConfig {
  /** Enable/disable outcome tracking (default: true) */
  enabled: boolean;
  /** Enable LLM-based critic evaluation (default: true) */
  criticEnabled: boolean;
  /** Re-ranking formula weights */
  rerankingWeights: {
    /** Weight for semantic similarity (default: 0.5) */
    similarity: number;
    /** Weight for success rate (default: 0.3) */
    successRate: number;
    /** Weight for recency (default: 0.2) */
    recency: number;
  };
  /** Maximum application history entries per entity (default: 10) */
  maxApplicationHistory: number;
  /** Minimum applications before using success rate for ranking (default: 3) */
  minApplicationsForRanking: number;
}

// ============================================================================
// Middleware Configuration
// ============================================================================

/** How long a provider keeps a prompt cache entry after its last use. */
export type PromptCacheTtl = "5m" | "1h";

export interface MiddlewareConfig {
  summarization: {
    /**
     * Conversation length at which it is shortened, in tokens as the provider
     * counts them, system prompt and tools included (default: 170000)
     */
    triggerTokens: number;
    /** Number of newest messages that stay as they are (default: 20) */
    keepMessages: number;
  };
  costTracking: {
    /** Cache TTL for pricing data in ms */
    cacheTtlMs: number | undefined;
  };
  promptCaching: {
    /**
     * Lifetime asked for on every prompt cache breakpoint sent to an Anthropic
     * model (`PROMPT_CACHE_TTL`, default: 5m). Each use renews it. One hour
     * costs more to write than five minutes, and the same to read.
     */
    ttl: PromptCacheTtl;
  };
}

// ============================================================================
// Services Configuration
// ============================================================================

export interface ServicesConfig {
  tavily: {
    /** Tavily API key for web search */
    apiKey: string;
    /** Optional override base URL for the Tavily API (self-hosted/proxy deployments) */
    baseUrl?: string;
  };
}

// ============================================================================
// Runtime Configuration
// ============================================================================

/** A folder the host granted the agent beyond its project root. */
export interface GrantedDir {
  /** Absolute path, as the host stated it. */
  path: string;
  /** What the host granted: `read`, or `write` (which includes read). */
  access: "read" | "write";
  /** A short name for the folder, stated in the environment block. */
  name: string;
}

export interface RuntimeConfig {
  /** Log verbosity (default: info) */
  logLevel: "debug" | "info" | "warn" | "error" | "silent";
  /** Node environment */
  nodeEnv: string;
  /**
   * Log output format (`LOG_FORMAT`): `json` writes one JSON object per line,
   * for a process whose output is collected by a machine; `pretty` writes
   * coloured, human-readable lines. Default: `json` when `NODE_ENV` is
   * `production`, else `pretty`.
   */
  logFormat: "json" | "pretty";
  /** Project root override for self-improve mode */
  siaProjectRoot: string | undefined;
  /** IPC socket path for CLI communication */
  siaCliSocketPath: string | undefined;
  /**
   * Harness profile override (`HARNESS_PROFILE`).
   *
   * `off` disables profiles; a built-in name selects a specific profile;
   * undefined resolves by model string. See `src/profiles/`.
   */
  harnessProfile: string | undefined;
  /**
   * Host-managed component root (`SIA_COMPONENTS_DIR`).
   *
   * Consulted before the shipped `<projectRoot>/components` seed root; a
   * component name found here shadows the seed. Undefined means only the
   * seed root is read. See `docs/COMPONENTS.md`.
   */
  componentsDir: string | undefined;
  /**
   * Remote tool servers file (`SIA_SERVERS_FILE`).
   *
   * Lists the remote (MCP over HTTP) servers whose tools the agent may call.
   * Undefined means `<componentsDir>/servers.json` when a component root is
   * set, else no remote tools. See `docs/COMPONENTS.md` §7.
   */
  serversFile: string | undefined;
  /**
   * Base URL of the server this agent runs inside (`SIA_SERVER_URL`).
   *
   * Used by the agent to open threads on itself. Optional: when unset the
   * agent derives it from its own `--port` argument, else `:2024`.
   */
  serverUrl: string | undefined;
  /** Unique agent identifier (default: "sia-agent") */
  agentId: string;
  /** Human-friendly agent name (default: "Self-Improving Agent") */
  agentName: string;
  /**
   * Workspace this agent is bound to.
   *
   * Source: `SIA_WORKSPACE_ID`, set in the agent's environment at launch.
   * Every workspace-scoped tool (graph memory and later host services)
   * binds this once at construction; the LLM never sees it.
   *
   * Undefined in standalone mode. Callers that
   * require it (e.g. `HostGraphMemoryAdapter`) must fail fast.
   */
  workspaceId: string | undefined;
  /**
   * Display name of the orchestrator model (`SIA_MODEL_NAME`).
   *
   * Supplied by whatever launches the agent, which knows which model it
   * configured. Rendered into the system prompt's environment block; when
   * unset the "powered by" name is omitted rather than guessed.
   */
  modelName?: string;
  /**
   * Training-data cutoff of the orchestrator model
   * (`SIA_MODEL_KNOWLEDGE_CUTOFF`, free text such as "January 2025").
   * When unset the cutoff line is omitted from the system prompt.
   */
  modelKnowledgeCutoff?: string;
  /**
   * Identifier of the machine (node) the host runs this agent on
   * (`SIA_NODE_ID`). Rendered into the environment block; omitted when unset.
   */
  nodeId?: string;
  /**
   * The OS sandbox the host applied to this process (`SIA_SANDBOX_STATUS`,
   * e.g. `enforced`, `partial`, `not_enforced`, `disabled_by_operator`).
   * Stamped by the host from what it actually applied; omitted when unset.
   */
  sandboxStatus?: string;
  /** How that sandbox is enforced (`SIA_SANDBOX_MECHANISM`, e.g. `seatbelt`). */
  sandboxMechanism?: string;
  /**
   * The agent-source version the host staged and launched this process from
   * (`SIA_AGENT_SOURCE_VERSION`). The host's record, not the editable
   * package.json; omitted when unset.
   */
  agentSourceVersion?: string;
  /**
   * Directory where the host places files a user attached to a message
   * (`SIA_INBOX_DIR`). The file tools may read it in addition to the project
   * root, and the environment block names it. Unset means no such directory.
   */
  inboxDir?: string;
  /**
   * Folders the host granted beyond the project root (`SIA_GRANTED_DIRS`),
   * such as a folder for the agent's own projects. The file tools may reach
   * each, and the environment block names each with its access. Empty when
   * the host granted none.
   */
  grantedDirs?: GrantedDir[];
  /**
   * The directory for scratch files, as the operating system reports it for
   * this process (`TMPDIR` on POSIX, `TEMP`/`TMP` on Windows). A confined
   * process may not be able to write to the system-wide temp directory, so
   * the environment block and the shell tool name this one, and the file
   * tools may reach it in addition to the project root.
   */
  tempDir: string;
}
