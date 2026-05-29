import { addUsageStatsEntry } from '../usageStatsStore'
import type { ChatAgent } from '../chatAgent'
import type { ChatStatus } from '../chatTypes'
import {
    CHAT_DRAFT_STORAGE_PREFIX,
    type PendingUserMessage,
    fileToDataUrl,
    formatTotalCost,
    getComposerChatAgentSnapshotSignature,
    hasAnyStats,
    HoverTooltip,
    isAbortLikeError,
    readStoredChatDraft,
    sanitizeStats,
    useAutoResizeTextarea,
    useChatAgentSubscription,
    useResolvedImageDataUrlMap,
    writeStoredChatDraft,
} from './chatboxShared'
import { Button } from '../ui/button'
import { Card } from '../ui/card'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../ui/dropdown-menu'
import { Textarea } from '../ui/textarea'
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { IoAdd, IoArrowUp, IoClose, IoImageOutline, IoInformationCircleOutline, IoListOutline, IoStop, IoTrashOutline } from 'react-icons/io5'

export type ChatComposerMenuItem = {
    key: string
    label: string
    onSelect: () => void
    disabled?: boolean
    icon?: React.ReactNode
}

function ChatComposerForm(props: {
    value: string
    pendingImages?: string[]
    onChange: (v: string) => void
    onSend: () => void
    onPickImages?: (files: File[]) => Promise<void> | void
    onStop?: () => void
    onNew?: () => void
    menuItems?: ChatComposerMenuItem[]
    agentStatus?: string
    stats?: { inputTokens: number; outputTokens: number; cached_tokens?: number; totalCost: number }
    planSteps?: Array<{ title: string; description: string; completed?: boolean }>
    currentPlanStep?: number
    disabled?: boolean
    placeholder?: string
    rows?: number
    autoFocus?: boolean
}) {
    const {
        value,
        pendingImages = [],
        onChange,
        onSend,
        onPickImages,
        onStop,
        onNew,
        menuItems = [],
        agentStatus = 'idle',
        stats,
        planSteps,
        currentPlanStep,
        disabled = false,
        placeholder = 'Enter a message...',
        rows = 1,
        autoFocus = false,
    } = props

    const textareaRef = useRef<HTMLTextAreaElement | null>(null)
    const fileInputRef = useRef<HTMLInputElement | null>(null)
    const [isDragOver, setIsDragOver] = useState(false)

    useEffect(() => {
        if (!autoFocus) return
        if (agentStatus !== 'idle') return
        textareaRef.current?.focus()
    }, [autoFocus, agentStatus])

    useAutoResizeTextarea(textareaRef, value, {
        minRows: Math.max(1, rows),
        maxRows: 10,
    })

    const hasPendingImages = (pendingImages?.length ?? 0) > 0
    const sendDisabled = disabled || agentStatus !== 'idle' || (!value.trim() && !hasPendingImages)
    const stopDisabled = disabled || agentStatus === 'idle' || !onStop
    const newDisabled = disabled || agentStatus !== 'idle' || !onNew
    const imagePickDisabled = disabled || agentStatus !== 'idle' || !onPickImages

    const steps = (planSteps ?? []).filter((s) => s && (s.title || s.description))
    const hasSteps = steps.length > 0

    const resolvedCurrentStepIndex = useMemo(() => {
        if (!hasSteps) return -1
        if (typeof currentPlanStep === 'number' && Number.isFinite(currentPlanStep)) {
            const idx = Math.floor(currentPlanStep)
            if (idx >= 0 && idx < steps.length) return idx
        }

        const firstIncomplete = steps.findIndex((s) => !s.completed)
        if (firstIncomplete >= 0) return firstIncomplete
        return Math.max(0, steps.length - 1)
    }, [currentPlanStep, hasSteps, steps])

    const currentStepTitle = hasSteps
        ? (steps[resolvedCurrentStepIndex]?.title || steps[0]?.title || 'Working')
        : ''
    const stepBarProgressPct = hasSteps
        ? Math.max(0, Math.min(100, ((resolvedCurrentStepIndex + 1) / Math.max(1, steps.length)) * 100))
        : 0

    const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
        if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault()
            if (!sendDisabled) onSend()
        }
    }

    const onRightClick = () => {
        if (agentStatus !== 'idle') {
            if (!stopDisabled) onStop?.()
            return
        }
        if (!sendDisabled) onSend()
    }

    const pickFiles = (files: File[]) => {
        if (!onPickImages || files.length === 0) return
        void onPickImages(files)
    }

    const onPaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
        if (imagePickDisabled) return
        const items = Array.from(e.clipboardData?.items ?? [])
        const files = items
            .filter((item) => item.kind === 'file' && String(item.type ?? '').startsWith('image/'))
            .map((item) => item.getAsFile())
            .filter((file): file is File => Boolean(file))
        if (files.length === 0) return
        e.preventDefault()
        pickFiles(files)
    }

    const onDragOver = (e: React.DragEvent<HTMLTextAreaElement>) => {
        if (imagePickDisabled) return
        const hasImageFile = Array.from(e.dataTransfer?.items ?? []).some((item) => item.kind === 'file' && String(item.type ?? '').startsWith('image/'))
        if (!hasImageFile) return
        e.preventDefault()
        e.dataTransfer.dropEffect = 'copy'
        setIsDragOver(true)
    }

    const onDragLeave = () => {
        if (!isDragOver) return
        setIsDragOver(false)
    }

    const onDrop = (e: React.DragEvent<HTMLTextAreaElement>) => {
        if (imagePickDisabled) return
        const files = Array.from(e.dataTransfer?.files ?? []).filter((file) => String(file?.type ?? '').startsWith('image/'))
        if (files.length === 0) return
        e.preventDefault()
        setIsDragOver(false)
        pickFiles(files)
    }

    return (
        <div className="relative w-full rounded-md border border-slate-300/80 bg-white shadow-[0_1px_2px_rgba(15,23,42,0.04)]">
            {hasSteps ? (
                <div className="absolute top-2 inset-x-0 z-10 px-2">
                    <HoverTooltip
                        widthPx={420}
                        maxHeightVh={26}
                        side="top"
                        sideOffset={6}
                        fullWidthTrigger
                        trigger={
                            <div className="stepBar relative h-6 w-full cursor-default rounded-full border border-sky-300/70 bg-sky-50 overflow-hidden px-3 flex items-center gap-2 text-sky-950 shadow-sm" aria-label={`Current step: ${currentStepTitle}`}>
                                <div className="absolute inset-y-0 left-0 bg-sky-200/75" style={{ width: `${stepBarProgressPct}%` }} />
                                <span className="relative z-10 flex-shrink-0 text-sky-700"><IoListOutline size={14} aria-hidden /></span>
                                <div className="relative z-10 flex items-center w-full min-w-0 justify-between gap-2">
                                    <div className="text-[10px] leading-none whitespace-nowrap overflow-hidden text-ellipsis min-w-0 flex-1">{currentStepTitle}</div>
                                    <div className="text-[10px] leading-none whitespace-nowrap text-sky-700 flex-shrink-0">{resolvedCurrentStepIndex + 1}/{steps.length}</div>
                                </div>
                            </div>
                        }
                        content={
                            <div className="text-left text-xs leading-snug whitespace-pre-wrap">
                                <div className="font-medium">Plan</div>
                                {steps.map((s, i) => {
                                    const isCurrent = i === resolvedCurrentStepIndex
                                    const completed = !!s.completed
                                    const prefix = completed ? 'x' : isCurrent ? '>' : '-'
                                    return (
                                        <div key={`${i}:${s.title}`} className={['flex items-start gap-1.5', isCurrent ? 'opacity-100' : 'opacity-80'].join(' ')}>
                                            <span
                                                className={[
                                                    'mt-[1px] inline-flex h-3 w-3 flex-shrink-0 items-center justify-center rounded-full border text-[9px] leading-none',
                                                    completed ? 'border-primary/60 text-primary' : isCurrent ? 'border-primary/50 text-primary' : 'border-muted-foreground/50 text-muted-foreground',
                                                ].join(' ')}
                                                aria-hidden
                                            >
                                                {prefix}
                                            </span>
                                            <span className="min-w-0">{i + 1}. {s.title}</span>
                                        </div>
                                    )
                                })}
                            </div>
                        }
                    />
                </div>
            ) : null}

            <Textarea
                ref={textareaRef}
                rows={Math.max(1, rows)}
                value={value}
                placeholder={placeholder}
                onChange={(e) => onChange(e.currentTarget.value)}
                onKeyDown={onKeyDown}
                onPaste={onPaste}
                onDragOver={onDragOver}
                onDragLeave={onDragLeave}
                onDrop={onDrop}
                disabled={disabled || agentStatus !== 'idle'}
                aria-label={placeholder}
                className={[
                    'min-h-0 resize-none border-0 bg-transparent text-xs leading-snug shadow-none focus-visible:ring-0 placeholder:text-slate-400',
                    isDragOver ? 'border-primary/70 bg-primary/5' : '',
                ].filter(Boolean).join(' ')}
                style={{
                    minHeight: hasSteps ? 72 : Math.max(44, Math.min(72, 18 * Math.max(1, rows) + 12)),
                    padding: hasSteps ? '42px 12px 8px' : '8px 12px',
                    border: 0,
                    background: 'transparent',
                    resize: 'none',
                }}
            />

            <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                multiple
                className="hidden"
                onChange={(e) => {
                    const files = Array.from(e.currentTarget.files ?? [])
                    e.currentTarget.value = ''
                    if (!onPickImages || files.length === 0) return
                    void onPickImages(files)
                }}
            />

            <div className="flex items-center gap-2 px-2 pb-2">
                <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                        <Button
                            type="button"
                            disabled={newDisabled && imagePickDisabled}
                            aria-label="More actions"
                            variant="outline"
                            size="icon"
                            className="h-7 w-7 rounded-full"
                        >
                            <IoAdd size={14} />
                        </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="start" side="top" className="min-w-[10.5rem]">
                        <DropdownMenuItem
                            onSelect={() => fileInputRef.current?.click()}
                            disabled={imagePickDisabled}
                            className="text-xs data-[disabled]:pointer-events-none data-[disabled]:opacity-50"
                        >
                            <IoImageOutline size={14} aria-hidden="true" />
                            <span>Add image</span>
                        </DropdownMenuItem>
                        <DropdownMenuItem
                            onSelect={() => onNew?.()}
                            disabled={newDisabled}
                            className="text-xs data-[disabled]:pointer-events-none data-[disabled]:opacity-50"
                        >
                            <IoTrashOutline size={14} aria-hidden="true" />
                            <span>Clear messages</span>
                        </DropdownMenuItem>
                        {menuItems.map((item) => (
                            <DropdownMenuItem
                                key={item.key}
                                onSelect={() => item.onSelect()}
                                disabled={item.disabled}
                                className="text-xs data-[disabled]:pointer-events-none data-[disabled]:opacity-50"
                            >
                                {item.icon ?? <span className="w-[14px]" aria-hidden="true" />}
                                <span>{item.label}</span>
                            </DropdownMenuItem>
                        ))}
                    </DropdownMenuContent>
                </DropdownMenu>

                <div className="flex min-w-0 flex-1 items-center justify-end px-1">
                    {hasAnyStats(stats) ? (
                        <HoverTooltip
                            widthPx={260}
                            maxHeightVh={26}
                            side="top"
                            trigger={
                                <div className="flex min-w-0 items-center justify-center text-muted-foreground">
                                    <Button type="button" variant="ghost" size="icon" className="h-7 w-7 rounded-full border border-slate-300/80 bg-white/80 shadow-sm" aria-label="Message stats">
                                        <IoInformationCircleOutline />
                                    </Button>
                                </div>
                            }
                            content={
                                <div className="text-left text-xs leading-snug whitespace-pre-wrap">
                                    <div className="font-medium">Message stats</div>
                                    <div className="opacity-80">Input tokens: {stats?.inputTokens ?? 0}</div>
                                    <div className="opacity-80">Output tokens: {stats?.outputTokens ?? 0}</div>
                                    <div className="opacity-80">Cached tokens: {stats?.cached_tokens ?? 0}</div>
                                    <div className="opacity-80">Total cost: ${formatTotalCost(stats?.totalCost)}</div>
                                </div>
                            }
                        />
                    ) : null}
                </div>

                <Button
                    type="button"
                    onClick={onRightClick}
                    disabled={agentStatus !== 'idle' ? stopDisabled : sendDisabled}
                    aria-label={agentStatus !== 'idle' ? 'Stop' : 'Send'}
                    variant={agentStatus !== 'idle' ? 'destructive' : 'default'}
                    size="icon"
                    className="h-7 w-7 rounded-full shadow-sm"
                >
                    {agentStatus !== 'idle' ? <IoStop size={14} /> : <IoArrowUp size={14} />}
                </Button>
            </div>
        </div>
    )
}

export function ChatComposer(props: {
    status: ChatStatus
    auth?: () => boolean
    agent: ChatAgent
    error?: string | null
    onErrorChange?: (error: string | null) => void
    onBeforeSend?: () => void
    onPendingUserMessageChange?: (message: PendingUserMessage | null) => void
    placeholder?: string
    rows?: number
    autoFocus?: boolean
    menuItems?: ChatComposerMenuItem[]
}) {
    const {
        status,
        auth,
        agent,
        error = null,
        onErrorChange,
        onBeforeSend,
        onPendingUserMessageChange,
        placeholder,
        rows,
        autoFocus,
        menuItems,
    } = props

    const draftStorageKey = useMemo(() => `${CHAT_DRAFT_STORAGE_PREFIX}${agent.backend.namespace}`, [agent.backend.namespace])
    const [input, setInput] = useState(() => readStoredChatDraft(draftStorageKey))
    const [pendingImages, setPendingImages] = useState<string[]>([])
    const skipNextDraftPersistRef = useRef(false)
    const usageRunRef = useRef<{ started: boolean; messageCount: number }>({ started: false, messageCount: agent.messages?.length ?? 0 })
    const lastPersistedUsageKeyRef = useRef('')

    useEffect(() => {
        skipNextDraftPersistRef.current = true
        setInput(readStoredChatDraft(draftStorageKey))
    }, [draftStorageKey])

    useEffect(() => {
        if (skipNextDraftPersistRef.current) {
            skipNextDraftPersistRef.current = false
            return
        }
        writeStoredChatDraft(draftStorageKey, input)
    }, [draftStorageKey, input])

    useChatAgentSubscription(agent, getComposerChatAgentSnapshotSignature)

    const effectiveStats = sanitizeStats(agent.getLatestTurnStats())
    const latestTurnExecutionTimeMs = typeof agent.getLatestTurnExecutionTimeMs === 'function' ? agent.getLatestTurnExecutionTimeMs() : 0
    const agentStatus = agent.state.status
    const planSteps = agent.state.planSteps
    const currentPlanStep = agent.state.currentPlanStep
    const usageNamespace = useMemo(() => String(agent.backend.namespace ?? '').trim() || 'default', [agent.backend.namespace])
    const { urlsBySource: pendingImageUrlsBySource, loading: pendingImagesLoading } = useResolvedImageDataUrlMap(agent, pendingImages)

    useEffect(() => {
        lastPersistedUsageKeyRef.current = ''
        usageRunRef.current = { started: false, messageCount: agent.messages?.length ?? 0 }
    }, [agent])

    useEffect(() => {
        const messageCount = agent.messages?.length ?? 0
        const latestRun = usageRunRef.current
        if (agentStatus !== 'idle') {
            usageRunRef.current = { started: true, messageCount }
            return
        }
        if (!latestRun.started) {
            usageRunRef.current = { started: false, messageCount }
            return
        }
        usageRunRef.current = { started: false, messageCount }
        if (!hasAnyStats(effectiveStats)) return
        const persistKey = [
            usageNamespace,
            messageCount,
            effectiveStats.inputTokens,
            effectiveStats.outputTokens,
            effectiveStats.cached_tokens,
            effectiveStats.totalCost,
            latestTurnExecutionTimeMs,
        ].join('|')
        if (persistKey === lastPersistedUsageKeyRef.current) return
        lastPersistedUsageKeyRef.current = persistKey
        void addUsageStatsEntry({
            namespace: usageNamespace,
            stats: effectiveStats,
            messageCount,
            executionTimeMs: latestTurnExecutionTimeMs,
            metadata: typeof agent.getUsageMetadata === 'function' ? agent.getUsageMetadata() : undefined,
        }).catch(() => undefined)
    }, [agent.messages?.length, agentStatus, effectiveStats, latestTurnExecutionTimeMs, usageNamespace])

    const canSend = useCallback(() => {
        if (!auth) return true
        return !!auth()
    }, [auth])

    const setComposerError = useCallback((nextError: string | null) => {
        onErrorChange?.(nextError)
    }, [onErrorChange])

    const doSend = useCallback(async () => {
        const text = input.trim()
        const images = pendingImages.slice()
        if (!text && images.length === 0) return
        if (!canSend()) return

        onBeforeSend?.()
        onPendingUserMessageChange?.({
            instruction: text,
            status,
            images: images.length > 0 ? images : undefined,
        })

        const nextInput = input
        setInput('')
        setPendingImages([])

        setComposerError(null)
        try {
            await agent.sendUserMessage(text, {
                status,
                images: images.length > 0 ? images : undefined,
            })
        } catch (e: any) {
            if (isAbortLikeError(e)) {
                onPendingUserMessageChange?.(null)
                setComposerError(null)
                return
            }
            const msg = e instanceof Error ? e.message : String(e?.message ?? e)
            setInput(nextInput)
            setPendingImages(images)
            onPendingUserMessageChange?.(null)
            setComposerError(msg || 'Failed to send message')
        }
    }, [agent, canSend, input, onBeforeSend, onPendingUserMessageChange, pendingImages, setComposerError, status])

    const doPickImages = useCallback(async (files: File[]) => {
        if (!canSend()) return
        const imageFiles = files.filter((f) => String(f?.type ?? '').startsWith('image/'))
        if (imageFiles.length === 0) {
            setComposerError('Please select image files')
            return
        }

        setComposerError(null)
        try {
            const storedNames = await Promise.all(
                imageFiles.map(async (file) => {
                    const dataUrl = await fileToDataUrl(file)
                    const stored = await agent.backend.saveAsset({
                        name: file.name || 'upload_image',
                        url: dataUrl,
                        cacheUploadUrl: true,
                    })
                    return stored.name
                })
            )
            const clean = storedNames.map((name) => String(name ?? '').trim()).filter(Boolean)
            if (clean.length === 0) return
            setPendingImages((prev) => {
                const seen = new Set(prev)
                for (const name of clean) seen.add(name)
                return [...seen]
            })
        } catch (e: any) {
            const msg = e instanceof Error ? e.message : String(e?.message ?? e)
            setComposerError(msg || 'Failed to attach images')
        }
    }, [agent.backend, canSend, setComposerError])

    const doStop = useCallback(() => {
        setComposerError(null)
        onPendingUserMessageChange?.(null)
        agent.stop()
    }, [agent, onPendingUserMessageChange, setComposerError])

    const doNew = useCallback(() => {
        setComposerError(null)
        setInput('')
        setPendingImages([])
        onPendingUserMessageChange?.(null)
        agent.clear()
    }, [agent, onPendingUserMessageChange, setComposerError])

    const removePendingImage = useCallback((source: string) => {
        const key = String(source ?? '').trim()
        if (!key) return
        setPendingImages((prev) => prev.filter((item) => String(item ?? '').trim() !== key))
    }, [])

    return (
        <>
            {error ? <div className="mt-2 text-destructive whitespace-pre-wrap break-words [overflow-wrap:anywhere]">{error}</div> : null}

            {pendingImages.length > 0 ? (
                <div className="-mt-2 mb-1 flex flex-wrap gap-1">
                    {pendingImages.map((source, i) => {
                        const key = String(source ?? '').trim()
                        if (!key) return null
                        const resolvedUrl = pendingImageUrlsBySource[key]
                        return (
                            <HoverTooltip
                                key={`pending-image:${key}:${i}`}
                                widthPx={360}
                                maxHeightVh={48}
                                side="top"
                                trigger={
                                    <Card className="px-1 py-1 text-xs opacity-90 w-fit">
                                        <div className="flex items-center gap-1">
                                            <Button
                                                type="button"
                                                variant="ghost"
                                                size="icon"
                                                className="h-5 w-5"
                                                aria-label="Remove image"
                                                onClick={(e) => {
                                                    e.preventDefault()
                                                    e.stopPropagation()
                                                    removePendingImage(key)
                                                }}
                                                disabled={agentStatus !== 'idle'}
                                            >
                                                <IoClose size={12} aria-hidden />
                                            </Button>

                                            {resolvedUrl ? (
                                                <img src={resolvedUrl} alt="pending attachment" style={{ width: 20, height: 20, objectFit: 'cover', borderRadius: 4 }} />
                                            ) : (
                                                <div className="h-5 min-w-5 px-1 inline-flex items-center justify-center text-[10px] opacity-70">
                                                    {pendingImagesLoading ? '...' : 'img'}
                                                </div>
                                            )}
                                        </div>
                                    </Card>
                                }
                                content={
                                    <div style={{ textAlign: 'left' }}>
                                        {resolvedUrl ? (
                                            <img src={resolvedUrl} alt="pending attachment preview" style={{ maxWidth: '100%', maxHeight: '38vh', height: 'auto', objectFit: 'contain', borderRadius: 6 }} />
                                        ) : (
                                            <div className="text-xs opacity-70">{pendingImagesLoading ? 'Loading...' : 'Image unavailable'}</div>
                                        )}
                                    </div>
                                }
                            />
                        )
                    })}
                </div>
            ) : null}

            <ChatComposerForm
                value={input}
                pendingImages={pendingImages}
                onChange={setInput}
                onSend={doSend}
                onPickImages={doPickImages}
                onStop={doStop}
                onNew={doNew}
                menuItems={menuItems}
                agentStatus={agentStatus}
                stats={effectiveStats}
                planSteps={planSteps}
                currentPlanStep={currentPlanStep}
                placeholder={placeholder}
                rows={rows}
                autoFocus={autoFocus}
            />
        </>
    )
}
