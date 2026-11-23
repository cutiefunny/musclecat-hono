import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { streamSSE } from 'hono/streaming'
import { GoogleGenAI, ThinkingLevel } from '@google/genai'
import { getDocument, listAllDocuments, listDocuments } from './firestore.js'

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

// Firestore products 컬렉션 전체 조회
app.get('/api/products', async (c) => {
  try {
    const documents = await listAllDocuments(c.env, 'products')
    const metaKeys = new Set(['id', 'createTime', 'updateTime'])
    const fieldSet = new Set()

    for (const doc of documents) {
      for (const key of Object.keys(doc)) {
        if (!metaKeys.has(key)) {
          fieldSet.add(key)
        }
      }
    }

    return c.json({
      count: documents.length,
      fields: Array.from(fieldSet).sort(),
      documents,
    })
  } catch (err) {
    return c.json({ error: err.message }, err.status || 500)
  }
})

// Firestore Readonly 조회
app.get('/api/db/:collection', async (c) => {
  const collection = c.req.param('collection')
  const pageSize = Math.min(Math.max(Number(c.req.query('pageSize')) || 20, 1), 100)

  try {
    const documents = await listDocuments(c.env, collection, { pageSize })
    return c.json({ collection, count: documents.length, documents })
  } catch (err) {
    return c.json({ error: err.message }, err.status || 500)
  }
})

app.get('/api/db/:collection/:id', async (c) => {
  const collection = c.req.param('collection')
  const id = c.req.param('id')

  try {
    const document = await getDocument(c.env, collection, id)
    if (!document) {
      return c.json({ error: 'Document not found' }, 404)
    }
    return c.json({ document })
  } catch (err) {
    return c.json({ error: err.message }, err.status || 500)
  }
})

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