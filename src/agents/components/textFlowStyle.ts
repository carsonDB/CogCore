import type { CSSProperties } from 'react'

const TEXT_FLOW_ANIMATION_NAME = 'chatbox-subagent-text-flow'
const TEXT_FLOW_MIN_DURATION_SECONDS = 2.2
const TEXT_FLOW_MAX_DURATION_SECONDS = 5.2
const TEXT_FLOW_SECONDS_PER_CHARACTER = 0.065

export const TEXT_FLOW_KEYFRAMES = `@keyframes ${TEXT_FLOW_ANIMATION_NAME} { 0% { background-position: 120% 0; } 100% { background-position: -20% 0; } }`

export function getTextFlowStyle(text: string): CSSProperties {
    const characterCount = Math.max(1, Array.from(text.trim()).length)
    const durationSeconds = Math.min(
        TEXT_FLOW_MAX_DURATION_SECONDS,
        Math.max(TEXT_FLOW_MIN_DURATION_SECONDS, characterCount * TEXT_FLOW_SECONDS_PER_CHARACTER),
    )

    return {
        backgroundImage: 'linear-gradient(90deg, #0f172a 0%, #0f172a 38%, #0284c7 46%, #0ea5e9 50%, #0284c7 54%, #0f172a 62%, #0f172a 100%)',
        backgroundSize: '300% 100%',
        animation: `${TEXT_FLOW_ANIMATION_NAME} ${durationSeconds.toFixed(2)}s linear infinite`,
        WebkitBackgroundClip: 'text',
    }
}
