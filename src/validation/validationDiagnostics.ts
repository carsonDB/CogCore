export function toValidationInputPreview(input: unknown, fallback = '[unserializable validation input]'): string {
	try {
		const serialized = JSON.stringify(input)
		if (!serialized) return '{}'
		return serialized
	} catch {
		return fallback
	}
}

export function formatNumberedIssueList(issues: string[]): string {
	return issues
		.map((issue, index) => `${index + 1}. ${issue}`)
		.join('\n')
}
