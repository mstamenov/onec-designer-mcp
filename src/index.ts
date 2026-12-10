#!/usr/bin/env node
/**
 * 1С Designer MCP Server
 *
 * Стартира Конфигуратора на 1С:Предприятие 8.3 в пакетен режим (1cv8.exe DESIGNER) и прави
 * само две неща за клиентска база: обновява конфигурацията от хранилището и я експортира
 * във файлове. Останалите инструменти търсят и четат в експорта.
 *
 * Конфигурация: config.json до сървъра или пътят в ONEC_DESIGNER_CONFIG.
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { createRequire } from 'node:module'
import { isErrorPayload, toolDefinitions, toolHandlers } from './handlers.js'

// package.json лежи до dist/ и до src/, така че версията не се разминава.
const { version } = createRequire(import.meta.url)('../package.json') as { version: string }

const server = new Server({ name: 'onec-designer', version }, { capabilities: { tools: {} } })

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [...toolDefinitions],
}))

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params

  const handler = toolHandlers[name]
  if (!handler) {
    return { content: [{ type: 'text', text: `Непознат инструмент: ${name}` }], isError: true }
  }

  // Handler-ите сами превръщат грешките в JSON с поле error (с изчистени пароли).
  const result = await handler(args ?? {})
  return { content: [{ type: 'text', text: result }], isError: isErrorPayload(result) }
})

async function main() {
  const transport = new StdioServerTransport()
  await server.connect(transport)
  console.error('1С Designer MCP Server running on stdio')
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err))
  process.exit(1)
})
