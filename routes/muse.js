import { Hono } from 'hono'
import { getMuseEventsSnapshot, isEtagMatched } from '../services/muse.js'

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

export default muse
