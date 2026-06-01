import { z } from 'zod'

import type { AgentBase, AgentBackend } from './agent'
import type { ChatMessage, PlanStep, ToolState } from './chatTypes'
import { LLM } from './llm'
import { getConfiguredMedia } from './mediaConfig'

type PlanningAgent = AgentBase & {
	updatePlanState: (planSteps?: PlanStep[], currentPlanStep?: number) => void
}

export function registerPlanningTools(agent: PlanningAgent): void {
	agent.addTool({
		name: 'plan',
		description: 'Create a structured plan or outline with a list of steps.',
		parameters: z.object({
			steps: z.array(z.object({
				title: z.string().min(1, 'step title is required'),
				description: z.string().optional(),
			})).min(1, 'at least one step is required'),
		}),
		callback: ({ steps }) => {
			const planSteps = steps.map(s => ({ title: s.title, description: s.description ?? '', completed: false }))
			agent.updatePlanState(planSteps, 0)
			const planText = steps.map((s, i) => `${i + 1}. ${s.title}${s.description ? ': ' + s.description : ''}`).join('\n')
			const forUser = `Plan created with ${steps.length} step${steps.length !== 1 ? 's' : ''}:\n${planText}`
			return {
				forUser,
				forAI: { created: true, steps: steps.map(s => ({ title: s.title, description: s.description ?? '' })) },
			}
		},
	})

	agent.addTool({
		name: 'update_plan_step',
		description: 'Update the current plan step index. Use this to mark progress through a plan.',
		parameters: z.object({
			step_index: z.number().int().min(0, 'step_index must be non-negative'),
		}),
		callback: ({ step_index }) => {
			if (agent.state.planSteps) {
				const maxIndex = agent.state.planSteps.length - 1
				const validIndex = Math.min(Math.max(0, step_index), maxIndex)
				const updatedSteps = [...agent.state.planSteps]
				for (let i = 0; i <= validIndex; i++) {
					if (updatedSteps[i]) {
						updatedSteps[i] = { ...updatedSteps[i]!, completed: true }
					}
				}
				agent.updatePlanState(updatedSteps, validIndex)
			}
			return {
				forUser: `Plan step updated to ${step_index + 1}`,
				forAI: { updated: true },
			}
		},
	})
}


function buildResearchToolStateFromMessages(messages: ChatMessage[], setToolState: (state?: ToolState | null) => void): void {
	for (let i = messages.length - 1; i >= 0; i -= 1) {
		const message = messages[i]
		if (message?.role !== 'assistant') continue
		const content = String(message.content ?? '').trim()
		if (!content) continue
		setToolState({ forUser: content, path: ['researchAgent'] })
		return
	}
}

export function registerDefaultTools(agent: AgentBase, backend?: AgentBackend, args?: { media?: boolean; search?: boolean }): void {
	const media = args?.media ? getConfiguredMedia() : undefined
	const search = Boolean(args?.search)

	if (search) {
		agent.addTool({
			name: 'research_agent',
			description: [
				'Delegate internet research to Research Agent.',
				'Use this when you need web-aware factual research or current information.',
				'Provide a concrete research instruction and any relevant context so Research Agent can respond directly.',
			].join('\n'),
			parameters: z.object({
				instruction: z.string().min(1, 'instruction is required'),
				context: z.string().min(1, 'context must be non-empty').optional(),
			}),
			callback: async ({ instruction, context }, { setToolState, setSubAgent }) => {
				const researchInstruction = String(instruction ?? '').trim()
				const researchContext = String(context ?? '').trim() || undefined
				setToolState({ forUser: 'Delegating to Research Agent...', path: ['researchAgent'] })

				const { ResearchAgent, buildResearchAgentInstruction } = await import('./researchAgent')
				const researchAgent = new ResearchAgent({})
				setSubAgent?.({ agent: researchAgent, label: 'Research Agent' })

				const offUpdate = researchAgent.onUpdate((messages) => {
					buildResearchToolStateFromMessages(messages, setToolState)
				})

				try {
					researchAgent.clear()
					const { resultText } = await researchAgent.sendInstruction(buildResearchAgentInstruction({
						instruction: researchInstruction,
						context: researchContext,
					}))
					const reply = String(resultText ?? '').trim()

					return {
						forUser: reply ? `Research agent response:\n${reply}` : 'Research agent returned no response.',
						forAI: {
							instruction: researchInstruction,
							context: researchContext,
							reply: reply || undefined,
						},
					}
				} finally {
					offUpdate()
				}
			},
		})
	}

	if (media && backend) {
		agent.addTool({
			name: 'media_agent',
			description: [
				'Delegate media creation, image editing, or asset fetching to Media Agent.',
				'Use this when you need to generate an image, edit a saved image by name, search stock images, or download a remote asset into chat storage.',
				'Provide a concrete instruction and any relevant context so Media Agent can choose between draw_image, edit_image, search_stock_images, and fetch_asset.',
			].join('\n'),
			parameters: z.object({
				instruction: z.string().min(1, 'instruction is required'),
				context: z.string().min(1, 'context must be non-empty').optional(),
			}),
			callback: async ({ instruction, context }, { setToolState, setSubAgent }) => {
				const mediaInstruction = String(instruction ?? '').trim()
				const mediaContext = String(context ?? '').trim() || undefined
				setToolState({ forUser: 'Delegating to Media Agent...', path: ['mediaAgent'] })

				const { MediaAgent, buildMediaAgentInstruction, getLatestMediaAgentToolResult } = await import('./mediaAgent')
				const mediaAgent = new MediaAgent({
					llm: new LLM(agent.llm.model, '', {
						reasoning: agent.llm.reasoning || undefined,
						maxTokens: agent.llm.maxTokens,
						transport: agent.llm.transportConfig,
					}),
					assetBackend: backend,
					media,
				})
				setSubAgent?.({ agent: mediaAgent, label: 'Media Agent' })

				const offUpdate = mediaAgent.onUpdate((messages) => {
					const latestTool = getLatestMediaAgentToolResult(messages)
					const latestToolText = String(latestTool?.forUser ?? '').trim()
					if (latestToolText) {
						setToolState({ forUser: latestToolText, path: ['mediaAgent'] })
						return
					}

					for (let i = messages.length - 1; i >= 0; i -= 1) {
						const message = messages[i]
						if (message?.role === 'assistant') {
							const content = String(message.content ?? '').trim()
							if (content) {
								setToolState({ forUser: content, path: ['mediaAgent'] })
								return
							}
						}
					}
				})

				try {
					mediaAgent.clear()
					const { resultText } = await mediaAgent.sendInstruction(buildMediaAgentInstruction({
						instruction: mediaInstruction,
						context: mediaContext,
					}))
					const latestTool = getLatestMediaAgentToolResult(mediaAgent.messages)
					const latestToolText = String(latestTool?.forUser ?? '').trim()
					const reply = String(resultText ?? '').trim()
					const forUser = [
						latestToolText,
						// reply && reply !== latestToolText ? `Media agent response:\n${reply}` : '',
					].filter(Boolean).join('\n\n') || 'Media agent returned no response.'

					return {
						forUser,
						forAI: {
							instruction: mediaInstruction,
							context: mediaContext,
							reply: reply || undefined,
							result: latestTool?.forAI,
						},
						assets: latestTool?.assets,
					}
				} finally {
					offUpdate()
				}
			},
		})
	}
}


