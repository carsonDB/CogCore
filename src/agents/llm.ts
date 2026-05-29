import { cloneDeep, isEqual } from "lodash";
import { z } from 'zod';
import { AI_URL } from "../../../shared/shared-services";
import { Fetch, logger } from "../../../shared/shared-utils";
import { blobToDataUrl } from "../../../shared/visionUtils";
import { zodToJSONSchema } from '../../../shared/zodUtils';
import type { AgentBase } from './agent'
import { parseJsonWithRepair } from './jsonUtils'
import { getAgentRoleModel, getAgentRoleTransport, isAgentModelRole, type AgentModelRole } from './modelRoles'
import { countEstimatedTokens } from './tokenUtils'

const MAX_INPUT_TOKENS = 10000


export type EmbeddingInput = { type: 'text', text: string } | { type: 'image_url', image_url: string } | { type: 'image_base64', image_base64: string }

export type OpenAIContent = (
    { type: 'text', text: string } |
    { type: 'image_url', image_url: { url: string, detail?: 'low' | 'high' } }
)[]

export type OpenAIToolCall = {
    id: string;
    type: 'function';
    function: {
        name: string;
        arguments: string; // JSON string
    };
}

interface OpenAIResponse {
    id: string;
    model: string;
    object: string;
    created: number;
    choices: {
        index: number;
        message: {
            role: string;
            content: string | null;
            tool_calls?: OpenAIToolCall[];
        };
        finish_reason: string;
    }[];
    usage: {
        prompt_tokens: number;
        completion_tokens: number;
        cached_tokens?: number;
        prompt_tokens_details?: {
            cached_tokens?: number;
        };
        cost?: number | string;
    };
    // OpenRouter includes cost information
    cost?: number | string;
    cost_details?: {
        upstream_inference_cost?: number | string;
        upstream_inference_prompt_cost?: number | string;
        upstream_inference_completions_cost?: number | string;
    };
}

const DEFAULT_REASONING_MAX_TOKENS = 1024 * 1
const DEFAULT_RESPONSE_MAX_TOKENS = 1024 * 8
const DEFAULT_MAX_TOKENS_CONTINUATION_ATTEMPTS = 2

const MAX_TOKENS_CONTINUE_WITH_PARTIAL_PROMPT = [
    'The previous assistant response already hit max_tokens and was cut off.',
    'Continue the previous assistant response from exactly where it stopped.',
    'Do not repeat any text already written.',
    'Preserve the same format and finish the response.',
].join(' ')

const MAX_TOKENS_CONTINUE_WITHOUT_PARTIAL_PROMPT = [
    'The previous assistant response already hit max_tokens and was cut off.',
    'Continue the answer now and finish the task.',
    'Do not restart from the beginning.',
].join(' ')

export type OpenRouterReasoningConfig = {
    enabled?: boolean
    max_tokens?: number
}

export type LLMReasoningOption = boolean | OpenRouterReasoningConfig

export type LLMProviderName = 'openrouter' | 'google' | 'deepseek' | (string & {})

export type LLMUsageMetadata = {
    provider?: string
    model?: string
    requestType?: string
}

export type LLMConnectionConfig = {
    id?: string
    provider: LLMProviderName
    model: string
    apiKey?: string
    metadata?: LLMUsageMetadata
}

export type LLMTransportConfig = {
    baseUrl?: string
    active?: string
    llms?: LLMConnectionConfig[]
    fallbackProvider?: LLMProviderName
    provider?: Provider
    metadata?: LLMUsageMetadata
}

export type OpenRouterToolDefinition = {
    type: 'function'
    function: {
        name: string
        description: string
        parameters: unknown
    }
}

export type OpenRouterToolChoice =
    | 'auto'
    | 'none'
    | 'required'
    | {
        type: 'function'
        function: {
            name: string
        }
    }

type AIServiceChatRequestBodyBase = {
    model: string
    messages: OpenAIMessage[]
    max_tokens?: number
    tools?: OpenRouterToolDefinition[]
    tool_choice?: OpenRouterToolChoice
    stream?: boolean
}

type AIServiceChatRequestBody = AIServiceChatRequestBodyBase & {
    service: 'llm'
    provider: string
    apiKey?: string
    reasoning?: OpenRouterReasoningConfig
}

type AIServiceEmbeddingRequestBody = {
    service: 'embedding'
    model: RETRIEVAL_MODELS
    input_type: 'document' | 'query'
} & (
    { input: string[] }
    | { inputs: Array<{ content: EmbeddingInput[] }> }
)

type AIServiceEditImageRequestBody = {
    service: 'edit-image'
    prompt: string
    image_url?: string
    size?: { width: number, height: number }
}

export type AIServiceRequestBody =
    | AIServiceChatRequestBody
    | AIServiceEmbeddingRequestBody
    | AIServiceEditImageRequestBody

export type ProviderChatCompletionRequest = {
    connection: LLMConnectionConfig
    transport?: LLMTransportConfig
    messages: OpenAIMessage[]
    maxTokens: number
    tools?: OpenRouterToolDefinition[]
    toolChoice?: OpenRouterToolChoice
    stream: boolean
    reasoning?: OpenRouterReasoningConfig
    signal?: AbortSignal
}

export abstract class Provider {
    abstract readonly id: string
    abstract chatCompletion(request: ProviderChatCompletionRequest): Promise<Response>
}

export class OpenRouterProvider extends Provider {
    readonly id = 'openrouter'

    async chatCompletion(request: ProviderChatCompletionRequest): Promise<Response> {
        const requestBody: AIServiceChatRequestBody = {
            service: 'llm',
            provider: request.connection.provider,
            model: request.connection.model,
            max_tokens: request.maxTokens,
            messages: request.messages,
            ...(request.connection.apiKey ? { apiKey: request.connection.apiKey } : {}),
            ...(request.tools ? { tools: request.tools } : {}),
            ...(request.toolChoice ? { tool_choice: request.toolChoice } : {}),
            stream: request.stream,
            ...(request.reasoning ? { reasoning: request.reasoning } : {}),
        }
        return await Fetch(resolveChatRequestUrl(request.transport), {
            method: 'POST',
            body: JSON.stringify(requestBody),
            signal: request.signal,
        })
    }
}

const OPEN_ROUTER_PROVIDER = new OpenRouterProvider()

let defaultProvider: Provider = OPEN_ROUTER_PROVIDER

function isProvider(value: unknown): value is Provider {
    return value instanceof Provider
        || Boolean(value && typeof value === 'object'
            && typeof (value as Provider).id === 'string'
            && typeof (value as Provider).chatCompletion === 'function')
}

export function configureDefaultProvider(provider: Provider): Provider {
    defaultProvider = provider
    return defaultProvider
}

export function getDefaultProvider(): Provider {
    return defaultProvider
}

export function resetDefaultProvider(): Provider {
    defaultProvider = OPEN_ROUTER_PROVIDER
    return defaultProvider
}

async function parseJsonResponseWithRepair<T>(response: Response, label: string): Promise<T> {
	const text = await response.text()
	return parseJsonWithRepair<T>(text, label)
}

function buildToolArgumentParseError(args: { toolName: string; error: string; rawArguments: string }) {
    const rawArguments = String(args.rawArguments ?? '')
    const errorText = String(args.error ?? '') || 'Unknown parse error'
    return {
        ok: false,
        stage: 'parse_arguments',
        error: [
            `Tool "${args.toolName}" failed to parse arguments.`,
            `Reason: ${errorText}`,
            rawArguments ? `Input: ${rawArguments}` : '',
        ].filter(Boolean).join('\n'),
        rawArguments: rawArguments || undefined,
    }
}

function buildToolArgumentValidationError(args: {
    toolName: string
    issues: Array<{ path: string; message: string; code?: string }>
    input: unknown
}) {
    const inputText = JSON.stringify(args.input ?? {})
    const issueText = args.issues
        .map((issue, index) => `${index + 1}. ${issue.path}: ${issue.message}${issue.code ? ` [${issue.code}]` : ''}`)
        .join('\n')
    return {
        ok: false,
        stage: 'validate_arguments',
        error: [
            `Tool "${args.toolName}" argument validation failed.`,
            'Issues:',
            issueText,
            inputText ? `Input: ${inputText}` : '',
        ].filter(Boolean).join('\n'),
        issues: args.issues,
        input: args.input,
    }
}

function buildToolCallbackRuntimeError(error: unknown, message: string) {
    const diagnostics = error && typeof error === 'object'
        ? (error as { diagnostics?: { error?: unknown; result?: { logs?: unknown } } }).diagnostics
        : undefined
    const payload: Record<string, unknown> = {
        ok: false,
        stage: 'callback_runtime',
        error: message,
    }
    if (diagnostics?.error) payload.errorReport = diagnostics.error
    const logs = diagnostics?.result?.logs
    if (Array.isArray(logs) && logs.length > 0) payload.logs = logs
    return payload
}

function normalizeReasoningOption(reasoning: LLMReasoningOption | undefined): OpenRouterReasoningConfig | undefined {
    if (!reasoning) return undefined

    if (reasoning === true) {
        return {
            enabled: true,
            max_tokens: DEFAULT_REASONING_MAX_TOKENS,
        }
    }

    const normalized: OpenRouterReasoningConfig = {}
    if (typeof reasoning.enabled === 'boolean') normalized.enabled = reasoning.enabled

    const reasoningMaxTokens = toFiniteNumber(reasoning.max_tokens)
    if (typeof reasoningMaxTokens === 'number' && reasoningMaxTokens >= 1) {
        normalized.max_tokens = Math.floor(reasoningMaxTokens)
    }

    if (normalized.enabled === true && typeof normalized.max_tokens !== 'number') {
        normalized.max_tokens = DEFAULT_REASONING_MAX_TOKENS
    }

    return normalized
}

function normalizeLlmConnection(value: Partial<LLMConnectionConfig> | null | undefined): LLMConnectionConfig | undefined {
    const provider = typeof value?.provider === 'string' ? value.provider.trim() : ''
    const model = typeof value?.model === 'string' ? value.model.trim() : ''
    const id = typeof value?.id === 'string' ? value.id.trim() : ''
    const apiKey = typeof value?.apiKey === 'string' ? value.apiKey.trim() : ''
    const metadataProvider = typeof value?.metadata?.provider === 'string' ? value.metadata.provider.trim() : ''
    const metadataModel = typeof value?.metadata?.model === 'string' ? value.metadata.model.trim() : ''
    const metadataRequestType = typeof value?.metadata?.requestType === 'string' ? value.metadata.requestType.trim() : ''

    if (!provider || !model) return undefined

    return {
        provider,
        model,
        ...(id ? { id } : {}),
        ...(apiKey ? { apiKey } : {}),
        ...(metadataProvider || metadataModel || metadataRequestType ? {
            metadata: {
                ...(metadataProvider ? { provider: metadataProvider } : {}),
                ...(metadataModel ? { model: metadataModel } : {}),
                ...(metadataRequestType ? { requestType: metadataRequestType } : {}),
            }
        } : {}),
    }
}

function normalizeTransportConfig(transport: LLMTransportConfig | undefined): LLMTransportConfig | undefined {
    if (!transport) return undefined
    const baseUrl = typeof transport.baseUrl === 'string' ? transport.baseUrl.trim() : ''
    const active = typeof transport.active === 'string' ? transport.active.trim() : ''
    const fallbackProvider = typeof transport.fallbackProvider === 'string' ? transport.fallbackProvider.trim() : ''
    const llms = Array.isArray(transport.llms)
        ? transport.llms.map(normalizeLlmConnection).filter((item): item is LLMConnectionConfig => Boolean(item))
        : []
    const metadataProvider = typeof transport.metadata?.provider === 'string' ? transport.metadata.provider.trim() : ''
    const metadataModel = typeof transport.metadata?.model === 'string' ? transport.metadata.model.trim() : ''
    const metadataRequestType = typeof transport.metadata?.requestType === 'string' ? transport.metadata.requestType.trim() : ''

    const normalized: LLMTransportConfig = {}
    if (baseUrl) normalized.baseUrl = baseUrl
    if (active) normalized.active = active
    if (fallbackProvider) normalized.fallbackProvider = fallbackProvider
    if (isProvider(transport.provider)) normalized.provider = transport.provider
    if (llms.length > 0) normalized.llms = llms
    if (metadataProvider || metadataModel || metadataRequestType) {
        normalized.metadata = {
            ...(metadataProvider ? { provider: metadataProvider } : {}),
            ...(metadataModel ? { model: metadataModel } : {}),
            ...(metadataRequestType ? { requestType: metadataRequestType } : {}),
        }
    }
    return Object.keys(normalized).length > 0 ? normalized : undefined
}

function resolveChatRequestUrl(transport: LLMTransportConfig | undefined): string {
    return typeof transport?.baseUrl === 'string' && transport.baseUrl.trim().length > 0
        ? transport.baseUrl.trim()
        : AI_URL
}

function resolveActiveLlmConfig(
    transport: LLMTransportConfig | undefined,
    fallbackModel: string,
): LLMConnectionConfig {
    const llms = transport?.llms ?? []
    const active = typeof transport?.active === 'string' ? transport.active.trim() : ''
    const fallbackProvider = typeof transport?.fallbackProvider === 'string' && transport.fallbackProvider.trim()
        ? transport.fallbackProvider.trim()
        : 'openrouter'

    const selected =
        (active ? llms.find(llm => llm.id === active) : undefined)
        ?? llms[0]

    if (selected) return selected

    return {
        provider: fallbackProvider,
        model: fallbackModel,
    }
}

function resolveProvider(transport: LLMTransportConfig | undefined): Provider {
    return isProvider(transport?.provider) ? transport.provider : defaultProvider
}

function isMaxTokensFinishReason(finishReason: unknown): finishReason is string {
    if (typeof finishReason !== 'string') return false
    const normalized = finishReason.trim().toLowerCase()
    return normalized === 'length' || normalized === 'max_tokens'
}

function toFiniteNumber(value: unknown): number | undefined {
    if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
    if (typeof value === 'string') {
        const parsed = Number(value)
        return Number.isFinite(parsed) ? parsed : undefined
    }
    return undefined
}

function normalizePositiveInteger(value: unknown): number | undefined {
    const normalized = toFiniteNumber(value)
    if (typeof normalized !== 'number' || normalized < 1) return undefined
    return Math.floor(normalized)
}

function sumUsageTotals(current: OpenAIResponse['usage'], next?: OpenAIResponse['usage']): OpenAIResponse['usage'] {
    if (!next) return current

    const currentCost = toFiniteNumber(current.cost)
    const nextCost = toFiniteNumber(next.cost)
    const hasCost = typeof currentCost === 'number' || typeof nextCost === 'number'
    const combinedCost = (currentCost ?? 0) + (nextCost ?? 0)

    return {
        prompt_tokens: current.prompt_tokens + next.prompt_tokens,
        completion_tokens: current.completion_tokens + next.completion_tokens,
        cached_tokens: (current.cached_tokens ?? 0) + (next.cached_tokens ?? 0),
        ...(hasCost ? { cost: combinedCost } : {}),
    }
}

function appendOptionalNumber(total: number | undefined, next: number | undefined): number | undefined {
    if (typeof next !== 'number') return total
    return (total ?? 0) + next
}

function getTextOverlapSuffixPrefix(previous: string, next: string): number {
    const maxOverlap = Math.min(previous.length, next.length, 4000)
    for (let length = maxOverlap; length > 0; length -= 1) {
        if (previous.endsWith(next.slice(0, length))) return length
    }
    return 0
}

function mergeContinuationText(previous: string, next: string): string {
    if (!previous) return next
    if (!next) return previous

    const overlap = getTextOverlapSuffixPrefix(previous, next)
    return previous + next.slice(overlap)
}

function buildMaxTokensContinuationMessages(baseMessages: OpenAIMessage[], partialText: string): OpenAIMessage[] {
    if (partialText.length > 0) {
        return [
            ...baseMessages,
            { role: 'assistant', content: partialText },
            { role: 'user', content: MAX_TOKENS_CONTINUE_WITH_PARTIAL_PROMPT },
        ]
    }

    return [
        ...baseMessages,
        { role: 'user', content: MAX_TOKENS_CONTINUE_WITHOUT_PARTIAL_PROMPT },
    ]
}

function extractServerCost(data: any): number | undefined {
    const direct = toFiniteNumber(data?.cost)
    if (typeof direct === 'number') return direct

    const usageCost = toFiniteNumber(data?.usage?.cost)
    if (typeof usageCost === 'number') return usageCost

    const upstream = toFiniteNumber(data?.cost_details?.upstream_inference_cost)
    if (typeof upstream === 'number') return upstream

    const upstreamPrompt = toFiniteNumber(data?.cost_details?.upstream_inference_prompt_cost)
    const upstreamCompletion = toFiniteNumber(data?.cost_details?.upstream_inference_completions_cost)
    if (typeof upstreamPrompt === 'number' && typeof upstreamCompletion === 'number') {
        return upstreamPrompt + upstreamCompletion
    }

    return undefined
}

function normalizeUsage(raw: any): OpenAIResponse['usage'] | undefined {
    const prompt_tokens = toFiniteNumber(raw?.prompt_tokens)
    const completion_tokens = toFiniteNumber(raw?.completion_tokens)
    if (typeof prompt_tokens !== 'number' || typeof completion_tokens !== 'number') {
        return undefined
    }

    const cached_tokens =
        toFiniteNumber(raw?.cached_tokens)
        ?? toFiniteNumber(raw?.prompt_tokens_details?.cached_tokens)
        ?? 0

    const cost = toFiniteNumber(raw?.cost)

    return {
        prompt_tokens,
        completion_tokens,
        cached_tokens,
        ...(typeof cost === 'number' ? { cost } : {}),
    }
}

function formatZodIssuePath(path: PropertyKey[]): string {
    return path.length ? path.map((segment) => typeof segment === 'symbol' ? String(segment) : segment).join('.') : '(root)'
}

function normalizeToolCallName(name: unknown): string {
    return typeof name === 'string' ? name.trim() : ''
}

function normalizeToolCall(call: Partial<OpenAIToolCall> | null | undefined): OpenAIToolCall | null {
    if (!call || typeof call !== 'object') return null

    const id = typeof call.id === 'string' ? call.id : ''
    const name = normalizeToolCallName(call.function?.name)
    const argumentsText = typeof call.function?.arguments === 'string' ? call.function.arguments : ''

    if (!id && !name && !argumentsText) return null

    return {
        id,
        type: 'function',
        function: {
            name,
            arguments: argumentsText,
        },
    }
}

function normalizeToolCalls(toolCalls?: Array<OpenAIToolCall | null | undefined>): OpenAIToolCall[] | undefined {
    if (!Array.isArray(toolCalls)) return undefined
    const normalized: OpenAIToolCall[] = []
    for (const call of toolCalls) {
        const nextCall = normalizeToolCall(call)
        if (nextCall) normalized.push(nextCall)
    }
    return normalized.length > 0 ? normalized : undefined
}

function resolveToolCallChunkIndex(toolCalls: OpenAIToolCall[], chunk: any): number {
    const rawIndex = typeof chunk?.index === 'number' ? chunk.index : Number(chunk?.index)
    if (Number.isInteger(rawIndex) && rawIndex >= 0) return rawIndex

    const callId = typeof chunk?.id === 'string' ? chunk.id.trim() : ''
    if (callId) {
        for (let i = 0; i < toolCalls.length; i += 1) {
            if (toolCalls[i]?.id === callId) return i
        }
    }

    return toolCalls.length
}

function createAbortError() {
    if (typeof DOMException !== 'undefined') {
        return new DOMException('Aborted', 'AbortError')
    }
    const error = new Error('Aborted') as Error & { name: string }
    error.name = 'AbortError'
    return error
}

type RETRIEVAL_MODELS = "voyage-multimodal-3" | "voyage-3.5"

export class Retrieval {
    model: RETRIEVAL_MODELS
    multiModal: boolean
    cacheEmbedding: boolean
    caches: { [key: string]: number[] } = {}

    constructor(model: RETRIEVAL_MODELS, cacheEmbedding = false) {
        this.model = model
        this.multiModal = model.includes('multimodal')
        this.cacheEmbedding = cacheEmbedding
    }

    async #fetchEmbedding(contents: EmbeddingInput[], inputType: 'document' | 'query' = 'query', options?: { signal?: AbortSignal }) {
        const requestBody: AIServiceEmbeddingRequestBody = this.multiModal ?
            {
                service: 'embedding',
                inputs: contents.map(c => ({ content: [c] })),
                model: this.model,
                input_type: inputType,
            } :
            {
                service: 'embedding',
                input: contents.map(c => {
                    if (c.type !== 'text') throw new Error('Non-text input for non-multimodal model');
                    return c.text;
                }),
                model: this.model,
                input_type: inputType,
            }
        const response = await Fetch(AI_URL, {
            method: 'POST',
            signal: options?.signal,
            body: JSON.stringify(requestBody)
        })
        interface Embedding { object: string, embedding: number[], index: number }
        interface EmbeddingsResponse { object: string, data: Embedding[], model: string, usage: { total_tokens: number } }
        const { data }: EmbeddingsResponse = await parseJsonResponseWithRepair<EmbeddingsResponse>(response, 'Embedding response');
        return data.map(d => d.embedding)
    }

    async getEmbedding(inputs: EmbeddingInput[], inputType: 'document' | 'query' = 'query', options?: { signal?: AbortSignal }) {
        // Separate inputs into cached and uncached
        const toFetch: { input: EmbeddingInput, index: number }[] = [];
        const embeddings: number[][] = new Array(inputs.length);

        // Check cache for existing embeddings
        inputs.forEach((input, index) => {
            const key = getCacheKey(input);
            if (this.caches[key]) {
                embeddings[index] = this.caches[key];
            } else {
                toFetch.push({ input, index });
            }
        });

        // Fetch embeddings for uncached inputs
        if (toFetch.length > 0) {
            const newEmbeddings = await this.#fetchEmbedding(
                toFetch.map(t => t.input),
                inputType,
                options,
            );

            // Store new embeddings in cache and result array
            newEmbeddings.forEach((embedding, i) => {
                const { input, index } = toFetch[i];
                embeddings[index] = embedding;

                if (this.cacheEmbedding) {
                    const key = getCacheKey(input);
                    this.caches[key] = embedding;
                }
            });
        }

        return embeddings;
    }

    // Helper function to calculate cosine similarity
    cosineSimilarity(a: number[], b: number[]): number {
        const dotProduct = a.reduce((sum, val, i) => sum + val * b[i], 0)
        const magnitudeA = Math.sqrt(a.reduce((sum, val) => sum + val * val, 0))
        const magnitudeB = Math.sqrt(b.reduce((sum, val) => sum + val * val, 0))
        return dotProduct / (magnitudeA * magnitudeB)
    }

    async retrieve(content: string, options: EmbeddingInput[], requestOptions?: { signal?: AbortSignal }) {
        let optionEmbeddings = await this.getEmbedding(options, 'document', requestOptions);
        const [contentEmbedding] = await this.getEmbedding([{ type: 'text', text: content }], 'query', requestOptions);
        const scores = optionEmbeddings.map(e => this.cosineSimilarity(contentEmbedding, e));
        const bestIndex = scores.indexOf(Math.max(...scores));
        return { bestIndex, scores };
    }
}

function getCacheKey(input: EmbeddingInput) {
    switch (input.type) {
        case 'text': return `text:${input.text}`;
        case 'image_url': return `image_url:${input.image_url}`;
        case 'image_base64': return `image_base64:${input.image_base64.slice(0, 100)}`;
    }
};

export type OpenAIMessage =
    | { role: 'system', content: string }
    | { role: 'assistant', content: string, tool_calls?: OpenAIToolCall[] }
    | { role: 'user', content: string | OpenAIContent }
    | { role: 'tool', content: string, tool_call_id: string }

export type LLMRequestUpdate = { status: 'start' | 'end' }

export type LLMStreamUpdate = { status: 'start' | 'delta' | 'end'; text: string; reasoningChars?: number }

export type LLMToolUpdate = {
    status: 'start' | 'end'
    call: OpenAIToolCall
    toolName: string
    result?: unknown
    error?: string
}

export type LLMMaxToolCallingUpdate = {
    currentStepLimit: number
    nextStepLimit: number
}

export type LLMResponseInfo = {
    maxTokensReached?: {
        finishReason: string
        partialChars: number
    }
}

export type LLMStats = {
    inputTokens: number
    outputTokens: number
    cached_tokens: number
    totalCost: number // in USD
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function collectReasoningDetailText(detail: unknown): string {
    if (!isObjectRecord(detail)) return ''
    const detailType = typeof detail.type === 'string' ? detail.type : ''
    if (detailType === 'reasoning.text' && typeof detail.text === 'string') return detail.text
    if (detailType === 'reasoning.summary' && typeof detail.summary === 'string') return detail.summary

    if (typeof detail.text === 'string') return detail.text
    if (typeof detail.summary === 'string') return detail.summary
    return ''
}

function collectReasoningDetailsText(details: unknown): string {
    if (!Array.isArray(details)) return ''
    return details.map(detail => collectReasoningDetailText(detail)).filter(Boolean).join('')
}

function collectReasoningText(source: unknown): string {
    if (!isObjectRecord(source)) return ''

    // OpenRouter reasoning payloads are normalized to these keys.
    const reasoning = typeof source.reasoning === 'string' ? source.reasoning : ''
    const reasoningAlias = typeof source.reasoning_content === 'string' ? source.reasoning_content : ''
    const reasoningDetails = collectReasoningDetailsText(source.reasoning_details)
    return `${reasoning}${reasoningAlias}${reasoningDetails}`
}

type ReasoningTagType = 'open' | 'close'

function parseReasoningTag(rawTag: string): ReasoningTagType | null {
    const inner = rawTag.slice(1, -1).trim().toLowerCase()
    if (!inner || inner.endsWith('/')) return null
    const isClose = inner.startsWith('/')
    const tagBody = isClose ? inner.slice(1).trim() : inner
    const tagName = tagBody.split(/\s+/, 1)[0]
    if (tagName === 'think' || tagName === 'thinking' || tagName === 'reasoning') {
        return isClose ? 'close' : 'open'
    }
    return null
}

class ReasoningContentTracker {
    #visibleText = ''
    #reasoningText = ''
    #tagCarry = ''
    #insideReasoning = false

    appendReasoning(text: string): void {
        if (!text) return
        this.#reasoningText += text
    }

    appendMixed(text: string): void {
        if (!text) return

        const input = this.#tagCarry + text
        this.#tagCarry = ''

        let index = 0
        while (index < input.length) {
            const tagStart = input.indexOf('<', index)
            if (tagStart === -1) {
                this.#appendLiteral(input.slice(index))
                break
            }

            if (tagStart > index) {
                this.#appendLiteral(input.slice(index, tagStart))
            }

            const tagEnd = input.indexOf('>', tagStart + 1)
            if (tagEnd === -1) {
                this.#tagCarry = input.slice(tagStart)
                break
            }

            const rawTag = input.slice(tagStart, tagEnd + 1)
            const reasoningTag = parseReasoningTag(rawTag)
            if (!reasoningTag) {
                this.#appendLiteral(rawTag)
            }
            else {
                this.#insideReasoning = reasoningTag === 'open'
            }
            index = tagEnd + 1
        }
    }

    finish(): void {
        if (!this.#tagCarry) return
        this.#appendLiteral(this.#tagCarry)
        this.#tagCarry = ''
    }

    snapshot() {
        return {
            visibleText: this.#visibleText,
            reasoningText: this.#reasoningText,
            reasoningChars: this.#reasoningText.length,
        }
    }

    #appendLiteral(text: string): void {
        if (!text) return
        if (this.#insideReasoning) {
            this.#reasoningText += text
            return
        }
        this.#visibleText += text
    }
}

export type LLMBaseOptions = {
    reasoning?: LLMReasoningOption
    maxTokens?: number
    max_tokens?: number
    streamResponse?: boolean
    provider?: Provider
    transport?: LLMTransportConfig
}

export type LLMToolCallbackContext = {
    stopSignal: AbortSignal
    setToolState: (state?: { forUser: string; path?: string[]; tree?: Array<{ label: string; message?: string; children?: any[] }> } | null) => void
    setSubAgent: (args?: { agent: AgentBase; label: string } | null) => void
}

function resolveLLMConstructorInput(modelOrRole: MODEL_NAME | AgentModelRole, options: LLMBaseOptions): {
    model: MODEL_NAME
    options: LLMBaseOptions
} {
    if (!isAgentModelRole(modelOrRole)) return { model: modelOrRole, options }
    return {
        model: getAgentRoleModel(modelOrRole),
        options: {
            streamResponse: modelOrRole === 'chat',
            transport: getAgentRoleTransport(modelOrRole),
            ...options,
        },
    }
}

abstract class LLMBase<T> {
    messages: T[] = []
    #stopController = new AbortController()
    #stopRequested = false
    tools: LLMTool[] = []
    systemPrompt: string
    model: MODEL_NAME
    reasoning: OpenRouterReasoningConfig | false = false
    maxTokens = DEFAULT_RESPONSE_MAX_TOKENS
    maxContinuationAttempts = DEFAULT_MAX_TOKENS_CONTINUATION_ATTEMPTS
    forceMessageCacheHit = true
    maxToolCalling = 30
    #streamResponseEnabled = false
    readonly transportConfig?: LLMTransportConfig
    #updateListeners = new Set<(messages: T[]) => void>()
    #streamListeners = new Set<(update: LLMStreamUpdate) => void>()
    #allowCacheMissForCurrentSend = false
    #lastRequestMessages: OpenAIMessage[] | undefined
    stats: LLMStats = {
        inputTokens: 0,
        outputTokens: 0,
        cached_tokens: 0,
        totalCost: 0,
    }

    get stopController() {
        return this.#stopController
    }

    constructor(model: MODEL_NAME | AgentModelRole, systemPrompt: string = '', options: LLMBaseOptions = {}) {
        const resolved = resolveLLMConstructorInput(model, options)
        this.systemPrompt = systemPrompt
        this.transportConfig = normalizeTransportConfig({
            ...(resolved.options.transport ?? {}),
            ...(isProvider(resolved.options.provider) ? { provider: resolved.options.provider } : {}),
        })
        this.model = resolveActiveLlmConfig(this.transportConfig, resolved.model).model as MODEL_NAME
        this.reasoning = normalizeReasoningOption(resolved.options.reasoning ?? true) ?? false
        this.#streamResponseEnabled = resolved.options.streamResponse === true

        const configuredMaxTokens = normalizePositiveInteger(resolved.options.maxTokens ?? resolved.options.max_tokens)
        this.maxTokens = configuredMaxTokens ?? DEFAULT_RESPONSE_MAX_TOKENS
    }

    getUsageMetadata(): LLMUsageMetadata | undefined {
        const activeLlm = resolveActiveLlmConfig(this.transportConfig, this.model)
        const metadata = {
            ...this.transportConfig?.metadata,
            ...activeLlm.metadata,
        }
        const provider = metadata.provider ?? activeLlm.provider
        const model = metadata.model ?? activeLlm.model
        const requestType = metadata.requestType
        if (!provider && !model && !requestType) return undefined
        return {
            ...(provider ? { provider } : {}),
            ...(model ? { model } : {}),
            ...(requestType ? { requestType } : {}),
        }
    }

    addTool<TSchema extends z.ZodTypeAny>(tool: {
        name: string
        description: string
        parameters: TSchema
        callback: (args: z.infer<TSchema> & { call_id?: string }, context: LLMToolCallbackContext) => unknown
    }): this {
        this.tools.push(tool as LLMTool)
        return this
    }

    /**
     * Subscribe to non-stream updates.
     *
     * This callback receives ONLY the current message list snapshot.
     * It may fire when lifecycle state changes (request/tool), but it will NOT fire for streaming.
     */
    onUpdate(listener: (messages: T[]) => void): () => void {
        this.#updateListeners.add(listener)
        return () => this.#updateListeners.delete(listener)
    }

    /** Subscribe to streaming updates (start/delta/end). */
    onStream(listener: (update: LLMStreamUpdate) => void): () => void {
        this.#streamListeners.add(listener)
        return () => this.#streamListeners.delete(listener)
    }

    #emitNonStreamUpdate() {
        for (const listener of this.#updateListeners) {
            listener(this.messages)
        }
    }

    #emitStreamUpdate(update: LLMStreamUpdate) {
        for (const listener of this.#streamListeners) {
            listener(update)
        }
    }

    protected handleRequestUpdate(_update: LLMRequestUpdate) {
        // subclasses may override
    }

    protected handleToolUpdate(_update: LLMToolUpdate) {
        // subclasses may override
    }

    protected handleStreamUpdate(_update: LLMStreamUpdate) {
        // subclasses may override
    }

    protected async handleMaxToolCalling(_update: LLMMaxToolCallingUpdate): Promise<boolean> {
        // subclasses may override
        return false
    }

    #throwIfStopRequested() {
        if (this.#stopRequested) throw createAbortError()
    }

    #emitRequest(update: LLMRequestUpdate) {
        this.handleRequestUpdate(update)
        this.#emitNonStreamUpdate()
    }

    #emitTool(update: LLMToolUpdate) {
        this.handleToolUpdate(update)
        this.#emitNonStreamUpdate()
    }

    #emitStream(update: LLMStreamUpdate) {
        this.handleStreamUpdate(update)
        this.#emitStreamUpdate(update)
    }

    #assertPromptCacheIfPossible(currentMessages: OpenAIMessage[]) {
        if (!this.forceMessageCacheHit || this.#allowCacheMissForCurrentSend) {
            this.#lastRequestMessages = cloneDeep(currentMessages)
            return
        }

        // No baseline to compare against yet (first request for this instance).
        if (!this.#lastRequestMessages) {
            this.#lastRequestMessages = cloneDeep(currentMessages)
            return
        }

        const previous = this.#lastRequestMessages
        this.#lastRequestMessages = cloneDeep(currentMessages)

        if (!previous.length || !currentMessages.length) return

        if (currentMessages.length < previous.length) {
            throw new Error(
                `Message cache miss: current OpenAI messages became shorter (${currentMessages.length} < ${previous.length}). ` +
                `If this turn intentionally changes messages, call nextMessage(..., { allowCacheMiss: true }).`
            )
        }

        // Cache reuse is only possible when current request preserves previous request as message prefix.
        for (let i = 0; i < previous.length; i++) {
            if (!isEqual(previous[i], currentMessages[i])) {
                throw new Error(
                    `Message cache miss: current OpenAI messages changed at prefix index ${i}. ` +
                    `If this turn intentionally changes messages, call nextMessage(..., { allowCacheMiss: true }).`
                )
            }
        }
    }

    protected setMessages(next: T[]) {
        this.messages = next
        this.#emitNonStreamUpdate()
    }

    protected pushMessage(message: T) {
        this.setMessages([...this.messages, message])
    }

    abstract toOpenAIMessage(message: T): OpenAIMessage | OpenAIMessage[]
    abstract fromOpenAIMessage(message: OpenAIMessage): T

    #toOpenAIMessages(message: T): OpenAIMessage[] {
        const converted = this.toOpenAIMessage(message)
        return Array.isArray(converted) ? converted : [converted]
    }

    sliceMessages(fromIndex?: number, toIndex?: number) {
        const next = this.messages.slice(fromIndex, toIndex)
        this.setMessages(next)

        // Keep prompt-cache baseline aligned when callers intentionally rewind history.
        this.#lastRequestMessages = cloneDeep([
            { role: 'system', content: this.systemPrompt },
            ...next.flatMap(m => this.#toOpenAIMessages(m)),
        ])
    }

    #zodToJSONSchema(schema: z.ZodType<any>): any {
        return zodToJSONSchema(schema)
    }

    async *#streamResponse(response: Response) {
        if (!response.body) {
            throw new Error('Response body is null')
        }

        const reader = response.body.getReader()
        const decoder = new TextDecoder()
        let buffer = ''
        const contentTracker = new ReasoningContentTracker()
        let toolCalls: OpenAIToolCall[] | undefined
        let usage: OpenAIResponse['usage'] | undefined
        let cost: number | undefined
        let finishReason: string | undefined

        try {
            while (true) {
                const { done, value } = await reader.read()
                if (done) break

                buffer += decoder.decode(value, { stream: true })
                const lines = buffer.split('\n')
                buffer = lines.pop() || ''

                for (const line of lines) {
                    if (!line.trim() || line.trim() === 'data: [DONE]') continue
                    if (!line.startsWith('data: ')) continue

                    try {
                        const data = parseJsonWithRepair<any>(line.slice(6), 'LLM stream chunk')
                        const choice = data?.choices?.[0]
                        const delta = choice?.delta
                        const streamFinishReason = choice?.finish_reason

                        if (typeof streamFinishReason === 'string') {
                            finishReason = streamFinishReason
                        }

                        let didUpdateVisibleContent = false
                        if (typeof delta?.content === 'string' && delta.content) {
                            contentTracker.appendMixed(delta.content)
                            didUpdateVisibleContent = true
                        }

                        const reasoningDelta = [
                            collectReasoningText(delta),
                            collectReasoningText(choice),
                            collectReasoningText(data),
                        ].filter(Boolean).join('')
                        if (reasoningDelta) {
                            contentTracker.appendReasoning(reasoningDelta)
                        }

                        if (didUpdateVisibleContent || reasoningDelta) {
                            const snapshot = contentTracker.snapshot()
                            yield {
                                type: 'content' as const,
                                content: snapshot.visibleText,
                                reasoningChars: snapshot.reasoningChars,
                            }
                        }

                        if (delta?.tool_calls) {
                            toolCalls = toolCalls || []
                            delta.tool_calls.forEach((tc: any) => {
                                const idx = resolveToolCallChunkIndex(toolCalls!, tc)
                                if (!toolCalls![idx]) {
                                    toolCalls![idx] = {
                                        id: typeof tc?.id === 'string' ? tc.id : '',
                                        type: 'function',
                                        function: { name: '', arguments: '' },
                                    }
                                }
                                const entry = toolCalls![idx]!
                                if (!entry.id && typeof tc?.id === 'string') entry.id = tc.id
                                if (tc.function?.name) entry.function.name += tc.function.name
                                if (tc.function?.arguments) entry.function.arguments += tc.function.arguments
                            })
                        }

                        const normalizedUsage = normalizeUsage(data?.usage) ?? normalizeUsage(data)
                        if (normalizedUsage) {
                            usage = normalizedUsage
                        }

                        // Extract cost from server response (supports number/string + nested usage fields)
                        const extractedCost = extractServerCost(data)
                        if (typeof extractedCost === 'number') {
                            cost = extractedCost
                        }
                    } catch (e) {
                        // Skip invalid JSON lines
                        logger.error('Failed to parse stream line:', line, e);
                    }
                }
            }
        } finally {
            reader.releaseLock()
        }

        contentTracker.finish()
        const { visibleText, reasoningChars } = contentTracker.snapshot()

        const info: LLMResponseInfo = {}
        if (isMaxTokensFinishReason(finishReason)) {
            info.maxTokensReached = {
                finishReason,
                partialChars: visibleText.length,
            }
        }

        // Yield final result as a special chunk type
        yield { type: 'final' as const, textContent: visibleText, reasoningChars, toolCalls, usage, cost, info }
    }

    #shouldContinueAfterMaxTokens(
        info: LLMResponseInfo | undefined,
        toolCalls: OpenAIToolCall[] | undefined,
        continuationAttempt: number,
    ): boolean {
        if (!info?.maxTokensReached) return false
        if (Array.isArray(toolCalls) && toolCalls.length > 0) return false
        return continuationAttempt < this.maxContinuationAttempts
    }

    async #sendMessages() {
        const toolsPayload = this.#buildToolsPayload()
        let lastUsage: OpenAIResponse['usage'] | undefined
        const stepBatch = Math.max(1, Math.floor(this.maxToolCalling))
        let step = 0
        let currentStepLimit = stepBatch
        while (true) {
            this.#throwIfStopRequested()

            if (step >= currentStepLimit) {
                const nextStepLimit = currentStepLimit + stepBatch
                const allowContinue = await this.handleMaxToolCalling({ currentStepLimit, nextStepLimit })
                if (!allowContinue) {
                    throw new Error('Exceeded maximum tool-call steps')
                }
                currentStepLimit = nextStepLimit
            }

            const { textContent, toolCalls, usage, cost, info, requestMessages } = await this.#callModelOnce(toolsPayload)
            this.#throwIfStopRequested()
            const normalizedToolCalls = normalizeToolCalls(toolCalls)

            this.#assertPromptCacheIfPossible(requestMessages)

            lastUsage = usage
            // Update stats with token usage and cost
            if (usage) {
                this.stats.inputTokens += usage.prompt_tokens
                this.stats.outputTokens += usage.completion_tokens
                this.stats.cached_tokens += usage.cached_tokens ?? 0
                // Use only server-provided cost (no local estimation)
                if (typeof cost === 'number') {
                    this.stats.totalCost += cost
                }
                else {
                    logger.warn('Cost information not available in response; totalCost may be inaccurate.')
                }
            }
            const hasAssistantText = textContent.length > 0
            const hasToolCalls = Array.isArray(normalizedToolCalls) && normalizedToolCalls.length > 0
            if (hasAssistantText || hasToolCalls) {
                const assistant = this.fromOpenAIMessage({ role: 'assistant', content: textContent, tool_calls: normalizedToolCalls })
                this.pushMessage(assistant)
            }

            if (normalizedToolCalls && normalizedToolCalls.length > 0) {
                const stoppedAfterToolResult = await this.#executeToolCalls(normalizedToolCalls)
                if (stoppedAfterToolResult) {
                    return { resultText: textContent, usage: lastUsage!, info }
                }
                this.#throwIfStopRequested()
                step += 1
                continue
            }
            return { resultText: textContent, usage: lastUsage!, info }
        }
    }

    async nextMessage(message: T) {
        return await this.nextMessageWithOptions(message)
    }

    async nextMessageWithOptions(message: T, options?: { allowCacheMiss?: boolean }) {
        const previousAllowCacheMiss = this.#allowCacheMissForCurrentSend
        this.#allowCacheMissForCurrentSend = options?.allowCacheMiss === true
        this.#stopRequested = false

        for (const m of this.#toOpenAIMessages(message)) {
            this.#validateInput(m.content)
        }

        try {
            this.pushMessage(message)
            return await this.#sendMessages()
        } finally {
            this.#allowCacheMissForCurrentSend = previousAllowCacheMiss
        }
    }

    #validateInput(content: string | OpenAIContent) {
        const inputText = typeof content === 'string'
            ? content
            : content
                .filter((c): c is { type: 'text', text: string } => c.type === 'text')
                .map(c => c.text)
                .join('\n')
        const inputTokens = countEstimatedTokens(inputText)
        if (inputTokens > MAX_INPUT_TOKENS) {
            throw new Error(`Content is too long: ${inputTokens} estimated tokens (max ${MAX_INPUT_TOKENS})`)
        }
        const images = typeof content === 'string'
            ? []
            : content
                .filter((c): c is { type: 'image_url', image_url: { url: string } } => c.type === 'image_url')
                .map(c => c.image_url.url)
        if (images.length > 5) {
            throw new Error(`Too many images: ${images.length} (max 5)`)
        }
    }

    #buildToolsPayload() {
        if (this.tools.length === 0) return {}
        return {
            tools: this.tools.map(t => ({
                type: 'function',
                function: {
                    name: t.name,
                    description: t.description,
                    parameters: this.#zodToJSONSchema(t.parameters)
                }
            }))
        }
    }

    async #callModelOnce(
        toolsPayload: any,
    ): Promise<{ textContent: string, toolCalls?: OpenAIToolCall[], usage: OpenAIResponse['usage'], cost?: number, info?: LLMResponseInfo, requestMessages: OpenAIMessage[] }> {
        const baseMessages: OpenAIMessage[] = [
            { role: 'system', content: this.systemPrompt },
            ...this.messages.flatMap(m => this.#toOpenAIMessages(m)),
        ]
        const requestMessages = cloneDeep(baseMessages)
        this.#emitRequest({ status: 'start' })
        let requestEnded = false
        const endRequest = () => {
            if (requestEnded) return
            requestEnded = true
            this.#emitRequest({ status: 'end' })
        }

        const shouldStream = this.#streamResponseEnabled && this.#streamListeners.size > 0
        let currentMessages = baseMessages
        let textContent = ''
        let toolCalls: OpenAIToolCall[] | undefined
        let usage: OpenAIResponse['usage'] = { prompt_tokens: 0, completion_tokens: 0, cached_tokens: 0 }
        let cost: number | undefined
        let info: LLMResponseInfo | undefined

        let totalReasoningChars = 0
        let continuationAttempt = 0
        let streamStarted = false
        let lastStreamText = ''
        let lastReasoningChars = 0

        try {
            while (true) {
                let response: Response
                try {
                    const activeLlm = resolveActiveLlmConfig(this.transportConfig, this.model)
                    const provider = resolveProvider(this.transportConfig)
                    response = await provider.chatCompletion({
                        connection: activeLlm,
                        transport: this.transportConfig,
                        maxTokens: this.maxTokens,
                        messages: currentMessages,
                        stream: shouldStream,
                        tools: toolsPayload.tools,
                        toolChoice: 'auto',
                        reasoning: this.reasoning || undefined,
                        signal: this.stopController.signal,
                    })
                } catch (e) {
                    endRequest()
                    throw e
                }

                let iterationText = ''
                let iterationToolCalls: OpenAIToolCall[] | undefined
                let iterationUsage: OpenAIResponse['usage'] = { prompt_tokens: 0, completion_tokens: 0, cached_tokens: 0 }
                let iterationCost: number | undefined
                let iterationInfo: LLMResponseInfo | undefined
                let iterationReasoningChars = 0

                if (shouldStream && response.body) {
                    if (!streamStarted) {
                        endRequest()
                        streamStarted = true
                        this.#emitStream({ status: 'start', text: '', reasoningChars: 0 })
                    }

                    const stream = this.#streamResponse(response)
                    for await (const chunk of stream) {
                        if (chunk.type === 'content') {
                            const mergedStreamText = mergeContinuationText(textContent, chunk.content)
                            const mergedReasoningChars = totalReasoningChars + (chunk.reasoningChars ?? iterationReasoningChars)
                            lastStreamText = mergedStreamText
                            lastReasoningChars = mergedReasoningChars
                            this.#emitStream({ status: 'delta', text: mergedStreamText, reasoningChars: mergedReasoningChars })
                        } else if (chunk.type === 'final') {
                            iterationText = chunk.textContent
                            iterationReasoningChars = chunk.reasoningChars ?? iterationReasoningChars
                            iterationToolCalls = chunk.toolCalls
                            iterationUsage = chunk.usage || iterationUsage
                            iterationCost = chunk.cost
                            iterationInfo = chunk.info
                        }
                    }
                } else {
                    const responseData: OpenAIResponse | { error: { message: string } } = await parseJsonResponseWithRepair(response, 'LLM response')
                    if ('error' in responseData) {
                        throw new Error('API Error: ' + responseData.error.message)
                    }
                    const { choices, usage: u } = responseData
                    iterationUsage = normalizeUsage(u) || iterationUsage
                    const firstChoice = choices[0]
                    const finishReason = firstChoice?.finish_reason
                    const message = firstChoice?.message
                    if (isMaxTokensFinishReason(finishReason)) {
                        iterationInfo = {
                            maxTokensReached: {
                                finishReason,
                                partialChars: (message?.content ?? '').length,
                            }
                        }
                    }
                    if (!message) {
                        throw new Error('API Error: Missing response message')
                    }
                    iterationToolCalls = message.tool_calls
                    const contentTracker = new ReasoningContentTracker()
                    contentTracker.appendReasoning(collectReasoningText(message))
                    contentTracker.appendMixed(message.content ?? '')
                    contentTracker.finish()
                    const snapshot = contentTracker.snapshot()
                    iterationText = snapshot.visibleText
                    iterationReasoningChars = snapshot.reasoningChars
                    iterationCost = extractServerCost(responseData)
                }

                usage = sumUsageTotals(usage, iterationUsage)
                cost = appendOptionalNumber(cost, iterationCost)

                const normalizedToolCalls = normalizeToolCalls(iterationToolCalls)
                textContent = mergeContinuationText(textContent, iterationText)
                toolCalls = normalizedToolCalls
                totalReasoningChars += iterationReasoningChars
                lastStreamText = textContent
                lastReasoningChars = totalReasoningChars
                const maxTokensInfo = iterationInfo?.maxTokensReached

                const shouldContinue = this.#shouldContinueAfterMaxTokens(iterationInfo, normalizedToolCalls, continuationAttempt)
                if (!shouldContinue) {
                    if (maxTokensInfo) {
                        maxTokensInfo.partialChars = textContent.length
                        logger.warn(
                            `LLM response hit max_tokens (finish_reason=${maxTokensInfo.finishReason}); returning partial content.`
                        )
                    }
                    info = iterationInfo
                    break
                }

                logger.warn(
                    `LLM response hit max_tokens (finish_reason=${maxTokensInfo!.finishReason}); requesting continuation ${continuationAttempt + 1}/${this.maxContinuationAttempts}.`
                )

                continuationAttempt += 1
                currentMessages = buildMaxTokensContinuationMessages(baseMessages, textContent)
            }
        } finally {
            endRequest()
            if (streamStarted) {
                this.#emitStream({ status: 'end', text: lastStreamText, reasoningChars: lastReasoningChars })
            }
        }

        return { textContent, toolCalls, usage, cost, info, requestMessages }
    }

    async #executeToolCalls(toolCalls: OpenAIToolCall[]): Promise<boolean> {
        for (const call of toolCalls) {
            this.#throwIfStopRequested()

            const tool = this.tools.find(t => t.name === call.function.name)
            if (!tool) {
                const err = `Unknown tool: ${call.function.name}`
                const toolMsg = this.fromOpenAIMessage({ role: 'tool', content: err, tool_call_id: call.id })
                this.pushMessage(toolMsg)
                this.#emitTool({ status: 'end', call, toolName: call.function.name, error: err })
                continue
            }

            this.#emitTool({ status: 'start', call, toolName: tool.name })
            let args: any = {}
            try {
                args = call.function.arguments ? parseJsonWithRepair(call.function.arguments, `Tool arguments for ${tool.name}`) : {}
            } catch (e) {
                const err = String((e as any)?.message ?? e ?? 'Unknown parse error')
                const toolMsg = this.fromOpenAIMessage({
                    role: 'tool',
                    content: JSON.stringify(buildToolArgumentParseError({
                        toolName: tool.name,
                        error: err,
                        rawArguments: String(call.function.arguments ?? ''),
                    })),
                    tool_call_id: call.id,
                })
                this.pushMessage(toolMsg)
                this.#emitTool({ status: 'end', call, toolName: tool.name, error: err })
                continue
            }
            const parsed = (tool.parameters as any as z.ZodType<any>).safeParse(args)
            if (!parsed.success) {
                const issues = parsed.error.issues.map(i => ({
                    path: formatZodIssuePath(i.path),
                    message: i.message,
                    code: i.code,
                }))
                const err = issues.map(i => `${i.path}: ${i.message}`).join('\n')
                const toolMsg = this.fromOpenAIMessage({
                    role: 'tool',
                    content: JSON.stringify(buildToolArgumentValidationError({
                        toolName: tool.name,
                        issues,
                        input: args,
                    })),
                    tool_call_id: call.id,
                })
                this.pushMessage(toolMsg)
                this.#emitTool({ status: 'end', call, toolName: tool.name, error: err })
                continue
            }

            try {
                const result: T | T[] = await Promise.resolve(tool.callback(
                    { ...parsed.data, call_id: call.id },
                    {
                        stopSignal: this.stopController.signal,
                        setToolState: () => { },
                        setSubAgent: () => { },
                    }
                ))
                const shouldSuppressToolMessage = tool.name === 'return' && this.#stopRequested
                if (!shouldSuppressToolMessage) {
                    if (Array.isArray(result)) {
                        for (const message of result as T[]) this.pushMessage(message)
                    } else {
                        this.pushMessage(result as T)
                    }
                }
                this.#emitTool({ status: 'end', call, toolName: tool.name, result })
                if (this.#stopRequested) {
                    return true
                }
            } catch (e: any) {
                const err = String(e?.message ?? e ?? 'Tool execution failed')
                const toolMsg = this.fromOpenAIMessage({
                    role: 'tool',
                    content: JSON.stringify(buildToolCallbackRuntimeError(e, err)),
                    tool_call_id: call.id,
                })
                this.pushMessage(toolMsg)
                this.#emitTool({ status: 'end', call, toolName: tool.name, error: err })
            }
        }

        return false
    }

    close() {
        // Used as a "Stop" signal by consumers (e.g. ChatAgent.stop()).
        // Abort the current request, but reset the controller so future requests work.
        this.#stopRequested = true
        this.#stopController.abort(createAbortError())
        this.#stopController = new AbortController()
    }

    clear() {
        this.stats = {
            inputTokens: 0,
            outputTokens: 0,
            cached_tokens: 0,
            totalCost: 0,
        }
        this.#lastRequestMessages = undefined

        // Use setMessages so message subscribers are notified consistently.
        this.setMessages([])
    }
}


/**LLM model with system prompt and multi-turn conversation */
export class LLM extends LLMBase<OpenAIMessage> {
    #requestListeners = new Set<(update: LLMRequestUpdate) => void>()
    #toolListeners = new Set<(update: LLMToolUpdate) => void>()
    #maxToolCallingHandler?: (update: LLMMaxToolCallingUpdate) => Promise<boolean> | boolean

    constructor(
        model: MODEL_NAME | AgentModelRole,
        systemPrompt: string = '',
        options: LLMBaseOptions = {},
    ) {
        super(model, systemPrompt, options)
    }

    toOpenAIMessage(message: OpenAIMessage): OpenAIMessage | OpenAIMessage[] {
        return message
    }
    fromOpenAIMessage(message: OpenAIMessage): OpenAIMessage {
        if (message.role === 'assistant') {
            return {
                ...message,
                tool_calls: normalizeToolCalls(message.tool_calls),
            }
        }
        return message
    }

    onRequestUpdate(listener: (update: LLMRequestUpdate) => void): () => void {
        this.#requestListeners.add(listener)
        return () => this.#requestListeners.delete(listener)
    }

    onToolUpdate(listener: (update: LLMToolUpdate) => void): () => void {
        this.#toolListeners.add(listener)
        return () => this.#toolListeners.delete(listener)
    }

    setMaxToolCallingHandler(handler?: (update: LLMMaxToolCallingUpdate) => Promise<boolean> | boolean) {
        this.#maxToolCallingHandler = handler
    }

    replaceMessages(messages: OpenAIMessage[]) {
        this.messages = messages.map(message => this.fromOpenAIMessage(message))
        this.sliceMessages(0, this.messages.length)
    }

    protected override handleRequestUpdate(update: LLMRequestUpdate) {
        for (const listener of this.#requestListeners) {
            listener(update)
        }
    }

    protected override handleToolUpdate(update: LLMToolUpdate) {
        for (const listener of this.#toolListeners) {
            listener(update)
        }
    }

    protected override async handleMaxToolCalling(update: LLMMaxToolCallingUpdate): Promise<boolean> {
        if (!this.#maxToolCallingHandler) return false
        return await this.#maxToolCallingHandler(update)
    }
}

// Model identifiers are provider-local. Select the provider explicitly through LLMTransportConfig.
export const ModelNames = [
    'anthropic/claude-sonnet-4.6',
    'deepseek/deepseek-v3.2',
    'deepseek/deepseek-v4-flash',
    'moonshotai/kimi-k2.6',
    'minimax/minimax-m2.7',
    `google/gemini-3.1-pro-preview`,
    `google/gemini-3-flash-preview`,
    'openai/gpt-5.4-mini',
    `openai/gpt-5.4`,
    `openai/gpt-5.3-codex`,
] as const

export type MODEL_NAME = typeof ModelNames[number] | (string & {})

// Tooling support for LLM (non-generic for simpler variance)
export type LLMTool = {
    name: string
    description: string
    parameters: z.ZodType<any>
    callback: (args: any, context: LLMToolCallbackContext) => Promise<any> | any
}

export async function editImage(
    prompt: string,
    options: {
        data?: object,
        imageUrl?: string,
        size?: { width: number, height: number },
        forTest?: boolean,
        signal?: AbortSignal,
    },
) {
    if (!options.imageUrl && !options.size) {
        throw new Error('editImage requires either imageUrl or size')
    }
    if (options.forTest) {
        logger.warn('editImage for test mode')
        const testImageURL = `https://picsum.photos/200/300`
        const blob = await (await fetch(testImageURL)).blob()
        return await blobToDataUrl(blob)
    }

    const system = `Return the edited image.`
    const questionText = `${system}\n\n${prompt};\n${JSON.stringify(options.data ?? {}, null, 2)}`
    const body: AIServiceEditImageRequestBody = {
        service: 'edit-image',
        prompt: questionText,
    }

    if (options.imageUrl) body.image_url = await publicImageURL(options.imageUrl)
    if (options.size) body.size = options.size

    const response = await Fetch(AI_URL, {
        method: 'POST',
        signal: options.signal,
        body: JSON.stringify(body)
    })

    const { status, output }: { status: string, output: string } = await parseJsonResponseWithRepair(response, 'Edit-image response')
    if (status !== 'succeeded' || output.length <= 0) {
        throw new Error('Prediction failed')
    }
    logger.record('edit-image', { prompt, data: options.data, imageUrl: options.imageUrl, size: options.size, output })
    return output
}

async function publicImageURL(url: string | Blob) {
    if (url instanceof Blob) {
        return publicBlobURL(url)
    }
    // If it's already a base64 URL or a public URL, return directly
    if (url.startsWith('data:') || url.startsWith('http')) {
        return url;
    }

    // If it's a blob URL, convert to base64
    if (url.startsWith('blob:')) {
        return new Promise<string>((resolve, reject) => {
            const img = new Image();
            img.crossOrigin = 'anonymous';

            img.onload = () => {
                const canvas = document.createElement('canvas');
                canvas.width = img.width;
                canvas.height = img.height;

                const ctx = canvas.getContext('2d');
                if (!ctx) {
                    reject(new Error('Failed to get canvas context'));
                    return;
                }

                ctx.drawImage(img, 0, 0);
                try {
                    const base64 = canvas.toDataURL('image/png');
                    resolve(base64);
                } catch (e) {
                    reject(e);
                }
            };

            img.onerror = () => reject(new Error('Failed to load image'));
            img.src = url;
        });
    }

    // For any other type of URL, try to fetch and convert to base64
    return fetch(url)
        .then(response => response.blob())
        .then(publicBlobURL);
}

async function publicBlobURL(blob: Blob) {
    return new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onloadend = () => resolve(reader.result as string);
        reader.onerror = reject;
        reader.readAsDataURL(blob);
    });
}

