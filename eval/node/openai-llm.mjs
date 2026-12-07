// A stand-in for dsh's `ctx.llm` in the evaluation: the same `stream()` shape the plugins' llm.js
// reads (text deltas, then a finish), over an OpenAI-style chat completions API (OpenAI, or
// DeepSeek for deepseek-* models: Circle's default model). It also counts tokens,
// so every run reports what it cost.

const PRICES = {
  // USD per 1M tokens (input, output), for the run's cost line.
  'gpt-6-luna': [0.1, 0.5],
  'gpt-6.1-terra': [1, 5],
}

/** The client and the model reference (`{ provider, model }`) for a model name. */
export function llmFor(name) {
  if (name.startsWith('deepseek-')) {
    const apiKey = process.env.DEEPSEEK_API_KEY
    if (!apiKey) throw new Error('DEEPSEEK_API_KEY is not set (put it in eval/.env or pass --env-file)')
    return { llm: openaiLlm({ apiKey, baseUrl: 'https://api.deepseek.com', tokenField: 'max_tokens' }), model: { provider: 'deepseek', model: name } }
  }
  return { llm: openaiLlm(), model: { provider: 'openai', model: name } }
}

export function openaiLlm({ apiKey = process.env.OPENAI_API_KEY, baseUrl = 'https://api.openai.com/v1', tokenField = 'max_completion_tokens' } = {}) {
  if (!apiKey) throw new Error('OPENAI_API_KEY is not set (put it in eval/.env or pass --env-file)')
  const usage = { calls: 0, input: 0, output: 0, failures: 0 }

  async function request(body, signal) {
    let last
    for (let attempt = 0; attempt < 4; attempt++) {
      const res = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal,
      })
      const json = await res.json().catch(() => ({}))
      if (res.ok) return json
      last = new Error(json.error?.message ?? `HTTP ${res.status}`)
      if (res.status !== 429 && res.status < 500) throw last
      await new Promise(r => setTimeout(r, 1500 * 2 ** attempt))
    }
    throw last
  }

  return {
    usage,
    /** Dollars for the run, or undefined when the model's price is not in PRICES. */
    cost(model) {
      if (!PRICES[model]) return undefined
      const [i, o] = PRICES[model]
      return (usage.input * i + usage.output * o) / 1e6
    },
    stream({ model, system, messages, maxTokens = 4000, signal, reasoningEffort }) {
      return (async function* () {
        try {
          const json = await request(
            {
              model,
              messages: [
                ...(system ? [{ role: 'system', content: system }] : []),
                ...messages.map(m => ({ role: m.role, content: m.content.map(c => c.text).join('') })),
              ],
              [tokenField]: maxTokens,
              ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
            },
            signal,
          )
          usage.calls += 1
          usage.input += json.usage?.prompt_tokens ?? 0
          usage.output += json.usage?.completion_tokens ?? 0
          const choice = json.choices?.[0]
          yield { type: 'text-delta', text: choice?.message?.content ?? '' }
          yield { type: 'finish', reason: { kind: choice?.finish_reason === 'length' ? 'max-tokens' : 'stop' } }
        } catch (error) {
          usage.failures += 1
          yield { type: 'finish', reason: { kind: 'error', failure: { message: error.message } } }
        }
      })()
    },
  }
}
