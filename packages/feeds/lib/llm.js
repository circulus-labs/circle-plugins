// One-shot model calls for the background jobs (the profile and the feed picks), through dsh's
// `ctx.llm` with the model the user chose in Circle, so they run on the user's own key.

export class LlmError extends Error {}

/** Runs one request and answers its text; a failed or cut-off answer throws LlmError. */
export async function complete(llm, { model, system, prompt, maxTokens = 4000, signal }) {
  if (!model?.provider || !model?.model) throw new LlmError('no model is set up')
  let text = ''
  let finish
  const stream = llm.stream({
    provider: model.provider,
    model: model.model,
    ...(model.reasoning ? { reasoningEffort: model.reasoning } : {}),
    system,
    messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
    maxTokens,
    ...(signal ? { signal } : {}),
  })
  for await (const chunk of stream) {
    if (chunk.type === 'text-delta') text += chunk.text
    else if (chunk.type === 'finish') finish = chunk.reason
  }
  if (finish?.kind === 'error' || finish?.kind === 'aborted') throw new LlmError(finish.failure?.message ?? `the model call ended with ${finish.kind}`)
  if (finish?.kind === 'max-tokens') throw new LlmError('the model ran out of tokens before finishing')
  return text.trim()
}

/** The first JSON object in a model's answer (code fences and stray words around it are fine). */
export function parseJsonObject(text) {
  const unfenced = text.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '')
  const start = unfenced.indexOf('{')
  const end = unfenced.lastIndexOf('}')
  if (start < 0 || end <= start) throw new LlmError('the model did not answer with JSON')
  try {
    return JSON.parse(unfenced.slice(start, end + 1))
  } catch (error) {
    throw new LlmError(`the model's JSON did not parse (${error.message})`)
  }
}
