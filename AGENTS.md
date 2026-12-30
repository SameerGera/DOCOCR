# Workspace Rules (Read Before Every Turn)

## Execution Discipline
- You are the implementation executor. Every architectural decision, schema field, route path, model ID, and UI layout in the user's prompt is already finalized—implement it literally without redesigning, renaming fields, or swapping libraries.
- Write complete, production-ready code. Zero `TODO`, `pass`, `NotImplementedError`, or stubbed handlers.
- Do not install packages outside the prompt's explicit dependency list.
- Do not launch a browser or dev server to "visually check" your work; rely strictly on the CLI verification commands given in the prompt.
- Batch independent file reads in parallel.
- Stop tool calls immediately once the verification command exits `0`, and reply with only: (1) list of created/modified files, and (2) exact verification stdout.

## Hard Security & Clinical Safety Invariants
- Never log, print, or return raw LLM API keys in any HTTP response, error message, URL query string, or test log.
- Never store API keys or raw prescription images in frontend `localStorage` or `sessionStorage`.
- Never call LLM provider APIs directly from browser/frontend code; all inference goes through the FastAPI backend.
- Always validate Vision LLM JSON output through Pydantic v2 before returning it to the client.
- Never use `temperature` overrides or deprecated `thinking_budget` parameters on Gemini 4 / Gemini Helium API calls.
