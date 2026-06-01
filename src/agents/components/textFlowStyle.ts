import type { CSSProperties } from 'react'

const TEXT_FLOW_ANIMATION_NAME = 'chatbox-subagent-text-flow'
const TEXT_FLOW_MIN_DURATION_SECONDS = 2.2
const TEXT_FLOW_MAX_DURATION_SECONDS = 5.2
const TEXT_FLOW_SECONDS_PER_CHARACTER = 0.065

export const TEXT_FLOW_KEYFRAMES = `@keyframes ${TEXT_FLOW_ANIMATION_NAME} { 0% { background-position: 115% 0; } 100% { background-position: -15% 0; } }`

export function getTextFlowStyle(text: string): CSSProperties {
    const characterCount = Math.max(1, Array.from(text.trim()).length)
    const durationSeconds = Math.min(
        TEXT_FLOW_MAX_DURATION_SECONDS,
        Math.max(TEXT_FLOW_MIN_DURATION_SECONDS, characterCount * TEXT_FLOW_SECONDS_PER_CHARACTER),
    )

    return {
        backgroundImage: 'linear-gradient(90deg, #334155 0%, #334155 44%, #2563eb 48%, #0891b2 50%, #2563eb 52%, #334155 56%, #334155 100%)',
        backgroundSize: '420% 100%',
        animation: `${TEXT_FLOW_ANIMATION_NAME} ${durationSeconds.toFixed(2)}s linear infinite`,
        WebkitBackgroundClip: 'text',
    }
}
