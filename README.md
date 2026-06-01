<div align="center">

# CogCore

API-native TypeScript runtime for building agent workflows around your own application APIs.

**Bring your API. Shape the agent. Ship the workflow.**

![TypeScript](https://img.shields.io/badge/TypeScript-5.x-3178C6?logo=typescript&logoColor=white)
![Backend](https://img.shields.io/badge/backend-OpenRouter-111827)
![Runtime](https://img.shields.io/badge/runtime-JS%20sandbox-0F766E)

[Tutorial](docs/developer-tutorial.md)

</div>

CogCore, short for cognition + core, is an **API-native TypeScript agent runtime** for developer-owned AI automation. It gives you agent primitives, role-based LLM configuration, tool execution, streaming, usage tracking, local persistence, API-aware worker agents, and sandboxed code execution without forcing your product into a preset workflow system.

It owns runtime concerns such as agent orchestration, LLM roles, persistence, tool execution, API-spec lookup, and sandboxed execution. Your host product still owns routing, data models, permissions, UI, API implementation, and release workflow. CogCore is designed for applications where the real value lives in those application-specific APIs and product rules.

## Why CogCore

1. **API-native runtime.** Expose product APIs as tools, use the built-in `CodeAgent` and `ApiAgent`, and run generated code in a JavaScript sandbox for controlled automation.
2. **Focused agent roles.** Compose multiple agent instances as small focused units, with review and verification flows, without compressing everything into one long context-limited thread.
3. **Experience acceleration.** Distill successful work from agent instances into reusable knowledge so later runs become faster, more consistent, and more efficient.

## Prerequisites

- A TypeScript application that runs CogCore in a browser-compatible JavaScript environment.
- An LLM provider and optional transport endpoint. CogCore does not ship a default AI URL; configure a provider and, for app relays, `llm.transport.baseUrl` before creating agents.
- Optional for `CodeAgent`: one AI-facing API entry file per `CodeAgent` entry point, named like `*.api.ts`. This file defines the product API surface that generated sandbox code is allowed to inspect and call.

## Install

```bash
npm install cog-core
```

For monorepos or local development, link or workspace the package as `cog-core` and import from the package entry point.

## Quick Start

Configure CogCore once with OpenRouter, then create agents from the shared runtime. This quick start assumes CogCore's built-in `Chatbox` UI, but the same `ChatAgent` can also drive an app-specific chatbox through the agent update and streaming APIs.

```ts
import {
	ChatAgent,
	OpenRouterProvider,
	cogCore,
} from 'cog-core'
import { z } from 'zod'

cogCore.configure({
	llm: {
		provider: new OpenRouterProvider(),
		transport: {
			baseUrl: '/ai',
			apiKey: userOrRelayCredential,
		},
		roles: {
			chat: 'openai/gpt-5.4-mini',
			execute: 'google/gemini-3-flash-preview',
			text: 'minimax/minimax-m2.7',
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
	}),
	callback: async ({ query }) => {
		const matches = await searchWorkspaceDocs(query)
		return {
			forUser: `Found ${matches.length} documents.`,
			forAI: { matches },
		}
	},
})
```

For a complete walkthrough with the default `Chatbox`, custom chat UI integration, worker agents, API-aware code execution, and custom tools, see the [developer tutorial](docs/developer-tutorial.md).
## Agents (Roles) Orchestration

CogCore's default shape is a user-facing chat agent that delegates focused work only when the task calls for it:

```text
ChatAgent
  -> WorkerAgent roles
  -> CodeAgent
  -> ApiAgent, using the configured API entry spec
```

The roles are intentionally separated:

- `ChatAgent` owns the user conversation, UI state, top-level tools, persistence, assets, recall, and user-facing orchestration. It is the only built-in role with planning enabled by default; pass `plan: false` to disable that behavior.
- `WorkerAgent` is for focused internal tasks. It uses the execute LLM role, is stateless by default, does not register planning tools, and has a built-in structured `return` protocol so the caller can accept, reject, or review the result.
- `CodeAgent` is a built-in `WorkerAgent` that writes JavaScript for one configured API entry point, executes candidate code in the lightweight sandbox, and can retry against validation feedback.
- `ApiAgent` is a built-in `WorkerAgent` used by `CodeAgent` when exact API contracts are needed. It answers from the generated spec for that one entry point, rather than searching across multiple API entry files.

Besides `CodeAgent` and `ApiAgent`, CogCore includes other focused worker roles such as `ResearchAgent` for web-backed research, `MediaAgent` for asset generation and retrieval, `RecallAgent` for prior-chat recall, and `DistillAgent` for extracting reusable skill tips. `MediaAgent` is host-backed: pass `media` callbacks to `cogCore.configure(...)`, then use `media: true` on agents that should expose those tools.

This keeps the host app in control: you decide which APIs exist, what payload enters the sandbox, how generated code is verified, and which writes are allowed.

## Sandbox Model

`CodeAgent` writes normal JavaScript against your API entry point. The generated code and its API schema are checked before execution, then run inside a lightweight browser-friendly sandbox using JavaScript `Function`.

CogCore expects the host application to provide the API payload, permission boundary, and verification callback. It does not need a Docker, VM, or local-system sandbox for the normal browser app workflow.



## Skill Learning

Worker agents can validate their work before returning it. `CodeAgent` uses preflight and test verification, while other worker roles can use return callbacks as a review gate: accepted results continue, rejected results are sent back to the worker for repair.

When a return is accepted as successful, CogCore can asynchronously distill the run into short skill tips. Those learned tips are recalled on similar future tasks, helping the next run reach a verified result faster without bypassing the host app's validation or review process.

## License

MIT
