import { listAllDocuments } from '../firestore.js'

const META_KEYS = new Set(['id', 'createTime', 'updateTime'])

export async function getProductsSnapshot(env) {
  const documents = await listAllDocuments(env, 'products')
  const fieldSet = new Set()

  for (const doc of documents) {
    for (const key of Object.keys(doc)) {
      if (!META_KEYS.has(key)) {
        fieldSet.add(key)
      }
    }
  }

  return {
    documents,
    fields: Array.from(fieldSet).sort(),
  }
}

export function buildMatchedDocuments(documents, matchedIds) {
  const matchedSet = new Set(matchedIds.map(String))
  const result = []

  for (const doc of documents) {
    if (matchedSet.has(String(doc.id))) {
      result.push(doc)
      continue
    }

    const matchedFields = {}
    let hasMatch = false

    for (const [key, val] of Object.entries(doc)) {
      if (META_KEYS.has(key)) continue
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

export function getProductNames(documents, fields) {
  if (fields.length > 0) {
    return fields
  }

  return Array.from(
    new Set(
      documents.flatMap((doc) =>
        Object.keys(doc).filter((k) => k !== 'id' && k !== 'createTime' && k !== 'updateTime')
      )
    )
  )
}

export function compactProducts(documents) {
  return documents.map(({ createTime, updateTime, ...rest }) => rest)
}
