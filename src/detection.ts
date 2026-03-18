/**
 * Detection and normalization layer for job/course card data.
 *
 * Parses FUNCTION_RETURN chunks from the streaming API, classifies whether the
 * payload contains jobs or courses, and normalizes backend field shapes into
 * the stable props that JobCell and CourseCell expect.
 *
 * Architecture:
 *   detectCustomCards(chunk)        — entry point, returns DetectedCards | null
 *   classifyByFunctionName(name)   — primary: substring match on function_name
 *   classifyByFieldSignals(item)   — fallback: score item keys against signal sets
 *   normalizeJob / normalizeCourse — snake_case backend → camelCase props
 *
 * Extending with a new card type:
 *   1. Add to the CardType union and DetectedCards discriminated union
 *   2. Add a substring match in classifyByFunctionName
 *   3. Add a signal set + check in classifyByFieldSignals
 *   4. Write a normalizer and add a case in the detectCustomCards switch
 */

import type { JobCellProps, CourseCellProps } from './cells'

// --- Public types -----------------------------------------------------------

export type DetectedCards =
  | { kind: 'jobs'; items: JobCellProps[] }
  | { kind: 'courses'; items: CourseCellProps[] }

/** Minimal shape needed from a StreamChunk — avoids importing App-internal types. */
interface FunctionReturnChunk {
  type?: string
  function_name?: string
  content?: string
}

// --- Detection entry point --------------------------------------------------

/**
 * Takes a parsed NDJSON chunk and returns normalized card data if it contains
 * jobs or courses, or null otherwise.
 *
 * Only processes FUNCTION_RETURN chunks — all other chunk types are ignored.
 * Classification uses two layers: function name matching first, then field
 * heuristics as a fallback.
 *
 * @example
 * // Example FUNCTION_RETURN chunk:
 * // {
 * //   "type": "FUNCTION_RETURN",
 * //   "function_name": "get_top_jobs",
 * //   "content": "[{\"title\":\"ML Engineer\",\"company\":\"Acme\",...}]"
 * // }
 */
export function detectCustomCards(chunk: FunctionReturnChunk): DetectedCards | null {
  // Only FUNCTION_RETURN chunks carry structured tool results
  if (chunk.type !== 'FUNCTION_RETURN') return null

  // content is a JSON string wrapping the array of items
  const items = parseContentArray(chunk.content)
  if (!items || items.length === 0) return null

  // Determine card type: first by function name, then by field heuristics
  const cardType = classifyByFunctionName(chunk.function_name)
    ?? classifyByFieldSignals(items[0])

  if (!cardType) return null

  switch (cardType) {
    case 'jobs':
      return { kind: 'jobs', items: items.map(normalizeJob) }
    case 'courses':
      return { kind: 'courses', items: items.map((item) => normalizeCourse(item, chunk.function_name)) }
    default:
      return null
  }
}

// --- Content parsing --------------------------------------------------------

/**
 * Parses the chunk's JSON content string into an array of plain objects.
 * Handles both array and single-object payloads (single objects are wrapped into [item]).
 */
function parseContentArray(content: unknown): Record<string, unknown>[] | null {
  if (typeof content !== 'string') return null

  let parsed: unknown
  try {
    parsed = JSON.parse(content)
  } catch {
    return null
  }

  if (Array.isArray(parsed)) return parsed.filter(isPlainObject)
  if (isPlainObject(parsed)) return [parsed]
  return null
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// --- Classification ---------------------------------------------------------

type CardType = 'jobs' | 'courses'

/**
 * Primary classification: substring match on function_name.
 *
 * Uses plural "jobs" to avoid false positives (e.g. `get_candidate_job_search_criteria`
 * contains "job" but is not a job listing function).
 *
 * Known function names from sample data:
 *   get_top_jobs      → jobs
 *   get_udemy_courses → courses
 */
function classifyByFunctionName(name: unknown): CardType | null {
  if (typeof name !== 'string') return null
  const lower = name.toLowerCase()
  if (lower.includes('jobs')) return 'jobs'
  if (lower.includes('course') || lower.includes('udemy')) return 'courses'
  return null
}

/**
 * Fallback classification: score the first item's keys against domain-specific
 * signal sets. Requires 2+ matches to avoid false positives on generic payloads.
 */
const JOB_SIGNALS = ['company', 'company_logo', 'employment_type', 'fit_score', 'salary_range_high', 'posting_date']
const COURSE_SIGNALS = ['course_id', 'level', 'rating', 'price']
const SIGNAL_THRESHOLD = 2

function classifyByFieldSignals(item: Record<string, unknown>): CardType | null {
  const keys = Object.keys(item)
  const jobScore = JOB_SIGNALS.filter((s) => keys.includes(s)).length
  const courseScore = COURSE_SIGNALS.filter((s) => keys.includes(s)).length

  if (jobScore >= SIGNAL_THRESHOLD) return 'jobs'
  if (courseScore >= SIGNAL_THRESHOLD) return 'courses'
  return null
}

// --- Normalizers ------------------------------------------------------------

/** Safely reads a string field, coercing numbers and falling back to a default. */
function str(record: Record<string, unknown>, key: string, fallback = ''): string {
  const val = record[key]
  if (typeof val === 'string') return val
  if (typeof val === 'number') return String(val)
  return fallback
}

/**
 * Maps a raw job payload to JobCellProps.
 *
 * Field mapping (snake_case backend → camelCase props):
 *   title        → title        (direct)
 *   company      → company      (direct)
 *   location     → location     (direct)
 *   company_logo → companyLogo  (rename)
 *   fit_score    → fitScore     (rename, may be null)
 *   url          → url          (direct)
 *   skills       → skills       (string array, direct)
 */
function normalizeJob(raw: Record<string, unknown>): JobCellProps {
  return {
    title: str(raw, 'title', 'Untitled'),
    company: str(raw, 'company', 'Unknown'),
    location: str(raw, 'location', 'Unknown'),
    companyLogo: str(raw, 'company_logo') || undefined,
    fitScore: str(raw, 'fit_score') || undefined,
    url: str(raw, 'url') || undefined,
    skills: Array.isArray(raw.skills)
      ? raw.skills.filter((s): s is string => typeof s === 'string')
      : undefined,
  }
}

/**
 * Maps a raw course payload to CourseCellProps.
 * Provider is not in the payload — inferred from function_name.
 *
 * Field mapping:
 *   title         → title     (direct)
 *   (inferred)    → provider  (derived from function_name, e.g. "Udemy")
 *   level         → level     (direct)
 *   image_240x135 → image     (different key name)
 *   rating        → rating    (number → string conversion)
 *   price         → price     (already a string like "€19.99")
 *   url           → url       (direct)
 */
function normalizeCourse(raw: Record<string, unknown>, functionName?: string): CourseCellProps {
  return {
    title: str(raw, 'title', 'Untitled'),
    provider: inferProvider(functionName),
    level: str(raw, 'level', 'Unknown'),
    image: str(raw, 'image_240x135') || undefined,
    rating: str(raw, 'rating') || undefined,
    price: str(raw, 'price') || undefined,
    url: str(raw, 'url') || undefined,
  }
}

/** Infers course provider from function_name substring (e.g. "get_udemy_courses" → "Udemy"). */
function inferProvider(functionName?: string): string {
  if (typeof functionName !== 'string') return 'Unknown'
  const lower = functionName.toLowerCase()
  if (lower.includes('udemy')) return 'Udemy'
  if (lower.includes('coursera')) return 'Coursera'
  if (lower.includes('linkedin')) return 'LinkedIn Learning'
  return 'Unknown'
}
