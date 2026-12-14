import { Hono } from 'hono'
import { streamSSE } from 'hono/streaming'
import { getDocument, listDocuments } from '../firestore.js'
import { sendSolapiMessage } from '../solapi.js'
import { createAIClient, generateJson, LLM_CONFIG, LLM_LITE_MODEL, LLM_MODEL } from '../services/ai.js'
import { buildMatchedDocuments, compactProducts, getProductNames, getProductsSnapshot } from '../services/products.js'
import { collectNews, getEinkNews } from '../services/news.js'

const api = new Hono()

function parsePromptRequest(body) {
  const prompt = body?.prompt
  if (!prompt || typeof prompt !== 'string') {
    return null
  }
  return prompt
}

function aiOrError(c) {
  try {
    return { ai: createAIClient(c.env), error: null }
  } catch (err) {
    return {
      ai: null,
      error: c.json({ error: err.message || 'AI client init failed' }, err.status || 500),
    }
  }
}

api.get('/products', async (c) => {
  try {
    const { documents, fields } = await getProductsSnapshot(c.env)
    return c.json({
      count: documents.length,
      fields,
      documents,
    })
  } catch (err) {
    return c.json({ error: err.message }, err.status || 500)
  }
})

async function findMatchingProducts(ai, env, queryText) {
  const { documents = [], fields = [] } = await getProductsSnapshot(env)
  if (documents.length === 0) {
    return { targetProduct: queryText, reason: '', products: [] }
  }

  const productNames = getProductNames(documents, fields)

  const extracted = await generateJson(ai, {
    model: LLM_LITE_MODEL,
    contents: [
      '사용자 요청(prompt)에서 찾고자 하는 핵심 제품명을 추출하세요.',
      '응답은 반드시 다음 JSON 형식으로만 출력하세요: {"targetProduct": "추출한 제품명"}',
      '',
      `사용자 요청: ${queryText}`,
    ].join('\n'),
    fallback: { targetProduct: '' },
  })

  const targetProduct = (extracted.targetProduct || '').trim() || queryText
  console.log('[1단계 - 제품명 추출 결과]', { queryText, targetProduct })

  const parsed = await generateJson(ai, {
    model: LLM_LITE_MODEL,
    contents: [
      '아래 개별 제품명 목록(JSON 배열)에서 대상 제품명과 일치하거나 관련된 제품명만 골라 반환하세요.',
      '대상 제품명과 정확히 일치하거나 유사도가 매우 높은 제품이 있는 경우 다른 덜 관련된 제품은 제외하세요.',
      '반드시 주어진 목록에 존재하는 제품명 문자열을 그대로 포함하고, 관련 제품이 없으면 빈 배열([])을 반환하세요.',
      '응답은 반드시 다음 JSON 형식으로만 출력하세요: {"matchedNames": ["제품명1", "제품명2"], "reason": "선정 이유 요약"}',
      '',
      `대상 제품명: ${targetProduct}`,
      `개별 제품명 목록: ${JSON.stringify(productNames)}`,
    ].join('\n'),
    fallback: { matchedNames: [], reason: '' },
  })

  const matchedNames = Array.isArray(parsed.matchedNames) ? [...new Set(parsed.matchedNames.map(String))] : []
  const matchedProducts = buildMatchedDocuments(documents, matchedNames)
  return { targetProduct, reason: parsed.reason || '', products: matchedProducts }
}

api.post('/product', async (c) => {
  const body = await c.req.json().catch(() => ({}))
  const prompt = parsePromptRequest(body)
  if (!prompt) {
    return c.json({ error: 'prompt is required' }, 400)
  }

  const { ai, error } = aiOrError(c)
  if (error) return error

  const { targetProduct, reason, products: matchedProducts } = await findMatchingProducts(ai, c.env, prompt)

  const responseBody = {
    prompt,
    targetProduct,
    count: matchedProducts.length,
    reason,
    products: matchedProducts,
  }
  console.log('[최종 응답]', responseBody)

  return c.json(responseBody)
})

api.post('/answer', async (c) => {
  const body = await c.req.json().catch(() => ({}))
  const prompt = parsePromptRequest(body)
  const reqCategory = body?.category
  const rawHistory = Array.isArray(body?.history) ? body.history.slice(-10) : []
  const historyText = rawHistory
    .map((item) => {
      if (typeof item === 'string') return item.trim()
      if (item && typeof item.text === 'string') {
        const sender = item.sender ? `${item.sender}: ` : ''
        return `${sender}${item.text.trim()}`
      }
      return ''
    })
    .filter(Boolean)
    .join('\n')

  if (!prompt) {
    return c.json({ error: 'prompt is required' }, 400)
  }

  const { ai, error } = aiOrError(c)
  if (error) return error

  if (reqCategory === 'call') {
    const confirmed = await generateJson(ai, {
      model: LLM_LITE_MODEL,
      contents: [
        '"사장님을 불러드릴까요?"라는 질문에 대한 사용자의 답변(prompt)이 긍정인지 부정인지 판별하세요.',
        '응답은 반드시 다음 JSON 형식으로만 출력하세요: {"affirmative": true, "reason": "판별 이유"}',
        '',
        `사용자 답변: ${prompt}`,
      ].join('\n'),
      fallback: { affirmative: false, reason: '' },
    })

    const isAffirmative = Boolean(confirmed.affirmative)
    let answer = '알겠다냥! 필요한 게 있으면 언제든 얘기하라냥!'

    if (isAffirmative) {
      answer = '사장님을 호출했다냥! 급하면 전화하라냥!'
      try {
        await sendSolapiMessage(c.env, {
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
      } catch (err) {
        console.error('[Solapi 발송 실패]', err?.message || err)
      }
    }

    return c.json({
      prompt,
      category: 'complete',
      reason: confirmed.reason || '',
      answer,
    })
  }

  const VALID_CATEGORIES = new Set(['hello', 'who', 'how', 'what', 'call', 'etc'])
  const judged = await generateJson(ai, {
    model: LLM_LITE_MODEL,
    contents: [
      '사용자 입력(prompt)을 아래 6가지 분류(category) 중 하나로 분류하세요.',
      '- hello: 인사, 안부',
      '- who: 정체, 소개, 누구인지 묻는 질문',
      '- how: 방법, 이용법, 상태, 어떻게 하는지 묻는 질문',
      '- what: 제품, 정보, 추천 등 무엇인지 묻는 질문',
      '- call: 사장을 찾는 경우',
      '- etc: 위 5가지에 해당하지 않는 기타 입력',
      '응답은 반드시 다음 JSON 형식으로만 출력하세요: {"category": "hello", "reason": "분류 이유"}',
      '',
      ...(historyText ? ['최근 대화 내역:', historyText, ''] : []),
      `사용자 입력: ${prompt}`,
    ].join('\n'),
    fallback: { category: 'etc', reason: '' },
  })

  const category = VALID_CATEGORIES.has(judged.category) ? judged.category : 'etc'

  if (category === 'etc') {
    return c.json({
      prompt,
      category,
      reason: judged.reason || '',
      answer: null,
    })
  }

  if (category === 'call') {
    return c.json({
      prompt,
      category,
      reason: judged.reason || '',
      answer: '사장님 찾냥? 냐사장을 불러줄까냥?',
    })
  }

  let answerContents = historyText
    ? ['최근 대화 내역을 참고해서 마지막 손님 질문에 맥락에 맞게 답변해줘.', '', '최근 대화 내역:', historyText, '', `마지막 손님 질문: ${prompt}`].join('\n')
    : prompt
  if (category === 'what') {
    if (historyText) {
      const { products: matchedProducts } = await findMatchingProducts(ai, c.env, `${historyText}\n${prompt}`)
      if (matchedProducts.length > 0) {
        return c.json({
          prompt,
          category,
          reason: judged.reason || '',
          products: matchedProducts,
          productDisplayMode: 'price',
          answer: '',
        })
      }
    }

    const { documents = [] } = await getProductsSnapshot(c.env)
    answerContents = [
      '아래는 우리 소품점에서 실제로 판매 중인 제품 목록(JSON)이야. 이 목록을 참고해서 손님의 질문에 정확하게 답변해.',
      '목록에 없는 제품은 없다고 솔직하게 말해줘.',
      '',
      `제품 목록: ${JSON.stringify(compactProducts(documents))}`,
      ...(historyText ? ['', '최근 대화 내역:', historyText] : []),
      `손님 질문: ${prompt}`,
    ].join('\n')
  }

  const answerResponse = await ai.models.generateContent({
    model: LLM_LITE_MODEL,
    contents: answerContents,
    config: {
      systemInstruction:
        '너는 근육고양이잡화점의 운영을 돕는 근육고양이봇이야. 듬직하고 친근한 근육고양이 캐릭터에 맞게 항상 냥냥체 반말로 간결하게 답변해. 이모티콘은 사용하지 마.',
    },
  })

  return c.json({
    prompt,
    category,
    reason: judged.reason || '',
    answer: answerResponse.text || '',
  })
})

api.get('/db/:collection', async (c) => {
  const collection = c.req.param('collection')
  const pageSize = Math.min(Math.max(Number(c.req.query('pageSize')) || 20, 1), 100)

  try {
    const documents = await listDocuments(c.env, collection, { pageSize })
    return c.json({ collection, count: documents.length, documents })
  } catch (err) {
    return c.json({ error: err.message }, err.status || 500)
  }
})

api.get('/db/:collection/:id', async (c) => {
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

api.post('/chat', async (c) => {
  const body = await c.req.json().catch(() => ({}))
  const prompt = parsePromptRequest(body)
  if (!prompt) {
    return c.json({ error: 'prompt is required' }, 400)
  }

  const { ai, error } = aiOrError(c)
  if (error) return error

  const response = await ai.models.generateContent({
    model: LLM_MODEL,
    contents: prompt,
    config: LLM_CONFIG,
  })

  return c.json({ reply: response.text })
})

api.post('/chat/lite', async (c) => {
  const body = await c.req.json().catch(() => ({}))
  const prompt = parsePromptRequest(body)
  if (!prompt) {
    return c.json({ error: 'prompt is required' }, 400)
  }

  const { ai, error } = aiOrError(c)
  if (error) return error

  const response = await ai.models.generateContent({
    model: LLM_LITE_MODEL,
    contents: prompt,
  })

  return c.json({ reply: response.text })
})

api.post('/chat/stream', async (c) => {
  const body = await c.req.json().catch(() => ({}))
  const prompt = parsePromptRequest(body)
  if (!prompt) {
    return c.json({ error: 'prompt is required' }, 400)
  }

  const { ai, error } = aiOrError(c)
  if (error) return error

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

async function handleCollectNews(c) {
  try {
    const result = await collectNews(c.env)
    return c.json(result)
  } catch (err) {
    console.error('[news/collect]', err)
    return c.json({ result: 'fail', message: err.message }, err.status || 500)
  }
}

api.get('/news/collect', handleCollectNews)
api.post('/news/collect', handleCollectNews)

async function handleGetNews(c) {
  try {
    const body = c.req.method === 'POST' ? await c.req.json().catch(() => ({})) : {}
    const category = body.category ?? c.req.query('category')
    const rawLimit = body.limit ?? c.req.query('limit')
    const limit = rawLimit ? parseInt(rawLimit, 10) : 20
    const result = await getEinkNews(c.env, { category, limit: Number.isNaN(limit) ? 20 : limit })
    return c.json(result)
  } catch (err) {
    console.error('[news]', err)
    return c.json({ result: 'fail', message: err.message }, err.status || 500)
  }
}

api.get('/news', handleGetNews)
api.post('/news', handleGetNews)

export default api
