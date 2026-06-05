import type { ChatAgent } from './chatAgent.js'
import type { ChatStatus } from './chatTypes.js'
import { ChatComposer, type ChatComposerMenuItem } from './components/chatboxComposer.js'
import { ChatMessagesPane, NOOP_SCROLL_TO_BOTTOM } from './components/chatboxMessages.js'
import {
    type PendingUserMessage,
    formatChatCompletionNotificationBody,
    formatChatCompletionNotificationTitle,
    getImagesFromRaw,
    isAbortLikeError,
    matchesPendingUserMessage,
    useChatAgentSubscription,
} from './components/chatboxShared.js'
import { notifyWhenHidden, primeHiddenTabNotifications } from './utils/browserNotifications.js'
import React, { useCallback, useEffect, useRef, useState } from 'react'

export type ChatboxMenuItem = ChatComposerMenuItem

export function Chatbox(props: {
    status: ChatStatus
    auth?: () => boolean
    agent: ChatAgent
    defaultMessage?: string
    placeholder?: string
    rows?: number
    autoFocus?: boolean
    className?: string
    menuItems?: ChatboxMenuItem[]
}) {
    const { status, auth, agent, defaultMessage, placeholder, rows, autoFocus, className, menuItems } = props

    const [error, setError] = useState<string | null>(null)
    const [pendingUserMessage, setPendingUserMessage] = useState<PendingUserMessage | null>(null)
    const scrollToBottomRef = useRef<(behavior?: ScrollBehavior) => void>(NOOP_SCROLL_TO_BOTTOM)
    const latestRunRef = useRef<{ started: boolean; messageCount: number }>({ started: false, messageCount: agent.messages?.length ?? 0 })

    const canSend = useCallback(() => {
        if (!auth) return true
        return !!auth()
    }, [auth])

    const doRetryUserAt = useCallback(async (userIndex: number, instruction: string) => {
        const nextInstruction = instruction.trim()
        const target = (agent.messages ?? [])[userIndex]
        if (!target || target.role !== 'user') return
        const retryImages = getImagesFromRaw(target)
        if (!nextInstruction && retryImages.length === 0) return
        if (!canSend()) return

        setError(null)
        try {
            await agent.retryUserAt(userIndex, nextInstruction, {
                images: retryImages.length > 0 ? retryImages : undefined,
                status,
            })
        } catch (e: any) {
            if (isAbortLikeError(e)) return
            const msg = e instanceof Error ? e.message : String(e?.message ?? e)
            setError(msg || 'Failed to retry')
        }
    }, [agent, canSend, status])

    const rootClassName = ['flex flex-col h-full min-h-0 text-xs', className].filter(Boolean).join(' ')
    const handleBeforeSend = useCallback(() => {
        void primeHiddenTabNotifications()
        scrollToBottomRef.current('auto')
    }, [])

    useChatAgentSubscription(agent)

    useEffect(() => {
        if (!pendingUserMessage) return
        const messages = agent.messages ?? []
        for (let index = messages.length - 1; index >= 0; index -= 1) {
            const message = messages[index]
            if (message?.role !== 'user') continue
            if (matchesPendingUserMessage(message, pendingUserMessage)) {
                setPendingUserMessage(null)
                return
            }
            break
        }
        if (agent.state.status === 'idle') {
            setPendingUserMessage(null)
        }
    }, [agent, agent.messages, agent.state.status, pendingUserMessage])

    useEffect(() => {
        const messageCount = agent.messages?.length ?? 0
        const agentStatus = agent.state.status
        const latestRun = latestRunRef.current
        if (agentStatus !== 'idle') {
            latestRunRef.current = { started: true, messageCount }
            return
        }
        if (!latestRun.started) {
            latestRunRef.current = { started: false, messageCount }
            return
        }
        latestRunRef.current = { started: false, messageCount }
        if (messageCount <= latestRun.messageCount) return
        notifyWhenHidden({
            title: formatChatCompletionNotificationTitle(agent),
            body: formatChatCompletionNotificationBody(agent),
            tag: `chatbox:${String(agent.backend.namespace ?? '').trim() || 'default'}`,
        })
    }, [agent, agent.messages, agent.state.status])

    return (
        <div
            className={rootClassName}
            data-cogcore-chatbox="true"
            style={{
                display: 'flex',
                flexDirection: 'column',
                minHeight: 0,
                height: '100%',
                fontSize: 12,
                background: 'var(--chatbox-surface, #eef1f4)',
            }}
        >
            <ChatMessagesPane
                agent={agent}
                emptyStateText={defaultMessage}
                onRetryUserMessage={doRetryUserAt}
                pendingUserMessage={pendingUserMessage}
                scrollToBottomRef={scrollToBottomRef}
            />

            <div
                className="mt-3 sticky bottom-0 bg-background pt-3"
                style={{
                    marginTop: 12,
                    position: 'sticky',
                    bottom: 0,
                    paddingTop: 12,
                    background: 'var(--chatbox-surface, #eef1f4)',
                }}
            >
                <ChatComposer
                    status={status}
                    auth={auth}
                    agent={agent}
                    error={error}
                    onErrorChange={setError}
                    onBeforeSend={handleBeforeSend}
                    onPendingUserMessageChange={setPendingUserMessage}
                    placeholder={placeholder}
                    rows={rows}
                    autoFocus={autoFocus}
                    menuItems={menuItems}
                />
            </div>
        </div>
    )
}
