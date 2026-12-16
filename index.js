import { Hono } from 'hono'
import { cors } from 'hono/cors'
import drive from './drive.js'
import api from './routes/api.js'
import muse from './routes/muse.js'
import { collectNews } from './services/news.js'

const app = new Hono()

app.use('/*', cors())

app.route('/api', drive)
app.route('/api', api)
app.route('/api/muse', muse)

app.get('/', (c) => c.json({ message: 'musclecat backend api server' }))
app.get('/test', (c) => c.json({ result: 'continue!' }))

app.notFound((c) => c.json({ error: 'Not Found' }, 404))
app.onError((err, c) => {
  console.error(err)
  return c.json({ error: 'Internal Server Error' }, 500)
})

export default {
  fetch: (req, env, ctx) => app.fetch(req, env, ctx),
  async scheduled(event, env, ctx) {
    ctx.waitUntil(collectNews(env))
  }
}