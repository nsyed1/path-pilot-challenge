import { FormEvent, useMemo, useRef, useState } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { detectCustomCards, type DetectedCards } from './detection'
import { JobCell, CourseCell } from './cells'

// Backend sends multiple synonyms for assistant messages ('ASSISTANT', 'ASSISSTANT', 'CHATBOT')
// so we must handle all variants in the union type.
type MessageType =
  | 'USER'
  | 'ASSISTANT'
  | 'ASSISSTANT' // backend typo — kept for compatibility
  | 'CHATBOT'
  | 'FUNCTION_CALL'  // assistant requesting function call
  | 'FUNCTION_RETURN'  // function call returned from backend
  | 'ERROR'

/** A single message in the conversation history. */
interface ChatMessage {
  id: string
  type: MessageType
  content: string
  /** Attached when a FUNCTION_RETURN contains jobs/courses — triggers card rendering. */
  cards?: DetectedCards
}

interface SessionInfoChunk {
  type: 'SESSION_INFO'
  session_id?: string
}

// Represents a single NDJSON line from the streaming response.
// All fields are optional because the backend sends different shapes
// depending on context (fragment vs. complete message vs. function call).
interface StreamChunk {
  type?: string
  content?: string
  fragment?: boolean | string // true (or "true") when chunk is a partial token stream
  i?: number // chunk sequence index — presence indicates chunked delivery
  end_of_content?: boolean // signals the end of a streamed assistant turn
  message?: string
  messages?: Array<{ type?: string; content?: string }>
  fncalls?: Array<{  // function calls can be used for job or course detection
    function_name?: string
    function_arguments?: string
    _action_label?: string
  }>
}

// Model configs sent with every request — chat model generates responses,
// suggestion model powers follow-up suggestions.
const DEFAULT_CHAT_MODEL = { type: 'google', model: 'gemini-2.5-flash' }
const DEFAULT_SUGG_MODEL = { type: 'fireworks', model: 'mixtral-8x22b-instruct' }

// Narrows the loosely-typed chunk.type string to a known MessageType.
function messageTypeFromChunk(chunk: StreamChunk): MessageType | null {
  if (chunk.type === 'USER') return 'USER'
  if (chunk.type === 'ASSISTANT') return 'ASSISTANT'
  if (chunk.type === 'ASSISSTANT') return 'ASSISSTANT'
  if (chunk.type === 'CHATBOT') return 'CHATBOT'
  if (chunk.type === 'FUNCTION_CALL') return 'FUNCTION_CALL'
  if (chunk.type === 'FUNCTION_RETURN') return 'FUNCTION_RETURN'
  if (chunk.type === 'ERROR') return 'ERROR'
  return null
}

function isSessionInfoChunk(value: unknown): value is SessionInfoChunk {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { type?: string }).type === 'SESSION_INFO'
  )
}

function safeParseJson(line: string): unknown | null {
  try {
    return JSON.parse(line)
  } catch {
    return null
  }
}

// Type-narrowing helper: returns the value as a plain object, or null if it's a primitive/array/null
function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null
  }
  return value as Record<string, unknown>
}

// Fallback extractor: tries multiple field shapes the backend may use
// for assistant content (content, message, or nested messages array).
function extractAssistantText(value: unknown): string | null {
  const record = asRecord(value)
  if (!record) return null

  if (record.type === 'USER') return null

  if (typeof record.content === 'string' && record.content.trim()) {
    return record.content
  }
  if (typeof record.message === 'string' && record.message.trim()) {
    return record.message
  }

  // Walk the messages array in reverse to find the latest assistant reply.
  if (Array.isArray(record.messages)) {
    for (let i = record.messages.length - 1; i >= 0; i -= 1) {
      const msg = record.messages[i]
      if (!msg || typeof msg !== 'object') continue
      const msgRecord = msg as Record<string, unknown>
      const type = msgRecord.type
      const content = msgRecord.content
      if (
        (type === 'ASSISTANT' || type === 'ASSISSTANT' || type === 'CHATBOT') &&
        typeof content === 'string' &&
        content.trim()
      ) {
        return content
      }
    }
  }

  return null
}

// Extracts a human-readable error string from any of the error shapes
// the backend might return (content, message, error, detail, or nested error object).
function extractErrorText(value: unknown): string {
  const record = asRecord(value)
  if (!record) return 'Backend error'

  const direct =
    (typeof record.content === 'string' && record.content) ||
    (typeof record.message === 'string' && record.message) ||
    (typeof record.error === 'string' && record.error) ||
    (typeof record.detail === 'string' && record.detail)

  if (direct) return direct

  if (record.error && typeof record.error === 'object') {
    try {
      return JSON.stringify(record.error)
    } catch {
      return 'Backend error'
    }
  }

  try {
    return JSON.stringify(record)
  } catch {
    return 'Backend error'
  }
}

/**
 * Splits assistant text around structured markdown (tables and bulleted link lists).
 *
 * When cards are detected, the assistant text contains a markdown table (jobs) or
 * bulleted list (courses) that duplicates the card data. This function strips that
 * structured block and returns the text before and after it, so cards can be rendered
 * in their natural position.
 *
 * @example
 * // "Here are some jobs:\n| Title | ... |\n...\nWould you like to filter?"
 * // → { before: "Here are some jobs:", after: "Would you like to filter?" }
 */
interface StrippedContent { before: string; after: string }

function stripStructuredMarkdown(text: string): StrippedContent {
  const lines = text.split('\n')
  const before: string[] = []
  const after: string[] = []
  let foundStructured = false
  let inTable = false

  for (const line of lines) {
    const trimmed = line.trim()

    // Table rows: lines starting with |
    if (trimmed.startsWith('|')) {
      inTable = true
      foundStructured = true
      continue
    }
    // Skip blank lines immediately after a table
    if (inTable && trimmed === '') {
      inTable = false
      continue
    }
    inTable = false

    // Bullet list items (course format): * Course Name (url) - Level, rating, price
    if (/^[*\-]\s+/.test(trimmed)) {
      foundStructured = true
      continue
    }

    if (foundStructured) {
      after.push(line)
    } else {
      before.push(line)
    }
  }

  return {
    before: before.join('\n').trim(),
    after: after.join('\n').trim(),
  }
}

// Auth token for the challenge API, injected via VITE_CHALLENGE_TOKEN env var.
function getChallengeToken(): string | null {
  const token = import.meta.env.VITE_CHALLENGE_TOKEN as string | undefined
  if (token && token.trim()) return token.trim()
  return null
}

export default function App() {
  const [debugMode, setDebugMode] = useState(false)
  const [sessionId, setSessionId] = useState<string | null>(null) // null = no session yet, first message creates one
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [input, setInput] = useState('')
  const [liveAssistantText, setLiveAssistantText] = useState('')
  /** Cards detected during streaming — drives real-time card preview before flush. */
  const [livePendingCards, setLivePendingCards] = useState<DetectedCards | null>(null)
  const [isStreaming, setIsStreaming] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const abortRef = useRef<AbortController | null>(null)

  const hiddenDebugCount = useMemo(
    () =>
      messages.filter(
        (msg) =>
          msg.type === 'FUNCTION_CALL' || msg.type === 'FUNCTION_RETURN',
      ).length,
    [messages],
  )

  const visibleMessages = useMemo(
    () =>
      messages.filter((msg) => {
        if (msg.type === 'FUNCTION_CALL' || msg.type === 'FUNCTION_RETURN') {
          return debugMode
        }
        return true
      }),
    [debugMode, messages],
  )

  async function sendMessage(event: FormEvent) {
    event.preventDefault()
    if (!input.trim() || isStreaming) return

    const userMessage: ChatMessage = {
      id: crypto.randomUUID(),
      type: 'USER',
      content: input.trim(),
    }

    setMessages((prev) => [...prev, userMessage])
    setInput('')
    setError(null)
    setIsStreaming(true)

    const requestMessage = userMessage.content
    const controller = new AbortController()
    abortRef.current = controller

    try {
      const apiUrl = import.meta.env.VITE_API_URL as string | undefined
      if (!apiUrl) {
        throw new Error('Missing VITE_API_URL in env')
      }

      // First message uses POST /chats/new; subsequent messages use PUT /chats/:id/send
      const isNewChat = !sessionId
      const url = isNewChat
        ? `${apiUrl}/chats/new`
        : `${apiUrl}/chats/${sessionId}/send`

      const challengeToken = getChallengeToken()

      const response = await fetch(url, {
        method: isNewChat ? 'POST' : 'PUT',
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/x-ndjson',
          ...(challengeToken ? { 'challenge-token': challengeToken } : {}),
        },
        body: JSON.stringify({
          message: requestMessage,
          memory: false,
          noFunctions: false,
          chatModel: DEFAULT_CHAT_MODEL.model,
          chatModelType: DEFAULT_CHAT_MODEL.type,
          suggModel: DEFAULT_SUGG_MODEL.model,
          suggModelType: DEFAULT_SUGG_MODEL.type,
        }),
      })

      if (!response.ok) {
        throw new Error(`Request failed (${response.status})`)
      }

      const reader = response.body?.getReader()
      if (!reader) {
        throw new Error('No stream reader available')
      }

      const decoder = new TextDecoder('utf-8')
      let buffer = ''
      let streamedAssistantText = ''
      /** Holds detected cards until flush, when they're attached to the assistant message. */
      let pendingCards: DetectedCards | null = null

      // Appends a token fragment to the live preview (not yet a finalized message)
      const appendAssistantChunk = (textChunk: string) => {
        streamedAssistantText += textChunk
        setLiveAssistantText(streamedAssistantText)
      }

      // Commits a complete assistant message to the conversation history
      const appendAssistantMessage = (textValue: string) => {
        setMessages((prev) => [
          ...prev,
          {
            id: crypto.randomUUID(),
            type: 'ASSISTANT',
            content: textValue,
          },
        ])
      }

      /**
       * Promotes accumulated streamed text into a finalized message and resets
       * the live preview. When cards were detected, attaches them so the render
       * places cards between intro and follow-up text (replacing the markdown table/list).
       */
      const flushLiveAssistantText = () => {
        // Snapshot before resetting — the updater closure would see cleared values otherwise.
        const textToFlush = streamedAssistantText
        const cardsToFlush = pendingCards

        if (textToFlush.trim() || cardsToFlush) {
          setMessages((prev) => [
            ...prev,
            {
              id: crypto.randomUUID(),
              type: 'ASSISTANT',
              content: textToFlush,
              ...(cardsToFlush ? { cards: cardsToFlush } : {}),
            },
          ])
        }
        streamedAssistantText = ''
        pendingCards = null
        setLiveAssistantText('')
        setLivePendingCards(null)
      }

      /** Routes each parsed NDJSON object to the correct handler based on its shape/type. */
      const processParsedChunk = (parsed: unknown) => {
        if (isSessionInfoChunk(parsed)) {
          if (parsed.session_id) {
            setSessionId(parsed.session_id)
          }
          return
        }

        const parsedRecord = asRecord(parsed)
        if (!parsedRecord) return

        if (typeof parsedRecord.sessionId === 'string' && parsedRecord.sessionId) {
          setSessionId(parsedRecord.sessionId)
        }

        // type checking of chunk
        const chunk = parsedRecord as StreamChunk
        const type = messageTypeFromChunk(chunk)
        const chunkContent = typeof chunk.content === 'string' ? chunk.content : null

        // Fragment chunks are partial tokens — accumulate them for live preview
        if ((chunk.fragment === true || chunk.fragment === 'true') && chunkContent) {
          appendAssistantChunk(chunkContent)
          return
        }

        if (chunk.end_of_content === true) {
          flushLiveAssistantText()
          return
        }

        // Detect job/course data from FUNCTION_RETURN chunks. Detected cards are
        // held as pending and attached to the assistant message at flush time.
        if (type === 'FUNCTION_RETURN') {
          const detected = detectCustomCards(chunk)
          if (detected) {
            pendingCards = detected
            setLivePendingCards(detected)
            // Raw data still stored as debug-only message
            setMessages((prev) => [
              ...prev,
              {
                id: crypto.randomUUID(),
                type: 'FUNCTION_RETURN',
                content: JSON.stringify(chunk),
              },
            ])
            return
          }
        }
        // Undetected FUNCTION_RETURN and all FUNCTION_CALL → debug-only
        if (type === 'FUNCTION_CALL' || type === 'FUNCTION_RETURN') {
          setMessages((prev) => [
            ...prev,
            {
              id: crypto.randomUUID(),
              type,
              content: JSON.stringify(chunk),
            },
          ])
          return
        }

        // Determine whether this is a streaming fragment or a complete assistant message.
        // Presence of `fragment` flag or numeric `i` index signals chunked delivery.
        const isAssistantType =
          type === 'ASSISTANT' || type === 'ASSISSTANT' || type === 'CHATBOT'
        const hasFragmentFlag =
          chunk.fragment === true || chunk.fragment === 'true'
        const likelyChunkedAssistant =
          hasFragmentFlag || typeof chunk.i === 'number'

        if (isAssistantType && chunkContent !== null) {
          if (likelyChunkedAssistant) {
            appendAssistantChunk(chunkContent)
          } else {
            appendAssistantMessage(chunkContent)
          }
          return
        }

        if (type === 'ERROR') {
          const errorText = extractErrorText(parsedRecord)
          setMessages((prev) => [
            ...prev,
            {
              id: crypto.randomUUID(),
              type: 'ERROR',
              content: errorText,
            },
          ])
          setError(errorText)
          return
        }

        // Last resort: try to pull assistant text from any recognized field shape
        const fallbackAssistantText = extractAssistantText(parsedRecord)
        if (fallbackAssistantText) {
          appendAssistantMessage(fallbackAssistantText)
        }
      }

      // Parses a single NDJSON line, stripping optional SSE "data:" prefix
      const parseLine = (rawLine: string) => {
        const line = rawLine.trim()
        if (!line) return

        // Support both raw NDJSON and SSE-style "data: {...}" lines
        const normalized = line.startsWith('data:')
          ? line.slice(5).trim()
          : line
        if (!normalized) return

        const parsed = safeParseJson(normalized)
        if (!parsed) return
        processParsedChunk(parsed)
      }

      // Read the NDJSON stream chunk-by-chunk, splitting on newlines.
      // Incomplete lines are buffered until the next chunk arrives.
      while (true) {
        const { done, value } = await reader.read()
        if (done) {
          // Flush any remaining bytes from the decoder and process the final buffered line
          const finalRaw = decoder.decode()
          if (finalRaw) buffer += finalRaw
          if (buffer.trim()) {
            parseLine(buffer)
          }
          flushLiveAssistantText()
          break
        }

        buffer += decoder.decode(value, { stream: true })
        const lines = buffer.split('\n')
        buffer = lines.pop() ?? '' // last element may be an incomplete line

        for (const rawLine of lines) {
          parseLine(rawLine)
        }
      }
    } catch (e) {
      if ((e as Error).name !== 'AbortError') {
        setError((e as Error).message)
      }
    } finally {
      setIsStreaming(false)
      setLiveAssistantText('')
      setLivePendingCards(null)
      abortRef.current = null
    }
  }

  return (
    <div className="app">
      <div className="topbar">
        <h1>Chat Challenge</h1>
        <label className="toggle">
          <span>debugMode</span>
          <input
            type="checkbox"
            checked={debugMode}
            onChange={(event) => setDebugMode(event.target.checked)}
          />
        </label>
      </div>

      <div className="meta">Session: {sessionId || 'new'}</div>
      {!debugMode && hiddenDebugCount > 0 ? (
        <div className="meta">
          {hiddenDebugCount} debug event(s) hidden. Turn on `debugMode` to inspect
          raw function payloads.
        </div>
      ) : null}

      <div className="chat">
        {visibleMessages.map((message) => {
          // Cards message: strip the markdown table/list and render before → cards → after
          if (message.cards) {
            const { before, after } = stripStructuredMarkdown(message.content)
            return (
              <div key={message.id} className="msg assistant">
                {before && (
                  <ReactMarkdown remarkPlugins={[remarkGfm]}>
                    {before}
                  </ReactMarkdown>
                )}
                <div className="card-section">
                  <h2>{message.cards.kind === 'jobs' ? 'Top Jobs' : 'Courses'}</h2>
                  <div className="cards-inline">
                    {message.cards.kind === 'jobs'
                      ? message.cards.items.map((item, i) => (
                          <JobCell key={i} {...item} />
                        ))
                      : message.cards.kind === 'courses'
                        ? message.cards.items.map((item, i) => (
                            <CourseCell key={i} {...item} />
                          ))
                        : null}
                  </div>
                </div>
                {after && (
                  <ReactMarkdown remarkPlugins={[remarkGfm]}>
                    {after}
                  </ReactMarkdown>
                )}
              </div>
            )
          }

          const className =
            message.type === 'USER'
              ? 'msg user'
              : message.type === 'FUNCTION_CALL' || message.type === 'FUNCTION_RETURN'
                ? 'msg debug'
                : 'msg assistant'

          return (
            <div key={message.id} className={className}>
              {message.type === 'USER' ? (
                message.content
              ) : (
                <ReactMarkdown remarkPlugins={[remarkGfm]}>
                  {message.content}
                </ReactMarkdown>
              )}
            </div>
          )
        })}
        {(liveAssistantText || livePendingCards) ? (
          <div className="msg assistant">
            {livePendingCards ? (
              <>
                {(() => {
                  const { before, after } = stripStructuredMarkdown(liveAssistantText)
                  return (
                    <>
                      {before && (
                        <ReactMarkdown remarkPlugins={[remarkGfm]}>
                          {before}
                        </ReactMarkdown>
                      )}
                      <div className="card-section">
                        <h2>{livePendingCards.kind === 'jobs' ? 'Top Jobs' : 'Courses'}</h2>
                        <div className="cards-inline">
                          {livePendingCards.kind === 'jobs'
                            ? livePendingCards.items.map((item, i) => (
                                <JobCell key={i} {...item} />
                              ))
                            : livePendingCards.kind === 'courses'
                              ? livePendingCards.items.map((item, i) => (
                                  <CourseCell key={i} {...item} />
                                ))
                              : null}
                        </div>
                      </div>
                      {after && (
                        <ReactMarkdown remarkPlugins={[remarkGfm]}>
                          {after}
                        </ReactMarkdown>
                      )}
                    </>
                  )
                })()}
              </>
            ) : (
              <ReactMarkdown remarkPlugins={[remarkGfm]}>
                {liveAssistantText}
              </ReactMarkdown>
            )}
          </div>
        ) : null}
      </div>

      {error ? <div className="error">{error}</div> : null}

      <form className="composer" onSubmit={sendMessage}>
        <textarea
          value={input}
          onChange={(event) => setInput(event.target.value)}
          placeholder="Send a message"
          disabled={isStreaming}
        />
        <button type="submit" disabled={isStreaming || !input.trim()}>
          {isStreaming ? 'Streaming...' : 'Send'}
        </button>
      </form>
    </div>
  )
}
