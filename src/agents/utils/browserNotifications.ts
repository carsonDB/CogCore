type BrowserNotificationLike = {
	requestPermission?: () => Promise<NotificationPermission>
	permission?: NotificationPermission
	new(title: string, options?: NotificationOptions): Notification
}

function getBrowserNotification(): BrowserNotificationLike | null {
	if (typeof window === 'undefined') return null
	const notificationCtor = window.Notification as BrowserNotificationLike | undefined
	return notificationCtor ?? null
}

export function isDocumentVisible(): boolean {
	if (typeof document === 'undefined') return true
	if (typeof document.visibilityState === 'string') return document.visibilityState === 'visible'
	if (typeof document.hidden === 'boolean') return !document.hidden
	return true
}

export async function primeHiddenTabNotifications(): Promise<NotificationPermission | 'unsupported'> {
	const notificationCtor = getBrowserNotification()
	if (!notificationCtor) return 'unsupported'
	const permission = notificationCtor.permission
	if (permission === 'granted' || permission === 'denied') return permission
	if (typeof notificationCtor.requestPermission !== 'function') return permission ?? 'default'
	try {
		return await notificationCtor.requestPermission()
	} catch {
		return notificationCtor.permission ?? 'default'
	}
}

export function notifyWhenHidden(args: { title: string; body?: string; tag?: string }): boolean {
	if (isDocumentVisible()) return false
	const notificationCtor = getBrowserNotification()
	if (!notificationCtor || notificationCtor.permission !== 'granted') return false
	const title = String(args.title ?? '').trim()
	if (!title) return false
	const body = String(args.body ?? '').trim()
	new notificationCtor(title, {
		body: body || undefined,
		tag: String(args.tag ?? '').trim() || undefined,
	})
	return true
}
