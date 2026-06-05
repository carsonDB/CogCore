import { AgentIndex } from 'cog-core/sandbox'

/**
 * Minimal AI-safe document API used to test CogCore API-spec generation.
 */
export interface DocumentRecord {
	id: string
	title: string
	body: string
}

/**
 * Search documents available to the current workspace.
 */
export function searchDocuments(query: string): DocumentRecord[] {
	void query
	return []
}

/**
 * Create a new document draft.
 */
export function createDocumentDraft(args: { title: string; body: string }): DocumentRecord {
	return {
		id: 'draft-1',
		title: args.title,
		body: args.body,
	}
}

type DocumentAgentPayload = Record<string, never>

type DocumentAgentGlobals = {
	searchDocuments: typeof searchDocuments
	createDocumentDraft: typeof createDocumentDraft
}

type DocumentAgentResult = {
	ok: true
}

export default class DocumentAgentIndex extends AgentIndex<
	DocumentAgentPayload,
	DocumentAgentGlobals,
	DocumentAgentResult
> {
	constructor(payload: DocumentAgentPayload = {}) {
		super(payload)
	}

	buildAPI(): DocumentAgentGlobals {
		return {
			searchDocuments,
			createDocumentDraft,
		}
	}

	toJSON(): DocumentAgentResult {
		return { ok: true }
	}
}
