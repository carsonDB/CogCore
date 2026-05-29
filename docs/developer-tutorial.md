# CogCore Developer Tutorial

CogCore is a TypeScript runtime for building API-native agent applications. It is not tied to the MoBoard product name: app code should import it as `cog-core`.

This guide moves from a complete quick start to the architecture used by realistic products:

`ChatAgent` as the single user-facing agent, custom `WorkerAgent` instances for focused work, `CodeAgent` for sandboxed read/write actions, and internal `ApiAgent` calls that teach `CodeAgent` how to use host APIs exposed through `*.api.ts` entry files.

## 1. Quick Start: One Chat Agent, One Tool, One UI

Install or link the package as `cog-core`, then configure it once before constructing agents.

For the common case, configure one `llm` object. It unifies the provider instance, relay transport, credentials, and role models.

```ts
import {
	ChatAgent,
	Chatbox,
	OpenRouterProvider,
	cogCore,
} from 'cog-core'
import { z } from 'zod'

cogCore.configure({
	llm: {
		provider: new OpenRouterProvider(),
		baseUrl: '/ai',
		apiKey: userOrRelayCredential,
		roles: {
			chat: 'anthropic/claude-sonnet-4.6',
			execute: 'openai/gpt-5.4-mini',
			text: 'openai/gpt-5.4-mini',
		},
	},
})

const agent = new ChatAgent({
	namespace: 'workspace-assistant',
	persistence: true,
	systemPrompt: 'You help users work with the current workspace.',
})

agent.addTool({
	name: 'search_docs',
	description: 'Search workspace documents.',
	parameters: z.object({
		query: z.string().min(1),
	}).strict(),
	callback: async ({ query }) => {
		const matches = await searchWorkspaceDocs(query)
		return {
			forUser: `Found ${matches.length} document match${matches.length === 1 ? '' : 'es'}.`,
			forAI: {
				query,
				matches: matches.map((doc) => ({
					id: doc.id,
					title: doc.title,
					excerpt: doc.excerpt,
				})),
			},
		}
	},
})

export function AssistantPanel() {
	return (
		<Chatbox
			agent={agent}
			placeholder="Ask about this workspace..."
		/>
	)
}
```

You can also call the agent without the React UI:

```ts
agent.onUpdate((messages) => renderMessages(messages))
agent.onStream((update) => {
	if (update.status === 'delta') renderStreamingText(update.text)
})

const reply = await agent.sendUserMessage('Find the launch checklist and summarize it.')
console.log(reply.resultText)
```

`Chatbox` is the default React chat UI. It is optional. The runtime API works without React through `onUpdate`, `onStream`, `sendUserMessage`, `stop`, and `clear`.

## 2. LLM Config: Simple to Advanced

CogCore treats model role, provider, and transport settings as one `llm` concept.

- Role: what the model is used for, such as `chat`, `execute`, or `text`.
- Provider: the code object that performs model requests.
- Transport: where and how a role reaches the provider, including relay URL, credentials, active model, and metadata.

Most applications use one provider instance, one relay endpoint, and three role models:

```ts
cogCore.configure({
	llm: {
		provider: new OpenRouterProvider(),
		baseUrl: '/ai',
		apiKey,
		roles: {
			chat: 'anthropic/claude-sonnet-4.6',
			execute: 'openai/gpt-5.4-mini',
			text: 'openai/gpt-5.4-mini',
		},
	},
})
```

Override a role when it needs a different provider route label, relay, credential, or full transport:

```ts
cogCore.configure({
	llm: {
		provider: new CompanyProvider(),
		baseUrl: '/ai',
		apiKey,
		roles: {
			chat: 'company-large-chat',
			execute: {
				model: 'company-code-execute',
				baseUrl: '/ai/execute',
			},
			text: {
				provider: 'company-fast-route',
				model: 'company-fast-text',
				transport: {
					baseUrl: '/ai/text',
					active: 'text',
					llms: [{
						id: 'text',
						provider: 'company-fast-route',
						model: 'company-fast-text',
					}],
				},
			},
		},
	},
})
```

CogCore intentionally has one runtime LLM configuration shape. Use `llm` for both the shortest common setup and advanced per-role overrides, so users do not have to learn separate model, provider, and transport concepts first and then migrate later.

Provider support currently centers on `OpenRouterProvider` and OpenRouter-compatible relay requests. Host applications own credential handling, relay policy, authorization, billing, and model selection. The provider boundary is intentionally small so additional providers can be added without changing agent, worker, tool, or code-execution APIs.

Agent constructors accept an optional `LLM` instance through `llm`. They do not accept provider, transport, or raw model arguments. In the common path, omit `llm`: `ChatAgent` uses the configured `chat` role, `WorkerAgent` and `CodeAgent` use `execute`, and internal text helpers use `text`. Pass `new LLM('chat' | 'execute' | 'text')` or `new LLM(model, systemPrompt, options)` only when a host needs a bespoke instance.

## 3. ChatAgent: The Single User-Facing Agent

A product should normally have one `ChatAgent` for one visible assistant conversation. This is the stateful entry agent: it owns user-visible history, chat UI state, recall, persistence, assets, and top-level orchestration.

Do not model parent/child chat relationships with multiple `ChatAgent`s. Use stateless `WorkerAgent` subagents for delegated work.

Use the chat agent to:

- Own the conversation and UI state.
- Decide which top-level tool to call.
- Persist user-visible history.
- Hold shared asset storage.
- Delegate complex work to `WorkerAgent` or `CodeAgent`.

Both main send APIs return promises:

```ts
await agent.sendUserMessage('User-visible chat turn')
await agent.sendInstruction('Programmatic one-off instruction')
```

Use `sendUserMessage` for chat UI. It appends the pending user message immediately, prepares recall context, tracks latest-turn stats, and supports retry flows.

Use `sendInstruction` for non-UI or internal calls where you want one instruction run without the user-message-first behavior.

Useful runtime fields:

- `agent.messages`: normalized chat history.
- `agent.state.status`: request, stream, tool, idle, and related states.
- `agent.state.streamText`: current streamed assistant text.
- `agent.state.toolState`: current tool progress.
- `agent.getLatestTurnStats()`: latest turn tokens and cost.
- `agent.stop()`: abort the active run.
- `agent.clear()`: reset state and owned stores.

## 4. Tools: The Boundary Between AI and Product APIs

Tools are application capabilities. Keep them typed, explicit, and authorized by the host app.

```ts
agent.addTool({
	name: 'create_task',
	description: 'Create a task in the current project.',
	parameters: z.object({
		title: z.string().min(1),
		dueDate: z.string().optional(),
	}).strict(),
	callback: async ({ title, dueDate }, { stopSignal, setToolState }) => {
		setToolState({ forUser: 'Creating task...', path: ['create_task'] })
		const task = await tasksApi.createTask({ title, dueDate }, { signal: stopSignal })
		return {
			forUser: `Created task "${task.title}".`,
			forAI: {
				id: task.id,
				title: task.title,
				dueDate: task.dueDate,
			},
			written: [{ operation: 'add', name: task.title }],
		}
	},
})
```

Tool return shape:

- `forUser`: short human-readable status.
- `forAI`: structured JSON-serializable result for future reasoning.
- `written`: optional list of product objects added, edited, or removed.
- `assets`: optional stored files or images produced by the tool.

## 5. Shared Assets Across Agents

The top-level chat agent and all delegated agents should share assets when they collaborate on images, files, screenshots, or generated media.

```ts
import { AgentAssetStore, ChatAgent } from 'cog-core'

const assetStore = new AgentAssetStore({
	namespace: `project:${projectId}:assets`,
	persistence: true,
})

const chatAgent = new ChatAgent({
	namespace: `project:${projectId}:chat`,
	persistence: true,
	assetStore,
})
```

Pass `chatAgent.assetStore` into worker agents or code agents:

```ts
const codeAgent = new CodeAgent({
	api,
	assetStore: chatAgent.assetStore,
})
```

This lets the chat UI display assets produced by child agents, and lets future model turns refer to saved asset names.

## 6. WorkerAgent: Focused Internal Agents

Use `WorkerAgent` for internal task agents. Workers are usually stateless: `persistence` defaults to `false`, they run a focused task, return structured output, and then can be discarded.

A worker should call `return({ response })` when done. `sendInstruction` returns that structured response directly, so callers do not need to call `getReturnedValue()` for normal flows.

```ts
import { WorkerAgent } from 'cog-core'
import { z } from 'zod'

class OutlineWorker extends WorkerAgent {
	constructor() {
		super({
			persistence: false,
			systemPrompt: 'Create concise product outlines. Always call return.',
		})

		this.onReturn({
			parameters: z.object({
				title: z.string().min(1),
				sections: z.array(z.object({
					heading: z.string().min(1),
					bullets: z.array(z.string()).min(1),
				})).min(1),
			}).strict(),
			callback: (response) => ({
				accepted: response.sections.length <= 8,
				forUser: 'Outline returned.',
				forAI: response,
			}),
		})
	}
}
```

The usual hierarchy is:

`ChatAgent -> custom WorkerAgent -> CodeAgent -> ApiAgent`

Workers can recursively call other workers when the task naturally splits into specialized stages.

## 7. Delegate from ChatAgent to WorkerAgent

Expose one top-level chat tool, then delegate the actual work.

```ts
agent.addTool({
	name: 'draft_outline',
	description: 'Draft a structured outline for a topic.',
	parameters: z.object({
		topic: z.string().min(1),
	}).strict(),
	callback: async ({ topic }, { setSubAgent }) => {
		const worker = new OutlineWorker()
		setSubAgent({ agent: worker, label: 'Outline Worker' })

		const result = await worker.sendInstruction(`Draft an outline for: ${topic}`)
		const outline = result.response

		return {
			forUser: 'Drafted an outline.',
			forAI: { outline },
			written: [{ operation: 'add', name: 'Outline' }],
		}
	},
})
```

`setSubAgent` attaches progress, stats, written items, assets, and stop behavior to the parent tool call.

## 8. CodeAgent: Sandboxed Read and Write Actions

Use `CodeAgent` when an agent needs to take action against a product API by writing JavaScript that runs in a sandbox. The sandbox is lightweight and browser-friendly: generated code is preflighted as JavaScript, checked against the available API schema/runtime guards, and executed through the browser's `Function` runtime inside the host-provided sandbox worker. It is intended for app-level automation, not for running untrusted local-system code in a heavy VM, Docker, or OS sandbox.

The caller provides:

- `api.entryPoint`: the sandbox API entry point name.
- `api.sandbox`: the worker factory that executes generated JavaScript.
- `api.apiSpec`: optional generated API spec loader or JSON.
- `api.runtimeSchemas`: optional runtime schema lookup.
- `buildApiPayload`: the product state or command payload passed to the sandbox.

```ts
import { CodeAgent, type CodeAgentApiConfig } from 'cog-core/codeAgent'

const api: CodeAgentApiConfig = {
	entryPoint: 'slides',
	sandbox: createSlideSandboxWorker,
	apiSpec: () => import('./generated/api-specs/slides.json'),
	runtimeSchemas: slideRuntimeSchemas,
}

const codeAgent = new CodeAgent({
	api,
	assetStore: chatAgent.assetStore,
	buildApiPayload: {
		deckId,
		selectedSlideIndex,
	},
})
```

Read without mutating:

```ts
const report = await codeAgent.readCode(
	'Inspect the selected slide and list text boxes that look like titles.',
	currentCode,
)
```

Write or edit code:

```ts
const nextCode = await codeAgent.writeCode(
	'Change the selected slide title to "Q3 Launch Plan".',
	currentCode,
	async (candidateCode) => {
		await verifySlideEdit(candidateCode)
	},
)
```

Generate and execute against a payload:

```ts
const { code, result } = await codeAgent.getCodeExecutionResult({
	instruction: 'Add a summary textbox to the selected slide.',
	payload: { deckId, selectedSlideIndex },
	originalCode: currentCode,
	mode: 'write',
})
```

Inside a product-specific worker, `CodeAgent` is usually the agent that actually performs read/write work. The user-facing `ChatAgent` should not call `ApiAgent` directly.

## 9. How CodeAgent Uses ApiAgent

`CodeAgent` has an internal `explore_api` tool. When learned skills and current context are not enough, it creates an `ApiAgent` for the configured entry point, asks a focused API question, and feeds the answer back into the coding run.

That means application code normally does this:

```ts
const codeAgent = new CodeAgent({
	api,
	buildApiPayload,
	assetStore,
})
const nextCode = await codeAgent.writeCode(instruction, currentCode, testCode)
```

Application code usually does not do this:

```ts
const apiAgent = await ApiAgent.create({ entryPoint: 'slides' })
```

Direct `ApiAgent` usage is still useful for debugging, documentation tools, or developer-facing API search, but it is not the normal product action path.

## 10. Build the AI API Surface with `*.api.ts`

The AI-facing API surface should live in explicit entry files named like:

- `slideAgent.api.ts`
- `frameAgent.api.ts`
- `pluginAgent.api.ts`

These files should export the public functions, classes, types, and JSDoc that the agent is allowed to know. Keep implementation details outside the API entry where possible.

Example:

```ts
/**
 * AI-safe slide editing API.
 */
export interface SlideEditorApi {
	getSelectedSlide(): Slide
	updateText(elementId: string, text: string): void
	addTextbox(args: { text: string; left: number; top: number; width: number; height: number }): void
}

export type Slide = {
	id: string
	index: number
	elements: SlideElement[]
}

export type SlideElement = {
	id: string
	kind: 'text' | 'image' | 'shape'
	name?: string
	text?: string
}
```

The generated API spec is used by `ApiAgent`, and `CodeAgent` calls `ApiAgent` internally when it needs exact API contracts.

## 11. Generate API Specs

Add an app-local script. The host app owns its API entry files and generated specs.

```json
{
  "scripts": {
    "build:api-specs": "cog-core build-api-specs --root .. --entry slide-addin/src/agents/slideAgent.api.ts --outDir slide-addin/src/generated/api-specs"
  }
}
```

Run it after changing any `*.api.ts` file:

```bash
pnpm build:api-specs
```

For multiple entries:

```json
{
  "scripts": {
    "build:api-specs": "cog-core build-api-specs --root .. --entry web-app/src/automation/frameAgent.api.ts --entry web-app/src/plugin/pluginAgent.api.ts --outDir web-app/src/generated/api-specs"
  }
}
```

Register generated specs during app startup:

```ts
cogCore.registerApiSpec('slides', async () => {
	return await import('./generated/api-specs/slideAgent.json')
})
```

Or pass a spec loader directly to `CodeAgent`:

```ts
const api = {
	entryPoint: 'slides',
	sandbox: createSlideSandboxWorker,
	apiSpec: () => import('./generated/api-specs/slideAgent.json'),
}
```

## 12. Advanced ChatAgent Usage

These are not separate chat-agent types. They are extra capabilities on the one user-facing `ChatAgent`.

```ts
import { ChatAgent, LLM } from 'cog-core'

const agent = new ChatAgent({
	llm: new LLM('chat', '', {
		reasoning: { enabled: true, max_tokens: 1024 },
		max_tokens: 8192,
	}),
	namespace: `project:${projectId}:assistant`,
	persistence: true,
	plan: true,
	media: true,
	search: true,
	maxTurnTokens: 120_000,
	maxToolCalling: 30,
	systemPrompt: [
		'You are the project assistant.',
		'Prefer product APIs over guesses.',
		'Ask before destructive writes.',
	].join('\n'),
	versionControl: {
		getSnapshot: () => editor.captureSnapshot(),
		restoreSnapshot: (snapshot) => editor.restoreSnapshot(snapshot),
	},
})
```

Use `versionControl` before allowing tools to mutate product state. It lets the UI restore the latest user-turn snapshot:

```ts
if (agent.canRestoreLatestUserTurnSnapshot()) {
	await agent.restoreLatestUserTurnSnapshot()
}
```

Use `media` and `search` only when the product has a reason to expose media or web research tools.

## 13. Minimal Testing Advice

A full testing chapter is not necessary for onboarding, but agent apps should use fake providers in unit tests. Do not hit real model services from normal tests.

```ts
class TestProvider extends Provider {
	readonly id = 'test'

	async chatCompletion() {
		return new Response(JSON.stringify({
			id: 'test',
			model: 'test-model',
			object: 'chat.completion',
			created: 0,
			choices: [{
				index: 0,
				message: { role: 'assistant', content: 'ok' },
				finish_reason: 'stop',
			}],
			usage: { prompt_tokens: 1, completion_tokens: 1, cached_tokens: 0, cost: 0 },
		}))
	}
}
```

For most app tests, focus on tool callback behavior, worker return validation, generated code verification, and API-spec generation.
