import type { ChatAgent } from './chatAgent.js'
import type { ChatStatus } from './chatTypes.js'
import { ChatComposer, type ChatComposerMenuItem } from './components/chatboxComposer.js'
import { ChatMessagesPane, NOOP_SCROLL_TO_BOTTOM } from './components/chatboxMessages.js'
import { CHATBOX_COMPOSER_DOCK_STYLE, CHATBOX_ROOT_STYLE, ensureCogCoreChatboxStyles } from './components/chatboxStyles.js'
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
    ensureCogCoreChatboxStyles(COGCORE_CHATBOX_CSS)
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
            style={CHATBOX_ROOT_STYLE}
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
                style={CHATBOX_COMPOSER_DOCK_STYLE}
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

const COGCORE_CHATBOX_CSS = `
:root {
    --chatbox-background: var(--background, #ffffff);
    --chatbox-foreground: var(--foreground, #111827);
    --chatbox-muted: var(--muted, #f4f4f5);
    --chatbox-muted-foreground: var(--muted-foreground, #71717a);
    --chatbox-border: var(--border, #d4d4d8);
    --chatbox-input: var(--input, #d4d4d8);
    --chatbox-primary: var(--primary, #111827);
    --chatbox-primary-foreground: var(--primary-foreground, #ffffff);
    --chatbox-accent: var(--accent, #f4f4f5);
    --chatbox-accent-foreground: var(--accent-foreground, #18181b);
    --chatbox-destructive: var(--destructive, #dc2626);
}
[data-cogcore-chatbox="true"], [data-cogcore-chatbox="true"] * { box-sizing: border-box; }
[data-cogcore-chatbox="true"] button,
[data-cogcore-chatbox="true"] textarea,
[data-cogcore-chatbox="true"] input { font: inherit; }
[data-cogcore-chatbox="true"] button {
    color: inherit;
    border: 0;
    background: transparent;
    padding: 0;
    appearance: none;
}
[data-cogcore-chatbox="true"] .flex, [data-radix-popper-content-wrapper] .flex { display: flex; }
[data-cogcore-chatbox="true"] .inline-flex, [data-radix-popper-content-wrapper] .inline-flex { display: inline-flex; }
[data-cogcore-chatbox="true"] .grid, [data-radix-popper-content-wrapper] .grid { display: grid; }
[data-cogcore-chatbox="true"] .hidden { display: none; }
[data-cogcore-chatbox="true"] .relative, [data-radix-popper-content-wrapper] .relative { position: relative; }
[data-cogcore-chatbox="true"] .absolute, [data-radix-popper-content-wrapper] .absolute { position: absolute; }
[data-cogcore-chatbox="true"] .sticky { position: sticky; }
[data-cogcore-chatbox="true"] .inset-0 { inset: 0; }
[data-cogcore-chatbox="true"] .inset-y-0 { top: 0; bottom: 0; }
[data-cogcore-chatbox="true"] .inset-x-0 { left: 0; right: 0; }
[data-cogcore-chatbox="true"] .left-0 { left: 0; }
[data-cogcore-chatbox="true"] .left-2, [data-radix-popper-content-wrapper] .left-2 { left: .5rem; }
[data-cogcore-chatbox="true"] .top-2 { top: .5rem; }
[data-cogcore-chatbox="true"] .bottom-0 { bottom: 0; }
[data-cogcore-chatbox="true"] .z-50, [data-radix-popper-content-wrapper] .z-50 { z-index: 50; }
[data-cogcore-chatbox="true"] .z-10 { z-index: 10; }
[data-cogcore-chatbox="true"] .h-full { height: 100%; }
[data-cogcore-chatbox="true"] .h-10, [data-radix-popper-content-wrapper] .h-10 { height: 2.5rem; }
[data-cogcore-chatbox="true"] .h-9 { height: 2.25rem; }
[data-cogcore-chatbox="true"] .h-8 { height: 2rem; }
[data-cogcore-chatbox="true"] .h-7 { height: 1.75rem; }
[data-cogcore-chatbox="true"] .h-6 { height: 1.5rem; }
[data-cogcore-chatbox="true"] .h-5 { height: 1.25rem; }
[data-cogcore-chatbox="true"] .h-4, [data-radix-popper-content-wrapper] .h-4 { height: 1rem; }
[data-cogcore-chatbox="true"] .h-3\\.5, [data-radix-popper-content-wrapper] .h-3\\.5 { height: .875rem; }
[data-cogcore-chatbox="true"] .h-3 { height: .75rem; }
[data-cogcore-chatbox="true"] .h-2 { height: .5rem; }
[data-cogcore-chatbox="true"] .h-px, [data-radix-popper-content-wrapper] .h-px { height: 1px; }
[data-cogcore-chatbox="true"] .min-h-0 { min-height: 0; }
[data-cogcore-chatbox="true"] .min-h-\\[80px\\] { min-height: 80px; }
[data-cogcore-chatbox="true"] .w-full, [data-radix-popper-content-wrapper] .w-full { width: 100%; }
[data-cogcore-chatbox="true"] .w-10 { width: 2.5rem; }
[data-cogcore-chatbox="true"] .w-8 { width: 2rem; }
[data-cogcore-chatbox="true"] .w-7 { width: 1.75rem; }
[data-cogcore-chatbox="true"] .w-6 { width: 1.5rem; }
[data-cogcore-chatbox="true"] .w-5 { width: 1.25rem; }
[data-cogcore-chatbox="true"] .w-4, [data-radix-popper-content-wrapper] .w-4 { width: 1rem; }
[data-cogcore-chatbox="true"] .w-3\\.5, [data-radix-popper-content-wrapper] .w-3\\.5 { width: .875rem; }
[data-cogcore-chatbox="true"] .w-3 { width: .75rem; }
[data-cogcore-chatbox="true"] .w-2 { width: .5rem; }
[data-cogcore-chatbox="true"] .min-w-0, [data-radix-popper-content-wrapper] .min-w-0 { min-width: 0; }
[data-cogcore-chatbox="true"] .min-w-5 { min-width: 1.25rem; }
[data-radix-popper-content-wrapper] .min-w-\\[8rem\\] { min-width: 8rem; }
[data-radix-popper-content-wrapper] .min-w-\\[10rem\\] { min-width: 10rem; }
[data-radix-popper-content-wrapper] .min-w-\\[10\\.5rem\\] { min-width: 10.5rem; }
[data-cogcore-chatbox="true"] .max-w-full { max-width: 100%; }
[data-cogcore-chatbox="true"] .max-w-\\[98\\%\\] { max-width: 98%; }
[data-cogcore-chatbox="true"] .max-w-\\[92\\%\\] { max-width: 92%; }
[data-cogcore-chatbox="true"] .max-w-\\[90\\%\\] { max-width: 90%; }
[data-cogcore-chatbox="true"] .max-w-\\[90vw\\], [data-radix-popper-content-wrapper] .max-w-\\[90vw\\] { max-width: 90vw; }
[data-cogcore-chatbox="true"] .max-w-lg { max-width: 32rem; }
[data-cogcore-chatbox="true"] .max-h-24 { max-height: 6rem; }
[data-cogcore-chatbox="true"] .max-h-\\[80vh\\], [data-radix-popper-content-wrapper] .max-h-\\[80vh\\] { max-height: 80vh; }
[data-cogcore-chatbox="true"] .flex-1 { flex: 1 1 0%; }
[data-cogcore-chatbox="true"] .shrink-0 { flex-shrink: 0; }
[data-cogcore-chatbox="true"] .flex-shrink-0 { flex-shrink: 0; }
[data-cogcore-chatbox="true"] .grow { flex-grow: 1; }
[data-cogcore-chatbox="true"] .w-fit, [data-radix-popper-content-wrapper] .w-fit { width: fit-content; }
[data-cogcore-chatbox="true"] .flex-col { flex-direction: column; }
[data-cogcore-chatbox="true"] .flex-wrap { flex-wrap: wrap; }
[data-cogcore-chatbox="true"] .items-start, [data-radix-popper-content-wrapper] .items-start { align-items: flex-start; }
[data-cogcore-chatbox="true"] .items-center, [data-radix-popper-content-wrapper] .items-center { align-items: center; }
[data-cogcore-chatbox="true"] .justify-start { justify-content: flex-start; }
[data-cogcore-chatbox="true"] .justify-end { justify-content: flex-end; }
[data-cogcore-chatbox="true"] .justify-center { justify-content: center; }
[data-cogcore-chatbox="true"] .justify-between { justify-content: space-between; }
[data-cogcore-chatbox="true"] .gap-1 { gap: .25rem; }
[data-cogcore-chatbox="true"] .gap-1\\.5, [data-radix-popper-content-wrapper] .gap-1\\.5 { gap: .375rem; }
[data-cogcore-chatbox="true"] .gap-2, [data-radix-popper-content-wrapper] .gap-2 { gap: .5rem; }
[data-cogcore-chatbox="true"] .gap-3 { gap: .75rem; }
[data-cogcore-chatbox="true"] .gap-4 { gap: 1rem; }
[data-cogcore-chatbox="true"] .space-y-1 > :not([hidden]) ~ :not([hidden]) { margin-top: .25rem; }
[data-cogcore-chatbox="true"] .overflow-hidden, [data-radix-popper-content-wrapper] .overflow-hidden { overflow: hidden; }
[data-cogcore-chatbox="true"] .overflow-auto { overflow: auto; }
[data-cogcore-chatbox="true"] .overflow-x-hidden { overflow-x: hidden; }
[data-cogcore-chatbox="true"] .overflow-y-auto { overflow-y: auto; }
[data-cogcore-chatbox="true"] .truncate { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
[data-cogcore-chatbox="true"] .text-ellipsis { text-overflow: ellipsis; }
[data-cogcore-chatbox="true"] .whitespace-nowrap { white-space: nowrap; }
[data-cogcore-chatbox="true"] .whitespace-pre-wrap { white-space: pre-wrap; }
[data-cogcore-chatbox="true"] .break-words { overflow-wrap: break-word; }
[data-cogcore-chatbox="true"] .rounded-sm, [data-radix-popper-content-wrapper] .rounded-sm { border-radius: .125rem; }
[data-cogcore-chatbox="true"] .rounded-md, [data-radix-popper-content-wrapper] .rounded-md { border-radius: .375rem; }
[data-cogcore-chatbox="true"] .rounded-lg { border-radius: .5rem; }
[data-cogcore-chatbox="true"] .rounded-xl { border-radius: .75rem; }
[data-cogcore-chatbox="true"] .rounded-full { border-radius: 9999px; }
[data-cogcore-chatbox="true"] .border, [data-radix-popper-content-wrapper] .border { border: 1px solid var(--chatbox-border); }
[data-cogcore-chatbox="true"] .border-input { border-color: var(--chatbox-input); }
[data-cogcore-chatbox="true"] .border-border { border-color: var(--chatbox-border); }
[data-cogcore-chatbox="true"] .border-slate-200 { border-color: #e2e8f0; }
[data-cogcore-chatbox="true"] .border-slate-300 { border-color: #cbd5e1; }
[data-cogcore-chatbox="true"] .border-sky-200 { border-color: #bae6fd; }
[data-cogcore-chatbox="true"] .border-sky-200\\/80 { border-color: rgba(186, 230, 253, .8); }
[data-cogcore-chatbox="true"] .border-sky-300\\/70 { border-color: rgba(125, 211, 252, .7); }
[data-cogcore-chatbox="true"] .border-sky-300\\/80 { border-color: rgba(125, 211, 252, .8); }
[data-cogcore-chatbox="true"] .border-sky-400\\/80 { border-color: rgba(56, 189, 248, .8); }
[data-cogcore-chatbox="true"] .border-transparent { border-color: transparent; }
[data-cogcore-chatbox="true"] .border-0 { border: 0; }
[data-cogcore-chatbox="true"] .border-2 { border-width: 2px; }
[data-cogcore-chatbox="true"] .border-t-transparent { border-top-color: transparent; }
[data-cogcore-chatbox="true"] .bg-background, [data-radix-popper-content-wrapper] .bg-background { background: var(--chatbox-background); }
[data-cogcore-chatbox="true"] .bg-popover, [data-radix-popper-content-wrapper] .bg-popover { background: var(--popover, var(--chatbox-background)); }
[data-cogcore-chatbox="true"] .bg-primary { background: var(--chatbox-primary); }
[data-cogcore-chatbox="true"] .bg-secondary { background: var(--secondary, #f4f4f5); }
[data-cogcore-chatbox="true"] .bg-accent, [data-radix-popper-content-wrapper] .bg-accent { background: var(--chatbox-accent); }
[data-cogcore-chatbox="true"] .bg-muted { background: var(--chatbox-muted); }
[data-cogcore-chatbox="true"] .bg-card { background: var(--card, var(--chatbox-background)); }
[data-cogcore-chatbox="true"] .bg-transparent, [data-radix-popper-content-wrapper] .bg-transparent { background: transparent; }
[data-cogcore-chatbox="true"] .bg-white { background: #ffffff; }
[data-cogcore-chatbox="true"] .bg-slate-50 { background: #f8fafc; }
[data-cogcore-chatbox="true"] .bg-slate-100 { background: #f1f5f9; }
[data-cogcore-chatbox="true"] .bg-slate-100\\/70 { background: rgba(241, 245, 249, .7); }
[data-cogcore-chatbox="true"] .bg-slate-200 { background: #e2e8f0; }
[data-cogcore-chatbox="true"] .bg-sky-50 { background: #f0f9ff; }
[data-cogcore-chatbox="true"] .bg-sky-50\\/90 { background: rgba(240, 249, 255, .9); }
[data-cogcore-chatbox="true"] .bg-sky-100 { background: #e0f2fe; }
[data-cogcore-chatbox="true"] .bg-sky-200\\/75 { background: rgba(186, 230, 253, .75); }
[data-cogcore-chatbox="true"] .bg-white\\/95 { background: rgba(255, 255, 255, .95); }
[data-cogcore-chatbox="true"] .bg-emerald-50 { background: #ecfdf5; }
[data-cogcore-chatbox="true"] .bg-emerald-100 { background: #d1fae5; }
[data-cogcore-chatbox="true"] .bg-red-50 { background: #fef2f2; }
[data-cogcore-chatbox="true"] .bg-red-100 { background: #fee2e2; }
[data-cogcore-chatbox="true"] .bg-amber-50 { background: #fffbeb; }
[data-cogcore-chatbox="true"] .bg-amber-100 { background: #fef3c7; }
[data-cogcore-chatbox="true"] .bg-clip-text { -webkit-background-clip: text; background-clip: text; }
[data-cogcore-chatbox="true"] .text-transparent { color: transparent; }
[data-cogcore-chatbox="true"] .text-foreground { color: var(--chatbox-foreground); }
[data-cogcore-chatbox="true"] .text-popover-foreground, [data-radix-popper-content-wrapper] .text-popover-foreground { color: var(--popover-foreground, var(--chatbox-foreground)); }
[data-cogcore-chatbox="true"] .text-primary-foreground { color: var(--chatbox-primary-foreground); }
[data-cogcore-chatbox="true"] .text-secondary-foreground { color: var(--secondary-foreground, var(--chatbox-foreground)); }
[data-cogcore-chatbox="true"] .text-accent-foreground, [data-radix-popper-content-wrapper] .text-accent-foreground { color: var(--chatbox-accent-foreground); }
[data-cogcore-chatbox="true"] .text-muted-foreground { color: var(--chatbox-muted-foreground); }
[data-cogcore-chatbox="true"] .text-slate-400 { color: #94a3b8; }
[data-cogcore-chatbox="true"] .text-slate-500 { color: #64748b; }
[data-cogcore-chatbox="true"] .text-slate-600 { color: #475569; }
[data-cogcore-chatbox="true"] .text-slate-700 { color: #334155; }
[data-cogcore-chatbox="true"] .text-slate-800 { color: #1e293b; }
[data-cogcore-chatbox="true"] .text-slate-900 { color: #0f172a; }
[data-cogcore-chatbox="true"] .text-sky-600 { color: #0284c7; }
[data-cogcore-chatbox="true"] .text-sky-700 { color: #0369a1; }
[data-cogcore-chatbox="true"] .text-sky-800 { color: #075985; }
[data-cogcore-chatbox="true"] .text-emerald-700 { color: #047857; }
[data-cogcore-chatbox="true"] .text-red-600 { color: #dc2626; }
[data-cogcore-chatbox="true"] .text-red-700 { color: #b91c1c; }
[data-cogcore-chatbox="true"] .text-amber-700 { color: #b45309; }
[data-cogcore-chatbox="true"] .text-xs, [data-radix-popper-content-wrapper] .text-xs { font-size: .75rem; line-height: 1rem; }
[data-cogcore-chatbox="true"] .text-\\[10px\\] { font-size: 10px; }
[data-cogcore-chatbox="true"] .text-\\[11px\\] { font-size: 11px; }
[data-cogcore-chatbox="true"] .text-sm, [data-radix-popper-content-wrapper] .text-sm { font-size: .875rem; line-height: 1.25rem; }
[data-cogcore-chatbox="true"] .text-base { font-size: 1rem; line-height: 1.5rem; }
[data-cogcore-chatbox="true"] .font-medium { font-weight: 500; }
[data-cogcore-chatbox="true"] .font-semibold, [data-radix-popper-content-wrapper] .font-semibold { font-weight: 600; }
[data-cogcore-chatbox="true"] .font-bold { font-weight: 700; }
[data-cogcore-chatbox="true"] .leading-snug { line-height: 1.375; }
[data-cogcore-chatbox="true"] .leading-none { line-height: 1; }
[data-cogcore-chatbox="true"] .leading-relaxed { line-height: 1.625; }
[data-cogcore-chatbox="true"] .tracking-widest { letter-spacing: .1em; }
[data-cogcore-chatbox="true"] .tracking-\\[0\\.12em\\] { letter-spacing: .12em; }
[data-cogcore-chatbox="true"] .uppercase { text-transform: uppercase; }
[data-cogcore-chatbox="true"] .opacity-50 { opacity: .5; }
[data-cogcore-chatbox="true"] .opacity-60 { opacity: .6; }
[data-cogcore-chatbox="true"] .opacity-70 { opacity: .7; }
[data-cogcore-chatbox="true"] .opacity-80 { opacity: .8; }
[data-cogcore-chatbox="true"] .opacity-85 { opacity: .85; }
[data-cogcore-chatbox="true"] .opacity-90 { opacity: .9; }
[data-cogcore-chatbox="true"] .shadow-sm { box-shadow: 0 1px 2px rgba(15, 23, 42, .06); }
[data-cogcore-chatbox="true"] .shadow-md, [data-radix-popper-content-wrapper] .shadow-md { box-shadow: 0 4px 12px rgba(15, 23, 42, .12); }
[data-cogcore-chatbox="true"] .shadow-lg, [data-radix-popper-content-wrapper] .shadow-lg { box-shadow: 0 10px 28px rgba(15, 23, 42, .16); }
[data-cogcore-chatbox="true"] .outline-none, [data-radix-popper-content-wrapper] .outline-none { outline: 2px solid transparent; outline-offset: 2px; }
[data-cogcore-chatbox="true"] .cursor-pointer, [data-radix-popper-content-wrapper] .cursor-pointer { cursor: pointer; }
[data-cogcore-chatbox="true"] .cursor-default, [data-radix-popper-content-wrapper] .cursor-default { cursor: default; }
[data-cogcore-chatbox="true"] .select-none, [data-radix-popper-content-wrapper] .select-none { user-select: none; }
[data-cogcore-chatbox="true"] .resize-none { resize: none; }
[data-cogcore-chatbox="true"] .transition, [data-radix-popper-content-wrapper] .transition { transition: all .15s ease; }
[data-cogcore-chatbox="true"] .transition-colors, [data-radix-popper-content-wrapper] .transition-colors { transition: color .15s ease, background-color .15s ease, border-color .15s ease; }
[data-cogcore-chatbox="true"] .box-border { box-sizing: border-box; }
[data-cogcore-chatbox="true"] .inline-block { display: inline-block; }
[data-cogcore-chatbox="true"] .align-top { vertical-align: top; }
[data-cogcore-chatbox="true"] .p-0 { padding: 0; }
[data-cogcore-chatbox="true"] .p-1, [data-radix-popper-content-wrapper] .p-1 { padding: .25rem; }
[data-cogcore-chatbox="true"] .p-2, [data-radix-popper-content-wrapper] .p-2 { padding: .5rem; }
[data-cogcore-chatbox="true"] .p-3 { padding: .75rem; }
[data-cogcore-chatbox="true"] .px-1 { padding-left: .25rem; padding-right: .25rem; }
[data-cogcore-chatbox="true"] .px-2, [data-radix-popper-content-wrapper] .px-2 { padding-left: .5rem; padding-right: .5rem; }
[data-cogcore-chatbox="true"] .px-3 { padding-left: .75rem; padding-right: .75rem; }
[data-cogcore-chatbox="true"] .px-4 { padding-left: 1rem; padding-right: 1rem; }
[data-cogcore-chatbox="true"] .py-0\\.5 { padding-top: .125rem; padding-bottom: .125rem; }
[data-cogcore-chatbox="true"] .py-1 { padding-top: .25rem; padding-bottom: .25rem; }
[data-cogcore-chatbox="true"] .py-1\\.5, [data-radix-popper-content-wrapper] .py-1\\.5 { padding-top: .375rem; padding-bottom: .375rem; }
[data-cogcore-chatbox="true"] .py-2 { padding-top: .5rem; padding-bottom: .5rem; }
[data-cogcore-chatbox="true"] .pl-8, [data-radix-popper-content-wrapper] .pl-8 { padding-left: 2rem; }
[data-cogcore-chatbox="true"] .pr-2, [data-radix-popper-content-wrapper] .pr-2 { padding-right: .5rem; }
[data-cogcore-chatbox="true"] .pt-3 { padding-top: .75rem; }
[data-cogcore-chatbox="true"] .m-0 { margin: 0; }
[data-cogcore-chatbox="true"] .mx-auto { margin-left: auto; margin-right: auto; }
[data-cogcore-chatbox="true"] .-mx-1, [data-radix-popper-content-wrapper] .-mx-1 { margin-left: -.25rem; margin-right: -.25rem; }
[data-cogcore-chatbox="true"] .my-1, [data-radix-popper-content-wrapper] .my-1 { margin-top: .25rem; margin-bottom: .25rem; }
[data-cogcore-chatbox="true"] .my-1\\.5 { margin-top: .375rem; margin-bottom: .375rem; }
[data-cogcore-chatbox="true"] .my-2 { margin-top: .5rem; margin-bottom: .5rem; }
[data-cogcore-chatbox="true"] .my-3 { margin-top: .75rem; margin-bottom: .75rem; }
[data-cogcore-chatbox="true"] .mt-1 { margin-top: .25rem; }
[data-cogcore-chatbox="true"] .mt-2 { margin-top: .5rem; }
[data-cogcore-chatbox="true"] .mt-3 { margin-top: .75rem; }
[data-cogcore-chatbox="true"] .mb-1 { margin-bottom: .25rem; }
[data-cogcore-chatbox="true"] .mb-2 { margin-bottom: .5rem; }
[data-cogcore-chatbox="true"] .ml-auto, [data-radix-popper-content-wrapper] .ml-auto { margin-left: auto; }
[data-cogcore-chatbox="true"] .ml-0\\.5 { margin-left: .125rem; }
[data-cogcore-chatbox="true"] .ml-1 { margin-left: .25rem; }
[data-cogcore-chatbox="true"] .mr-1 { margin-right: .25rem; }
[data-cogcore-chatbox="true"] .text-left, [data-radix-popper-content-wrapper] .text-left { text-align: left; }
[data-cogcore-chatbox="true"] .text-center { text-align: center; }
[data-cogcore-chatbox="true"] .underline { text-decoration: underline; }
[data-cogcore-chatbox="true"] .no-underline { text-decoration: none; }
[data-cogcore-chatbox="true"] .pointer-events-none { pointer-events: none; }
[data-cogcore-chatbox="true"] .disabled\\:pointer-events-none:disabled { pointer-events: none; }
[data-cogcore-chatbox="true"] .disabled\\:opacity-50:disabled { opacity: .5; }
[data-cogcore-chatbox="true"] .disabled\\:cursor-not-allowed:disabled { cursor: not-allowed; }
[data-cogcore-chatbox="true"] .hover\\:bg-accent:hover, [data-radix-popper-content-wrapper] .hover\\:bg-accent:hover { background: var(--chatbox-accent); }
[data-cogcore-chatbox="true"] .hover\\:text-accent-foreground:hover, [data-radix-popper-content-wrapper] .hover\\:text-accent-foreground:hover { color: var(--chatbox-accent-foreground); }
[data-cogcore-chatbox="true"] .hover\\:bg-slate-100\\/70:hover { background: rgba(241, 245, 249, .7); }
[data-cogcore-chatbox="true"] .hover\\:bg-sky-100\\/80:hover { background: rgba(224, 242, 254, .8); }
[data-cogcore-chatbox="true"] .hover\\:border-sky-500\\/80:hover { border-color: rgba(14, 165, 233, .8); }
[data-cogcore-chatbox="true"] .hover\\:underline:hover { text-decoration: underline; }
[data-cogcore-chatbox="true"] .focus\\:bg-accent:focus, [data-radix-popper-content-wrapper] .focus\\:bg-accent:focus { background: var(--chatbox-accent); }
[data-cogcore-chatbox="true"] .focus-visible\\:outline-none:focus-visible { outline: 2px solid transparent; outline-offset: 2px; }
[data-cogcore-chatbox="true"] .focus-visible\\:ring-2:focus-visible { box-shadow: 0 0 0 2px var(--ring, #2563eb); }
[data-cogcore-chatbox="true"] .focus-visible\\:ring-offset-2:focus-visible { outline-offset: 2px; }
[data-cogcore-chatbox="true"] [class*="[overflow-wrap:anywhere]"] { overflow-wrap: anywhere; }
[data-cogcore-chatbox="true"] [class*="[&_svg]:size-4"] svg { width: 1rem; height: 1rem; }
[data-cogcore-chatbox="true"] [class*="[&_svg]:shrink-0"] svg { flex-shrink: 0; }
[data-cogcore-chatbox="true"] [class*="[&_svg]:pointer-events-none"] svg { pointer-events: none; }
`
