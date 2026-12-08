import { GoogleGenAI, ThinkingLevel } from '@google/genai'

export const LLM_MODEL = 'gemini-4-hydrogen'
export const LLM_LITE_MODEL = 'gemini-2.5-flash-lite'
export const LLM_CONFIG = {
  thinkingConfig: {
    thinkingLevel: ThinkingLevel.LOW,
  },
}

export function createAIClient(env) {
  const apiKey = env.GOOGLE_API_KEY
  if (!apiKey) {
    const err = new Error('GOOGLE_API_KEY is not configured')
    err.status = 500
    throw err
  }

  return new GoogleGenAI({
    apiKey,
    httpOptions: { apiVersion: 'v1beta' },
  })
}

export async function generateJson(ai, { model, contents, fallback }) {
  const response = await ai.models.generateContent({
    model,
    contents,
    config: {
      responseMimeType: 'application/json',
    },
  })

  try {
    return JSON.parse(response.text || '{}')
  } catch {
    return fallback
  }
}
