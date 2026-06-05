import * as React from 'react'
import * as DialogPrimitive from '@radix-ui/react-dialog'
import { X } from 'lucide-react'

import { cn } from './utils.js'

function hasChildOfType(children: React.ReactNode, types: Set<unknown>): boolean {
	let found = false
	React.Children.forEach(children, (child) => {
		if (found || !React.isValidElement(child)) return
		if (types.has(child.type)) {
			found = true
			return
		}
		const nested = (child.props as { children?: React.ReactNode } | undefined)?.children
		if (nested && hasChildOfType(nested, types)) found = true
	})
	return found
}

const Dialog = DialogPrimitive.Root
const DialogTrigger = DialogPrimitive.Trigger

const DialogPortal = ({ className, children, ...props }: DialogPrimitive.DialogPortalProps & { className?: string }) => (
	<DialogPrimitive.Portal {...props}>
		<div className={cn('fixed inset-0 z-50 flex items-center justify-center', className)}>{children}</div>
	</DialogPrimitive.Portal>
)
DialogPortal.displayName = DialogPrimitive.Portal.displayName

const DialogOverlay = React.forwardRef<React.ElementRef<typeof DialogPrimitive.Overlay>, React.ComponentPropsWithoutRef<typeof DialogPrimitive.Overlay>>(({ className, ...props }, ref) => (
	<DialogPrimitive.Overlay ref={ref} className={cn('fixed inset-0 z-50 bg-black/50 backdrop-blur-sm', className)} style={{ background: 'rgba(0, 0, 0, 0.5)', ...(props.style ?? {}) }} {...props} />
))
DialogOverlay.displayName = DialogPrimitive.Overlay.displayName

const DialogTitle = React.forwardRef<React.ElementRef<typeof DialogPrimitive.Title>, React.ComponentPropsWithoutRef<typeof DialogPrimitive.Title>>(({ className, ...props }, ref) => (
	<DialogPrimitive.Title ref={ref} className={cn('text-lg font-semibold leading-none tracking-tight', className)} {...props} />
))
DialogTitle.displayName = DialogPrimitive.Title.displayName

const DialogDescription = React.forwardRef<React.ElementRef<typeof DialogPrimitive.Description>, React.ComponentPropsWithoutRef<typeof DialogPrimitive.Description>>(({ className, ...props }, ref) => (
	<DialogPrimitive.Description ref={ref} className={cn('text-sm text-muted-foreground', className)} {...props} />
))
DialogDescription.displayName = DialogPrimitive.Description.displayName

type DialogContentProps = React.ComponentPropsWithoutRef<typeof DialogPrimitive.Content> & {
	backdrop?: boolean
}

const DialogContent = React.forwardRef<React.ElementRef<typeof DialogPrimitive.Content>, DialogContentProps>(({ className, children, backdrop = true, onInteractOutside, ...props }, ref) => {
	const hasTitle = hasChildOfType(children, new Set([DialogTitle, DialogPrimitive.Title]))
	const hasDescription = hasChildOfType(children, new Set([DialogDescription, DialogPrimitive.Description]))
	const ariaLabel = (props as { [k: string]: unknown })['aria-label']
	const fallbackTitle = typeof ariaLabel === 'string' && ariaLabel.trim() ? ariaLabel : 'Dialog'

	return (
		<DialogPortal>
			{backdrop ? <DialogOverlay /> : null}
			<DialogPrimitive.Content
				ref={ref}
				onInteractOutside={(event) => {
					if (backdrop === false) event.preventDefault()
					onInteractOutside?.(event)
				}}
				className={cn(
					'fixed z-50 grid w-full max-w-lg gap-4 rounded-lg border bg-background p-6 shadow-lg duration-200 data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95',
					className,
				)}
				style={{
					width: 'min(100%, 32rem)',
					maxWidth: '32rem',
					gap: 16,
					borderRadius: 16,
					border: '1px solid var(--border, #d4d4d8)',
					background: 'var(--background, #ffffff)',
					padding: 24,
					boxShadow: '0 16px 40px rgba(0, 0, 0, 0.18)',
					...(props.style ?? {}),
				}}
				{...props}
				aria-describedby={hasDescription ? (props as { [k: string]: unknown })['aria-describedby'] as string | undefined : undefined}
			>
				{hasTitle ? null : <DialogPrimitive.Title className="sr-only">{fallbackTitle}</DialogPrimitive.Title>}
				{children}
				<DialogPrimitive.Close className="absolute right-4 top-4 rounded-sm opacity-70 ring-offset-background transition-opacity hover:opacity-100 focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2 disabled:pointer-events-none data-[state=open]:bg-accent data-[state=open]:text-muted-foreground">
					<X className="h-4 w-4" />
					<span className="sr-only">Close</span>
				</DialogPrimitive.Close>
			</DialogPrimitive.Content>
		</DialogPortal>
	)
})
DialogContent.displayName = DialogPrimitive.Content.displayName

const DialogHeader = ({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) => (
	<div className={cn('flex flex-col space-y-1.5 text-center sm:text-left', className)} {...props} />
)
DialogHeader.displayName = 'DialogHeader'

const DialogFooter = ({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) => (
	<div className={cn('flex flex-col-reverse sm:flex-row sm:justify-end sm:space-x-2', className)} {...props} />
)
DialogFooter.displayName = 'DialogFooter'

const DialogClose = DialogPrimitive.Close

export { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogOverlay, DialogPortal, DialogTitle, DialogTrigger }
