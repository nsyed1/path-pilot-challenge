# Sample API Response Shapes

Collected 2026-03-18 via Playwright against dev.pathpilot.sandrews.io

## FUNCTION_CALL chunk shape (both jobs and courses)

```json
{
  "type": "FUNCTION_CALL",
  "dt": "2026-03-18T03:37:33.747Z",
  "i": 2,
  "fncalls": [
    {
      "function_name": "get_top_jobs",
      "_action_label": "seeking top jobs",
      "function_arguments": "{\"advanced_title_filter\": \"Machine Learning\", \"unique\": true}"
    }
  ]
}
```

```json
{
  "type": "FUNCTION_CALL",
  "dt": "2026-03-18T03:39:20.460Z",
  "i": 6,
  "fncalls": [
    {
      "function_name": "get_udemy_courses",
      "_action_label": "Searching for courses",
      "function_arguments": "{\"search_id\": \"machine_learning_courses_1\", \"text\": \"Machine Learning\", \"raw_query_text\": \"show me some machine learning courses\"}"
    }
  ]
}
```

## FUNCTION_RETURN chunk shape

Both share the same outer envelope:
```json
{
  "type": "FUNCTION_RETURN",
  "dt": "...",
  "i": 3,
  "function_name": "get_top_jobs" | "get_udemy_courses",
  "content": "<JSON string of array>"
}
```

### Job item (from `get_top_jobs`)

Keys: badges, company, company_logo, description, employment_type, fit_explanation, fit_score, id, location, posting_date, salary_range_high, salary_range_low, salary_unit, skills, title, url, viewed

```json
{
  "badges": [],
  "company": "Royal Bank of Canada",
  "company_logo": "https://assets.phenompeople.com/...",
  "description": "Job Description\nWhat's the opportunity?...",
  "employment_type": ["FULL_TIME"],
  "fit_explanation": null,
  "fit_score": null,
  "id": "2061962204",
  "location": "Vancouver, British Columbia, Canada",
  "posting_date": "2026-03-18T00:00:00",
  "salary_range_high": null,
  "salary_range_low": null,
  "salary_unit": null,
  "skills": [
    "Machine Learning",
    "Software Engineering",
    "Data Pre-processing",
    "ML Algorithms",
    "Pipelines",
    "Deployment",
    "Monitoring",
    "Python"
  ],
  "title": "Machine Learning Software  Engineer II",
  "url": "https://jobs.rbc.com/ca/en/job/R-0000156247/Machine-Learning-Software-Engineer-II",
  "viewed": false
}
```

### Course item (from `get_udemy_courses`)

Keys: course_id, image_240x135, level, price, rating, title, url

```json
{
  "course_id": 3662654,
  "image_240x135": "https://img-c.udemycdn.com/course/240x135/3662654_ced6.jpg",
  "level": "All Levels",
  "price": "€19.99",
  "rating": 4.3,
  "title": "Masterclass of  Machine Learning with Python",
  "url": "https://trk.udemy.com/c/4881224/3227798/39854?prodsku=course.3662654&u=..."
}
```

## Mapping to Cell Props

### JobCellProps ← Job item
| CellProp     | Source field    | Notes                                |
|-------------|----------------|--------------------------------------|
| title       | title          | direct                               |
| company     | company        | direct                               |
| location    | location       | direct                               |
| companyLogo | company_logo   | snake_case → camelCase               |
| fitScore    | fit_score      | may be null                          |
| url         | url            | direct                               |
| skills      | skills         | string array, direct                 |

### CourseCellProps ← Course item
| CellProp  | Source field    | Notes                                |
|-----------|----------------|--------------------------------------|
| title     | title          | direct                               |
| provider  | (not present)  | not in payload — default "Udemy"?    |
| level     | level          | direct                               |
| image     | image_240x135  | different key name                   |
| rating    | rating         | number → string                      |
| price     | price          | direct (already a string like "€19.99") |
| url       | url            | direct                               |

## Detection Strategy

### Primary: function_name on FUNCTION_RETURN
- `get_top_jobs` → jobs
- `get_udemy_courses` → courses

### Fallback: field-based heuristics on content items
- Job signals: `company`, `company_logo`, `employment_type`, `fit_score`, `salary_range_high`, `posting_date`
- Course signals: `course_id`, `level`, `rating`, `price`
