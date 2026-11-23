import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { streamSSE } from 'hono/streaming'
import { GoogleGenAI, ThinkingLevel } from '@google/genai'

const app = new Hono()

const LLM_MODEL = 'gemini-4-hydrogen'
const LLM_LITE_MODEL = 'gemini-2.5-flash-lite'
const LLM_CONFIG = {
  thinkingConfig: {
    thinkingLevel: ThinkingLevel.LOW,
  },
}

// CORS 허용
app.use('/*', cors())

app.get('/', (c) => c.json({ message: 'musclecat backend api server' }))

app.get('/test', (c) => c.json({ result: 'continue!' }))
app.get('/test2', (c) => c.json({ result: 'stop!' }))

// LLM 일반 JSON 응답
app.post('/api/chat', async (c) => {
  const { prompt } = await c.req.json().catch(() => ({}))
  if (!prompt || typeof prompt !== 'string') {
    return c.json({ error: 'prompt is required' }, 400)
  }

  const apiKey = c.env.GOOGLE_API_KEY
  if (!apiKey) {
    return c.json({ error: 'GOOGLE_API_KEY is not configured' }, 500)
  }

  const ai = new GoogleGenAI({ apiKey })
  const response = await ai.models.generateContent({
    model: LLM_MODEL,
    contents: prompt,
    config: LLM_CONFIG,
  })

  return c.json({ reply: response.text })
})

// LLM 최저가 모델(Lite) JSON 응답
app.post('/api/chat/lite', async (c) => {
  const { prompt } = await c.req.json().catch(() => ({}))
  if (!prompt || typeof prompt !== 'string') {
    return c.json({ error: 'prompt is required' }, 400)
  }

  const apiKey = c.env.GOOGLE_API_KEY
  if (!apiKey) {
    return c.json({ error: 'GOOGLE_API_KEY is not configured' }, 500)
  }

  const ai = new GoogleGenAI({ apiKey })
  const response = await ai.models.generateContent({
    model: LLM_LITE_MODEL,
    contents: prompt,
  })

  return c.json({ reply: response.text })
})

// LLM 스트리밍(SSE) 응답
app.post('/api/chat/stream', async (c) => {
  const { prompt } = await c.req.json().catch(() => ({}))
  if (!prompt || typeof prompt !== 'string') {
    return c.json({ error: 'prompt is required' }, 400)
  }

  const apiKey = c.env.GOOGLE_API_KEY
  if (!apiKey) {
    return c.json({ error: 'GOOGLE_API_KEY is not configured' }, 500)
  }

  const ai = new GoogleGenAI({ apiKey })
  const stream = await ai.models.generateContentStream({
    model: LLM_MODEL,
    contents: prompt,
    config: LLM_CONFIG,
  })

  return streamSSE(c, async (sse) => {
    for await (const chunk of stream) {
      if (chunk.text) {
        await sse.writeSSE({ data: chunk.text })
      }
    }
  })
})

app.notFound((c) => c.json({ error: 'Not Found' }, 404))
app.onError((err, c) => {
  console.error(err)
  return c.json({ error: 'Internal Server Error' }, 500)
})

export default {
  fetch: (req, env, ctx) => app.fetch(req, env, ctx),
  async scheduled(event, env, ctx) { }
}