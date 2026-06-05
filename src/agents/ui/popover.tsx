import * as React from 'react'
import * as PopoverPrimitive from '@radix-ui/react-popover'

import { cn } from './utils.js'

const Popover = PopoverPrimitive.Root
const PopoverTrigger = PopoverPrimitive.Trigger

const PopoverContent = React.forwardRef<
	React.ElementRef<typeof PopoverPrimitive.Content>,
	React.ComponentPropsWithoutRef<typeof PopoverPrimitive.Content>
>(({ className, align = 'center', sideOffset = 8, avoidCollisions = true, collisionPadding = 8, ...props }, ref) => (
	<PopoverPrimitive.Portal>
		<PopoverPrimitive.Content
			ref={ref}
			align={align}
			sideOffset={sideOffset}
			avoidCollisions={avoidCollisions}
			collisionPadding={collisionPadding}
			className={cn(
				'z-50 w-96 max-w-[90vw] max-h-[80vh] overflow-auto rounded-md border bg-popover p-4 text-popover-foreground shadow-md outline-none data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95',
				className,
			)}
			style={{
				width: 'min(24rem, 90vw)',
				maxHeight: '80vh',
				overflow: 'auto',
				borderRadius: 12,
				border: '1px solid var(--border, #d4d4d8)',
				background: 'var(--popover, #ffffff)',
				color: 'var(--popover-foreground, #111827)',
				padding: 16,
				boxShadow: '0 16px 40px rgba(0, 0, 0, 0.12)',
				...(props.style ?? {}),
			}}
			{...props}
		/>
	</PopoverPrimitive.Portal>
))
PopoverContent.displayName = PopoverPrimitive.Content.displayName

export { Popover, PopoverContent, PopoverTrigger }
