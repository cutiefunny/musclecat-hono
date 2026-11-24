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

function buildMatchedDocuments(documents, matchedIds) {
  const matchedSet = new Set(matchedIds.map(String))
  const metaKeys = new Set(['id', 'createTime', 'updateTime'])
  const result = []

  for (const doc of documents) {
    if (matchedSet.has(String(doc.id))) {
      result.push(doc)
      continue
    }

    const matchedFields = {}
    let hasMatch = false

    for (const [key, val] of Object.entries(doc)) {
      if (metaKeys.has(key)) continue
      const barcodeMatch =
        val && typeof val === 'object' && val.barcode !== undefined && matchedSet.has(String(val.barcode))
      if (matchedSet.has(key) || barcodeMatch) {
        matchedFields[key] = val
        hasMatch = true
      }
    }

    if (hasMatch) {
      result.push({
        id: doc.id,
        ...matchedFields,
        createTime: doc.createTime,
        updateTime: doc.updateTime,
      })
    }
  }

  return result
}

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

  const { documents = [], fields = [] } = await productsRes.json()
  if (documents.length === 0) {
    return c.json({ prompt, count: 0, products: [] })
  }

  const productNames =
    fields.length > 0
      ? fields
      : Array.from(
        new Set(
          documents.flatMap((doc) =>
            Object.keys(doc).filter((k) => k !== 'id' && k !== 'createTime' && k !== 'updateTime')
          )
        )
      )

  const ai = new GoogleGenAI({
    apiKey,
    httpOptions: { apiVersion: 'v1beta' },
  })

  // 1단계: 프롬프트에서 찾고자 하는 제품명 추출
  const extractResponse = await ai.models.generateContent({
    model: LLM_LITE_MODEL,
    contents: [
      '사용자 요청(prompt)에서 찾고자 하는 핵심 제품명을 추출하세요.',
      '응답은 반드시 다음 JSON 형식으로만 출력하세요: {"targetProduct": "추출한 제품명"}',
      '',
      `사용자 요청: ${prompt}`,
    ].join('\n'),
    config: {
      responseMimeType: 'application/json',
    },
  })

  let extracted = { targetProduct: '' }
  try {
    extracted = JSON.parse(extractResponse.text || '{}')
  } catch {
    extracted = { targetProduct: '' }
  }
  const targetProduct = (extracted.targetProduct || '').trim() || prompt
  console.log('[1단계 - 제품명 추출 결과]', { prompt, targetProduct, raw: extractResponse.text })

  // 2단계: 카테고리 없이 개별 제품명 목록만으로 유사 제품 매칭
  const matchResponse = await ai.models.generateContent({
    model: LLM_LITE_MODEL,
    contents: [
      '아래 개별 제품명 목록(JSON 배열)에서 대상 제품명과 일치하거나 관련된 제품명만 골라 반환하세요.',
      '대상 제품명과 정확히 일치하거나 유사도가 매우 높은 제품이 있는 경우(예: "반팔 티셔츠" -> "면 반팔 티셔츠", "오버핏 반팔 티셔츠", "운동복 반팔 티셔츠"), 다른 덜 관련된 제품은 제외하고 그 제품(들)만 matchedNames에 포함하세요.',
      '반드시 주어진 목록에 존재하는 제품명 문자열을 그대로 포함하고, 관련 제품이 없으면 빈 배열([])을 반환하세요.',
      '응답은 반드시 다음 JSON 형식으로만 출력하세요: {"matchedNames": ["제품명1", "제품명2"], "reason": "선정 이유 요약"}',
      '',
      `대상 제품명: ${targetProduct}`,
      `개별 제품명 목록: ${JSON.stringify(productNames)}`,
    ].join('\n'),
    config: {
      responseMimeType: 'application/json',
    },
  })

  let parsed = { matchedNames: [], reason: '' }
  try {
    parsed = JSON.parse(matchResponse.text || '{}')
  } catch {
    parsed = { matchedNames: [], reason: '' }
  }
  console.log('[2단계 - 제품 매칭 결과]', { targetProduct, parsed })

  const matchedNames = Array.isArray(parsed.matchedNames) ? [...new Set(parsed.matchedNames.map(String))] : []
  const matchedProducts = buildMatchedDocuments(documents, matchedNames)

  const responseBody = {
    prompt,
    targetProduct,
    count: matchedProducts.length,
    reason: parsed.reason || '',
    products: matchedProducts,
  }
  console.log('[최종 응답]', responseBody)

  return c.json(responseBody)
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

  const ai = new GoogleGenAI({
    apiKey,
    httpOptions: { apiVersion: 'v1beta' },
  })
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

  const ai = new GoogleGenAI({
    apiKey,
    httpOptions: { apiVersion: 'v1beta' },
  })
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

  const ai = new GoogleGenAI({
    apiKey,
    httpOptions: { apiVersion: 'v1beta' },
  })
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