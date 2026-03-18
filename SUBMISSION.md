# Submission Notes

## Candidate Tasks

### 1. Detect when a response contains jobs or courses

Detection is handled in `src/detection.ts` — a standalone module with no App-internal dependencies.

**Two-layer classification:**

- **Primary — function name matching:** Substring match on the `function_name` field of `FUNCTION_RETURN` chunks. Uses plural `"jobs"` (not `"job"`) to avoid false positives from unrelated functions like `get_candidate_job_search_criteria`. Matches `"course"` and `"udemy"` for course detection.

- **Fallback — field signal scoring:** When `function_name` is missing or unrecognized, scores the first item's keys against domain-specific signal sets (e.g. `company`, `company_logo`, `fit_score` for jobs; `course_id`, `level`, `rating`, `price` for courses). Requires 2+ matching signals to avoid false positives.

**Files:** `src/detection.ts` (lines 89–104)

---

### 2. Render jobs/courses using the included card components

Cards render inline within the assistant message bubble — not as separate messages. The flow:

1. `FUNCTION_RETURN` chunks are intercepted during streaming and passed to `detectCustomCards()`
2. Detected cards are held as `pendingCards` until the assistant text finishes streaming
3. At flush time, cards are attached to the assistant message (`message.cards`)
4. The render splits the assistant text around the redundant markdown table/list using `stripStructuredMarkdown()`, then renders: **intro text → card section → follow-up text**

This produces a natural reading flow — "Here are some jobs:" followed by rich cards, followed by "Would you like to filter?" — all in one bubble.

**Live preview:** During streaming, `livePendingCards` state mirrors `pendingCards` so cards appear in real-time before the message is finalized. The markdown table/list is stripped in real-time as it streams in.

**Files:** `src/App.tsx` (flush logic lines 336–360, render lines 545–576, live preview lines 597–639)

---

### 3. Add skills list to each Job card

Added a `skills` field to `JobCellProps` and rendered it as a tag list below the job details. Skills span the full card width using `grid-column: 1 / -1`.

**Files:** `src/cells.tsx` (lines 11, 72–81), `src/styles.css` (lines 216–235), `src/detection.ts` (`normalizeJob` lines 176–178)

---

## Evaluation Focus

### Detection logic quality

| Aspect | Approach |
|--------|----------|
| **Reliable detection from streamed events** | Two-layer classification — function name first, field heuristics as fallback. Handles unknown or missing function names gracefully. |
| **Cards vs plain text decision** | Only `FUNCTION_RETURN` chunks trigger detection. Cards attach to the assistant message and replace the redundant markdown table/list, preserving surrounding conversational text. |

### Data mapping consistency

| Aspect | Approach |
|--------|----------|
| **Field normalization** | `normalizeJob` and `normalizeCourse` map snake_case backend fields to camelCase props with safe fallbacks via a `str()` helper that handles missing fields, null values, and number→string coercion. |
| **Variable payload shapes** | `parseContentArray` handles both array and single-object payloads. Course `provider` is inferred from `function_name` since it's absent from the payload. |

### Robustness and maintainability

| Aspect | Approach |
|--------|----------|
| **Separation of concerns** | Detection/normalization is isolated in `src/detection.ts` with no App dependencies. Card components in `src/cells.tsx` are pure presentational. `App.tsx` handles streaming and orchestration. |
| **Extensibility** | Adding a new card type requires: one union member, one classifier entry, one signal set, one normalizer, one switch case. The module header documents this. |
| **Closure safety** | The flush function snapshots mutable `let` variables before passing them to React's async state updater — prevents a class of bugs where values are read after being cleared. |

---

## Architecture

```
Stream chunks (NDJSON)
  │
  ├─ FUNCTION_RETURN ──► detectCustomCards() ──► pendingCards (held)
  │                         │
  │                         ├─ classifyByFunctionName()
  │                         ├─ classifyByFieldSignals()
  │                         └─ normalizeJob() / normalizeCourse()
  │
  ├─ ASSISTANT fragments ──► streamedAssistantText (accumulated)
  │
  └─ end_of_content ──► flush ──► message { content, cards }
                                      │
                                      └─ render: before + cards + after
```
