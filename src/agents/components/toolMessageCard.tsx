import React from 'react'
import { IoChevronDown, IoChevronForward } from 'react-icons/io5'
import { getTextFlowStyle, TEXT_FLOW_KEYFRAMES } from './textFlowStyle.js'

export type ToolMessageCardStatus = 'running' | 'success' | 'failure' | 'default'

type ToolMessageCardProps = {
    label: string
    subLabel?: string
    status?: ToolMessageCardStatus
    indentLevel?: number
    rightSlot?: React.ReactNode
    details?: React.ReactNode
    className?: string
}

export const ToolMessageCard = React.forwardRef<HTMLDivElement, ToolMessageCardProps>((props, ref) => {
    const {
        label,
        subLabel,
        status = 'default',
        indentLevel = 0,
        rightSlot,
        details,
        className,
    } = props

    const canExpand = Boolean(details)
    const [expanded, setExpanded] = React.useState(status === 'running')
    const marginLeftPx = Math.max(0, Math.floor(indentLevel)) * 8
    const lineText = subLabel ? `${label} / ${subLabel}` : label
    const runningTextStyle = status === 'running' ? getTextFlowStyle(lineText) : undefined
    const dotClass = status === 'failure'
        ? 'bg-destructive'
        : status === 'running'
            ? 'bg-sky-500'
            : status === 'success'
                ? 'bg-slate-400'
                : 'bg-muted-foreground/50'

    React.useEffect(() => {
        if (status === 'running') setExpanded(true)
        if (status !== 'running') setExpanded(false)
    }, [status, lineText])

    const row = (
        <>
            {canExpand ? (
                <span className="mt-[1px] w-3 flex-shrink-0 text-muted-foreground" aria-hidden>
                    {expanded ? <IoChevronDown size={12} /> : <IoChevronForward size={12} />}
                </span>
            ) : (
                <span className="mt-[5px] flex w-3 flex-shrink-0 justify-center" aria-hidden>
                    <span className={['inline-block h-1.5 w-1.5 rounded-full', dotClass].join(' ')} />
                </span>
            )}

            <div className="min-w-0 flex-1 overflow-hidden">
                <span
                    className={[
                        'inline-block max-w-full truncate whitespace-nowrap align-top text-[11px] leading-snug',
                        status === 'running' ? 'font-medium text-transparent bg-clip-text' : status === 'failure' ? 'text-destructive' : 'text-slate-700',
                    ].join(' ')}
                    style={runningTextStyle}
                >
                    {lineText}
                </span>
            </div>

            {rightSlot ? <div className="flex items-center gap-2 flex-shrink-0">{rightSlot}</div> : null}
        </>
    )

    return (
        <div
            ref={ref}
            className={[
                'w-full min-w-0 max-w-full overflow-hidden py-1 pl-1 pr-1 text-slate-700',
                className,
            ].filter(Boolean).join(' ')}
            style={marginLeftPx > 0 ? { marginLeft: `${marginLeftPx}px`, width: `calc(100% - ${marginLeftPx}px)` } : undefined}
        >
            {status === 'running' ? <style>{TEXT_FLOW_KEYFRAMES}</style> : null}
            {canExpand ? (
                <button
                    type="button"
                    className="flex w-full min-w-0 cursor-pointer items-start gap-2 bg-transparent p-0 text-left"
                    onClick={() => setExpanded((current) => !current)}
                    aria-expanded={expanded}
                >
                    {row}
                </button>
            ) : (
                <div className="flex items-start gap-2">{row}</div>
            )}

            {details && expanded ? <div className="mt-1 min-w-0 max-w-full overflow-hidden">{details}</div> : null}
        </div>
    )
})

ToolMessageCard.displayName = 'ToolMessageCard'
