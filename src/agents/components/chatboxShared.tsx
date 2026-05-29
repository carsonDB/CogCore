import { type LLMStats } from '../llm'
import type { ChatAgent } from '../chatAgent'
import { normalizeChatMarkdown } from '../chatMarkdown'
import type { ChatMessage, ChatStatus } from '../chatTypes'
import { Button } from '../ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip'
import React, { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { IoImageOutline } from 'react-icons/io5'
import remarkGfm from 'remark-gfm'

export const CHAT_DRAFT_STORAGE_PREFIX = 'chat:draft:'
export const CHAT_MESSAGE_PAGE_SIZE = 30
export const CHATBOX_NESTED_TOOLTIP_ATTR = 'data-chatbox-tooltip-inside'
export const MARKDOWN_CONTENT_CLASS =
    'min-w-0 max-w-full text-xs text-left leading-relaxed break-words [overflow-wrap:anywhere] [&_h1]:text-base [&_h1]:font-semibold [&_h1]:my-1 [&_h2]:text-sm [&_h2]:font-semibold [&_h2]:my-1 [&_h3]:text-sm [&_h3]:font-semibold [&_h3]:my-1 [&_p]:my-1 [&_p]:break-words [&_p]:[overflow-wrap:anywhere] [&_ul]:my-1 [&_ul]:list-disc [&_ul]:pl-4 [&_ol]:my-1 [&_ol]:list-decimal [&_ol]:pl-4 [&_li]:my-0.5 [&_li]:break-words [&_li]:[overflow-wrap:anywhere] [&_strong]:font-semibold [&_table]:my-2 [&_table]:w-full [&_table]:border-collapse [&_thead_tr]:border-b [&_tbody_tr]:border-b [&_th]:border [&_th]:border-border [&_th]:px-2 [&_th]:py-1 [&_th]:text-left [&_td]:border [&_td]:border-border [&_td]:px-2 [&_td]:py-1'

const logger = {
	warn: (...args: unknown[]) => console.warn(...args),
}

export const MARKDOWN_REMARK_PLUGINS = [remarkGfm]
export const MARKDOWN_COMPONENTS = {
    img: (props: React.ImgHTMLAttributes<HTMLImageElement>) => {
        const normalizedSrc = typeof props.src === 'string' ? props.src.trim() : ''
        if (!normalizedSrc) return null
        return <img {...props} src={normalizedSrc} />
    },
}

export type PendingUserMessage = {
    instruction: string
    status?: ChatStatus
    images?: string[]
}

export type RawMessageWithImages = {
    images?: string[]
    assets?: Array<{ name?: string; mimeType?: string; kind?: string }>
}

const USER_STATUS_LINE_MAX_LENGTH = 84

function truncateUserStatusLine(value: unknown, maxLength = USER_STATUS_LINE_MAX_LENGTH): string {
    const text = String(value ?? '').replace(/\s+/g, ' ').trim()
    if (!text) return ''
    if (text.length <= maxLength) return text
    return `${text.slice(0, Math.max(0, maxLength - 3)).trimEnd()}...`
}

type ChatAgentSnapshotGetter = (agent: ChatAgent) => string

export function formatTotalCost(cost: number | undefined): string {
    const value = Number(cost ?? 0)
    if (!Number.isFinite(value) || value <= 0) return '0.000000'
    if (value < 0.000001) return '<0.000001'
    return value.toFixed(6)
}

export function sanitizeStats(stats?: Partial<LLMStats> | null): LLMStats {
    const toNumber = (value: unknown) => {
        const n = Number(value)
        return Number.isFinite(n) && n > 0 ? n : 0
    }
    return {
        inputTokens: toNumber(stats?.inputTokens),
        outputTokens: toNumber(stats?.outputTokens),
        cached_tokens: toNumber(stats?.cached_tokens),
        totalCost: toNumber(stats?.totalCost),
    }
}

export function hasAnyStats(stats?: Partial<LLMStats> | null): boolean {
    const sanitized = sanitizeStats(stats)
    return sanitized.inputTokens > 0
        || sanitized.outputTokens > 0
        || sanitized.cached_tokens > 0
        || sanitized.totalCost > 0
}

export function sumStats(left?: Partial<LLMStats> | null, right?: Partial<LLMStats> | null): LLMStats {
    const normalizedLeft = sanitizeStats(left)
    const normalizedRight = sanitizeStats(right)
    return {
        inputTokens: normalizedLeft.inputTokens + normalizedRight.inputTokens,
        outputTokens: normalizedLeft.outputTokens + normalizedRight.outputTokens,
        cached_tokens: normalizedLeft.cached_tokens + normalizedRight.cached_tokens,
        totalCost: normalizedLeft.totalCost + normalizedRight.totalCost,
    }
}

export function formatCount(value: number | undefined): string {
    const normalized = Number(value ?? 0)
    if (!Number.isFinite(normalized) || normalized <= 0) return '0'
    return Math.round(normalized).toLocaleString('en-US')
}

export function normalizeImageList(images?: string[]): string[] {
    return (images ?? [])
        .map((image) => String(image ?? '').trim())
        .filter(Boolean)
        .sort()
}

export function getImagesFromRaw(raw: RawMessageWithImages | null | undefined): string[] {
    if (!raw) return []
    if (Array.isArray(raw.images) && raw.images.length > 0) return raw.images
    const assets = Array.isArray(raw.assets) ? raw.assets : []
    const names: string[] = []
    for (const a of assets) {
        const name = String(a?.name ?? '').trim()
        if (!name) continue
        const mt = String(a?.mimeType ?? '').trim()
        const isImage = a?.kind === 'image' || mt.startsWith('image/')
        if (isImage) names.push(name)
    }
    return names
}

export function matchesPendingUserMessage(message: Extract<ChatMessage, { role: 'user' }>, pendingMessage: PendingUserMessage): boolean {
    if (String(message.instruction ?? '').trim() !== String(pendingMessage.instruction ?? '').trim()) return false
    const leftImages = normalizeImageList(getImagesFromRaw(message))
    const rightImages = normalizeImageList(pendingMessage.images)
    if (leftImages.length !== rightImages.length) return false
    return leftImages.every((image, index) => image === rightImages[index])
}

export function getUserStatusLines(status?: ChatStatus): string[] {
    return (status?.forUser ?? []).map((line) => truncateUserStatusLine(line)).filter(Boolean)
}

export function getFullUserStatusLines(status?: ChatStatus): string[] {
    return (status?.forUser ?? []).map((line) => String(line ?? '').trim()).filter(Boolean)
}

export function readStoredChatDraft(key: string): string {
    return localStorage.getItem(key) ?? ''
}

export function writeStoredChatDraft(key: string, value: string) {
    const nextValue = String(value ?? '')
    if (nextValue) {
        localStorage.setItem(key, nextValue)
        return
    }
    localStorage.removeItem(key)
}

export function fileToDataUrl(file: Blob): Promise<string> {
    return new Promise((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(String(reader.result ?? ''))
        reader.onerror = () => reject(reader.error ?? new Error('Failed to read file as data URL'))
        reader.readAsDataURL(file)
    })
}

function resizeTextareaToRows(el: HTMLTextAreaElement, minRows = 1, maxRows = 10) {
    const computed = window.getComputedStyle(el)
    const lineHeightRaw = Number.parseFloat(computed.lineHeight)
    const lineHeight = Number.isFinite(lineHeightRaw) && lineHeightRaw > 0 ? lineHeightRaw : 16
    const paddingTop = Number.parseFloat(computed.paddingTop) || 0
    const paddingBottom = Number.parseFloat(computed.paddingBottom) || 0
    const borderTop = Number.parseFloat(computed.borderTopWidth) || 0
    const borderBottom = Number.parseFloat(computed.borderBottomWidth) || 0

    const minHeight = lineHeight * minRows + paddingTop + paddingBottom + borderTop + borderBottom
    const maxHeight = lineHeight * maxRows + paddingTop + paddingBottom + borderTop + borderBottom

    el.style.height = 'auto'

    const contentHeight = el.scrollHeight + borderTop + borderBottom
    const nextHeight = Math.min(maxHeight, Math.max(minHeight, contentHeight))
    el.style.height = `${nextHeight}px`
    el.style.overflowY = contentHeight > maxHeight ? 'auto' : 'hidden'
}

export function useAutoResizeTextarea(
    textareaRef: React.RefObject<HTMLTextAreaElement | null>,
    value: string,
    options?: {
        minRows?: number
        maxRows?: number
        enabled?: boolean
    }
) {
    const minRows = options?.minRows ?? 1
    const maxRows = options?.maxRows ?? 10
    const enabled = options?.enabled ?? true

    useEffect(() => {
        if (!enabled) return
        const el = textareaRef.current
        if (!el) return
        resizeTextareaToRows(el, minRows, maxRows)
    }, [enabled, maxRows, minRows, textareaRef, value])
}

export function isAbortLikeError(error: unknown): boolean {
    const maybeError = error as { name?: unknown; message?: unknown }
    const name = typeof maybeError?.name === 'string' ? maybeError.name : ''
    if (name === 'AbortError') return true
    const message = typeof maybeError?.message === 'string' ? maybeError.message : String(error ?? '')
    return /\babort(ed|ing)?\b/i.test(message)
}

export function formatChatCompletionNotificationBody(agent: ChatAgent): string {
    const messages = agent.messages ?? []
    for (let index = messages.length - 1; index >= 0; index -= 1) {
        const message = messages[index]
        if (!message) continue
        if (message.role === 'assistant') {
            const text = normalizeChatMarkdown(String(message.content ?? '')).replace(/\s+/g, ' ').trim()
            if (text) return text.slice(0, 180)
            continue
        }
        if (message.role === 'tool') {
            const text = String(message.forUser ?? '').replace(/\s+/g, ' ').trim()
            if (text) return text.slice(0, 180)
        }
    }
    return 'The latest task finished.'
}

export function formatChatCompletionNotificationTitle(agent: ChatAgent): string {
    const namespace = String(agent.backend.namespace ?? '').trim()
    if (!namespace) return 'Chat task finished'
    const label = namespace
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .replace(/[_-]+/g, ' ')
        .trim()
    return `${label || 'Chat'} task finished`
}

function getDefaultChatAgentSnapshotSignature(agent: ChatAgent) {
    const s = agent.state
    const msgsLen = agent.messages?.length ?? 0
    const status = String(s.status ?? '')
    const toolsLen = s.runningTools?.length ?? 0
    const streamLen = (s.streamText ?? '').length
    const reasoningChars = Number(s.streamReasoningChars ?? 0)
    const toolStateText = String(s.toolState?.forUser ?? '')
    const toolStatePath = Array.isArray(s.toolState?.path) ? s.toolState.path.join('>') : ''
    const toolStateTree = (() => {
        try {
            return JSON.stringify(s.toolState?.tree ?? [])
        } catch {
            return ''
        }
    })()
    const subAgentTreeSig = agent.getSubAgentTreeSignature()
    const toolCallingApproval = s.toolCallingApproval
        ? `${s.toolCallingApproval.currentStepLimit}:${s.toolCallingApproval.nextStepLimit}`
        : ''
    const planLen = s.planSteps?.length ?? 0
    const planIdx = typeof s.currentPlanStep === 'number' ? s.currentPlanStep : -1
    return `${msgsLen}|${status}|${toolsLen}|${streamLen}|${reasoningChars}|${toolStateText}|${toolStatePath}|${toolStateTree}|${subAgentTreeSig}|${toolCallingApproval}|${planLen}|${planIdx}`
}

export function getComposerChatAgentSnapshotSignature(agent: ChatAgent) {
    const s = agent.state
    const stats = sanitizeStats(agent.getLatestTurnStats())
    const plan = Array.isArray(s.planSteps)
        ? s.planSteps.map((step) => `${step?.title ?? ''}:${step?.description ?? ''}:${step?.completed ? 1 : 0}`).join('|')
        : ''
    return [
        String(s.status ?? ''),
        Number(s.currentPlanStep ?? -1),
        stats.inputTokens,
        stats.outputTokens,
        stats.cached_tokens,
        stats.totalCost,
        plan,
    ].join('|')
}

export function useChatAgentSubscription(agent: ChatAgent, getSnapshotSignature: ChatAgentSnapshotGetter = getDefaultChatAgentSnapshotSignature) {
    const subscribe = useCallback(
        (onStoreChange: () => void) => {
            const offUpdate = agent.onUpdate(() => onStoreChange())
            const offStream = agent.onStream(() => onStoreChange())
            return () => {
                offStream()
                offUpdate()
            }
        },
        [agent]
    )

    const getSnapshot = useCallback(() => getSnapshotSignature(agent), [agent, getSnapshotSignature])

    useSyncExternalStore(subscribe, getSnapshot, () => '')
}

export function HoverTooltip(props: {
    trigger: React.ReactNode
    content: React.ReactNode
    widthPx?: number
    maxWidthPx?: number
    maxHeightVh?: number
    side?: 'top' | 'bottom' | 'left' | 'right'
    sideOffset?: number
    fullWidthTrigger?: boolean
}) {
    const { trigger, content, widthPx, maxWidthPx, maxHeightVh, side = 'right', sideOffset = 8, fullWidthTrigger = false } = props
    const maxVh = typeof maxHeightVh === 'number' ? maxHeightVh : 42
    const [open, setOpen] = useState(false)
    const [hovered, setHovered] = useState(false)
    const wrapperRef = React.useRef<HTMLSpanElement | null>(null)
    const openTimerRef = React.useRef<number | null>(null)
    const style: React.CSSProperties = {
        width: typeof widthPx === 'number' ? `${widthPx}px` : undefined,
        maxWidth: typeof maxWidthPx === 'number' ? `${maxWidthPx}px` : undefined,
        maxHeight: `${maxVh}vh`,
        overflow: 'auto',
        zIndex: 2147483647,
    }

    const clearOpenTimer = useCallback(() => {
        if (openTimerRef.current === null) return
        window.clearTimeout(openTimerRef.current)
        openTimerRef.current = null
    }, [])

    const closeTooltip = useCallback(() => {
        clearOpenTimer()
        setOpen(false)
        setHovered(false)
    }, [clearOpenTimer])

    const shouldSuppressFromEvent = useCallback((target: EventTarget | null) => {
        if (!(target instanceof Element)) return false
        const nearest = target.closest(`[${CHATBOX_NESTED_TOOLTIP_ATTR}="true"]`)
        return Boolean(nearest && nearest !== wrapperRef.current)
    }, [])

    const queueOpen = useCallback((target: EventTarget | null) => {
        if (shouldSuppressFromEvent(target)) {
            closeTooltip()
            return
        }
        setHovered(true)
        if (open || openTimerRef.current !== null) return
        openTimerRef.current = window.setTimeout(() => {
            openTimerRef.current = null
            setOpen(true)
        }, 1000)
    }, [closeTooltip, open, shouldSuppressFromEvent])

    useEffect(() => () => clearOpenTimer(), [clearOpenTimer])

    return (
        <Tooltip delayDuration={1000} open={open} onOpenChange={(nextOpen) => {
            if (!hovered && nextOpen) return
            setOpen(nextOpen)
        }}>
            <TooltipTrigger asChild>
                <span
                    ref={wrapperRef}
                    {...{ [CHATBOX_NESTED_TOOLTIP_ATTR]: 'true' }}
                    className={fullWidthTrigger ? 'flex w-full min-w-0 cursor-default' : undefined}
                    style={fullWidthTrigger ? undefined : { display: 'inline-flex', cursor: 'default' }}
                    onPointerEnter={(event) => queueOpen(event.target)}
                    onPointerMove={(event) => queueOpen(event.target)}
                    onPointerLeave={() => closeTooltip()}
                    onFocus={(event) => queueOpen(event.target)}
                    onBlur={() => closeTooltip()}
                >
                    {trigger}
                </span>
            </TooltipTrigger>
            <TooltipContent side={side} sideOffset={sideOffset} style={style} className="p-2">
                {content}
            </TooltipContent>
        </Tooltip>
    )
}

export function ClickPopover(props: {
    trigger: React.ReactNode
    content: React.ReactNode
    widthPx?: number
    maxWidthPx?: number
    maxHeightVh?: number
    side?: 'top' | 'bottom' | 'left' | 'right'
    sideOffset?: number
    align?: 'start' | 'center' | 'end'
    fullWidthTrigger?: boolean
}) {
    const { trigger, content, widthPx, maxWidthPx, maxHeightVh, side = 'top', sideOffset = 8, align = 'start', fullWidthTrigger = false } = props
    const [open, setOpen] = React.useState(false)
    const maxVh = typeof maxHeightVh === 'number' ? maxHeightVh : 42
    const style: React.CSSProperties = {
        width: typeof widthPx === 'number' ? `${widthPx}px` : undefined,
        maxWidth: typeof maxWidthPx === 'number' ? `${maxWidthPx}px` : undefined,
        maxHeight: `${maxVh}vh`,
        overflow: 'auto',
        zIndex: 2147483647,
    }

    return (
        <Popover open={open} onOpenChange={setOpen}>
            <PopoverTrigger asChild>
                <span
                    {...{ [CHATBOX_NESTED_TOOLTIP_ATTR]: 'true' }}
                    className={fullWidthTrigger ? 'flex w-full min-w-0 cursor-default' : undefined}
                    style={fullWidthTrigger ? undefined : { display: 'inline-flex' }}
                >
                    {trigger}
                </span>
            </PopoverTrigger>
            <PopoverContent side={side} sideOffset={sideOffset} align={align} className="p-2" style={style}>
                {content}
            </PopoverContent>
        </Popover>
    )
}

function useResolvedImageDataUrls(agent: ChatAgent, sources: string[]): { urls: string[]; loading: boolean } {
    const [urls, setUrls] = useState<string[]>([])
    const [loading, setLoading] = useState(false)

    const signature = useMemo(() => JSON.stringify(sources ?? []), [sources])

    useEffect(() => {
        let cancelled = false
        const srcs = sources ?? []
        if (srcs.length === 0) {
            setUrls([])
            setLoading(false)
            return
        }

        setLoading(true)
        ;(async () => {
            const resolved = await Promise.all(
                srcs.map(async (src) => {
                    try {
                        return await agent.backend.resolveAssetToDataUrl(String(src ?? ''))
                    } catch (err) {
                        logger.warn('Failed to resolve chat image asset', { source: src, error: err })
                        return ''
                    }
                })
            )
            if (cancelled) return
            setUrls(resolved.filter(Boolean))
            setLoading(false)
        })()

        return () => {
            cancelled = true
        }
    }, [agent, signature])

    return { urls, loading }
}

export function useResolvedImageDataUrlMap(agent: ChatAgent, sources: string[]): { urlsBySource: Record<string, string>; loading: boolean } {
    const [urlsBySource, setUrlsBySource] = useState<Record<string, string>>({})
    const [loading, setLoading] = useState(false)
    const signature = useMemo(() => JSON.stringify(sources ?? []), [sources])

    useEffect(() => {
        let cancelled = false
        const srcs = sources ?? []
        if (srcs.length === 0) {
            setUrlsBySource({})
            setLoading(false)
            return
        }

        setLoading(true)
        ;(async () => {
            const entries = await Promise.all(
                srcs.map(async (src) => {
                    const key = String(src ?? '').trim()
                    if (!key) return [key, ''] as const
                    try {
                        const url = await agent.backend.resolveAssetToDataUrl(key)
                        return [key, url] as const
                    } catch (err) {
                        logger.warn('Failed to resolve pending image asset', { source: key, error: err })
                        return [key, ''] as const
                    }
                })
            )
            if (cancelled) return
            const next: Record<string, string> = {}
            for (const [key, url] of entries) {
                if (key && url) next[key] = url
            }
            setUrlsBySource(next)
            setLoading(false)
        })()

        return () => {
            cancelled = true
        }
    }, [agent, signature])

    return { urlsBySource, loading }
}

export function ImageAttachmentButton(props: { raw?: RawMessageWithImages | null; agent: ChatAgent }) {
    const { raw, agent } = props
    const imgs = getImagesFromRaw(raw)
    if (imgs.length === 0) return null

    const { urls, loading } = useResolvedImageDataUrls(agent, imgs)

    return (
        <ClickPopover
            widthPx={320}
            maxHeightVh={36}
            side="top"
            align="end"
            trigger={
                <Button type="button" variant="outline" size="icon" className="h-7 w-7 rounded-full" aria-label="Preview image attachments">
                    <IoImageOutline size={14} aria-hidden="true" />
                </Button>
            }
            content={
                <div style={{ textAlign: 'left' }}>
                    {loading && urls.length === 0 ? <div className="text-xs opacity-70">Loading...</div> : null}
                    {urls.map((url, i) => {
                        return (
                            <img
                                key={i}
                                src={url}
                                alt="attachment"
                                style={{ maxWidth: '100%', maxHeight: '28vh', height: 'auto', objectFit: 'contain', borderRadius: 6, marginBottom: 8 }}
                            />
                        )
                    })}
                </div>
            }
        />
    )
}
