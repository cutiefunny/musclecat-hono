import { Hono } from 'hono'
import { getMuseEventsSnapshot, isEtagMatched } from '../services/muse.js'
import { ingestMuseNews } from '../services/news.js'

const muse = new Hono()

// GET /api/muse/events (인증 없음, 캐시 금지, ETag/304 경량화 지원)
muse.get('/events', async (c) => {
  c.header('Cache-Control', 'no-store')

  try {
    const { etag, version, payload } = await getMuseEventsSnapshot(c.env)
    c.header('ETag', etag)

    if (isEtagMatched(c.req.header('If-None-Match'), etag)) {
      return c.body(null, 304)
    }

    if (c.req.query('mode') === 'version') {
      return c.json({ v: version }, 200)
    }

    return c.json(payload, 200)
  } catch (err) {
    console.error('[GET /api/muse/events] error:', err?.message || err)
    return c.json({ error: 'Failed to retrieve muse events' }, 500)
  }
})

// POST /api/muse/news (인증 없음, Muse에서 보낸 뉴스를 eink-news 컬렉션에 적재)
muse.post('/news', async (c) => {
  try {
    const body = await c.req.json().catch(() => null)
    if (!body || typeof body !== 'object') {
      return c.json({ error: '유효한 JSON 본문이 필요합니다.' }, 400)
    }

    const articles = Array.isArray(body.articles)
      ? body.articles
      : body.title && body.summary
        ? [body]
        : null

    if (!articles || articles.length === 0) {
      return c.json({ error: 'articles 배열(또는 title, summary)이 필요합니다.' }, 400)
    }

    const result = await ingestMuseNews(c.env, articles)
    return c.json(result, 200)
  } catch (err) {
    console.error('[POST /api/muse/news] error:', err?.message || err)
    return c.json({ error: err.message || 'Failed to save news' }, err.status || 500)
  }
})

export default muse
