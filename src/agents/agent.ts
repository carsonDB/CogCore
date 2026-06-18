import lodash from 'lodash'
import mime from 'mime'
import { z } from 'zod'

import type {
	LLMMaxToolCallingUpdate,
	LLMRequestUpdate,
	LLMStats,
	LLMStreamUpdate,
	LLMToolUpdate,
	LLMUsageMetadata,
	OpenAIContent,
	OpenAIMessage,
} from './llm.js'
import { LLM } from './llm.js'
import { AgentBudgetManager, DEFAULT_AGENT_REQUEST_MAX_TOKENS, resolveAgentBudgetConfig } from './agentBudget.js'
import type { AgentBudgetDecision } from './agentBudget.js'
import { parseJsonWithRepair } from './jsonUtils.js'
import { isToolAIErrorResult } from './chatTypes.js'
import type {
	AgentStatus,
	ChatMessage,
	ChatSessionState,
	ChatStatus,
	ToolAIResult,
	ToolMessage,
	ToolState,
	ToolWrittenItem,
	ToolWrittenOperation,
	UserMessage,
} from './chatTypes.js'
import { registerDefaultTools } from './defaultTools.js'
import { SubAgents } from './subAgents.js'
import { countEstimatedTokens, truncateTextToTokenLimit } from './tokenUtils.js'
import type { CogCore } from '../setup.js'

export type ImageNaturalSize = { width: number; height: number }

const IMAGE_LOAD_TIMEOUT_MS = 1500
const { cloneDeepWith } = lodash

export type AgentMessageStoreConfig = {
	namespace: string
	persistence: boolean
}

type PersistedAgentMessageState = {
	messages: ChatMessage[]
	assetUploadUrlsByName: Record<string, string>
}

export type AgentAssetStoreConfig = {
	namespace: string
	persistence: boolean
}

export type AgentBackendConfig = {
	namespace?: string
	persistence?: boolean
	messageStore?: AgentMessageStore
	assetStore?: AgentAssetStore
	ownMessageStore?: boolean
	ownAssetStore?: boolean
}

export type AgentConfig = {
	cog?: CogCore
	session?: AgentSession
	llm?: LLM
	systemPrompt?: string
	namespace?: string
	persistence?: boolean
	backend?: AgentBackend
	messageStore?: AgentMessageStore
	assetStore?: AgentAssetStore
	media?: boolean
	search?: boolean
	debug?: boolean
	maxTurnTokens?: number
	maxToolCalling?: number
}

export type AgentInstructionContext = {
	context?: string
	images?: string[]
	imageDetail?: 'low' | 'high'
}

export type AgentInstructionInput = string | AgentInstructionContext

export function formatInstructionWithContext(args: {
	instruction: string
	context?: string
	preamble?: string | string[]
	contextLabel?: string
	instructionLabel?: string
}): string {
	const instruction = String(args.instruction ?? '').trim()
	const context = String(args.context ?? '').trim()
	const preamble = Array.isArray(args.preamble)
		? args.preamble
		: typeof args.preamble === 'string'
			? [args.preamble]
			: []
	const contextLabel = String(args.contextLabel ?? 'Context').trim() || 'Context'
	const instructionLabel = String(args.instructionLabel ?? 'Instruction').trim() || 'Instruction'

	return [
		...preamble.map((text) => String(text ?? '').trim()).filter(Boolean),
		context ? `${contextLabel}:\n${context}` : '',
		`${instructionLabel}:\n${instruction}`,
	].filter(Boolean).join('\n\n')
}

export type SubAgentContext = {
	cog?: CogCore
	session: AgentSession
	parent: AgentBase
	stopSignal: AbortSignal
}

export type SubAgentHelper = {
	<TAgent extends AgentBase, TArgs extends object>(
		AgentClass: new (args: TArgs) => TAgent,
		args: TArgs,
	): TAgent
	create<TAgent extends AgentBase>(options: {
		agent: (context: SubAgentContext) => TAgent
	}): TAgent
}

export type AgentInitialContextResult = AgentInstructionContext & {
	instruction?: string
	replaceContext?: boolean
}

export type AgentInitialContextHookContext = {
	instruction: string
	context?: AgentInstructionInput
	stopSignal: AbortSignal
	setToolState: (state?: ToolState | null) => void
	setSubAgent: (args?: { agent: AgentBase; label: string } | null) => void
	subAgent: SubAgentHelper
}

export type AgentInitialContextHook = (
	context: AgentInitialContextHookContext
) => AgentInitialContextResult | string | void | Promise<AgentInitialContextResult | string | void>

const MAX_SAVED_CHAT_MESSAGES = 100
const DEFAULT_AGENT_MAX_TOOL_CALLING = 20
const MAX_AGENT_INSTRUCTION_CONTEXT_TOKENS = 2000

function createAgentNamespace(className: string): string {
	const normalizedClassName = String(className ?? '').trim() || 'Agent'
	if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
		return `${normalizedClassName}:${crypto.randomUUID()}`
	}
	return `${normalizedClassName}:${Date.now()}-${Math.random().toString(16).slice(2)}`
}

function requireConfiguredLLM(agentName: string): never {
	throw new Error(`${agentName} requires either an explicit llm or a local CogCore runtime. Create one with createCogCore(config) and pass it as { cog }.`)
}

export class AgentMessageStore {
	readonly namespace: string
	readonly persistence: boolean
	#memoryState: PersistedAgentMessageState

	constructor(args: AgentMessageStoreConfig) {
		this.namespace = args.namespace
		this.persistence = Boolean(args.persistence)
		this.#memoryState = emptyPersistedAgentMessageState()
	}

	loadMessages(): ChatMessage[] {
		return this.loadState().messages
	}

	saveMessages(msgs: ChatMessage[]): void {
		const nextState = this.loadState()
		nextState.messages = normalizePersistedMessages(msgs)
		this.saveState(nextState)
	}

	loadState(): PersistedAgentMessageState {
		if (!this.persistence) {
			return clonePersistedAgentMessageState(this.#memoryState)
		}
		const raw = localStorage.getItem(this.namespace)
		if (!raw) return emptyPersistedAgentMessageState()
		try {
			const parsed = parseJsonWithRepair(raw, `Persisted chat messages for namespace "${this.namespace}"`)
			return normalizePersistedAgentMessageState(parsed)
		} catch {
			throw new Error(`Failed to parse persisted chat messages for namespace "${this.namespace}"`)
		}
	}

	saveState(state: PersistedAgentMessageState): void {
		const normalized = normalizePersistedAgentMessageState(state)
		if (!this.persistence) {
			this.#memoryState = normalized
			return
		}
		try {
			localStorage.setItem(this.namespace, JSON.stringify(normalized))
		} catch (err) {
			throw new Error(`Failed to persist chat messages for namespace "${this.namespace}": ${String(err ?? '')}`)
		}
	}

	clearMessages(): void {
		if (!this.persistence) {
			this.#memoryState = emptyPersistedAgentMessageState()
			return
		}
		localStorage.removeItem(this.namespace)
	}
}

export class AgentAssetStore {
	readonly namespace: string
	readonly persistence: boolean
	#assetUploadUrlsByName: Map<string, string>
	#hasWrittenAssets: boolean
	#memoryAssetsByName: Map<string, Blob>

	constructor(args: AgentAssetStoreConfig) {
		this.namespace = args.namespace
		this.persistence = Boolean(args.persistence)
		this.#assetUploadUrlsByName = new Map()
		this.#hasWrittenAssets = false
		this.#memoryAssetsByName = new Map()
	}

	async clearAssets(): Promise<void> {
		if (!this.persistence) {
			this.#memoryAssetsByName.clear()
			this.#assetUploadUrlsByName.clear()
			this.#hasWrittenAssets = false
			return
		}
		if (!this.#hasWrittenAssets) return
		assertOPFSSupported()
		try {
			const nsDir = await getOPFSDirectoryNoCreate(this.namespace)
			await nsDir.removeEntry('assets', { recursive: true })
		} catch (err: any) {
			if (isNotFoundError(err)) return
			throw err
		} finally {
			invalidateOPFSDirectoryCache(this.namespace)
		}
	}

	setAssetUploadUrl(name: string, url: string): void {
		const rawName = String(name ?? '').trim()
		if (!rawName) return
		const key = sanitizeAssetName(rawName)
		const u = String(url ?? '').trim()
		if (!u) return
		this.#assetUploadUrlsByName.set(key, u)
	}

	getAssetUploadUrl(name: string): string | undefined {
		const rawName = String(name ?? '').trim()
		if (!rawName) return undefined
		return this.#assetUploadUrlsByName.get(sanitizeAssetName(rawName))
	}

	getAssetUploadUrlsByName(): Record<string, string> {
		return Object.fromEntries(this.#assetUploadUrlsByName.entries())
	}

	replaceAssetUploadUrlsByName(entries: Record<string, string> | undefined): void {
		this.#assetUploadUrlsByName.clear()
		for (const [rawName, rawUrl] of Object.entries(entries ?? {})) {
			const name = sanitizeAssetName(rawName)
			const url = String(rawUrl ?? '').trim()
			if (!name || !url) continue
			this.#assetUploadUrlsByName.set(name, url)
		}
	}

	resolveImageReferenceForModel(sourceOrName: string): string | undefined {
		const raw = String(sourceOrName ?? '').trim()
		if (!raw) return undefined
		if (isDataUrl(raw) || /^https?:\/\//i.test(raw)) return raw

		const normalized = normalizeSlashes(raw)
		const segs = normalized.split('/').filter(Boolean)
		if (segs.length === 3 && segs[0] === this.namespace && segs[1] === 'assets') {
			return this.getAssetUploadUrl(segs[2]!)
		}

		return this.getAssetUploadUrl(raw)
	}

	async ensureImageReferenceForModel(sourceOrName: string, options?: { signal?: AbortSignal }): Promise<string | undefined> {
		const raw = String(sourceOrName ?? '').trim()
		if (!raw) return undefined
		if (isDataUrl(raw) || /^https?:\/\//i.test(raw)) return raw

		const cached = this.resolveImageReferenceForModel(raw)
		if (cached) return cached

		const assetName = getAssetNameFromReference(this.namespace, raw)
		if (!assetName) return undefined

		const blob = await this.getAsset(assetName)
		options?.signal?.throwIfAborted?.()
		const uploadUrl = await buildModelUploadDataUrl(blob, await blobToDataUrl(blob))
		this.setAssetUploadUrl(assetName, uploadUrl)
		return uploadUrl
	}

	async saveAsset(options: { name: string; url: string; cacheUploadUrl?: boolean; signal?: AbortSignal }): Promise<{ name: string; mimeType: string; naturalSize?: ImageNaturalSize }> {
		const rawName = String(options.name ?? '').trim()
		if (!rawName) throw new Error('Asset name is empty')
		const url = String(options.url ?? '').trim()
		if (!url) throw new Error('Asset url is empty')

		const blob = await getAssetBySource(url, { signal: options.signal })
		const inferredMimeType = inferMimeTypeForStorage({ blob, sourceUrl: url, desiredName: rawName })
		if (!inferredMimeType) throw new Error('Cannot persist asset without a MIME type')

		const desiredFileName = ensureAssetFileNameHasExtension(rawName, inferredMimeType)
		const uniqueFileName = await this.makeUniqueAssetFileName(desiredFileName)

		if (this.persistence) {
			assertOPFSSupported()
			await writeBlobToOPFSAssets(this.namespace, blob, uniqueFileName)
		} else {
			this.#memoryAssetsByName.set(uniqueFileName, blob)
		}
		this.#hasWrittenAssets = true

		const naturalSize = await measureImageNaturalSize(blob)
		if (options.cacheUploadUrl) {
			this.setAssetUploadUrl(uniqueFileName, await buildModelUploadDataUrl(blob, url))
		}
		return { name: uniqueFileName, mimeType: inferredMimeType, naturalSize }
	}

	private async makeUniqueAssetFileName(desiredName: string): Promise<string> {
		const base = sanitizeAssetName(desiredName)
		let candidate = base
		let i = 2
		while (await this.hasAsset(candidate)) {
			candidate = addNumericSuffixBeforeExtension(base, i)
			i += 1
		}
		return candidate
	}

	async hasAsset(name: string): Promise<boolean> {
		const rawName = String(name ?? '').trim()
		if (!rawName) return false
		const key = sanitizeAssetName(rawName)
		if (!this.persistence) {
			return this.#memoryAssetsByName.has(key)
		}
		assertOPFSSupported()
		return await this.hasAssetSource(`${this.namespace}/assets/${key}`)
	}

	async hasAssetSource(source: string): Promise<boolean> {
		const s = String(source ?? '').trim()
		if (!s) return false
		const normalized = normalizeSlashes(s)
		const segs = normalized.split('/').filter(Boolean)
		if (segs.length !== 3) return false
		if (segs[0] !== this.namespace) return false
		if (segs[1] !== 'assets') return false
		const fileName = segs[2]!
		if (!this.persistence) {
			return this.#memoryAssetsByName.has(fileName)
		}
		assertOPFSSupported()
		try {
			const dir = await getOPFSDirectoryNoCreate(this.namespace, 'assets')
			await dir.getFileHandle(fileName, { create: false })
			return true
		} catch (err: any) {
			const name = String(err?.name ?? '')
			if (name === 'NotFoundError') return false
			console.warn('Failed to check if asset exists in OPFS:', s)
			return false
		}
	}

	async resolveAssetToDataUrl(nameOrSource: string, options?: { signal?: AbortSignal }): Promise<string> {
		const s = String(nameOrSource ?? '').trim()
		if (!s) return s
		if (isDataUrl(s)) return s
		if (/^https?:\/\//i.test(s)) {
			const resp = await fetch(s, { signal: options?.signal })
			if (!resp.ok) throw new Error(`Failed to fetch asset: ${resp.status}`)
			const blob = await resp.blob()
			return await blobToDataUrl(blob)
		}
		const blob = await this.getAsset(sanitizeAssetName(s))
		return await blobToDataUrl(blob)
	}

	async getAsset(name: string): Promise<Blob> {
		const rawName = String(name ?? '').trim()
		if (!rawName) throw new Error('Asset name is empty')
		const key = sanitizeAssetName(rawName)
		if (!this.persistence) {
			const blob = this.#memoryAssetsByName.get(key)
			if (!blob) throw new Error(`Asset not found: ${key}`)
			return blob
		}
		assertOPFSSupported()
		return await getAssetBySource(`${this.namespace}/assets/${key}`)
	}

	async buildAssetDataUrlsByName(names: string[]): Promise<Record<string, string>> {
		const out: Record<string, string> = {}
		await Promise.all((names ?? []).map(async (name) => {
			const rawName = String(name ?? '').trim()
			if (!rawName) return
			const key = sanitizeAssetName(rawName)
			try {
				out[key] = await this.resolveAssetToDataUrl(key)
			} catch {
				throw new Error(`Failed to resolve asset to data URL: ${key}`)
			}
		}))
		return out
	}

	get hasWrittenAssets(): boolean {
		return this.#hasWrittenAssets
	}

	listKnownAssetNames(filter?: { mimePrefix?: string }): string[] {
		const out: string[] = []
		const seen = new Set<string>()
		const prefix = String(filter?.mimePrefix ?? '').trim()
		const pushIfAllowed = (name: string, mimeType?: string) => {
			const normalizedName = sanitizeAssetName(String(name ?? '').trim())
			if (!normalizedName || seen.has(normalizedName)) return
			const normalizedMimeType = String(mimeType ?? '').trim()
			const resolvedMimeType = normalizedMimeType || String(mime.getType(normalizedName) ?? '').trim()
			if (prefix && !resolvedMimeType.startsWith(prefix)) return
			seen.add(normalizedName)
			out.push(normalizedName)
		}

		for (const [name, blob] of this.#memoryAssetsByName.entries()) {
			pushIfAllowed(name, blob.type)
		}
		for (const name of this.#assetUploadUrlsByName.keys()) {
			pushIfAllowed(name)
		}

		return out
	}
}

export class AgentBackend {
	readonly messageStore!: AgentMessageStore
	readonly assets!: AgentAssetStore
	readonly #ownMessageStore: boolean
	readonly #ownAssetStore: boolean

	constructor(args: AgentBackendConfig) {
		const messageStore = args.messageStore
		const assetStore = args.assetStore
		if (messageStore instanceof AgentMessageStore && assetStore instanceof AgentAssetStore) {
			this.messageStore = messageStore
			this.assets = assetStore
			this.#ownMessageStore = Boolean(args.ownMessageStore)
			this.#ownAssetStore = Boolean(args.ownAssetStore)
			this.hydratePersistedState()
			return
		}
		const namespace = String(args.namespace ?? '').trim()
		if (!namespace) {
			throw new Error('AgentBackend requires a namespace when messageStore and assetStore are not injected')
		}
		const persistence = args.persistence === true

		this.messageStore = new AgentMessageStore({
			namespace,
			persistence,
		})
		this.assets = new AgentAssetStore({
			namespace,
			persistence,
		})
		this.#ownMessageStore = true
		this.#ownAssetStore = true
		this.hydratePersistedState()
	}

	get assetStore(): AgentAssetStore {
		return this.assets
	}

	private hydratePersistedState(): void {
		const persisted = this.messageStore.loadState()
		this.assets.replaceAssetUploadUrlsByName(persisted.assetUploadUrlsByName)
	}

	private persistStateSnapshot(messages?: ChatMessage[]): void {
		const persisted = this.messageStore.loadState()
		this.messageStore.saveState({
			messages: Array.isArray(messages) ? normalizePersistedMessages(messages) : persisted.messages,
			assetUploadUrlsByName: this.assets.getAssetUploadUrlsByName(),
		})
	}

	get namespace(): string {
		return this.messageStore.namespace
	}

	get persistence(): boolean {
		return this.messageStore.persistence
	}

	loadMessages(): ChatMessage[] {
		const persisted = this.messageStore.loadState()
		this.assets.replaceAssetUploadUrlsByName(persisted.assetUploadUrlsByName)
		return persisted.messages
	}

	saveMessages(msgs: ChatMessage[]): void {
		this.persistStateSnapshot(msgs)
	}

	clearMessages(): void {
		if (!this.#ownMessageStore) return
		this.messageStore.clearMessages()
	}

	async clearAssets(): Promise<void> {
		if (!this.#ownAssetStore) return
		await this.assets.clearAssets()
	}

	async clear(): Promise<void> {
		this.clearMessages()
		await this.clearAssets()
	}

	listAssetNames(filter?: { mimePrefix?: string }): string[] {
		const out: string[] = []
		const seen = new Set<string>()
		const prefix = String(filter?.mimePrefix ?? '').trim()
		const pushName = (name: string, mimeType?: string) => {
			const normalizedName = String(name ?? '').trim()
			if (!normalizedName || seen.has(normalizedName)) return
			const normalizedMimeType = String(mimeType ?? '').trim()
			const resolvedMimeType = normalizedMimeType || String(mime.getType(normalizedName) ?? '').trim()
			if (prefix && !resolvedMimeType.startsWith(prefix)) return
			seen.add(normalizedName)
			out.push(normalizedName)
		}
		const msgs = this.loadMessages() ?? []
		for (const m of msgs) {
			if (!m || m.role !== 'tool') continue
			const assets = Array.isArray(m.assets) ? m.assets : []
			for (const asset of assets) {
				const name = typeof asset?.name === 'string' ? asset.name : ''
				const mimeType = typeof asset?.mimeType === 'string' ? asset.mimeType : ''
				pushName(name, mimeType)
			}
		}
		for (const name of this.assets.listKnownAssetNames(filter)) {
			pushName(name)
		}
		return out
	}

	setAssetUploadUrl(name: string, url: string): void {
		this.assets.setAssetUploadUrl(name, url)
		this.persistStateSnapshot()
	}

	getAssetUploadUrl(name: string): string | undefined {
		return this.assets.getAssetUploadUrl(name)
	}

	resolveImageReferenceForModel(sourceOrName: string): string | undefined {
		return this.assets.resolveImageReferenceForModel(sourceOrName)
	}

	async ensureImageReferenceForModel(sourceOrName: string, options?: { signal?: AbortSignal }): Promise<string | undefined> {
		const uploadUrl = await this.assets.ensureImageReferenceForModel(sourceOrName, options)
		if (uploadUrl) this.persistStateSnapshot()
		return uploadUrl
	}

	async saveAsset(options: { name: string; url: string; cacheUploadUrl?: boolean; signal?: AbortSignal }): Promise<{ name: string; mimeType: string; naturalSize?: ImageNaturalSize }> {
		const result = await this.assets.saveAsset(options)
		this.persistStateSnapshot()
		return result
	}

	async hasAsset(name: string): Promise<boolean> {
		return await this.assets.hasAsset(name)
	}

	async hasAssetSource(source: string): Promise<boolean> {
		return await this.assets.hasAssetSource(source)
	}

	async resolveAssetToDataUrl(nameOrSource: string, options?: { signal?: AbortSignal }): Promise<string> {
		return await this.assets.resolveAssetToDataUrl(nameOrSource, options)
	}

	async getAsset(name: string): Promise<Blob> {
		return await this.assets.getAsset(name)
	}

	async buildAssetDataUrlsByName(names: string[]): Promise<Record<string, string>> {
		return await this.assets.buildAssetDataUrlsByName(names)
	}
	}

function isDataUrl(s: string): boolean {
	return /^data:/i.test(s)
}

export type AgentSessionConfig = {
	backend: AgentBackend
}

export class AgentSession {
	readonly backend: AgentBackend

	constructor(args: AgentSessionConfig) {
		this.backend = args.backend
	}
}

function getAssetNameFromReference(namespace: string, sourceOrName: string): string | undefined {
	const raw = String(sourceOrName ?? '').trim()
	if (!raw || isDataUrl(raw) || /^https?:\/\//i.test(raw)) return undefined
	const normalized = normalizeSlashes(raw)
	const segs = normalized.split('/').filter(Boolean)
	if (segs.length === 3 && segs[0] === namespace && segs[1] === 'assets') return segs[2]
	return sanitizeAssetName(raw)
}

function emptyPersistedAgentMessageState(): PersistedAgentMessageState {
	return {
		messages: [],
		assetUploadUrlsByName: {},
	}
}

function normalizePersistedMessages(messages: ChatMessage[] | undefined): ChatMessage[] {
	return limitSavedChatMessages((messages ?? []).map(m => toPersistedChatMessage(m)))
}

function normalizePersistedAssetUploadUrls(value: unknown): Record<string, string> {
	if (!isObjectRecord(value)) return {}
	const out: Record<string, string> = {}
	for (const [rawName, rawUrl] of Object.entries(value)) {
		const name = sanitizeAssetName(rawName)
		const url = String(rawUrl ?? '').trim()
		if (!name || !url) continue
		out[name] = url
	}
	return out
}

function normalizePersistedAgentMessageState(value: unknown): PersistedAgentMessageState {
	if (Array.isArray(value)) {
		return {
			messages: normalizePersistedMessages(value as ChatMessage[]),
			assetUploadUrlsByName: {},
		}
	}
	if (!isObjectRecord(value)) return emptyPersistedAgentMessageState()
	return {
		messages: normalizePersistedMessages(Array.isArray(value.messages) ? value.messages as ChatMessage[] : []),
		assetUploadUrlsByName: normalizePersistedAssetUploadUrls(value.assetUploadUrlsByName),
	}
}

function clonePersistedAgentMessageState(state: PersistedAgentMessageState): PersistedAgentMessageState {
	return {
		messages: [...state.messages],
		assetUploadUrlsByName: { ...state.assetUploadUrlsByName },
	}
}

function limitSavedChatMessages<T>(messages: T[]): T[] {
	if (!Array.isArray(messages) || messages.length <= MAX_SAVED_CHAT_MESSAGES) {
		return Array.isArray(messages) ? messages : []
	}
	return messages.slice(-MAX_SAVED_CHAT_MESSAGES)
}

function toPersistedChatMessage(m: ChatMessage): ChatMessage {
	const anyMsg: any = m as any
	if (!anyMsg || typeof anyMsg !== 'object') return m
	const role = anyMsg.role
	if (role === 'user') {
		return {
			role: 'user',
			instruction: String(anyMsg.instruction ?? ''),
			turnId: typeof anyMsg.turnId === 'string' ? anyMsg.turnId : undefined,
			context: typeof anyMsg.context === 'string' && anyMsg.context.trim()
				? anyMsg.context
				: undefined,
			status: normalizeChatStatus(anyMsg.status),
			images: Array.isArray(anyMsg.images) ? anyMsg.images : undefined,
			imageDetail: anyMsg.imageDetail === 'low' || anyMsg.imageDetail === 'high' ? anyMsg.imageDetail : undefined,
		}
	}
	if (role === 'assistant') {
		return {
			role: 'assistant',
			content: String(anyMsg.content ?? ''),
			toolCalls: Array.isArray(anyMsg.toolCalls) ? anyMsg.toolCalls : undefined,
		}
	}
	if (role === 'tool') {
		return {
			role: 'tool',
			toolCallId: typeof anyMsg.toolCallId === 'string' ? anyMsg.toolCallId : undefined,
			messageId: typeof anyMsg.messageId === 'string' ? anyMsg.messageId : undefined,
			forUser: String(anyMsg.forUser ?? ''),
			forAI: anyMsg.forAI,
			written: normalizeToolWrittenItems(anyMsg.written),
			assets: Array.isArray(anyMsg.assets) ? anyMsg.assets : undefined,
		} as ToolMessage
	}
	return m
	}

function assertJsonSerializableToolPayload(p: ToolPayload, meta: { toolName: string; toolArgs: any }): void {
	try {
		JSON.stringify(p)
	} catch (err) {
	console.error('Tool returned a non-JSON-serializable payload. Fix the tool to only return JSON-safe values.', {
			toolName: meta.toolName,
			toolArgs: meta.toolArgs,
			payload: p,
			error: String((err as any)?.message ?? err),
		})
		throw err
	}
	}

function sanitizeAssetName(name: string | undefined): string {
	const trimmed = (name ?? '').trim()
	const safe = trimmed
		.replace(/\s+/g, '_')
		.replace(/[^a-zA-Z0-9._\-]/g, '')
		.replace(/_+/g, '_')
		.replace(/\-+/g, '-')
		.replace(/\.{2,}/g, '.')
		.slice(0, 120)
	return safe || 'asset'
	}

function normalizeSlashes(s: string): string {
	return s.replace(/^\//, '').replace(/\\/g, '/')
	}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
	}

function normalizeChatStatus(value: unknown): ChatStatus | undefined {
	if (!isObjectRecord(value)) return undefined
	const hasForAI = Object.prototype.hasOwnProperty.call(value, 'forAI')
	const forAI = hasForAI ? (value as { forAI?: unknown }).forAI : undefined
	const forUser = Array.isArray((value as { forUser?: unknown }).forUser)
		? ((value as { forUser?: unknown[] }).forUser ?? [])
			.map((item) => (typeof item === 'string' ? item : String(item ?? '')))
			.map((item) => item.trim())
			.filter(Boolean)
		: []
	if (!hasForAI && forUser.length === 0) return undefined
	return { forAI: forAI as ToolAIResult, forUser }
	}

function isToolWrittenOperation(value: unknown): value is ToolWrittenOperation {
	return value === 'add' || value === 'edit' || value === 'remove'
	}

function normalizeToolWrittenItem(value: unknown): ToolWrittenItem | undefined {
	if (!isObjectRecord(value)) return undefined
	if (!isToolWrittenOperation(value.operation)) return undefined
	const name = String(value.name ?? '').trim()
	if (!name) return undefined
	return { operation: value.operation, name }
	}

function normalizeToolWrittenItems(value: unknown): ToolWrittenItem[] | undefined {
	if (!Array.isArray(value)) return undefined
	const out: ToolWrittenItem[] = []
	for (const item of value) {
		const normalized = normalizeToolWrittenItem(item)
		if (!normalized) continue
		out.push(normalized)
	}
	return out.length > 0 ? out : undefined
	}

function mergeToolWrittenItems(...groups: Array<ToolWrittenItem[] | undefined>): ToolWrittenItem[] | undefined {
	const out: ToolWrittenItem[] = []
	const seen = new Set<string>()
	for (const group of groups) {
		if (!Array.isArray(group)) continue
		for (const item of group) {
			const normalized = normalizeToolWrittenItem(item)
			if (!normalized) continue
			const key = `${normalized.operation}|${normalized.name}`
			if (seen.has(key)) continue
			seen.add(key)
			out.push(normalized)
		}
	}
	return out.length > 0 ? out : undefined
}

function normalizeToolAsset(value: unknown): NonNullable<ToolMessage['assets']>[number] | undefined {
	if (!isObjectRecord(value)) return undefined
	const name = String(value.name ?? '').trim()
	const mimeType = String(value.mimeType ?? '').trim()
	if (!name || !mimeType) return undefined
	const upload = typeof value.upload === 'boolean' ? value.upload : undefined
	const kind = value.kind === 'image' || value.kind === 'file' ? value.kind : undefined
	const url = typeof value.url === 'string' && value.url.trim() ? value.url.trim() : undefined
	return { name, mimeType, upload, kind, url }
}

function mergeToolAssets(...groups: Array<ToolMessage['assets'] | undefined>): ToolMessage['assets'] {
	const out: NonNullable<ToolMessage['assets']> = []
	const seen = new Set<string>()
	for (const group of groups) {
		if (!Array.isArray(group)) continue
		for (const item of group) {
			const normalized = normalizeToolAsset(item)
			if (!normalized) continue
			const key = [normalized.name, normalized.mimeType, normalized.kind ?? '', normalized.upload === true ? '1' : '0', normalized.url ?? ''].join('|')
			if (seen.has(key)) continue
			seen.add(key)
			out.push(normalized)
		}
	}
	return out.length > 0 ? out : undefined
}

async function blobToDataUrl(blob: Blob): Promise<string> {
	return await new Promise((resolve, reject) => {
		const reader = new FileReader()
		reader.onerror = () => reject(new Error('Failed to read blob as data URL'))
		reader.onload = () => resolve(String(reader.result || ''))
		reader.readAsDataURL(blob)
	})
	}

function isSvgMimeType(mimeType: string | undefined): boolean {
	return String(mimeType ?? '').trim().toLowerCase() === 'image/svg+xml'
}

function isSvgDataUrl(url: string): boolean {
	return /^data:image\/svg\+xml[;,]/i.test(String(url ?? '').trim())
}

function sanitizeImageNaturalSize(width: number, height: number): ImageNaturalSize | undefined {
	if (!Number.isFinite(width) || !Number.isFinite(height)) return undefined
	const safeWidth = Math.max(1, Math.round(width))
	const safeHeight = Math.max(1, Math.round(height))
	if (safeWidth <= 0 || safeHeight <= 0) return undefined
	return { width: safeWidth, height: safeHeight }
}

async function buildModelUploadDataUrl(blob: Blob, sourceUrl: string): Promise<string> {
	const preferredUrl = isDataUrl(sourceUrl) ? sourceUrl : await blobToDataUrl(blob)
	if (!isSvgMimeType(blob.type) && !isSvgDataUrl(preferredUrl)) return preferredUrl
	const rasterized = await rasterizeSvgBlobToPngDataUrl(blob)
	return rasterized || preferredUrl
}

async function rasterizeSvgBlobToPngDataUrl(blob: Blob): Promise<string | undefined> {
	if (!isSvgMimeType(blob.type)) return undefined
	if (typeof document === 'undefined') return undefined

	try {
		const svgDataUrl = await blobToDataUrl(blob)
		const fallbackSize = await inferSvgIntrinsicSize(blob)
		const image = await loadImageElement(svgDataUrl, IMAGE_LOAD_TIMEOUT_MS)
		if (!image) return undefined

		const targetSize = sanitizeImageNaturalSize(
			image.naturalWidth || fallbackSize?.width || 0,
			image.naturalHeight || fallbackSize?.height || 0,
		)
		if (!targetSize) return undefined

		const canvas = document.createElement('canvas')
		canvas.width = targetSize.width
		canvas.height = targetSize.height
		const context = canvas.getContext('2d')
		if (!context) return undefined
		context.clearRect(0, 0, targetSize.width, targetSize.height)
		context.drawImage(image, 0, 0, targetSize.width, targetSize.height)
		return canvas.toDataURL('image/png')
	} catch (error) {
		console.warn('Failed to rasterize SVG asset for model upload', { error })
		return undefined
	}
}

async function loadImageElement(src: string, timeoutMs: number): Promise<HTMLImageElement | undefined> {
	if (typeof Image === 'undefined') return undefined
	return await new Promise((resolve) => {
		const image = new Image()
		let settled = false
		const finalize = (result?: HTMLImageElement) => {
			if (settled) return
			settled = true
			clearTimeout(timeoutId)
			resolve(result)
		}
		const timeoutId = setTimeout(() => finalize(undefined), timeoutMs)
		image.onload = () => finalize(image)
		image.onerror = () => finalize(undefined)
		image.src = src
	})
}

async function inferSvgIntrinsicSize(blob: Blob): Promise<ImageNaturalSize | undefined> {
	if (!isSvgMimeType(blob.type)) return undefined
	try {
		const text = await blob.text()
		const width = parseSvgDimension(text, 'width')
		const height = parseSvgDimension(text, 'height')
		const direct = sanitizeImageNaturalSize(width, height)
		if (direct) return direct

		const viewBoxMatch = /viewBox\s*=\s*["']\s*[-+]?\d*\.?\d+(?:[eE][-+]?\d+)?\s+[-+]?\d*\.?\d+(?:[eE][-+]?\d+)?\s+([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s+([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s*["']/i.exec(text)
		if (!viewBoxMatch) return undefined
		return sanitizeImageNaturalSize(Number(viewBoxMatch[1]), Number(viewBoxMatch[2]))
	} catch {
		return undefined
	}
}

function parseSvgDimension(svgText: string, attributeName: 'width' | 'height'): number {
	const match = new RegExp(`${attributeName}\\s*=\\s*["']\\s*([-+]?\\d*\\.?\\d+(?:[eE][-+]?\\d+)?)(?:px)?\\s*["']`, 'i').exec(svgText)
	if (!match) return 0
	const value = Number(match[1])
	return Number.isFinite(value) ? value : 0
}

type OPFSDirHandle = FileSystemDirectoryHandle

let opfsRootPromise: Promise<OPFSDirHandle> | null = null
const opfsDirPromises = new Map<string, Promise<OPFSDirHandle>>()

function isOPFSSupported(): boolean {
	return typeof navigator !== 'undefined' && 'storage' in navigator && 'getDirectory' in (navigator as any).storage
	}

function assertOPFSSupported(): void {
	if (!isOPFSSupported()) throw new Error('OPFS is required but not supported in this environment')
	}

async function getOPFSRoot(): Promise<OPFSDirHandle> {
	if (!isOPFSSupported()) throw new Error('OPFS is not supported in this environment')
	if (!opfsRootPromise) {
		opfsRootPromise = (navigator as any).storage.getDirectory() as Promise<OPFSDirHandle>
	}
	return opfsRootPromise
	}

async function getOPFSDirectoryNoCreate(...segments: string[]): Promise<OPFSDirHandle> {
	const cleaned = segments.filter(Boolean).map(s => String(s))
	let dir = await getOPFSRoot()
	for (const seg of cleaned) {
		dir = await dir.getDirectoryHandle(seg, { create: false })
	}
	return dir
	}

async function getOPFSDirectory(...segments: string[]): Promise<OPFSDirHandle> {
	const cleaned = segments.filter(Boolean).map(s => String(s))
	const key = cleaned.join('/')
	if (opfsDirPromises.has(key)) return opfsDirPromises.get(key)!

	const promise = (async () => {
		let dir = await getOPFSRoot()
		for (const seg of cleaned) {
			dir = await dir.getDirectoryHandle(seg, { create: true })
		}
		return dir
	})()

	opfsDirPromises.set(key, promise)
	return promise
	}

function invalidateOPFSDirectoryCache(prefix?: string): void {
	if (!prefix) {
		opfsDirPromises.clear()
		return
	}
	for (const key of Array.from(opfsDirPromises.keys())) {
		if (key === prefix || key.startsWith(`${prefix}/`)) {
			opfsDirPromises.delete(key)
		}
	}
	}

function isNotFoundError(err: unknown): boolean {
	return String((err as any)?.name ?? '') === 'NotFoundError'
	}

async function writeBlobToOPFSAssets(namespace: string, blob: Blob, id?: string): Promise<string> {
	const ns = String(namespace ?? '').trim() || 'assets'
	const baseId =
		(id ?? (typeof crypto !== 'undefined' && typeof (crypto as any).randomUUID === 'function'
			? (crypto as any).randomUUID()
			: `${Date.now()}-${Math.random().toString(16).slice(2)}`))
	const ext = mimeTypeToFileExtension(blob.type)
	const fileId = ext ? ensureEndsWithExtension(baseId, ext) : baseId

	let lastError: unknown
	for (let attempt = 0; attempt < 2; attempt += 1) {
		try {
			const dir = await getOPFSDirectory(ns, 'assets')
			const fileHandle = await dir.getFileHandle(fileId, { create: true })
			const writable = await fileHandle.createWritable()
			await writable.write(blob)
			await writable.close()
			return `${ns}/assets/${fileId}`
		} catch (err) {
			lastError = err
			if (!isNotFoundError(err) || attempt > 0) throw err
			invalidateOPFSDirectoryCache(ns)
		}
	}

	throw lastError
	}

function mimeTypeToFileExtension(mimeType: string | undefined): string | undefined {
	const mt = String(mimeType ?? '').trim().toLowerCase()
	if (!mt) return undefined
	const main = mt.split(';', 1)[0]!.trim()
	return mime.getExtension(main) ?? undefined
	}

function ensureEndsWithExtension(fileName: string, ext: string): string {
	const n = String(fileName ?? '').trim()
	const e = String(ext ?? '').trim().toLowerCase().replace(/^\./, '')
	if (!n || !e) return n
	const lower = n.toLowerCase()
	if (lower.endsWith(`.${e}`)) return n
	const m = /^(.*)\.([a-z0-9]{1,8})$/i.exec(n)
	if (m) {
		const base = m[1] ?? ''
		const current = String(m[2] ?? '').toLowerCase()
		if (isKnownFileExtension(current)) return `${base}.${e}`
	}
	return `${n}.${e}`
	}

function isKnownFileExtension(ext: string): boolean {
	const e = String(ext ?? '').trim().toLowerCase()
	if (!e) return false
	return Boolean(mime.getType(e))
	}

function ensureAssetFileNameHasExtension(desiredName: string, mimeType: string): string {
	const safe = sanitizeAssetName(desiredName)
	const ext = mimeTypeToFileExtension(mimeType) ?? inferExtensionFromMimeSubtype(mimeType)
	return ext ? ensureEndsWithExtension(safe, ext) : safe
	}

function inferExtensionFromMimeSubtype(mimeType: string | undefined): string | undefined {
	const mt = String(mimeType ?? '').trim().toLowerCase()
	if (!mt) return undefined
	const main = mt.split(';', 1)[0]!.trim()
	const parts = main.split('/')
	if (parts.length !== 2) return undefined
	let sub = parts[1]!.trim()
	const plus = sub.indexOf('+')
	if (plus >= 0) sub = sub.slice(0, plus)
	if (sub === 'jpeg') sub = 'jpg'
	if (!/^[a-z0-9]{1,8}$/.test(sub)) return undefined
	return sub
	}

function inferMimeTypeForStorage(args: { blob: Blob; sourceUrl: string; desiredName: string }): string {
	const mt = String(args.blob?.type ?? '').trim()
	if (mt) return mt
	const fromDataUrl = parseMimeTypeFromDataUrl(args.sourceUrl)
	if (fromDataUrl) return fromDataUrl
	const fromName = inferMimeTypeFromFileName(args.desiredName)
	if (fromName) return fromName
	return ''
	}

function parseMimeTypeFromDataUrl(url: string): string {
	const s = String(url ?? '').trim()
	if (!/^data:/i.test(s)) return ''
	const m = /^data:([^;,]+)[;,]/i.exec(s)
	return String(m?.[1] ?? '').trim()
	}

function inferMimeTypeFromFileName(name: string): string {
	const s = String(name ?? '').trim()
	if (!s) return ''
	const mt = mime.getType(s)
	return mt ? String(mt) : ''
	}

function addNumericSuffixBeforeExtension(fileName: string, i: number): string {
	const n = String(fileName ?? '').trim()
	if (!n) return n
	const m = /^(.*?)(\.[a-z0-9]{1,8})$/i.exec(n)
	if (!m) return `${n}-${i}`
	const base = m[1] ?? n
	const ext = m[2] ?? ''
	return `${base}-${i}${ext}`
	}

async function readBlobFromOPFSPath(path: string): Promise<File> {
	const normalized = normalizeSlashes(path)
	const segs = normalized.split('/').filter(Boolean)
	if (segs.length < 2) throw new Error('Invalid OPFS path')
	const dirSegs = segs.slice(0, -1)
	const fileName = segs[segs.length - 1]!

	const dir = await getOPFSDirectory(...dirSegs)
	const fileHandle = await dir.getFileHandle(fileName)
	const file = await fileHandle.getFile()
	return file
	}

async function measureImageNaturalSize(blob: Blob): Promise<ImageNaturalSize | undefined> {
	try {
		if (!blob.type || !blob.type.startsWith('image/')) return undefined
		const fallbackSvgSize = isSvgMimeType(blob.type) ? await inferSvgIntrinsicSize(blob) : undefined
		const url = URL.createObjectURL(blob)
		try {
			const img = await loadImageElement(url, IMAGE_LOAD_TIMEOUT_MS)
			if (!img) return undefined
			const measured = sanitizeImageNaturalSize(img?.naturalWidth ?? 0, img?.naturalHeight ?? 0)
			return measured || fallbackSvgSize
		} finally {
			URL.revokeObjectURL(url)
		}
	} catch {
		console.warn('Failed to measure image natural size')
		return undefined
	}
}

async function getAssetBySource(source: string, options?: { signal?: AbortSignal }): Promise<Blob> {
	const s = String(source ?? '').trim()
	if (!s) throw new Error('asset source is empty')

	if (/^(data:|https?:\/\/)/i.test(s)) {
		const resp = await fetch(s, { signal: options?.signal })
		if (!resp.ok) throw new Error(`Failed to fetch asset: ${resp.status}`)
		return await resp.blob()
	}

	assertOPFSSupported()
	const normalized = normalizeSlashes(s)
	return await readBlobFromOPFSPath(normalized)
	}

function roundFloatsDeep(value: any): any {
	if (typeof value === 'number') {
		if (!Number.isFinite(value)) return value
		if (Number.isInteger(value)) return value
		return Math.round(value * 100) / 100
	}
	if (typeof value === 'bigint') return value.toString()
	if (!value || typeof value !== 'object') return value

	const seen = new WeakSet<object>()
	return cloneDeepWith(value, (v) => {
		if (typeof v === 'number') {
			if (!Number.isFinite(v)) return v
			if (Number.isInteger(v)) return v
			return Math.round(v * 100) / 100
		}
		if (typeof v === 'bigint') return v.toString()
		if (v && typeof v === 'object') {
			if (seen.has(v)) return '[Circular]'
			seen.add(v)
		}
		return undefined
	})
	}

type ToolPayload = {
	forAI: ToolAIResult
	forUser: string
	assets?: ToolMessage['assets']
	written?: ToolMessage['written']
}

const USER_FACING_TEXT_MAX_TOKENS = 40

function normalizeUserFacingText(value: unknown, maxTokens = USER_FACING_TEXT_MAX_TOKENS): string {
	const text = String(value ?? '').replace(/\s+/g, ' ').trim()
	if (!text) return ''
	if (countEstimatedTokens(text) <= maxTokens) return text
	return truncateTextToTokenLimit(text, maxTokens, { suffix: '...' })
}

function normalizeToolPayload(value: unknown): ToolPayload {
	if (Array.isArray(value)) throw new Error('Tool callback must return an object with { forUser, forAI } (arrays are not supported)')
	if (!isObjectRecord(value)) throw new Error('Tool callback must return an object with { forUser, forAI }')

	const forUser = value.forUser
	const hasForUser = typeof forUser === 'string'
	const hasForAI = Object.prototype.hasOwnProperty.call(value, 'forAI')
	if (!hasForUser || !hasForAI) {
		throw new Error('Tool callback must return an object with both { forUser: string, forAI: any }')
	}
	let written: ToolMessage['written'] | undefined
	if (Object.prototype.hasOwnProperty.call(value, 'written')) {
		const rawWritten = (value as { written?: unknown }).written
		if (rawWritten != null) {
			if (!Array.isArray(rawWritten)) {
				throw new Error('Tool callback written must be an array of { operation, name }')
			}
			written = rawWritten.map((item) => {
				if (!isObjectRecord(item)) {
					throw new Error('Tool callback written item must be an object with { operation, name }')
				}
				if (!isToolWrittenOperation(item.operation)) {
					throw new Error('Tool callback written.operation must be one of: add | edit | remove')
				}
				const name = String(item.name ?? '').trim()
				if (!name) throw new Error('Tool callback written.name must be a non-empty string')
				return { operation: item.operation, name } as ToolWrittenItem
			})
			if (written.length === 0) {
				written = undefined
			}
		}
	}

	return {
		forUser: normalizeUserFacingText(forUser),
		forAI: value.forAI as ToolAIResult,
		assets: Array.isArray(value.assets) ? value.assets as ToolMessage['assets'] : undefined,
		written,
	}
	}

function toolUserFacingTextFromParsedContent(value: unknown): string {
	if (!isObjectRecord(value)) return ''
	if (typeof value.forUser === 'string' && value.forUser.trim()) return normalizeUserFacingText(value.forUser)
	if (typeof value.error === 'string' && typeof value.message === 'string') return normalizeUserFacingText(`${value.error}: ${value.message}`)
	if (typeof value.error === 'string') return normalizeUserFacingText(value.error)
	if (typeof value.message === 'string') return normalizeUserFacingText(value.message)
	if (value.ok === false && typeof value.stage === 'string') return normalizeUserFacingText(`Tool failed at stage: ${value.stage}`)
	return ''
	}

function isToolPayloadEnvelope(value: unknown): value is { forUser: unknown; forAI: unknown } {
	if (!isObjectRecord(value)) return false
	return Object.prototype.hasOwnProperty.call(value, 'forUser')
		&& Object.prototype.hasOwnProperty.call(value, 'forAI')
	}

const DEBUG_FAULT_RESULT_THRESHOLD = 3

function hasFailureText(text: string): boolean {
	return /(error|failed|failure|exception|invalid|not found|denied|unable|fault)/i.test(text)
}

function isFaultResultMessage(message: ChatMessage): boolean {
	if (message.role !== 'tool') return false
	if (isToolAIErrorResult(message.forAI)) return true
	const forAI = message.forAI
	if (isObjectRecord(forAI) && forAI.ok === false) {
		return true
	}
	return hasFailureText(String(message.forUser ?? '').trim())
}

export class AgentBase {
	messages: ChatMessage[] = []
	state: ChatSessionState
	readonly cog?: CogCore
	readonly session: AgentSession
	readonly llm: LLM
	readonly messageStore: AgentMessageStore
	readonly assetStore: AgentAssetStore
	readonly backend: AgentBackend
	protected readonly subAgents: SubAgents
	#updateListeners = new Set<(messages: ChatMessage[]) => void>()
	#streamListeners = new Set<(update: LLMStreamUpdate) => void>()
	#llmMessageCursor = 0
	#pendingToolCallingApproval?: { resolve: (allow: boolean) => void }
	#manualStopInEffect = false
	#debugEnabled = false
	#debugLabel = 'Agent'
	#lastDebugMessagesRef?: ChatMessage[]
	#lastHighFaultResultCount = 0
	readonly #budget: AgentBudgetManager
	protected turnToolRegistry?: typeof this.llm.tools
	#initialContextHooks: AgentInitialContextHook[] = []
	#initialContextPromise?: Promise<AgentInitialContextResult | undefined>
	#initialContextConsumed = false

	constructor(args: AgentConfig) {
		const debugLabel = String(this.constructor?.name ?? '').trim()
		const namespace = String(args.namespace ?? '').trim() || createAgentNamespace(debugLabel || 'Agent')
		const maxToolCalling = typeof args.maxToolCalling === 'number' && Number.isFinite(args.maxToolCalling) && args.maxToolCalling >= 1
			? Math.floor(args.maxToolCalling)
			: DEFAULT_AGENT_MAX_TOOL_CALLING
		const backend = args.session?.backend ?? args.backend ?? new AgentBackend({
			messageStore: args.messageStore ?? new AgentMessageStore({
				namespace,
				persistence: args.persistence === true,
			}),
			assetStore: args.assetStore ?? new AgentAssetStore({
				namespace,
				persistence: args.persistence === true,
			}),
			ownMessageStore: !args.messageStore,
			ownAssetStore: !args.assetStore,
		})
		const systemPrompt = typeof args.systemPrompt === 'string' ? args.systemPrompt : ''
		this.cog = args.cog
		this.session = args.session ?? new AgentSession({ backend })
		this.llm = args.llm ?? args.cog?.llm('execute') ?? requireConfiguredLLM(debugLabel || 'Agent')
		this.llm.systemPrompt = systemPrompt
		this.#budget = new AgentBudgetManager(resolveAgentBudgetConfig({
			maxToolCalling: maxToolCalling,
			max_tokens: this.llm.maxTokens ?? DEFAULT_AGENT_REQUEST_MAX_TOKENS,
			maxTurnTokens: args.maxTurnTokens,
			defaultMaxToolCalling: DEFAULT_AGENT_MAX_TOOL_CALLING,
		}))
		this.llm.maxToolCalling = maxToolCalling
		this.#debugEnabled = args.debug ?? false
		this.#debugLabel = debugLabel || 'Agent'
		this.state = {
			status: 'idle',
			streamText: '',
			streamReasoningChars: 0,
			runningTools: [],
			toolState: undefined,
			toolCallingApproval: undefined,
			planSteps: undefined,
			currentPlanStep: undefined,
		}
		this.subAgents = new SubAgents({
			onTreeUpdate: () => this.setMessages(this.messages, { syncLLM: false }),
		})
		this.messageStore = backend.messageStore
		this.assetStore = backend.assetStore
		this.backend = backend
		this.llm.onRequestUpdate((update) => this.#handleRequestUpdate(update))
		this.llm.onToolUpdate((update) => this.#handleToolUpdate(update))
		this.llm.onStream((update) => this.#handleStreamUpdate(update))
		this.llm.onUpdate((openAIMessages) => this.#syncNewLLMMessages(openAIMessages))
		this.llm.setMaxToolCallingHandler((update) => this.#handleMaxToolCalling(update))
		registerDefaultTools(this, this.backend, {
			media: args.media ?? false,
			search: args.search ?? false,
		})
		this.#syncLLMMessagesFromChat()
	}

	#resetRuntimeState(args?: {
		status?: AgentStatus
		clearToolCallingApproval?: boolean
		clearPlanState?: boolean
	}) {
		this.state.streamText = ''
		this.state.streamReasoningChars = 0
		this.state.runningTools = []
		this.state.toolState = undefined
		if (args?.clearToolCallingApproval) {
			this.state.toolCallingApproval = undefined
		}
		if (args?.clearPlanState) {
			this.state.planSteps = undefined
			this.state.currentPlanStep = undefined
		}
		if (args?.status) {
			this.state.status = args.status
		}
	}

	#deriveStatusFromMessages(messages: ChatMessage[]): AgentStatus {
		const msgs = messages ?? []
		const last = msgs.length ? (msgs[msgs.length - 1] as any) : null
		const lastIsAssistant = last?.role === 'assistant'
		const lastHasToolCalls = lastIsAssistant && Array.isArray(last?.toolCalls) && last.toolCalls.length > 0
		return lastHasToolCalls ? 'tool_calls' : 'idle'
	}

	#toOpenAIMessageList(messages: ChatMessage[]): OpenAIMessage[] {
		return (messages ?? []).flatMap((m) => {
			const converted = this.toOpenAIMessage(m)
			return Array.isArray(converted) ? converted : [converted]
		})
	}

	#syncLLMMessagesFromChat() {
		const openAIMessages = this.#toOpenAIMessageList(this.messages)
		this.#llmMessageCursor = openAIMessages.length
		this.llm.replaceMessages(openAIMessages)
	}

	#syncNewLLMMessages(openAIMessages: OpenAIMessage[]) {
		if (openAIMessages.length < this.#llmMessageCursor) {
			this.#llmMessageCursor = openAIMessages.length
		}
		const appended: ChatMessage[] = []
		for (let i = this.#llmMessageCursor; i < openAIMessages.length; i += 1) {
			const msg = openAIMessages[i]
			if (!msg || (msg.role !== 'assistant' && msg.role !== 'tool')) continue
			appended.push(this.fromOpenAIMessage(msg))
		}
		this.#llmMessageCursor = openAIMessages.length
		if (appended.length > 0) {
			this.setMessages([...this.messages, ...appended], { syncLLM: false })
		}
	}

	protected getDebugMessages(): ChatMessage[] {
		return this.messages
	}

	protected get debugEnabled(): boolean {
		return this.#debugEnabled
	}

	#maybeDebugLogMessages() {
		if (!this.#debugEnabled) return
		if (this.#lastDebugMessagesRef === this.messages) return
		this.#lastDebugMessagesRef = this.messages
		const debugMessages = this.getDebugMessages()
		console.log(`[${this.#debugLabel}] messages`, debugMessages)
		const faultResultCount = debugMessages.filter((message) => isFaultResultMessage(message)).length
		if (faultResultCount >= DEBUG_FAULT_RESULT_THRESHOLD && faultResultCount !== this.#lastHighFaultResultCount) {
			console.error(`[${this.#debugLabel}] debug messages reached high fault result count`, {
				threshold: DEBUG_FAULT_RESULT_THRESHOLD,
				faultResultCount,
				messages: debugMessages,
			})
		}
		this.#lastHighFaultResultCount = faultResultCount
	}

	#emitNonStreamUpdate() {
		this.#maybeDebugLogMessages()
		for (const listener of this.#updateListeners) {
			listener(this.messages)
		}
	}

	#emitStreamUpdate(update: LLMStreamUpdate) {
		for (const listener of this.#streamListeners) {
			listener(update)
		}
	}

	onUpdate(listener: (messages: ChatMessage[]) => void): () => void {
		this.#updateListeners.add(listener)
		return () => this.#updateListeners.delete(listener)
	}

	onStream(listener: (update: LLMStreamUpdate) => void): () => void {
		this.#streamListeners.add(listener)
		return () => this.#streamListeners.delete(listener)
	}

	get stats(): LLMStats {
		return this.llm.stats
	}

	getAggregatedStats(): LLMStats {
		return this.subAgents.getAggregatedStats(this.stats)
	}

	getLatestTurnWrittenItemsRecursive(): ToolWrittenItem[] {
		return this.subAgents.getLatestTurnWrittenItemsRecursive(this.messages)
	}

	getLatestTurnAssetsRecursive(): ToolMessage['assets'] {
		return this.subAgents.getLatestTurnAssetsRecursive(this.messages)
	}

	get stopController() {
		return this.llm.stopController
	}

	onInitialContext(callback: AgentInitialContextHook): this {
		if (typeof callback !== 'function') {
			throw new Error(`${this.constructor.name}.onInitialContext requires a callback function.`)
		}
		this.#initialContextHooks.push(callback)
		return this
	}

	private bindSubAgentToCall(args: {
		callId?: string
		agent: AgentBase
		label?: string
		stopSignal: AbortSignal
	}): void {
		const callId = String(args.callId ?? '').trim()
		if (!callId) return
		this.subAgents.setSubAgent({
			callId,
			label: String(args.label ?? args.agent.constructor?.name ?? '').trim() || 'SubAgent',
			agent: args.agent,
			stopSignal: args.stopSignal,
		})
	}

	private createSubAgentHelper(args: {
		callId?: string
		stopSignal: AbortSignal
	}): SubAgentHelper {
		const callId = String(args.callId ?? '').trim()
		const stopSignal = args.stopSignal
		const bindSubAgent = (agent: AgentBase, label = agent.constructor?.name ?? 'SubAgent') => {
			this.bindSubAgentToCall({ callId, agent, label, stopSignal })
		}
		return Object.assign(
			<TAgent extends AgentBase, TArgs extends object>(AgentClass: new (agentArgs: TArgs) => TAgent, subAgentArgs: TArgs): TAgent => {
				const input = (subAgentArgs ?? {}) as TArgs & AgentConfig
				const agent = new AgentClass({
					...input,
					cog: input.cog ?? this.cog,
					session: input.session ?? this.session,
				} as TArgs)
				bindSubAgent(agent)
				return agent
			},
			{
				create: <TAgent extends AgentBase>(options: { agent: (context: SubAgentContext) => TAgent }): TAgent => {
					const agent = options.agent({
						cog: this.cog,
						session: this.session,
						parent: this,
						stopSignal,
					})
					bindSubAgent(agent)
					return agent
				},
			},
		) as SubAgentHelper
	}

	addTool<TSchema extends z.ZodTypeAny>(tool: {
		name: string
		description: string
		parameters: TSchema
		callback: (args: z.infer<TSchema> & { call_id?: string }, context: {
			stopSignal: AbortSignal
			setToolState: (state?: ToolState | null) => void
			setSubAgent: (args?: { agent: AgentBase; label: string } | null) => void
			subAgent: SubAgentHelper
		}) => unknown
	}): this {
		const runToolCallback = async (
			args: z.infer<TSchema> & { call_id?: string },
			context: {
				stopSignal: AbortSignal
				setToolState: (state?: ToolState | null) => void
				setSubAgent: (args?: { agent: AgentBase; label: string } | null) => void
				subAgent: SubAgentHelper
			},
		): Promise<ToolMessage> => {
			const { call_id, ...rest } = args ?? {}
			const callId = String(call_id ?? '').trim()
			context.stopSignal.throwIfAborted?.()
			const payload = normalizeToolPayload(await Promise.resolve((tool.callback as any)(rest as z.infer<TSchema>, {
				stopSignal: context.stopSignal,
				setToolState: (state?: ToolState | null) => context.setToolState(state),
				setSubAgent: (args?: { agent: AgentBase; label: string } | null) => {
					if (!callId || !args) return
					context.setSubAgent(args)
				},
				subAgent: context.subAgent,
			})))
			if (tool.name !== 'return') {
				context.stopSignal.throwIfAborted?.()
			}
			const childWritten = callId ? this.subAgents.getSubAgentWrittenItemsForToolCall(callId) : undefined
			const childAssets = callId ? this.subAgents.getSubAgentAssetsForToolCall(callId) : undefined
			const mergedWritten = mergeToolWrittenItems(payload.written, childWritten)
			const mergedAssets = mergeToolAssets(payload.assets, childAssets)
			const meta = { toolName: tool.name, toolArgs: rest }
			assertJsonSerializableToolPayload({
				forUser: payload.forUser,
				forAI: payload.forAI,
				assets: mergedAssets,
				written: mergedWritten,
			}, meta)
			return {
				role: 'tool',
				toolCallId: call_id,
				forUser: payload.forUser,
				forAI: payload.forAI,
				written: mergedWritten,
				assets: mergedAssets,
			}
		}

		const llmTool = {
			name: tool.name,
			description: tool.description,
			parameters: tool.parameters,
			callback: async (
				args: z.infer<TSchema> & { call_id?: string },
				_context: object,
			): Promise<OpenAIMessage> => {
				const callId = String(args?.call_id ?? '').trim()
				const stopSignal = this.stopController.signal
				const subAgent = this.createSubAgentHelper({ callId, stopSignal })
				const rawToolMsg = await runToolCallback(args, {
					stopSignal,
					setToolState: (state?: ToolState | null) => this.setToolState(state),
					setSubAgent: (subAgentArgs?: { agent: AgentBase; label: string } | null) => {
						if (!callId || !subAgentArgs) return
						this.bindSubAgentToCall({ callId, label: subAgentArgs.label, agent: subAgentArgs.agent, stopSignal })
					},
					subAgent,
				})
				const toolMsg = rawToolMsg
				const call_id = toolMsg.toolCallId
				const envelope = {
					messageId: toolMsg.messageId,
					forUser: toolMsg.forUser,
					forAI: toolMsg.forAI,
					assets: toolMsg.assets,
					written: toolMsg.written,
				}
				const content = JSON.stringify(roundFloatsDeep(envelope))
				if (call_id) {
					return {
						role: 'tool',
						tool_call_id: call_id,
						content,
					}
				}
				return { role: 'user', content }
			},
		}
		const duplicateIndexes: number[] = []
		for (let i = 0; i < this.llm.tools.length; i += 1) {
			if (this.llm.tools[i]?.name === tool.name) duplicateIndexes.push(i)
		}
		if (duplicateIndexes.length > 0) {
			const ownerName = typeof this.constructor?.name === 'string' && this.constructor.name.trim()
				? this.constructor.name.trim()
				: 'Agent'
			if (this.#debugEnabled) console.warn(`[${ownerName}.addTool] Duplicate tool name "${tool.name}" found; overriding previous tool.`)
			for (let i = duplicateIndexes.length - 1; i >= 0; i -= 1) {
				this.llm.tools.splice(duplicateIndexes[i]!, 1)
			}
		}
		this.llm.addTool(llmTool)
		return this
	}

	setMessages(next: ChatMessage[], options?: { syncLLM?: boolean; hydrating?: boolean }) {
		if (options?.hydrating) {
			this.state.status = 'idle'
			this.state.streamText = ''
			this.state.streamReasoningChars = 0
			this.state.runningTools = []
		} else if (this.state.runningTools.length > 0) {
			this.state.status = 'tool'
		} else if (this.state.status !== 'stream' && this.state.status !== 'request') {
			this.state.status = this.#deriveStatusFromMessages(next)
		}

		this.messages = next
		if (options?.syncLLM === true) {
			this.#syncLLMMessagesFromChat()
		}
		this.#emitNonStreamUpdate()
	}

	#handleRequestUpdate(update: LLMRequestUpdate) {
		if (this.#manualStopInEffect) {
			this.#resetRuntimeState({ status: 'idle' })
			this.#emitNonStreamUpdate()
			return
		}

		if (update.status === 'start') {
			this.state.status = 'request'
			this.state.streamText = ''
			this.state.streamReasoningChars = 0
			this.#emitNonStreamUpdate()
			return
		}
		if (this.state.runningTools.length > 0) {
			this.state.status = 'tool'
			this.#emitNonStreamUpdate()
			return
		}
		this.state.status = this.#deriveStatusFromMessages(this.messages)
		this.#emitNonStreamUpdate()
	}

	#handleStreamUpdate(update: LLMStreamUpdate) {
		if (this.#manualStopInEffect) {
			if (update.status === 'end') {
				this.#resetRuntimeState({ status: 'idle' })
				this.#emitStreamUpdate(update)
			}
			return
		}

		if (update.status === 'start') {
			this.state.status = 'stream'
			this.state.streamText = ''
			this.state.streamReasoningChars = 0
			this.#emitStreamUpdate(update)
			return
		}
		if (update.status === 'delta') {
			this.state.status = 'stream'
			this.state.streamText = update.text
			this.state.streamReasoningChars = Math.max(0, Math.floor(Number(update.reasoningChars ?? 0)))
			this.#emitStreamUpdate(update)
			return
		}
		this.state.streamText = ''
		this.state.streamReasoningChars = 0
		this.state.status = this.state.runningTools.length > 0 ? 'tool' : this.#deriveStatusFromMessages(this.messages)
		this.#emitStreamUpdate(update)
	}

	async #handleMaxToolCalling(update: LLMMaxToolCallingUpdate): Promise<boolean> {
		if (this.#manualStopInEffect) {
			this.#resetRuntimeState({ status: 'idle', clearToolCallingApproval: true })
			this.#emitNonStreamUpdate()
			return false
		}

		const decision = this.#budget.evaluateLowLevelToolLimit(update, this.stats, {
			hasReturnTool: this.hasReturnTool(),
		})
		if (decision.action === 'continue') {
			return true
		}
		if (decision.action === 'force-return') {
			this.#appendBudgetWarningMessage(decision.warning ?? '', decision)
			this.restrictToolsToReturnOnly()
			return true
		}
		this.handleBudgetStop(decision)
		return false
	}

	#handleToolUpdate(update: LLMToolUpdate) {
		if (this.#manualStopInEffect) {
			this.#resetRuntimeState({ status: 'idle' })
			this.#emitNonStreamUpdate()
			return
		}

		const callId = update.call.id
		if (update.status === 'start') {
			this.subAgents.startToolCall(callId)
			this.state.toolState = undefined
			const idx = this.state.runningTools.findIndex(t => t.callId === callId)
			const nextEntry = { callId, toolName: update.toolName }
			if (idx === -1) {
				this.state.runningTools = [...this.state.runningTools, nextEntry]
			} else {
				const next = [...this.state.runningTools]
				next[idx] = nextEntry
				this.state.runningTools = next
			}
			this.state.streamText = ''
			this.state.streamReasoningChars = 0
			this.state.status = 'tool'
			this.#emitNonStreamUpdate()
			return
		}

		this.subAgents.completeToolCall(callId)
		this.state.runningTools = this.state.runningTools.filter(t => t.callId !== callId)
		this.state.toolState = undefined
		this.state.streamText = ''
		this.state.streamReasoningChars = 0
		if (this.state.runningTools.length === 0) {
			const decision = this.#budget.evaluateAfterToolRound(this.stats, {
				hasReturnTool: this.hasReturnTool(),
			})
			if (decision.action === 'force-return') {
				this.#appendBudgetWarningMessage(decision.warning ?? '', decision)
				this.restrictToolsToReturnOnly()
			}
			if (decision.action === 'stop') {
				this.handleBudgetStop(decision)
				return
			}
		}
		this.state.status = this.state.runningTools.length > 0 ? 'tool' : 'request'
		this.#emitNonStreamUpdate()
	}

	#appendBudgetWarningMessage(instruction: string, decision: { reason?: string; metrics: unknown }): void {
		const text = String(instruction ?? '').trim()
		if (!text) return
		this.setMessages([
			...this.messages,
			{
				role: 'user',
				instruction: text,
				status: {
					forAI: {
						type: 'warning',
						kind: 'agent-budget',
						reason: decision.reason,
						metrics: decision.metrics,
					} as ToolAIResult,
					forUser: [text],
				},
			},
		], { syncLLM: true })
	}

	protected hasReturnTool(): boolean {
		return false
	}

	protected restrictToolsToReturnOnly(): void {
		return
	}

	protected restoreTurnTools(): void {
		if (!this.turnToolRegistry) return
		this.llm.tools = [...this.turnToolRegistry]
		this.turnToolRegistry = undefined
	}

	protected beginTurnBudget(): void {
		this.turnToolRegistry = [...this.llm.tools]
		this.#budget.beginTurn(this.stats)
	}

	protected endTurnBudget(): void {
		this.restoreTurnTools()
		this.#budget.endTurn()
	}

	protected buildBudgetStopPayload(decision: AgentBudgetDecision): Record<string, unknown> {
		return this.#budget.buildStopPayload(decision)
	}

	protected isReturnOnlyBudgetMode(): boolean {
		return this.#budget.isReturnOnlyMode
	}

	protected handleBudgetStop(decision: AgentBudgetDecision): void {
		if (decision.action !== 'stop') return
		this.stop()
	}

	protected getReturnedValueForAbortHandling(): unknown {
		return undefined
	}

	#isAbortLikeError(error: unknown): boolean {
		return error instanceof Error && (error.name === 'AbortError' || /Exceeded maximum tool-call steps/i.test(error.message))
	}


	protected async runInstructionTurn(message: UserMessage) {
		try {
			return await this.nextMessage(message)
		} catch (error) {
			const returnedValue = this.getReturnedValueForAbortHandling()
			if (returnedValue !== undefined && this.#isAbortLikeError(error)) {
				return {
					resultText: this.#stringifyResultValue(returnedValue),
					usage: { prompt_tokens: 0, completion_tokens: 0, cached_tokens: 0 },
					info: undefined,
				}
			}
			throw error
		}
	}

	#stringifyResultValue(value: unknown): string {
		if (typeof value === 'string') return value
		try {
			return JSON.stringify(value)
		} catch {
			return String(value ?? '')
		}
	}

	toOpenAIMessage(message: ChatMessage): OpenAIMessage | OpenAIMessage[] {
		if (message.role === 'assistant') {
			return { role: 'assistant', content: message.content, tool_calls: message.toolCalls }
		}
		if (message.role === 'tool') {
			let content: string
			try {
				const rounded = roundFloatsDeep(message.forAI)
				const json = JSON.stringify(rounded)
				content = typeof json === 'string' ? json : 'null'
			} catch (err: unknown) {
				if (this.#debugEnabled) console.warn('Failed to serialize tool content for OpenAI tool message:', err)
				content = JSON.stringify({
					error: 'Failed to serialize tool content',
					message: err instanceof Error ? err.message : String(err),
				})
			}
			const toolWire: OpenAIMessage = message.toolCallId
				? { role: 'tool', content, tool_call_id: message.toolCallId }
				: { role: 'user', content }

			const assets = Array.isArray(message.assets) ? message.assets : []
			const uploadImages = assets
				.filter(a => a?.upload && typeof a?.mimeType === 'string' && a.mimeType.startsWith('image/'))
				.map((a) => ({
					name: String(a.name ?? '').trim(),
					url: String(a.url ?? '').trim() || this.backend?.getAssetUploadUrl(String(a.name ?? '').trim()),
				}))
				.filter((a): a is { name: string; url: string } => Boolean(a.name && a.url))

			if (uploadImages.length === 0) return toolWire

			const instruction = message.forUser || 'Tool images'
			const merged = `Instruction:\n${instruction}`
			const userWire: OpenAIMessage = {
				role: 'user',
				content: [
					{ type: 'text', text: merged },
					...uploadImages.map(({ url }) => ({ type: 'image_url' as const, image_url: { url, detail: 'low' as const } })),
				],
			}

			return [toolWire, userWire]
		}
		const merged = this.formatUserInstructionMessage(message)

		if (message.images && message.images.length > 0) {
			const uploadableImages = message.images
				.map((sourceOrName) => {
					const source = String(sourceOrName ?? '').trim()
					if (!source) return undefined
					if (isDataUrl(source) || /^https?:\/\//i.test(source)) return source
					return this.backend?.resolveImageReferenceForModel(source)
				})
				.filter((url): url is string => Boolean(url))

			if (uploadableImages.length === 0) {
				return { role: 'user', content: merged }
			}

			const content: OpenAIContent = [
				{ type: 'text', text: merged },
				...uploadableImages.map((url): OpenAIContent[number] => ({
					type: 'image_url',
					image_url: { url, detail: message.imageDetail ?? 'low' },
				})),
			]
			return { role: 'user', content }
		}
		return { role: 'user', content: merged }
	}

	protected formatUserInstructionMessage(
		message: UserMessage,
		options?: {
			preamble?: string | string[]
			contextLabel?: string
			instructionLabel?: string
		},
	): string {
		return formatInstructionWithContext({
			preamble: options?.preamble,
			context: message.context,
			instruction: message.instruction,
			contextLabel: options?.contextLabel,
			instructionLabel: options?.instructionLabel,
		})
	}

	fromOpenAIMessage(message: OpenAIMessage): ChatMessage {
		if (message.role === 'assistant') {
			return {
				role: 'assistant',
				content: message.content,
				toolCalls: message.tool_calls,
			}
		}
		if (message.role === 'tool') {
			let forAI: unknown
			let forUser = ''
			let assets: ToolMessage['assets'] | undefined
			let written: ToolMessage['written'] | undefined
			let messageId: string | undefined
			if (typeof message.content === 'string') {
				const raw = message.content
				const trimmed = raw.trim()
				const looksJson = trimmed.startsWith('{') || trimmed.startsWith('[')
				if (looksJson) {
					try {
						const parsed = parseJsonWithRepair(raw, 'Tool message envelope')
						if (isToolPayloadEnvelope(parsed)) {
							forUser = typeof parsed.forUser === 'string' ? normalizeUserFacingText(parsed.forUser) : ''
							forAI = parsed.forAI
							messageId = typeof (parsed as { messageId?: unknown }).messageId === 'string'
								? String((parsed as { messageId?: unknown }).messageId)
								: undefined
							assets = Array.isArray((parsed as any)?.assets) ? ((parsed as any).assets as ToolMessage['assets']) : undefined
							written = normalizeToolWrittenItems((parsed as any)?.written)
						} else {
							forAI = parsed
							forUser = toolUserFacingTextFromParsedContent(parsed)
						}
					} catch {
						forAI = raw
						forUser = normalizeUserFacingText(raw)
					}
				} else {
					forAI = raw
					forUser = normalizeUserFacingText(raw)
				}
			} else {
				forAI = message.content
			}
			const toolMessage: ToolMessage = {
				role: 'tool',
				forUser,
				forAI: forAI as ToolAIResult,
				toolCallId: message.tool_call_id,
				messageId,
				assets,
				written,
			}
			return toolMessage
		}
		if (typeof message.content === 'string') {
			return { role: 'user', instruction: message.content }
		}
		const textPart = message.content.find(c => c.type === 'text')
		const images = message.content
			.filter((c): c is { type: 'image_url'; image_url: { url: string } } => c.type === 'image_url')
			.map(c => c.image_url.url)
		return { role: 'user', instruction: textPart?.text ?? '', images }
	}

	getSubAgentTree(callId?: string) {
		return this.subAgents.getSubAgentTree(callId)
	}

	getSubAgentTreeSignature(): string {
		return this.subAgents.getSubAgentTreeSignature()
	}

	getUsageMetadata(): LLMUsageMetadata | undefined {
		return this.llm.getUsageMetadata()
	}

	setToolState(state?: ToolState | null) {
		if (!state) {
			this.state.toolState = undefined
			this.setMessages(this.messages, { syncLLM: false })
			return
		}
		const path = Array.isArray(state.path)
			? state.path.map(p => String(p ?? '').trim()).filter(Boolean)
			: undefined
		const tree = Array.isArray(state.tree)
			? state.tree
				.map(node => ({
					label: String(node?.label ?? '').trim(),
					message: typeof node?.message === 'string' ? node.message : undefined,
					status: node?.status,
					messages: Array.isArray(node?.messages)
						? node.messages.map(message => String(message ?? '').trim()).filter(Boolean)
						: undefined,
					messageCount: Number.isFinite(Number(node?.messageCount)) ? Math.max(0, Math.floor(Number(node?.messageCount))) : undefined,
					children: Array.isArray(node?.children) ? node.children : undefined,
				}))
				.filter(node => Boolean(node.label))
			: undefined
		this.state.toolState = {
			forUser: normalizeUserFacingText(state.forUser),
			path: path && path.length > 0 ? path : undefined,
			tree: tree && tree.length > 0 ? tree : undefined,
		}
		this.setMessages(this.messages, { syncLLM: false })
	}

	allowMoreToolCalling() {
		const pending = this.#pendingToolCallingApproval
		if (!pending) return
		this.#pendingToolCallingApproval = undefined
		this.state.toolCallingApproval = undefined
		this.state.status = 'request'
		pending.resolve(true)
		this.setMessages(this.messages, { syncLLM: false })
	}

	declineMoreToolCalling() {
		const pending = this.#pendingToolCallingApproval
		if (!pending) return
		this.#pendingToolCallingApproval = undefined
		this.state.toolCallingApproval = undefined
		this.state.status = 'idle'
		pending.resolve(false)
		this.setMessages(this.messages, { syncLLM: false })
	}

	sliceMessages(fromIndex?: number, toIndex?: number) {
		const next = this.messages.slice(fromIndex, toIndex)
		this.setMessages(next, { syncLLM: false })
		this.#syncLLMMessagesFromChat()
	}

	async nextMessage(message: ChatMessage, options?: { allowCacheMiss?: boolean; syncHistoryFromMessages?: boolean; appendMessage?: boolean }) {
		this.#manualStopInEffect = false
		this.beginTurnBudget()
		const converted = this.toOpenAIMessage(message)
		if (Array.isArray(converted)) {
			this.endTurnBudget()
			throw new Error('Agent.nextMessage expects a single OpenAIMessage for one chat turn')
		}
		if (options?.syncHistoryFromMessages !== false) {
			this.#syncLLMMessagesFromChat()
		}
		if (options?.appendMessage !== false) {
			this.setMessages([...this.messages, message], { syncLLM: false })
		}
		try {
			return await this.llm.nextMessageWithOptions(converted, {
				allowCacheMiss: options?.allowCacheMiss,
			})
		} finally {
			this.endTurnBudget()
		}
	}

	close() {
		this.llm.close()
	}

	protected normalizeInstructionContext(instruction: string, input?: AgentInstructionInput, options?: { warnOnLargeContext?: boolean }): AgentInstructionContext | undefined {
		const raw = typeof input === 'string'
			? { context: input }
			: input
		if (!raw) return undefined

		const normalizedContext = typeof raw.context === 'string'
			? raw.context.trim()
			: ''
		const originalContextTokens = countEstimatedTokens(normalizedContext)
		if (originalContextTokens > MAX_AGENT_INSTRUCTION_CONTEXT_TOKENS) {
			if (options?.warnOnLargeContext !== false && this.#debugEnabled) console.warn(`[${this.constructor.name}] Initial context exceeded ${MAX_AGENT_INSTRUCTION_CONTEXT_TOKENS} estimated tokens. Please reduce the initial context payload.`, {
				instructionPreview: instruction.slice(0, 200),
				originalContextTokens,
				keptContextTokens: originalContextTokens,
			})
		}

		const images = Array.isArray(raw.images)
			? raw.images.filter((image): image is string => typeof image === 'string' && image.trim().length > 0)
			: undefined
		const imageDetail = raw.imageDetail === 'high' || raw.imageDetail === 'low'
			? raw.imageDetail
			: undefined
		if (!normalizedContext && (!images || images.length === 0) && !imageDetail) return undefined

		return {
			context: normalizedContext || undefined,
			images: images?.length ? images : undefined,
			imageDetail,
		}
	}

	protected mergeInstructionContext(instruction: string, input?: AgentInstructionInput, initialContext?: string): AgentInstructionContext | undefined {
		const raw = typeof input === 'string'
			? { context: input }
			: input
		const normalizedInitialContext = typeof initialContext === 'string' ? initialContext.trim() : ''
		const mergedContext = [normalizedInitialContext, raw?.context]
			.map((text) => typeof text === 'string' ? text.trim() : '')
			.filter(Boolean)
			.join('\n\n')
		return this.normalizeInstructionContext(instruction, {
			...raw,
			context: mergedContext || undefined,
		})
	}

	protected mergeInstructionContextPatch(
		instruction: string,
		input?: AgentInstructionInput,
		patch?: AgentInitialContextResult,
		options?: { patchFirst?: boolean; warnOnLargeContext?: boolean },
	): AgentInstructionContext | undefined {
		const raw = typeof input === 'string'
			? { context: input }
			: input
		const patchContext = typeof patch?.context === 'string' ? patch.context.trim() : ''
		const contextParts = options?.patchFirst === false
			? [raw?.context, patchContext]
			: [patchContext, raw?.context]
		const imageParts = options?.patchFirst === false
			? [
				...(Array.isArray(raw?.images) ? raw.images : []),
				...(Array.isArray(patch?.images) ? patch.images : []),
			]
			: [
				...(Array.isArray(patch?.images) ? patch.images : []),
				...(Array.isArray(raw?.images) ? raw.images : []),
			]
		const mergedContext = contextParts
			.map((text) => typeof text === 'string' ? text.trim() : '')
			.filter(Boolean)
			.join('\n\n')
		return this.normalizeInstructionContext(instruction, {
			...raw,
			context: mergedContext || undefined,
			images: imageParts.length > 0 ? imageParts : undefined,
			imageDetail: raw?.imageDetail ?? patch?.imageDetail,
		}, { warnOnLargeContext: options?.warnOnLargeContext })
	}

	protected async buildInitialInstructionContext(_instruction: string): Promise<string | undefined> {
		return undefined
	}

	private normalizeInitialContextResult(value: AgentInitialContextResult | string | void): AgentInitialContextResult | undefined {
		if (typeof value === 'string') {
			const context = value.trim()
			return context ? { context } : undefined
		}
		if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
		const instruction = typeof value.instruction === 'string' && value.instruction.trim()
			? value.instruction
			: undefined
		const context = typeof value.context === 'string' && value.context.trim()
			? value.context
			: undefined
		const images = Array.isArray(value.images)
			? value.images.filter((image): image is string => typeof image === 'string' && image.trim().length > 0)
			: undefined
		const imageDetail = value.imageDetail === 'high' || value.imageDetail === 'low'
			? value.imageDetail
			: undefined
		const replaceContext = value.replaceContext === true
		if (!instruction && !context && (!images || images.length === 0) && !imageDetail) return undefined
		return {
			instruction,
			context,
			images: images && images.length > 0 ? images : undefined,
			imageDetail,
			replaceContext,
		}
	}

	protected async buildInitialContext(input: {
		instruction: string
		context?: AgentInstructionInput
		stopSignal: AbortSignal
		setToolState: (state?: ToolState | null) => void
		setSubAgent: (args?: { agent: AgentBase; label: string } | null) => void
		subAgent: SubAgentHelper
	}): Promise<AgentInitialContextResult | undefined> {
		let currentInstruction = String(input.instruction ?? '')
		let initialContext: AgentInstructionContext | undefined
		let replaceInputContext = false
		let changed = false
		const appendInitialPatch = (patch: AgentInitialContextResult) => {
			const nextInstruction = typeof patch.instruction === 'string' && patch.instruction.trim()
				? patch.instruction
				: currentInstruction
			initialContext = patch.replaceContext
				? this.normalizeInstructionContext(nextInstruction, patch)
				: this.mergeInstructionContextPatch(nextInstruction, initialContext, patch, { patchFirst: false })
			if (patch.replaceContext) replaceInputContext = true
			currentInstruction = nextInstruction
			changed = true
		}
		const getHookContext = () => this.mergeInstructionContextPatch(currentInstruction, input.context, initialContext, {
			warnOnLargeContext: false,
		})

		const legacyContext = await this.buildInitialInstructionContext(currentInstruction)
		const legacyPatch = this.normalizeInitialContextResult(legacyContext)
		if (legacyPatch) {
			appendInitialPatch(legacyPatch)
		}

		for (const hook of this.#initialContextHooks) {
			input.stopSignal.throwIfAborted?.()
			const hookPatch = this.normalizeInitialContextResult(await Promise.resolve(hook({
				instruction: currentInstruction,
				context: getHookContext(),
				stopSignal: input.stopSignal,
				setToolState: input.setToolState,
				setSubAgent: input.setSubAgent,
				subAgent: input.subAgent,
			})))
			if (!hookPatch) continue
			appendInitialPatch(hookPatch)
		}

		if (!changed) return undefined
		const normalized = replaceInputContext
			? this.mergeInstructionContextPatch(currentInstruction, undefined, initialContext)
			: this.mergeInstructionContextPatch(currentInstruction, input.context, initialContext)
		return {
			instruction: currentInstruction !== input.instruction ? currentInstruction : undefined,
			context: normalized?.context,
			images: normalized?.images,
			imageDetail: normalized?.imageDetail,
		}
	}

	protected async getInitialContext(instruction: string, context?: AgentInstructionInput): Promise<AgentInitialContextResult | undefined> {
		if (this.#initialContextConsumed) return undefined
		this.#initialContextConsumed = true
		const seed = String(instruction ?? '').trim()
		if (!this.#initialContextPromise) {
			const callId = 'initial-context'
			const stopSignal = this.stopController.signal
			this.subAgents.startToolCall(callId)
			const subAgent = this.createSubAgentHelper({ callId, stopSignal })
			this.#initialContextPromise = this.buildInitialContext({
				instruction: seed,
				context,
				stopSignal,
				setToolState: (state?: ToolState | null) => this.setToolState(state),
				setSubAgent: (subAgentArgs?: { agent: AgentBase; label: string } | null) => {
					if (!subAgentArgs) return
					this.bindSubAgentToCall({ callId, label: subAgentArgs.label, agent: subAgentArgs.agent, stopSignal })
				},
				subAgent,
			}).catch((error) => {
				if (this.#debugEnabled) console.warn(`[${this.constructor.name}] Failed to build initial context.`, { error })
				return undefined
			}).finally(() => {
				this.subAgents.completeToolCall(callId)
				this.setToolState(undefined)
			})
		}
		return await this.#initialContextPromise
	}

	protected async prepareInitialInstruction(instruction: string, context?: AgentInstructionInput): Promise<{ instruction: string; context?: AgentInstructionContext }> {
		const initialPatch = await this.getInitialContext(instruction, context)
		const nextInstruction = typeof initialPatch?.instruction === 'string' && initialPatch.instruction.trim()
			? initialPatch.instruction
			: instruction
		if (initialPatch) {
			return {
				instruction: nextInstruction,
				context: this.normalizeInstructionContext(nextInstruction, initialPatch),
			}
		}
		return {
			instruction: nextInstruction,
			context: this.mergeInstructionContextPatch(nextInstruction, context, initialPatch),
		}
	}

	protected startInstructionRun(): void {
		this.#manualStopInEffect = false
		this.state.status = 'request'
		this.state.streamText = ''
		this.state.streamReasoningChars = 0
	}

	protected async buildUserInstructionMessage(instruction: string, context?: AgentInstructionInput): Promise<UserMessage> {
		const prepared = await this.prepareInitialInstruction(instruction, context)
		const normalizedContext = prepared.context
		return {
			role: 'user',
			instruction: prepared.instruction,
			context: normalizedContext?.context,
			images: await this.prepareImagesForModel(normalizedContext?.images),
			imageDetail: normalizedContext?.imageDetail,
		}
	}

	protected async sendPreparedInstruction(message: UserMessage) {
		return await this.runInstructionTurn(message)
	}

	protected async prepareImagesForModel(images?: string[]): Promise<string[] | undefined> {
		if (!Array.isArray(images) || images.length === 0 || !this.backend) return images
		await Promise.all(images.map(async (image) => {
			const source = String(image ?? '').trim()
			if (!source) return
			await this.backend.ensureImageReferenceForModel(source)
		}))
		return images
	}

	async sendInstruction(instruction: string, context?: AgentInstructionInput) {
		this.startInstructionRun()
		const msg = await this.buildUserInstructionMessage(instruction, context)
		return await this.sendPreparedInstruction(msg)
	}

	clear() {
		this.#manualStopInEffect = false
		this.#initialContextPromise = undefined
		this.#initialContextConsumed = false
		this.endTurnBudget()
		this.declineMoreToolCalling()
		this.subAgents.clearAllTrackedAndCompleted()
		this.#resetRuntimeState({ status: 'idle', clearToolCallingApproval: true, clearPlanState: true })
		this.setMessages([], { syncLLM: false })
		this.llm.clear()
		this.#llmMessageCursor = this.llm.messages.length
	}

	stop() {
		this.#manualStopInEffect = true
		this.endTurnBudget()
		this.declineMoreToolCalling()
		this.subAgents.stopAllTracked()
		this.close()
		this.#resetRuntimeState({ status: 'idle', clearToolCallingApproval: true })
		this.setMessages(this.messages, { syncLLM: false })
	}

	static normalizeActorName(name: string | undefined, fallback?: string): string {
		const n = (name ?? '').trim()
		if (n.length) return n

		const fb = (fallback ?? '').trim()
		return fb.length ? fb : 'element'
	}

	static makeUniqueNames(names: Array<string | undefined>): string[] {
		const normalizeKey = (s: string) => s.trim().toLowerCase()

		const rawBases = names.map(n => AgentBase.normalizeActorName(n))
		const canonicalByNorm = new Map<string, string>()
		const bases = rawBases.map(base => {
			const key = normalizeKey(base)
			if (!canonicalByNorm.has(key)) canonicalByNorm.set(key, base)
			return canonicalByNorm.get(key)!
		})

		const counts = new Map<string, number>()
		for (const base of bases) {
			const k = normalizeKey(base)
			counts.set(k, (counts.get(k) ?? 0) + 1)
		}

		const used = new Set<string>()
		const seenIndex = new Map<string, number>()
		const out: string[] = []

		for (const base of bases) {
			const k = normalizeKey(base)
			const total = counts.get(k) ?? 0
			const nextIndex = (seenIndex.get(k) ?? 0) + 1
			seenIndex.set(k, nextIndex)

			let candidate = total > 1 ? `${base}-${nextIndex}` : base
			let candidateKey = normalizeKey(candidate)

			if (!used.has(candidateKey)) {
				used.add(candidateKey)
				out.push(candidate)
				continue
			}

			let i = 2
			let uniqueCandidate = `${candidate}-${i}`
			let uniqueKey = normalizeKey(uniqueCandidate)
			while (used.has(uniqueKey)) {
				i += 1
				uniqueCandidate = `${candidate}-${i}`
				uniqueKey = normalizeKey(uniqueCandidate)
			}
			used.add(uniqueKey)
			out.push(uniqueCandidate)
		}

		return out
	}
	}


