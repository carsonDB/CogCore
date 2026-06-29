# CogCore Developer Tutorial

CogCore is a TypeScript runtime for building API-native agent applications. App code imports it from the published npm package, `cog-core`.

This guide targets the CogCore 0.3 public API and moves from a complete quick start to the architecture used by realistic products:

`ChatAgent` as the single user-facing agent, configured `WorkerAgent` instances for focused work, `CodeAgent` for sandboxed read/write actions, and internal `ApiAgent` calls that teach `CodeAgent` how to use host APIs exposed through `*.api.ts` entry files.

The default style is composition: instantiate agents and configure them with constructor options, `addTool(...)`, `onInitialContext(...)`, and `onReturn(...)`. Inheritance is covered later as an optional technique for applications that need reusable custom agent types or protected method overrides.

## 1. Quick Start: One Chat Agent, One Tool, One UI

Install the package:

```bash
npm install cog-core
```

Create a local runtime, create one chat agent, and add tools from your app. CogCore has no built-in app relay URL; browser apps usually route model requests through a host relay such as `/ai`.

```ts
import {
	ChatAgent,
	Chatbox,
	createCogCore,
} from 'cog-core'
import { z } from 'zod'

const cog = createCogCore({
	llm: {
		transport: { baseUrl: '/ai' },
		roles: {
			chat: { provider: 'openrouter', model: 'anthropic/claude-sonnet-4.6' },
			worker: { provider: 'openrouter', model: 'openai/gpt-5.4-mini' },
		},
	},
})

const agent = new ChatAgent({
	cog,
	namespace: 'workspace-assistant',
	persistence: true,
	systemPrompt: 'You help users work with the current workspace.',
})

agent.onInitialContext(async ({ instruction, stopSignal, setToolState }) => {
	setToolState({ forUser: 'Loading workspace context...', path: ['workspace'] })
	const workspace = await loadWorkspaceSummary({ instruction, signal: stopSignal })
	return {
		context: [
			`Workspace: ${workspace.name}`,
			`Current project: ${workspace.projectName}`,
			`Selected document: ${workspace.selectedDocumentTitle ?? 'none'}`,
		].join('\n'),
	}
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

The relay endpoint is your application code. It should authenticate the user, apply your model policy, attach provider credentials server-side, and forward the request to the model provider.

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

`onInitialContext(...)` runs once, before the first instruction handled by that agent. Hooks run in registration order and can return `context`, `images`, `imageDetail`, or a replacement `instruction`. Returned context is merged with caller-provided first-turn context by default. Return `replaceContext: true` only when the hook intentionally replaces earlier context.

Use initial context for workspace metadata, the initial selection, or other state that should be loaded lazily when the conversation begins. For data that changes every turn, pass context to `sendUserMessage(...)` or `sendInstruction(...)`, or expose a tool that reads current application state.

## 2. Runtime Config: Simple to Advanced

CogCore separates model generation, retrieval embeddings, and media services. There is intentionally no default app AI service endpoint inside the package.

- Role: what the model is used for, such as `chat`, `worker`, `code`, `text`, or an application-defined name.
- Provider: the code object that performs model requests for a provider protocol.
- Transport: routing configuration, including relay URL, active model, request credential, and metadata.
- Embedding: retrieval configuration or callback used by `Retrieval` and related search helpers.
- Media: optional callbacks used by media-capable agents.

Only `chat` is required. Add optional roles when a task benefits from a specialized model:

```ts
const cog = createCogCore({
	llm: {
		provider: new OpenRouterProvider(),
		transport: { baseUrl: '/ai', apiKey },
		roles: {
			chat: { provider: 'openrouter', model: 'anthropic/claude-sonnet-4.6' },
			worker: { provider: 'openrouter', model: 'openai/gpt-5.4-mini' },
			code: { provider: 'openrouter', model: 'openai/gpt-5.4-mini' },
			text: { provider: 'openrouter', model: 'openai/gpt-5.4-mini' },
			reviewer: { provider: 'openrouter', model: 'openai/gpt-5.4-mini' },
		},
	},
	embedding: {
		baseUrl: '/ai',
		apiKey,
	},
})
```

If `OpenRouterProvider` has an `apiKey` and no transport `baseUrl`, it calls OpenRouter directly. If the active transport has `baseUrl`, the provider sends the relay request shape to that endpoint. In other words: provider chooses request format; transport chooses where the request goes.

Direct OpenRouter setup is just the provider credential with no transport endpoint:

```ts
const cog = createCogCore({
	llm: {
		provider: new OpenRouterProvider({ apiKey }),
		roles,
	},
})
```

Override a role when it needs a different provider route label, relay, credential, or full transport:

```ts
const cog = createCogCore({
	llm: {
		provider: new CompanyProvider({ apiKey }),
		transport: { baseUrl: '/ai' },
		roles: {
			chat: {
				provider: 'company-chat-route',
				model: 'company-large-chat',
			},
			code: {
				provider: 'company-code-route',
				model: 'company-code-execute',
				transport: { baseUrl: '/ai/code' },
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
	embedding: {
		embed: async ({ model, contents, inputType, signal }) => {
			return await companyEmbeddings.embed({ model, contents, inputType, signal })
		},
	},
})
```

Provider support currently centers on `OpenRouterProvider`, direct OpenRouter requests, and OpenRouter-compatible relay requests. Host applications own credential handling, relay policy, authorization, billing, and model selection. The provider boundary is intentionally small so additional providers can be added without changing agent, worker, tool, retrieval, or code-execution APIs.

Agent constructors accept a local `cog` runtime and an optional `LLM` instance through `llm`. In the common path, pass `cog` and omit `llm`. Built-in agents use ordered fallback chains:

- `ChatAgent`: `chat`.
- `WorkerAgent`: `worker` -> `chat`.
- `CodeAgent`: `code` -> `worker` -> `chat`.
- Text helpers such as `ApiAgent`, `RecallAgent`, and `SkillAgent`: `text` -> `worker` -> `chat`.

The runtime exposes this behavior through one method: `cog.resolveLLM(['code', 'worker', 'chat'])`. It returns the configured `LLM`; `cog.getRole('name')` remains the strict metadata lookup when fallback is not wanted. Pass `new LLM(model, systemPrompt, options)` only when a host needs a bespoke instance.

### Optional: Bootstrap learned skills

Browser applications can persist learned agent skills in IndexedDB and optionally provide an app-owned seed dataset. This is useful when a new installation should begin with reusable product knowledge instead of an empty skill store.

```ts
const cog = createCogCore({
	llm: {
		transport: { baseUrl: '/ai' },
		roles,
	},
	embedding: {
		baseUrl: '/ai',
		provider: 'openrouter',
		model: 'openai/text-embedding-3-small',
	},
	skills: {
		maxItems: 10_000,
		seed: {
			load: async () => {
				const response = await fetch('/assets/skills.json')
				if (!response.ok) throw new Error(`Failed to load initial skills: ${response.status}`)
				return await response.json()
			},
		},
	},
})
```

The seed file is versioned at the dataset level while each skill keeps the normal minimal record format:

```json
{
	"version": 1,
	"items": [
		{
			"id": "code-agent\nworkspace\nwrite\nupdate title",
			"agentType": "code-agent",
			"entryPoint": "workspace",
			"mode": "write",
			"query": "update title",
			"skill": "Use document.title instead of replacing the whole document.",
			"createdAt": 1781798400000,
			"updatedAt": 1781798400000
		}
	]
}
```

CogCore initializes the IndexedDB skill store when it is empty or when the stored seed version differs from the loaded seed version. A version change replaces the skill store with the latest seed, after which seeded entries behave exactly like normally learned skills.

Skill lookup uses staged retrieval: exact matching first, cached fuzzy matching second, and semantic retrieval only as a fallback. Semantic vectors are stored in a generalized local embedding cache. The cache has one model label; changing the embedding model clears the cache automatically and rebuilds entries as needed.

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
import { ChatAgent } from 'cog-core'

const chatAgent = new ChatAgent({
	cog,
	namespace: `project:${projectId}:chat`,
	persistence: true,
})
```

Create worker agents through `subAgent(...)` inside parent tool callbacks. The child inherits the parent session, including the asset store:

```ts
callback: async ({ instruction }, { subAgent }) => {
	const codeAgent = subAgent(CodeAgent, { api })
	return await codeAgent.writeCode(instruction)
}
```

This lets the chat UI display assets produced by child agents, and lets future model turns refer to saved asset names without manual asset-store threading.

## 6. WorkerAgent: Focused Internal Agents

Use `WorkerAgent` for internal task agents. Workers are usually stateless: `persistence` defaults to `false`, they run a focused task, return structured output, and then can be discarded.

A worker should call `return({ response })` when done. `sendInstruction` returns that structured response directly, so callers do not need to call `getReturnedValue()` for normal flows.

```ts
import { WorkerAgent } from 'cog-core'
import { z } from 'zod'

const outlineWorker = new WorkerAgent({
	cog,
	llm: cog.resolveLLM(['outline', 'worker', 'chat']),
	systemPrompt: 'Create concise product outlines. Always call return.',
})

outlineWorker.onInitialContext(async ({ stopSignal }) => {
	const styleGuide = await loadOutlineStyleGuide({ signal: stopSignal })
	return { context: styleGuide }
})

outlineWorker.onReturn({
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

const result = await outlineWorker.sendInstruction('Draft an outline for the 0.3 release.')
console.log(result.response)
```

`resolveLLM` is also the extension point for product-specific workers: configure an `outline`, `reviewer`, or other custom role in `createCogCore`, then resolve it first and finish the fallback list with required `chat`.

The usual hierarchy is:

`ChatAgent -> WorkerAgent -> CodeAgent -> ApiAgent`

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
	callback: async ({ topic }, { subAgent }) => {
		const worker = subAgent(WorkerAgent, {
			systemPrompt: 'Create concise product outlines. Always call return.',
		})

		worker.onReturn({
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

`subAgent(...)` attaches progress, stats, written items, assets, session state, runtime config, and stop behavior to the parent tool call.

## 8. CodeAgent: Sandboxed Read and Write Actions

Use `CodeAgent` when an agent needs to take action against a product API by writing JavaScript that runs in a sandbox. The sandbox is lightweight and browser-friendly: generated code is preflighted as JavaScript, checked against the available API schema/runtime guards, and executed through the browser's `Function` runtime inside the host-provided sandbox worker. It is intended for app-level automation, not for running untrusted local-system code in a heavy VM, Docker, or OS sandbox.

The caller provides:

- `api.entryPoint`: the sandbox API entry point name.
- `api.sandbox`: the worker factory that executes generated JavaScript.
- `api.apiSpec`: optional generated API spec loader or JSON.
- `buildApiPayload`: the product state or command payload passed to the sandbox.

```ts
import { CodeAgent, type CodeAgentApiConfig } from 'cog-core/codeAgent'

const api: CodeAgentApiConfig = {
	entryPoint: 'documents',
	sandbox: createDocumentSandboxWorker,
	apiSpec: () => import('./generated/api-specs/documents.json'),
}

const codeAgent = new CodeAgent({
	cog,
	api,
	buildApiPayload: {
		documentId,
		selectionRange,
	},
})
```

Read without mutating:

```ts
const report = await codeAgent.readCode(
	'Inspect the selected section and list headings that need clearer wording.',
	currentCode,
)
```

Write or edit code:

```ts
const nextCode = await codeAgent.writeCode(
	'Change the selected heading to "Q3 Launch Plan".',
	currentCode,
	async (candidateCode) => {
		await verifyDocumentEdit(candidateCode)
	},
)
```

Generate and execute against a payload:

```ts
const { code, result } = await codeAgent.getCodeExecutionResult({
	instruction: 'Add a short summary paragraph below the selected heading.',
	payload: { documentId, selectionRange },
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
	cog,
	api,
	buildApiPayload,
})
const nextCode = await codeAgent.writeCode(instruction, currentCode, testCode)
```

Application code usually does not do this:

```ts
const apiAgent = await ApiAgent.create({ cog, entryPoint: 'documents' })
```

Direct `ApiAgent` usage is still useful for debugging, documentation tools, or developer-facing API search, but it is not the normal product action path.

## 10. Build the AI API Surface with `*.api.ts`

The AI-facing API surface should live in explicit entry files named like:

- `documents.api.ts`
- `tasks.api.ts`
- `assets.api.ts`

These files should define the public functions, classes, types, and JSDoc that the agent is allowed to know, then expose the runnable API through a default-exported `AgentIndex` class. Keep implementation details outside the API entry where possible.

Example:

```ts
import { AgentIndex } from 'cog-core/sandbox'

export type DocumentSection = {
	id: string
	heading?: string
	elements: DocumentElement[]
}

export type DocumentElement = {
	id: string
	kind: 'heading' | 'paragraph' | 'image' | 'table'
	name?: string
	text?: string
}

/**
 * Get the section currently selected by the user.
 */
export function getSelectedSection(): DocumentSection {
	return hostDocument.getSelectedSection()
}

/**
 * Replace text in one document element.
 */
export function updateText(elementId: string, text: string): void {
	hostDocument.updateText(elementId, text)
}

/**
 * Insert a paragraph after another element.
 */
export function insertParagraph(args: { afterElementId: string; text: string }): void {
	hostDocument.insertParagraph(args)
}

type DocumentAgentGlobals = {
	getSelectedSection: typeof getSelectedSection
	updateText: typeof updateText
	insertParagraph: typeof insertParagraph
}

export default class DocumentAgentIndex extends AgentIndex<
	Record<string, never>,
	DocumentAgentGlobals,
	{ ok: true }
> {
	buildAPI(): DocumentAgentGlobals {
		return {
			getSelectedSection,
			updateText,
			insertParagraph,
		}
	}

	toJSON() {
		return { ok: true as const }
	}
}
```

The API-spec generator reads the return type of `buildAPI()` to find the named globals available to sandboxed code. The generated API spec is used by `ApiAgent`, and `CodeAgent` calls `ApiAgent` internally when it needs exact API contracts.

## 11. Generate API Specs

Add an app-local script. The host app owns its API entry files and generated specs.

```json
{
  "scripts": {
    "build:api-specs": "cog-core build-api-specs --root . --entry src/agents/documents.api.ts --outDir src/generated/api-specs"
  }
}
```

Run it after changing any `*.api.ts` file:

```bash
npm run build:api-specs
```

For multiple entries:

```json
{
  "scripts": {
    "build:api-specs": "cog-core build-api-specs --root . --entry src/agents/documents.api.ts --entry src/agents/assets.api.ts --outDir src/generated/api-specs"
  }
}
```

Register generated specs during app startup:

```ts
cog.registerApiSpec('documents', async () => {
	return await import('./generated/api-specs/documents.json')
})
```

Or pass a spec loader directly to `CodeAgent`:

```ts
const api = {
	entryPoint: 'documents',
	sandbox: createDocumentSandboxWorker,
	apiSpec: () => import('./generated/api-specs/documents.json'),
}
```

## 12. Review, Verify, and Validate Gates

Review gates make agent operations safer and easier to trust. Put them at the boundary where the host app can inspect a proposed result before accepting it.

- For `ChatAgent`, delegate review to the user when a tool may make a meaningful product change.
- For `WorkerAgent`, use `onReturn(...)` callbacks to accept, reject, or summarize structured results before the parent agent continues.
- For `CodeAgent`, pass a verification callback to `writeCode(...)` or run generated code against a mock payload before applying it to real product state.

Use lightweight checks for low-risk reads and stronger validation for writes, destructive actions, billing-sensitive actions, or changes that are hard for the user to spot.

## 13. Advanced Agent Configuration

These are not separate chat-agent types. They are constructor options and hooks on the one user-facing `ChatAgent`.

```ts
import { ChatAgent, LLM } from 'cog-core'

const agent = new ChatAgent({
	cog,
	llm: new LLM('openai/gpt-5.4-mini', '', {
		provider: cog.provider,
		transport: cog.getRoleTransport('chat'),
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

Use `media` and `search` only when the product has a reason to expose media or web research tools. `media: true` uses the callbacks on the local `cog` passed to the agent; without those callbacks, no media tools are registered.

Hooks and tools remain available with advanced configuration:

```ts
agent.onInitialContext(async ({ instruction, context, subAgent, stopSignal }) => {
	const worker = subAgent(WorkerAgent, {
		systemPrompt: 'Summarize project state for another agent.',
	})
	const summary = await worker.sendInstruction(instruction, context)
	stopSignal.throwIfAborted?.()
	return { context: JSON.stringify(summary.response) }
})
```

The `subAgent` helper is available in `onInitialContext(...)` and tool callbacks. It creates a child with the parent runtime and session, and connects cancellation, progress, assets, written items, and usage aggregation.

## 14. Optional Class Inheritance

Direct instances and hooks are enough for most applications. Consider inheritance when an agent is a reusable product abstraction with its own public methods, when several call sites must share exactly the same setup, or when you intentionally need to override a protected lifecycle method.

Keep the subclass thin: put runtime dependencies in constructor arguments, call the public composition APIs from the constructor, and expose product-level methods rather than leaking setup across the application.

```ts
import {
	WorkerAgent,
	type WorkerAgentConfig,
	type WorkerAgentInstructionResult,
} from 'cog-core'
import { z } from 'zod'

const outlineSchema = z.object({
	title: z.string().min(1),
	sections: z.array(z.object({
		heading: z.string().min(1),
		bullets: z.array(z.string()).min(1),
	})).min(1),
}).strict()

class OutlineAgent extends WorkerAgent {
	constructor(args: WorkerAgentConfig) {
		super({
			...args,
			systemPrompt: 'Create concise product outlines. Always call return.',
		})

		this.onReturn({
			parameters: outlineSchema,
			callback: (response) => ({
				accepted: response.sections.length <= 8,
				forUser: 'Outline returned.',
				forAI: response,
			}),
		})
	}

	draft(topic: string): Promise<WorkerAgentInstructionResult> {
		return this.sendInstruction(`Draft an outline for: ${topic}`)
	}
}
```

Use the subclass through the same parent helper:

```ts
callback: async ({ topic }, { subAgent }) => {
	const worker = subAgent(OutlineAgent, {})
	const result = await worker.draft(topic)
	return {
		forUser: 'Drafted an outline.',
		forAI: { outline: result.response },
	}
}
```

Inheritance is an extension mechanism, not a requirement. Start with `new ChatAgent(...)` and `new WorkerAgent(...)`; introduce a subclass when it removes meaningful duplication or represents a stable product concept.

## 15. Media Configuration

CogCore does not import product media services. Instead, the app provides optional callbacks:

```ts
const cog = createCogCore({
	llm: {
		provider: new OpenRouterProvider(),
		transport: { baseUrl: '/ai', apiKey },
		roles,
	},
	embedding: {
		baseUrl: '/ai',
		apiKey,
	},
	media: {
		generateImage: async ({ prompt, width, height, signal }) => {
			return await imageService.generate({ prompt, width, height, signal })
		},
		editImage: async ({ prompt, imageUrl, width, height, signal }) => {
			return await imageService.edit({ prompt, imageUrl, width, height, signal })
		},
		removeBackground: async ({ imageUrl, signal }) => {
			return await imageService.removeBackground({ imageUrl, signal })
		},
		searchImages: async ({ query, source, signal }) => {
			return await stockSearch.findImages({ query, source, signal })
		},
	},
})
```

Each media field is optional. `MediaAgent` registers only the tools backed by configured callbacks, so small host apps can expose image search without image generation, or generation without background removal.

## 16. Minimal Testing Advice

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
