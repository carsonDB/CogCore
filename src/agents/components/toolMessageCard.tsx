import React from 'react'
import { IoAlertCircleOutline, IoCheckmarkCircleOutline } from 'react-icons/io5'
import { getTextFlowStyle, TEXT_FLOW_KEYFRAMES } from './textFlowStyle'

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

    const hasStatusIcon = status === 'running' || status === 'success' || status === 'failure'
    const statusClass = status === 'failure' ? 'text-destructive' : status === 'running' ? 'text-sky-700' : 'text-emerald-700'
    const marginLeftPx = Math.max(0, Math.floor(indentLevel)) * 8
    const lineText = subLabel ? `${label} / ${subLabel}` : label
    const runningTextStyle = status === 'running' ? getTextFlowStyle(lineText) : undefined

    return (
        <div
            ref={ref}
            className={[
                'w-full min-w-0 max-w-full overflow-hidden border-l border-slate-300/80 py-1 pl-2 pr-1 text-slate-700',
                className,
            ].filter(Boolean).join(' ')}
            style={marginLeftPx > 0 ? { marginLeft: `${marginLeftPx}px`, width: `calc(100% - ${marginLeftPx}px)` } : undefined}
        >
            {status === 'running' ? <style>{TEXT_FLOW_KEYFRAMES}</style> : null}
            <div className="flex items-start gap-2">
                {hasStatusIcon ? (
                    <span
                        className={[
                            'inline-flex items-center flex-shrink-0 pt-[1px]',
                            statusClass,
                        ].join(' ')}
                        aria-label={status === 'running' ? 'Running' : (status === 'failure' ? 'Failed' : 'Succeeded')}
                    >
                        {status === 'running'
                            ? <span className="inline-block h-3.5 w-3.5 animate-spin rounded-full border-2 border-sky-500 border-t-transparent" />
                            : (status === 'failure' ? <IoAlertCircleOutline size={16} /> : <IoCheckmarkCircleOutline size={16} />)
                        }
                    </span>
                ) : null}

                <div className="min-w-0 flex-1 overflow-hidden">
                    <span
                        className={[
                            'inline-block max-w-full truncate whitespace-nowrap align-top text-[11px] leading-snug',
                            status === 'running' ? 'font-medium text-transparent bg-clip-text' : '',
                        ].join(' ')}
                        style={runningTextStyle}
                    >
                        {lineText}
                    </span>
                </div>

                {rightSlot ? <div className="flex items-center gap-2 flex-shrink-0">{rightSlot}</div> : null}
            </div>

            {details ? <div className="mt-1 min-w-0 max-w-full overflow-hidden">{details}</div> : null}
        </div>
    )
})

ToolMessageCard.displayName = 'ToolMessageCard'
