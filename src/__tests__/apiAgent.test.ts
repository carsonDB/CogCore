import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { APIGraphNode } from '../agents/API.js'
import { Retrieval } from '../agents/retrieval.js'
import { AgentBase } from '../agents/agent.js'
import { WorkerAgent } from '../agents/workerAgent.js'
import { addAgentSkillItems, clearAgentSkillStore, listAgentSkillItems } from '../agents/agentSkillStore.js'
import { createCogCore, type CogCore } from '../setup.js'
import { ApiAgent, buildApiAgentInitialContextBrief } from '../agents/apiAgent.js'
import { clearApiSpecLoaders, registerApiSpecLoader } from '../agents/apiSpecRegistry.js'
import { mergeGraphNodes } from '../agents/apiGraphMerge.js'
import { API_GRAPH_NODE_TOKEN_LIMIT, measureGraphNodePayloadTokens } from '../agents/apiGraphNodeSize.js'

let testCog: CogCore

beforeEach(async () => {
    await clearAgentSkillStore()
    testCog = createCogCore({
        llm: {
            transport: { baseUrl: 'https://example.test/ai' },
            roles: {
                chat: { provider: 'openrouter', model: 'openai/gpt-5.4' },
                execute: { provider: 'openrouter', model: 'google/gemini-3-flash-preview' },
                text: { provider: 'openrouter', model: 'openai/gpt-5.4' },
            },
        },
    })
    clearApiSpecLoaders()
    registerApiSpecLoader('testAgent', () => ({
        globals: [{ name: 'api', signature: 'TestApi' }],
        nodes: [
            {
                id: 'TestApi',
                name: 'TestApi',
                kind: 'namespace',
                children: [
                    { id: 'TestApi.Widget', relationship: 'property' },
                    { id: 'TestApi.Utils', relationship: 'property' },
                ],
            },
            {
                id: 'TestApi.Widget',
                name: 'Widget',
                kind: 'class',
                doc: 'Widget docs',
                meta: { group: 'primary' },
                children: [
                    { id: 'TestApi.Widget.run', relationship: 'method' },
                    { id: 'TestApi.Widget.size', relationship: 'property' },
                ],
            },
            {
                id: 'TestApi.Widget.run',
                name: 'run',
                kind: 'method',
                signature: 'run(): void',
            },
            {
                id: 'TestApi.Widget.size',
                name: 'size',
                kind: 'property',
                signature: 'size: number',
            },
            {
                id: 'TestApi.Utils',
                name: 'Utils',
                kind: 'namespace',
            },
        ],
    }))
})

function createTestApiAgent(args: Omit<Parameters<typeof ApiAgent.create>[0], 'cog'> = {}) {
    return ApiAgent.create({ cog: testCog, ...args })
}

function getTool(agent: ApiAgent, name: string) {
    const tool = agent.llm.tools.find((item) => item.name === name)
    expect(tool).toBeDefined()
    return tool!
}

async function invokeTool(agent: ApiAgent, name: string, args: Record<string, unknown> = {}) {
    const result = await getTool(agent, name).callback({
        call_id: `${name}-call`,
        ...args,
    }, {
        stopSignal: new AbortController().signal,
        setToolState: () => {},
        setSubAgent: () => {},
    })

    return JSON.parse(String(result.content ?? '{}')) as {
        forUser?: string
        forAI?: any
    }
}

describe('mergeGraphNodes', () => {
    it('merges overlay docs and metadata without dropping existing children', () => {
        const baseNodes: APIGraphNode[] = [
            {
                id: 'node-1',
                name: 'Box3DParams',
                kind: 'typeAlias',
                doc: 'Base doc',
                meta: { base: true },
                children: [{ id: 'node-2', relationship: 'property' }],
            },
        ]

        const merged = mergeGraphNodes(baseNodes, [
            {
                id: 'node-1',
                name: 'Box3DParams',
                kind: 'unknown',
                doc: 'Runtime schema doc',
                meta: { runtime: true },
            },
        ])

        expect(merged).toHaveLength(1)
        expect(merged[0]).toMatchObject({
            id: 'node-1',
            kind: 'typeAlias',
            doc: 'Base doc\n\nRuntime schema doc',
            meta: { base: true, runtime: true },
        })
        expect(merged[0].children).toEqual([{ id: 'node-2', relationship: 'property' }])
    })

    it('splits oversized merged docs into continuation nodes', () => {
        const baseNodes: APIGraphNode[] = [
            {
                id: 'node-1',
                name: 'Box3DParams',
                kind: 'typeAlias',
                doc: 'Base doc',
            },
        ]

        const merged = mergeGraphNodes(baseNodes, [
            {
                id: 'node-1',
                name: 'Box3DParams',
                kind: 'typeAlias',
                doc: 'Runtime schema doc\n' + 'token '.repeat(API_GRAPH_NODE_TOKEN_LIMIT * 2),
            },
        ])

        expect(merged.length).toBeGreaterThan(1)
        expect(merged[0].id).toBe('node-1')
        expect(merged[0].children?.some((child) => child.id === 'node-1::part1' && child.relationship === 'child')).toBe(true)

        const continuation = merged.find((node) => node.id === 'node-1::part1')
        expect(continuation?.meta).toMatchObject({ role: 'continuation', sourceNodeId: 'node-1', field: 'doc' })
        expect(continuation?.doc).toContain('Doc continuation:')
        expect(merged.every((node) => measureGraphNodePayloadTokens(node) <= API_GRAPH_NODE_TOKEN_LIMIT)).toBe(true)
    })

    it('expands runtime schema graph nodes into semantic section children before size normalization', () => {
        const merged = mergeGraphNodes([], [
            {
                id: 'pluginStateSchema',
                name: 'pluginStateSchema',
                kind: 'typeAlias',
                doc: 'Plugin state schema node',
                meta: {
                    runtimeSchema: {
                        type: 'object',
                        description: 'Plugin state schema',
                        required: ['style'],
                        properties: {
                            style: {
                                type: 'object',
                                properties: {
                                    static: {
                                        type: 'object',
                                        properties: {
                                            x: { type: 'number' },
                                            y: { type: 'number' },
                                        },
                                    },
                                    motion: {
                                        type: 'object',
                                        properties: {
                                            entry: { type: 'string', enum: ['fade'] },
                                        },
                                    },
                                },
                            },
                            source: {
                                type: 'object',
                                properties: {
                                    assetName: { type: 'string' },
                                },
                            },
                        },
                    },
                    runtimeSchemaSource: 'runtime',
                },
            },
        ])

        const rootNode = merged.find((node) => node.id === 'pluginStateSchema')
        expect(rootNode?.doc).toContain('Runtime schema summary for pluginStateSchema')
        expect(rootNode?.children).toEqual(expect.arrayContaining([
            expect.objectContaining({ id: 'pluginStateSchema::schema::properties::style', relationship: 'child' }),
            expect.objectContaining({ id: 'pluginStateSchema::schema::properties::source', relationship: 'child' }),
        ]))
        expect(rootNode?.meta).toMatchObject({
            runtimeSchemaType: 'pluginStateSchema',
            runtimeSchemaSource: 'runtime',
        })
        expect((rootNode?.meta as Record<string, unknown>)?.runtimeSchema).toBeUndefined()

        const styleNode = merged.find((node) => node.id === 'pluginStateSchema::schema::properties::style')
        expect(styleNode?.doc).toContain('Runtime schema section properties.style for pluginStateSchema')
        expect(styleNode?.children).toEqual(expect.arrayContaining([
            expect.objectContaining({ id: 'pluginStateSchema::schema::properties::style::static', relationship: 'child' }),
            expect.objectContaining({ id: 'pluginStateSchema::schema::properties::style::motion', relationship: 'child' }),
        ]))
        expect(merged.some((node) => node.id.endsWith('::part1'))).toBe(false)
        expect(merged.every((node) => measureGraphNodePayloadTokens(node) <= API_GRAPH_NODE_TOKEN_LIMIT)).toBe(true)
    })
})

describe('ApiAgent retrieval tools', () => {
    it('builds a compact BFS name-path outline for the initial context', async () => {
        const brief = await buildApiAgentInitialContextBrief({
            entryPoint: 'testAgent',
            maxGraphOutlineTokens: 1000,
        })

        expect(brief).toContain('API graph outline (BFS name paths only):')
        expect(brief).toContain('- TestApi')
        expect(brief).toContain('- TestApi.Utils')
        expect(brief).toContain('- TestApi.Widget')
        expect(brief).toContain('- TestApi.Widget.run')
        expect(brief).toContain('- TestApi.Widget.size')
        expect(brief).not.toContain('(namespace)')
        expect(brief).not.toContain('(class)')
    })

    it('registers only the new retrieval tools', async () => {
        const agent = await createTestApiAgent({ entryPoint: 'testAgent' })
        const toolNames = agent.llm.tools.map((tool) => tool.name)

        expect(toolNames).toContain('return')
        expect(toolNames).toContain('api_search')
        expect(toolNames).toContain('api_get_nodes')
        expect(toolNames).toContain('api_get_neighborhood')
        expect(toolNames).toContain('api_trace_from_globals')
        expect(toolNames).not.toContain('api_find')
        expect(toolNames).not.toContain('api_get_node')
        expect(toolNames).not.toContain('api_get_descendants')
        expect(toolNames).not.toContain('find_runtime_element_types')
        expect(toolNames).not.toContain('list_runtime_element_types')
    })

    it('does not register runtime schema tools on the default ApiAgent', async () => {
        const agent = await createTestApiAgent({ entryPoint: 'testAgent' })
        const toolNames = agent.llm.tools.map((tool) => tool.name)

        expect(toolNames).toContain('api_search')
        expect(toolNames).not.toContain('search_runtime_schema')
        expect(toolNames).not.toContain('get_runtime_element_schema')
        expect(toolNames).not.toContain('find_runtime_element_types')
        expect(toolNames).not.toContain('list_runtime_element_types')
    })

	it('returns the final API response through an explicit terminal tool', async () => {
		const agent = await createTestApiAgent({ entryPoint: 'testAgent' })
		const envelope = await invokeTool(agent, 'return', {
			response: 'TestApi.Widget.run: run(): void',
		})

		expect(envelope.forUser).toBe('API response finalized.')
		expect(envelope.forAI).toEqual({
			ok: true,
			kind: 'return',
			accepted: true,
			response: 'TestApi.Widget.run: run(): void',
		})
	})

    it('accepts stringified JSON in return', async () => {
        const agent = await createTestApiAgent({ entryPoint: 'testAgent' })
        const envelope = await invokeTool(agent, 'return', {
            response: '{"status":"ok","answer":{"symbol":"TestApi.Widget.run"}}',
        })

        expect(envelope.forUser).toBe('API response finalized.')
        expect(envelope.forAI).toEqual({
            ok: true,
            kind: 'return',
            accepted: true,
            response: '{"status":"ok","answer":{"symbol":"TestApi.Widget.run"}}',
        })
    })

    it('preserves raw string return payloads from sendInstruction', async () => {
        const agent = await createTestApiAgent({ entryPoint: 'testAgent' })
        const nextMessageSpy = vi.spyOn(AgentBase.prototype, 'nextMessage')
            .mockImplementation(async function (this: AgentBase) {
                this.setReturnedValue('type Widget = { run(): void }')
                return { resultText: '' } as any
            })

        try {
            const result = await agent.sendInstruction('Describe the widget API as a type')

            expect(result.resultText).toBe('type Widget = { run(): void }')
        } finally {
            nextMessageSpy.mockRestore()
        }
    })

    it('updates learned skills by trigger instead of inserting duplicate skill text', async () => {
        await addAgentSkillItems({
            items: [{
                agentType: 'api-agent',
                entryPoint: 'testAgent',
                mode: 'other',
                query: 'Describe the widget API as a type',
                skill: 'Prefer returning the exact exported type signature.',
            }],
        })
        await addAgentSkillItems({
            items: [{
                agentType: 'api-agent',
                entryPoint: 'testAgent',
                mode: 'other',
                query: 'Describe the widget API as a type',
                skill: 'Call api_get_nodes with the exact Widget path, then return the exported type signature.',
            }],
        })

        const items = await listAgentSkillItems()
        expect(items).toHaveLength(1)
        expect(items[0]).toMatchObject({
            agentType: 'api-agent',
            entryPoint: 'testAgent',
            mode: 'other',
            query: 'Describe the widget API as a type',
            skill: 'Call api_get_nodes with the exact Widget path, then return the exported type signature.',
        })
        expect(Object.keys(items[0]).sort()).toEqual([
            'agentType',
            'createdAt',
            'entryPoint',
            'id',
            'mode',
            'query',
            'skill',
            'updatedAt',
        ])
    })

    it('throws when no final response is emitted', async () => {
        const agent = await createTestApiAgent({ entryPoint: 'testAgent' })
        agent.setMessages([
            { role: 'tool', forUser: 'API find returned 1 hit(s)', forAI: { ok: true, hits: [{ namePath: ['TestApi', 'Widget', 'run'], signature: 'run(): void' }] } },
            { role: 'tool', forUser: 'Loaded runtime schema for "image".', forAI: { ok: true, type: 'image', sections: [{ section: 'properties.style', properties: [{ name: 'width' }, { name: 'height' }] }] } },
        ])
            const sendInstructionSpy = vi.spyOn(WorkerAgent.prototype, 'sendInstruction')
                .mockResolvedValueOnce({ resultText: '{"status":"draft"}' } as any)
                .mockResolvedValueOnce({ resultText: '' } as any)

        try {
            await expect(agent.sendInstruction('image schema')).rejects.toThrow('ApiAgent.sendInstruction: return was not called before the run stopped for testAgent.')
            expect(sendInstructionSpy).toHaveBeenCalledTimes(2)
            expect(sendInstructionSpy).toHaveBeenNthCalledWith(2, expect.stringContaining('call return'))
        } finally {
            sendInstructionSpy.mockRestore()
        }
    })

    it('throws a scoped error when max tool calls are exceeded', async () => {
        const agent = await createTestApiAgent({ entryPoint: 'testAgent' })
        agent.setMessages([
            { role: 'tool', forUser: 'Found 1 runtime schema match.', forAI: { ok: true, schemas: [{ type: 'shape', description: 'Shape element.' }] } },
            { role: 'tool', forUser: 'Loaded 1 node(s)', forAI: { ok: true, nodes: [{ node: { namePath: ['frame', 'updateElement'], signature: 'updateElement(name: string, schema: unknown): void' } }] } },
        ])
        const sendInstructionSpy = vi.spyOn(WorkerAgent.prototype, 'sendInstruction').mockRejectedValue(new Error('Exceeded maximum tool-call steps'))

        try {
            await expect(agent.sendInstruction('shape path requirements')).rejects.toThrow('ApiAgent.sendInstruction: exceeded maximum tool-call steps before return for testAgent.')
            expect(sendInstructionSpy).toHaveBeenCalledTimes(1)
        } finally {
            sendInstructionSpy.mockRestore()
        }
    })

    it('finds nodes with compact preview context', async () => {
        const agent = await createTestApiAgent({ entryPoint: 'testAgent' })
        const envelope = await invokeTool(agent, 'api_search', {
            query: 'Widget',
        })

        expect(envelope.forAI.ok).toBe(true)
        expect(envelope.forAI.items).toHaveLength(1)
        expect(envelope.forAI.items[0]).toMatchObject({
            path: 'TestApi.Widget',
            kind: 'class',
        })
        expect(envelope.forAI.items[0].brief).toEqual(expect.any(String))
        expect(envelope.forAI.suggestion).toEqual(expect.objectContaining({ tool: 'api_get_nodes' }))
    })

    it('falls back to fuzzy node search when direct search misses a typo', async () => {
        const agent = await createTestApiAgent({ entryPoint: 'testAgent' })
        const envelope = await invokeTool(agent, 'api_search', {
            query: 'Widgte',
        })

        expect(envelope.forAI.ok).toBe(true)
        expect(envelope.forAI.items.length).toBeGreaterThan(0)
        expect(envelope.forAI.items[0]).toEqual(expect.objectContaining({
            path: expect.any(String),
            kind: expect.any(String),
        }))
    })

    it('falls back to fuzzy node search for segmented dotted queries', async () => {
        const agent = await createTestApiAgent({ entryPoint: 'testAgent' })
        const envelope = await invokeTool(agent, 'api_search', {
            query: 'testapi.widget.runn',
        })

        expect(envelope.forAI.ok).toBe(true)
        expect(envelope.forAI.items[0]).toMatchObject({
            path: 'TestApi.Widget.run',
            kind: 'method',
        })
    })

    it('does not match internal node ids during api_search', async () => {
        const retrievalSpy = vi.spyOn(Retrieval.prototype, 'retrieve').mockResolvedValue({
            bestIndex: -1,
            scores: [Number.NEGATIVE_INFINITY],
        })
        const agent = await createTestApiAgent({
            entryPoint: 'testAgent',
            extendGraph: {
                nodes: [{
                    id: 'runtime::frameAgent::elementSchema::image',
                    name: 'imageRuntimeSchema',
                    kind: 'typeAlias',
                    doc: 'Runtime image schema',
                }],
            },
        })
        const envelope = await invokeTool(agent, 'api_search', {
            query: 'runtime::frameAgent::elementSchema::image',
        })

        try {
            expect(envelope.forAI.ok).toBe(true)
            expect(envelope.forAI.items).toEqual([])
        } finally {
            retrievalSpy.mockRestore()
        }
    })

    it('falls back to semantic node search when exact and fuzzy matching miss', async () => {
        const retrievalSpy = vi.spyOn(Retrieval.prototype, 'retrieve').mockResolvedValue({
            bestIndex: 0,
            scores: [0.93, 0.12, 0.08, 0.04, 0.03, 0.02, 0.01],
        })
        const agent = await createTestApiAgent({ entryPoint: 'testAgent' })
        try {
            const envelope = await invokeTool(agent, 'api_search', {
                query: 'component that triggers execution',
            })

            expect(retrievalSpy).toHaveBeenCalledTimes(1)
            expect(envelope.forAI.items.length).toBeGreaterThan(0)
            expect(envelope.forAI.items[0]).toEqual(expect.objectContaining({
                path: expect.any(String),
                kind: expect.any(String),
            }))
        } finally {
            retrievalSpy.mockRestore()
        }
    })

    it('loads multiple nodes with deterministic detail payloads', async () => {
        const agent = await createTestApiAgent({ entryPoint: 'testAgent' })
        const envelope = await invokeTool(agent, 'api_get_nodes', {
            nodes: ['TestApi.Widget', 'TestApi.Utils'],
        })

        expect(envelope.forAI.ok).toBe(true)
        expect(envelope.forAI.missing).toEqual([])
        expect(envelope.forAI.nodes).toHaveLength(2)

        const widget = envelope.forAI.nodes.find((entry: any) => entry.path === 'TestApi.Widget')
        expect(widget).toMatchObject({
            path: 'TestApi.Widget',
            canonicalPath: 'TestApi.Widget',
            namePath: ['TestApi', 'Widget'],
            name: 'Widget',
            kind: 'class',
            doc: 'Widget docs',
            meta: { group: 'primary' },
        })
        expect(widget.children).toEqual([
            expect.objectContaining({ path: 'TestApi.Widget.run', kind: 'method' }),
            expect.objectContaining({ path: 'TestApi.Widget.size', kind: 'property' }),
        ])

        const utils = envelope.forAI.nodes.find((entry: any) => entry.path === 'TestApi.Utils')
        expect(utils).toMatchObject({
            path: 'TestApi.Utils',
            canonicalPath: 'TestApi.Utils',
            name: 'Utils',
        })
    })

    it('returns compact referenced types with canonical public paths', async () => {
        const agent = await createTestApiAgent({
            entryPoint: 'testAgent',
            extendGraph: {
                nodes: [
                    {
                        id: 'test-chart-setData',
                        name: 'setData',
                        kind: 'method',
                        signature: 'setData(data: ChartData): Promise<void>',
                        children: [
                            { id: 'test-chart-data', relationship: 'type' },
                            { id: 'test-chart-series', relationship: 'param' },
                        ],
                    },
                    {
                        id: 'test-chart-data',
                        name: 'ChartData',
                        kind: 'typeAlias',
                        signature: 'ChartData: { series: SeriesInfo[] }',
                    },
                    {
                        id: 'test-chart-series',
                        name: 'ChartSeriesInfo',
                        kind: 'typeAlias',
                        signature: 'ChartSeriesInfo: { name: string; data: number[] }',
                    },
                    {
                        id: 'TestApi.Chart',
                        name: 'Chart',
                        kind: 'class',
                        children: [
                            { id: 'test-chart-setData', relationship: 'method' },
                            { id: 'test-chart-data', relationship: 'type' },
                            { id: 'test-chart-series', relationship: 'type' },
                        ],
                    },
                    {
                        id: 'TestApi',
                        name: 'TestApi',
                        kind: 'namespace',
                        children: [
                            { id: 'TestApi.Chart', relationship: 'property' },
                        ],
                    },
                ],
            },
        })

        const envelope = await invokeTool(agent, 'api_get_nodes', {
            nodes: ['TestApi.Chart.setData'],
        })

        expect(envelope.forAI.ok).toBe(true)
        expect(envelope.forAI.missing).toEqual([])
        expect(envelope.forAI.nodes).toEqual([
            expect.objectContaining({
                path: 'TestApi.Chart.setData',
                canonicalPath: 'TestApi.Chart.setData',
                referencedTypes: expect.arrayContaining([
                    expect.objectContaining({
                        path: 'TestApi.Chart.ChartData',
                        canonicalPath: 'TestApi.Chart.ChartData',
                        relationship: 'type',
                        kind: 'typeAlias',
                    }),
                    expect.objectContaining({
                        path: 'TestApi.Chart.ChartSeriesInfo',
                        canonicalPath: 'TestApi.Chart.ChartSeriesInfo',
                        relationship: 'param',
                        kind: 'typeAlias',
                    }),
                ]),
                referencedTypeDetails: expect.arrayContaining([
                    expect.objectContaining({
                        path: 'TestApi.Chart.ChartData',
                        canonicalPath: 'TestApi.Chart.ChartData',
                        relationship: 'type',
                        kind: 'typeAlias',
                        signature: 'ChartData: { series: SeriesInfo[] }',
                    }),
                    expect.objectContaining({
                        path: 'TestApi.Chart.ChartSeriesInfo',
                        canonicalPath: 'TestApi.Chart.ChartSeriesInfo',
                        relationship: 'param',
                        kind: 'typeAlias',
                        signature: 'ChartSeriesInfo: { name: string; data: number[] }',
                    }),
                ]),
            }),
        ])
    })

    it('resolves exact item paths even when one path segment contains dots', async () => {
        const agent = await createTestApiAgent({
            entryPoint: 'testAgent',
            extendGraph: {
                nodes: [
                    {
                        id: 'test-widget-props-geometry',
                        name: 'props.geometry',
                        kind: 'property',
                        signature: 'props.geometry: number',
                        doc: 'Property whose node name includes a dot.',
                        children: [],
                    },
                    {
                        id: 'TestApi.Widget',
                        name: 'Widget',
                        kind: 'class',
                        children: [
                            { id: 'test-widget-props-geometry', relationship: 'property' },
                        ],
                    },
                ],
            },
        })

        const envelope = await invokeTool(agent, 'api_get_nodes', {
            nodes: ['TestApi.Widget.props.geometry'],
        })

        expect(envelope.forAI.ok).toBe(true)
        expect(envelope.forAI.missing).toEqual([])
        expect(envelope.forAI.nodes).toEqual([
            expect.objectContaining({
                path: 'TestApi.Widget.props.geometry',
                name: 'props.geometry',
                signature: 'props.geometry: number',
            }),
        ])
    })

    it('returns exact search namePath values that api_get_nodes can load', async () => {
        const agent = await createTestApiAgent({
            entryPoint: 'testAgent',
            extendGraph: {
                nodes: [
                    {
                        id: 'test-widget-props-geometry',
                        name: 'props.geometry',
                        kind: 'property',
                        signature: 'props.geometry: number',
                        doc: 'Property whose node name includes a dot.',
                        children: [],
                    },
                    {
                        id: 'TestApi.Widget',
                        name: 'Widget',
                        kind: 'class',
                        children: [
                            { id: 'test-widget-props-geometry', relationship: 'property' },
                        ],
                    },
                ],
            },
        })

        const searchEnvelope = await invokeTool(agent, 'api_search', {
            query: 'props.geometry',
        })
        const hit = searchEnvelope.forAI.items[0]

        expect(hit).toMatchObject({
            path: 'TestApi.Widget.props.geometry',
            namePath: ['TestApi', 'Widget', 'props.geometry'],
        })

        const loadEnvelope = await invokeTool(agent, 'api_get_nodes', {
            nodes: [hit.namePath],
        })

        expect(loadEnvelope.forAI.ok).toBe(true)
        expect(loadEnvelope.forAI.missing).toEqual([])
        expect(loadEnvelope.forAI.nodes).toEqual([
            expect.objectContaining({
                path: 'TestApi.Widget.props.geometry',
                name: 'props.geometry',
            }),
        ])
    })

        it('does not auto-resolve raw ids when name-path lookup does not resolve', async () => {
        const agent = await createTestApiAgent({
            entryPoint: 'testAgent',
            extendGraph: {
                nodes: [
                    {
                        id: 'runtime::frameAgent::elementSchema::image',
                        name: 'imageRuntimeSchema',
                        kind: 'typeAlias',
                        doc: 'Runtime image schema',
                    },
                ],
            },
        })
        const envelope = await invokeTool(agent, 'api_get_nodes', {
            nodes: ['runtime::frameAgent::elementSchema::image'],
        })

            expect(envelope.forAI.ok).toBe(true)
            expect(envelope.forAI.nodes).toHaveLength(0)
            expect(envelope.forAI.missing).toEqual(['runtime::frameAgent::elementSchema::image'])
    })

    it('returns public-path fallback candidates when api_get_nodes misses', async () => {
        const agent = await createTestApiAgent({
            entryPoint: 'testAgent',
            extendGraph: {
                nodes: [
                    {
                        id: 'chart-data-node',
                        name: 'ChartData',
                        kind: 'typeAlias',
                        signature: 'ChartData: { series: ChartSeriesInfo[] }',
                    },
                    {
                        id: 'chart-series-node',
                        name: 'ChartSeriesInfo',
                        kind: 'typeAlias',
                        signature: 'ChartSeriesInfo: { data: number[] }',
                    },
                    {
                        id: 'TestApi.Chart',
                        name: 'Chart',
                        kind: 'class',
                        children: [
                            { id: 'chart-data-node', relationship: 'type' },
                            { id: 'chart-series-node', relationship: 'type' },
                        ],
                    },
                    {
                        id: 'TestApi',
                        name: 'TestApi',
                        kind: 'namespace',
                        children: [
                            { id: 'TestApi.Chart', relationship: 'property' },
                        ],
                    },
                ],
            },
        })

        const envelope = await invokeTool(agent, 'api_get_nodes', {
            nodes: ['ChartDataMissing'],
        })

        expect(envelope.forAI.ok).toBe(true)
        expect(envelope.forAI.nodes).toEqual([])
        expect(envelope.forAI.missing).toEqual(['ChartDataMissing'])
        expect(envelope.forAI.fallback).toEqual([
            expect.objectContaining({
                requested: 'ChartDataMissing',
                candidates: expect.arrayContaining([
                    expect.objectContaining({
                        path: 'TestApi.Chart.ChartData',
                        canonicalPath: 'TestApi.Chart.ChartData',
                        kind: 'typeAlias',
                    }),
                ]),
            }),
        ])
    })

    it('returns a neighborhood slice with edges', async () => {
        const agent = await createTestApiAgent({ entryPoint: 'testAgent' })
        const envelope = await invokeTool(agent, 'api_get_neighborhood', {
            nodes: ['TestApi.Widget'],
            depth: 1,
            directions: ['parents', 'children'],
        })

        expect(envelope.forAI.ok).toBe(true)
        expect(envelope.forAI.nodes.map((node: any) => node.path).sort()).toEqual(['TestApi', 'TestApi.Widget', 'TestApi.Widget.run', 'TestApi.Widget.size'])
        expect(envelope.forAI.edges).toEqual(expect.arrayContaining([
            expect.objectContaining({ from: ['TestApi'], to: ['TestApi', 'Widget'], relationship: 'property' }),
            expect.objectContaining({ from: ['TestApi', 'Widget'], to: ['TestApi', 'Widget', 'run'], relationship: 'method' }),
        ]))
    })

    it('traces a node from globals through the preferred root path', async () => {
        const agent = await createTestApiAgent({ entryPoint: 'testAgent' })
        const envelope = await invokeTool(agent, 'api_trace_from_globals', {
            node: 'TestApi.Widget.run',
        })

        expect(envelope.forAI.ok).toBe(true)
        expect(envelope.forAI.globals).toEqual([{ name: 'api', signature: 'TestApi' }])
        expect(envelope.forAI.path.map((node: any) => node.namePath.join('.'))).toEqual(['TestApi', 'TestApi.Widget', 'TestApi.Widget.run'])
        expect(envelope.forAI.relationships).toEqual([
            { from: ['TestApi'], to: ['TestApi', 'Widget'], relationship: 'property' },
            { from: ['TestApi', 'Widget'], to: ['TestApi', 'Widget', 'run'], relationship: 'method' },
        ])
    })
})


