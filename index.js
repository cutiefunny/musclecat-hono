import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { streamSSE } from 'hono/streaming'
import { GoogleGenAI, ThinkingLevel } from '@google/genai'
import { getDocument, listAllDocuments, listDocuments } from './firestore.js'
import { sendSolapiMessage } from './solapi.js'
import drive from './drive.js';

const app = new Hono()

const LLM_MODEL = 'gemini-4-hydrogen'
const LLM_LITE_MODEL = 'gemini-2.5-flash-lite'
const LLM_CONFIG = {
  thinkingConfig: {
    thinkingLevel: ThinkingLevel.LOW,
  },
}

app.route('/api', drive);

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

// 질문 판별 후 답변 생성 (2단계 LLM 호출)
app.post('/api/answer', async (c) => {
  const { prompt, category: reqCategory } = await c.req.json().catch(() => ({}))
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

  if (reqCategory === 'call') {
    const confirmResponse = await ai.models.generateContent({
      model: LLM_LITE_MODEL,
      contents: [
        '"사장님을 불러드릴까요?"라는 질문에 대한 사용자의 답변(prompt)이 긍정(불러달라는 뜻)인지 부정(안 불러도 된다는 뜻)인지 판별하세요.',
        '응답은 반드시 다음 JSON 형식으로만 출력하세요: {"affirmative": true, "reason": "판별 이유"}',
        '',
        `사용자 답변: ${prompt}`,
      ].join('\n'),
      config: {
        responseMimeType: 'application/json',
      },
    })

    let confirmed = { affirmative: false, reason: '' }
    try {
      confirmed = JSON.parse(confirmResponse.text || '{}')
    } catch {
      confirmed = { affirmative: false, reason: '' }
    }
    const isAffirmative = Boolean(confirmed.affirmative)
    let answer = '알겠다냥! 필요한 게 있으면 언제든 얘기하라냥!'

    if (isAffirmative) {
      answer = '사장님을 호출했다냥! 급하면 전화하라냥!'
      console.log('[Solapi 발송 시도]', {
        hasApiKey: Boolean(c.env.SOLAPI_API_KEY),
        hasSecretKey: Boolean(c.env.SOLAPI_SECRET_KEY),
      })
      try {
        const solapiResult = await sendSolapiMessage(c.env, {
          to: '01083151379',
          from: '01083151379',
          kakaoOptions: {
            pfId: 'KA01PF251023155453466zUYSFWha1ci',
            templateId: 'KA01TP251023175627378FUOi9NrdvXQ',
            variables: {
              '#{운세}': '매장에서 호출이 발생했습니다!',
            },
          },
        })
        console.log('[Solapi 발송 성공]', solapiResult)
      } catch (err) {
        console.error('[Solapi 발송 실패]', err?.message || err, err)
      }
    }

    console.log('[answer - call 긍정/부정 판별 결과]', {
      prompt,
      affirmative: isAffirmative,
      reason: confirmed.reason || '',
      answer,
    })

    return c.json({
      prompt,
      category: 'complete',
      reason: confirmed.reason || '',
      answer,
    })
  }

  // 1단계: 프롬프트 의도 분류 (hello, who, how, what, call, etc)
  const VALID_CATEGORIES = new Set(['hello', 'who', 'how', 'what', 'call', 'etc'])
  const judgeResponse = await ai.models.generateContent({
    model: LLM_LITE_MODEL,
    contents: [
      '사용자 입력(prompt)을 아래 6가지 분류(category) 중 하나로 분류하세요.',
      '- hello: 인사, 안부 (예: "안녕", "반가워", "잘 지내?")',
      '- who: 정체, 소개, 누구인지 묻는 질문 (예: "넌 누구야?", "여기 뭐하는 곳이야?")',
      '- how: 방법, 이용법, 상태, 어떻게 하는지 묻는 질문 (예: "어떻게 사?", "운동 어떻게 해?")',
      '- what: 제품, 정보, 추천 등 무엇인지 묻는 질문 (예: "뭐 팔아?", "추천해줘")',
      '- call: 사장을 찾는 경우 (예: "사장님", "사장 어딨어?", "사장 불러줘")',
      '- etc: 위 5가지에 해당하지 않는 기타 입력 (단순 감탄사, 의미 없는 문자열, 답변이 불필요한 혼잣말 등)',
      '응답은 반드시 다음 JSON 형식으로만 출력하세요: {"category": "hello", "reason": "분류 이유"}',
      '',
      `사용자 입력: ${prompt}`,
    ].join('\n'),
    config: {
      responseMimeType: 'application/json',
    },
  })

  let judged = { category: 'etc', reason: '' }
  try {
    judged = JSON.parse(judgeResponse.text || '{}')
  } catch {
    judged = { category: 'etc', reason: '' }
  }
  const category = VALID_CATEGORIES.has(judged.category) ? judged.category : 'etc'
  console.log('[answer 1단계 - 분류 결과]', { prompt, category, reason: judged.reason || '' })

  if (category === 'etc') {
    return c.json({
      prompt,
      category,
      reason: judged.reason || '',
      answer: null,
    })
  }

  if (category === 'call') {
    const answer = '사장님 찾냥? 냐사장을 불러줄까냥?'
    console.log('[answer 2단계 - 답변 생성 결과]', { prompt, category, answer })
    return c.json({
      prompt,
      category,
      reason: judged.reason || '',
      answer,
    })
  }

  // 2단계: 분류별 답변 생성 (etc 제외 모두 답변)
  let answerContents = prompt
  if (category === 'what') {
    const productsRes = await app.request('/api/products', {}, c.env)
    if (productsRes.ok) {
      const { documents = [] } = await productsRes.json()
      const compactProducts = documents.map(({ createTime, updateTime, ...rest }) => rest)
      answerContents = [
        '아래는 우리 소품점에서 실제로 판매 중인 제품 목록(JSON)이야. 이 목록을 참고해서 손님의 질문에 정확하게 답변해.',
        '목록에 없는 제품은 없다고 솔직하게 말해줘.',
        '',
        `제품 목록: ${JSON.stringify(compactProducts)}`,
        `손님 질문: ${prompt}`,
      ].join('\n')
    }
  }

  const answerResponse = await ai.models.generateContent({
    model: LLM_LITE_MODEL,
    contents: answerContents,
    config: {
      systemInstruction:
        '너는 근육고양이잡화점의 운영을 돕는 근육고양이봇이야. 듬직하고 친근한 근육고양이 캐릭터에 맞게 항상 냥냥체 반말로 간결하게 답변해. 이모티콘은 사용하지 마.',
    },
  })

  const answer = answerResponse.text || ''
  console.log('[answer 2단계 - 답변 생성 결과]', { prompt, category, answer })

  return c.json({
    prompt,
    category,
    reason: judged.reason || '',
    answer,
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