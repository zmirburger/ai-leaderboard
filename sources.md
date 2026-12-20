# Sources fetched by refresh.py

Every source is fetched as a full leaderboard (all models), cached in `data.json` → `raw_benchmarks`, and turned into scores by `BENCHMARKS` in refresh.py. See CLAUDE.md → "Composite calculation".

## Benchmark sources

| Source | Endpoint | Feeds | Key? |
|--------|----------|-------|------|
| Artificial Analysis | https://artificialanalysis.ai/leaderboards/models (RSC stream) | Intelligence Index v5.1, Omniscience Accuracy, Omniscience Non-Hallucination (accuracy) · GDP.pdf v1.1 (long context) · Terminal-Bench 4.1, AutomationBench, FrontierCode 2.0, Terminal-Bench Science (agent) · Cost per Solved Task = Cost per Task ÷ (II/100) (cost) · Cost per Task (Efficiency tab) | no |
| BenchLM | https://benchlm.ai/api/leaderboard | accuracy (peak effort per model) | no |
| The Singularity Gate | https://singularitygate.org/leaderboard-data.js | Efficiency tab (`score`, `API $/Task`, `Sub %/100`, `$/Solved`) + Reference benchmark card (not in 4-priority composite) | no |

## Vendor release pages

- **Anthropic** — https://platform.claude.com/docs/en/release-notes/overview (+ AA `models_arr` release metadata)
- **OpenAI** — https://artificialanalysis.ai/leaderboards/models (`models_arr` release metadata + `/models/<slug>` `releaseDate` on bump)
- **Google DeepMind** — https://ai.google.dev/gemini-api/docs/changelog (+ AA `models_arr` release metadata)
- **xAI** — https://docs.x.ai/developers/release-notes (+ AA `models_arr` release metadata)

## Dropped

- **Terminal-Bench 4.0, τ-Bench Banking, DeepSWE, & METR Time Horizon** (2026-12-20): Deprecated or stalled (>90d without testing current releases). Replaced on Agent by Terminal-Bench 4.1, AutomationBench, FrontierCode 2.0, and Terminal-Bench Science from AA RSC. AA Omniscience Accuracy & Non-Hallucination were restored from AA RSC.

- **AA blended price ($/MTok) & DeepSWE $/task** (2026-11-24): List $/MTok was identical across reasoning efforts (causing Medium/High ties on Gemini 4), and DeepSWE $/task missed 12/24 models and relied on 9 inherited rows. Standardized Cost on AA Cost per Solved Task (`intelligenceIndexCostPerTask ÷ (intelligenceIndex / 100)`).
- **AA Long-Context Reasoning (AA-LCR)** (2026-11-21): AA dropped AA-LCR from Intelligence Index v5.0.1 launch evaluations after 2026-11-09 (omitting Hydrogen, Neon, and GPT-6.2), creating a split scoring regime when mixed with GDP.pdf. Standardized long context on GDP.pdf across all tracked models.
- **Vectara HHEM** (2026-10-12): Stalled on legacy versions (only listed Claude 4.7 and Gemini 3 Preview), causing persistent provisional scores across all current models. Accuracy is now evaluated via AA Intelligence Index and BenchLM.
- Scraping AA's HTML pages, LMArena, τ-bench README, BrowseComp, Scale SEAL, and Fiction.LiveBench. They were either never fetched automatically (their top-3 lists were typed in by hand) or failed to parse on every run. The AA API replaces the AA pages. AA Omniscience isn't in the API, so it's dropped.
- AA IFBench, Terminal-Bench Hard and τ²-Bench (2026-09-30): AA stopped running them on new models (no Claude 5.x, GPT-6, Gemini 3.8 or Grok 4.7 rows), so every current model was scored on its predecessor's result. Terminal-Bench 4.0 and τ-Bench Banking replace the agent ones; IFBench has no AA successor.
