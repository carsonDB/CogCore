import React from 'react'
import type { ToolStateTreeNode } from '../chatTypes'
import { IoAlertCircleOutline, IoCheckmarkCircleOutline } from 'react-icons/io5'
import { getTextFlowStyle, TEXT_FLOW_KEYFRAMES } from './textFlowStyle'

function TreeStatusIcon(props: { status?: ToolStateTreeNode['status'] }) {
    const { status } = props
    if (status !== 'running' && status !== 'success' && status !== 'failure') return null

    return (
        <span
            className={[
                'inline-flex items-center flex-shrink-0 pt-[1px]',
                status === 'failure' ? 'text-destructive' : 'text-primary',
            ].join(' ')}
            aria-label={status === 'running' ? 'Subagent running' : (status === 'failure' ? 'Subagent failed' : 'Subagent succeeded')}
        >
            {status === 'running'
                ? <span className="inline-block h-3.5 w-3.5 animate-spin rounded-full border-2 border-muted-foreground border-t-transparent" />
                : (status === 'failure' ? <IoAlertCircleOutline size={14} /> : <IoCheckmarkCircleOutline size={14} />)
            }
        </span>
    )
}

function TreeNodeRow(props: {
    node: ToolStateTreeNode
    depth: number
    indentPx: number
}) {
    const { node, depth, indentPx } = props
    const [expanded, setExpanded] = React.useState(false)

    const label = String(node?.label ?? '').trim()
    const message = String(node?.message ?? '').trim()
    if (!label && !message) return null

    const inlineText = label && message ? `${label}: ${message}` : (label || message)
    const history = getNodeMessages(node, inlineText)
    const children = Array.isArray(node?.children) ? node.children : []
    const canExpand = history.length > 1

    return (
        <div className="space-y-1">
            <div className="flex items-start gap-1.5 text-xs leading-snug min-w-0" style={{ paddingLeft: `${depth * indentPx}px` }}>
                <span className="mt-[6px] inline-block h-1.5 w-1.5 flex-shrink-0 rounded-full bg-muted-foreground/60" aria-hidden />
                <TreeStatusIcon status={node?.status} />
                <button
                    type="button"
                    className="flex min-w-0 flex-1 items-start gap-1 bg-transparent p-0 text-left text-xs leading-snug"
                    onClick={() => canExpand && setExpanded((current) => !current)}
                    aria-expanded={canExpand ? expanded : undefined}
                >
                    {canExpand ? (
                        <span className="mt-[1px] w-3 flex-shrink-0 text-center text-[10px] text-muted-foreground" aria-hidden>
                            {expanded ? '-' : '+'}
                        </span>
                    ) : null}
                    <span className="min-w-0 flex-1 truncate whitespace-nowrap">{inlineText}</span>
                </button>
            </div>
            {expanded && history.length > 1 ? (
                <div className="space-y-1 text-xs leading-snug text-muted-foreground" style={{ paddingLeft: `${(depth + 1) * indentPx}px` }}>
                    {history.map((entry, index) => (
                        <div key={`${index}:${entry}`} className="whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
                            {entry}
                        </div>
                    ))}
                </div>
            ) : null}
            {children.length > 0 ? (
                <div className="space-y-1">
                    {children.map((child, index) => (
                        <TreeNodeRow
                            key={`${depth + 1}:${index}:${String(child?.label ?? '')}:${String(child?.message ?? '')}`}
                            node={child}
                            depth={depth + 1}
                            indentPx={indentPx}
                        />
                    ))}
                </div>
            ) : null}
        </div>
    )
}

function CompactTreeNodeRow(props: {
    node: ToolStateTreeNode
    path: string
    activePath?: string
    depth?: number
    isLast?: boolean
}) {
    const { node, path, activePath, depth = 0, isLast = true } = props
    const [expanded, setExpanded] = React.useState(false)
    const label = String(node?.label ?? '').trim()
    const message = String(node?.message ?? '').trim()
    const history = getNodeMessages(node, message || label)
    const messageCount = typeof node?.messageCount === 'number' ? Math.max(0, Math.floor(node.messageCount)) : history.length
    const latestMessage = message || history[history.length - 1] || label
    const displayMessage = label && latestMessage.toLowerCase().startsWith(`${label.toLowerCase()}:`)
        ? latestMessage.slice(label.length + 1).trim()
        : latestMessage
    const children = Array.isArray(node?.children) ? node.children : []
    const childCount = children.length
    const isActiveRunningRow = activePath === path
    if (!displayMessage) return null

    const flowStyle = isActiveRunningRow ? getTextFlowStyle(`${label ? `${label}: ` : ''}${displayMessage}`) : undefined
    const canExpand = history.length > 1

    return (
        <div className="relative min-w-0 max-w-full pl-3">
            <span
                className={[
                    'pointer-events-none absolute left-[3px] top-0 border-l border-slate-300/90',
                    isLast ? 'h-[11px]' : 'bottom-0',
                ].join(' ')}
                aria-hidden
            />
            <span className="pointer-events-none absolute left-[3px] top-[11px] h-px w-2 border-t border-slate-300/90" aria-hidden />
            <button
                type="button"
                data-chatbox-subagent-row="true"
                className="flex min-w-0 max-w-full cursor-default items-start gap-1 overflow-hidden bg-transparent p-0 py-[1px] text-left text-[11px] leading-snug"
                onClick={() => canExpand && setExpanded((current) => !current)}
                aria-expanded={canExpand ? expanded : undefined}
            >
                {canExpand ? (
                    <span className="mt-[1px] w-3 flex-shrink-0 text-center text-[10px] text-muted-foreground" aria-hidden>
                        {expanded ? '-' : '+'}
                    </span>
                ) : null}
                <div className="min-w-0 flex-1 overflow-hidden">
                    <span
                        className={[
                            'inline-block max-w-full truncate whitespace-nowrap rounded-sm px-0.5 align-top',
                            isActiveRunningRow ? 'font-medium text-transparent bg-clip-text' : 'text-foreground/80',
                        ].join(' ')}
                        style={flowStyle}
                    >
                        {label && displayMessage !== label ? (
                            <span className={['mr-1 font-medium', isActiveRunningRow ? '' : 'text-foreground/85'].join(' ')}>{label}:</span>
                        ) : null}
                        <span>{displayMessage}</span>
                    </span>
                </div>
                {messageCount > 1 ? (
                    <span className="mt-[1px] flex-shrink-0 text-[10px] leading-none text-muted-foreground">
                        {messageCount}
                    </span>
                ) : null}
                {childCount > 0 && messageCount <= 1 ? (
                    <span className="mt-[1px] flex-shrink-0 text-[10px] leading-none text-muted-foreground">
                        {childCount}
                    </span>
                ) : null}
            </button>
            {expanded && history.length > 1 ? (
                <div className="ml-4 space-y-1 py-1 text-[11px] leading-snug text-muted-foreground">
                    {history.map((entry, index) => (
                        <div key={`${path}:message:${index}:${entry}`} className="whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
                            {entry}
                        </div>
                    ))}
                </div>
            ) : null}
            {children.length > 0 ? (
                <div className="ml-1">
                    {children.map((child, index) => (
                        <CompactTreeNodeRow
                            key={`${path}:${index}:${String(child?.label ?? '')}:${String(child?.message ?? '')}`}
                            node={child}
                            path={`${path}:${index}`}
                            activePath={activePath}
                            depth={depth + 1}
                            isLast={index === children.length - 1}
                        />
                    ))}
                </div>
            ) : null}
        </div>
    )
}

function getNodeMessages(node: ToolStateTreeNode, fallback: string): string[] {
    const history = Array.isArray(node?.messages)
        ? node.messages.map(entry => String(entry ?? '').trim()).filter(Boolean)
        : []
    const cleanFallback = String(fallback ?? '').trim()
    if (history.length > 0) return history
    return cleanFallback ? [cleanFallback] : []
}

function getDeepestDisplayPath(node: ToolStateTreeNode, path: string): string {
    const children = Array.isArray(node?.children) ? node.children : []
    if (children.length === 0) return path

    const runningChildIndex = children.findIndex(child => nodeHasRunningStatus(child))
    const nextIndex = runningChildIndex >= 0 ? runningChildIndex : children.length - 1
    return getDeepestDisplayPath(children[nextIndex]!, `${path}:${nextIndex}`)
}

function nodeHasRunningStatus(node?: ToolStateTreeNode | null): boolean {
    if (!node) return false
    if (node.status === 'running') return true
    const children = Array.isArray(node.children) ? node.children : []
    return children.some(child => nodeHasRunningStatus(child))
}

function getDeepestRunningPath(nodes: ToolStateTreeNode[], basePath = 'compact'): string | undefined {
    let deepest: { path: string; depth: number; node: ToolStateTreeNode } | undefined

    const visit = (node: ToolStateTreeNode, path: string, depth: number) => {
        if (node?.status === 'running') {
            if (!deepest || depth >= deepest.depth) deepest = { path, depth, node }
        }
        const children = Array.isArray(node?.children) ? node.children : []
        children.forEach((child, index) => visit(child, `${path}:${index}`, depth + 1))
    }

    nodes.forEach((node, index) => visit(node, `${basePath}:${index}`, 0))
    return deepest ? getDeepestDisplayPath(deepest.node, deepest.path) : undefined
}

export function ToolStateTreeView(props: {
    nodes: ToolStateTreeNode[]
    className?: string
    indentPx?: number
    variant?: 'tree' | 'flat'
}) {
    const { nodes, className, indentPx = 14, variant = 'tree' } = props
    if (!Array.isArray(nodes) || nodes.length === 0) return null

    if (variant === 'flat') {
        const activePath = getDeepestRunningPath(nodes)
        return (
            <div className={['mt-1 min-w-0 max-w-full overflow-hidden', className].filter(Boolean).join(' ')}>
                <style>{TEXT_FLOW_KEYFRAMES}</style>
                {nodes.map((node, index) => (
                    <CompactTreeNodeRow
                        key={`compact:${index}:${String(node?.label ?? '')}:${String(node?.message ?? '')}`}
                        node={node}
                        path={`compact:${index}`}
                        activePath={activePath}
                        depth={0}
                        isLast={index === nodes.length - 1}
                    />
                ))}
            </div>
        )
    }

    return (
        <div className={['min-w-0 max-w-full overflow-hidden space-y-1', className].filter(Boolean).join(' ')}>
            {nodes.map((node, index) => (
                <TreeNodeRow
                    key={`0:${index}:${String(node?.label ?? '')}:${String(node?.message ?? '')}`}
                    node={node}
                    depth={0}
                    indentPx={indentPx}
                />
            ))}
        </div>
    )
}
