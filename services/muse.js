import { getDocument } from '../firestore.js'

/**
 * Muse 모니터링 소스 정의
 * - 새 소스를 추가할 때는 이 목록에 키와 resolver만 추가 (기존 키 이름 변경 금지)
 * - 각 resolver는 해당 소스의 현재 최신 시퀀스(0 이상의 정수)를 반환
 * - 개인정보, 금액, 메시지 본문은 절대 반환하지 않음
 */
const MUSE_SOURCES = {
  // 예시 소스: 필요에 따라 실제 Firestore 문서/컬렉션 또는 외부 소스 resolver로 연결
  // 'app1_messages': async (env) => ...,
}

// 기본 노출 소스 키 목록 (Firestore 문서 생성 전에도 latest_seq: 0으로 일관된 응답 보장)
const DEFAULT_SOURCE_KEYS = ['chatbot_messages']

// 워커 인스턴스 내 마지막 정상 시퀀스 및 최신 메시지 캐시 (단조 증가 보장 + 장애 시 마지막 값 유지)
const lastKnownSeq = new Map()
const lastKnownMessage = new Map()

function computeSourcesEtag(sources) {
  const keys = Object.keys(sources).sort()
  let signature = ''
  let totalSeq = 0
  for (const key of keys) {
    const seq = sources[key]?.latest_seq ?? 0
    totalSeq += seq
    signature += `${key}:${seq};`
  }

  // 경량 FNV-1a 32-bit 해시 (Workers CPU 시간 최소화)
  let hash = 0x811c9dc5
  for (let i = 0; i < signature.length; i++) {
    hash ^= signature.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  const hex = (hash >>> 0).toString(16)
  return {
    etag: `W/"${totalSeq}-${hex}"`,
    version: `${totalSeq}-${hex}`,
  }
}

export function isEtagMatched(ifNoneMatch, currentEtag) {
  if (!ifNoneMatch || !currentEtag) return false
  const normalize = (tag) => tag.trim().replace(/^W\//, '')
  const target = normalize(currentEtag)
  return ifNoneMatch
    .split(',')
    .some((candidate) => candidate.trim() === '*' || normalize(candidate) === target)
}

function formatKstIso(date = new Date()) {
  const kstMs = date.getTime() + 9 * 60 * 60 * 1000
  const kst = new Date(kstMs)
  const pad = (n) => String(n).padStart(2, '0')

  const year = kst.getUTCFullYear()
  const month = pad(kst.getUTCMonth() + 1)
  const day = pad(kst.getUTCDate())
  const hours = pad(kst.getUTCHours())
  const minutes = pad(kst.getUTCMinutes())
  const seconds = pad(kst.getUTCSeconds())

  return `${year}-${month}-${day}T${hours}:${minutes}:${seconds}+09:00`
}

function toNonNegativeInt(value) {
  const num = Number(value)
  if (!Number.isFinite(num) || num < 0) return null
  return Math.floor(num)
}

function updateMonotonicSeq(sourceKey, candidate) {
  const prev = lastKnownSeq.has(sourceKey) ? lastKnownSeq.get(sourceKey) : 0
  const next = candidate !== null ? Math.max(prev, candidate) : prev
  lastKnownSeq.set(sourceKey, next)
  return next
}

/**
 * Firestore의 `muse_events/counters` 문서에서 소스별 latest_seq 및 latest_message를 조회
 * 문서 구조 예: { chatbot_messages: 15, chatbot_messages_latest_message: "안녕하세요!" }
 */
async function fetchFirestoreCounters(env) {
  if (!env?.FIREBASE_PROJECT_ID || !env?.FIREBASE_API_KEY) {
    return null
  }

  const doc = await getDocument(env, 'muse_events', 'counters')
  if (!doc) return { counters: {}, messages: {} }

  const metaKeys = new Set(['id', 'createTime', 'updateTime'])
  const counters = {}
  const messages = {}
  for (const [key, val] of Object.entries(doc)) {
    if (metaKeys.has(key)) continue
    if (key.endsWith('_latest_message')) {
      const sourceKey = key.slice(0, -'_latest_message'.length)
      if (sourceKey && typeof val === 'string') {
        messages[sourceKey] = val
      }
      continue
    }
    const seq = toNonNegativeInt(val)
    if (seq !== null) {
      counters[key] = seq
    }
  }
  return { counters, messages }
}

/**
 * 코드 내에서 이벤트 발생 시 메모리 시퀀스를 1 증가시키는 헬퍼
 * (영구 저장이 필요하면 Firestore/KV/D1 카운터와 함께 사용)
 */
export function recordMuseEvent(sourceKey) {
  const prev = lastKnownSeq.has(sourceKey) ? lastKnownSeq.get(sourceKey) : 0
  const next = prev + 1
  lastKnownSeq.set(sourceKey, next)
  return next
}

export async function getMuseEventsSnapshot(env) {
  const sources = {}
  let hadFatalFailure = false

  // 1) Firestore 카운터 문서(`muse_events/counters`) 조회
  let firestoreCounters = null
  try {
    firestoreCounters = await fetchFirestoreCounters(env)
  } catch (err) {
    console.error('[Muse] Firestore counters fetch failed:', err?.message || err)
    if (lastKnownSeq.size === 0 && Object.keys(MUSE_SOURCES).length === 0) {
      hadFatalFailure = true
    }
  }

  if (firestoreCounters) {
    const { counters = {}, messages = {} } = firestoreCounters
    for (const [key, msg] of Object.entries(messages)) {
      lastKnownMessage.set(key, msg)
    }
    for (const [key, seq] of Object.entries(counters)) {
      const entry = { latest_seq: updateMonotonicSeq(key, seq) }
      if (lastKnownMessage.has(key)) {
        entry.latest_message = lastKnownMessage.get(key)
      }
      sources[key] = entry
    }
  }

  // 2) 코드에 등록된 개별 소스 resolver 실행
  const entries = Object.entries(MUSE_SOURCES)
  if (entries.length > 0) {
    const results = await Promise.allSettled(
      entries.map(async ([key, resolver]) => {
        const raw = await resolver(env)
        const seq = toNonNegativeInt(raw)
        if (seq === null) {
          throw new Error(`Invalid sequence value for ${key}`)
        }
        return [key, seq]
      })
    )

    let failedWithoutFallback = 0
    for (let i = 0; i < results.length; i++) {
      const [key] = entries[i]
      const res = results[i]
      if (res.status === 'fulfilled') {
        const [, seq] = res.value
        sources[key] = { latest_seq: updateMonotonicSeq(key, seq) }
      } else {
        console.error(`[Muse] Source "${key}" failed:`, res.reason?.message || res.reason)
        if (lastKnownSeq.has(key)) {
          sources[key] = { latest_seq: lastKnownSeq.get(key) }
        } else {
          failedWithoutFallback += 1
        }
      }
    }

    if (failedWithoutFallback === entries.length && Object.keys(sources).length === 0) {
      hadFatalFailure = true
    }
  }

  // 3) 기본 소스 키 및 이전 캐시에만 남아있는 키 유지 (문서 생성 전/삭제/일시 장애 시에도 키와 마지막 값 유지)
  for (const key of DEFAULT_SOURCE_KEYS) {
    if (!(key in sources)) {
      const entry = { latest_seq: updateMonotonicSeq(key, 0) }
      if (lastKnownMessage.has(key)) {
        entry.latest_message = lastKnownMessage.get(key)
      }
      sources[key] = entry
    }
  }
  for (const [key, seq] of lastKnownSeq.entries()) {
    if (!(key in sources)) {
      const entry = { latest_seq: seq }
      if (lastKnownMessage.has(key)) {
        entry.latest_message = lastKnownMessage.get(key)
      }
      sources[key] = entry
    }
  }

  if (hadFatalFailure) {
    throw new Error('Failed to load Muse event sources')
  }

  const { etag, version } = computeSourcesEtag(sources)

  return {
    etag,
    version,
    payload: {
      generated_at: formatKstIso(),
      sources,
    },
  }
}

