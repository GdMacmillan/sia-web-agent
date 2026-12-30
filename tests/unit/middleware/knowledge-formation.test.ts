/**
 * Knowledge Formation Middleware Tests
 *
 * The middleware's reads/writes go through the
 * workspace-bound graph-memory adapter (the same `IGraphMemoryAdapter`
 * the agent tools use), not the legacy direct-HTTP client. Tests inject
 * a stub adapter via the shared `_setMemoryAdapterForTests` seam and
 * populate `SIA_WORKSPACE_ID` so `getConfig().runtime.workspaceId` is
 * set — the adapter is workspace-bound by construction.
 */

import {
  describe,
  it,
  expect,
  jest,
  beforeEach,
  afterEach,
} from "@jest/globals";
import { AIMessage, HumanMessage, ToolMessage } from "@langchain/core/messages";
import {
  createKnowledgeFormationMiddleware,
  normalizeTitle,
} from "../../../src/middleware/knowledge-formation.js";
import { finalReplyMessage } from "../../../src/middleware/final-reply.js";
import {
  loadExtractionConfig,
  SENSITIVITY_PRESETS,
} from "../../../src/config/knowledge-formation-config.js";
import { resetConfig } from "../../../src/config/index.js";
import { logger } from "../../../src/utils/logger.js";
import {
  _resetMemoryAdapterForTests,
  _setMemoryAdapterForTests,
} from "../../../src/tools/memory-adapter.js";
import {
  trackPatternRetrieval,
  clearAllTracking,
} from "../../../src/utils/application-tracking.js";
import type { IGraphMemoryAdapter } from "../../../src/vendor/svc-rpc/graph-memory/adapter-interface.js";

// Mock LLM model
const mockModel = {
  invoke: jest.fn(),
};

/** A stub `IGraphMemoryAdapter` whose verbs are jest mocks. */
function makeStubAdapter(
  overrides: Partial<IGraphMemoryAdapter> = {},
): IGraphMemoryAdapter {
  const noop = jest.fn(async () => ({})) as unknown as jest.Mock;
  const base = {
    workspaceId: "ws_test",
    storeEntity: noop,
    retrieveEntity: noop,
    listEntities: noop,
    searchEntities: noop,
    findSimilarEntities: noop,
    updateEntityStatus: noop,
    updateEntity: noop,
    promoteEntities: noop,
    traverseGraph: noop,
    graphEdges: noop,
    graphStats: noop,
    graphQuery: noop,
    adminHttp: noop,
  };
  return { ...base, ...overrides } as unknown as IGraphMemoryAdapter;
}

/** Empty search wire response (no duplicates / no suggestions). */
function emptySearchResponse() {
  return {
    results: [],
    level_used: "raw",
    levels_tried: ["raw"],
    query: "",
    threshold: 0.3,
    total_results: 0,
    timestamp: "2026-01-01T00:00:00Z",
  };
}

/** One stored entity as it arrives in a search wire response. */
function searchHit(id: string, title: string, content: string) {
  return {
    id,
    type: "Conversation",
    properties: {
      user_input: `[learning] ${title}`,
      agent_output: content,
      metadata: { entity_type: "learning", title, status: "active" },
    },
  };
}

/** A model reply carrying one learning that clears the confidence bar. */
function extractionResponse(learning: {
  title: string;
  content: string;
  confidence?: number;
  basis?: string;
}) {
  return {
    content: JSON.stringify({
      learnings: [
        {
          entity_type: "learning",
          tags: ["test"],
          priority: "medium",
          confidence: 0.9,
          ...learning,
        },
      ],
    }),
  };
}

/** A store mock that answers with a well-formed stored entity. */
function storedResponseMock(): jest.Mock {
  return jest.fn(async () => ({
    id: "conv_new",
    agent_id: "memory_agent",
    user_input: "[learning] stored",
    agent_output: "stored",
    timestamp: "2026-01-01T00:00:00Z",
    metadata: {},
  })) as unknown as jest.Mock;
}

const TASK_MESSAGES = [
  new HumanMessage("How do I fix this bug?"),
  new AIMessage("Update the config"),
  new ToolMessage("Config updated", "tool_1"),
  new AIMessage("Fixed"),
];

/** Run one agent turn through the middleware and flush its async work. */
async function runOnce(
  middleware: ReturnType<typeof createKnowledgeFormationMiddleware>,
  messages: unknown[],
  before: unknown[] = messages,
): Promise<void> {
  await middleware.beforeAgent?.({ messages: before } as any);
  await middleware.afterAgent?.({ messages } as any);
  await jest.runAllTimersAsync();
}

describe("Knowledge Formation Middleware", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    // The adapter is workspace-bound: a workspace id must be present.
    process.env.SIA_WORKSPACE_ID = "ws_test";
    // Clear knowledge-formation env vars so config defaults apply.
    delete process.env.KNOWLEDGE_FORMATION_ENABLED;
    delete process.env.KNOWLEDGE_FORMATION_SENSITIVITY;
    delete process.env.KNOWLEDGE_FORMATION_DEBUG;
    delete process.env.KNOWLEDGE_FORMATION_MIN_CONFIDENCE;
    delete process.env.KNOWLEDGE_FORMATION_MAX_LEARNINGS;
    delete process.env.KNOWLEDGE_FORMATION_DEDUP_THRESHOLD;
    delete process.env.KNOWLEDGE_FORMATION_EXCLUDE_AGENTS;
    // Reset cached config so env var changes take effect on next read.
    resetConfig();
    // Reset adapter + application tracking between tests.
    _resetMemoryAdapterForTests();
    clearAllTracking();
  });

  afterEach(() => {
    jest.useRealTimers();
    delete process.env.SIA_WORKSPACE_ID;
    resetConfig();
    _resetMemoryAdapterForTests();
    clearAllTracking();
  });

  describe("loadExtractionConfig", () => {
    it("should load default config when no env vars set", () => {
      const config = loadExtractionConfig();
      expect(config.enabled).toBe(true);
      expect(config.minConfidence).toBe(0.7);
      expect(config.maxLearningsPerTask).toBe(3);
      expect(config.deduplicationThreshold).toBe(0.9);
    });

    it("should apply sensitivity presets", () => {
      process.env.KNOWLEDGE_FORMATION_SENSITIVITY = "aggressive";
      const config = loadExtractionConfig();
      expect(config.minConfidence).toBe(
        SENSITIVITY_PRESETS.aggressive.minConfidence,
      );
      expect(config.maxLearningsPerTask).toBe(
        SENSITIVITY_PRESETS.aggressive.maxLearningsPerTask,
      );
    });

    it("should override with environment variables", () => {
      process.env.KNOWLEDGE_FORMATION_MIN_CONFIDENCE = "0.85";
      process.env.KNOWLEDGE_FORMATION_MAX_LEARNINGS = "5";
      const config = loadExtractionConfig();
      expect(config.minConfidence).toBe(0.85);
      expect(config.maxLearningsPerTask).toBe(5);
    });

    it("should parse exclude agents list", () => {
      process.env.KNOWLEDGE_FORMATION_EXCLUDE_AGENTS = "planner,researcher";
      const config = loadExtractionConfig();
      expect(config.excludeAgentTypes).toEqual(["planner", "researcher"]);
    });
  });

  describe("createKnowledgeFormationMiddleware", () => {
    it("should create middleware with correct name", () => {
      const middleware = createKnowledgeFormationMiddleware();
      expect(middleware.name).toBe("knowledgeFormationMiddleware");
    });

    it("should have beforeAgent and afterAgent hooks", () => {
      const middleware = createKnowledgeFormationMiddleware();
      expect(middleware.beforeAgent).toBeDefined();
      expect(middleware.afterAgent).toBeDefined();
    });
  });

  describe("beforeAgent hook", () => {
    it("should set task start time", async () => {
      const middleware = createKnowledgeFormationMiddleware({
        model: mockModel as any,
      });

      const result = await middleware.beforeAgent?.({});
      expect(result).toBeUndefined();
    });
  });

  describe("afterAgent hook", () => {
    it("calls no model after a run that ended with a final reply", async () => {
      await runOnce(
        createKnowledgeFormationMiddleware({ model: mockModel as any }),
        [...TASK_MESSAGES, finalReplyMessage("I stopped.")],
      );

      expect(mockModel.invoke).not.toHaveBeenCalled();
    });

    it("should skip when disabled", async () => {
      const middleware = createKnowledgeFormationMiddleware({
        model: mockModel as any,
        config: { enabled: false },
      });

      const state = {
        messages: [
          new HumanMessage("test"),
          new AIMessage("response"),
          new HumanMessage("follow up"),
          new AIMessage("another response"),
        ],
      };

      const result = await middleware.afterAgent?.(state as any);
      expect(result).toBeUndefined();
      expect(mockModel.invoke).not.toHaveBeenCalled();
    });

    it("should skip when agent type is excluded", async () => {
      const middleware = createKnowledgeFormationMiddleware({
        model: mockModel as any,
        agentType: "planner",
        config: { excludeAgentTypes: ["planner"] },
      });

      const state = {
        messages: [
          new HumanMessage("test"),
          new AIMessage("response"),
          new HumanMessage("follow up"),
          new AIMessage("another response"),
        ],
      };

      const result = await middleware.afterAgent?.(state as any);
      expect(result).toBeUndefined();
      expect(mockModel.invoke).not.toHaveBeenCalled();
    });

    it("should skip trivial conversations (< 3 messages)", async () => {
      const middleware = createKnowledgeFormationMiddleware({
        model: mockModel as any,
      });

      const state = {
        messages: [new HumanMessage("test"), new AIMessage("response")],
      };

      const result = await middleware.afterAgent?.(state as any);
      expect(result).toBeUndefined();
      expect(mockModel.invoke).not.toHaveBeenCalled();
    });

    it("should warn when no model provided", async () => {
      const loggerWarn = jest.spyOn(logger, "warn").mockImplementation();
      const middleware = createKnowledgeFormationMiddleware();

      const state = {
        messages: [
          new HumanMessage("test"),
          new AIMessage("response"),
          new HumanMessage("follow up"),
          new AIMessage("another response"),
        ],
      };

      const result = await middleware.afterAgent?.(state as any);
      expect(result).toBeUndefined();
      expect(loggerWarn).toHaveBeenCalledWith(
        "[KnowledgeFormation] No model provided, skipping extraction",
      );
      loggerWarn.mockRestore();
    });

    it("should fire async processing with setImmediate", async () => {
      const setImmediateSpy = jest.spyOn(global, "setImmediate");

      mockModel.invoke.mockResolvedValue({
        content: JSON.stringify({ learnings: [] }),
      });

      const middleware = createKnowledgeFormationMiddleware({
        model: mockModel as any,
      });

      const state = {
        messages: [
          new HumanMessage("test"),
          new AIMessage("response"),
          new HumanMessage("follow up"),
          new AIMessage("another response"),
        ],
      };

      const result = await middleware.afterAgent?.(state as any);
      expect(result).toBeUndefined();
      expect(setImmediateSpy).toHaveBeenCalled();

      setImmediateSpy.mockRestore();
    });
  });

  describe("extraction (adapter path)", () => {
    it("should schedule async extraction without blocking", async () => {
      const setImmediateSpy = jest.spyOn(global, "setImmediate");

      const middleware = createKnowledgeFormationMiddleware({
        model: mockModel as any,
        config: { debugLogging: true },
      });

      const state = {
        messages: [
          new HumanMessage("How do I fix this bug?"),
          new AIMessage("You need to update the configuration"),
          new ToolMessage("Config updated", "tool_1"),
          new AIMessage("The bug is fixed now"),
        ],
      };

      await middleware.beforeAgent?.({});
      const result = await middleware.afterAgent?.(state as any);

      // Should return immediately without blocking
      expect(result).toBeUndefined();
      // Should schedule async work
      expect(setImmediateSpy).toHaveBeenCalled();
      // Should NOT have called model yet (async)
      expect(mockModel.invoke).not.toHaveBeenCalled();

      setImmediateSpy.mockRestore();
    });

    it("stores an extracted learning through the workspace-bound adapter", async () => {
      // Extraction returns one qualified learning.
      mockModel.invoke.mockResolvedValue({
        content: JSON.stringify({
          learnings: [
            {
              entity_type: "learning",
              title: "Test Learning",
              content: "Detailed content about a fix",
              context: "middleware",
              tags: ["test"],
              priority: "medium",
              confidence: 0.9,
              basis: "observed",
            },
          ],
        }),
      });

      const searchMock = jest.fn(async () =>
        emptySearchResponse(),
      ) as unknown as jest.Mock;
      const storeMock = jest.fn(async () => ({
        id: "conv_123",
        agent_id: "memory_agent",
        user_input: "[learning] Test Learning",
        agent_output: "Detailed content about a fix",
        timestamp: "2026-01-01T00:00:00Z",
        metadata: {},
      })) as unknown as jest.Mock;
      const adapter = makeStubAdapter({
        searchEntities: searchMock as any,
        storeEntity: storeMock as any,
      });
      _setMemoryAdapterForTests(adapter);

      const middleware = createKnowledgeFormationMiddleware({
        model: mockModel as any,
      });

      const state = {
        messages: [
          new HumanMessage("How do I fix this bug?"),
          new AIMessage("Update the config"),
          new ToolMessage("Config updated", "tool_1"),
          new AIMessage("Fixed"),
        ],
      };

      await middleware.beforeAgent?.({});
      await middleware.afterAgent?.(state as any);

      // Flush the fire-and-forget setImmediate work.
      await jest.runAllTimersAsync();

      // The adapter path was used (workspace-bound by construction).
      expect(searchMock).toHaveBeenCalled();
      expect(storeMock).toHaveBeenCalledTimes(1);

      // The store carried the auto-extracted tag + auto-formation extras.
      const storeReq = storeMock.mock.calls[0]![0] as {
        metadata?: Record<string, unknown>;
      };
      const meta = (storeReq.metadata ?? {}) as Record<string, unknown>;
      expect(meta.tags).toEqual(expect.arrayContaining(["auto-extracted"]));
      const custom = (meta.custom_metadata ?? {}) as Record<string, unknown>;
      expect(custom.formation_method).toBe("automatic");
      expect(custom.extraction_confidence).toBe(0.9);
    });

    it("logs an error and performs no write when SIA_WORKSPACE_ID is unset", async () => {
      // Force a non-legacy runtime with no workspace id.
      delete process.env.SIA_WORKSPACE_ID;
      resetConfig();
      _resetMemoryAdapterForTests();

      const loggerError = jest.spyOn(logger, "error").mockImplementation();

      mockModel.invoke.mockResolvedValue({
        content: JSON.stringify({
          learnings: [
            {
              entity_type: "learning",
              title: "Test Learning",
              content: "Detailed content about a fix",
              tags: ["test"],
              priority: "medium",
              confidence: 0.9,
            },
          ],
        }),
      });

      // A stub is injected but the adapter accessor inside the
      // middleware re-reads config — with no workspace + no cached
      // adapter, it must throw rather than write.
      const storeMock = jest.fn(async () => ({
        id: "should_not_happen",
      })) as unknown as jest.Mock;
      // Intentionally do NOT inject the stub as the cached adapter, so
      // getMemoryAdapter() runs its fail-fast branch.
      void storeMock;

      const middleware = createKnowledgeFormationMiddleware({
        model: mockModel as any,
      });

      const state = {
        messages: [
          new HumanMessage("How do I fix this bug?"),
          new AIMessage("Update the config"),
          new ToolMessage("Config updated", "tool_1"),
          new AIMessage("Fixed"),
        ],
      };

      await middleware.beforeAgent?.({});
      await middleware.afterAgent?.(state as any);
      await jest.runAllTimersAsync();

      // No write happened; the failure surfaced as a logged error.
      expect(storeMock).not.toHaveBeenCalled();
      expect(loggerError).toHaveBeenCalled();

      loggerError.mockRestore();
    });
  });

  describe("duplicate check", () => {
    it("stores a learning when search returns an unrelated entity", async () => {
      // A search hit only says some entity shares a word with the query.
      // It is not evidence that this learning is already stored.
      mockModel.invoke.mockResolvedValue(
        extractionResponse({
          title: "Release train leaves on Thursdays",
          content: "The team agreed in the room to ship every Thursday.",
        }),
      );
      const storeMock = storedResponseMock();
      _setMemoryAdapterForTests(
        makeStubAdapter({
          searchEntities: jest.fn(async () => ({
            ...emptySearchResponse(),
            results: [
              searchHit("conv_other", "Thursday standup notes", "Standup."),
            ],
          })) as any,
          storeEntity: storeMock as any,
        }),
      );

      await runOnce(
        createKnowledgeFormationMiddleware({ model: mockModel as any }),
        TASK_MESSAGES,
      );

      expect(storeMock).toHaveBeenCalledTimes(1);
    });

    it("skips a learning whose title is already stored, without scoring it", async () => {
      mockModel.invoke.mockResolvedValue(
        extractionResponse({
          title: "Release train: leaves on Thursdays!",
          content: "The team ships every Thursday.",
        }),
      );
      const storeMock = storedResponseMock();
      const similarMock = jest.fn(async () => ({ results: [] }));
      const loggerInfo = jest.spyOn(logger, "info").mockImplementation();
      _setMemoryAdapterForTests(
        makeStubAdapter({
          // Same title apart from case, punctuation and spacing.
          searchEntities: jest.fn(async () => ({
            ...emptySearchResponse(),
            results: [
              searchHit("conv_other", "Unrelated", "Other."),
              searchHit(
                "conv_same",
                "release train  leaves on thursdays",
                "Old.",
              ),
            ],
          })) as any,
          findSimilarEntities: similarMock as any,
          storeEntity: storeMock as any,
        }),
      );

      await runOnce(
        createKnowledgeFormationMiddleware({ model: mockModel as any }),
        TASK_MESSAGES,
      );

      expect(storeMock).not.toHaveBeenCalled();
      expect(similarMock).not.toHaveBeenCalled();
      expect(loggerInfo).toHaveBeenCalledWith(
        expect.objectContaining({
          reason: "same-title",
          matchedId: "conv_same",
        }),
        "[KnowledgeFormation] Skipped learning",
      );
      loggerInfo.mockRestore();
    });

    it("skips a learning scored at or above the threshold", async () => {
      mockModel.invoke.mockResolvedValue(
        extractionResponse({ title: "A new title", content: "Same fact." }),
      );
      const storeMock = storedResponseMock();
      const similarMock = jest.fn(async () => ({
        results: [
          {
            id: "conv_close",
            title: "Old title",
            similarity: 0.9,
            similarity_type: "embedding",
            lexical_overlap: 0.6,
          },
        ],
      }));
      const loggerInfo = jest.spyOn(logger, "info").mockImplementation();
      _setMemoryAdapterForTests(
        makeStubAdapter({
          searchEntities: jest.fn(async () => emptySearchResponse()) as any,
          findSimilarEntities: similarMock as any,
          storeEntity: storeMock as any,
        }),
      );

      await runOnce(
        createKnowledgeFormationMiddleware({
          model: mockModel as any,
          config: { deduplicationThreshold: 0.9 },
        }),
        TASK_MESSAGES,
      );

      expect(similarMock).toHaveBeenCalledWith({
        title: "A new title",
        content: "Same fact.",
      });
      expect(storeMock).not.toHaveBeenCalled();
      expect(loggerInfo).toHaveBeenCalledWith(
        expect.objectContaining({
          reason: "similar-content",
          matchedId: "conv_close",
          similarity: 0.9,
        }),
        "[KnowledgeFormation] Skipped learning",
      );
      loggerInfo.mockRestore();
    });

    it("stores a learning scored below the threshold", async () => {
      mockModel.invoke.mockResolvedValue(
        extractionResponse({ title: "A new title", content: "A new fact." }),
      );
      const storeMock = storedResponseMock();
      const loggerInfo = jest.spyOn(logger, "info").mockImplementation();
      _setMemoryAdapterForTests(
        makeStubAdapter({
          searchEntities: jest.fn(async () => emptySearchResponse()) as any,
          findSimilarEntities: jest.fn(async () => ({
            results: [
              {
                id: "conv_far",
                title: "Old title",
                similarity: 0.89,
                similarity_type: "embedding",
                lexical_overlap: 0.2,
              },
            ],
          })) as any,
          storeEntity: storeMock as any,
        }),
      );

      await runOnce(
        createKnowledgeFormationMiddleware({
          model: mockModel as any,
          config: { deduplicationThreshold: 0.9 },
        }),
        TASK_MESSAGES,
      );

      expect(storeMock).toHaveBeenCalledTimes(1);
      expect(loggerInfo).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "A new title",
          entityId: "conv_new",
          duplicateCheck: "scored",
        }),
        "[KnowledgeFormation] Stored learning",
      );
      loggerInfo.mockRestore();
    });

    it("stores a learning when memory cannot score it", async () => {
      // An older host does not know the scoring call. The title
      // comparison is then the whole check, and the learning is kept.
      mockModel.invoke.mockResolvedValue(
        extractionResponse({ title: "A new title", content: "A new fact." }),
      );
      const storeMock = storedResponseMock();
      const loggerInfo = jest.spyOn(logger, "info").mockImplementation();
      _setMemoryAdapterForTests(
        makeStubAdapter({
          searchEntities: jest.fn(async () => emptySearchResponse()) as any,
          findSimilarEntities: jest.fn(async () => {
            throw new Error("unknown verb");
          }) as any,
          storeEntity: storeMock as any,
        }),
      );

      await runOnce(
        createKnowledgeFormationMiddleware({ model: mockModel as any }),
        TASK_MESSAGES,
      );

      expect(storeMock).toHaveBeenCalledTimes(1);
      expect(loggerInfo).toHaveBeenCalledWith(
        expect.objectContaining({ duplicateCheck: "title-only" }),
        "[KnowledgeFormation] Stored learning",
      );
      loggerInfo.mockRestore();
    });

    it("stores a fact once when the same thread runs twice", async () => {
      mockModel.invoke.mockResolvedValue(
        extractionResponse({
          title: "Release train leaves on Thursdays",
          content: "The team ships every Thursday.",
        }),
      );
      // A memory that holds what was stored into it.
      const held: ReturnType<typeof searchHit>[] = [];
      const storeMock = jest.fn(async () => {
        held.push(
          searchHit(
            "conv_new",
            "Release train leaves on Thursdays",
            "The team ships every Thursday.",
          ),
        );
        return { id: "conv_new", metadata: {} };
      });
      _setMemoryAdapterForTests(
        makeStubAdapter({
          searchEntities: jest.fn(async () => ({
            ...emptySearchResponse(),
            results: [...held],
          })) as any,
          findSimilarEntities: jest.fn(async () => ({ results: [] })) as any,
          storeEntity: storeMock as any,
        }),
      );
      const middleware = createKnowledgeFormationMiddleware({
        model: mockModel as any,
      });

      await runOnce(middleware, TASK_MESSAGES);
      await runOnce(middleware, [
        ...TASK_MESSAGES,
        new HumanMessage("And when do we ship?"),
        new AIMessage("Thursdays."),
      ]);

      // Two extractions, and one comparison of the second run's learning with
      // the note the first run stored. That reply carries no verdict, so the
      // duplicate check stands.
      expect(mockModel.invoke).toHaveBeenCalledTimes(3);
      expect(storeMock).toHaveBeenCalledTimes(1);
    });
  });

  describe("correcting a stored note", () => {
    const NOW = "2026-03-05T10:00:00.000Z";
    const compareModel = { invoke: jest.fn() };

    type StoredNote = ReturnType<typeof storedNote>;

    /** A stored note, as search and a read both return it. */
    function storedNote(
      id: string,
      title: string,
      content: string,
      meta: Record<string, unknown> = {},
    ) {
      return {
        id,
        type: "Conversation",
        properties: {
          user_input: `[note] ${title}`,
          agent_output: content,
          metadata: { entity_type: "note", title, status: "active", ...meta },
        },
      };
    }

    /** A comparing-model reply. */
    function verdicts(...list: Record<string, unknown>[]) {
      return { content: JSON.stringify({ verdicts: list }) };
    }

    /**
     * Memory holding `found`, which search returns, and `stored`, which a
     * read by id returns (the same notes unless a test says otherwise).
     */
    function memoryWith(
      found: StoredNote[],
      stored: StoredNote[] = found,
      overrides: Partial<IGraphMemoryAdapter> = {},
    ) {
      const updateMock = jest.fn(async (req: { nodeId: string }) => ({
        id: req.nodeId,
        type: "Conversation",
        properties: {},
        version: 2,
        changed_fields: ["content"],
      }));
      const retrieveMock = jest.fn(async (req: { nodeId: string }) => {
        const note = stored.find((n) => n.id === req.nodeId);
        if (!note) {
          throw new Error("not found");
        }
        return note;
      });
      const storeMock = storedResponseMock();
      _setMemoryAdapterForTests(
        makeStubAdapter({
          searchEntities: jest.fn(async () => ({
            ...emptySearchResponse(),
            results: found,
          })) as any,
          findSimilarEntities: jest.fn(async () => ({ results: [] })) as any,
          retrieveEntity: retrieveMock as any,
          updateEntity: updateMock as any,
          storeEntity: storeMock as any,
          ...overrides,
        }),
      );
      return { updateMock, retrieveMock, storeMock };
    }

    /** What the one update wrote. */
    function written(updateMock: jest.Mock) {
      expect(updateMock).toHaveBeenCalledTimes(1);
      return updateMock.mock.calls[0]![0] as {
        nodeId: string;
        properties: {
          content: string;
          title?: string;
          tags: string[];
          custom_metadata: { corrections: Record<string, unknown>[] };
        };
        modes: Record<string, string>;
      };
    }

    /** The text handed to the comparing model. */
    function comparePrompt(): string {
      const sent = compareModel.invoke.mock.calls[0]![0] as {
        content: string;
      }[];
      return sent[1]!.content;
    }

    async function run(
      options: { config?: Record<string, unknown>; messages?: unknown[] } = {},
    ): Promise<void> {
      const middleware = createKnowledgeFormationMiddleware({
        model: mockModel as any,
        reconcileModel: compareModel as any,
        config: options.config as any,
      });
      const messages = options.messages ?? TASK_MESSAGES;
      const runConfig = { configurable: { thread_id: "t1", run_id: "r1" } };
      await middleware.beforeAgent?.({ messages } as any, runConfig as any);
      await middleware.afterAgent?.({ messages } as any, runConfig as any);
      await jest.runAllTimersAsync();
    }

    const STALE = "Printer B7 is out of order and waiting for a new fuser.";
    const FIXED =
      "Printer B7 was out of order until 2026-03-03, when a new fuser was fitted; it prints again.";
    const HARDWARE_NOTE = [
      "Office hardware, from the February walk-through.",
      STALE,
      "The plotter in room 12 takes A1 rolls only.",
    ].join("\n\n");
    const hardwareNote = (meta: Record<string, unknown> = {}) =>
      storedNote("conv_hw", "Office hardware status", HARDWARE_NOTE, meta);
    const REPAIR = {
      title: "Printer B7 repaired on March 3",
      content:
        "Printer B7 was repaired on 2026-03-03, when a new fuser was fitted. It prints again.",
      basis: "observed",
    };
    const conflict = (extra: Record<string, unknown> = {}) =>
      verdicts({
        pair: 1,
        verdict: "conflict",
        old_text: STALE,
        new_text: FIXED,
        ...extra,
      });

    beforeEach(() => {
      mockModel.invoke.mockReset();
      compareModel.invoke.mockReset();
      jest.setSystemTime(new Date(NOW));
    });

    it("replaces the passage the run saw to be wrong, records what it said, and does not store the learning beside it", async () => {
      mockModel.invoke.mockResolvedValue(extractionResponse(REPAIR));
      compareModel.invoke.mockResolvedValue(conflict());
      const { updateMock, storeMock } = memoryWith([hardwareNote()]);
      const loggerInfo = jest.spyOn(logger, "info").mockImplementation();

      await run();

      const update = written(updateMock);
      expect(update.nodeId).toBe("conv_hw");
      expect(update.properties.content).toBe(
        HARDWARE_NOTE.replace(STALE, `${FIXED} [corrected 2026-03-05]`),
      );
      expect(update.properties.title).toBeUndefined();
      expect(update.properties.tags).toEqual(["auto-corrected"]);
      expect(update.modes).toEqual({ content: "replace", tags: "merge" });
      expect(update.properties.custom_metadata.corrections).toEqual([
        expect.objectContaining({
          at: NOW,
          thread_id: "t1",
          run_id: "r1",
          replaced: STALE,
          replacement: FIXED,
          learning_title: REPAIR.title,
        }),
      ]);
      expect(storeMock).not.toHaveBeenCalled();
      expect(mockModel.invoke).toHaveBeenCalledTimes(1);
      expect(compareModel.invoke).toHaveBeenCalledTimes(1);
      expect(comparePrompt()).toContain(STALE);
      expect(loggerInfo).toHaveBeenCalledWith(
        expect.objectContaining({ entityId: "conv_hw", threadId: "t1" }),
        "[KnowledgeFormation] Corrected note",
      );
      expect(loggerInfo).toHaveBeenCalledWith(
        expect.objectContaining({
          reason: "corrected-note",
          matchedId: "conv_hw",
        }),
        "[KnowledgeFormation] Skipped learning",
      );
      loggerInfo.mockRestore();
    });

    it("changes nothing else in a long note that holds many facts", async () => {
      const sections = Array.from(
        { length: 30 },
        (_, i) =>
          `Section ${i}: the supplier for item K${i} delivers on weekday ${i % 5} and invoices monthly.`,
      );
      sections[17] = STALE;
      const longNote = sections.join("\n\n");
      expect(longNote.length).toBeGreaterThan(2000);
      mockModel.invoke.mockResolvedValue(extractionResponse(REPAIR));
      // The model returns the quote re-wrapped: the words are what count.
      compareModel.invoke.mockResolvedValue(
        conflict({ old_text: STALE.replace(" and ", "\nand   ") }),
      );
      const { updateMock } = memoryWith([
        storedNote("conv_long", "Suppliers and office hardware", longNote),
      ]);

      await run();

      // Only the passage about the subject was shown to the model.
      expect(comparePrompt()).toContain(STALE);
      expect(comparePrompt()).not.toContain("Section 3:");
      const update = written(updateMock);
      const [before, after] = longNote.split(STALE);
      expect(update.properties.content).toBe(
        `${before}${FIXED} [corrected 2026-03-05]${after}`,
      );
    });

    it("keeps the earlier corrections on record, up to the last ten", async () => {
      const earlier = Array.from({ length: 10 }, (_, i) => ({
        at: `old-${i}`,
      }));
      mockModel.invoke.mockResolvedValue(extractionResponse(REPAIR));
      compareModel.invoke.mockResolvedValue(
        conflict({ new_title: "Office hardware status, March" }),
      );
      const { updateMock } = memoryWith([
        hardwareNote({ custom_metadata: { corrections: earlier, kept: true } }),
      ]);

      await run();

      const update = written(updateMock);
      const record = update.properties.custom_metadata.corrections;
      expect(record).toHaveLength(10);
      expect(record[0]).toEqual({ at: "old-1" });
      expect(record[9]).toEqual(
        expect.objectContaining({
          replaced: STALE,
          replaced_title: "Office hardware status",
        }),
      );
      expect(update.properties.title).toBe("Office hardware status, March");
      // The note's other metadata is written back as it was.
      expect(update.properties.custom_metadata).toEqual(
        expect.objectContaining({ kept: true }),
      );
    });

    it("does not store a learning that restates a note, and leaves the note alone", async () => {
      mockModel.invoke.mockResolvedValue(extractionResponse(REPAIR));
      compareModel.invoke.mockResolvedValue(
        verdicts({ pair: "1", verdict: "same" }),
      );
      const { updateMock, retrieveMock, storeMock } = memoryWith([
        hardwareNote(),
      ]);
      const loggerInfo = jest.spyOn(logger, "info").mockImplementation();

      await run();

      expect(updateMock).not.toHaveBeenCalled();
      expect(retrieveMock).not.toHaveBeenCalled();
      expect(storeMock).not.toHaveBeenCalled();
      expect(loggerInfo).toHaveBeenCalledWith(
        expect.objectContaining({
          reason: "restates-note",
          matchedId: "conv_hw",
        }),
        "[KnowledgeFormation] Skipped learning",
      );
      loggerInfo.mockRestore();
    });

    it.each([
      ["what a participant said", { ...REPAIR, basis: "reported" }, undefined],
      [
        "a learning with no stated basis",
        { ...REPAIR, basis: undefined },
        undefined,
      ],
      [
        "a run that used no tool",
        REPAIR,
        [
          new HumanMessage("Is printer B7 working?"),
          new AIMessage("Let me think."),
          new AIMessage("It was repaired on March 3."),
        ],
      ],
    ])(
      "never corrects a note on %s; the learning is stored beside it",
      async (_name, learning, messages) => {
        mockModel.invoke.mockResolvedValue(extractionResponse(learning));
        compareModel.invoke.mockResolvedValue(conflict());
        const { updateMock, retrieveMock, storeMock } = memoryWith([
          hardwareNote(),
        ]);
        const loggerInfo = jest.spyOn(logger, "info").mockImplementation();

        await run({ messages });

        expect(updateMock).not.toHaveBeenCalled();
        expect(retrieveMock).not.toHaveBeenCalled();
        expect(storeMock).toHaveBeenCalledTimes(1);
        expect(loggerInfo).toHaveBeenCalledWith(
          expect.objectContaining({
            entityId: "conv_hw",
            reason: "not-observed",
          }),
          "[KnowledgeFormation] Correction skipped",
        );
        loggerInfo.mockRestore();
      },
    );

    it("never compares, reads or updates a component version or a note that is out of use", async () => {
      mockModel.invoke.mockResolvedValue(extractionResponse(REPAIR));
      compareModel.invoke.mockResolvedValue(conflict());
      const { updateMock, retrieveMock, storeMock } = memoryWith([
        hardwareNote({ entity_type: "component_version" }),
        { ...hardwareNote({ status: "archived" }), id: "conv_old" },
        { ...hardwareNote({ status: "merged" }), id: "conv_merged" },
      ]);

      await run();

      expect(compareModel.invoke).not.toHaveBeenCalled();
      expect(retrieveMock).not.toHaveBeenCalled();
      expect(updateMock).not.toHaveBeenCalled();
      expect(storeMock).toHaveBeenCalledTimes(1);
    });

    it.each([
      ["archived", { status: "archived" }, "inactive"],
      [
        "a component version",
        { entity_type: "component_version" },
        "protected-type",
      ],
    ])(
      "leaves a note alone when a fresh read shows it is %s",
      async (_name, meta, reason) => {
        mockModel.invoke.mockResolvedValue(extractionResponse(REPAIR));
        compareModel.invoke.mockResolvedValue(conflict());
        const { updateMock, retrieveMock } = memoryWith(
          [hardwareNote()],
          [hardwareNote(meta)],
        );
        const loggerInfo = jest.spyOn(logger, "info").mockImplementation();

        await run();

        expect(retrieveMock).toHaveBeenCalledTimes(1);
        expect(updateMock).not.toHaveBeenCalled();
        expect(loggerInfo).toHaveBeenCalledWith(
          expect.objectContaining({ entityId: "conv_hw", reason }),
          "[KnowledgeFormation] Correction skipped",
        );
        loggerInfo.mockRestore();
      },
    );

    it.each([
      [
        "is not in the note",
        "Printer B7 is on fire.",
        HARDWARE_NOTE,
        "quote-not-found",
      ],
      [
        "is in the note twice",
        STALE,
        `${HARDWARE_NOTE}\n\n${STALE}`,
        "quote-ambiguous",
      ],
    ])(
      "changes nothing when the quoted passage %s; the learning is stored",
      async (_name, oldText, content, reason) => {
        mockModel.invoke.mockResolvedValue(extractionResponse(REPAIR));
        compareModel.invoke.mockResolvedValue(conflict({ old_text: oldText }));
        const { updateMock, storeMock } = memoryWith([
          storedNote("conv_hw", "Office hardware status", content),
        ]);
        const loggerInfo = jest.spyOn(logger, "info").mockImplementation();

        await run();

        expect(updateMock).not.toHaveBeenCalled();
        expect(storeMock).toHaveBeenCalledTimes(1);
        expect(loggerInfo).toHaveBeenCalledWith(
          expect.objectContaining({ entityId: "conv_hw", reason }),
          "[KnowledgeFormation] Correction skipped",
        );
        loggerInfo.mockRestore();
      },
    );

    it("does not compare a note that shares only a date with the learning", async () => {
      mockModel.invoke.mockResolvedValue(
        extractionResponse({
          title: "Order 4821 shipped on 2026-03-04",
          content: "Order 4821 left the warehouse on 2026-03-04.",
          basis: "observed",
        }),
      );
      compareModel.invoke.mockResolvedValue(verdicts());
      memoryWith([
        storedNote(
          "conv_rota",
          "Lunch rota",
          "The rota changed on 2026-03-04; lunch requests close at 10.",
        ),
        storedNote(
          "conv_orders",
          "Supplier orders",
          "Order 4821 is waiting for stock.",
        ),
      ]);

      await run();

      expect(comparePrompt()).toContain("Stored note: Supplier orders");
      expect(comparePrompt()).not.toContain("Lunch rota");
    });

    it("corrects at most eight notes in one run, from at most twelve pairs shared across the learnings", async () => {
      const notes = Array.from({ length: 5 }, (_, i) => ({
        ...hardwareNote(),
        id: `conv_hw${i}`,
      }));
      mockModel.invoke.mockResolvedValue({
        content: JSON.stringify({
          learnings: [1, 2, 3, 4].map((n) => ({
            entity_type: "learning",
            confidence: 0.9,
            ...REPAIR,
            content: `${REPAIR.content} Report ${n}.`,
          })),
        }),
      });
      // Four learnings with four notes each: twelve of the sixteen pairs go
      // to the model, and it calls every one a conflict.
      compareModel.invoke.mockResolvedValue(
        verdicts(
          ...Array.from({ length: 12 }, (_, i) => ({
            pair: i + 1,
            verdict: "conflict",
            old_text: STALE,
            new_text: FIXED,
          })),
        ),
      );
      const { updateMock } = memoryWith(notes);
      const loggerInfo = jest.spyOn(logger, "info").mockImplementation();

      await run();

      expect(comparePrompt()).toContain("Pair 12");
      expect(comparePrompt()).not.toContain("Pair 13");
      // No learning uses the limit up: the last one still gets its closest
      // note compared.
      expect(comparePrompt().match(/Report 4\./g)).toHaveLength(1);
      expect(updateMock).toHaveBeenCalledTimes(8);
      expect(loggerInfo).toHaveBeenCalledWith(
        expect.objectContaining({ reason: "over-limit" }),
        "[KnowledgeFormation] Correction skipped",
      );
      loggerInfo.mockRestore();
    });

    it("behaves as before when the comparison fails: a duplicate is skipped, a new learning is stored", async () => {
      mockModel.invoke.mockResolvedValue({
        content: JSON.stringify({
          learnings: [
            {
              entity_type: "learning",
              confidence: 0.9,
              ...REPAIR,
              title: "office hardware STATUS",
            },
            { entity_type: "learning", confidence: 0.9, ...REPAIR },
          ],
        }),
      });
      compareModel.invoke.mockRejectedValue(new Error("model unavailable"));
      const { updateMock, storeMock } = memoryWith([hardwareNote()]);
      const loggerInfo = jest.spyOn(logger, "info").mockImplementation();
      const loggerError = jest.spyOn(logger, "error").mockImplementation();

      await run();

      expect(compareModel.invoke).toHaveBeenCalledTimes(1);
      expect(updateMock).not.toHaveBeenCalled();
      expect(storeMock).toHaveBeenCalledTimes(1);
      expect(loggerInfo).toHaveBeenCalledWith(
        expect.objectContaining({ reason: "same-title", matchedId: "conv_hw" }),
        "[KnowledgeFormation] Skipped learning",
      );
      expect(loggerError).toHaveBeenCalledWith(
        expect.objectContaining({ errorMessage: "model unavailable" }),
        "[KnowledgeFormation] Comparison error",
      );
      loggerInfo.mockRestore();
      loggerError.mockRestore();
    });

    it("skips a duplicate when the comparison gives no usable verdict for it", async () => {
      mockModel.invoke.mockResolvedValue(
        extractionResponse({ ...REPAIR, title: "Office hardware status" }),
      );
      compareModel.invoke.mockResolvedValue(
        verdicts(
          { pair: 7, verdict: "conflict", old_text: STALE, new_text: FIXED },
          { pair: 1, verdict: "conflict" },
          { verdict: "different" },
        ),
      );
      const { updateMock, storeMock } = memoryWith([hardwareNote()]);

      await run();

      expect(updateMock).not.toHaveBeenCalled();
      expect(storeMock).not.toHaveBeenCalled();
    });

    it("stores a learning the duplicate check matched when the comparison says it differs", async () => {
      mockModel.invoke.mockResolvedValue(
        extractionResponse({ ...REPAIR, title: "Office hardware status" }),
      );
      compareModel.invoke.mockResolvedValue(
        verdicts({ pair: 1, verdict: "different" }),
      );
      const { updateMock, storeMock } = memoryWith([hardwareNote()]);

      await run();

      expect(updateMock).not.toHaveBeenCalled();
      expect(storeMock).toHaveBeenCalledTimes(1);
    });

    it("makes no comparison call when memory holds nothing on the subject", async () => {
      mockModel.invoke.mockResolvedValue(extractionResponse(REPAIR));
      const { storeMock } = memoryWith([
        storedNote("conv_x", "Lunch rota", "Printer paper is ordered monthly."),
      ]);

      await run();

      expect(compareModel.invoke).not.toHaveBeenCalled();
      expect(storeMock).toHaveBeenCalledTimes(1);
    });

    it("does not count a correction against the per-task limit", async () => {
      mockModel.invoke.mockResolvedValue({
        content: JSON.stringify({
          learnings: [
            { entity_type: "learning", confidence: 0.9, ...REPAIR },
            {
              entity_type: "learning",
              confidence: 0.9,
              title: "Visitor badges expire nightly",
              content: "Visitor badges stop working at midnight.",
            },
          ],
        }),
      });
      compareModel.invoke.mockResolvedValue(conflict());
      const { updateMock, storeMock } = memoryWith([hardwareNote()]);

      await run({ config: { maxLearningsPerTask: 1 } });

      expect(updateMock).toHaveBeenCalledTimes(1);
      expect(storeMock).toHaveBeenCalledTimes(1);
    });

    describe("a learning under the confidence bar", () => {
      const UNSURE = { ...REPAIR, confidence: 0.6 };

      it("corrects a note when the run saw it for itself, and is never stored", async () => {
        mockModel.invoke.mockResolvedValue(extractionResponse(UNSURE));
        compareModel.invoke.mockResolvedValue(conflict());
        const { updateMock, storeMock } = memoryWith([hardwareNote()]);
        const loggerInfo = jest.spyOn(logger, "info").mockImplementation();

        await run();

        expect(written(updateMock).nodeId).toBe("conv_hw");
        expect(storeMock).not.toHaveBeenCalled();
        expect(loggerInfo).toHaveBeenCalledWith(
          expect.objectContaining({ reason: "corrected-note" }),
          "[KnowledgeFormation] Skipped learning",
        );
        expect(loggerInfo).not.toHaveBeenCalledWith(
          expect.objectContaining({ reason: "below-confidence" }),
          "[KnowledgeFormation] Skipped learning",
        );
        loggerInfo.mockRestore();
      });

      it.each([
        ["the comparison finds no conflict", [{ pair: 1, verdict: "different" }]],
        ["the comparison says the note agrees", [{ pair: 1, verdict: "same" }]],
        ["the comparison gives no verdict", []],
      ])(
        "is skipped as below the bar, and not stored, when %s",
        async (_name, answers) => {
          mockModel.invoke.mockResolvedValue(extractionResponse(UNSURE));
          compareModel.invoke.mockResolvedValue(verdicts(...answers));
          const { updateMock, storeMock } = memoryWith([hardwareNote()]);
          const loggerInfo = jest.spyOn(logger, "info").mockImplementation();

          await run();

          expect(compareModel.invoke).toHaveBeenCalledTimes(1);
          expect(updateMock).not.toHaveBeenCalled();
          expect(storeMock).not.toHaveBeenCalled();
          expect(loggerInfo).toHaveBeenCalledWith(
            expect.objectContaining({
              title: REPAIR.title,
              reason: "below-confidence",
              confidence: 0.6,
            }),
            "[KnowledgeFormation] Skipped learning",
          );
          loggerInfo.mockRestore();
        },
      );

      it.each([["reported"], ["inferred"], [undefined]])(
        "is not looked up when its basis is %s",
        async (basis) => {
          mockModel.invoke.mockResolvedValue(
            extractionResponse({ ...UNSURE, basis }),
          );
          const searchMock = jest.fn(async () => emptySearchResponse());
          const { storeMock } = memoryWith([hardwareNote()], undefined, {
            searchEntities: searchMock as any,
          });

          await run();

          expect(searchMock).not.toHaveBeenCalled();
          expect(compareModel.invoke).not.toHaveBeenCalled();
          expect(storeMock).not.toHaveBeenCalled();
        },
      );

      it("is not looked up when the run used no tool", async () => {
        mockModel.invoke.mockResolvedValue(extractionResponse(UNSURE));
        const searchMock = jest.fn(async () => emptySearchResponse());
        memoryWith([hardwareNote()], undefined, {
          searchEntities: searchMock as any,
        });

        await run({
          messages: [
            new HumanMessage("Is printer B7 working?"),
            new AIMessage("I believe it was repaired."),
            new AIMessage("Yes, since March 3."),
          ],
        });

        expect(searchMock).not.toHaveBeenCalled();
        expect(compareModel.invoke).not.toHaveBeenCalled();
      });

      it("is looked up at most five times a run", async () => {
        mockModel.invoke.mockResolvedValue({
          content: JSON.stringify({
            learnings: Array.from({ length: 7 }, (_, n) => ({
              entity_type: "learning",
              ...UNSURE,
              content: `${REPAIR.content} Report ${n}.`,
            })),
          }),
        });
        const searchMock = jest.fn(async () => emptySearchResponse());
        const { storeMock } = memoryWith([], [], {
          searchEntities: searchMock as any,
        });

        await run();

        expect(searchMock).toHaveBeenCalledTimes(5);
        expect(storeMock).not.toHaveBeenCalled();
      });

      it("uses no slot of the per-task limit", async () => {
        mockModel.invoke.mockResolvedValue({
          content: JSON.stringify({
            learnings: [
              { entity_type: "learning", ...UNSURE },
              {
                entity_type: "learning",
                confidence: 0.9,
                title: "Visitor badges expire nightly",
                content: "Visitor badges stop working at midnight.",
              },
            ],
          }),
        });
        compareModel.invoke.mockResolvedValue(
          verdicts({ pair: 1, verdict: "different" }),
        );
        const { storeMock } = memoryWith([hardwareNote()]);

        await run({ config: { maxLearningsPerTask: 1 } });

        expect(storeMock).toHaveBeenCalledTimes(1);
        expect(storeMock.mock.calls[0]![0]).toEqual(
          expect.objectContaining({
            user_input: expect.stringContaining("Visitor badges"),
          }),
        );
      });
    });

    it("compares a note about one of the several things a long title names", async () => {
      mockModel.invoke.mockResolvedValue(
        extractionResponse({
          title:
            "Kitchen refit, car park resurfacing and lift repair all finished in March",
          content:
            "The kitchen refit, the car park resurfacing and the lift repair were all signed off in March.",
          basis: "observed",
        }),
      );
      compareModel.invoke.mockResolvedValue(verdicts());
      memoryWith([
        storedNote(
          "conv_works",
          "Building works",
          "The lift repair is waiting for a part from the maker.",
        ),
        storedNote(
          "conv_fees",
          "Parking fees",
          "A day in the car costs the same as a week on the bus.",
        ),
      ]);

      await run();

      expect(comparePrompt()).toContain("Stored note: Building works");
      expect(comparePrompt()).not.toContain("Parking fees");
    });

    describe("the search for stored notes", () => {
      const versions = Array.from({ length: 10 }, (_, n) => ({
        ...hardwareNote({ entity_type: "component_version" }),
        id: `conv_version${n}`,
      }));

      it("looks past the component versions and the notes out of use that come first", async () => {
        mockModel.invoke.mockResolvedValue(extractionResponse(REPAIR));
        compareModel.invoke.mockResolvedValue(conflict());
        const { updateMock, retrieveMock } = memoryWith([
          ...versions,
          { ...hardwareNote({ status: "archived" }), id: "conv_old" },
          hardwareNote(),
        ]);

        await run();

        expect(comparePrompt()).toContain("Pair 1");
        expect(comparePrompt()).not.toContain("Pair 2");
        expect(written(updateMock).nodeId).toBe("conv_hw");
        expect(
          new Set(retrieveMock.mock.calls.map(([req]) => req.nodeId)),
        ).toEqual(new Set(["conv_hw"]));
      });

      it("reads the closest ten notes that can be corrected, and no more", async () => {
        mockModel.invoke.mockResolvedValue(extractionResponse(REPAIR));
        memoryWith([
          ...Array.from({ length: 10 }, (_, n) =>
            storedNote(`conv_other${n}`, "Lunch rota", "Lunch is at noon."),
          ),
          hardwareNote(),
        ]);

        await run();

        expect(compareModel.invoke).not.toHaveBeenCalled();
      });

      it("sends memory one request for a learning, the size it always was", async () => {
        mockModel.invoke.mockResolvedValue(
          extractionResponse({ ...REPAIR, confidence: 0.6 }),
        );
        const searchMock = jest.fn(async () => emptySearchResponse());
        memoryWith([], [], { searchEntities: searchMock as any });

        await run();

        // Under the confidence bar nothing is stored, so the look-up is the
        // only search of the run.
        expect(searchMock.mock.calls).toEqual([
          [{ query: REPAIR.title, threshold: 0.3, limit: 40 }],
        ]);
      });
    });

    it("reports the comparison call's usage with the run's thread id", async () => {
      mockModel.invoke.mockResolvedValue(extractionResponse(REPAIR));
      compareModel.invoke.mockResolvedValue(verdicts());
      memoryWith([hardwareNote()]);

      await run();

      const options = compareModel.invoke.mock.calls[0]![1] as {
        callbacks: { name?: string; options?: { threadId?: string } }[];
      };
      expect(options.callbacks[0]?.name).toBe("usageEnvelopeCallbackHandler");
      expect(options.callbacks[0]?.options?.threadId).toBe("t1");
    });

    it("compares on the extraction model when no other model is given", async () => {
      mockModel.invoke
        .mockResolvedValueOnce(extractionResponse(REPAIR))
        .mockResolvedValueOnce(conflict());
      const { updateMock } = memoryWith([hardwareNote()]);

      await runOnce(
        createKnowledgeFormationMiddleware({ model: mockModel as any }),
        TASK_MESSAGES,
      );

      expect(mockModel.invoke).toHaveBeenCalledTimes(2);
      expect(updateMock).toHaveBeenCalledTimes(1);
    });
  });

  describe("where a stored note came from", () => {
    const RUN = { configurable: { thread_id: "t7", run_id: "r7" } };
    const REFUSAL_MESSAGES = [
      new HumanMessage("Why was my booking refused?"),
      new AIMessage("Let me check."),
      new ToolMessage("Booking refused: code 403", "tool_1"),
      new AIMessage("Refused, probably a members-only rule."),
    ];
    const GUESS = {
      entity_type: "decision",
      title: "Venue bookings need membership",
      content:
        "The venue only takes bookings from members, which is why the booking was refused.",
      confidence: 0.9,
    };

    /** Run one turn whose extractor returned this learning; return what was stored. */
    async function storedFrom(
      learning: Record<string, unknown>,
      messages: unknown[] = REFUSAL_MESSAGES,
    ) {
      mockModel.invoke.mockResolvedValue({
        content: JSON.stringify({
          learnings: [{ tags: ["booking"], priority: "medium", ...learning }],
        }),
      });
      const storeMock = storedResponseMock();
      _setMemoryAdapterForTests(
        makeStubAdapter({
          searchEntities: jest.fn(async () => emptySearchResponse()) as any,
          storeEntity: storeMock as any,
        }),
      );
      const middleware = createKnowledgeFormationMiddleware({
        model: mockModel as any,
      });
      await middleware.beforeAgent?.({ messages } as any, RUN as any);
      await middleware.afterAgent?.({ messages } as any, RUN as any);
      await jest.runAllTimersAsync();
      expect(storeMock).toHaveBeenCalledTimes(1);
      const request = (storeMock.mock.calls[0] as any[])[0] as {
        metadata: Record<string, any>;
      };
      return {
        ...request.metadata,
        custom: request.metadata.custom_metadata as Record<string, any>,
      };
    }

    it("stores a worked-out learning as unconfirmed, never as a decision, with a capped confidence", async () => {
      const stored = await storedFrom({
        ...GUESS,
        basis: "inferred",
        confirm_by: "the venue's booking terms",
      });

      expect(stored.entity_type).toBe("note");
      expect(stored.title).toBe("[unconfirmed] Venue bookings need membership");
      expect(stored.content).toContain("Unconfirmed");
      expect(stored.content).toContain("the venue's booking terms");
      expect(stored.content).toContain("only takes bookings from members");
      expect(stored.tags).toEqual(
        expect.arrayContaining(["unconfirmed", "auto-extracted"]),
      );
      expect(stored.custom.extraction_confidence).toBe(0.5);
      expect(stored.custom.basis).toBe("inferred");
      expect(stored.custom.proposed_type).toBe("decision");
      expect(stored.custom.origin).toEqual({
        thread_id: "t7",
        run_id: "r7",
      });
    });

    it("stores an observed learning with its confidence, type and title", async () => {
      const stored = await storedFrom({
        ...GUESS,
        title: "Booking refused with code 403",
        content: "The booking was refused with code 403.",
        basis: "observed",
      });

      expect(stored.entity_type).toBe("decision");
      expect(stored.title).toBe("Booking refused with code 403");
      expect(stored.content).toBe("The booking was refused with code 403.");
      expect(stored.tags).not.toContain("unconfirmed");
      expect(stored.custom.extraction_confidence).toBe(0.9);
      expect(stored.custom.basis).toBe("observed");
      expect(stored.custom.origin).toEqual({
        thread_id: "t7",
        run_id: "r7",
      });
    });

    it("keeps who reported a reported learning", async () => {
      const stored = await storedFrom({
        ...GUESS,
        title: "Venue takes members only",
        content: "Dana said the venue takes bookings from members only.",
        basis: "reported",
        source: "Dana, the venue's manager",
      });

      expect(stored.title).toBe("Venue takes members only");
      expect(stored.custom.basis).toBe("reported");
      expect(stored.custom.reported_by).toBe("Dana, the venue's manager");
      expect(stored.custom.extraction_confidence).toBe(0.9);
    });

    it("never treats a learning with no basis as observed", async () => {
      const stored = await storedFrom({ ...GUESS });

      expect(stored.title).toBe("[unconfirmed] Venue bookings need membership");
      expect(stored.entity_type).toBe("note");
      expect(stored.custom.basis).toBe("unspecified");
      expect(stored.custom.extraction_confidence).toBe(0.5);
    });

    it("does not take an observed claim at its word in a run that called no tool", async () => {
      const stored = await storedFrom({ ...GUESS, basis: "observed" }, [
        new HumanMessage("Why?"),
        new AIMessage("Let me think."),
        new AIMessage("Maybe members only."),
      ]);

      expect(stored.title).toMatch(/^\[unconfirmed\] /);
      expect(stored.custom.basis).toBe("unspecified");
    });

    it("still skips an unconfirmed note whose title matches a stored one", async () => {
      mockModel.invoke.mockResolvedValue({
        content: JSON.stringify({
          learnings: [{ ...GUESS, basis: "inferred" }],
        }),
      });
      const storeMock = storedResponseMock();
      _setMemoryAdapterForTests(
        makeStubAdapter({
          searchEntities: jest.fn(async () => ({
            ...emptySearchResponse(),
            results: [
              searchHit(
                "conv_old",
                "[unconfirmed] Venue bookings need membership",
                "Unconfirmed: worked out.",
              ),
            ],
          })) as any,
          storeEntity: storeMock as any,
        }),
      );
      const middleware = createKnowledgeFormationMiddleware({
        model: mockModel as any,
        reconcileModel: { invoke: jest.fn() } as any,
      });
      await middleware.beforeAgent?.({ messages: REFUSAL_MESSAGES } as any);
      await middleware.afterAgent?.({ messages: REFUSAL_MESSAGES } as any);
      await jest.runAllTimersAsync();

      expect(storeMock).not.toHaveBeenCalled();
    });

    it("lets only an observed learning correct a stored note", async () => {
      const compare = {
        invoke: jest.fn(async () => ({
          content: JSON.stringify({
            verdicts: [
              {
                pair: 1,
                verdict: "conflict",
                old_text: "Booking is open to everyone.",
                new_text: "Booking is for members only.",
              },
            ],
          }),
        })),
      };
      const note = {
        id: "conv_rules",
        type: "Conversation",
        properties: {
          user_input: "[note] Venue booking rules",
          agent_output: "Booking is open to everyone.",
          metadata: {
            entity_type: "note",
            title: "Venue booking rules",
            status: "active",
          },
        },
      };
      const attempt = async (basis: string) => {
        mockModel.invoke.mockResolvedValue({
          content: JSON.stringify({
            learnings: [
              {
                entity_type: "learning",
                title: "Venue booking rules are members only",
                content: "Booking is for members only at the venue.",
                confidence: 0.9,
                basis,
              },
            ],
          }),
        });
        const update = jest.fn(async (req: { nodeId: string }) => ({
          id: req.nodeId,
          type: "Conversation",
          properties: {},
          version: 2,
          changed_fields: ["content"],
        }));
        _setMemoryAdapterForTests(
          makeStubAdapter({
            searchEntities: jest.fn(async () => ({
              ...emptySearchResponse(),
              results: [note],
            })) as any,
            retrieveEntity: jest.fn(async () => note) as any,
            updateEntity: update as any,
            storeEntity: storedResponseMock() as any,
          }),
        );
        const middleware = createKnowledgeFormationMiddleware({
          model: mockModel as any,
          reconcileModel: compare as any,
        });
        await middleware.beforeAgent?.({ messages: REFUSAL_MESSAGES } as any);
        await middleware.afterAgent?.({ messages: REFUSAL_MESSAGES } as any);
        await jest.runAllTimersAsync();
        return update;
      };

      expect(await attempt("inferred")).not.toHaveBeenCalled();
      expect(await attempt("reported")).not.toHaveBeenCalled();
      expect(await attempt("observed")).toHaveBeenCalledTimes(1);
    });

    describe("confirming an unconfirmed note", () => {
      const UNCONFIRMED_NOTE = {
        id: "conv_guess",
        type: "Conversation",
        properties: {
          user_input: "[note] [unconfirmed] Venue bookings need membership",
          agent_output:
            "Unconfirmed: worked out by the agent, not seen in a tool result or told by anyone. To confirm: the venue's booking terms.\n\nThe venue only takes bookings from members.",
          metadata: {
            entity_type: "note",
            title: "[unconfirmed] Venue bookings need membership",
            status: "active",
            tags: ["booking", "unconfirmed", "auto-extracted"],
            custom_metadata: {
              basis: "inferred",
              extraction_confidence: 0.5,
              origin: { thread_id: "t1", run_id: "r1" },
            },
          },
        },
      };
      const COMPARE_SAME = {
        invoke: jest.fn(async () => ({
          content: JSON.stringify({ verdicts: [{ pair: 1, verdict: "same" }] }),
        })),
      };

      /** Run one turn against the stored guess; return the update it made, if any. */
      async function runAgainstGuess(
        learning: Record<string, unknown>,
        reconcileModel: unknown,
        adapter: Partial<IGraphMemoryAdapter> = {},
        afterUpdate?: unknown,
      ) {
        mockModel.invoke.mockResolvedValue({
          content: JSON.stringify({
            learnings: [
              {
                entity_type: "learning",
                tags: ["booking"],
                priority: "medium",
                confidence: 0.9,
                ...learning,
              },
            ],
          }),
        });
        let updated = false;
        const update = jest.fn(async (req: { nodeId: string }) => {
          updated = true;
          return {
            id: req.nodeId,
            type: "Conversation",
            properties: {},
            version: 2,
            changed_fields: ["content"],
          };
        });
        const storeMock = storedResponseMock();
        _setMemoryAdapterForTests(
          makeStubAdapter({
            searchEntities: jest.fn(async () => ({
              ...emptySearchResponse(),
              results: [UNCONFIRMED_NOTE],
            })) as any,
            retrieveEntity: jest.fn(async () =>
              updated && afterUpdate ? afterUpdate : UNCONFIRMED_NOTE,
            ) as any,
            updateEntity: update as any,
            storeEntity: storeMock as any,
            ...adapter,
          }),
        );
        const middleware = createKnowledgeFormationMiddleware({
          model: mockModel as any,
          reconcileModel: reconcileModel as any,
        });
        await middleware.beforeAgent?.(
          { messages: REFUSAL_MESSAGES } as any,
          RUN as any,
        );
        await middleware.afterAgent?.(
          { messages: REFUSAL_MESSAGES } as any,
          RUN as any,
        );
        await jest.runAllTimersAsync();
        expect(storeMock).not.toHaveBeenCalled();
        return update;
      }

      it("promotes the note when an observed learning repeats it", async () => {
        const update = await runAgainstGuess(
          {
            title: "Venue bookings need membership",
            content: "The venue's terms say bookings are for members only.",
            basis: "observed",
          },
          COMPARE_SAME,
        );

        expect(update).toHaveBeenCalledTimes(1);
        const sent = (update.mock.calls[0] as any[])[0] as {
          properties: Record<string, any>;
        };
        const meta = sent.properties;
        expect(meta.title).toBe("Venue bookings need membership");
        expect(meta.content).toBe(
          "The venue only takes bookings from members.",
        );
        expect(meta.tags).toEqual(["booking", "auto-extracted"]);
        expect(meta.custom_metadata).toEqual(
          expect.objectContaining({
            basis: "observed",
            extraction_confidence: 0.9,
            confirmed_in: { thread_id: "t7", run_id: "r7" },
          }),
        );
      });

      it("promotes the note when an observed learning corrects it", async () => {
        const update = await runAgainstGuess(
          {
            title: "Venue bookings need membership",
            content: "The venue takes bookings from anyone over 18.",
            basis: "observed",
          },
          {
            invoke: jest.fn(async () => ({
              content: JSON.stringify({
                verdicts: [
                  {
                    pair: 1,
                    verdict: "conflict",
                    old_text: "The venue only takes bookings from members.",
                    new_text: "The venue takes bookings from anyone over 18.",
                  },
                ],
              }),
            })),
          },
        );

        const bodies = update.mock.calls.map(
          (call) => (call as any[])[0].properties as Record<string, any>,
        );
        expect(bodies).toHaveLength(2);
        expect(bodies[0].content).toContain("anyone over 18");
        expect(bodies[1].title).toBe("Venue bookings need membership");
        expect(bodies[1].tags).not.toContain("unconfirmed");
        expect(bodies[1].custom_metadata.basis).toBe("observed");
      });

      it("does not promote the note when the correction renames it", async () => {
        const update = await runAgainstGuess(
          {
            title: "Venue bookings need membership",
            content: "The venue takes bookings from anyone over 18.",
            basis: "observed",
          },
          {
            invoke: jest.fn(async () => ({
              content: JSON.stringify({
                verdicts: [
                  {
                    pair: 1,
                    verdict: "conflict",
                    old_text: "The venue only takes bookings from members.",
                    new_text: "The venue takes bookings from anyone over 18.",
                    new_title: "Venue bookings need an adult",
                  },
                ],
              }),
            })),
          },
        );

        expect(update).toHaveBeenCalledTimes(1);
        const sent = (update.mock.calls[0] as any[])[0] as {
          properties: Record<string, any>;
        };
        expect(sent.properties.title).toBe("Venue bookings need an adult");
        expect(sent.properties.content).toContain("anyone over 18");
        expect(sent.properties.custom_metadata.basis).toBe("inferred");
      });

      it("promotes every unconfirmed note the learning restates", async () => {
        const second = {
          ...UNCONFIRMED_NOTE,
          id: "conv_guess_2",
          properties: {
            ...UNCONFIRMED_NOTE.properties,
            user_input:
              "[note] [unconfirmed] Venue booking requires membership",
            metadata: {
              ...UNCONFIRMED_NOTE.properties.metadata,
              title: "[unconfirmed] Venue booking requires membership",
            },
          },
        };
        const update = await runAgainstGuess(
          {
            title: "Refused venue booking needs membership",
            content: "The venue only takes bookings from members.",
            basis: "observed",
          },
          {
            invoke: jest.fn(async () => ({
              content: JSON.stringify({
                verdicts: [
                  { pair: 1, verdict: "same" },
                  { pair: 2, verdict: "same" },
                ],
              }),
            })),
          },
          {
            searchEntities: jest.fn(async () => ({
              ...emptySearchResponse(),
              results: [UNCONFIRMED_NOTE, second],
            })) as any,
            retrieveEntity: jest.fn(async (req: { nodeId: string }) =>
              req.nodeId === "conv_guess_2" ? second : UNCONFIRMED_NOTE,
            ) as any,
            findSimilarEntities: jest.fn(async () => ({ results: [] })) as any,
          },
        );

        const ids = update.mock.calls.map(
          (call) => (call as any[])[0].nodeId,
        );
        expect(ids.sort()).toEqual(["conv_guess", "conv_guess_2"]);
        for (const call of update.mock.calls) {
          const sent = (call as any[])[0] as {
            properties: Record<string, any>;
          };
          expect(sent.properties.custom_metadata.basis).toBe("observed");
          expect(sent.properties.title).not.toContain("[unconfirmed]");
        }
      });

      it("promotes the note matched by title and every other note judged the same", async () => {
        const second = {
          ...UNCONFIRMED_NOTE,
          id: "conv_guess_2",
          properties: {
            ...UNCONFIRMED_NOTE.properties,
            user_input:
              "[note] [unconfirmed] Venue booking requires membership",
            metadata: {
              ...UNCONFIRMED_NOTE.properties.metadata,
              title: "[unconfirmed] Venue booking requires membership",
            },
          },
        };
        const update = await runAgainstGuess(
          {
            title: "Venue bookings need membership",
            content: "The venue only takes bookings from members.",
            basis: "observed",
          },
          {
            invoke: jest.fn(async () => ({
              content: JSON.stringify({
                verdicts: [
                  { pair: 1, verdict: "same" },
                  { pair: 2, verdict: "same" },
                ],
              }),
            })),
          },
          {
            searchEntities: jest.fn(async () => ({
              ...emptySearchResponse(),
              results: [UNCONFIRMED_NOTE, second],
            })) as any,
            retrieveEntity: jest.fn(async (req: { nodeId: string }) =>
              req.nodeId === "conv_guess_2" ? second : UNCONFIRMED_NOTE,
            ) as any,
            findSimilarEntities: jest.fn(async () => ({ results: [] })) as any,
          },
        );

        const ids = update.mock.calls.map(
          (call) => (call as any[])[0].nodeId,
        );
        expect(ids.sort()).toEqual(["conv_guess", "conv_guess_2"]);
        for (const call of update.mock.calls) {
          const sent = (call as any[])[0] as {
            properties: Record<string, any>;
          };
          expect(sent.properties.custom_metadata.basis).toBe("observed");
        }
      });

      it("does not promote the note when an inferred learning repeats it", async () => {
        const update = await runAgainstGuess(
          {
            title: "Venue bookings need membership",
            content: "Probably members only.",
            basis: "inferred",
          },
          COMPARE_SAME,
        );

        expect(update).not.toHaveBeenCalled();
      });

      describe("a learning whose title differs from the note's", () => {
        const OTHER = {
          title: "Booking refused for lack of membership",
          content: "The venue only takes bookings from members.",
        };
        const NO_VERDICT = {
          invoke: jest.fn(async () => ({
            content: JSON.stringify({ verdicts: [] }),
          })),
        };
        const noScore = {
          findSimilarEntities: jest.fn(async () => ({ results: [] })) as any,
        };
        const scoredMatch = {
          findSimilarEntities: jest.fn(async () => ({
            results: [{ id: "conv_guess", similarity: 0.95 }],
          })) as any,
        };

        it("does not promote the note when an inferred learning is judged the same", async () => {
          const update = await runAgainstGuess(
            { ...OTHER, basis: "inferred" },
            COMPARE_SAME,
            noScore,
          );
          expect(update).not.toHaveBeenCalled();
        });

        it("promotes the note once when an observed learning is judged the same", async () => {
          const update = await runAgainstGuess(
            { ...OTHER, basis: "observed" },
            COMPARE_SAME,
            noScore,
          );
          expect(update).toHaveBeenCalledTimes(1);
          const sent = (update.mock.calls[0] as any[])[0] as {
            nodeId: string;
            properties: Record<string, any>;
          };
          expect(sent.nodeId).toBe("conv_guess");
          expect(sent.properties.custom_metadata.basis).toBe("observed");
        });

        it("skips a score match without promoting it when no comparison names the note", async () => {
          const update = await runAgainstGuess(
            { ...OTHER, basis: "observed" },
            NO_VERDICT,
            scoredMatch,
          );
          expect(update).not.toHaveBeenCalled();
        });

        it("promotes a score match once when the comparison says the note is the same", async () => {
          const update = await runAgainstGuess(
            { ...OTHER, basis: "observed" },
            COMPARE_SAME,
            scoredMatch,
          );
          expect(update).toHaveBeenCalledTimes(1);
          const sent = (update.mock.calls[0] as any[])[0] as {
            nodeId: string;
          };
          expect(sent.nodeId).toBe("conv_guess");
        });

        it("promotes a note the comparison calls the same even when the score match was not compared", async () => {
          const second = {
            ...UNCONFIRMED_NOTE,
            id: "conv_guess_2",
            properties: {
              ...UNCONFIRMED_NOTE.properties,
              user_input:
                "[note] [unconfirmed] Venue booking requires membership",
              metadata: {
                ...UNCONFIRMED_NOTE.properties.metadata,
                title: "[unconfirmed] Venue booking requires membership",
              },
            },
          };
          const update = await runAgainstGuess(
            { ...OTHER, basis: "observed" },
            {
              invoke: jest.fn(async () => ({
                content: JSON.stringify({
                  verdicts: [{ pair: 2, verdict: "same" }],
                }),
              })),
            },
            {
              ...scoredMatch,
              searchEntities: jest.fn(async () => ({
                ...emptySearchResponse(),
                results: [UNCONFIRMED_NOTE, second],
              })) as any,
              retrieveEntity: jest.fn(async (req: { nodeId: string }) =>
                req.nodeId === "conv_guess_2" ? second : UNCONFIRMED_NOTE,
              ) as any,
            },
          );
          expect(update).toHaveBeenCalledTimes(1);
          const sent = (update.mock.calls[0] as any[])[0] as {
            nodeId: string;
          };
          expect(sent.nodeId).toBe("conv_guess_2");
        });
      });

      it("strips the caution line from the corrected content when a correction promotes the note", async () => {
        const corrected = {
          ...UNCONFIRMED_NOTE,
          properties: {
            ...UNCONFIRMED_NOTE.properties,
            agent_output:
              "Unconfirmed: worked out by the agent, not seen in a tool result or told by anyone. To confirm: the venue's booking terms.\n\nThe venue takes bookings from anyone over 18.",
          },
        };
        const update = await runAgainstGuess(
          {
            title: "Venue bookings need membership",
            content: "The venue takes bookings from anyone over 18.",
            basis: "observed",
          },
          {
            invoke: jest.fn(async () => ({
              content: JSON.stringify({
                verdicts: [
                  {
                    pair: 1,
                    verdict: "conflict",
                    old_text: "The venue only takes bookings from members.",
                    new_text: "The venue takes bookings from anyone over 18.",
                  },
                ],
              }),
            })),
          },
          {},
          corrected,
        );
        const bodies = update.mock.calls.map(
          (call) => (call as any[])[0].properties as Record<string, any>,
        );
        expect(bodies).toHaveLength(2);
        expect(bodies[1].content).toBe(
          "The venue takes bookings from anyone over 18.",
        );
      });
    });

    it("strips only the unconfirmed label when comparing titles", () => {
      expect(normalizeTitle("[unconfirmed] Venue bookings")).toBe(
        normalizeTitle("Venue bookings"),
      );
      expect(normalizeTitle("Unconfirmed reports of a closure")).not.toBe(
        normalizeTitle("Reports of a closure"),
      );
      expect(normalizeTitle("[draft] Venue bookings")).not.toBe(
        normalizeTitle("Venue bookings"),
      );
    });
  });

  describe("outcome logging", () => {
    it("logs at info when nothing was extracted", async () => {
      mockModel.invoke.mockResolvedValue({
        content: JSON.stringify({ learnings: [] }),
      });
      const loggerInfo = jest.spyOn(logger, "info").mockImplementation();
      _setMemoryAdapterForTests(makeStubAdapter());

      await runOnce(
        createKnowledgeFormationMiddleware({ model: mockModel as any }),
        TASK_MESSAGES,
      );

      expect(loggerInfo).toHaveBeenCalledWith(
        expect.any(Object),
        "[KnowledgeFormation] No learnings extracted",
      );
      loggerInfo.mockRestore();
    });

    it("logs at info when a learning is below the confidence bar", async () => {
      mockModel.invoke.mockResolvedValue(
        extractionResponse({
          title: "A weak guess",
          content: "Maybe.",
          confidence: 0.2,
        }),
      );
      const storeMock = storedResponseMock();
      const loggerInfo = jest.spyOn(logger, "info").mockImplementation();
      _setMemoryAdapterForTests(
        makeStubAdapter({ storeEntity: storeMock as any }),
      );

      await runOnce(
        createKnowledgeFormationMiddleware({ model: mockModel as any }),
        TASK_MESSAGES,
      );

      expect(storeMock).not.toHaveBeenCalled();
      expect(loggerInfo).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "A weak guess",
          reason: "below-confidence",
          confidence: 0.2,
        }),
        "[KnowledgeFormation] Skipped learning",
      );
      loggerInfo.mockRestore();
    });
  });

  describe("learning validation", () => {
    /** A model reply carrying these learnings verbatim. */
    function rawExtraction(learnings: unknown[]) {
      return { content: JSON.stringify({ learnings }) };
    }

    it("skips a learning with no entity_type before checking for duplicates", async () => {
      mockModel.invoke.mockResolvedValue(
        rawExtraction([
          {
            title: "No type",
            content: "The model left it out.",
            confidence: 0.9,
          },
        ]),
      );
      const storeMock = storedResponseMock();
      const searchMock = jest.fn(async () => emptySearchResponse());
      const loggerInfo = jest.spyOn(logger, "info").mockImplementation();
      _setMemoryAdapterForTests(
        makeStubAdapter({
          searchEntities: searchMock as any,
          storeEntity: storeMock as any,
        }),
      );

      await runOnce(
        createKnowledgeFormationMiddleware({ model: mockModel as any }),
        TASK_MESSAGES,
      );

      expect(storeMock).not.toHaveBeenCalled();
      expect(searchMock).not.toHaveBeenCalled();
      expect(loggerInfo).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "No type",
          reason: "invalid",
          fields: ["entity_type"],
        }),
        "[KnowledgeFormation] Skipped learning",
      );
      loggerInfo.mockRestore();
    });

    it("skips a learning whose entity_type is not one the store accepts, naming the value", async () => {
      mockModel.invoke.mockResolvedValue(
        rawExtraction([
          {
            entity_type: "insight",
            title: "Unknown type",
            content: "Not one of the four.",
            confidence: 0.9,
          },
        ]),
      );
      const storeMock = storedResponseMock();
      const loggerInfo = jest.spyOn(logger, "info").mockImplementation();
      _setMemoryAdapterForTests(
        makeStubAdapter({ storeEntity: storeMock as any }),
      );

      await runOnce(
        createKnowledgeFormationMiddleware({ model: mockModel as any }),
        TASK_MESSAGES,
      );

      expect(storeMock).not.toHaveBeenCalled();
      expect(loggerInfo).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Unknown type",
          reason: "invalid",
          fields: ["entity_type"],
          entityType: "insight",
        }),
        "[KnowledgeFormation] Skipped learning",
      );
      loggerInfo.mockRestore();
    });

    it("does not count an invalid learning against the per-task limit", async () => {
      process.env.KNOWLEDGE_FORMATION_MAX_LEARNINGS = "1";
      resetConfig();
      mockModel.invoke.mockResolvedValue(
        rawExtraction([
          { title: "Invalid first", content: "No type.", confidence: 0.9 },
          {
            entity_type: "decision",
            title: "Valid second",
            content: "Ship on Thursdays.",
            confidence: 0.9,
          },
        ]),
      );
      const storeMock = storedResponseMock();
      _setMemoryAdapterForTests(
        makeStubAdapter({
          searchEntities: jest.fn(async () => emptySearchResponse()) as any,
          storeEntity: storeMock as any,
        }),
      );

      await runOnce(
        createKnowledgeFormationMiddleware({ model: mockModel as any }),
        TASK_MESSAGES,
      );

      expect(storeMock).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(storeMock.mock.calls[0]![0])).toContain(
        "Valid second",
      );
    });

    it("skips a learning whose title is not a string as empty", async () => {
      mockModel.invoke.mockResolvedValue(
        rawExtraction([
          { entity_type: "note", title: 42, content: "Body.", confidence: 0.9 },
        ]),
      );
      const storeMock = storedResponseMock();
      const loggerInfo = jest.spyOn(logger, "info").mockImplementation();
      _setMemoryAdapterForTests(
        makeStubAdapter({ storeEntity: storeMock as any }),
      );

      await runOnce(
        createKnowledgeFormationMiddleware({ model: mockModel as any }),
        TASK_MESSAGES,
      );

      expect(storeMock).not.toHaveBeenCalled();
      expect(loggerInfo).toHaveBeenCalledWith(
        expect.objectContaining({ reason: "empty" }),
        "[KnowledgeFormation] Skipped learning",
      );
      loggerInfo.mockRestore();
    });

    it("names the learning when storing it fails", async () => {
      mockModel.invoke.mockResolvedValue(
        extractionResponse({
          title: "Store will fail",
          content: "The adapter rejects.",
        }),
      );
      const loggerError = jest.spyOn(logger, "error").mockImplementation();
      _setMemoryAdapterForTests(
        makeStubAdapter({
          searchEntities: jest.fn(async () => emptySearchResponse()) as any,
          storeEntity: jest.fn(async () => {
            throw new Error("memory unavailable");
          }) as any,
        }),
      );

      await runOnce(
        createKnowledgeFormationMiddleware({ model: mockModel as any }),
        TASK_MESSAGES,
      );

      expect(loggerError).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Store will fail",
          entityType: "learning",
          errorMessage: "memory unavailable",
        }),
        "[KnowledgeFormation] Storage error",
      );
      loggerError.mockRestore();
    });
  });

  describe("extraction input", () => {
    /** The user prompt handed to the extraction model. */
    function extractionPrompt(): string {
      const sent = mockModel.invoke.mock.calls[0]![0] as { content: string }[];
      return sent[1]!.content;
    }

    it("covers the current run, not the start of a long thread", async () => {
      mockModel.invoke.mockResolvedValue({
        content: JSON.stringify({ learnings: [] }),
      });
      _setMemoryAdapterForTests(makeStubAdapter());

      const history = [
        new HumanMessage({ content: "OLD TOPIC from last week", id: "h1" }),
        new AIMessage({ content: "OLD REPLY", id: "a1" }),
      ];
      const arrived = new HumanMessage({
        id: "h2",
        content:
          '<room-message from="dana" source="member" requested-by="member">\n' +
          "A member of this room. Help them.\n" +
          "The launch moved to March 3.\n" +
          "</room-message>",
      });
      const reply = new AIMessage({
        id: "a2",
        content: [{ type: "text", text: "Noted, March 3." }],
      });

      await runOnce(
        createKnowledgeFormationMiddleware({ model: mockModel as any }),
        [...history, arrived, reply],
        [...history, arrived],
      );

      const prompt = extractionPrompt();
      expect(prompt).toContain("dana (member): The launch moved to March 3.");
      expect(prompt).toContain("[ai]: Noted, March 3.");
      expect(prompt).not.toContain("OLD TOPIC");
      expect(prompt).not.toContain("OLD REPLY");
      // The envelope and its fixed first line are not conversation.
      expect(prompt).not.toContain("room-message");
      expect(prompt).not.toContain("A member of this room");
    });

    it("gives the run's final answer more room than any other message", async () => {
      mockModel.invoke.mockResolvedValue({
        content: JSON.stringify({ learnings: [] }),
      });
      _setMemoryAdapterForTests(makeStubAdapter());

      const early = `EARLY-START ${"e".repeat(700)} EARLY-END`;
      const answer = `ANSWER-START ${"a".repeat(3000)} ANSWER-MIDDLE ${"b".repeat(4200)} ANSWER-END`;
      const short = `SHORT-START ${"s".repeat(900)} SHORT-END`;

      await runOnce(
        createKnowledgeFormationMiddleware({ model: mockModel as any }),
        [
          new HumanMessage("Check the four things and report."),
          new AIMessage(early),
          new ToolMessage("ok", "tool_1"),
          new AIMessage(answer),
        ],
      );
      const long = extractionPrompt();
      expect(long).toContain("EARLY-START");
      expect(long).not.toContain("EARLY-END");
      expect(long).toContain("ANSWER-START");
      expect(long).toContain("ANSWER-END");
      expect(long).not.toContain("ANSWER-MIDDLE");

      mockModel.invoke.mockClear();
      await runOnce(
        createKnowledgeFormationMiddleware({ model: mockModel as any }),
        [
          new HumanMessage("Check and report."),
          new ToolMessage("ok", "tool_1"),
          new AIMessage(short),
        ],
      );
      // An answer under the limit is handed over whole.
      expect(extractionPrompt()).toContain("SHORT-END");
    });

    it("keeps an attached file's name and drops where it is stored", async () => {
      mockModel.invoke.mockResolvedValue({
        content: JSON.stringify({ learnings: [] }),
      });
      _setMemoryAdapterForTests(makeStubAdapter());

      const arrived = new HumanMessage({
        id: "h1",
        content: [
          { type: "text", text: "Summarise the Q3 numbers." },
          {
            type: "text",
            text: '<attached-file name="Q3 &amp; Q4.csv" mime="text/csv" size="2048" path="/Users/dana/.host/inbox/9f.csv"/>',
          },
        ],
      });
      const working = new AIMessage({ id: "a1", content: "Reading the file." });
      const reply = new AIMessage({ id: "a2", content: "Revenue rose 4%." });

      await runOnce(
        createKnowledgeFormationMiddleware({ model: mockModel as any }),
        [arrived, working, reply],
        [arrived],
      );

      const prompt = extractionPrompt();
      expect(prompt).toContain("Summarise the Q3 numbers.");
      expect(prompt).toContain("[attached file: Q3 & Q4.csv]");
      expect(prompt).not.toContain("attached-file");
      expect(prompt).not.toContain("/Users/dana");
    });

    it("leaves out context the host attached to a tool result", async () => {
      mockModel.invoke.mockResolvedValue({
        content: JSON.stringify({ learnings: [] }),
      });
      _setMemoryAdapterForTests(makeStubAdapter());

      await runOnce(
        createKnowledgeFormationMiddleware({ model: mockModel as any }),
        [
          new HumanMessage("Find the retry setting"),
          new AIMessage("Searching"),
          new ToolMessage(
            '2 matches\n\n<host-context source="memory" kind="memory">\n' +
              "Retrieved from shared memory.\nAN OLD MEMORY ENTRY\n</host-context>",
            "tool_1",
          ),
          new AIMessage("It is in config.ts"),
        ],
      );

      const prompt = extractionPrompt();
      expect(prompt).toContain("[tool]: 2 matches");
      expect(prompt).not.toContain("AN OLD MEMORY ENTRY");
    });

    it("falls back to the whole thread when the run start is unknown", async () => {
      mockModel.invoke.mockResolvedValue({
        content: JSON.stringify({ learnings: [] }),
      });
      _setMemoryAdapterForTests(makeStubAdapter());
      const middleware = createKnowledgeFormationMiddleware({
        model: mockModel as any,
      });

      // No beforeAgent call: nothing marked where the run began.
      await middleware.afterAgent?.({ messages: TASK_MESSAGES } as any);
      await jest.runAllTimersAsync();

      expect(extractionPrompt()).toContain("How do I fix this bug?");
    });
  });

  describe("outcome tracking (adapter path)", () => {
    it("reads then updates tracked learnings via the adapter", async () => {
      // model.invoke is used by both extraction and outcome evaluation;
      // returning an outcome response yields no learnings (so no store),
      // and a fulfilled outcome for the critic.
      mockModel.invoke.mockResolvedValue({
        content: JSON.stringify({
          fulfilled: true,
          tool_errors: [],
          confidence: 0.9,
        }),
      });

      const retrieveMock = jest.fn(async () => ({
        id: "entity-1",
        type: "Conversation",
        properties: {
          metadata: {
            success_count: 1,
            failure_count: 0,
            application_history: [],
          },
        },
      })) as unknown as jest.Mock;
      const updateMock = jest.fn(async () => ({
        id: "entity-1",
        type: "Conversation",
        properties: {},
        version: 2,
        changed_fields: ["success_count"],
      })) as unknown as jest.Mock;
      const adapter = makeStubAdapter({
        retrieveEntity: retrieveMock as any,
        updateEntity: updateMock as any,
      });
      _setMemoryAdapterForTests(adapter);

      // Track an entity under the task id derived from the run config.
      trackPatternRetrieval(["entity-1"], "task_t1");

      const middleware = createKnowledgeFormationMiddleware({
        model: mockModel as any,
      });

      const state = {
        messages: [
          new HumanMessage("Do the thing"),
          new AIMessage("Working on it"),
          new ToolMessage("done", "tool_1"),
          new AIMessage("Completed"),
        ],
      };

      await middleware.beforeAgent?.({});
      await middleware.afterAgent?.(state as any, {
        configurable: { thread_id: "t1" },
      } as any);

      await jest.runAllTimersAsync();

      expect(retrieveMock).toHaveBeenCalledWith({ nodeId: "entity-1" });
      expect(updateMock).toHaveBeenCalledTimes(1);
      const updateReq = updateMock.mock.calls[0]![0] as {
        nodeId: string;
        properties: { metadata: Record<string, unknown> };
      };
      expect(updateReq.nodeId).toBe("entity-1");
      // Only the changed counter keys are sent (merge preserves the rest).
      expect(updateReq.properties.metadata).toEqual(
        expect.objectContaining({
          success_count: expect.any(Number),
          failure_count: expect.any(Number),
          success_rate: expect.any(Number),
          last_applied_at: expect.any(String),
          application_history: expect.any(Array),
        }),
      );
    });
  });

  describe("usage reporting for side model calls", () => {
    type Handler = { name?: string; options?: { threadId?: string } };
    const handlersOf = () =>
      mockModel.invoke.mock.calls.map(
        (c) => (c[1] as { callbacks?: Handler[] } | undefined)?.callbacks?.[0],
      );

    it("passes a usage callback handler, carrying the run's thread id, to the extraction and critic calls", async () => {
      mockModel.invoke.mockResolvedValue({
        content: JSON.stringify({ learnings: [] }),
      });
      _setMemoryAdapterForTests(makeStubAdapter());
      trackPatternRetrieval(["entity-1"], "task_t9");

      const middleware = createKnowledgeFormationMiddleware({
        model: mockModel as any,
      });
      await middleware.beforeAgent?.({ messages: TASK_MESSAGES } as any, {
        configurable: { thread_id: "t9" },
      } as any);
      await middleware.afterAgent?.({ messages: TASK_MESSAGES } as any, {
        configurable: { thread_id: "t9" },
      } as any);
      await jest.runAllTimersAsync();

      // One extraction call and one critic call.
      const handlers = handlersOf();
      expect(handlers).toHaveLength(2);
      for (const h of handlers) {
        expect(h?.name).toBe("usageEnvelopeCallbackHandler");
        expect(h?.options?.threadId).toBe("t9");
      }
    });

    it("attaches the handler without inventing a thread id when the run config has none", async () => {
      mockModel.invoke.mockResolvedValue({
        content: JSON.stringify({ learnings: [] }),
      });
      _setMemoryAdapterForTests(makeStubAdapter());

      const middleware = createKnowledgeFormationMiddleware({
        model: mockModel as any,
      });
      await middleware.beforeAgent?.({ messages: TASK_MESSAGES } as any);
      await middleware.afterAgent?.({ messages: TASK_MESSAGES } as any);
      await jest.runAllTimersAsync();

      const handlers = handlersOf();
      expect(handlers).toHaveLength(1);
      expect(handlers[0]?.name).toBe("usageEnvelopeCallbackHandler");
      expect(handlers[0]?.options?.threadId).toBeUndefined();
    });
  });

  describe("config wiring", () => {
    it("should apply confidence threshold config", () => {
      const middleware = createKnowledgeFormationMiddleware({
        model: mockModel as any,
        config: { minConfidence: 0.7, maxLearningsPerTask: 10 },
      });
      expect(middleware.name).toBe("knowledgeFormationMiddleware");
    });

    it("should apply maxLearningsPerTask config", () => {
      const middleware = createKnowledgeFormationMiddleware({
        model: mockModel as any,
        config: { maxLearningsPerTask: 2 },
      });
      expect(middleware.name).toBe("knowledgeFormationMiddleware");
    });

    it("should apply deduplication threshold config", () => {
      const middleware = createKnowledgeFormationMiddleware({
        model: mockModel as any,
        config: { deduplicationThreshold: 0.95, debugLogging: true },
      });
      expect(middleware.name).toBe("knowledgeFormationMiddleware");
    });

    it("should handle errors without throwing", async () => {
      const middleware = createKnowledgeFormationMiddleware({
        model: mockModel as any,
      });

      const state = {
        messages: [
          new HumanMessage("test"),
          new AIMessage("response"),
          new HumanMessage("follow up"),
          new AIMessage("another response"),
        ],
      };

      await middleware.beforeAgent?.({});
      await expect(
        middleware.afterAgent?.(state as any),
      ).resolves.toBeUndefined();
    });

    it("should integrate with agent without errors", async () => {
      const middleware = createKnowledgeFormationMiddleware({
        model: mockModel as any,
      });

      const state = {
        messages: [
          new HumanMessage("test"),
          new AIMessage("response"),
          new HumanMessage("follow up"),
          new AIMessage("another response"),
        ],
      };

      await expect(middleware.beforeAgent?.({})).resolves.toBeUndefined();
      await expect(
        middleware.afterAgent?.(state as any),
      ).resolves.toBeUndefined();
    });
  });
});
