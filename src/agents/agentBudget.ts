import type { LLMMaxToolCallingUpdate, LLMStats } from './llm.js'

export const DEFAULT_AGENT_REQUEST_MAX_TOKENS = 1e7

type AgentBudgetSnapshot = Pick<LLMStats, 'inputTokens' | 'outputTokens' | 'cached_tokens' | 'totalCost'>

export type AgentBudgetConfig = {
    maxToolCalls: number
    maxRequestTokens: number
    maxTurnTokens: number
    forceReturnRemainingToolCalls: number
    forceReturnRemainingTokens: number
}

export type AgentBudgetDecision = {
    action: 'continue' | 'force-return' | 'stop'
    reason?: 'tool-calls' | 'tokens' | 'low-level-tool-limit'
    limitReached?: boolean
    warning?: string
    metrics: {
        toolCallsUsed: number
        toolCallsRemaining: number
        tokensUsed: number
        tokensRemaining: number
    }
}

export function resolveAgentBudgetConfig(args: {
    maxToolCalling?: number
    max_tokens?: number
    maxTurnTokens?: number
    defaultMaxToolCalling: number
}): AgentBudgetConfig {
    const maxToolCalls = typeof args.maxToolCalling === 'number' && Number.isFinite(args.maxToolCalling) && args.maxToolCalling >= 1
        ? Math.floor(args.maxToolCalling)
        : args.defaultMaxToolCalling
    const maxRequestTokens = typeof args.max_tokens === 'number' && Number.isFinite(args.max_tokens) && args.max_tokens >= 1
        ? Math.floor(args.max_tokens)
        : DEFAULT_AGENT_REQUEST_MAX_TOKENS
    const maxTurnTokens = typeof args.maxTurnTokens === 'number' && Number.isFinite(args.maxTurnTokens) && args.maxTurnTokens >= 1
        ? Math.floor(args.maxTurnTokens)
        : Math.max(maxRequestTokens, maxToolCalls * maxRequestTokens)
    return {
        maxToolCalls,
        maxRequestTokens,
        maxTurnTokens,
        forceReturnRemainingToolCalls: 2,
        forceReturnRemainingTokens: maxRequestTokens,
    }
}

function snapshotStats(stats: LLMStats): AgentBudgetSnapshot {
    return {
        inputTokens: Math.max(0, Math.floor(Number(stats.inputTokens ?? 0))),
        outputTokens: Math.max(0, Math.floor(Number(stats.outputTokens ?? 0))),
        cached_tokens: Math.max(0, Math.floor(Number(stats.cached_tokens ?? 0))),
        totalCost: Number.isFinite(Number(stats.totalCost ?? 0)) ? Number(stats.totalCost ?? 0) : 0,
    }
}

function diffTokens(current: AgentBudgetSnapshot, baseline: AgentBudgetSnapshot): number {
    return Math.max(0,
        current.inputTokens - baseline.inputTokens,
    ) + Math.max(0,
        current.outputTokens - baseline.outputTokens,
    )
}

export class AgentBudgetManager {
    readonly config: AgentBudgetConfig
    #baseline?: AgentBudgetSnapshot
    #toolCallsUsed = 0
    #returnOnlyMode = false

    constructor(config: AgentBudgetConfig) {
        this.config = config
    }

    beginTurn(stats: LLMStats): void {
        this.#baseline = snapshotStats(stats)
        this.#toolCallsUsed = 0
        this.#returnOnlyMode = false
    }

    endTurn(): void {
        this.#baseline = undefined
        this.#toolCallsUsed = 0
        this.#returnOnlyMode = false
    }

    get isReturnOnlyMode(): boolean {
        return this.#returnOnlyMode
    }

    evaluateAfterToolRound(stats: LLMStats, options?: { hasReturnTool?: boolean }): AgentBudgetDecision {
        this.#toolCallsUsed += 1
        return this.#evaluate('tool-round', stats, options)
    }

    evaluateLowLevelToolLimit(update: LLMMaxToolCallingUpdate, stats: LLMStats, options?: { hasReturnTool?: boolean }): AgentBudgetDecision {
        this.#toolCallsUsed = Math.max(this.#toolCallsUsed, Math.floor(update.currentStepLimit))
        return this.#evaluate('low-level-tool-limit', stats, options)
    }

    buildStopPayload(decision: AgentBudgetDecision): Record<string, unknown> {
        return {
            status: 'fail',
            reason: decision.reason ?? 'budget',
            message: decision.reason === 'tokens'
                ? 'Agent stopped after exhausting the turn token budget.'
                : 'Agent stopped after exhausting the tool-calling budget.',
            budget: decision.metrics,
        }
    }

    #evaluate(source: 'tool-round' | 'low-level-tool-limit', stats: LLMStats, options?: { hasReturnTool?: boolean }): AgentBudgetDecision {
        const baseline = this.#baseline ?? snapshotStats(stats)
        const current = snapshotStats(stats)
        const tokensUsed = diffTokens(current, baseline)
        const toolCallsUsed = this.#toolCallsUsed
        const toolCallsRemaining = this.config.maxToolCalls - toolCallsUsed
        const tokensRemaining = this.config.maxTurnTokens - tokensUsed
        const metrics = {
            toolCallsUsed,
            toolCallsRemaining,
            tokensUsed,
            tokensRemaining,
        }

        const limitReason: AgentBudgetDecision['reason'] | undefined = source === 'low-level-tool-limit'
            ? 'low-level-tool-limit'
            : toolCallsRemaining <= 0
                ? 'tool-calls'
                : tokensRemaining <= 0
                    ? 'tokens'
                    : undefined
        const limitReached = Boolean(limitReason)

        if (source === 'low-level-tool-limit' && this.#returnOnlyMode && options?.hasReturnTool) {
            return {
                action: 'continue',
                reason: limitReason,
                limitReached,
                metrics,
            }
        }

        if (limitReached && (!options?.hasReturnTool || this.#returnOnlyMode)) {
            return {
                action: 'stop',
                reason: limitReason,
                limitReached: true,
                metrics,
            }
        }

        const shouldForceReturn = Boolean(options?.hasReturnTool)
            && !this.#returnOnlyMode
            && (
                limitReached
                ||
                toolCallsRemaining <= this.config.forceReturnRemainingToolCalls
                || tokensRemaining <= this.config.forceReturnRemainingTokens
            )
        if (shouldForceReturn) {
            this.#returnOnlyMode = true
            const reason = limitReason ?? (toolCallsRemaining <= this.config.forceReturnRemainingToolCalls ? 'tool-calls' : 'tokens')
            return {
                action: 'force-return',
                reason,
                limitReached,
                warning: [
                    limitReached
                        ? 'Budget limit reached: the agent must stop normal tool use now.'
                        : 'Budget warning: the agent is near its execution limit.',
                    `Tool-call rounds used: ${toolCallsUsed}/${this.config.maxToolCalls}.`,
                    `Turn tokens used: ${tokensUsed}/${this.config.maxTurnTokens}.`,
                    'Only the return tool remains available now.',
                    'Call return with the best final or partial result immediately.',
                    'If the task is incomplete, return a failed status with the useful information already discovered and the next 1-2 steps needed.',
                ].join('\n'),
                metrics,
            }
        }

        return { action: 'continue', metrics }
    }
}
