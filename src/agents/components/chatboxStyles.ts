import type React from 'react'

export const COGCORE_CHATBOX_STYLE_ID = 'cogcore-chatbox-styles'

export const CHATBOX_ROOT_STYLE: React.CSSProperties = {
    display: 'flex',
    flexDirection: 'column',
    minHeight: 0,
    height: '100%',
    fontSize: 12,
    background: 'var(--chatbox-surface, #eef1f4)',
}

export const CHATBOX_COMPOSER_DOCK_STYLE: React.CSSProperties = {
    marginTop: 12,
    position: 'sticky',
    bottom: 0,
    paddingTop: 12,
    background: 'var(--chatbox-surface, #eef1f4)',
}

export function ensureCogCoreChatboxStyles(css: string) {
    if (typeof document === 'undefined') return
    if (document.getElementById(COGCORE_CHATBOX_STYLE_ID)) return
    const style = document.createElement('style')
    style.id = COGCORE_CHATBOX_STYLE_ID
    style.textContent = css
    document.head.appendChild(style)
}
