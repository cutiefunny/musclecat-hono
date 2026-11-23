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

// prompt와 관련된 제품 검색 (LLM 기반)
app.post('/api/product', async (c) => {
  const { prompt } = await c.req.json().catch(() => ({}))
  if (!prompt || typeof prompt !== 'string') {
    return c.json({ error: 'prompt is required' }, 400)
  }

  const apiKey = c.env.GOOGLE_API_KEY
  if (!apiKey) {
    return c.json({ error: 'GOOGLE_API_KEY is not configured' }, 500)
  }

  // 내부적으로 /api/products 호출
  const productsRes = await app.request('/api/products', {}, c.env)
  if (!productsRes.ok) {
    const errBody = await productsRes.json().catch(() => ({}))
    return c.json({ error: errBody.error || 'Failed to fetch products' }, productsRes.status)
  }

  const { documents = [] } = await productsRes.json()
  if (documents.length === 0) {
    return c.json({ prompt, count: 0, products: [] })
  }

  const compactProducts = documents.map(({ createTime, updateTime, ...rest }) => rest)

  const ai = new GoogleGenAI({ apiKey })
  const response = await ai.models.generateContent({
    model: LLM_MODEL,
    contents: [
      '아래 제품 목록(JSON)에서 사용자 요청(prompt)과 관련된 제품들을 찾아 관련도 순으로 id 목록을 반환하세요.',
      '반드시 주어진 목록에 존재하는 id만 포함하고, 관련 제품이 없으면 빈 배열([])을 반환하세요.',
      '응답은 반드시 다음 JSON 형식으로만 출력하세요: {"matchedIds": ["id1", "id2"], "reason": "선정 이유 요약"}',
      '',
      `사용자 요청: ${prompt}`,
      `제품 목록: ${JSON.stringify(compactProducts)}`,
    ].join('\n'),
    config: {
      ...LLM_CONFIG,
      responseMimeType: 'application/json',
    },
  })

  let parsed = { matchedIds: [], reason: '' }
  try {
    parsed = JSON.parse(response.text || '{}')
  } catch {
    parsed = { matchedIds: [], reason: '' }
  }

  const docMap = new Map(documents.map((doc) => [doc.id, doc]))
  const matchedIds = Array.isArray(parsed.matchedIds) ? parsed.matchedIds : []
  const matchedProducts = matchedIds.map((id) => docMap.get(id)).filter(Boolean)

  return c.json({
    prompt,
    count: matchedProducts.length,
    reason: parsed.reason || '',
    products: matchedProducts,
  })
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