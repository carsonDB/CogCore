import type { ChatAgent } from '../chatAgent.js'
import { normalizeChatMarkdown } from '../chatMarkdown.js'
import { getToolAIErrorText, type ChatMessage, type RunningTool, type ToolMessage, type ToolStateTreeNode, type ToolWrittenOperation } from '../chatTypes.js'
import { ToolMessageCard } from './toolMessageCard.js'
import { ToolStateTreeView } from './toolStateTreeView.js'
import { getTextFlowStyle, TEXT_FLOW_KEYFRAMES } from './textFlowStyle.js'
import {
    CHAT_MESSAGE_PAGE_SIZE,
    type PendingUserMessage,
    ClickPopover,
    getImagesFromRaw,
    getFullUserStatusLines,
    getUserStatusLines,
    ImageAttachmentButton,
    MARKDOWN_COMPONENTS,
    MARKDOWN_CONTENT_CLASS,
    MARKDOWN_REMARK_PLUGINS,
    matchesPendingUserMessage,
    normalizeImageList,
    useAutoResizeTextarea,
    useChatAgentSubscription,
} from './chatboxShared.js'
import { Button } from '../ui/button.js'
import { Card } from '../ui/card.js'
import { ScrollArea } from '../ui/scroll-area.js'
import { Textarea } from '../ui/textarea.js'
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { IoAdd, IoArrowUp, IoChevronDown, IoChevronForward, IoCreateOutline, IoRefreshOutline, IoTrashOutline } from 'react-icons/io5'
import ReactMarkdown from 'react-markdown'

function SubAgentTreePanel(props: { nodes: ToolStateTreeNode[] }) {
    const { nodes } = props
    if (!Array.isArray(nodes) || nodes.length === 0) return null

    return (
        <div className="mt-1 min-w-0 max-w-full overflow-hidden">
            <ToolStateTreeView nodes={nodes} className="min-w-0 max-w-full" variant="flat" />
        </div>
    )
}

function RunningToolBubble(props: {
    toolLabel: string
    showToolState: boolean
    toolStateInlineText: string
    toolStateTooltipText: string
    toolStateTree: ToolStateTreeNode[]
    subAgentTree: ToolStateTreeNode[]
}) {
    const {
        toolLabel,
        showToolState,
        toolStateInlineText,
        toolStateTooltipText,
        toolStateTree,
        subAgentTree,
    } = props
    const hasDetails = (showToolState && toolStateTree.length > 0) || subAgentTree.length > 0

    const card = (
        <ToolMessageCard
            label={toolLabel}
            status="running"
            subLabel={showToolState ? toolStateInlineText : undefined}
            className="max-w-[98%] min-w-0"
            details={hasDetails ? (
                <>
                    {showToolState && toolStateTree.length > 0 && <ToolStateTreeView nodes={toolStateTree} />}
                    {subAgentTree.length > 0 && <SubAgentTreePanel nodes={subAgentTree} />}
                </>
            ) : undefined}
        />
    )

    if (subAgentTree.length > 0) {
        return (
            <div className="my-1.5 flex w-full min-w-0 justify-start">
                {card}
            </div>
        )
    }

    return (
        <div className="my-1.5 flex w-full min-w-0 justify-start">
            <ClickPopover
                widthPx={420}
                maxHeightVh={42}
                side="top"
                trigger={card}
                content={
                    <div className="min-w-0 max-w-full text-xs whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
                        <div>{toolLabel}</div>
                        {showToolState && <div className="opacity-80">{toolStateTooltipText}</div>}
                        {showToolState && toolStateTree.length > 0 && <ToolStateTreeView nodes={toolStateTree} />}
                        {subAgentTree.length > 0 && <SubAgentTreePanel nodes={subAgentTree} />}
                    </div>
                }
            />
        </div>
    )
}

function ChatToolBubble(props: {
    tool: ToolMessage
    toolName?: string
    agent: ChatAgent
    markdownLabel?: string
    tooltipMaxWidthPx?: number
    subAgentTree?: ToolStateTreeNode[]
}) {
    const { tool, toolName, markdownLabel, tooltipMaxWidthPx, subAgentTree = [] } = props

    const toolUserLabel = String(tool?.forUser ?? '').trim()
    const label = toolUserLabel || (toolName ? `${toolName}...` : 'Tool')
    const effectiveMarkdownLabel = (markdownLabel ?? '').trim() || label

    const toolErrorText = useMemo(() => getToolAIErrorText(tool?.forAI), [tool])
    const isToolFailed = !!toolErrorText
    const constrainedMaxWidthPx = typeof tooltipMaxWidthPx === 'number' ? Math.max(160, tooltipMaxWidthPx - 24) : undefined
    const card = (
        <ToolMessageCard
            label={label}
            status={isToolFailed ? 'failure' : 'success'}
            className="max-w-[98%] min-w-0"
            details={subAgentTree.length > 0 ? <SubAgentTreePanel nodes={subAgentTree} /> : null}
        />
    )

    if (subAgentTree.length > 0) {
        return (
            <div className="my-1.5 flex w-full min-w-0 justify-start">
                {card}
            </div>
        )
    }

    return (
        <div className="my-1.5 flex w-full min-w-0 justify-start">
            <ClickPopover
                widthPx={420}
                maxWidthPx={constrainedMaxWidthPx}
                maxHeightVh={42}
                side="top"
                fullWidthTrigger
                trigger={card}
                content={
                    <div style={{ textAlign: 'left' }}>
                        <div className={MARKDOWN_CONTENT_CLASS}>
                            <ReactMarkdown components={MARKDOWN_COMPONENTS}>{effectiveMarkdownLabel}</ReactMarkdown>
                        </div>
                    </div>
                }
            />
        </div>
    )
}

type TurnWrittenItem = {
    key: string
    operation: ToolWrittenOperation
    name: string
}

function InlineUserStatus(props: { lines: string[] }) {
    const { lines } = props
    if (lines.length === 0) return null

    return (
        <div className="mt-1.5 flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[10px] leading-snug text-slate-500">
            {lines.map((line, lineIndex) => (
                <React.Fragment key={`${lineIndex}:${line}`}>
                    {lineIndex > 0 ? <span className="text-sky-300" aria-hidden>/</span> : null}
                    <span className="max-w-full truncate">{line}</span>
                </React.Fragment>
            ))}
        </div>
    )
}

function RevisedItemsList(props: {
    items: TurnWrittenItem[]
    onReset: () => void
    canReset: boolean
    busy?: boolean
}) {
    const { items, onReset, canReset, busy = false } = props
    const [expanded, setExpanded] = useState(false)
    const itemsSignature = useMemo(() => items.map((item) => item.key).join('|'), [items])

    useEffect(() => {
        setExpanded(false)
    }, [itemsSignature])

    if (items.length === 0) return null

    const iconForOperation = (operation: ToolWrittenOperation) => {
        if (operation === 'add') return <IoAdd size={14} />
        if (operation === 'edit') return <IoCreateOutline size={14} />
        return <IoTrashOutline size={14} />
    }

    return (
        <div className="mt-3 w-full max-w-[98%] rounded-md">
            <div className="mb-1 flex items-center justify-between gap-2">
                <div className="flex items-center gap-1">
                    <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="h-6 w-6 text-muted-foreground"
                        onClick={() => setExpanded((current) => !current)}
                        aria-label={expanded ? 'Collapse revised items' : 'Expand revised items'}
                        aria-expanded={expanded}
                    >
                        {expanded ? <IoChevronDown size={14} /> : <IoChevronForward size={14} />}
                    </Button>
                    <div className="text-[11px] opacity-80">Revised items ({items.length})</div>
                </div>
                <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-6 px-1.5 text-[10px] text-muted-foreground"
                    onClick={onReset}
                    disabled={!canReset || busy}
                >
                    {busy ? <span className="inline-block h-3 w-3 animate-spin rounded-full border-2 border-muted-foreground border-t-transparent" /> : <IoRefreshOutline size={14} />}
                    <span className="ml-1">Undo</span>
                </Button>
            </div>
            {expanded ? (
                <ul className="space-y-1 text-xs leading-snug">
                    {items.map((item) => (
                        <li key={item.key} className="flex items-center gap-1.5 py-0.5">
                            <span className="inline-flex items-center justify-center opacity-75">{iconForOperation(item.operation)}</span>
                            <span className="flex-1 min-w-0 truncate">{item.name}</span>
                        </li>
                    ))}
                </ul>
            ) : null}
        </div>
    )
}

function PendingUserMessageBubble(props: {
    message: PendingUserMessage
    agent: ChatAgent
}) {
    const { message, agent } = props
    const statusLines = getUserStatusLines(message.status)
    const hasImage = normalizeImageList(message.images).length > 0

    return (
        <div className="my-3 flex w-full min-w-0 justify-end overflow-hidden opacity-85">
            <Card
                className="box-border w-fit min-w-0 border border-sky-200/80 bg-sky-50/90 p-3 text-xs leading-snug break-words text-foreground shadow-sm"
                style={{ maxWidth: 'min(92%, calc(100% - 12px))' }}
            >
                <div className="mb-2 text-[10px] uppercase tracking-[0.12em] text-muted-foreground">Sending...</div>
                <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                        <div className="whitespace-pre-wrap break-words [overflow-wrap:anywhere] line-clamp-3">{message.instruction}</div>
                        <InlineUserStatus lines={statusLines} />
                    </div>
                    {hasImage ? <ImageAttachmentButton raw={{ images: message.images }} agent={agent} /> : null}
                </div>
            </Card>
        </div>
    )
}

function UserMessageBubble(props: {
    message: Extract<ChatMessage, { role: 'user' }>
    index: number
    onRetryUserMessage?: (index: number, instruction: string) => void
    agent: ChatAgent
    agentStatus: string
}) {
    const { message, index, onRetryUserMessage, agent, agentStatus } = props
    const text = message.instruction ?? ''
    const statusLines = getUserStatusLines(message.status)
    const fullStatusLines = getFullUserStatusLines(message.status)
    const hasImage = getImagesFromRaw(message).length > 0
    const [isEditing, setIsEditing] = useState(false)
    const [draft, setDraft] = useState(text)
    const rootRef = useRef<HTMLDivElement | null>(null)
    const textareaRef = useRef<HTMLTextAreaElement | null>(null)

    useEffect(() => {
        if (!isEditing) setDraft(text)
    }, [isEditing, text])

    useEffect(() => {
        if (!isEditing) return
        textareaRef.current?.focus()
        const onPointerDown = (ev: MouseEvent) => {
            const root = rootRef.current
            if (!root) return
            if (ev.target instanceof Node && root.contains(ev.target)) return
            setDraft(text)
            setIsEditing(false)
        }
        document.addEventListener('mousedown', onPointerDown)
        return () => {
            document.removeEventListener('mousedown', onPointerDown)
        }
    }, [isEditing, text])

    useAutoResizeTextarea(textareaRef, draft, {
        minRows: 1,
        maxRows: 10,
        enabled: isEditing,
    })

    const onSubmitEdit = () => {
        const next = draft.trim()
        if ((!next && !hasImage) || agentStatus !== 'idle') return
        onRetryUserMessage?.(index, next)
        setIsEditing(false)
    }

    return (
        <div ref={rootRef} className="my-3 flex w-full min-w-0 justify-end overflow-hidden">
            {isEditing ? (
                <div
                    className="box-border flex w-full min-w-0 items-end gap-2 rounded-md border border-sky-400/80 bg-white px-3 py-2 shadow-[0_0_0_2px_rgba(14,165,233,0.12),0_1px_2px_rgba(15,23,42,0.06)]"
                    style={{ maxWidth: 'min(92%, calc(100% - 12px))' }}
                >
                    <Textarea
                        ref={textareaRef}
                        rows={1}
                        value={draft}
                        onChange={(e) => setDraft(e.currentTarget.value)}
                        onKeyDown={(e) => {
                            if (e.key === 'Enter' && !e.shiftKey) {
                                e.preventDefault()
                                onSubmitEdit()
                            }
                            if (e.key === 'Escape') {
                                e.preventDefault()
                                setDraft(text)
                                setIsEditing(false)
                            }
                        }}
                        disabled={agentStatus !== 'idle'}
                        className="min-h-0 resize-none border-0 bg-transparent p-0 text-xs leading-snug shadow-none focus-visible:ring-0"
                        style={{ background: 'transparent' }}
                    />
                    <Button
                        type="button"
                        variant="default"
                        size="icon"
                        className="h-7 w-7 rounded-full flex-shrink-0"
                        aria-label="Send edited message"
                        onClick={onSubmitEdit}
                        disabled={agentStatus !== 'idle' || (!draft.trim() && !hasImage)}
                    >
                        <IoArrowUp size={14} />
                    </Button>
                </div>
            ) : (
                <ClickPopover
                    widthPx={420}
                    maxHeightVh={42}
                    side="left"
                    fullWidthTrigger
                    trigger={
                        <div className="flex w-full min-w-0 justify-end overflow-hidden">
                            <Card
                                role="button"
                                tabIndex={0}
                                onClick={() => setIsEditing(true)}
                                onKeyDown={(e) => {
                                    if (e.key === 'Enter' || e.key === ' ') {
                                        e.preventDefault()
                                        setIsEditing(true)
                                    }
                                }}
                                className="box-border w-fit cursor-pointer min-w-0 border border-sky-300/80 bg-sky-50 p-3 text-xs leading-snug break-words text-slate-900 shadow-sm hover:border-sky-500/80 hover:bg-sky-100/80"
                                style={{ maxWidth: 'min(92%, calc(100% - 12px))' }}
                            >
                                <div className="flex min-w-0 items-start justify-between gap-2">
                                    <div className="min-w-0 flex-1">
                                        <div className="whitespace-pre-wrap break-words [overflow-wrap:anywhere] line-clamp-3">{text}</div>
                                        <InlineUserStatus lines={statusLines} />
                                    </div>
                                    {hasImage && <ImageAttachmentButton raw={message} agent={agent} />}
                                </div>
                            </Card>
                        </div>
                    }
                    content={
                        <div className="min-w-0 max-w-full text-left text-xs leading-snug whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
                            <div>{text}</div>
                            {fullStatusLines.length > 0 ? (
                                <div className="mt-2 border-t border-white/15 pt-2 text-[11px] opacity-90">
                                    {fullStatusLines.map((line, lineIndex) => (
                                        <div key={`${lineIndex}:${line}`}>{line}</div>
                                    ))}
                                </div>
                            ) : null}
                        </div>
                    }
                />
            )}
        </div>
    )
}

function AssistantMessageBubble(props: { message: Extract<ChatMessage, { role: 'assistant' }> }) {
    const { message } = props
    const text = normalizeChatMarkdown(message.content)
    if (!text.trim()) return null
    return (
        <div className="my-3 flex w-full justify-start">
            <div className={`w-full max-w-[92%] ${MARKDOWN_CONTENT_CLASS}`}>
                <ReactMarkdown remarkPlugins={MARKDOWN_REMARK_PLUGINS} components={MARKDOWN_COMPONENTS}>{text}</ReactMarkdown>
            </div>
        </div>
    )
}

function ChatMessages(props: {
    agent: ChatAgent
    emptyStateText?: string
    onRetryUserMessage?: (index: number, instruction: string) => void
    pendingUserMessage?: PendingUserMessage | null
    autoScroll?: boolean
    scrollContainerRef?: React.RefObject<HTMLElement | null>
}) {
    const {
        agent,
        emptyStateText,
        onRetryUserMessage,
        pendingUserMessage = null,
        autoScroll = true,
        scrollContainerRef,
    } = props

    useChatAgentSubscription(agent)

    const formatToolLabel = (label: string) => {
        const processed = String(label ?? '').replace(/_/g, ' ')
        const idx = processed.search(/[a-z]/i)
        if (idx === -1) return processed
        return processed.slice(0, idx) + processed.charAt(idx).toUpperCase() + processed.slice(idx + 1)
    }
    const status = agent.state.status
    const messages: ChatMessage[] = agent.messages ?? []
    const [visibleMessageCount, setVisibleMessageCount] = useState(CHAT_MESSAGE_PAGE_SIZE)
    const pendingScrollRestoreRef = useRef<{ scrollTop: number; scrollHeight: number } | null>(null)
    const runningTools = agent.state.runningTools
    const toolCallingApproval = agent.state.toolCallingApproval
    const toolStateText = String(agent.state.toolState?.forUser ?? '').trim()
    const toolStateTree = useMemo(
        () => (Array.isArray(agent.state.toolState?.tree) ? agent.state.toolState.tree : []),
        [agent.state.toolState?.tree]
    )
    const toolStatePath = useMemo(
        () => (Array.isArray(agent.state.toolState?.path) ? agent.state.toolState.path.map((v) => String(v ?? '').trim()).filter(Boolean) : []),
        [agent.state.toolState?.path]
    )
    const toolStateInlineText = useMemo(() => {
        if (!toolStateText) return ''
        if (toolStatePath.length === 0) return toolStateText
        return `${toolStatePath.join(' -> ')}: ${toolStateText}`
    }, [toolStatePath, toolStateText])
    const toolStateTooltipText = useMemo(() => {
        if (!toolStateText) return ''
        if (toolStatePath.length === 0) return toolStateText
        const hierarchy = toolStatePath
            .map((segment, idx) => `${'  '.repeat(idx)}- ${segment}`)
            .join('\n')
        return `${hierarchy}\n${'  '.repeat(toolStatePath.length)}> ${toolStateText}`
    }, [toolStatePath, toolStateText])
    const standaloneToolStateLabel = useMemo(() => {
        const pathLeaf = toolStatePath.length > 0 ? formatToolLabel(toolStatePath[toolStatePath.length - 1] ?? '') : ''
        return pathLeaf ? `${pathLeaf}...` : 'Working...'
    }, [toolStatePath])
    const subAgentTreeSignature = agent.getSubAgentTreeSignature()
    const isStreaming = status === 'stream'
    const streamText = agent.state.streamText
    const streamReasoningChars = Math.max(0, Math.floor(Number(agent.state.streamReasoningChars ?? 0)))
    const [showPreviousToolMessages, setShowPreviousToolMessages] = useState(false)

    const latestUserMessageIndex = useMemo(() => {
        for (let i = messages.length - 1; i >= 0; i -= 1) {
            if (messages[i]?.role === 'user') return i
        }
        return -1
    }, [messages])

    const hasPersistedPendingUserMessage = useMemo(() => {
        if (!pendingUserMessage) return false
        for (let i = messages.length - 1; i >= 0; i -= 1) {
            const message = messages[i]
            if (message?.role !== 'user') continue
            return matchesPendingUserMessage(message, pendingUserMessage)
        }
        return false
    }, [messages, pendingUserMessage])

    useEffect(() => {
        if (messages.length === 0) {
            setVisibleMessageCount(CHAT_MESSAGE_PAGE_SIZE)
            pendingScrollRestoreRef.current = null
            return
        }
        setVisibleMessageCount((current) => Math.max(CHAT_MESSAGE_PAGE_SIZE, Math.min(current, messages.length)))
    }, [messages.length])

    const visibleStartIndex = useMemo(() => Math.max(0, messages.length - visibleMessageCount), [messages.length, visibleMessageCount])
    const visibleMessages = useMemo(() => messages.slice(visibleStartIndex), [messages, visibleStartIndex])

    const toolCallIdsInMessages = useMemo(() => {
        const ids = new Set<string>()
        for (const m of messages) {
            if (m.role === 'tool' && typeof m.toolCallId === 'string' && m.toolCallId) ids.add(m.toolCallId)
        }
        return ids
    }, [messages])

    const previousTurnToolMessageCount = useMemo(() => {
        let count = 0
        for (let i = 0; i < messages.length; i += 1) {
            if (i > latestUserMessageIndex) break
            if (messages[i]?.role === 'tool') count += 1
        }
        return count
    }, [latestUserMessageIndex, messages])

    const firstVisiblePreviousToolMessageIndex = useMemo(() => {
        for (let i = visibleStartIndex; i < messages.length; i += 1) {
            if (i > latestUserMessageIndex) break
            if (messages[i]?.role === 'tool') return i
        }
        return -1
    }, [latestUserMessageIndex, messages, visibleStartIndex])

    const latestTurnToolMessageCount = useMemo(() => {
        let count = 0
        for (let i = Math.max(0, latestUserMessageIndex + 1); i < messages.length; i += 1) {
            if (messages[i]?.role === 'tool') count += 1
        }
        return count
    }, [latestUserMessageIndex, messages])

    const firstVisibleLatestTurnToolMessageIndex = useMemo(() => {
        for (let i = Math.max(visibleStartIndex, latestUserMessageIndex + 1); i < messages.length; i += 1) {
            if (messages[i]?.role === 'tool') return i
        }
        return -1
    }, [latestUserMessageIndex, messages, visibleStartIndex])

    useEffect(() => {
        setShowPreviousToolMessages(false)
    }, [latestUserMessageIndex])

    const [showLatestMessageTree, setShowLatestMessageTree] = useState(false)

    useEffect(() => {
        setShowLatestMessageTree(false)
    }, [latestUserMessageIndex, status])

    const localScrollRef = useRef<HTMLDivElement | null>(null)

    useEffect(() => {
        const pending = pendingScrollRestoreRef.current
        if (!pending) return

        const el = scrollContainerRef?.current ?? localScrollRef.current
        if (!el) return

        requestAnimationFrame(() => {
            const node = scrollContainerRef?.current ?? localScrollRef.current
            if (!node) return
            const delta = Math.max(0, node.scrollHeight - pending.scrollHeight)
            node.scrollTop = pending.scrollTop + delta
            pendingScrollRestoreRef.current = null
        })
    }, [messages.length, scrollContainerRef, visibleMessageCount])

    const visibleRunningTools = useMemo(() => {
        return (runningTools ?? []).filter((t) => !toolCallIdsInMessages.has(t.callId))
    }, [runningTools, toolCallIdsInMessages])

    const lastVisibleRunningToolId = useMemo(() => {
        if (!visibleRunningTools || visibleRunningTools.length === 0) return null
        return visibleRunningTools[visibleRunningTools.length - 1]?.callId ?? null
    }, [visibleRunningTools])

    const toolNameByCallId = useMemo(() => {
        const map = new Map<string, string>()
        for (const m of messages) {
            if (m.role !== 'assistant') continue
            const calls = m.toolCalls
            if (!Array.isArray(calls)) continue
            for (const c of calls) {
                const callId = String(c?.id ?? '').trim()
                const toolName = String(c?.function?.name ?? '').trim()
                if (callId && toolName) map.set(callId, toolName)
            }
        }
        return map
    }, [messages])

    const latestTurnMessageTree = useMemo<ToolStateTreeNode[]>(() => {
        const nodes: ToolStateTreeNode[] = []
        for (let i = Math.max(0, latestUserMessageIndex + 1); i < messages.length; i += 1) {
            const message = messages[i]
            if (message?.role !== 'tool') continue
            const callId = String(message.toolCallId ?? '').trim()
            const toolName = callId ? toolNameByCallId.get(callId) : undefined
            const label = toolName ? formatToolLabel(toolName) : 'Tool'
            const text = String(message.forUser ?? '').trim()
            const children = callId ? agent.getSubAgentTree(callId) : []
            nodes.push({
                label,
                message: text || label,
                status: getToolAIErrorText(message.forAI) ? 'failure' : 'success',
                messages: text ? [text] : undefined,
                messageCount: text ? 1 : 0,
                children: children.length > 0 ? children : undefined,
            })
        }
        return nodes
    }, [agent, latestUserMessageIndex, messages, toolNameByCallId])

    const getMessageKey = (m: ChatMessage, i: number) => {
        if (m.role === 'tool' && m.toolCallId) return `tool:${m.toolCallId}:${i}`
        if (m.role === 'user') return `user:${i}:${(m.instruction ?? '').slice(0, 48)}`
        if (m.role === 'assistant') return `assistant:${i}:${(m.content ?? '').slice(0, 48)}`
        return `${m.role}:${i}`
    }

    const [resetBusy, setResetBusy] = useState(false)
    const [tooltipMaxWidthPx, setTooltipMaxWidthPx] = useState<number | undefined>(undefined)

    useEffect(() => {
        const el = scrollContainerRef?.current
        if (!el) return

        const update = () => {
            const w = Math.floor(el.getBoundingClientRect().width)
            if (Number.isFinite(w) && w > 0) setTooltipMaxWidthPx(w)
        }

        update()

        let ro: ResizeObserver | null = null
        if (typeof ResizeObserver !== 'undefined') {
            ro = new ResizeObserver(() => update())
            ro.observe(el)
        } else {
            window.addEventListener('resize', update)
        }

        return () => {
            ro?.disconnect()
            window.removeEventListener('resize', update)
        }
    }, [scrollContainerRef])

    const scrollToBottom = () => {
        if (!autoScroll) return
        requestAnimationFrame(() => {
            const el = scrollContainerRef?.current ?? localScrollRef.current
            if (!el) return
            el.scrollTop = el.scrollHeight
        })
    }

    const signature = useMemo(() => {
        const treeSig = (() => {
            try {
                return JSON.stringify(toolStateTree)
            } catch {
                return ''
            }
        })()
        return `${messages.length}|${runningTools?.length ?? 0}|${isStreaming ? 1 : 0}|${(streamText ?? '').length}|${streamReasoningChars}|${toolStateInlineText}|${toolStateTooltipText}|${treeSig}|${subAgentTreeSignature}`
    }, [messages.length, runningTools?.length, isStreaming, streamText, streamReasoningChars, toolStateInlineText, toolStateTooltipText, toolStateTree, subAgentTreeSignature])

    const latestTurnRevisedItems = useMemo<TurnWrittenItem[]>(() => {
        const revisedItems: TurnWrittenItem[] = []
        const seen = new Set<string>()
        const writtenItems = agent.getLatestTurnWrittenItemsRecursive()
        for (let i = 0; i < writtenItems.length; i += 1) {
            const written = writtenItems[i]
            const operation = written.operation
            const name = String(written.name ?? '').trim()
            if (!name) continue
            const dedupeKey = `${operation}:${name}`
            if (seen.has(dedupeKey)) continue
            seen.add(dedupeKey)
            revisedItems.push({
                key: `${operation}:${name}:${i}`,
                operation,
                name,
            })
        }
        return revisedItems
    }, [agent, messages, subAgentTreeSignature])

    const showLatestTurnRevisions = status === 'idle'
        && (runningTools?.length ?? 0) === 0
        && latestTurnRevisedItems.length > 0
        && agent.hasVersionControl()

    const runTurnReset = useCallback(async () => {
        if (resetBusy) return
        setResetBusy(true)
        try {
            const restored = await agent.restoreLatestUserTurnSnapshot()
            if (!restored) {
                console.warn('Failed to restore latest user turn snapshot: snapshot unavailable')
            }
        } catch (err) {
            console.warn('Failed to restore latest user turn snapshot', { error: err })
        } finally {
            setResetBusy(false)
        }
    }, [agent, resetBusy])

    useEffect(() => {
        scrollToBottom()
    }, [signature])

    const loadPreviousMessages = useCallback(() => {
        const el = scrollContainerRef?.current ?? localScrollRef.current
        if (el) {
            pendingScrollRestoreRef.current = {
                scrollTop: el.scrollTop,
                scrollHeight: el.scrollHeight,
            }
        }
        setVisibleMessageCount((current) => Math.min(messages.length, current + CHAT_MESSAGE_PAGE_SIZE))
    }, [messages.length, scrollContainerRef])

    return (
        <div className="flex h-full min-w-0 flex-col gap-2 overflow-x-hidden">
            <div ref={localScrollRef} className="h-full">
                {visibleStartIndex > 0 ? (
                    <div className="mb-2 flex w-full justify-center">
                        <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="h-7 px-3 text-[10px]"
                            onClick={loadPreviousMessages}
                        >
                            Load previous {Math.min(CHAT_MESSAGE_PAGE_SIZE, visibleStartIndex)} message{Math.min(CHAT_MESSAGE_PAGE_SIZE, visibleStartIndex) === 1 ? '' : 's'}
                        </Button>
                    </div>
                ) : null}

                {messages.length === 0 && emptyStateText && (
                    <div className="flex h-full w-full items-center justify-center px-4">
                        <div className={`w-full max-w-[90%] text-muted-foreground ${MARKDOWN_CONTENT_CLASS}`}>
                            <ReactMarkdown remarkPlugins={MARKDOWN_REMARK_PLUGINS} components={MARKDOWN_COMPONENTS}>{emptyStateText}</ReactMarkdown>
                        </div>
                    </div>
                )}

                {visibleMessages.map((m, visibleIndex) => {
                    const messageIndex = visibleStartIndex + visibleIndex
                    const key = getMessageKey(m, messageIndex)
                    if (m.role === 'tool' && messageIndex <= latestUserMessageIndex) {
                        const toolName = m.toolCallId ? toolNameByCallId.get(m.toolCallId) : undefined
                        const subAgentTree = m.toolCallId ? agent.getSubAgentTree(m.toolCallId) : []

                        if (!showPreviousToolMessages) {
                            if (messageIndex !== firstVisiblePreviousToolMessageIndex) return null
                            return (
                                <div key="previous-tool-activity-toggle" className="my-2 flex w-full justify-start">
                                    <Button
                                        type="button"
                                        variant="ghost"
                                        size="sm"
                                        className="h-7 px-2 text-[10px] text-muted-foreground"
                                        aria-expanded={false}
                                        onClick={() => setShowPreviousToolMessages(true)}
                                    >
                                        <span className="mr-1 inline-flex"><IoChevronForward size={12} aria-hidden /></span>
                                        Show previous tool activity ({previousTurnToolMessageCount})
                                    </Button>
                                </div>
                            )
                        }

                        return (
                            <React.Fragment key={key}>
                                {messageIndex === firstVisiblePreviousToolMessageIndex ? (
                                    <div className="my-2 flex w-full justify-start">
                                        <Button
                                            type="button"
                                            variant="ghost"
                                            size="sm"
                                            className="h-7 px-2 text-[10px] text-muted-foreground"
                                            aria-expanded={true}
                                            onClick={() => setShowPreviousToolMessages(false)}
                                        >
                                            <span className="mr-1 inline-flex"><IoChevronDown size={12} aria-hidden /></span>
                                            Hide previous tool activity ({previousTurnToolMessageCount})
                                        </Button>
                                    </div>
                                ) : null}
                                <ChatToolBubble
                                    tool={m}
                                    toolName={toolName ? formatToolLabel(toolName) : undefined}
                                    agent={agent}
                                    tooltipMaxWidthPx={tooltipMaxWidthPx}
                                    subAgentTree={subAgentTree}
                                />
                            </React.Fragment>
                        )
                    }
                    if (m.role === 'user') {
                        return (
                            <UserMessageBubble
                                key={key}
                                message={m}
                                index={messageIndex}
                                agent={agent}
                                agentStatus={status}
                                onRetryUserMessage={onRetryUserMessage}
                            />
                        )
                    }
                    if (m.role === 'assistant') {
                        return <AssistantMessageBubble key={key} message={m} />
                    }
                    if (status === 'idle' && latestTurnToolMessageCount > 0) {
                        if (messageIndex !== firstVisibleLatestTurnToolMessageIndex) return null
                        return (
                            <div key="latest-message-tree-toggle" className="my-2 flex w-full min-w-0 justify-start">
                                <div className="w-full max-w-[98%] min-w-0">
                                    <Button
                                        type="button"
                                        variant="ghost"
                                        size="sm"
                                        className="h-7 px-2 text-[10px] text-muted-foreground"
                                        aria-expanded={showLatestMessageTree}
                                        onClick={() => setShowLatestMessageTree((current) => !current)}
                                    >
                                        <span className="mr-1 inline-flex">{showLatestMessageTree ? <IoChevronDown size={12} aria-hidden /> : <IoChevronForward size={12} aria-hidden />}</span>
                                        {showLatestMessageTree ? 'Hide' : 'Show'} message tree ({latestTurnToolMessageCount})
                                    </Button>
                                    {showLatestMessageTree ? (
                                        <ToolStateTreeView nodes={latestTurnMessageTree} className="mt-1 min-w-0 max-w-full" variant="flat" />
                                    ) : null}
                                </div>
                            </div>
                        )
                    }
                    const toolName = m.toolCallId ? toolNameByCallId.get(m.toolCallId) : undefined
                    const subAgentTree = m.toolCallId ? agent.getSubAgentTree(m.toolCallId) : []
                    return (
                        <ChatToolBubble
                            key={key}
                            tool={m}
                            toolName={toolName ? formatToolLabel(toolName) : undefined}
                            agent={agent}
                            tooltipMaxWidthPx={tooltipMaxWidthPx}
                            subAgentTree={subAgentTree}
                        />
                    )
                })}

                {pendingUserMessage && !hasPersistedPendingUserMessage ? <PendingUserMessageBubble message={pendingUserMessage} agent={agent} /> : null}

                {visibleRunningTools.map((tl: RunningTool) => {
                    const toolLabel = `${formatToolLabel(tl.toolName)}...`
                    const showToolState = (!!toolStateInlineText || toolStateTree.length > 0) && tl.callId === lastVisibleRunningToolId
                    const subAgentTree = agent.getSubAgentTree(tl.callId)
                    return (
                        <RunningToolBubble
                            key={tl.callId}
                            toolLabel={toolLabel}
                            showToolState={showToolState}
                            toolStateInlineText={toolStateInlineText}
                            toolStateTooltipText={toolStateTooltipText}
                            toolStateTree={toolStateTree}
                            subAgentTree={subAgentTree}
                        />
                    )
                })}

                {(visibleRunningTools.length === 0 && (!!toolStateInlineText || toolStateTree.length > 0)) && (
                    <RunningToolBubble
                        key="standalone-tool-state"
                        toolLabel={standaloneToolStateLabel}
                        showToolState={true}
                        toolStateInlineText={toolStateInlineText}
                        toolStateTooltipText={toolStateTooltipText}
                        toolStateTree={toolStateTree}
                        subAgentTree={[]}
                    />
                )}

                {!!toolCallingApproval && (
                    <div className="my-2">
                        <Card className="w-full max-w-[98%] p-2 shadow-sm">
                            <div className="text-xs leading-snug">
                                Tool calls reached {toolCallingApproval.currentStepLimit}. Continue up to {toolCallingApproval.nextStepLimit}?
                            </div>
                            <div className="mt-2 flex items-center gap-2">
                                <Button type="button" size="sm" onClick={() => agent.allowMoreToolCalling()}>
                                    Allow
                                </Button>
                                <Button type="button" variant="outline" size="sm" onClick={() => agent.declineMoreToolCalling()}>
                                    Decline
                                </Button>
                            </div>
                        </Card>
                    </div>
                )}

                {status !== 'idle' && !isStreaming && (runningTools?.length ?? 0) === 0 && !toolCallingApproval && !toolStateInlineText && toolStateTree.length === 0 && (
                    <div className="flex items-center justify-center gap-1.5 p-1.5">
                        <style>{TEXT_FLOW_KEYFRAMES}</style>
                        <span className="inline-block h-1.5 w-1.5 rounded-full bg-sky-500" aria-hidden />
                        <span className="text-xs font-medium text-transparent bg-clip-text" style={getTextFlowStyle('Loading...')}>Loading...</span>
                    </div>
                )}

                {!!isStreaming && streamReasoningChars > 0 && (
                    <div className="my-3 flex w-full justify-start">
                        <div className="w-fit max-w-[92%] py-1 pl-1 pr-1 text-xs text-muted-foreground">
                            Thinking...({streamReasoningChars})
                        </div>
                    </div>
                )}

                {!!isStreaming && !!streamText && (
                    <div className="my-3 flex w-full justify-start">
                        <div className={`w-full max-w-[92%] ${MARKDOWN_CONTENT_CLASS}`}>
                            <ReactMarkdown remarkPlugins={MARKDOWN_REMARK_PLUGINS} components={MARKDOWN_COMPONENTS}>{normalizeChatMarkdown(streamText)}</ReactMarkdown>
                            <span className="inline-block ml-0.5 opacity-70">|</span>
                        </div>
                    </div>
                )}

                {showLatestTurnRevisions ? (
                    <RevisedItemsList
                        items={latestTurnRevisedItems}
                        onReset={() => void runTurnReset()}
                        canReset={agent.canRestoreLatestUserTurnSnapshot()}
                        busy={resetBusy}
                    />
                ) : null}
            </div>
        </div>
    )
}

export const NOOP_SCROLL_TO_BOTTOM = () => {}

export function ChatMessagesPane(props: {
    agent: ChatAgent
    emptyStateText?: string
    onRetryUserMessage?: (index: number, instruction: string) => void
    pendingUserMessage?: PendingUserMessage | null
    scrollToBottomRef?: React.MutableRefObject<(behavior?: ScrollBehavior) => void>
}) {
    const { agent, emptyStateText, onRetryUserMessage, pendingUserMessage, scrollToBottomRef } = props
    const messagesScrollRef = useRef<HTMLDivElement | null>(null)
    const [isAtBottom, setIsAtBottom] = useState(true)

    const computeIsAtBottom = useCallback((el: HTMLElement) => {
        const thresholdPx = 24
        const distance = el.scrollHeight - (el.scrollTop + el.clientHeight)
        return distance <= thresholdPx
    }, [])

    const scrollToBottom = useCallback((behavior: ScrollBehavior = 'auto') => {
        setIsAtBottom(true)
        const el = messagesScrollRef.current
        if (!el) return
        requestAnimationFrame(() => {
            const node = messagesScrollRef.current
            if (!node) return
            node.scrollTo({ top: node.scrollHeight, behavior })
        })
    }, [])

    useEffect(() => {
        if (!scrollToBottomRef) return
        scrollToBottomRef.current = scrollToBottom
        return () => {
            scrollToBottomRef.current = NOOP_SCROLL_TO_BOTTOM
        }
    }, [scrollToBottom, scrollToBottomRef])

    useEffect(() => {
        const el = messagesScrollRef.current
        if (!el) return

        const onScroll = () => {
            setIsAtBottom(computeIsAtBottom(el))
        }

        onScroll()

        el.addEventListener('scroll', onScroll, { passive: true })
        return () => el.removeEventListener('scroll', onScroll)
    }, [computeIsAtBottom])

    return (
        <div className="relative flex-1 min-h-0 min-w-0 overflow-hidden" style={{ position: 'relative', flex: 1, minHeight: 0, minWidth: 0, overflow: 'hidden' }}>
            <ScrollArea
                className="h-full min-w-0 rounded border"
                viewportRef={messagesScrollRef}
                viewportClassName="min-w-0 overflow-x-hidden"
                viewportProps={{
                    style: {
                        height: '100%',
                        minWidth: 0,
                        overflowX: 'hidden',
                        boxSizing: 'border-box',
                        padding: 8,
                    },
                }}
                style={{
                    height: '100%',
                    minWidth: 0,
                    border: '1px solid var(--border, #d4d4d8)',
                    borderRadius: 8,
                    background: 'linear-gradient(180deg, #f4f5f7 0%, #eef1f4 100%)',
                }}
            >
                <div className="min-w-0 max-w-full overflow-hidden pr-4">
                    <ChatMessages
                        agent={agent}
                        emptyStateText={emptyStateText}
                        onRetryUserMessage={onRetryUserMessage}
                        pendingUserMessage={pendingUserMessage}
                        scrollContainerRef={messagesScrollRef}
                        autoScroll={isAtBottom}
                    />
                </div>
            </ScrollArea>
        </div>
    )
}
