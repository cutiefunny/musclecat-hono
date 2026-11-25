const SOLAPI_SEND_URL = 'https://api.solapi.com/messages/v4/send'

function toHex(buffer) {
  return Array.from(new Uint8Array(buffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

function generateSalt(byteLength = 16) {
  const bytes = new Uint8Array(byteLength)
  crypto.getRandomValues(bytes)
  return toHex(bytes)
}

async function createAuthHeader(apiKey, secretKey) {
  const date = new Date().toISOString()
  const salt = generateSalt(16)
  const encoder = new TextEncoder()

  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secretKey),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  )
  const signatureBuffer = await crypto.subtle.sign('HMAC', key, encoder.encode(date + salt))
  const signature = toHex(signatureBuffer)

  return `HMAC-SHA256 apiKey=${apiKey}, date=${date}, salt=${salt}, signature=${signature}`
}

export async function sendSolapiMessage(env, { to, from, text, kakaoOptions }) {
  const apiKey = env.SOLAPI_API_KEY
  const secretKey = env.SOLAPI_SECRET_KEY
  if (!apiKey || !secretKey) {
    throw new Error('SOLAPI_API_KEY or SOLAPI_SECRET_KEY is not configured')
  }

  const message = { to, from }
  if (text !== undefined) message.text = text
  if (kakaoOptions !== undefined) message.kakaoOptions = kakaoOptions

  const authorization = await createAuthHeader(apiKey, secretKey)
  console.log('[Solapi 요청]', { url: SOLAPI_SEND_URL, message })

  const res = await fetch(SOLAPI_SEND_URL, {
    method: 'POST',
    headers: {
      Authorization: authorization,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ message }),
  })

  const rawText = await res.text()
  console.log('[Solapi 응답]', { status: res.status, ok: res.ok, body: rawText })

  let data = {}
  try {
    data = JSON.parse(rawText)
  } catch {
    data = { rawText }
  }
  if (!res.ok) {
    throw new Error(data?.errorMessage || `Solapi error (${res.status}): ${rawText}`)
  }
  return data
}

