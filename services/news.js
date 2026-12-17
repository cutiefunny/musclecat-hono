import * as cheerio from 'cheerio'
import { createDocument, deleteDocument, listAllDocuments } from '../firestore.js'
import { createAIClient, LLM_LITE_MODEL } from './ai.js'

const COLLECTION_NAME = 'eink-news'

const SOURCES = [
  { type: 'naver', category: 'society', sid: '102', name: '네이버사회' },
]

const CRITICAL_KEYWORDS = [
  '대통령', '정당', '국민의힘', '더불어민주당', '의원', '공천', '총선', '대선',
  '개혁신당', '조국혁신당', '정치권', '지방선거', '국회', '상임위', '본회의',
]

const AD_KEYWORDS = ['알림', '광고', '공지', '쿠폰', '체험단', '리뷰', '후기', '신간']

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'

function getSimilarity(str1, str2) {
  if (!str1 || !str2) return 0
  const bigrams = (str) => {
    const result = new Set()
    for (let i = 0; i < str.length - 1; i++) {
      result.add(str.substring(i, i + 2))
    }
    return result
  }
  const set1 = bigrams(str1.replace(/\s+/g, ''))
  const set2 = bigrams(str2.replace(/\s+/g, ''))
  if (set1.size === 0 || set2.size === 0) return 0.0
  let intersection = 0
  set1.forEach((item) => {
    if (set2.has(item)) intersection++
  })
  return (2.0 * intersection) / (set1.size + set2.size)
}

function checkKeywordOverlap(str1, str2, length = 3) {
  if (!str1 || !str2) return false
  const s1 = str1.replace(/\s+/g, '').toLowerCase()
  const s2 = str2.replace(/\s+/g, '').toLowerCase()
  if (s1.length < length || s2.length < length) return false
  for (let i = 0; i <= s1.length - length; i++) {
    const chunk = s1.substring(i, i + length)
    if (s2.includes(chunk)) return true
  }
  return false
}

function extractArticleContent(html, fallbackTitle) {
  const $ = cheerio.load(html)
  $('script, style, noscript, iframe, .end_photo_org, .img_desc').remove()

  const title =
    $('#title_area span').first().text().trim() ||
    $('.media_end_head_headline').first().text().trim() ||
    $('h2#title_area').first().text().trim() ||
    $('meta[property="og:title"]').attr('content')?.trim() ||
    fallbackTitle

  const contentEl =
    $('#dic_area').first().length ? $('#dic_area').first() :
    $('#newsct_article').first().length ? $('#newsct_article').first() :
    $('#articeBody').first().length ? $('#articeBody').first() :
    $('article').first().length ? $('article').first() :
    $('body')

  const textContent = contentEl.text().replace(/\s+/g, ' ').trim()
  return { title, textContent }
}

async function generateText(ai, prompt) {
  const response = await ai.models.generateContent({
    model: LLM_LITE_MODEL,
    contents: prompt,
  })
  return (response.text || '').trim()
}

async function shouldSkipArticle(ai, title, content) {
  if (CRITICAL_KEYWORDS.some((k) => title.includes(k))) {
    return true
  }

  const filterPrompt = `
당신은 뉴스 편집 전문가입니다. 다음 기사가 '정치', '정책 홍보', '광고' 카테고리에 해당하는지 판단하세요.

[판단 기준]
- 정치: 정당, 국회, 대통령, 선거, 정치인 행보 관련 기사.
- 정책 홍보: 특정 지자체나 정부 부처의 단순 성과 자랑이나 홍보성 기사.
- 광고/알림: 쿠폰, 이벤트, 단순 행사 알림, 체험단 모집.
- 사회/일반: 정치적 편향성 없는 일반적인 사회 현상, 사고, 생활 정보 (이 경우는 PASS).

기사 제목: ${title}
기사 본문 요약: ${content.substring(0, 800)}

위 기준 중 하나라도 해당하면 "SKIP"이라고 답하고, 일반적인 정보성 기사라면 "PASS"라고 답하세요.
오직 한 단어(SKIP 또는 PASS)로만 대답하세요.
  `.trim()

  try {
    const result = await generateText(ai, filterPrompt)
    return result.toUpperCase().includes('SKIP')
  } catch (err) {
    console.error(`[shouldSkipArticle] Error: ${err.message}`)
    return false
  }
}

export async function collectNews(env) {
  const ai = createAIClient(env)
  console.log(`[collectNews] Starting news collection from ${SOURCES.length} sources...`)

  const cutoffMs = Date.now() - 24 * 60 * 60 * 1000
  const allDocs = await listAllDocuments(env, COLLECTION_NAME)

  // 1. 24시간 지난 오래된 뉴스 삭제
  const oldDocs = allDocs.filter((doc) => {
    const createdMs = doc.createdAt ? new Date(doc.createdAt).getTime() : 0
    return createdMs > 0 && createdMs < cutoffMs
  })

  if (oldDocs.length > 0) {
    await Promise.all(oldDocs.map((doc) => deleteDocument(env, COLLECTION_NAME, doc.id)))
    console.log(`[collectNews] Cleaned up ${oldDocs.length} old items.`)
  }

  const activeDocs = allDocs.filter((doc) => !oldDocs.some((old) => old.id === doc.id))
  const existingLinks = new Set(activeDocs.map((doc) => doc.originalLink).filter(Boolean))
  const existingTitles = activeDocs.map((doc) => doc.title).filter(Boolean)

  let totalProcessed = 0

  for (const source of SOURCES) {
    try {
      const itemsToProcess = []

      if (source.type === 'naver') {
        const naverUrl = `https://news.naver.com/main/list.naver?mode=LSD&mid=sec&sid1=${source.sid}`
        const res = await fetch(naverUrl, { headers: { 'User-Agent': USER_AGENT } })
        if (!res.ok) throw new Error(`Naver list fetch failed: ${res.status}`)
        const html = await res.text()
        const $ = cheerio.load(html)

        $('.list_body ul li').slice(0, 5).each((_, elem) => {
          const linkTag = $(elem).find('dl dt a').first()
          const href = linkTag.attr('href')
          const title = linkTag.text().trim() || $(elem).find('dl dt:not(.photo) a').text().trim()
          if (href && title) {
            itemsToProcess.push({ title, link: href, isoDate: new Date().toISOString() })
          }
        })
      }

      for (const item of itemsToProcess) {
        if (existingLinks.has(item.link)) continue

        const lowerTitle = item.title.toLowerCase()
        if (AD_KEYWORDS.some((keyword) => lowerTitle.includes(keyword))) {
          console.warn(`[collectNews] Skip ad keyword: "${item.title}"`)
          continue
        }

        const conflictTitle = existingTitles.find(
          (savedTitle) =>
            getSimilarity(item.title, savedTitle) > 0.6 ||
            checkKeywordOverlap(item.title, savedTitle, 3)
        )
        if (conflictTitle) {
          console.warn(`[collectNews] Skip: "${item.title}" (Conflict with: "${conflictTitle}")`)
          continue
        }

        const articleRes = await fetch(item.link, {
          headers: { 'User-Agent': USER_AGENT },
          signal: AbortSignal.timeout(5000),
        })
        if (!articleRes.ok) continue

        const articleHtml = await articleRes.text()
        const article = extractArticleContent(articleHtml, item.title)
        if (!article.textContent) continue

        const isPolitical = await shouldSkipArticle(ai, article.title, article.textContent)
        if (isPolitical) {
          console.log(`[collectNews] Filtered Political/Ad Article: ${article.title}`)
          continue
        }

        const summaryPrompt = `
다음 뉴스 기사를 E-ink 단말기용으로 500자 이내로 요약해주세요.
[제목]: ${article.title}
[본문]: ${article.textContent.substring(0, 3000)}

요구사항:
1. 특수문자 사용을 자제하고 평어체로 작성.
2. 핵심 사실 위주로 3문장 이내로 요약.
3. 한국어로 간결하게 작성.
        `.trim()

        const summaryText = await generateText(ai, summaryPrompt)
        if (!summaryText) continue

        const now = new Date()
        await createDocument(env, COLLECTION_NAME, {
          category: source.category,
          sourceName: source.name,
          title: article.title,
          summary: summaryText,
          originalLink: item.link,
          publishedAt: item.isoDate ? new Date(item.isoDate) : now,
          createdAt: now,
        })

        existingLinks.add(item.link)
        existingTitles.push(article.title)
        totalProcessed++
        console.log(`[collectNews] Saved: ${article.title}`)
      }
    } catch (err) {
      console.error(`[collectNews] Source Error (${source.name}): ${err.message}`)
    }
  }

  return {
    result: 'success',
    message: `[collectNews] Job Finished. Total Saved: ${totalProcessed}`,
    count: totalProcessed,
  }
}

const KST_OFFSET_MS = 9 * 60 * 60 * 1000

function toKstDate(dateValue) {
  const ms = dateValue ? new Date(dateValue).getTime() : Date.now()
  return new Date(ms + KST_OFFSET_MS)
}

function formatNewsTime(dateValue) {
  const kstDate = toKstDate(dateValue)
  const kstNow = toKstDate()
  const isToday =
    kstDate.getUTCFullYear() === kstNow.getUTCFullYear() &&
    kstDate.getUTCMonth() === kstNow.getUTCMonth() &&
    kstDate.getUTCDate() === kstNow.getUTCDate()

  const pad = (n) => String(n).padStart(2, '0')
  if (isToday) {
    return `${pad(kstDate.getUTCHours())}:${pad(kstDate.getUTCMinutes())}`
  }
  return `${pad(kstDate.getUTCMonth() + 1)}-${pad(kstDate.getUTCDate())}`
}

export async function ingestMuseNews(env, articles) {
  if (!Array.isArray(articles) || articles.length === 0) {
    const err = new Error('articles 배열이 필요합니다.')
    err.status = 400
    throw err
  }

  const allDocs = await listAllDocuments(env, COLLECTION_NAME)
  const now = new Date()
  const cutoffMs = now.getTime() - 24 * 60 * 60 * 1000

  const existingLinks = new Set()
  const existingTitles = []

  for (const doc of allDocs) {
    const createdMs = doc.createdAt ? new Date(doc.createdAt).getTime() : 0
    if (createdMs && createdMs < cutoffMs) {
      await deleteDocument(env, COLLECTION_NAME, doc.id).catch((err) => {
        console.error(`[ingestMuseNews] Delete failed (${doc.id}):`, err?.message || err)
      })
      continue
    }
    if (doc.originalLink) existingLinks.add(doc.originalLink)
    if (doc.title) existingTitles.push(doc.title)
  }

  let saved = 0
  let skipped = 0

  for (const raw of articles) {
    const title = typeof raw?.title === 'string' ? raw.title.trim() : ''
    const summary = typeof raw?.summary === 'string' ? raw.summary.trim() : ''
    if (!title || !summary) {
      skipped++
      continue
    }

    const originalLink = typeof raw?.originalLink === 'string' ? raw.originalLink.trim() : ''
    if (originalLink && existingLinks.has(originalLink)) {
      skipped++
      continue
    }

    const isDupTitle = existingTitles.some(
      (t) => t === title || getSimilarity(t, title) >= 0.55
    )
    if (isDupTitle) {
      skipped++
      continue
    }

    const category = typeof raw?.category === 'string' && raw.category.trim() ? raw.category.trim() : 'general'
    const sourceName = typeof raw?.sourceName === 'string' && raw.sourceName.trim() ? raw.sourceName.trim() : 'muse'
    const publishedAt = raw?.publishedAt && !Number.isNaN(new Date(raw.publishedAt).getTime())
      ? new Date(raw.publishedAt)
      : now

    await createDocument(env, COLLECTION_NAME, {
      category,
      sourceName,
      title,
      summary,
      originalLink,
      publishedAt,
      createdAt: now,
    })

    if (originalLink) existingLinks.add(originalLink)
    existingTitles.push(title)
    saved++
  }

  return {
    result: 'success',
    received: articles.length,
    saved,
    skipped,
  }
}

export async function getEinkNews(env, { category, limit = 20 } = {}) {
  const docs = await listAllDocuments(env, COLLECTION_NAME)
  if (docs.length === 0) {
    return { result: 'success', data: [], message: '아직 수집된 뉴스가 없습니다.' }
  }

  let filtered = docs
  if (category && category !== 'all') {
    filtered = filtered.filter((doc) => doc.category === category)
  }

  filtered.sort((a, b) => {
    const tA = a.createdAt ? new Date(a.createdAt).getTime() : 0
    const tB = b.createdAt ? new Date(b.createdAt).getTime() : 0
    return tB - tA
  })

  const sliced = filtered.slice(0, limit)
  const data = sliced.map((doc) => ({
    id: doc.id,
    title: doc.title,
    summary: doc.summary,
    category: doc.category,
    source: doc.sourceName,
    time: formatNewsTime(doc.publishedAt),
    link: doc.originalLink,
  }))

  return { result: 'success', count: data.length, data }
}

