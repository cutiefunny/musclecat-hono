const FIRESTORE_BASE = 'https://firestore.googleapis.com/v1'

function parseFirestoreValue(value) {
  if (!value || typeof value !== 'object') return null
  if ('nullValue' in value) return null
  if ('stringValue' in value) return value.stringValue
  if ('booleanValue' in value) return value.booleanValue
  if ('integerValue' in value) return Number(value.integerValue)
  if ('doubleValue' in value) return Number(value.doubleValue)
  if ('timestampValue' in value) return value.timestampValue
  if ('arrayValue' in value) {
    return (value.arrayValue.values || []).map(parseFirestoreValue)
  }
  if ('mapValue' in value) {
    return parseFirestoreFields(value.mapValue.fields || {})
  }
  return value
}

function parseFirestoreFields(fields = {}) {
  const result = {}
  for (const [key, val] of Object.entries(fields)) {
    result[key] = parseFirestoreValue(val)
  }
  return result
}

function parseFirestoreDocument(doc) {
  const id = doc.name ? doc.name.split('/').pop() : undefined
  return {
    id,
    ...parseFirestoreFields(doc.fields),
    createTime: doc.createTime,
    updateTime: doc.updateTime,
  }
}

function getFirestoreConfig(env) {
  const projectId = env.FIREBASE_PROJECT_ID
  const apiKey = env.FIREBASE_API_KEY
  if (!projectId || !apiKey) {
    throw new Error('FIREBASE_PROJECT_ID or FIREBASE_API_KEY is not configured')
  }
  return { projectId, apiKey }
}

export async function listDocuments(env, collection, { pageSize = 20, pageToken } = {}) {
  const { projectId, apiKey } = getFirestoreConfig(env)
  const params = new URLSearchParams({
    pageSize: String(pageSize),
    key: apiKey,
  })
  if (pageToken) {
    params.set('pageToken', pageToken)
  }
  const url = `${FIRESTORE_BASE}/projects/${encodeURIComponent(projectId)}/databases/(default)/documents/${encodeURIComponent(collection)}?${params.toString()}`

  const res = await fetch(url)
  if (!res.ok) {
    const body = await res.json().catch(() => ({}))
    const message = body?.error?.message || `Firestore error (${res.status})`
    const err = new Error(message)
    err.status = res.status
    throw err
  }

  const data = await res.json()
  return (data.documents || []).map(parseFirestoreDocument)
}

export async function listAllDocuments(env, collection) {
  const { projectId, apiKey } = getFirestoreConfig(env)
  const documents = []
  let pageToken = null

  do {
    const params = new URLSearchParams({
      pageSize: '300',
      key: apiKey,
    })
    if (pageToken) {
      params.set('pageToken', pageToken)
    }

    const url = `${FIRESTORE_BASE}/projects/${encodeURIComponent(projectId)}/databases/(default)/documents/${encodeURIComponent(collection)}?${params.toString()}`
    const res = await fetch(url)
    if (!res.ok) {
      const body = await res.json().catch(() => ({}))
      const message = body?.error?.message || `Firestore error (${res.status})`
      const err = new Error(message)
      err.status = res.status
      throw err
    }

    const data = await res.json()
    if (Array.isArray(data.documents)) {
      documents.push(...data.documents.map(parseFirestoreDocument))
    }
    pageToken = data.nextPageToken || null
  } while (pageToken)

  return documents
}

export async function getDocument(env, collection, docId) {
  const { projectId, apiKey } = getFirestoreConfig(env)
  const url = `${FIRESTORE_BASE}/projects/${encodeURIComponent(projectId)}/databases/(default)/documents/${encodeURIComponent(collection)}/${encodeURIComponent(docId)}?key=${encodeURIComponent(apiKey)}`

  const res = await fetch(url)
  if (res.status === 404) {
    return null
  }
  if (!res.ok) {
    const body = await res.json().catch(() => ({}))
    const message = body?.error?.message || `Firestore error (${res.status})`
    const err = new Error(message)
    err.status = res.status
    throw err
  }

  const doc = await res.json()
  return parseFirestoreDocument(doc)
}

function toFirestoreValue(value) {
  if (value === null || value === undefined) return { nullValue: null }
  if (typeof value === 'boolean') return { booleanValue: value }
  if (typeof value === 'number') {
    return Number.isInteger(value) ? { integerValue: String(value) } : { doubleValue: value }
  }
  if (value instanceof Date) return { timestampValue: value.toISOString() }
  if (typeof value === 'string') return { stringValue: value }
  if (Array.isArray(value)) {
    return { arrayValue: { values: value.map(toFirestoreValue) } }
  }
  if (typeof value === 'object') {
    return { mapValue: { fields: toFirestoreFields(value) } }
  }
  return { stringValue: String(value) }
}

function toFirestoreFields(data = {}) {
  const fields = {}
  for (const [key, val] of Object.entries(data)) {
    if (val !== undefined) {
      fields[key] = toFirestoreValue(val)
    }
  }
  return fields
}

export async function createDocument(env, collection, data) {
  const { projectId, apiKey } = getFirestoreConfig(env)
  const url = `${FIRESTORE_BASE}/projects/${encodeURIComponent(projectId)}/databases/(default)/documents/${encodeURIComponent(collection)}?key=${encodeURIComponent(apiKey)}`

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ fields: toFirestoreFields(data) }),
  })

  if (!res.ok) {
    const body = await res.json().catch(() => ({}))
    const message = body?.error?.message || `Firestore error (${res.status})`
    const err = new Error(message)
    err.status = res.status
    throw err
  }

  const doc = await res.json()
  return parseFirestoreDocument(doc)
}

export async function deleteDocument(env, collection, docId) {
  const { projectId, apiKey } = getFirestoreConfig(env)
  const url = `${FIRESTORE_BASE}/projects/${encodeURIComponent(projectId)}/databases/(default)/documents/${encodeURIComponent(collection)}/${encodeURIComponent(docId)}?key=${encodeURIComponent(apiKey)}`

  const res = await fetch(url, { method: 'DELETE' })
  if (!res.ok && res.status !== 404) {
    const body = await res.json().catch(() => ({}))
    const message = body?.error?.message || `Firestore error (${res.status})`
    const err = new Error(message)
    err.status = res.status
    throw err
  }
  return true
}

