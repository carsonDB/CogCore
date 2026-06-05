import lodash from 'lodash'
import type { LLMStats, LLMStreamUpdate } from './llm.js'
import { isToolAIErrorResult } from './chatTypes.js'
import type { ChatMessage, ToolMessage, ToolStateTreeNode, ToolWrittenItem, ToolWrittenOperation } from './chatTypes.js'

const { cloneDeepWith } = lodash

type ToolAsset = NonNullable<ToolMessage['assets']>[number]

type SubAgentLike = {
	messages: ChatMessage[]
	state?: {
		runningTools?: Array<{ toolName?: string }>
		toolState?: { forUser?: string }
	}
	stats: LLMStats
	onUpdate: (listener: (messages: ChatMessage[]) => void) => () => void
	onStream: (listener: (update: LLMStreamUpdate) => void) => () => void
	clear?: () => void
	stop?: () => void
	close?: () => void
	getSubAgentTree?: (callId?: string) => ToolStateTreeNode[]
	getLatestTurnWrittenItemsRecursive?: () => ToolWrittenItem[]
	getLatestTurnAssetsRecursive?: () => ToolMessage['assets']
	getAggregatedStats?: () => LLMStats
}

type ActiveSubAgentBinding = {
	agent: SubAgentLike
	off: () => void
	tree?: ToolStateTreeNode
}

type CompletedSubAgentRecord = {
	tree?: ToolStateTreeNode[]
	written?: ToolWrittenItem[]
	assets?: ToolMessage['assets']
	stats: LLMStats
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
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

function normalizeToolAsset(value: unknown): ToolAsset | undefined {
	if (!isObjectRecord(value)) return undefined
	const name = String(value.name ?? '').trim()
	const mimeType = String(value.mimeType ?? '').trim()
	if (!name || !mimeType) return undefined
	const upload = typeof value.upload === 'boolean' ? value.upload : undefined
	const kind = value.kind === 'image' || value.kind === 'file' ? value.kind : undefined
	const url = typeof value.url === 'string' && value.url.trim() ? value.url.trim() : undefined
	return {
		name,
		mimeType,
		upload,
		kind,
		url,
	}
}

function safeStats(input?: Partial<LLMStats> | null): LLMStats {
	const toNumber = (value: unknown) => {
		const n = Number(value)
		return Number.isFinite(n) && n > 0 ? n : 0
	}
	return {
		inputTokens: toNumber(input?.inputTokens),
		outputTokens: toNumber(input?.outputTokens),
		cached_tokens: toNumber(input?.cached_tokens),
		totalCost: toNumber(input?.totalCost),
	}
}

function addStats(a: LLMStats, b: Partial<LLMStats> | null | undefined): LLMStats {
	const safeB = safeStats(b)
	return {
		inputTokens: a.inputTokens + safeB.inputTokens,
		outputTokens: a.outputTokens + safeB.outputTokens,
		cached_tokens: a.cached_tokens + safeB.cached_tokens,
		totalCost: a.totalCost + safeB.totalCost,
	}
}

function hasFailureText(text: string): boolean {
	return /(error|failed|failure|exception|invalid|not found|denied|unable)/i.test(text)
}

function nodeHasRunningStatus(node?: ToolStateTreeNode | null): boolean {
	if (!node) return false
	if (node.status === 'running') return true
	const children = Array.isArray(node.children) ? node.children : []
	return children.some(child => nodeHasRunningStatus(child))
}

export class SubAgents {
	#activeSubAgentsByCallId = new Map<string, Map<string, ActiveSubAgentBinding>>()
	#completedSubAgentRecordsByCallId = new Map<string, CompletedSubAgentRecord>()
	#onTreeUpdate: () => void

	constructor(args: { onTreeUpdate: () => void }) {
		this.#onTreeUpdate = args.onTreeUpdate
	}

	startToolCall(callId: string): void {
		this.#clearSubAgentBindings(callId)
		this.#completedSubAgentRecordsByCallId.delete(callId)
	}

	setSubAgent(args: { callId: string; label: string; agent: SubAgentLike; stopSignal?: AbortSignal }): void {
		const callId = String(args.callId ?? '').trim()
		const label = String(args.label ?? '').trim()
		if (!callId || !label) return

		const target = args.agent
		const stopSignal = args.stopSignal
		const stopTarget = () => {
			try {
				if (typeof target.stop === 'function') target.stop()
				else target.close?.()
			} catch { }
		}
		const update = () => {
			const nestedToolStateText = String(target?.state?.toolState?.forUser ?? '').trim()
			const runningTools: Array<{ toolName?: string }> = Array.isArray(target?.state?.runningTools)
				? target.state?.runningTools ?? []
				: []
			const toolStatusMessages = [...(target.messages ?? [])]
				.filter((msg) => String((msg as any)?.role ?? '').trim().toLowerCase() === 'tool')
				.map((msg) => {
					const toolStatus = String((msg as any)?.forUser ?? '').trim()
					if (!toolStatus) return null
					const hasForAIError = isToolAIErrorResult((msg as any)?.forAI)
					return {
						text: toolStatus,
						status: hasForAIError || hasFailureText(toolStatus) ? 'failure' as const : 'success' as const,
					}
				})
				.filter((node): node is { text: string; status: 'success' | 'failure' } => Boolean(node))

			const nestedChildren = typeof target.getSubAgentTree === 'function' ? target.getSubAgentTree() : []
			const visibleMessages = toolStatusMessages.map(node => node.text)
			if (nestedToolStateText && visibleMessages[visibleMessages.length - 1] !== nestedToolStateText) {
				visibleMessages.push(nestedToolStateText)
			}

			const latestToolMessage = toolStatusMessages.length > 0 ? toolStatusMessages[toolStatusMessages.length - 1] : undefined
			const hasRunningChildren = nestedChildren.some(child => nodeHasRunningStatus(child))
			const message = visibleMessages[visibleMessages.length - 1] || (runningTools.length > 0 || hasRunningChildren ? 'Running...' : 'Waiting...')
			const status: ToolStateTreeNode['status'] = runningTools.length > 0 || hasRunningChildren
				? 'running'
				: latestToolMessage?.status ?? (nestedToolStateText && hasFailureText(nestedToolStateText) ? 'failure' : (visibleMessages.length > 0 ? 'success' : undefined))

			this.#upsertSubAgentTree({
				callId,
				label,
				node: {
					label,
					message,
					status,
					messages: visibleMessages.length > 0 ? visibleMessages : undefined,
					messageCount: visibleMessages.length,
					children: nestedChildren.length > 0 ? nestedChildren : undefined,
				},
			})
			this.#onTreeUpdate()
		}

		const offUpdate = target.onUpdate(update)
		const offStream = target.onStream(update)
		if (stopSignal?.aborted) {
			stopTarget()
		} else {
			stopSignal?.addEventListener('abort', stopTarget, { once: true })
		}

		let bindingsByLabel = this.#activeSubAgentsByCallId.get(callId)
		if (!bindingsByLabel) {
			bindingsByLabel = new Map<string, ActiveSubAgentBinding>()
			this.#activeSubAgentsByCallId.set(callId, bindingsByLabel)
		}
		const previousBinding = bindingsByLabel.get(label)
		if (previousBinding) {
			try { previousBinding.off() } catch { }
		}
		bindingsByLabel.set(label, {
			agent: target,
			off: () => {
				stopSignal?.removeEventListener('abort', stopTarget)
				offStream()
				offUpdate()
			},
		})
		this.#completedSubAgentRecordsByCallId.delete(callId)
		update()
	}

	completeToolCall(callId: string): void {
		const key = String(callId ?? '').trim()
		if (!key) return

		this.#recordActiveSubAgents(key)
		this.#clearSubAgentBindings(key)
	}

	stopAllTracked(): void {
		for (const callId of [...this.#activeSubAgentsByCallId.keys()]) {
			this.#recordActiveSubAgents(callId)
			this.#clearSubAgentBindings(callId, { mode: 'stop' })
		}
	}

	clearAllTrackedAndCompleted(): void {
		for (const callId of this.#activeSubAgentsByCallId.keys()) {
			this.#clearSubAgentBindings(callId, { mode: 'clear' })
		}
		this.#completedSubAgentRecordsByCallId.clear()
	}

	getAggregatedStats(baseStats: Partial<LLMStats> | null | undefined): LLMStats {
		let total = safeStats(baseStats)
		const visited = new Set<SubAgentLike>()

		for (const record of this.#completedSubAgentRecordsByCallId.values()) {
			total = addStats(total, record.stats)
		}

		for (const bindingsByLabel of this.#activeSubAgentsByCallId.values()) {
			for (const binding of bindingsByLabel.values()) {
				const subAgent = binding.agent
				if (!subAgent || visited.has(subAgent)) continue
				visited.add(subAgent)
				try {
					if (typeof subAgent.getAggregatedStats === 'function') {
						total = addStats(total, subAgent.getAggregatedStats())
						continue
					}
					total = addStats(total, subAgent.stats)
				} catch {
					throw new Error('Failed to aggregate stats from sub-agent')
				}
			}
		}

		return total
	}

	#recordActiveSubAgents(key: string): void {
		const doneTree = this.#snapshotSubAgentTree(key)
		const finishedBindings = this.#activeSubAgentsByCallId.get(key)
		let finishedStats = safeStats()
		const finishedWritten: ToolWrittenItem[] = []
		const finishedAssets: ToolAsset[] = []
		const pushFinishedWritten = (items: unknown) => {
			if (!Array.isArray(items)) return
			for (const item of items) {
				const normalized = normalizeToolWrittenItem(item)
				if (!normalized) continue
				finishedWritten.push(normalized)
			}
		}
		const pushFinishedAssets = (items: unknown) => {
			if (!Array.isArray(items)) return
			for (const item of items) {
				const normalized = normalizeToolAsset(item)
				if (!normalized) continue
				finishedAssets.push(normalized)
			}
		}
		if (finishedBindings && finishedBindings.size > 0) {
			const visited = new Set<SubAgentLike>()
			for (const binding of finishedBindings.values()) {
				const subAgent = binding.agent
				if (!subAgent || visited.has(subAgent)) continue
				visited.add(subAgent)
				try {
					if (typeof subAgent.getLatestTurnWrittenItemsRecursive === 'function') {
						pushFinishedWritten(subAgent.getLatestTurnWrittenItemsRecursive())
					}
					if (typeof subAgent.getLatestTurnAssetsRecursive === 'function') {
						pushFinishedAssets(subAgent.getLatestTurnAssetsRecursive())
					}
					if (typeof subAgent.getAggregatedStats === 'function') {
						finishedStats = addStats(finishedStats, subAgent.getAggregatedStats())
						continue
					}
					finishedStats = addStats(finishedStats, subAgent.stats)
				} catch {
					throw new Error('Failed to aggregate stats from sub-agent')
				}
			}
		}
		this.#completedSubAgentRecordsByCallId.set(key, {
			tree: doneTree && doneTree.length > 0 ? doneTree : undefined,
			written: finishedWritten.length > 0 ? finishedWritten : undefined,
			assets: finishedAssets.length > 0 ? finishedAssets : undefined,
			stats: finishedStats,
		})
	}

	getSubAgentTree(callId?: string): ToolStateTreeNode[] {
		const key = String(callId ?? '').trim()
		if (!key) {
			const all = this.#collectAllActiveSubAgentTrees()
			if (!all || all.length === 0) return []
			return cloneDeepWith(all)
		}
		const running = this.#collectSubAgentTree(key)
		if (running && running.length > 0) return cloneDeepWith(running)
		return []
	}

	getSubAgentTreeSignature(): string {
		const callIds = new Set<string>([
			...this.#activeSubAgentsByCallId.keys(),
		])
		const payload = [...callIds]
			.sort()
			.map((callId) => ({
				callId,
				tree: this.getSubAgentTree(callId),
			}))
		try {
			return JSON.stringify(payload)
		} catch {
			return ''
		}
	}

	getLatestTurnWrittenItemsRecursive(messages: ChatMessage[]): ToolWrittenItem[] {
		const toolMessages = this.#collectLatestTurnToolMessages(messages)
		if (toolMessages.length === 0) return []

		const out: ToolWrittenItem[] = []
		const pushWritten = (items: unknown) => {
			if (!Array.isArray(items)) return
			for (const item of items) {
				const normalized = normalizeToolWrittenItem(item)
				if (!normalized) continue
				out.push(normalized)
			}
		}

		for (const message of toolMessages) {
			pushWritten(message.written)
			const callId = String(message.toolCallId ?? '').trim()
			if (!callId) continue
			pushWritten(this.#collectSubAgentWrittenByCallId(callId))
		}

		return out
	}

	getSubAgentWrittenItemsForToolCall(callId: string): ToolWrittenItem[] {
		return this.#collectSubAgentWrittenByCallId(callId)
	}

	getLatestTurnAssetsRecursive(messages: ChatMessage[]): ToolMessage['assets'] {
		const toolMessages = this.#collectLatestTurnToolMessages(messages)
		if (toolMessages.length === 0) return undefined

		const out: ToolAsset[] = []
		const seen = new Set<string>()
		const pushAssets = (items: unknown) => {
			if (!Array.isArray(items)) return
			for (const item of items) {
				const normalized = normalizeToolAsset(item)
				if (!normalized) continue
				const key = [normalized.name, normalized.mimeType, normalized.kind ?? '', normalized.upload === true ? '1' : '0'].join('|')
				if (seen.has(key)) continue
				seen.add(key)
				out.push(normalized)
			}
		}

		for (const message of toolMessages) {
			pushAssets(message.assets)
			const callId = String(message.toolCallId ?? '').trim()
			if (!callId) continue
			pushAssets(this.#collectSubAgentAssetsByCallId(callId))
		}

		return out.length > 0 ? out : undefined
	}

	getSubAgentAssetsForToolCall(callId: string): ToolMessage['assets'] {
		return this.#collectSubAgentAssetsByCallId(callId)
	}

	#formatToolLabel(label: string): string {
		const processed = String(label ?? '').replace(/_/g, ' ')
		const idx = processed.search(/[a-z]/i)
		if (idx === -1) return processed
		return processed.slice(0, idx) + processed.charAt(idx).toUpperCase() + processed.slice(idx + 1)
	}

	#collectSubAgentTree(callId: string): ToolStateTreeNode[] | undefined {
		const byLabel = this.#activeSubAgentsByCallId.get(callId)
		if (!byLabel || byLabel.size === 0) return undefined
		const nodes = [...byLabel.values()]
			.map(binding => binding.tree)
			.filter((node): node is ToolStateTreeNode => Boolean(node))
		return nodes.length > 0 ? nodes : undefined
	}

	#collectAllActiveSubAgentTrees(): ToolStateTreeNode[] | undefined {
		const callIds = [...new Set<string>([
			...this.#activeSubAgentsByCallId.keys(),
		])]
		if (callIds.length === 0) return undefined

		const nodes: ToolStateTreeNode[] = []
		for (const callId of callIds) {
			const tree = this.#collectSubAgentTree(callId)
			if (tree && tree.length > 0) {
				nodes.push(...tree)
			}
		}

		return nodes.length > 0 ? nodes : undefined
	}

	#collectLatestTurnToolMessages(messages: ChatMessage[]): ToolMessage[] {
		let latestUserIndex = -1
		for (let i = messages.length - 1; i >= 0; i -= 1) {
			if (messages[i]?.role !== 'user') continue
			latestUserIndex = i
			break
		}
		if (latestUserIndex < 0) return []

		const out: ToolMessage[] = []
		for (let i = latestUserIndex + 1; i < messages.length; i += 1) {
			const msg = messages[i]
			if (!msg || msg.role !== 'tool') continue
			out.push(msg)
		}
		return out
	}

	#collectSubAgentWrittenByCallId(callId: string): ToolWrittenItem[] {
		const key = String(callId ?? '').trim()
		if (!key) return []

		const out: ToolWrittenItem[] = []
		const pushWritten = (items: unknown) => {
			if (!Array.isArray(items)) return
			for (const item of items) {
				const normalized = normalizeToolWrittenItem(item)
				if (!normalized) continue
				out.push(normalized)
			}
		}

		const activeBindings = this.#activeSubAgentsByCallId.get(key)
		if (activeBindings && activeBindings.size > 0) {
			const visited = new Set<SubAgentLike>()
			for (const binding of activeBindings.values()) {
				const subAgent = binding.agent
				if (!subAgent || visited.has(subAgent)) continue
				visited.add(subAgent)
				try {
					if (typeof subAgent.getLatestTurnWrittenItemsRecursive === 'function') {
						pushWritten(subAgent.getLatestTurnWrittenItemsRecursive())
					}
				} catch {
					throw new Error('Failed to collect written hints from active sub-agent')
				}
			}
		}

		pushWritten(this.#completedSubAgentRecordsByCallId.get(key)?.written)
		return out
	}

	#collectSubAgentAssetsByCallId(callId: string): ToolMessage['assets'] {
		const key = String(callId ?? '').trim()
		if (!key) return undefined

		const out: ToolAsset[] = []
		const seen = new Set<string>()
		const pushAssets = (items: unknown) => {
			if (!Array.isArray(items)) return
			for (const item of items) {
				const normalized = normalizeToolAsset(item)
				if (!normalized) continue
				const dedupeKey = [normalized.name, normalized.mimeType, normalized.kind ?? '', normalized.upload === true ? '1' : '0'].join('|')
				if (seen.has(dedupeKey)) continue
				seen.add(dedupeKey)
				out.push(normalized)
			}
		}

		const activeBindings = this.#activeSubAgentsByCallId.get(key)
		if (activeBindings && activeBindings.size > 0) {
			const visited = new Set<SubAgentLike>()
			for (const binding of activeBindings.values()) {
				const subAgent = binding.agent
				if (!subAgent || visited.has(subAgent)) continue
				visited.add(subAgent)
				try {
					if (typeof subAgent.getLatestTurnAssetsRecursive === 'function') {
						pushAssets(subAgent.getLatestTurnAssetsRecursive())
					}
				} catch {
					throw new Error('Failed to collect assets from active sub-agent')
				}
			}
		}

		pushAssets(this.#completedSubAgentRecordsByCallId.get(key)?.assets)
		return out.length > 0 ? out : undefined
	}

	#clearSubAgentBindings(callId: string, options?: { mode?: 'detach' | 'stop' | 'clear' }): void {
		const mode = options?.mode ?? 'detach'
		const bindingsByLabel = this.#activeSubAgentsByCallId.get(callId)
		if (bindingsByLabel) {
			for (const binding of bindingsByLabel.values()) {
				try { binding.off() } catch { }
			}
		}

		if (mode !== 'detach') {
			if (bindingsByLabel) {
				for (const binding of bindingsByLabel.values()) {
					const agent = binding.agent
					try {
						if (mode === 'clear') {
							agent.clear?.()
						} else {
							if (typeof agent.stop === 'function') agent.stop()
							else agent.close?.()
						}
					} catch { }
				}
			}
		}

		this.#activeSubAgentsByCallId.delete(callId)
	}

	#upsertSubAgentTree(args: { callId: string; label: string; node: ToolStateTreeNode }): void {
		const callId = String(args.callId ?? '').trim()
		if (!callId) return
		const label = String(args.label ?? '').trim()
		if (!label) return
		const byLabel = this.#activeSubAgentsByCallId.get(callId)
		if (!byLabel) return
		const binding = byLabel.get(label)
		if (!binding) return
		binding.tree = args.node
	}

	#snapshotSubAgentTree(callId: string): ToolStateTreeNode[] | undefined {
		const current = this.#collectSubAgentTree(callId)
		if (!current || current.length === 0) return undefined
		return cloneDeepWith(current)
	}
}
