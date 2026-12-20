#!/usr/bin/env python3
"""
refresh.py — daily refresh for the AI Leader Dashboard.

Strategy:
- Vendor release pages and Artificial Analysis model releases are checked for new frontier tiers.
- Benchmark leaderboards are scraped from Artificial Analysis (RSC stream), BenchLM, and Singularity Gate.
- Each (vendor, tier) pair has its own detector function.
- Downgrade guard: only accept a detected name if version is strictly newer.
- Version picking is numeric on decimal-style floats, so 5 beats 4.5 and 4.5 beats 4.20.
- Per-priority scores are computed from raw benchmark values (see BENCHMARKS);
  nothing is hand-set. A model a board hasn't measured yet inherits the value of
  the newest older version of the same family on that board within the same major version,
  flagged provisional.
- recompute_rankings() auto-updates best_overall and best_per_priority from scores.
"""

from __future__ import annotations
from decimal import Decimal, ROUND_HALF_UP
import json
import math
import re
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

import requests
from bs4 import BeautifulSoup

DATA_PATH = Path(__file__).parent / "data.json"
HEADERS = {
    "User-Agent": "Mozilla/5.0 (compatible; AILeaderDashboard/1.0; +https://github.com/zmirburger/ai-leaderboard)"
}
TIMEOUT = 20

# ---------- helpers ----------

def fetch(url, retries=2, extra_headers=None):
    for attempt in range(retries + 1):
        try:
            r = requests.get(url, headers={**HEADERS, **(extra_headers or {})}, timeout=TIMEOUT)
            r.raise_for_status()
            return r.text
        except Exception as e:
            if attempt < retries:
                time.sleep(2 ** attempt)
                continue
            print(f"  fetch failed: {url} - {e}", file=sys.stderr)
            return None

def load_data():
    return json.loads(DATA_PATH.read_text(encoding="utf-8"))

def save_data(data):
    DATA_PATH.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8", newline="\n")

def _round_half_up(value, ndigits=0):
    d = Decimal(str(round(float(value), 10)))
    q = Decimal("1") if ndigits == 0 else Decimal("1." + "0" * ndigits)
    r = d.quantize(q, rounding=ROUND_HALF_UP)
    return int(r) if ndigits == 0 else float(r)

def _extract_iso_date(text):
    date_match = re.search(r"([A-Z][a-z]+ \d{1,2}, \d{4})", text[:5000])
    if not date_match:
        return ""
    for fmt_str in ("%B %d, %Y", "%b %d, %Y"):
        try:
            return datetime.strptime(date_match.group(1), fmt_str).date().isoformat()
        except ValueError:
            continue
    return ""

def _extract_release_date_near(soup, pattern):
    """Walk headings/sections in soup and return the ISO date for the section where pattern first matches."""
    if not soup:
        return ""
    current_date = ""
    date_re = re.compile(r"\b([A-Z][a-z]{2,8}\s+\d{1,2},\s+\d{4})\b")
    pat_re = re.compile(pattern) if isinstance(pattern, str) else pattern
    for el in soup.find_all(["h1", "h2", "h3", "h4", "p", "li", "div"]):
        txt = _UNICODE_HYPHENS.sub("-", el.get_text(" ", strip=True))
        if not txt:
            continue
        if el.name in ("h1", "h2", "h3", "h4"):
            dm = date_re.search(txt)
            if dm:
                for fmt_str in ("%B %d, %Y", "%b %d, %Y"):
                    try:
                        current_date = datetime.strptime(dm.group(1), fmt_str).date().isoformat()
                        break
                    except ValueError:
                        continue
        if pat_re.search(txt) and current_date:
            return current_date
    return _extract_iso_date(soup.get_text(" ", strip=True))

def _parse_version(name):
    """Extract a comparable version number from a model name for downgrade protection.

    These are decimal-style marketing versions, not semver: "4.5" is four-point-five
    and ranks ABOVE "4.20" (four-point-two), while "5" ranks above both. Compare as a
    float so 5 > 4.5 > 4.20."""
    m = re.search(r'\d+(?:\.\d+)?', name)
    if not m:
        return 0.0
    return float(m.group(0))

_UNICODE_HYPHENS = re.compile("[\u2010\u2011\u2012\u2013\u2014\u2212]")

def _find_best_match(soup, pattern, include_body=False, flags=0):
    """Find ALL matches in headings (preferred) or body; pick the highest version."""
    headings = " | ".join(h.get_text(" ", strip=True) for h in soup.find_all(["h1", "h2", "h3"]))
    headings = _UNICODE_HYPHENS.sub("-", headings)
    body = _UNICODE_HYPHENS.sub("-", soup.get_text(" ", strip=True))
    matches = re.findall(pattern, headings, flags=flags)
    if include_body or not matches:
        matches += re.findall(pattern, body, flags=flags)
    if not matches:
        return None
    if isinstance(matches[0], tuple):
        return max(matches, key=lambda m: _parse_version(m[0]))
    return max(matches, key=_parse_version)

def _result(name, date, url, changelog="(Auto-detected from release notes - full changelog at link)", slug=""):
    return (name, date, changelog, url, slug)

_AA_LEADERBOARD_URL = "https://artificialanalysis.ai/leaderboards/models"
_AA_RSC_SCORES = {
    "aa_gdp": "gdp-pdf",
    "aa_terminalbench_41": "terminalbench-4-1",
    "aa_automationbench": "automationbench-aa",
    "aa_frontiercode": "frontiercode-2-0",
    "aa_tb_science": "terminal-bench-science",
    "aa_omniscience_acc": "omniscience-accuracy",
    "aa_omniscience_nonhalluc": "omniscience-non-hallucination",
}
_aa_rsc_cache = None
_aa_rsc_versions = {}
_aa_slug_date_cache = {}

def _extract_rsc_stream(html):
    """Extract concatenated Next.js RSC push payload from an HTML document."""
    chunks = []
    for m in re.finditer(r'self\.__next_f\.push\(\[1,\s*("(?:\\.|[^"\\])*")\]\)', html or ""):
        try:
            chunks.append(json.loads(m.group(1)))
        except json.JSONDecodeError:
            continue
    return "".join(chunks)

def _get_aa_rsc():
    """Fetch and decode Artificial Analysis Next.js RSC stream once per run.
    Returns (models_list, synthesized_releases_list)."""
    global _aa_rsc_cache, _aa_rsc_versions
    if _aa_rsc_cache is not None:
        return _aa_rsc_cache
    html = fetch(_AA_LEADERBOARD_URL)
    if not html:
        _aa_rsc_cache = ([], [])
        return _aa_rsc_cache
    stream = _extract_rsc_stream(html)
    decoder = json.JSONDecoder()
    models_arr = []
    i = 0
    while (idx := stream.find("[{", i)) != -1:
        try:
            arr, end = decoder.raw_decode(stream, idx)
            if isinstance(arr, list) and arr and isinstance(arr[0], dict):
                keys = arr[0].keys()
                if "scores" in keys and "name" in keys and len(arr) > len(models_arr):
                    models_arr = arr
            i = end
        except json.JSONDecodeError:
            i = idx + 2

    ii_m = re.search(r"Intelligence Index (v\d+\.\d+)", stream)
    gdp_m = re.search(r"GDP\.pdf (v\d+\.\d+)", stream)
    _aa_rsc_versions = {
        "ii_ver": ii_m.group(1) if ii_m else "",
        "gdp_ver": gdp_m.group(1) if gdp_m else "",
    }

    seen_rel = set()
    releases_arr = []
    for it in models_arr:
        cname = (it.get("modelCreatorName") or "").strip()
        rel = it.get("release") or {}
        rname = (rel.get("name") or "").strip()
        rslug = (rel.get("slug") or "").strip()
        if not rname:
            continue
        key = (cname, rname, rslug)
        if key in seen_rel:
            continue
        seen_rel.add(key)
        releases_arr.append({
            "creator": {"name": cname},
            "name": rname,
            "slug": rslug,
        })

    _aa_rsc_cache = (models_arr, releases_arr)
    return _aa_rsc_cache

def _fetch_aa_release_date(slug):
    """Lazily fetch releaseDate from an AA /models/<slug> page when a release bumps."""
    if not slug or not re.fullmatch(r"[a-zA-Z0-9._-]+", slug):
        return ""
    if slug in _aa_slug_date_cache:
        return _aa_slug_date_cache[slug]
    html = fetch(f"https://artificialanalysis.ai/models/{slug}")
    if not html:
        _aa_slug_date_cache[slug] = ""
        return ""
    stream = _extract_rsc_stream(html)
    esc_slug = re.escape(slug)
    m = re.search(
        rf'"slug":"{esc_slug}"[^}}]{{0,400}}"releaseDate":"(\d{{4}}-\d{{2}}-\d{{2}})"'
        rf'|"releaseDate":"(\d{{4}}-\d{{2}}-\d{{2}})"[^}}]{{0,400}}"slug":"{esc_slug}"',
        stream,
    )
    rdate = (m.group(1) or m.group(2)) if m else ""
    _aa_slug_date_cache[slug] = rdate
    return rdate

def _find_aa_release(creator_names, pattern):
    """Find highest-version release matching pattern in AA's synthesized releases feed.
    Supports both 1-group versioned regexes and 0-group versionless regexes.
    Returns (ver_str_or_empty, slug, release_name) or None."""
    _, releases_arr = _get_aa_rsc()
    candidates = []
    for rel in releases_arr:
        cname = ((rel.get("creator") or {}).get("name") or "").strip()
        if cname not in creator_names:
            continue
        rname = _UNICODE_HYPHENS.sub("-", str(rel.get("name") or ""))
        m = re.search(pattern, rname, flags=re.I)
        if m:
            ver_str = (m.group(1) if m.lastindex else "") or ""
            candidates.append((_parse_version(ver_str), ver_str, str(rel.get("slug") or ""), rname))
    if not candidates:
        return None
    _, ver_str, slug, rname = max(candidates, key=lambda x: (x[0], x[3]))
    return ver_str, slug, rname

# ---------- Anthropic ----------

_ANTHROPIC_URL = "https://platform.claude.com/docs/en/release-notes/overview"
_anthropic_soup = None

def _get_anthropic_soup():
    global _anthropic_soup
    if _anthropic_soup is None:
        html = fetch(_ANTHROPIC_URL)
        _anthropic_soup = BeautifulSoup(html, "html.parser") if html else None
    return _anthropic_soup

def _detect_anthropic_tier(tier):
    soup = _get_anthropic_soup()
    pat = rf"Claude {tier} (\d+(?:\.\d+)?)\b(?!\d)"
    soup_ver = _find_best_match(soup, pat) if soup else None
    aa_hit = _find_aa_release(("Anthropic",), rf"\bClaude {tier} (\d+(?:\.\d+)?)\b")
    if aa_hit and (not soup_ver or _parse_version(aa_hit[0]) > _parse_version(soup_ver)):
        return _result(f"Claude {tier} {aa_hit[0]}", "", _ANTHROPIC_URL,
                       "(Auto-detected from Artificial Analysis releases)", slug=aa_hit[1])
    if soup_ver:
        rdate = _extract_release_date_near(soup, pat)
        return _result(f"Claude {tier} {soup_ver}", rdate, _ANTHROPIC_URL, slug=(aa_hit[1] if aa_hit else ""))
    return None

def detect_anthropic_fable():
    return _detect_anthropic_tier("Fable")

def detect_anthropic_opus():
    return _detect_anthropic_tier("Opus")

def detect_anthropic_sonnet():
    return _detect_anthropic_tier("Sonnet")

def detect_anthropic_haiku():
    return _detect_anthropic_tier("Haiku")

# ---------- OpenAI ----------

def _detect_openai_tier(tier):
    """OpenAI ships tiers (Astra > Sol > Terra > Luna), versioned independently."""
    hit = _find_aa_release(("OpenAI",), rf"\bGPT-(\d+(?:\.\d+)?)[ -]{tier}\b")
    if not hit:
        return None
    version, slug, _ = hit
    return _result(f"GPT-{version} {tier}", "", _AA_LEADERBOARD_URL,
                   "(Auto-detected from Artificial Analysis releases)", slug=slug)

def detect_openai_astra():
    return _detect_openai_tier("Astra")

def detect_openai_sol():
    return _detect_openai_tier("Sol")

def detect_openai_terra():
    return _detect_openai_tier("Terra")

def detect_openai_luna():
    return _detect_openai_tier("Luna")

# ---------- Google ----------

_GOOGLE_URL = "https://ai.google.dev/gemini-api/docs/changelog"
_google_raw = None
_google_soup = None

def _get_google_docs():
    global _google_raw, _google_soup
    if _google_raw is None:
        _google_raw = fetch(_GOOGLE_URL) or ""
        _google_soup = BeautifulSoup(_google_raw, "html.parser") if _google_raw else None
    return _google_raw, _google_soup

def _detect_google_tier(tier):
    aa_hit = _find_aa_release(("Google",), rf"\bGemini[- ](\d+(?:\.\d+)?)[- ]{tier}\b")
    raw, soup = _get_google_docs()
    pat = rf"\bGemini[- ](\d+(?:\.\d+)?)[- ]{tier}\b"
    soup_ver = None
    if soup:
        soup_ver = _find_best_match(soup, pat, include_body=True, flags=re.I)
    if not soup_ver and raw:
        hits = re.findall(pat, raw, flags=re.I)
        if hits:
            soup_ver = max(hits, key=_parse_version)
    if aa_hit and (not soup_ver or _parse_version(aa_hit[0]) >= _parse_version(soup_ver)):
        return _result(f"Gemini {aa_hit[0]} {tier}", "", _GOOGLE_URL,
                       "(Auto-detected from Artificial Analysis releases)", slug=aa_hit[1])
    if soup_ver:
        rdate = _extract_release_date_near(soup, re.compile(pat, re.I)) if soup else ""
        return _result(f"Gemini {soup_ver} {tier}", rdate, _GOOGLE_URL)
    return None

def detect_gemini_carbon():
    return _detect_google_tier("Carbon")

def detect_gemini_neon():
    return _detect_google_tier("Neon")

def detect_gemini_hydrogen():
    return _detect_google_tier("Hydrogen")

def detect_gemini_helium():
    pat = r"\bGemini[- ]Helium(?:[- ](\d+(?:\.\d+)?))?\b"
    aa_hit = _find_aa_release(("Google",), pat)
    if aa_hit:
        ver_str, slug, _ = aa_hit
        name = f"Gemini Helium {ver_str}".strip() if ver_str else "Gemini Helium"
        return _result(name, "", _GOOGLE_URL, "(Auto-detected from Artificial Analysis releases)", slug=slug)
    raw, soup = _get_google_docs()
    if raw and re.search(pat, raw, flags=re.I):
        hits = [h for h in re.findall(pat, raw, flags=re.I) if h]
        ver_str = max(hits, key=_parse_version) if hits else ""
        name = f"Gemini Helium {ver_str}".strip() if ver_str else "Gemini Helium"
        rdate = _extract_release_date_near(soup, re.compile(pat, re.I)) if soup else ""
        return _result(name, rdate, _GOOGLE_URL)
    return None

# ---------- xAI ----------

_XAI_URL = "https://docs.x.ai/developers/release-notes"
_xai_soup = None

def _get_xai_soup():
    global _xai_soup
    if _xai_soup is None:
        html = fetch(_XAI_URL)
        _xai_soup = BeautifulSoup(html, "html.parser") if html else None
    return _xai_soup

def detect_grok():
    pat = r"\bGrok[ -]?(\d+(?:\.\d+)?)(?!\.?\d)(?!\s+(?:Expert|Fast|Build|Voice|Imagine)\b)"
    aa_hit = _find_aa_release(("SpaceXAI", "xAI"), pat)
    soup = _get_xai_soup()
    soup_ver, soup_date = None, ""
    if soup:
        best = _find_best_match(soup, pat)
        if best:
            soup_ver = best if isinstance(best, str) else best[0]
            soup_date = _extract_release_date_near(soup, pat)
    if aa_hit and (not soup_ver or _parse_version(aa_hit[0]) > _parse_version(soup_ver)):
        return _result(f"Grok {aa_hit[0]}", "", _XAI_URL,
                       "(Auto-detected from Artificial Analysis releases)", slug=aa_hit[1])
    if soup_ver:
        return _result(f"Grok {soup_ver}", soup_date, _XAI_URL, slug=(aa_hit[1] if aa_hit else ""))
    return None

# ---------- tier detector registry ----------

TIER_DETECTORS = {
    ("Anthropic", "Fable"):    detect_anthropic_fable,
    ("Anthropic", "Opus"):     detect_anthropic_opus,
    ("Anthropic", "Sonnet"):   detect_anthropic_sonnet,
    ("Anthropic", "Haiku"):    detect_anthropic_haiku,
    ("Google",    "Carbon"):   detect_gemini_carbon,
    ("Google",    "Neon"):     detect_gemini_neon,
    ("Google",    "Hydrogen"): detect_gemini_hydrogen,
    ("Google",    "Helium"):   detect_gemini_helium,
    ("OpenAI",    "Astra"):    detect_openai_astra,
    ("OpenAI",    "Sol"):      detect_openai_sol,
    ("OpenAI",    "Terra"):    detect_openai_terra,
    ("OpenAI",    "Luna"):     detect_openai_luna,
    ("xAI",       "Grok"):     detect_grok,
}

# ---------- main logic ----------

def update_releases(data):
    changes = []
    for (vendor, tier), fn in TIER_DETECTORS.items():
        print(f"Checking {vendor} / {tier}...")
        result = fn()
        if not result:
            print("  skipped (no parse)")
            continue
        name, date, changelog, url, slug = result
        matching = [m for m in data["models"] if m["vendor"] == vendor and m.get("tier") == tier]
        if not matching:
            print(f"  no entry for {vendor}/{tier} in data.json")
            continue
        for existing in matching:
            existing_base = existing.get("base_name") or re.sub(
                r"\s*\((?:Low|Medium|High|Xhigh|Max)\)\s*$", "", existing["name"], flags=re.I
            )
            has_effort_suffix = any(
                f" ({eff})" in existing["name"].lower() for eff in ("low", "medium", "high", "xhigh", "max")
            )
            target_name = f"{name} ({existing['target_effort'].capitalize()})" if has_effort_suffix else name
            if existing["name"] != target_name and existing_base != name:
                old = existing["name"]
                if _parse_version(name) <= _parse_version(existing_base):
                    print(f"  detected {name} but keeping {old} (not a newer version)")
                    continue
                if not date and slug:
                    date = _fetch_aa_release_date(slug)
                existing["previous"] = old
                existing["name"] = target_name
                if "base_name" in existing:
                    existing["base_name"] = name
                if date:
                    existing["released"] = date
                else:
                    print(f"  WARNING: {vendor}/{tier} renamed to {target_name} but no release date parsed - "
                          f"'released' left at stale value {existing['released']}, check {url} manually")
                existing["changelog"] = changelog
                existing["release_notes_url"] = url
                changes.append(f"{vendor}/{tier}: {old} -> {target_name}")
                print(f"  NEW RELEASE: {old} -> {target_name} (scores inherit from older versions until benchmarked)")
            else:
                print(f"  no change ({existing['name']})")
    return changes

# ---------- benchmark sources ----------

def _extract_aa_cpt(raw_cpt):
    """Extract float Cost per Task USD from either leaderboard float or model-page nested dict."""
    if isinstance(raw_cpt, (int, float)):
        return float(raw_cpt) if raw_cpt > 0 else None
    if isinstance(raw_cpt, dict):
        total = (raw_cpt.get("cost") or {}).get("total")
        if isinstance(total, (int, float)) and total > 0:
            return float(total)
    return None

def fetch_aa():
    """Artificial Analysis leaderboard RSC stream (live versioned tables only, no stale merge)."""
    models_arr, _ = _get_aa_rsc()
    out = {
        "aa_intelligence_index": {},
        "aa_cost_per_task": {},
        "aa_cost_solved": {},
        **{b: {} for b in _AA_RSC_SCORES},
    }
    for it in models_arr:
        name = it.get("name")
        if not name:
            continue
        ii = it.get("intelligenceIndex")
        if isinstance(ii, (int, float)) and ii > 0:
            out["aa_intelligence_index"][name] = float(ii)
        scores = it.get("scores") or {}
        for bench, score_key in _AA_RSC_SCORES.items():
            v = scores.get(score_key)
            if isinstance(v, (int, float)):
                out[bench][name] = float(v)
        cpt = _extract_aa_cpt(it.get("intelligenceIndexCostPerTask"))
        if cpt is not None:
            out["aa_cost_per_task"][name] = cpt
            if isinstance(ii, (int, float)) and ii > 0:
                out["aa_cost_solved"][name] = cpt / (float(ii) / 100.0)
    for bench in _AA_RSC_SCORES:
        vals = out[bench]
        if vals and max(vals.values()) <= 1.0:
            out[bench] = {k: v * 100.0 for k, v in vals.items()}
    print(f"  {len(models_arr)} RSC models; counts: " + ", ".join(f"{k}={len(v)}" for k, v in out.items()))
    if not any(bool(v) for v in out.values()):
        return {}
    return out

def fetch_benchlm():
    raw = fetch("https://benchlm.ai/api/leaderboard")
    if not raw:
        return None
    try:
        models = json.loads(raw).get("models") or []
    except (json.JSONDecodeError, AttributeError):
        return None
    vals = {m["model"].strip(): float(m["overallScore"]) for m in models
            if m.get("model") and isinstance(m.get("overallScore"), (int, float))}
    return {"benchlm": vals}

_SG_DATA_URL = "https://singularitygate.org/leaderboard-data.js"
_sg_meta = {}

def fetch_singularity_gate():
    """Fetch The Singularity Gate leaderboard (scientific discovery tasks, cost/task, sub %/100)."""
    global _sg_meta
    raw = fetch(_SG_DATA_URL)
    if not raw:
        return None
    m = re.search(r"window\.LEADERBOARD\s*=\s*(\{.*\})\s*;?\s*$", raw, re.S)
    if not m:
        return None
    try:
        payload = json.loads(m.group(1))
    except json.JSONDecodeError:
        return None
    scores_all = (payload.get("scores") or {}).get("all") or {}
    out = {
        "sg_score": {},
        "sg_se": {},
        "sg_cost_per_task": {},
        "sg_sub_pct_100": {},
        "sg_cost_solved": {},
    }
    meta = {}
    for mod in payload.get("models") or []:
        mid = mod.get("id")
        lbl = (mod.get("label") or "").strip()
        sc = scores_all.get(mid) or {}
        if not lbl or not sc:
            continue
        score = sc.get("score")
        se = sc.get("se")
        cpt = sc.get("api_usd_per_answer")
        sub100 = sc.get("sub_pct_per_100_tasks")
        if isinstance(score, (int, float)) and score > 0:
            out["sg_score"][lbl] = float(score)
        if isinstance(se, (int, float)):
            out["sg_se"][lbl] = float(se)
        if isinstance(cpt, (int, float)) and cpt > 0:
            out["sg_cost_per_task"][lbl] = float(cpt)
            if isinstance(score, (int, float)) and score > 0:
                out["sg_cost_solved"][lbl] = float(cpt) / (float(score) / 100.0)
        if isinstance(sub100, (int, float)) and sub100 > 0:
            out["sg_sub_pct_100"][lbl] = float(sub100)
        meta[lbl] = {
            "name": (mod.get("name") or lbl).strip(),
            "org": (mod.get("org") or "").strip(),
            "effort": (mod.get("effort") or "").strip().lower(),
            "release": (mod.get("release") or "").strip(),
        }
    _sg_meta = meta
    print(f"  Singularity Gate: {len(out['sg_score'])} models")
    return out if out["sg_score"] else None

fetch_artificial_analysis = fetch_aa

SOURCES = [
    ("Artificial Analysis", fetch_aa),
    ("BenchLM", fetch_benchlm),
    ("Singularity Gate", fetch_singularity_gate),
]

# scale: "linear" -> score = value / best x 100.
#        "log"    -> -25 points per doubling away from best (or tracked-range log for cost).
# reference: "board" = best on the whole leaderboard; "tracked" = the dashboard's own models.
BENCHMARKS = [
    dict(id="aa_terminalbench_41", priority="agent", name="Terminal-Bench 4.1 (AA)", unit="pct", scale="linear", higher_better=True, reference="board",
         url="https://artificialanalysis.ai/evaluations/terminalbench-4-1", description="Agentic terminal & coding tasks (v4.1)"),
    dict(id="aa_automationbench", priority="agent", name="AutomationBench (AA)", unit="pct", scale="linear", higher_better=True, reference="board",
         url="https://artificialanalysis.ai/evaluations/automationbench-aa", description="Multi-step workflow & computer-use automation tasks"),
    dict(id="aa_frontiercode", priority="agent", name="FrontierCode 2.0 (AA)", unit="pct", scale="linear", higher_better=True, reference="board",
         url="https://artificialanalysis.ai/evaluations/frontiercode-2-0", description="Hard agentic software engineering tasks"),
    dict(id="aa_tb_science", priority="agent", name="Terminal-Bench Science (AA)", unit="pct", scale="linear", higher_better=True, reference="board",
         url="https://artificialanalysis.ai/evaluations/terminal-bench-science", description="Scientific computing & research workflows in terminal"),
    dict(id="aa_intelligence_index", priority="accuracy", name="AA Intelligence Index v5.1", unit="score", scale="linear", higher_better=True, reference="board",
         url="https://artificialanalysis.ai/evaluations/artificial-analysis-intelligence-index", description="Composite of 10 hard reasoning, coding & knowledge evals (v5.1)"),
    dict(id="aa_omniscience_acc", priority="accuracy", name="AA Omniscience Accuracy", unit="pct", scale="linear", higher_better=True, reference="board",
         url="https://artificialanalysis.ai/evaluations/omniscience", description="Factual recall accuracy across 42 knowledge domains (effort-aware)"),
    dict(id="aa_omniscience_nonhalluc", priority="accuracy", name="AA Omniscience Non-Hallucination", unit="pct", scale="linear", higher_better=True, reference="board",
         url="https://artificialanalysis.ai/evaluations/omniscience", description="Abstention & hallucination resistance on unknown facts (effort-aware)"),
    dict(id="benchlm", priority="accuracy", name="BenchLM", unit="score", scale="linear", higher_better=True, reference="board",
         url="https://benchlm.ai/compare", description="Composite across verified benchmarks (peak effort per model)"),
    dict(id="aa_gdp", priority="long_context", name="GDP.pdf v1.1 (AA)", unit="pct", scale="linear", higher_better=True, reference="board",
         url="https://artificialanalysis.ai/evaluations/gdp-pdf", description="Agentic reasoning & granular instruction following over long PDFs (v1.1)"),
    dict(id="aa_cost_solved", priority="cost", name="AA Cost / Solved Task", unit="usd_solved", scale="log", higher_better=False, reference="tracked",
         url="https://artificialanalysis.ai/leaderboards/models", description="Expected $/solved task: AA Cost per Task ÷ (Intelligence Index / 100)"),
]
BENCH_BY_ID = {b["id"]: b for b in BENCHMARKS}
STALE_DAYS = 14
LIVE_BOARD_DAYS = 90

def fmt_value(bench, v):
    u = bench["unit"]
    if u == "pct":
        return f"{v:.1f}%"
    if u == "hours":
        return f"{v:.0f}h" if v >= 10 else (f"{v:.1f}h" if v >= 1 else f"{v * 60:.0f}m")
    if u == "usd_solved":
        return f"${v:.2f}/solved"
    if u == "usd":
        return f"${v:.2f}"
    if u == "usd_mtok":
        return f"${v:.2f}/MTok"
    return f"{v:.1f}"

# ---------- model-name matching & reasoning effort ----------

TARGET_EFFORT_MAP = {
    "opus": "medium",
    "fable": "medium",
    "grok": "medium",
    "sol": "medium",
    "terra": "medium",
    "astra": "medium",
    "sonnet": "high",
    "haiku": "high",
    "luna": "high",
    "gemini": "high",
    "carbon": "medium",
    "neon": "medium",
    "argon": "high",
    "hydrogen": "high",
    "helium": "high",
    "flash-lite": "high",
}

def get_target_effort(model):
    if "target_effort" in model and model["target_effort"]:
        return model["target_effort"].lower()
    name = model.get("name", "").lower()
    tier = model.get("tier", "").lower()
    for kw, eff in TARGET_EFFORT_MAP.items():
        if kw in name or kw in tier:
            return eff
    return "medium"

def get_target_efforts(model):
    return [get_target_effort(model)]

def extract_effort(name):
    s = str(name).lower()
    if "non-reasoning" in s:
        return "non-reasoning"
    for eff in ["xhigh", "medium", "high", "max", "low", "minimal"]:
        if re.search(r'\b' + eff + r'\b', s):
            return eff
    return None

EFFORT_RANKS = {"low": 1, "medium": 2, "high": 3, "xhigh": 4, "max": 5}
_EFF_SORT_RANKS = {"default": 0, "non-reasoning": 0, "minimal": 1, "low": 2, "medium": 3, "high": 4, "xhigh": 5, "max": 6}

def pick_variants(variants, targets, higher_better):
    """Picks variants matching target reasoning efforts.
    Returns (chosen_list, is_effort_fallback)."""
    if not variants:
        return [], False
    if len(targets) == 1:
        t = targets[0]
        exact = [v for v in variants if v[2] == t]
        if exact:
            return [max(exact, key=lambda x: x[0] if higher_better else -x[0])], False
        no_effort = [v for v in variants if v[2] is None]
        if no_effort:
            return [max(no_effort, key=lambda x: x[0] if higher_better else -x[0])], False
        t_rank = EFFORT_RANKS.get(t, 3)
        with_effort = [v for v in variants if v[2] in EFFORT_RANKS]
        if with_effort:
            chosen = min(with_effort, key=lambda v: (abs(EFFORT_RANKS[v[2]] - t_rank), -EFFORT_RANKS[v[2]], -v[0] if higher_better else v[0]))
            return [chosen], True
        return [], False

    exact_runs = []
    seen = set()
    for t in targets:
        exact = [v for v in variants if v[2] == t]
        if exact:
            best = max(exact, key=lambda x: x[0] if higher_better else -x[0])
            if best[1] not in seen:
                seen.add(best[1])
                exact_runs.append(best)
    if exact_runs:
        return exact_runs, False

    no_effort = [v for v in variants if v[2] is None]
    if no_effort:
        return [max(no_effort, key=lambda x: x[0] if higher_better else -x[0])], False

    t_rank = EFFORT_RANKS.get(targets[0], 3)
    with_effort = [v for v in variants if v[2] in EFFORT_RANKS]
    if with_effort:
        chosen = min(with_effort, key=lambda v: (abs(EFFORT_RANKS[v[2]] - t_rank), -EFFORT_RANKS[v[2]], -v[0] if higher_better else v[0]))
        return [chosen], True
    return [], False

_NOISE_WORDS = {"low", "medium", "high", "xhigh", "max", "minimal", "none", "thinking", "reasoning",
                "non", "adaptive", "preview", "latest", "exp", "experimental", "instruct", "inspect",
                "default", "fallback"}

def norm_name(s):
    """Canonical form shared by every board while preserving non-noise parentheticals like (Persistent)."""
    s = _UNICODE_HYPHENS.sub("-", str(s)).lower().split("/")[-1]
    def _clean_paren(m):
        inner = re.sub(r"[-_,:/]+", " ", m.group(1)).split()
        rem = [w for w in inner if w not in _NOISE_WORDS]
        return (" " + " ".join(rem) + " ") if rem else " "
    s = re.sub(r"\(([^)]*)\)", _clean_paren, s)
    s = re.sub(r"\b20\d\d-?\d\d-?\d\d\b", " ", s)
    s = re.sub(r"(?<=\d)[-_](?=\d)", ".", s)
    s = re.sub(r"[-_:]", " ", s)
    s = " ".join(w for w in s.split() if w not in _NOISE_WORDS)
    return re.sub(r"^claude (\d+(?:\.\d+)?) (opus|sonnet|haiku|fable)\b", r"claude \2 \1", s)

def _family(n):
    return " ".join(re.sub(r"\b\d+(?:\.\d+)?\b", " ", n).split())

def build_index(bench, values):
    """{norm_name: list of (value, board_name, effort)}"""
    idx = {}
    for name, v in values.items():
        k = norm_name(name)
        if not k:
            continue
        eff = extract_effort(name)
        idx.setdefault(k, []).append((v, name, eff))
    return idx

def resolve(model, idx, bench):
    """Target-effort match on name/aliases -> measured (unless effort fallback -> provisional).
    Otherwise newest older version of same family within same major version -> provisional."""
    targets = get_target_efforts(model)
    hb = bench["higher_better"]
    keys = [norm_name(model["name"])] + [norm_name(a) for a in model.get("aliases", [])]
    for k in keys:
        if k in idx:
            chosen, is_fallback = pick_variants(idx[k], targets, hb)
            if chosen:
                return [(v[0], v[1], is_fallback) for v in chosen]
    mine = _parse_version(model["name"])
    if mine <= 0:
        return []
    fams = {_family(k) for k in keys}
    older = [(k, _parse_version(k)) for k in idx
             if _family(k) in fams and 0 < _parse_version(k) < mine and int(_parse_version(k)) == int(mine)]
    if not older:
        return []
    k = max(older, key=lambda kv: kv[1])[0]
    chosen, _ = pick_variants(idx[k], targets, hb)
    if not chosen:
        return []
    return [(v[0], v[1], True) for v in chosen]

def normalize(bench, v, best, worst):
    if bench["scale"] == "log" and bench["reference"] == "tracked":
        span = math.log(worst / best) if best > 0 and worst > 0 else 0
        return 100.0 if span == 0 else max(0.0, min(100.0, 100 * math.log(worst / v) / span))
    if bench["scale"] == "log":
        ratio = (best / v) if bench["higher_better"] else (v / best)
        return max(0.0, min(100.0, 100 - 25 * math.log2(max(ratio, 1e-9))))
    return max(0.0, min(100.0, 100 * v / best)) if best > 0 else 0.0

# ---------- pipeline ----------

def update_benchmarks(data):
    """Fetch every source into data['raw_benchmarks'] (a cache)."""
    cache = data.setdefault("raw_benchmarks", {})
    for retired in ("aa_lcr", "aa_price", "deepswe_cost", "aa_terminalbench_v4", "aa_tau_banking", "deepswe", "metr"):
        cache.pop(retired, None)
    now = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    changes = []
    sources_succeeded = 0
    for label, fn in SOURCES:
        print(f"Fetching {label}...")
        result = fn()
        if not result or not any(bool(v) for v in result.values()):
            print("  kept cached values (no data)")
            continue
        sources_succeeded += 1
        if fn is fetch_singularity_gate and _sg_meta:
            data.setdefault("source_meta", {})["singularity_gate"] = _sg_meta
        for bench_id, values in result.items():
            old = cache.get(bench_id, {}).get("values", {})
            if not values:
                print(f"  {bench_id}: empty, kept cache ({len(old)} rows)")
                continue
            if bench_id.startswith("aa_"):
                if len(values) < 50:
                    print(f"  {bench_id}: only {len(values)} rows, looks like a broken parse; kept cache")
                    continue
            elif bench_id.startswith("sg_"):
                if len(values) < 10:
                    print(f"  {bench_id}: only {len(values)} rows, looks like a broken parse; kept cache")
                    continue
            elif old and len(values) < len(old) / 2:
                print(f"  {bench_id}: only {len(values)} rows vs {len(old)} cached, looks like a broken parse; kept cache")
                continue
            cleaned_values = {}
            for k, v in values.items():
                clean_k = re.sub(r"[<>\x00-\x1f\x7f]", "", str(k)).strip()[:200]
                if clean_k and isinstance(v, (int, float)):
                    cleaned_values[clean_k] = round(v, 4)
            values = cleaned_values
            if values != old:
                changes.append(f"{bench_id}: {len(values)} rows")
            entry = {"fetched_at": now, "values": values}
            if bench_id == "aa_intelligence_index" and _aa_rsc_versions.get("ii_ver"):
                entry["version"] = _aa_rsc_versions["ii_ver"]
            elif bench_id == "aa_gdp" and _aa_rsc_versions.get("gdp_ver"):
                entry["version"] = _aa_rsc_versions["gdp_ver"]
            cache[bench_id] = entry
            print(f"  {bench_id}: {len(values)} rows")
    if sources_succeeded == 0:
        print("ERROR: 0 benchmark sources succeeded.", file=sys.stderr)
        sys.exit(1)
    return changes

def compute_scores(data):
    cache = data.get("raw_benchmarks", {})
    today = datetime.now(timezone.utc).date()
    models = data["models"]
    for m in models:
        m.pop("needs_calibration", None)
        m.pop("previous_scores", None)
        m["target_effort"] = get_target_effort(m)
        m["per_priority"], m["per_priority_unrounded"], m["score_detail"], m["score_basis"] = {}, {}, {}, {}

    recent = [m for m in models if m.get("released")
              and (today - datetime.fromisoformat(m["released"]).date()).days <= LIVE_BOARD_DAYS]
    data["benchmarks"] = {}
    data["dropped_benchmarks"] = {}
    for dim in data["weights"]:
        per_model = {m["id"]: [] for m in models}
        raw_per_model = {m["id"]: [] for m in models}
        benches = []
        for b in BENCHMARKS:
            if b["priority"] != dim or not cache.get(b["id"], {}).get("values"):
                continue
            entry = cache[b["id"]]
            idx = build_index(b, entry["values"])
            resolved = {m["id"]: resolve(m, idx, b) for m in models}
            if recent and not any(any(not r[2] for r in resolved[m["id"]]) for m in recent if resolved[m["id"]]):
                data["dropped_benchmarks"][b["name"]] = f"hasn't tested any tracked model released in the last {LIVE_BOARD_DAYS} days"
                continue
            benches.append(b)
            if b["reference"] == "tracked":
                pool = [r[0] for runs in resolved.values() for r in runs]
            else:
                pool = [max(v[0] for v in vs) if b["higher_better"] else min(v[0] for v in vs) for vs in idx.values() if vs]
            if not pool:
                continue
            best = max(pool) if b["higher_better"] else min(pool)
            worst = min(pool) if b["higher_better"] else max(pool)
            as_of = entry["fetched_at"]
            stale = (today - datetime.fromisoformat(as_of).date()).days > STALE_DAYS
            for m in models:
                runs = resolved[m["id"]]
                if not runs:
                    continue
                for v, board_name, inherited in runs:
                    eff = extract_effort(board_name)
                    raw_sc = normalize(b, v, best, worst)
                    raw_per_model[m["id"]].append(raw_sc)
                    per_model[m["id"]].append({
                        "bench": b["id"], "name": b["name"], "value": v, "display": fmt_value(b, v),
                        "score": _round_half_up(raw_sc, 1), "board_name": board_name,
                        "effort": eff, "inherited": inherited, "as_of": as_of, "stale": stale,
                    })
            if b["reference"] == "tracked":
                ranked = []
                for m in models:
                    runs = resolved[m["id"]]
                    if runs:
                        best_run = max(runs, key=lambda r: r[0] if b["higher_better"] else -r[0])
                        ranked.append((best_run[0], m["name"]))
                ranked.sort(reverse=b["higher_better"])
            else:
                best_per_model = [max(vs, key=lambda x: x[0] if b["higher_better"] else -x[0]) for vs in idx.values() if vs]
                ranked = sorted(((v, n) for v, n, _ in best_per_model), reverse=b["higher_better"])
            data["benchmarks"].setdefault(dim, []).append({
                "id": b["id"], "name": b["name"], "url": b["url"], "description": b["description"],
                "lower_better": not b["higher_better"], "as_of": as_of, "stale": stale,
                "scope": "tracked models" if b["reference"] == "tracked" else "whole board",
                "top5": [{"model": n, "value": fmt_value(b, v)} for v, n in ranked[:5]],
                "top3": [{"model": n, "value": fmt_value(b, v)} for v, n in ranked[:3]],
            })

        for m in models:
            inputs = per_model[m["id"]]
            raw_scs = raw_per_model[m["id"]]
            if not inputs:
                status, score, score_unrounded = "none", None, None
            else:
                mean_raw = sum(raw_scs) / len(raw_scs)
                score_unrounded = _round_half_up(mean_raw, 2)
                score = _round_half_up(mean_raw, 0)
                if any(i["inherited"] for i in inputs):
                    status = "provisional"
                elif len({i["bench"] for i in inputs}) < len(benches):
                    status = "partial"
                else:
                    status = "measured"
            measured_ids = {i["bench"] for i in inputs}
            missing = [b["name"] for b in benches if b["id"] not in measured_ids]
            dim_meas = sum(1 for i in inputs if not i["inherited"])
            dim_prov = sum(1 for i in inputs if i["inherited"])
            dim_tot = len(benches)
            m["per_priority"][dim] = score
            m["per_priority_unrounded"][dim] = score_unrounded
            m["score_detail"][dim] = {
                "status": status,
                "inputs": inputs,
                "missing": missing,
                "coverage": {
                    "measured": dim_meas,
                    "total": dim_tot,
                    "provisional": dim_prov,
                },
            }
            parts = []
            for i in inputs:
                eff_tag = f" ({i['effort']})" if i.get("effort") else ""
                p = f"{i['name']}{eff_tag} {i['display']} → {i['score']:.0f}"
                if i["inherited"]:
                    p += f" (inherited from {i['board_name']})"
                if i["stale"]:
                    p += f" (as of {i['as_of']})"
                parts.append(p)
            if missing:
                parts.append("not on " + ", ".join(missing))
            m["score_basis"][dim] = " · ".join(parts) if parts else "No benchmark data yet."

    tot_benches = sum(len(data["benchmarks"].get(d, [])) for d in data["weights"])
    for m in models:
        all_inputs = [i for det in m["score_detail"].values() for i in det.get("inputs", [])]
        tot_meas = sum(1 for i in all_inputs if not i.get("inherited"))
        tot_prov = sum(1 for i in all_inputs if i.get("inherited"))
        m["coverage"] = {
            "measured": tot_meas,
            "total": tot_benches,
            "provisional": tot_prov,
        }

    # AA Efficiency tab rows
    cpt_vals = cache.get("aa_cost_per_task", {}).get("values", {})
    ii_vals = cache.get("aa_intelligence_index", {}).get("values", {})
    cps_vals = cache.get("aa_cost_solved", {}).get("values", {})
    tracked_board_names = {
        i["board_name"]
        for m in models
        for i in m["score_detail"].get("cost", {}).get("inputs", [])
        if not i.get("inherited")
    }
    tracked_families = {}
    tracked_exact_keys = set()
    for m in models:
        base_name = m.get("base_name") or re.sub(r"\s*\((?:Low|Medium|High|Xhigh|Max)\)\s*$", "", m["name"], flags=re.I)
        vendor = m.get("vendor", "")
        keys = [norm_name(m["name"])] + [norm_name(a) for a in m.get("aliases", [])]
        for k in keys:
            if k:
                if k not in tracked_families:
                    tracked_families[k] = (base_name, vendor)
                tracked_exact_keys.add((k, m["target_effort"]))

    seen_eff = {}
    for board_name, cpt in cpt_vals.items():
        if not isinstance(cpt, (int, float)) or cpt <= 0:
            continue
        k = norm_name(board_name)
        if k not in tracked_families:
            continue
        base_name, vendor = tracked_families[k]
        ex = extract_effort(board_name)
        if ex == "non-reasoning":
            eff, eff_label = "non-reasoning", "Non-reasoning"
        elif ex:
            eff, eff_label = ex, ex.capitalize()
        else:
            eff, eff_label = "default", "Default"
        eff_rank = _EFF_SORT_RANKS.get(eff, 0)
        is_tracked = board_name in tracked_board_names
        dedup_key = (base_name, eff)
        if dedup_key in seen_eff and not (is_tracked and not seen_eff[dedup_key]["tracked"]):
            continue
        ii = ii_vals.get(board_name)
        cps = cps_vals.get(board_name)
        if cps is None and isinstance(ii, (int, float)) and ii > 0:
            cps = float(cpt) / (float(ii) / 100.0)
        seen_eff[dedup_key] = {
            "model": base_name,
            "vendor": vendor,
            "effort": eff,
            "effort_label": eff_label,
            "effort_rank": eff_rank,
            "cost_per_task": round(float(cpt), 4),
            "intelligence_index": round(float(ii), 2) if isinstance(ii, (int, float)) else None,
            "cost_per_solved": round(float(cps), 4) if isinstance(cps, (int, float)) else None,
            "tracked": is_tracked,
            "board_name": board_name,
        }
    data["efficiency"] = sorted(seen_eff.values(), key=lambda r: (r["cost_per_task"], r["model"], r["effort_rank"]))

    # Singularity Gate Efficiency rows & Reference Benchmark card
    sg_score = cache.get("sg_score", {}).get("values", {})
    sg_se = cache.get("sg_se", {}).get("values", {})
    sg_cpt = cache.get("sg_cost_per_task", {}).get("values", {})
    sg_sub = cache.get("sg_sub_pct_100", {}).get("values", {})
    sg_cps = cache.get("sg_cost_solved", {}).get("values", {})
    sg_meta = (data.get("source_meta") or {}).get("singularity_gate", {})

    sg_rows = []
    for board_name, sc in sg_score.items():
        if not isinstance(sc, (int, float)) or sc <= 0:
            continue
        m_info = sg_meta.get(board_name) or {}
        eff = (m_info.get("effort") or extract_effort(board_name) or "default").lower()
        eff_label = "Non-reasoning" if eff == "non-reasoning" else eff.capitalize()
        eff_rank = _EFF_SORT_RANKS.get(eff, 0)
        base_name = m_info.get("name") or re.sub(r"\s*\([^)]*\)\s*$", "", board_name).strip()
        vendor = m_info.get("org") or ""
        if not vendor:
            if base_name.startswith("Claude"):
                vendor = "Anthropic"
            elif base_name.startswith("GPT"):
                vendor = "OpenAI"
            elif base_name.startswith("Gemini"):
                vendor = "Google"
            elif base_name.startswith("Grok"):
                vendor = "xAI"
        cpt = sg_cpt.get(board_name)
        sub100 = sg_sub.get(board_name)
        cps = sg_cps.get(board_name)
        if cps is None and isinstance(cpt, (int, float)) and cpt > 0:
            cps = float(cpt) / (float(sc) / 100.0)
        is_tracked = (norm_name(board_name), eff) in tracked_exact_keys
        sg_rows.append({
            "model": base_name,
            "vendor": vendor,
            "effort": eff,
            "effort_label": eff_label,
            "effort_rank": eff_rank,
            "score": round(float(sc), 2),
            "se": round(float(sg_se.get(board_name, 0.0)), 2),
            "cost_per_task": round(float(cpt), 4) if isinstance(cpt, (int, float)) else None,
            "cost_per_100": round(float(cpt) * 100.0, 2) if isinstance(cpt, (int, float)) else None,
            "sub_pct_100": round(float(sub100), 3) if isinstance(sub100, (int, float)) else None,
            "cost_per_solved": round(float(cps), 4) if isinstance(cps, (int, float)) else None,
            "released": m_info.get("release") or "",
            "tracked": is_tracked,
            "board_name": board_name,
        })
    data["singularity_gate"] = sorted(
        sg_rows, key=lambda r: (-r["score"], r["cost_per_task"] if r["cost_per_task"] is not None else 1e9, r["model"])
    )

    ref_cards = []
    if sg_score:
        sg_as_of = cache.get("sg_score", {}).get("fetched_at", "")
        sg_stale = (today - datetime.fromisoformat(sg_as_of).date()).days > STALE_DAYS if sg_as_of else False
        top_sg = sorted(sg_score.items(), key=lambda kv: -kv[1])[:5]
        ref_cards.append({
            "id": "sg_score",
            "name": "The Singularity Gate",
            "url": "https://singularitygate.org/",
            "description": "Post-cutoff scientific discovery tasks (46 items, lab agentic harness, web off) — reference only, not in 4-priority composite",
            "lower_better": False,
            "as_of": sg_as_of,
            "stale": sg_stale,
            "scope": "whole board",
            "top5": [{"model": n, "value": f"{v:.1f}%"} for n, v in top_sg],
        })
    data["reference_benchmarks"] = ref_cards

def recompute_rankings(data):
    """Composite = weighted mean over the priorities at least half the models have a
    score for, so every ranked model is compared on the same mix."""
    w = data["weights"]
    labels = {"accuracy": "accuracy", "long_context": "long context", "agent": "agent", "cost": "cost"}
    models = data["models"]
    has = lambda m, k: m["per_priority"].get(k) is not None
    included = {k: wt for k, wt in w.items() if sum(has(m, k) for m in models) * 2 >= len(models) and any(has(m, k) for m in models)}
    unranked = {m["name"]: [k for k in included if not has(m, k)] for m in models}
    unranked = {n: ks for n, ks in unranked.items() if ks}
    data["composite_basis"] = {
        "included": list(included),
        "excluded": {k: [m["name"] for m in models if not has(m, k)] for k in w if k not in included},
        "unranked": unranked,
    }
    total_w = sum(included.values())
    raw = {}
    for m in models:
        ok = total_w and m["name"] not in unranked
        if ok:
            ppu = m.get("per_priority_unrounded") or m["per_priority"]
            raw_val = sum((ppu[k] if ppu.get(k) is not None else m["per_priority"][k]) * wt for k, wt in included.items()) / total_w
            raw[m["name"]] = raw_val
            m["composite_unrounded"] = _round_half_up(raw_val, 2)
            m["composite_overall"] = _round_half_up(raw_val, 0)
        else:
            raw[m["name"]] = None
            m["composite_unrounded"] = None
            m["composite_overall"] = None

    def _rank_key(m):
        ppu = m.get("per_priority_unrounded") or m.get("per_priority") or {}
        return (
            -(raw[m["name"]] if raw[m["name"]] is not None else -1),
            -(ppu.get("accuracy") if ppu.get("accuracy") is not None else -1),
            -(ppu.get("agent") if ppu.get("agent") is not None else -1),
            m["name"],
        )

    ranked = sorted((m for m in data["models"] if raw[m["name"]] is not None), key=_rank_key)
    if ranked:
        best = ranked[0]
        pp = best["per_priority"]
        dims = ", ".join(f"{labels.get(k, k)} {pp[k]}" for k in included)
        runners = "; ".join(f"{m['name']} {raw[m['name']]:.2f}" for m in ranked[1:5])
        prov = [k for k in included if best["score_detail"][k]["status"] == "provisional"]
        cov = best.get("coverage", {})
        note = f" Provisional on {', '.join(labels[k] for k in prov)} ({cov.get('measured', 0)}/{cov.get('total', 0)} benchmarks measured, {cov.get('provisional', 0)} inherited)." if prov else ""
        if unranked:
            note += " Not ranked (missing data): " + "; ".join(f"{n} ({', '.join(labels[k] for k in ks)})" for n, ks in unranked.items()) + "."
        if data["composite_basis"]["excluded"]:
            note += f" Not in composite (missing for most models): {', '.join(labels[k] for k in data['composite_basis']['excluded'])}."
        data["best_overall"] = {
            "model": best["name"], "composite": best["composite_overall"],
            "rationale": f"Computed from benchmarks: {dims} → {raw[best['name']]:.2f}. Next: {runners}.{note}",
        }

    data["best_per_priority"] = {}
    for dim in w:
        scoreable = [m for m in data["models"] if m["per_priority"].get(dim) is not None]
        if not scoreable:
            continue
        top = max(scoreable, key=lambda m: (
            (m.get("per_priority_unrounded") or {}).get(dim, m["per_priority"][dim]),
            raw[m["name"]] or -1,
        ))
        data["best_per_priority"][dim] = {
            "model": top["name"],
            "summary": top["score_basis"][dim],
            "supporting": " · ".join(b["name"] for b in data["benchmarks"].get(dim, [])),
        }

def report_gaps(data):
    gaps = [f"{m['name']} {dim}: {d['status']} ({d.get('coverage', {}).get('measured', 0)}/{d.get('coverage', {}).get('total', 0)} measured)"
            for m in data["models"]
            for dim, d in m["score_detail"].items() if d["status"] in ("provisional", "none")]
    if gaps:
        print("\n=== Not fully measured ===")
        for g in gaps:
            print(f"  [~] {g}")
    for name, why in data.get("dropped_benchmarks", {}).items():
        print(f"  [x] {name} not scored: {why}")

def main():
    data = load_data()
    print(f"Loaded data.json (last updated: {data['last_updated']})\n")

    print("=== Vendor release detection ===")
    release_changes = update_releases(data)

    print("\n=== Benchmark data ===")
    benchmark_changes = update_benchmarks(data)

    print("\n=== Scores & rankings ===")
    compute_scores(data)
    recompute_rankings(data)
    for m in sorted(data["models"], key=lambda m: -(m["composite_unrounded"] or -1)):
        print(f"  {m['name']:<26} {m['composite_unrounded']}  {m['per_priority']}")
    report_gaps(data)

    print("\n=== Summary ===")
    data["last_updated"] = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    data["data_status"] = "auto_refreshed"
    save_data(data)
    for c in release_changes + benchmark_changes:
        print(f"  - {c}")
    if not (release_changes or benchmark_changes):
        print("No source changes detected.")
    print(f"\ndata.json updated. Last refresh stamp: {data['last_updated']}")
    return 0

if __name__ == "__main__":
    sys.exit(main())
