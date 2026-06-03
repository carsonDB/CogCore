import { WorkerAgent } from './workerAgent'
import type { AgentConfig } from './agent'
import type { AgentSkillDraft } from './agentSkillStore'
import {
	buildSkillDistillPrompt,
	DISTILL_AGENT_SYSTEM_PROMPT,
	type AgentSkillDistillInput,
	type DistilledSkillResponse,
	distilledSkillSchema,
	normalizeDistilledSkillItem,
} from './agentSkillDistill'

export class DistillAgent extends WorkerAgent {
	constructor(args: Pick<AgentConfig, 'cog' | 'session' | 'llm'> = {}) {
		super({
			llm: args.llm ?? args.cog?.llm('text'),
			cog: args.cog,
			session: args.session,
			systemPrompt: DISTILL_AGENT_SYSTEM_PROMPT,
			persistence: false,
			media: false,
			debug: false,
		})
		this.onReturn({
			parameters: distilledSkillSchema,
			callback: (response) => ({
				accepted: true,
				forUser: 'Skills distilled.',
				forAI: { ok: true, kind: 'return', response },
			}),
		})
	}

	async distill(args: AgentSkillDistillInput): Promise<AgentSkillDraft[]> {
		this.clear()
		await this.sendInstruction(buildSkillDistillPrompt(args))
		const response = this.getReturnedValue<DistilledSkillResponse>()
		const items = Array.isArray(response?.items) ? response.items : []
		return items.map((item) => normalizeDistilledSkillItem(args, item))
	}
}
