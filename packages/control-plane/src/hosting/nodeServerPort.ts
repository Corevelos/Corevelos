import { parse } from '@babel/parser'
import type { HostedPortSuggestion } from '@corevelos/contract'

type Expression = Extract<ReturnType<typeof parse>['program']['body'][number], { type: 'ExpressionStatement' }>['expression']

function portLiteral(value: Expression | undefined) {
  if (value?.type !== 'NumericLiteral' && value?.type !== 'StringLiteral') return undefined
  const port = /^\d{1,5}$/.test(String(value.value)) ? Number(value.value) : 0
  return port >= 1 && port <= 65535 ? port : undefined
}

function readsPort(value: Expression) {
  if (value.type !== 'MemberExpression' || value.computed || value.property.type !== 'Identifier' ||
      value.property.name !== 'PORT') return false
  const env = value.object
  return env.type === 'MemberExpression' && !env.computed && env.property.type === 'Identifier' &&
    env.property.name === 'env' && env.object.type === 'Identifier' && env.object.name === 'process'
}

/** Only recognise a directly created Express or Fastify server in the start file. */
export function nodeServerPort(source: string): HostedPortSuggestion {
  const unknown = { kind: 'unknown', port: null } as const
  try {
    const body = parse(source, { sourceType: 'unambiguous', plugins: ['typescript'] }).program.body
    const declarations = body.flatMap(item => item.type === 'VariableDeclaration' && item.kind === 'const' ? item.declarations : [])
    const factories = new Map<string, string>()
    for (const item of body) {
      if (item.type === 'ImportDeclaration' && ['express', 'fastify'].includes(item.source.value)) {
        const specifier = item.specifiers.find(value => value.type === 'ImportDefaultSpecifier')
        if (specifier) factories.set(specifier.local.name, item.source.value)
      }
    }
    const constants = new Map(declarations.flatMap(item => item.id.type === 'Identifier' && item.init ? [[item.id.name, item.init]] : []))
    for (const [name, value] of constants) {
      if (value.type === 'CallExpression' && value.callee.type === 'Identifier' && value.callee.name === 'require') {
        const argument = value.arguments[0]
        if (argument?.type === 'StringLiteral' && ['express', 'fastify'].includes(argument.value)) factories.set(name, argument.value)
      }
    }
    const servers = new Map<string, string>()
    for (const [name, value] of constants) {
      if (value.type === 'CallExpression' && value.callee.type === 'Identifier') {
        const factory = factories.get(value.callee.name)
        if (factory) servers.set(name, factory)
      }
    }
    const listeners = body.flatMap(item => {
      if (item.type !== 'ExpressionStatement') return []
      const call = item.expression.type === 'AwaitExpression' ? item.expression.argument : item.expression
      if (call.type !== 'CallExpression' || call.callee.type !== 'MemberExpression' || call.callee.computed ||
          call.callee.object.type !== 'Identifier' || call.callee.property.type !== 'Identifier' ||
          call.callee.property.name !== 'listen') return []
      const framework = servers.get(call.callee.object.name)
      return framework ? [{ framework, argument: call.arguments[0] }] : []
    })
    if (listeners.length !== 1) return unknown
    const { framework, argument } = listeners[0]!
    if (!argument || argument.type === 'SpreadElement' || argument.type === 'ArgumentPlaceholder') return unknown
    let value: Expression | undefined = argument
    if (argument.type === 'ObjectExpression') {
      if (argument.properties.some(item => item.type !== 'ObjectProperty' || item.computed)) return unknown
      const port = argument.properties.filter(item => item.type === 'ObjectProperty' &&
        item.key.type === 'Identifier' && item.key.name === 'port')
      const property = port[0]
      if (port.length !== 1 || property?.type !== 'ObjectProperty') return unknown
      const expression = property.value
      if (expression.type !== 'Identifier' && expression.type !== 'NumericLiteral' && expression.type !== 'StringLiteral' &&
          expression.type !== 'MemberExpression' && expression.type !== 'LogicalExpression') return unknown
      value = expression
    } else if (framework === 'fastify') return unknown
    if (value.type === 'Identifier') value = constants.get(value.name)
    if (!value) return unknown
    const fixed = portLiteral(value)
    if (fixed !== undefined) return { kind: 'command', port: fixed }
    if (readsPort(value)) return { kind: 'environment', port: 3000 }
    if (value.type === 'LogicalExpression' && (value.operator === '||' || value.operator === '??') && readsPort(value.left)) {
      const fallback = portLiteral(value.right)
      if (fallback !== undefined) return { kind: 'environment', port: fallback }
    }
  } catch { /* Source syntax outside the supported parser cannot establish a port. */ }
  return unknown
}
