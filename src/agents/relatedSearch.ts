import Fuse from 'fuse.js'

import { Retrieval, type EmbeddingInput } from './retrieval.js'
import type { CogCore } from '../setup.js'

export type RelatedSearchCandidate<T> = {
	item: T
	exactTerms: string[]
	fuzzyText?: string
	semanticText?: string
	semanticInput?: EmbeddingInput
	key?: string
}

export type RelatedSearchMatchStrategy = 'exact' | 'fuzzy' | 'semantic' | 'fuzzy-semantic' | 'none'

export type RelatedSearchResult<T> = {
	strategy: RelatedSearchMatchStrategy
	matches: T[]
	scores?: number[]
}

function normalizeSearchTerm(value: string | undefined): string {
	return String(value ?? '').trim().toLowerCase()
}

export function tokenizeSearchText(value: string | undefined): string[] {
	const text = String(value ?? '').trim()
	if (!text) return []
	return text
		.replace(/([a-z0-9])([A-Z])/g, '$1 $2')
		.replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
		.toLowerCase()
		.split(/[^a-z0-9]+/)
		.filter(Boolean)
}

function uniqueMatches<T>(entries: Array<{ candidate: RelatedSearchCandidate<T>; score?: number }>): { matches: T[]; scores?: number[] } {
	const seen = new Set<string>()
	const matches: T[] = []
	const scores: number[] = []
	for (const entry of entries) {
		const key = entry.candidate.key ?? String(matches.length)
		if (seen.has(key)) continue
		seen.add(key)
		matches.push(entry.candidate.item)
		if (typeof entry.score === 'number') scores.push(entry.score)
	}
	return scores.length > 0 ? { matches, scores } : { matches }
}

export async function findRelatedItems<T>(args: {
	query: string
	candidates: RelatedSearchCandidate<T>[]
	limit?: number
	fuzzyThreshold?: number
	minFuzzyMatchChars?: number
	allowSemantic?: boolean
	includeSemanticWithFuzzy?: boolean
	retrieval?: Retrieval
	cog?: CogCore
	semanticModel?: 'voyage-3.5'
}): Promise<RelatedSearchResult<T>> {
	const query = String(args.query ?? '').trim()
	const normalizedQuery = normalizeSearchTerm(query)
	const limit = Math.max(1, typeof args.limit === 'number' ? args.limit : 10)
	if (!normalizedQuery || !Array.isArray(args.candidates) || args.candidates.length === 0) {
		return { strategy: 'none', matches: [] }
	}

	const exactMatches = args.candidates
		.filter((candidate) => candidate.exactTerms.some((term) => normalizeSearchTerm(term) === normalizedQuery))
		.slice(0, limit)
		.map((candidate) => candidate.item)
	if (exactMatches.length > 0) {
		return { strategy: 'exact', matches: exactMatches }
	}

	const normalizedFuzzyQuery = tokenizeSearchText(query).join(' ')
	let fuzzyMatches: { matches: T[]; scores?: number[] } | undefined
	if (normalizedFuzzyQuery) {
		const fuzzyCandidates = args.candidates
			.map((candidate) => ({
				candidate,
				searchText: candidate.fuzzyText ?? candidate.exactTerms.join(' '),
			}))
			.filter((candidate) => normalizeSearchTerm(candidate.searchText))

		if (fuzzyCandidates.length > 0) {
			const fuse = new Fuse(fuzzyCandidates, {
				includeScore: true,
				ignoreLocation: true,
				shouldSort: true,
				threshold: typeof args.fuzzyThreshold === 'number' ? args.fuzzyThreshold : 0.34,
				minMatchCharLength: Math.max(1, typeof args.minFuzzyMatchChars === 'number' ? args.minFuzzyMatchChars : 2),
				keys: [
					{ name: 'searchText', weight: 1 },
				],
			})
			fuzzyMatches = uniqueMatches(
				fuse.search(normalizedFuzzyQuery, { limit: Math.max(limit * 4, limit) })
					.slice(0, limit)
					.map((result) => ({ candidate: result.item.candidate, score: result.score })),
			)
			if (fuzzyMatches.matches.length > 0) {
				if (!args.includeSemanticWithFuzzy) {
					return { strategy: 'fuzzy', matches: fuzzyMatches.matches, scores: fuzzyMatches.scores }
				}
			}
		}
	}

	if (args.allowSemantic === false) {
		return { strategy: 'none', matches: [] }
	}

	const semanticCandidates = args.candidates.filter((candidate) => {
		if (candidate.semanticInput) return true
		return Boolean(String(candidate.semanticText ?? candidate.fuzzyText ?? '').trim())
	})
	if (semanticCandidates.length === 0) {
		return { strategy: 'none', matches: [] }
	}

	const retrieval = args.retrieval ?? new Retrieval(args.semanticModel ?? 'voyage-3.5', true, { cog: args.cog })
	const semanticOptions = semanticCandidates.map((candidate) => candidate.semanticInput ?? {
		type: 'text' as const,
		text: String(candidate.semanticText ?? candidate.fuzzyText ?? candidate.exactTerms.join('\n')).trim(),
	})
	let scores: number[]
	try {
		;({ scores } = await retrieval.retrieve(query, semanticOptions))
	} catch (error) {
		if (fuzzyMatches?.matches.length && args.includeSemanticWithFuzzy) {
			return { strategy: 'fuzzy', matches: fuzzyMatches.matches, scores: fuzzyMatches.scores }
		}
		throw error
	}
	const ranked = semanticCandidates
		.map((candidate, index) => ({ candidate, score: scores[index] ?? Number.NEGATIVE_INFINITY }))
		.filter((entry) => Number.isFinite(entry.score))
		.sort((a, b) => b.score - a.score)
		.slice(0, limit)
	const semanticMatches = uniqueMatches(ranked)
	if (semanticMatches.matches.length === 0) {
		if (fuzzyMatches?.matches.length) {
			return { strategy: 'fuzzy', matches: fuzzyMatches.matches, scores: fuzzyMatches.scores }
		}
		return { strategy: 'none', matches: [] }
	}
	if (fuzzyMatches?.matches.length) {
		const fuzzyEntries = fuzzyMatches.matches.map((item) => ({
			candidate: args.candidates.find((candidate) => candidate.item === item) ?? { item, exactTerms: [] },
		}))
		const semanticEntries = semanticMatches.matches.map((item) => ({
			candidate: args.candidates.find((candidate) => candidate.item === item) ?? { item, exactTerms: [] },
		}))
		const combined = uniqueMatches([...fuzzyEntries, ...semanticEntries])
		return { strategy: 'fuzzy-semantic', matches: combined.matches.slice(0, limit) }
	}
	return { strategy: 'semantic', matches: semanticMatches.matches, scores: semanticMatches.scores }
}
