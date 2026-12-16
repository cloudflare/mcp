// A local oxlint plugin. Its one rule keeps the `{param}` regex in src/api-path-template.ts.

/** The idiom for a `{param}` segment: a brace pair around `[^}]+`. */
const PATH_PARAM_CLASS = '[^}]'

const MESSAGE =
  'Read path templates with isPathParam, withoutPathParams, fillPathParams, pathSegments or productAfterScope from src/api-path-template.ts, not a `{param}` regex.'

function reportIfPathParamPattern(context, node, pattern) {
  if (typeof pattern === 'string' && pattern.includes(PATH_PARAM_CLASS)) {
    context.report({ node, message: MESSAGE })
  }
}

const noPathParamRegex = {
  create(context) {
    return {
      Literal(node) {
        reportIfPathParamPattern(context, node, node.regex?.pattern)
      },
      NewExpression(node) {
        if (node.callee.type === 'Identifier' && node.callee.name === 'RegExp') {
          const [first] = node.arguments
          if (first?.type === 'Literal') {
            reportIfPathParamPattern(context, node, first.value)
          }
        }
      }
    }
  }
}

export default {
  meta: { name: 'path-template' },
  rules: { 'no-path-param-regex': noPathParamRegex }
}
