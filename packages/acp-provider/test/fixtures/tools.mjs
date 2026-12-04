export const emptyInput = { type: 'object', additionalProperties: false }
export const verdictInput = {
  type: 'object',
  properties: { verdict: { type: 'string', enum: ['deliver', 'hold'] } },
  required: ['verdict'],
  additionalProperties: false,
}

export function registerTool(ctx, name, parameters = emptyInput, execute = () => name, options) {
  return ctx.get('tools').register(
    {
      name,
      description: `Fixture for ${name}`,
      parameters,
      output: {
        schema: { type: 'string' },
        render: (_args, output) => [{ type: 'text', text: `Rendered ${output}` }],
      },
      execute,
    },
    options,
  )
}
