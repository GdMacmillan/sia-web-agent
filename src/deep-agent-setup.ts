/**
 * Deep Agent Setup & Factory
 *
 * Provides reusable configuration and factory functions for creating
 * DeepAgent instances with standard tooling, models, and middleware.
 *
 * Used by:
 * - Integration tests
 * - Applications that embed the agent
 */

import type { BaseLanguageModel } from "@langchain/core/language_models/base";
import type {
  StructuredTool,
  StructuredToolInterface,
} from "@langchain/core/tools";
import type { ReactAgent } from "langchain";
import type { AnnotationRoot } from "@langchain/langgraph";
import { MemorySaver } from "@langchain/langgraph";

import {
  createDeepAgent,
  KNOWN_MIDDLEWARE_NAMES,
  type CreateDeepAgentParams,
} from "./agent.js";
import {
  buildInternals,
  isToolLike,
  prepareComponentAssembly,
  setActiveToolPool,
} from "./components/index.js";
import { getLineageReconciler } from "./components/lineage-reconcile.js";
import { createChatModel } from "./config/model-config.js";
import { getConfig, resolveModelEndpoint } from "./config/index.js";
import {
  createSearchTool,
  createBashTools,
  createWebTools,
  storeEntityTool,
  retrieveEntityTool,
  searchEntitiesTool,
  listEntitiesTool,
  updateEntityStatusTool,
  updateEntityTool,
  promoteEntitiesTool,
  traverseGraphTool,
  createLogTools,
  createChecklistTools,
  createSelfTaskTool,
  createComponentTools,
} from "./tools/index.js";
import { isConfigured as isWebSearchConfigured } from "./web-search/tavily-client.js";
import { getProjectRoot } from "./backend-config.js";
import { createTodoListMiddleware } from "./middleware/todo-list.js";
import { createDeferredToolsMiddleware } from "./middleware/deferred-tools.js";
import {
  getPlanSubAgent,
  getResearchSubAgent,
  getAnswerSubAgent,
} from "./sub-agents.js";
import type { InteropZodObject } from "@langchain/core/utils/types";

/**
 * Configuration for creating a standard Deep Agent
 */
export interface DeepAgentConfig<
  ContextSchema extends AnnotationRoot<any> | InteropZodObject =
    AnnotationRoot<any>,
> {
  /** Override the model (defaults to active LLM provider's model) */
  model?: BaseLanguageModel;

  /** Override custom tools (defaults to search + context tools) */
  tools?: StructuredTool[];

  /** Override the project root (defaults to getProjectRoot()) */
  projectRoot?: string;

  /** Custom system prompt to prepend to manager prompt */
  systemPrompt?: string;

  /** Additional configuration for createDeepAgent */
  agentConfig?: Partial<CreateDeepAgentParams<ContextSchema>>;
}

/**
 * Create standard tools for the agent: search, codebase context, and memory tools
 *
 * Available tools:
 * - search: Search the codebase
 * - bash / bash_output / bash_kill: Run shell commands, in the background when
 *   they are long, and read or stop the background ones
 * - web_search: Find web pages matching a query
 * - web_extract: Read the full content of URLs you already have
 * - web_crawl: Follow links from a URL and return page content
 * - web_map: Follow links from a URL and return only the URL list
 *   The four web tools are present ONLY when TAVILY_API_KEY is configured;
 *   omitted entirely otherwise.
 * - store_entity: Store any type of entity in memory (ideas, notes, learnings, tasks, etc.)
 * - retrieve_entity: Get full details of a specific entity by ID
 * - search_entities: Find entities using natural language semantic search
 * - list_entities: List all entities with optional filtering
 * - update_entity_status: Update entity status and track lifecycle
 * - create_checklist: Create a dependency-aware checklist from requirements
 * - get_checklist: Retrieve checklist state with computed statuses
 * - check_item: Mark a checklist item as completed (enforces dependency blocking)
 * - uncheck_item: Mark a checklist item as incomplete (warns about downstream impacts)
 * - set_dependencies: Set or update dependencies for a checklist item
 * - get_ready_items: Get all items ready to work on (not blocked or completed)
 * - delete_checklist: Delete a checklist
 * - search_logs / tail_logs / get_log_context / summarize_log_errors: Read the
 *   logs of the machine this agent runs on, through the host
 * - start_self_task: Start background work in a new thread of your own
 * - describe_component / create_component / prepare_component_version /
 *   run_component_contract / announce_component_version: Iterate a component
 *   version, or create a component's first one (see docs/COMPONENTS.md)
 *
 * NOTE: Memory tools require the Graph-Memory API to be running:
 * - yarn graph-db:compile (build Go backend)
 * - yarn graph-db:start (start API server on :8080)
 */
export function createStandardTools(projectRoot: string): StructuredTool[] {
  return [
    createSearchTool(projectRoot),
    // `bash` plus `bash_output` and `bash_kill`, which manage its background
    // jobs; the log files go under the same temp directory the environment
    // block names.
    ...createBashTools(projectRoot, getConfig().runtime.tempDir),
    // The web tools (`web_search`, `web_extract`, `web_crawl`, `web_map`) are
    // registered ONLY when a Tavily API key is configured.
    // Without one, every call they can make fails, so advertising them in
    // the schema just invites the model to spend a turn discovering that.
    // Withholding them is the honest signal, and `getSystemPrompt()` appends
    // a matching capability notice so the prompts don't plan around tools
    // that aren't there.
    //
    // This is the single choke point: `filterToolsByName` in
    // `tools/tool-sets.ts` drops names missing from its source array, so
    // the sub-agent tool sets cascade from here automatically.
    ...(isWebSearchConfigured() ? createWebTools() : []),
    // Generic entity management tools for long-term knowledge storage
    storeEntityTool,
    retrieveEntityTool,
    searchEntitiesTool,
    listEntitiesTool,
    updateEntityStatusTool,
    updateEntityTool,
    promoteEntitiesTool,
    traverseGraphTool,
    // Read-only log tools: this machine's logs, read through the host
    ...createLogTools(),
    // Dependency-aware checklist tools for workflow coordination
    ...createChecklistTools(),
    // Start a thread on yourself (background work), and the component
    // authoring tools that thread uses to iterate a component version.
    createSelfTaskTool(),
    ...createComponentTools(),
  ];
}

/**
 * Create the LLM model using the active provider configuration
 */
export async function createStandardModel(): Promise<BaseLanguageModel> {
  const endpoint = resolveModelEndpoint(getConfig().llm, "orchestrator");
  return createChatModel(endpoint.model, endpoint.apiKey, endpoint.baseUrl);
}

/**
 * Factory for creating a fully configured DeepAgent
 *
 * Creates a complete deep agent with:
 * - LLM model from active provider (configurable via LLM_PROVIDER)
 * - Standard tools (search + codebase context)
 * - Filesystem middleware (write_file, read_file, etc.)
 * - Todo list middleware
 * - Sub-agent delegation capability (planner, researcher)
 * - Summarization and prompt caching
 *
 * @param config Optional configuration overrides
 * @returns Configured ReactAgent ready for use
 *
 * @example
 * ```typescript * // Basic usage with defaults * const agent = await createDeepAgentWithDefaults(); *
await agent.invoke({ messages: [new HumanMessage("Search for middleware patterns")] }); * * //
Custom configuration * const agent = await createDeepAgentWithDefaults({ * systemPrompt: "You are a
helpful assistant focused on testing.", * projectRoot: "/custom/path" * }); *```
 */
export async function createDeepAgentWithDefaults<
  ContextSchema extends AnnotationRoot<any> | InteropZodObject =
    AnnotationRoot<any>,
>(config?: DeepAgentConfig<ContextSchema>): Promise<ReactAgent> {
  // Resolve configuration with defaults
  const projectRoot = config?.projectRoot ?? getProjectRoot();
  const model = config?.model ?? (await createStandardModel());
  const tools = config?.tools ?? createStandardTools(projectRoot);

  // Load sub-agents for delegation
  const planSubAgent = await getPlanSubAgent();
  const researchSubAgent = await getResearchSubAgent();
  const answerSubAgent = await getAnswerSubAgent();

  // Create checkpointer for persisting conversation state between requests
  const checkpointer = new MemorySaver();

  // Load on-disk components (docs/COMPONENTS.md). With no component roots
  // present this is a no-op and the stack assembles exactly as before.
  const runtime = getConfig().runtime;
  const assembly = await prepareComponentAssembly({
    projectRoot,
    componentsDir: runtime.componentsDir,
    tools,
    knownMiddlewareNames: KNOWN_MIDDLEWARE_NAMES,
    config: {
      agentId: runtime.agentId,
      agentName: runtime.agentName,
      projectRoot,
    },
    internals: buildInternals(),
  });

  // Versions this agent prepared may have been decided while it was down
  // (a swap restarts it). Ask the host, in the background; boot never waits.
  void getLineageReconciler().onBoot();

  // Create the agent with resolved configuration. Caller-supplied
  // `agentConfig.tools` / `middleware` / `profileOverlays` merge after the
  // component-provided ones rather than replacing them.
  const agent = await createDeepAgent<ContextSchema>({
    model,
    systemPrompt: config?.systemPrompt,
    subagents: [planSubAgent, researchSubAgent, answerSubAgent],
    checkpointer,
    projectRoot,
    ...config?.agentConfig,
    tools: [...assembly.tools, ...(config?.agentConfig?.tools ?? [])],
    // The compact todo list replaces the upstream entry by name in both the
    // main and sub-agent stacks; the deferred groups are a novel entry. Both
    // come first so a component or caller entry of the same name still wins.
    middleware: [
      createTodoListMiddleware(),
      createDeferredToolsMiddleware(),
      ...assembly.middleware,
      ...(config?.agentConfig?.middleware ?? []),
    ],
    profileOverlays: [
      ...assembly.profileOverlays,
      ...(config?.agentConfig?.profileOverlays ?? []),
    ],
  });

  // Record the full tool pool (built-ins plus every middleware-provided tool)
  // so component contracts can invoke tools by name.
  setActiveToolPool(collectToolPool(agent));

  return agent;
}

/**
 * Every tool the assembled agent carries: the `tools` it was created with
 * plus the `tools` each middleware contributes.
 */
export function collectToolPool(agent: ReactAgent): StructuredToolInterface[] {
  const options = (
    agent as unknown as {
      options?: { tools?: unknown; middleware?: unknown };
    }
  ).options;
  const pool: StructuredToolInterface[] = [];
  const pushAll = (list: unknown): void => {
    if (!Array.isArray(list)) {
      return;
    }
    for (const candidate of list) {
      if (isToolLike(candidate)) {
        pool.push(candidate);
      }
    }
  };
  pushAll(options?.tools);
  if (Array.isArray(options?.middleware)) {
    for (const entry of options.middleware) {
      pushAll((entry as { tools?: unknown } | null)?.tools);
    }
  }
  return pool;
}

/**
 * Advanced factory for manual control over agent creation
 *
 * Useful when you need to:
 * - Create components separately for testing
 * - Customize model creation
 * - Inject different tools
 * - Build agent with custom middleware
 */
export interface DeepAgentComponents {
  model: BaseLanguageModel;
  tools: StructuredTool[];
  projectRoot: string;
}

/**
 * Create agent components separately
 *
 * Allows granular control over model creation, tool setup, and configuration.
 *
 * @example
 * ```typescript * // Create components with custom configuration * const components = await
createDeepAgentComponents({ * projectRoot: "/my/project" * }); * * // Inspect or modify components
before creating agent * console.log("Tools available:", components.tools.map(t => t.name)); * * //
Create agent with components * const agent = createDeepAgent({ * model: components.model, * tools:
components.tools, * }); *```
 */
export async function createDeepAgentComponents(
  config?: Omit<DeepAgentConfig, "agentConfig">,
): Promise<DeepAgentComponents> {
  const projectRoot = config?.projectRoot ?? getProjectRoot();
  const model = config?.model ?? (await createStandardModel());
  const tools = config?.tools ?? createStandardTools(projectRoot);

  return {
    model,
    tools,
    projectRoot,
  };
}
