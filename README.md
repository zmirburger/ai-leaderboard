# AI Leader Dashboard

Daily-refreshed view of the leading AI model across four priorities.

**Live URL:** https://airank.zmirburger.com/ — bookmark on phone home screen for one-tap access.

## Priorities & weights

| Priority | Weight |
|----------|--------|
| Accuracy & low hallucination | 25% |
| Long context & instructions | 25% |
| Autonomous agent | 25% |
| Cost efficiency ($ / solved task) | 25% |

To change weights, edit `data.json` and re-run `refresh.py` (or adjust custom weight sliders in the dashboard UI).

## Refresh

- **Automatic:** daily at 8am MYT (00:00 UTC) via GitHub Actions
- **Manual:** ask Claude / Antigravity to "refresh my AI dashboard" — runs locally and pushes

## Files

| File | Purpose |
|------|---------|
| `index.html` | The dashboard (reads data.json) |
| `data.json` | Current scores + model info |
| `refresh.py` | Scraper that updates data.json |
| `sources.md` | All source URLs being scraped |
| `CLAUDE.md` | Project context |
| `.github/workflows/daily-refresh.yml` | Cron config |

## Tracked benchmarks

**Agent:** Terminal-Bench 4.1 (AA), AutomationBench (AA), FrontierCode 2.0 (AA), Terminal-Bench Science (AA)
**Accuracy:** AA Intelligence Index v5.1, AA Omniscience Accuracy, AA Omniscience Non-Hallucination, BenchLM
**Long context:** GDP.pdf v1.1 (AA)
**Cost:** AA Cost / Solved Task (AA Cost per Task ÷ Intelligence Index)
**Reference (Efficiency & Details tabs):** The Singularity Gate (post-cutoff scientific discovery, `API $/Task`, `Sub %/100`, `$/Solved`)

## Tracked vendors

Anthropic (Claude Fable/Opus/Sonnet/Haiku), OpenAI (GPT Astra/Sol/Terra/Luna), Google (Gemini Carbon/Neon/Hydrogen/Helium), xAI (Grok)

## Hosting

Served by **Cloudflare Pages** at https://airank.zmirburger.com/ — connected to this repo,
production branch `main`, no build command, output directory `/`. Every push to `main`
(including the daily GitHub Actions refresh commit) triggers an automatic redeploy.
GitHub Pages is no longer used.
