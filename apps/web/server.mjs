/**
 * Hireloom — Your AI-Powered Career Accelerator
 * Heritage-grade UX · Gmail Integration · Status Updates
 * Port: 4747 | Node.js built-ins only
 *
 * Hireloom (heir + loom): a deliberate system for weaving a career —
 * one application at a time, none of them spam. The dashboard is the
 * atelier; this server is the loom.
 */

import http from 'http';
import https from 'https';
import fs from 'fs/promises';
import { readFileSync } from 'fs';
import path from 'path';
import zlib from 'zlib';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { URLSearchParams } from 'url';
import { spawn } from 'child_process';
import {
  validateOnboardPayload,
  serializeProfileYaml,
  extractProfileFromResume,
  parseProfileSummary,
  yamlQuote,
} from './lib/onboard.mjs';
import {
  loadSecretsIntoEnv, keyStatus, validateKeysPayload, applyKeysPayload, PROVIDERS,
} from './lib/secrets.mjs';
import {
  readProfileFields, validateProfileEdits, applyProfileEdits,
} from './lib/profile-edit.mjs';
import { analyzeProfile } from './lib/profile-diagnostics.mjs';
import { probeProvider } from './lib/llm-probe.mjs';
import { readPortals, validatePortalsAction, applyPortalsAction } from './lib/portals-edit.mjs';
import { runDoctorChecks } from '../../engine/doctor.mjs';
import { makeSafeResolver } from './lib/path-safety.mjs';
import { readJsonBody, MAX_BODY_BYTES } from './lib/http-utils.mjs';
import { buildGmailStatus } from './lib/gmail-status.mjs';
import { detectSignal, matchApplication, extractRoleFromEmail, deriveCompanyFromText } from './lib/gmail-signals.mjs';
import { buildRoleIndex, matchEmailToRole, companiesMatch, titlesSimilar, ROLE_KEY_RE, loadLanes, reconcilePoolKeys, isAtsDomain, senderDomain } from './lib/role-index.mjs';
import { buildSentIndex, groupSignals, groupsForInbox, groupsForReview, signalPendingReview, NO_REVIEW_STATUSES } from './lib/email-groups.mjs';
import { autoFitScore, explainFit } from './lib/fit-score.mjs';
import { appendHistory, loadHistory, latestStatusDate, interviewDateFor, setInterviewDate, extractInterviewDateFromText } from './lib/status-history.mjs';
import { makeErrorLogger } from './lib/error-log.mjs';
import { createResolver, extractFieldsInPage } from '../../engine/apply/autoapply-core.mjs';

const PORT = Number(process.env.PORT || 4747);
// Bind to loopback by default; opt-in to LAN exposure via HOST=0.0.0.0
const HOST = process.env.HOST || '127.0.0.1';
const __dir = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dir, '..', '..');
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');
const REPORTS_DIR = process.env.REPORTS_DIR || path.join(ROOT, 'reports');
// CONFIG_DIR isolates user-config writes (profile.yml) for safe smoke tests.
const CONFIG_DIR = process.env.CONFIG_DIR || path.join(ROOT, 'config');

// BYO-API-key store → process.env. MUST run before the module-level env reads
// below (e.g. the Gmail OAuth consts) and before any engine spawn, so the
// app-managed keys win over .env with zero engine changes. See lib/secrets.mjs.
try {
  const _injected = loadSecretsIntoEnv(CONFIG_DIR);
  if (_injected.length) console.log(`[secrets] loaded ${_injected.length} key(s) from config/secrets.json`);
} catch (e) { console.error('[secrets] load skipped:', e?.message || e); }
const TOKENS_FILE = path.join(DATA_DIR, 'gmail-tokens.json');
const CACHE_FILE = path.join(DATA_DIR, 'gmail-cache.json');
const HISTORY_FILE = path.join(DATA_DIR, 'status-history.tsv');
const LINKS_FILE = path.join(DATA_DIR, 'role-links.json');
const OVERRIDES_FILE = path.join(DATA_DIR, 'role-overrides.json');
const POOL_FILE = path.join(ROOT, 'output', 'pool-apply-order.json');

// Gmail OAuth config — set in .env
const GMAIL_CLIENT_ID = process.env.GMAIL_CLIENT_ID || '';
const GMAIL_CLIENT_SECRET = process.env.GMAIL_CLIENT_SECRET || '';
const GMAIL_REDIRECT_URI = process.env.GMAIL_REDIRECT_URI || `http://localhost:${PORT}/auth/gmail/callback`;
const GMAIL_SCOPE = 'https://www.googleapis.com/auth/gmail.readonly';


// ── ATS host detection ───────────────────────────────────────────────────────
// Hostname-based, not substring-based: "evil.com/?greenhouse.io" must never
// route to an ATS filler (CodeQL js/incomplete-url-substring-sanitization).
function atsHostOf(rawUrl) {
  try { return new URL(String(rawUrl)).hostname.toLowerCase(); } catch { return ''; }
}
function hostMatches(host, domain) {
  return host === domain || host.endsWith('.' + domain);
}
function detectAts(rawUrl) {
  const h = atsHostOf(rawUrl);
  if (hostMatches(h, 'greenhouse.io')) return 'greenhouse';
  if (hostMatches(h, 'lever.co')) return 'lever';
  if (hostMatches(h, 'ashbyhq.com')) return 'ashby';
  if (hostMatches(h, 'workable.com')) return 'workable';
  if (hostMatches(h, 'recruitee.com')) return 'recruitee';
  if (hostMatches(h, 'smartrecruiters.com')) return 'smartrecruiters';
  return '';
}

// ── Application version + brand assets ───────────────────────────────────────
//
// APP_VERSION is the single source of truth used by /api/health and the
// dashboard footer. Bump it when shipping a brand or feature update so
// monitors / update-system.mjs can compare against the GitHub release tag.
//
// Brand assets are pre-loaded synchronously at boot — they are tiny SVG/JSON
// strings (~6 KB total) so the synchronous read is well under one tick and
// keeps the hot path zero-IO. Each asset has its own ETag so browsers can
// 304 cleanly.

const APP_VERSION = '2.0.0';

const ASSETS_DIR = path.join(__dir, 'assets');

function loadBrandAsset(filename, contentType) {
  try {
    const body = readFileSync(path.join(ASSETS_DIR, filename));
    // Pre-gzip at boot — assets are immutable for the deploy lifetime, so
    // gzipping per-request is wasted CPU on every cache miss. zlib.gzipSync
    // at level 9 is fine here (tiny files, runs once at startup).
    const bodyGzipped = zlib.gzipSync(body, { level: 9 });
    // ETag includes encoding so a client that loses gzip support doesn't
    // get a 304 against gzipped bytes it can no longer decode.
    const sha = crypto.createHash('sha1').update(body).digest('hex').slice(0, 16);
    return {
      body,
      bodyGzipped,
      contentType,
      etag:        '"' + sha + '"',
      etagGzipped: '"' + sha + '+gz"',
    };
  } catch (err) {
    // Boot-time read failures are loud — better to crash early than to ship
    // a half-broken brand. The path lookup is deterministic so this only
    // fires if the assets/ directory is missing from a deploy.
    console.error(`[boot] failed to load brand asset ${filename}: ${err.message}`);
    throw err;
  }
}

const BRAND_ASSETS = Object.freeze({
  '/favicon.svg':         loadBrandAsset('favicon.svg',         'image/svg+xml; charset=utf-8'),
  '/favicon-light.svg':   loadBrandAsset('favicon-light.svg',   'image/svg+xml; charset=utf-8'),
  '/og-image.svg':        loadBrandAsset('og-image.svg',        'image/svg+xml; charset=utf-8'),
  '/manifest.webmanifest': loadBrandAsset('manifest.webmanifest', 'application/manifest+json; charset=utf-8'),
});

// ── Markdown table parser ─────────────────────────────────────────────────────

function parseMarkdownTable(content) {
  const lines = content.split('\n');
  let headers = null;
  const rows = [];
  for (const line of lines) {
    const t = line.trim();
    if (!t.startsWith('|') || !t.endsWith('|')) continue;
    const cells = t.slice(1, -1).split('|').map(c => c.trim());
    if (!headers) { headers = cells.map(h => h.trim() === '#' ? 'num' : h.toLowerCase().replace(/\s+/g,'_').replace(/[^a-z0-9_]/g,'')); continue; }
    if (cells.every(c => /^[-: ]+$/.test(c))) continue;
    if (cells.length < 2) continue;
    const row = {}; headers.forEach((h,i) => { row[h] = (cells[i]||'').trim(); }); rows.push(row);
  }
  return rows;
}

function stripMd(text) {
  return (text||'').replace(/\[([^\]]+)\]\([^)]+\)/g,'$1').replace(/\*\*/g,'').replace(/`/g,'').trim();
}

function daysSince(dateStr) {
  if (!dateStr) return null;
  const d = new Date(dateStr);
  if (isNaN(d)) return null;
  return Math.floor((Date.now() - d) / 86400000);
}

// ── Comp parsing from report Block D ──────────────────────────────────────────
// Extract comp range from "## D) Comp" block. Returns:
//   { display: "$270-310K base", lowUSD: 270000, highUSD: 310000, currency: 'USD',
//     kind: 'base' | 'tc' | 'ote' | 'unknown', score: 0..5, premium: bool }
//
// "premium" flags companies with known top-tier comp (Anthropic / OpenAI / etc.)
// even when the report's number isn't precise enough to filter on alone.

const PREMIUM_COMPANIES = new Set([
  'anthropic','openai','nvidia','google deepmind','deepmind','aws ai','amazon ai',
  'stripe','databricks','meta ai','meta','apple','netflix','airbnb','figma',
  'scale ai','cohere','mistral','perplexity','xai','x.ai','runway','character.ai',
  'inflection','adept','suno','elevenlabs','huggingface','hugging face',
]);

// In-memory cache: reportLink -> parsed comp object (re-parse on server restart)
const compCache = new Map();

// Convert a currency token to USD (rough, for sorting only).
function toUSD(amount, currency) {
  if (!isFinite(amount)) return amount;
  const rate = { USD: 1, CAD: 0.74, EUR: 1.08, GBP: 1.27, INR: 0.012, CHF: 1.13, AUD: 0.66, SGD: 0.74 }[currency] || 1;
  return Math.round(amount * rate);
}

// Parse a single comp number with K/M suffix support.
// Examples handled: "270K", "270,000", "1.2M", "$300", "443K"
function parseAmount(raw) {
  if (!raw) return NaN;
  let s = String(raw).replace(/[\$£€₹,\s]/g, '');
  let mult = 1;
  if (/k$/i.test(s)) { mult = 1000; s = s.slice(0, -1); }
  else if (/m$/i.test(s)) { mult = 1_000_000; s = s.slice(0, -1); }
  const n = parseFloat(s);
  if (!isFinite(n)) return NaN;
  // Heuristic: if the bare number is < 800 and there's no K, assume thousands
  // (e.g., "$270 - 310" almost always means thousands in JD comp blocks)
  if (mult === 1 && n > 0 && n < 800) mult = 1000;
  return n * mult;
}

function detectCurrency(text) {
  if (/£/.test(text)) return 'GBP';
  if (/€/.test(text) || /\bEUR\b/i.test(text)) return 'EUR';
  if (/₹|\bINR\b|\blakh|\bcrore/i.test(text)) return 'INR';
  if (/\bCAD\b/i.test(text)) return 'CAD';
  if (/\bCHF\b/i.test(text)) return 'CHF';
  if (/\bAUD\b/i.test(text)) return 'AUD';
  return 'USD';
}

// Heuristic: pull the most informative range from the report's Block D.
// Strategy: find Block D, score every $/£/€ range we find, pick the best one.
function extractCompFromReport(reportText, company) {
  if (!reportText) return null;
  // Slice from "## D)" or "## D) Comp" up to "## E" or "---" terminator
  const blockMatch = reportText.match(/##\s*D\)?[^\n]*\n([\s\S]*?)(?=\n##\s*[E-Z]\)?|\n---|\n##\s*Block\s*[E-Z]|$)/);
  const blockText = blockMatch ? blockMatch[1] : reportText;

  // Match patterns like:
  //   $270,000 – $310,000 USD base
  //   $270K-$310K
  //   €100-150K base
  //   $375K-$500K+ annually
  //   $300K base
  // Strategy: find any [SYMBOL][num][-/–/to][SYMBOL?][num][SUFFIX?] sequence
  const rangeRe = /([\$£€₹])?\s*([\d.,]+)\s*([KkMm])?\s*(?:[-–—]|to)\s*([\$£€₹])?\s*([\d.,]+)\s*([KkMm])?/g;
  const candidates = [];
  let m;
  // Pre-compute the line each match falls on for source-row scoring
  const lines = blockText.split('\n');
  const lineOffsets = [];
  let cumOff = 0;
  for (const ln of lines) { lineOffsets.push(cumOff); cumOff += ln.length + 1; }
  const lineOf = (idx) => {
    let lo = 0, hi = lineOffsets.length - 1, ans = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (lineOffsets[mid] <= idx) { ans = mid; lo = mid + 1; } else hi = mid - 1;
    }
    return lines[ans] || '';
  };

  while ((m = rangeRe.exec(blockText)) !== null) {
    const sym = m[1] || m[4] || '';
    if (!sym && !/\b(USD|CAD|EUR|GBP|INR|CHF|salary|base|comp|TC|OTE)\b/i.test(blockText.slice(Math.max(0, m.index - 60), m.index + m[0].length + 60))) continue;
    const ctx = blockText.slice(Math.max(0, m.index - 80), m.index + m[0].length + 80);
    const line = lineOf(m.index);
    let low = parseAmount(m[2] + (m[3] || ''));
    let high = parseAmount(m[5] + (m[6] || ''));
    if (!isFinite(low) || !isFinite(high)) continue;
    if (high < low) [low, high] = [high, low];
    // Filter junk: too low (< 1K), or unrealistic spread
    if (low < 1000 || high < 1000) continue;
    if (high > low * 20) continue;
    // Filter out non-comp numbers (revenue, ARR, valuation, headcount caps).
    // No legitimate annual comp exceeds ~$5M USD-equivalent. Block anything ≥ 5M.
    if (low >= 5_000_000 || high >= 5_000_000) continue;
    const currency = sym === '£' ? 'GBP' : sym === '€' ? 'EUR' : sym === '₹' ? 'INR' : detectCurrency(ctx);
    let kind = 'base';
    const lineLow = line.toLowerCase();
    if (/total\s*comp|\btc\b|equity|rsu/i.test(line)) kind = 'tc';
    else if (/\bote\b/i.test(line)) kind = 'ote';
    else if (/\bbase\b/i.test(line) || /\bsalary\b/i.test(line)) kind = 'base';
    else if (/total\s*comp|\btc\b|equity|rsu/i.test(ctx)) kind = 'tc';
    else if (/\bote\b/i.test(ctx)) kind = 'ote';
    else if (/\bbase\b/i.test(ctx)) kind = 'base';
    else kind = 'unknown';

    // Score: HEAVILY favor the JD-stated row (the actual offer for THIS role)
    // and DOWN-weight reference rows like "Anthropic Product Manager TC", "US comparison", "Glassdoor avg"
    let score = 0;
    // Strong JD signals — this is the actual offer for THIS role
    if (/\b(jd|stated|posting|job\s*description|role\s+pays|range\s+is|advertised|listed)\b/i.test(line)) score += 8;
    if (/^\|\s*JD/i.test(line)) score += 6;  // table row starting "| JD"
    // Offer-level signals
    if (/\b(this\s+role|this\s+position|this\s+job)\b/i.test(line)) score += 5;
    // Candidate-level projections (realistic total / target TC summaries)
    if (/\b(estimated\s+(tc|comp|total)|realistic\s+total|target\s+(tc|comp|total))\b/i.test(line)) score += 2;
    // Down-weight reference / market-comp rows
    if (/\b(levels\.fyi|glassdoor|payscale|6figr|himalayas|paysa|levels\b|teamblind|blind\b)\b/i.test(line)) score -= 4;
    if (/\b(comparison|reference|market|equivalent|industry|average|median|context|benchmark)\b/i.test(line)) score -= 3;
    if (/\b(other\s+role|different\s+role|product\s+manager\s+tc|engineering\s+manager\s+tc|business\s+ops\s+tc|principal\b|director\s+level|fte\b|full[- ]time\s+context)\b/i.test(line)) score -= 5;
    // Down-weight other-company anchors (e.g. report on Airtable but line says "Anthropic")
    if (company) {
      const ourCo = String(company).toLowerCase().trim();
      const otherPremium = ['anthropic','openai','nvidia','google','deepmind','stripe','databricks','meta','apple','airbnb','figma'];
      for (const oc of otherPremium) {
        if (oc !== ourCo && new RegExp('\\b' + oc + '\\b', 'i').test(line)) {
          score -= 3;
          break;
        }
      }
    }
    // Down-weight ARR / valuation / revenue / headcount mentions
    if (/\b(arr|annual\s+recurring\s+revenue|valuation|raised|funding|series\s+[a-h]\b|revenue|ipo|market\s+cap|aum\b)\b/i.test(line)) score -= 6;
    // Mild kind preferences
    if (kind === 'base') score += 2;
    if (kind === 'ote') score += 1;
    if (kind === 'tc') score += 0;
    if (currency === 'USD') score += 1;

    candidates.push({ low, high, currency, kind, score, ctx, line: line.slice(0, 80) });
  }

  if (!candidates.length) {
    // Fallback: a single number (no range), e.g., "$300K base"
    const singleRe = /([\$£€₹])\s*([\d.,]+)\s*([KkMm])?/g;
    while ((m = singleRe.exec(blockText)) !== null) {
      const ctx = blockText.slice(Math.max(0, m.index - 60), m.index + m[0].length + 80);
      const line = lineOf(m.index);
      const val = parseAmount(m[2] + (m[3] || ''));
      if (!isFinite(val) || val < 1000) continue;
      // Same upper-bound + ARR filter as the range path
      if (val >= 5_000_000) continue;
      if (/\b(arr|annual\s+recurring\s+revenue|valuation|raised|funding|series\s+[a-h]\b|revenue|ipo|market\s+cap|aum\b)\b/i.test(line)) continue;
      const currency = m[1] === '£' ? 'GBP' : m[1] === '€' ? 'EUR' : m[1] === '₹' ? 'INR' : detectCurrency(ctx);
      // Score: only keep singletons that explicitly say comp/salary/base/TC/OTE
      let score = 0;
      if (/\b(salary|base|comp|tc|ote|stipend|annual\s+pay)\b/i.test(line)) score += 3;
      else continue; // skip lone $ amounts in pure prose — too noisy
      candidates.push({ low: val, high: val, currency, kind: /base/i.test(line) ? 'base' : /\bote\b/i.test(line) ? 'ote' : /\btc\b/i.test(line) ? 'tc' : 'unknown', score, ctx });
    }
  }

  if (!candidates.length) return null;
  candidates.sort((a, b) => b.score - a.score);
  const best = candidates[0];

  // Display
  const fmt = (n, cur) => {
    const symMap = { USD: '$', GBP: '£', EUR: '€', INR: '₹', CAD: 'C$', CHF: 'Fr', AUD: 'A$', SGD: 'S$' };
    const sym = symMap[cur] || '$';
    if (n >= 1_000_000) return sym + (n / 1_000_000).toFixed(1) + 'M';
    if (n >= 1000) return sym + Math.round(n / 1000) + 'K';
    return sym + n;
  };
  const display = best.low === best.high
    ? fmt(best.low, best.currency) + ' ' + best.kind
    : fmt(best.low, best.currency) + '-' + fmt(best.high, best.currency).replace(/^[^\d]+/, '') + ' ' + best.kind;

  const lowUSD = toUSD(best.low, best.currency);
  const highUSD = toUSD(best.high, best.currency);
  const premium = PREMIUM_COMPANIES.has((company || '').toLowerCase().trim());

  return {
    display: display.trim(),
    lowUSD, highUSD,
    currency: best.currency,
    kind: best.kind,
    premium,
  };
}

async function getCompForReport(reportLink, company) {
  if (!reportLink) {
    const premium = PREMIUM_COMPANIES.has((company || '').toLowerCase().trim());
    return premium ? { display: '—', lowUSD: 0, highUSD: 0, currency: 'USD', kind: 'unknown', premium: true } : null;
  }
  if (compCache.has(reportLink)) return compCache.get(reportLink);
  // Defense-in-depth: reportLink comes from user-controlled applications.md,
  // so confine reads to REPORTS_DIR via the path-traversal sanitizer.
  const safe = resolveSafeReportPath(reportLink);
  if (!safe) {
    compCache.set(reportLink, null);
    return null;
  }
  try {
    const text = await fs.readFile(safe, 'utf8');
    const comp = extractCompFromReport(text, company);
    compCache.set(reportLink, comp);
    return comp;
  } catch {
    compCache.set(reportLink, null);
    return null;
  }
}

// ── Local JD + lane resolution (role pages) ──────────────────────────────────

// Roles whose Gmail signals still need the user's eyes. Per the user's rule
// (2026-06-13) such a role shows "pending your review" everywhere INSTEAD of
// a real status — nothing is written until he classifies.
function pendingReviewKeys() {
  const keys = new Set();
  for (const s of (gmailCache.signals || [])) {
    if (!signalPendingReview(s)) continue;
    if (s.num != null && s.num !== '') keys.add('t' + s.num);
    if (s.poolKey) keys.add(s.poolKey);
  }
  return keys;
}

// Indeed lane (the OLD 50-role pipeline): tracker rows whose report column
// says "Indeed" keep their real posting link + JD + salary string in
// output/indeed-apply-order.json + output/indeed-jds/{n}.json.
let indeedLaneCache = null;
async function loadIndeedLane() {
  if (indeedLaneCache) return indeedLaneCache;
  try {
    const j = JSON.parse(await fs.readFile(path.join(ROOT, 'output', 'indeed-apply-order.json'), 'utf8'));
    indeedLaneCache = j.rows || [];
  } catch { indeedLaneCache = []; }
  return indeedLaneCache;
}
async function findIndeedLaneRow(company, role) {
  if (!company) return null;
  const rows = (await loadIndeedLane()).filter(r => companiesMatch(r.company, company));
  // Title first; a company-only fallback is safe only when unambiguous.
  return rows.find(r => titlesSimilar(r.title, role)) || (rows.length === 1 ? rows[0] : null);
}

// Aviation JDs (output/aviation-jds/*.json: {company, role, url, jd}) and AECOM
// JDs (output/aecom/jds/*.md: raw markdown, slug-named) are the orphan lanes'
// saved postings. Loaded once, matched by company+title / filename slug.
let aviationJdCache = null;
async function loadAviationJds() {
  if (aviationJdCache) return aviationJdCache;
  const out = [];
  try {
    for (const f of await fs.readdir(path.join(ROOT, 'output', 'aviation-jds'))) {
      if (!f.endsWith('.json')) continue;
      try { const j = JSON.parse(await fs.readFile(path.join(ROOT, 'output', 'aviation-jds', f), 'utf8')); if (j.jd) out.push({ ...j, file: 'output/aviation-jds/' + f }); } catch {}
    }
  } catch {}
  return (aviationJdCache = out);
}
let aecomJdCache = null;
async function loadAecomJds() {
  if (aecomJdCache) return aecomJdCache;
  const out = [];
  const kebab = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  try {
    for (const f of await fs.readdir(path.join(ROOT, 'output', 'aecom', 'jds'))) {
      if (!f.endsWith('.md')) continue;
      // strip a trailing random hash like "-yYZKb" before slug comparison
      const slug = kebab(f.replace(/\.md$/, '').replace(/-[A-Za-z0-9]{5,6}$/, ''));
      out.push({ file: 'output/aecom/jds/' + f, slug });
    }
  } catch {}
  return (aecomJdCache = out);
}

// Every JD we applied to is saved locally — pool by RANK (pool-jds/047.json),
// Indeed by row n, aviation by company+title, AECOM by filename slug. Tries
// each lane in turn (a role can span lanes) and returns the first hit; the
// company is verified for keyed lanes so a re-rank never shows the wrong JD.
// Returns { text, source, url, salary } or null.
async function readJdForRole(role) {
  const rank = role.rank ?? (role.pool && role.pool.rank);
  if (rank != null) {
    try {
      const name = String(rank).padStart(3, '0') + '.json';
      const j = JSON.parse(await fs.readFile(path.join(ROOT, 'output', 'pool-jds', name), 'utf8'));
      if (j.jd && companiesMatch(j.company, role.company)) {
        return { text: j.jd, source: 'output/pool-jds/' + name, url: j.url || null, salary: null };
      }
    } catch { /* fall through to the Indeed lane */ }
  }
  // Indeed: a merged indeed role carries laneN; otherwise match by company/title.
  const laneRow = role.laneN != null ? { n: role.laneN } : await findIndeedLaneRow(role.company, role.role);
  if (laneRow && laneRow.n != null) {
    try {
      const j = JSON.parse(await fs.readFile(path.join(ROOT, 'output', 'indeed-jds', String(laneRow.n) + '.json'), 'utf8'));
      if (j.jd) return { text: j.jd, source: 'output/indeed-jds/' + laneRow.n + '.json', url: j.url || null, salary: j.salary || null };
    } catch { /* no saved JD for this lane row */ }
  }
  // Aviation lane.
  const av = (await loadAviationJds()).filter(j => companiesMatch(j.company, role.company));
  const avHit = av.find(j => titlesSimilar(j.role || '', role.role)) || (av.length === 1 ? av[0] : null);
  if (avHit) return { text: avHit.jd, source: avHit.file, url: avHit.url || null, salary: null };
  // AECOM lane (company is always AECOM; match the role slug to the filename).
  if (companiesMatch(role.company, 'AECOM')) {
    const rk = String(role.role || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    const aecomJds = await loadAecomJds();
    const aeHit = rk && aecomJds.find(j => j.slug && (j.slug === rk || j.slug.startsWith(rk) || rk.startsWith(j.slug)));
    if (aeHit) {
      try { const text = await fs.readFile(path.join(ROOT, aeHit.file), 'utf8'); if (text.trim()) return { text, source: aeHit.file, url: null, salary: null }; } catch {}
    }
  }
  return null;
}

// Comp suggestion of last resort: the user's own target from
// config/profile.yml, clearly labeled — never passed off as listed comp.
let profileCompCache;
async function profileCompSuggestion() {
  if (profileCompCache !== undefined) return profileCompCache;
  try {
    const text = await fs.readFile(path.join(CONFIG_DIR, 'profile.yml'), 'utf8');
    const block = text.match(/^compensation:\s*\n([\s\S]*?)(?=\n\S|$)/m);
    const get = (k) => {
      const m = (block ? block[1] : '').match(new RegExp('^\\s*' + k + ':\\s*"?([^"\n]+?)"?\\s*$', 'm'));
      return m ? m[1].trim() : null;
    };
    const target = get('target_range'), min = get('minimum'), cur = get('currency');
    profileCompCache = target
      ? { display: target + (cur ? ' ' + cur : '') + (min ? ' · floor ' + min : ''), kind: 'suggested ask (your profile target)' }
      : null;
  } catch { profileCompCache = null; }
  return profileCompCache;
}

// "High-paying" qualifier: >= $200K base OR >= $300K TC/OTE OR premium company
function isHighPaying(comp) {
  if (!comp) return false;
  if (comp.premium) return true;
  if (!isFinite(comp.lowUSD) || comp.lowUSD === 0) return false;
  const top = Math.max(comp.lowUSD, comp.highUSD || 0);
  if (comp.kind === 'base' && top >= 200_000) return true;
  if ((comp.kind === 'tc' || comp.kind === 'ote') && top >= 300_000) return true;
  // Unknown kind: be permissive, treat as base
  if (comp.kind === 'unknown' && top >= 200_000) return true;
  return false;
}

// Sort key for comp (descending = highest first). Premium gets a bonus.
function compSortKey(comp) {
  if (!comp) return 0;
  const top = Math.max(comp.lowUSD || 0, comp.highUSD || 0);
  return top + (comp.premium ? 50_000 : 0);
}

// ── Parse pipeline.md ─────────────────────────────────────────────────────────

function parsePipelineUrls(content) {
  const pending = [], processed = [];
  let inPending = false, inProcessed = false;
  for (const line of content.split('\n')) {
    const t = line.trim();
    if (t === '## Pending') { inPending = true; inProcessed = false; continue; }
    if (t === '## Processed') { inPending = false; inProcessed = true; continue; }
    if (t.startsWith('## ')) { inPending = false; inProcessed = false; continue; }
    const m = t.match(/^-\s*\[(x| )\]\s*(https?:\/\/\S+)/i);
    if (!m) continue;
    const item = { url: m[2], done: m[1].toLowerCase() === 'x' };
    if (inPending) pending.push(item); else if (inProcessed) processed.push(item);
  }
  return { pending, processed };
}

// ── Load and shape application data ──────────────────────────────────────────

async function autoMergeTrackerAdditions() {
  try {
    const addDir = path.join(ROOT, 'engine', 'batch', 'tracker-additions');
    const files = await fs.readdir(addDir).catch(() => []);
    const pending = files.filter(f => f.endsWith('.tsv'));
    if (pending.length === 0) return;
    await new Promise((resolve) => {
      const proc = spawn('node', [path.join(ROOT, 'engine', 'tracker', 'merge-tracker.mjs')], { cwd: ROOT, stdio: 'ignore' });
      proc.on('close', resolve);
      proc.on('error', resolve);
    });
  } catch {}
}

async function loadData() {
  await autoMergeTrackerAdditions();
  let appsContent = '', pipelineContent = '', followupsContent = '';
  try { appsContent = await fs.readFile(path.join(DATA_DIR, 'applications.md'), 'utf8'); } catch {}
  try { pipelineContent = await fs.readFile(path.join(DATA_DIR, 'pipeline.md'), 'utf8'); } catch {}
  try { followupsContent = await fs.readFile(path.join(DATA_DIR, 'follow-ups.md'), 'utf8'); } catch {}

  // Last logged touch per application (data/follow-ups.md) — the cadence
  // anchor. Header "App #" normalizes to key 'app_'.
  const lastTouchByApp = new Map();
  for (const row of parseMarkdownTable(followupsContent)) {
    const appNum = stripMd(row['app_'] || row['app_num'] || '');
    const date = stripMd(row['date'] || '');
    if (!appNum || !/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    if (!lastTouchByApp.has(appNum) || date > lastTouchByApp.get(appNum)) lastTouchByApp.set(appNum, date);
  }
  // Gmail next-step flags (low-confidence interview signals + unknown-meaning
  // responses awaiting a human glance) — these ARE follow-ups, regardless of
  // cadence math. A signal the user already replied to (sent-mail detection)
  // no longer asks.
  const nextStepNums = new Set((gmailCache.signals || [])
    .filter(s => ['interview', 'unknown'].includes(s.signal) && !s.dismissed && !s.autoApplied && !s.userResponded)
    .map(s => String(s.num)));
  // Latest inbound response email per app — the silence clock must anchor to
  // the response date, not the application age (a response received today on a
  // 20-day-old application is NOT overdue).
  const inboundAgeByApp = new Map();
  for (const s of (gmailCache.signals || [])) {
    if (!s.num || !['interview', 'unknown'].includes(s.signal)) continue;
    const d = new Date(s.date || '');
    if (isNaN(d.getTime())) continue;
    const age = Math.floor((Date.now() - d.getTime()) / 86400000);
    if (!inboundAgeByApp.has(String(s.num)) || age < inboundAgeByApp.get(String(s.num))) inboundAgeByApp.set(String(s.num), age);
  }

  const rawRows = parseMarkdownTable(appsContent)
    .filter(r => { const n = r['#']||r['num']||''; return n && /\d/.test(n); })
    .map(r => {
      const num     = stripMd(r['#']||r['num']||'');
      const date    = stripMd(r['date']||'');
      const company = stripMd(r['company']||'');
      const role    = stripMd(r['role']||'');
      const score   = stripMd(r['score']||'');
      const status  = stripMd(r['status']||'').toLowerCase();
      const pdf     = r['pdf']||'';
      const report  = r['report']||'';
      const notes   = stripMd(r['notes']||'');
      const reportLink = report.match(/\[.*?\]\((.*?)\)/)?.[1] || '';
      const hasPdf  = pdf.includes('✅') || pdf.toLowerCase() === 'yes';
      const age     = daysSince(date);
      // Follow-up policy (mirrors engine/tracker/followup-cadence.mjs, PR #16):
      // plain Applied rows carry NO obligation — silence is a normal outcome of
      // volume applying. Live conversations (Responded/Interview) flag after 7
      // days of silence, anchored to the last logged touch in follow-ups.md.
      // A Gmail next-step flag overrides everything — the company may have moved.
      const touchAge = lastTouchByApp.has(num) ? daysSince(lastTouchByApp.get(num)) : null;
      const inboundAge = inboundAgeByApp.has(num) ? inboundAgeByApp.get(num) : null;
      const anchors = [age, touchAge, inboundAge].filter(v => v !== null && v !== undefined);
      const silence = anchors.length ? Math.min(...anchors) : null;
      const nextStepEmail = nextStepNums.has(num);
      const needsFollowUp = nextStepEmail ||
        (['responded','interview'].includes(status) && silence !== null && silence >= 7);
      return { num, date, company, role, score, status, hasPdf, reportLink, notes, age, silenceDays: silence, needsFollowUp, nextStepEmail };
    });

  // Attach comp data — concurrent reads, but capped to avoid file-handle blowup on 800+ reports
  const CONCURRENCY = 20;
  const applications = [];
  for (let i = 0; i < rawRows.length; i += CONCURRENCY) {
    const slice = rawRows.slice(i, i + CONCURRENCY);
    const enriched = await Promise.all(slice.map(async (a) => {
      const comp = await getCompForReport(a.reportLink, a.company);
      return {
        ...a,
        comp: comp ? comp.display : null,
        compLow: comp ? comp.lowUSD : 0,
        compHigh: comp ? comp.highUSD : 0,
        compKind: comp ? comp.kind : null,
        compPremium: !!(comp && comp.premium),
        highPaying: isHighPaying(comp),
        compSort: compSortKey(comp),
      };
    }));
    applications.push(...enriched);
  }

  const pipeline = parsePipelineUrls(pipelineContent);

  // Status-change dates from the history log — "Rejected (since 06-03)" needs
  // more than the apply date. Best-effort: rows predating the log show null.
  try {
    const hist = loadHistory(HISTORY_FILE);
    for (const a of applications) {
      const ts = latestStatusDate(hist, a.num, a.status);
      a.statusDate = ts ? String(ts).slice(0, 10) : null;
      if (a.status === 'interview') a.interviewAt = interviewDateFor(hist, a.num);
    }
  } catch { /* history optional */ }

  // Score every row: the eval-report score where one exists, the pool/auto
  // heuristic everywhere else ('4.2/5*' — the * marks an auto-fit estimate;
  // user rule 2026-06-13: no scoreless rows). Pool rank rides along, and
  // rows with unresolved review emails surface as "pending your review".
  let appliedAcrossLanes = null;
  try {
    const index = await getRoleIndex();
    // Headline APPLIED counts every lane (tracker ∪ pool ∪ aviation ∪ …), not just
    // applications.md — the tracker-only count showed 100 while All Roles listed 140
    // roles in 'applied' status (2026-06-17). Falls back to the tracker count below
    // if the index is unavailable.
    appliedAcrossLanes = (index.roles || []).filter(r => String(r.status || '').toLowerCase() === 'applied').length;
    const reviewKeys = pendingReviewKeys();
    for (const a of applications) {
      const r = index.byKey ? index.byKey['t' + a.num] : null;
      a.rank = r ? (r.rank ?? (r.pool && r.pool.rank) ?? null) : null;
      if (!a.score || a.score === 'N/A' || a.score === '—') {
        a.score = autoFitScore({
          title: a.role,
          tier: r ? (r.tier ?? (r.pool && r.pool.tier) ?? null) : null,
          archetype: r ? (r.archetype || (r.pool && r.pool.archetype) || null) : null,
          ats: r ? r.ats : null,
        }).display;
      }
      a.pendingReview = !NO_REVIEW_STATUSES.has(String(a.status || '').toLowerCase()) && (
        reviewKeys.has('t' + a.num) ||
        Boolean(r && r.pool && reviewKeys.has(r.pool.key)));
    }
  } catch { /* scoring is display-sugar; the table works without it */ }

  // First name for the hero greeting (profile is user-layer; absent = no name).
  let firstName = null;
  try {
    const prof = await fs.readFile(path.join(CONFIG_DIR, 'profile.yml'), 'utf8');
    const m = prof.match(/^\s*full_name:\s*["']?([^"'\n]+)/m);
    if (m) firstName = m[1].trim().split(/\s+/)[0];
  } catch { /* greeting falls back to no name */ }

  // Today's activity (uses local date, not UTC)
  const today = new Date();
  const todayStr = today.getFullYear() + '-' +
    String(today.getMonth() + 1).padStart(2, '0') + '-' +
    String(today.getDate()).padStart(2, '0');
  const todayApps = applications.filter(a => a.date === todayStr);

  const stats = {
    total:     applications.length,
    evaluated: applications.filter(a => a.status==='evaluated').length,
    applied:   appliedAcrossLanes ?? applications.filter(a => a.status==='applied').length,
    responded: applications.filter(a => a.status==='responded').length,
    interview: applications.filter(a => a.status==='interview').length,
    offer:     applications.filter(a => a.status==='offer').length,
    rejected:  applications.filter(a => a.status==='rejected').length,
    discarded: applications.filter(a => a.status==='discarded').length,
    skip:      applications.filter(a => a.status==='skip').length,
    followUp:  applications.filter(a => a.needsFollowUp).length,
    pending:   pipeline.pending.filter(p => !p.done).length + pipeline.processed.filter(p => !p.done).length,
    highPaying: applications.filter(a => a.highPaying && a.status === 'evaluated').length,
    today: {
      date: todayStr,
      applied:    todayApps.filter(a => a.status === 'applied').length,
      evaluated:  todayApps.filter(a => a.status === 'evaluated').length,
      interview:  todayApps.filter(a => a.status === 'interview').length,
      total:      todayApps.length,
    },
  };

  return { applications, pipeline, stats, user: { firstName }, updatedAt: new Date().toISOString() };
}

// ── Status update: write back to applications.md ──────────────────────────────

async function updateApplicationStatus(num, newStatus, source = 'api') {
  const filePath = path.join(DATA_DIR, 'applications.md');
  let content;
  try { content = await fs.readFile(filePath, 'utf8'); } catch { throw new Error('applications.md not found'); }

  const lines = content.split('\n');
  let updated = false;
  let histEntry = null;

  const newLines = lines.map(line => {
    if (!line.trim().startsWith('|')) return line;
    const cells = line.trim().slice(1,-1).split('|').map(c => c.trim());
    if (cells[0] !== num) return line;

    // Detect column order: find status column (contains known statuses)
    const statusWords = ['evaluated','applied','responded','interview','offer','rejected','discarded','skip'];
    const statusIdx = cells.findIndex((c,i) => i > 0 && statusWords.includes(c.toLowerCase()));
    if (statusIdx < 0) return line;

    // Status-CHANGE history: the tracker only stores the apply date, so
    // "when did this become Rejected" was unanswerable until this log.
    histEntry = {
      ts: new Date().toISOString().slice(0, 16),
      num, company: cells[2] || '', role: cells[3] || '',
      field: 'status', old: cells[statusIdx], neu: newStatus, source,
    };
    cells[statusIdx] = newStatus;
    updated = true;
    return '| ' + cells.join(' | ') + ' |';
  });

  if (!updated) throw new Error(`Row #${num} not found`);
  await fs.writeFile(filePath, newLines.join('\n'), 'utf8');
  if (histEntry && histEntry.old !== histEntry.neu) {
    try { appendHistory(HISTORY_FILE, histEntry); } catch { /* history is best-effort */ }
  }
  invalidateRoleIndex();
  return true;
}

// ── Gmail: HTTPS helper ───────────────────────────────────────────────────────

function httpsGet(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers }, res => {
      let body = '';
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
  });
}

function httpsPost(url, data, headers = {}) {
  return new Promise((resolve, reject) => {
    const body = typeof data === 'string' ? data : new URLSearchParams(data).toString();
    const parsed = new URL(url);
    const opts = {
      hostname: parsed.hostname, port: 443, path: parsed.pathname + parsed.search,
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body), ...headers }
    };
    const req = https.request(opts, res => {
      let rb = ''; res.on('data', c => { rb += c; }); res.on('end', () => resolve({ status: res.statusCode, body: rb }));
    });
    req.on('error', reject);
    req.write(body); req.end();
  });
}

// ── Gmail: MIME body decoder ─────────────────────────────────────────────────

function decodeBase64Url(str) {
  if (!str) return '';
  return Buffer.from(str, 'base64url').toString('utf8');
}

function extractTextFromPayload(payload) {
  if (!payload) return '';
  if (payload.body?.data && (payload.mimeType === 'text/plain' || payload.mimeType === 'text/html')) {
    const text = decodeBase64Url(payload.body.data);
    return payload.mimeType === 'text/html' ? text.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim() : text;
  }
  if (payload.parts) {
    const plain = payload.parts.find(p => p.mimeType === 'text/plain');
    if (plain?.body?.data) return decodeBase64Url(plain.body.data);
    const html = payload.parts.find(p => p.mimeType === 'text/html');
    if (html?.body?.data) return decodeBase64Url(html.body.data).replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
    for (const part of payload.parts) {
      const nested = extractTextFromPayload(part);
      if (nested) return nested;
    }
  }
  return '';
}

// ── Gmail: Token management ───────────────────────────────────────────────────

let gmailTokens = null;

async function loadTokens() {
  try {
    const raw = await fs.readFile(TOKENS_FILE, 'utf8');
    gmailTokens = JSON.parse(raw);
  } catch { gmailTokens = null; }
}

async function saveTokens(tokens) {
  gmailTokens = { ...tokens, saved_at: Date.now() };
  // 0o600 = owner-rw, group-none, world-none. Defends against multi-user
  // hosts where /home/user is readable by other accounts. No-op on Windows
  // (NTFS doesn't honor POSIX modes), but harmless. See audit S1.
  await fs.writeFile(TOKENS_FILE, JSON.stringify(gmailTokens, null, 2), { encoding: 'utf8', mode: 0o600 });
}

async function refreshAccessToken() {
  if (!gmailTokens?.refresh_token) return null;
  const res = await httpsPost('https://oauth2.googleapis.com/token', {
    client_id: GMAIL_CLIENT_ID,
    client_secret: GMAIL_CLIENT_SECRET,
    refresh_token: gmailTokens.refresh_token,
    grant_type: 'refresh_token',
  });
  if (res.status !== 200) {
    // A 4xx means the refresh token is permanently dead — e.g. the OAuth
    // client in .env was rotated, so the stored token belongs to a different
    // client and every refresh returns invalid_grant. Persist the failure so
    // /api/gmail/status can surface a Reconnect button; without this the UI
    // looks "connected" forever while polling silently fails. 5xx/network
    // errors are transient and don't mark the tokens dead.
    if (res.status >= 400 && res.status < 500 && !gmailTokens.refresh_failed) {
      let reason = '';
      try { reason = JSON.parse(res.body)?.error || ''; } catch { /* non-JSON error body */ }
      gmailTokens = { ...gmailTokens, refresh_failed: { at: Date.now(), error: reason || `http_${res.status}` } };
      try { await fs.writeFile(TOKENS_FILE, JSON.stringify(gmailTokens, null, 2), 'utf8'); } catch { /* non-fatal */ }
    }
    return null;
  }
  const data = JSON.parse(res.body);
  gmailTokens = { ...gmailTokens, ...data, expiry: Date.now() + (data.expires_in * 1000) };
  delete gmailTokens.refresh_failed;
  await fs.writeFile(TOKENS_FILE, JSON.stringify(gmailTokens, null, 2), 'utf8');
  return gmailTokens.access_token;
}

async function getAccessToken() {
  if (!gmailTokens) return null;
  if (!gmailTokens.expiry || Date.now() > gmailTokens.expiry - 60000) {
    return await refreshAccessToken();
  }
  return gmailTokens.access_token;
}

// ── OAuth CSRF protection ────────────────────────────────────────────────
// Per-flow random state tokens, expire after 10 min. Without this, an
// attacker who steals an `auth_code` query param (e.g. via a malicious
// Referer leak or a phishing landing page) could swap their tokens onto
// the victim's dashboard. The state token is cryptographically random and
// must round-trip through Google's consent screen unchanged.
const OAUTH_STATES = new Map(); // state → { issuedAt: number }
const OAUTH_STATE_TTL_MS = 10 * 60_000;

function issueOAuthState() {
  const state = crypto.randomBytes(32).toString('base64url');
  OAUTH_STATES.set(state, { issuedAt: Date.now() });
  // GC any expired entries while we're here so the Map can't grow unbounded
  // even if a user starts dozens of OAuth flows without finishing them.
  const cutoff = Date.now() - OAUTH_STATE_TTL_MS;
  for (const [s, meta] of OAUTH_STATES) {
    if (meta.issuedAt < cutoff) OAUTH_STATES.delete(s);
  }
  return state;
}

function consumeOAuthState(state) {
  if (!state || typeof state !== 'string') return false;
  const meta = OAUTH_STATES.get(state);
  if (!meta) return false;
  // Single-use: delete on consume to prevent replay
  OAUTH_STATES.delete(state);
  // Expired tokens are rejected even if the lookup succeeded (Map outlives
  // the GC sweep window when used heavily).
  return (Date.now() - meta.issuedAt) <= OAUTH_STATE_TTL_MS;
}

function getAuthUrl(state = '') {
  const params = new URLSearchParams({
    client_id: GMAIL_CLIENT_ID,
    redirect_uri: GMAIL_REDIRECT_URI,
    response_type: 'code',
    scope: GMAIL_SCOPE,
    access_type: 'offline',
    prompt: 'consent',
    state,
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${params}`;
}

async function exchangeCode(code) {
  const res = await httpsPost('https://oauth2.googleapis.com/token', {
    code,
    client_id: GMAIL_CLIENT_ID,
    client_secret: GMAIL_CLIENT_SECRET,
    redirect_uri: GMAIL_REDIRECT_URI,
    grant_type: 'authorization_code',
  });
  if (res.status !== 200) throw new Error('Token exchange failed: ' + res.body);
  const data = JSON.parse(res.body);
  await saveTokens({ ...data, expiry: Date.now() + (data.expires_in * 1000) });
  return data;
}

// ── Gmail: Inbox scanner ──────────────────────────────────────────────────────

// Recall over precision (user decision 2026-06-11): a confirmation email
// mis-flagged as a next-step beats a real invite mis-filed as a confirmation.
let gmailCache = { signals: [], scanned_at: null };
let verificationCodes = [];

async function loadGmailCache() {
  try {
    const raw = await fs.readFile(CACHE_FILE, 'utf8');
    gmailCache = JSON.parse(raw);
    // v2 migration (2026-06-12): pre-role-index signals lack extractedRole /
    // pool matching / sent-index linkage and are carried verbatim forever by
    // design. One-time wipe; the next scan reclassifies the whole 14d window
    // idempotently. autoApplied re-writes can't double-fire: the rows already
    // hold the written status, so re-scans file them quietly.
    if (!gmailCache.v || gmailCache.v < 2) {
      gmailCache = { v: 2, signals: [], sentIndex: [], scanned_at: null };
    }
  } catch { gmailCache = { v: 2, signals: [], sentIndex: [], scanned_at: null }; }
}

async function saveGmailCache() {
  // 0o600 mirrors saveTokens — cache contains email subjects + sender PII
  // pulled from Gmail. No third-party should be able to read it on shared
  // multi-user hosts. See audit S1.
  await fs.writeFile(CACHE_FILE, JSON.stringify(gmailCache, null, 2), { encoding: 'utf8', mode: 0o600 });
}

async function gmailApiGet(endpoint, token) {
  const base = 'https://gmail.googleapis.com/gmail/v1/users/me/';
  return httpsGet(base + endpoint, { Authorization: 'Bearer ' + token });
}

// ── Role index: tracker ∪ apply pool, the one source for "is this ours" ─────
// DATA_DIR-aware (unlike lib loadRoleIndex's rootDir convenience) so smoke
// tests against a tmp config dir never read the real tracker.
let roleIndexCache = { at: 0, index: null };
async function getRoleIndex(force = false) {
  if (!force && roleIndexCache.index && Date.now() - roleIndexCache.at < 30_000) return roleIndexCache.index;
  let trackerContent = '', pool = null, links = null, overrides = [];
  try { trackerContent = await fs.readFile(path.join(DATA_DIR, 'applications.md'), 'utf8'); } catch {}
  try { pool = JSON.parse(await fs.readFile(POOL_FILE, 'utf8')); } catch {}
  try { links = JSON.parse(await fs.readFile(LINKS_FILE, 'utf8')); } catch {}
  try { overrides = (JSON.parse(await fs.readFile(path.join(DATA_DIR, 'role-overrides.json'), 'utf8')).overrides) || []; } catch {}
  // Orphan-queue lanes (aviation/aecom/indeed/loose) live under output/ —
  // ROOT-relative, read via the shared loader. Absent tree → empty lanes, so
  // tmp-config smoke tests still build a tracker∪pool index.
  const lanes = loadLanes(ROOT);
  const index = buildRoleIndex({ trackerContent, pool, links, overrides, ...lanes });
  roleIndexCache = { at: Date.now(), index };
  return index;
}
function invalidateRoleIndex() { roleIndexCache = { at: 0, index: null }; }

// The catalog order behind the gapless 1→N index: tracker first (by num), then
// pool (by rank), then the orphan lanes (by company). Shared by /api/roles
// (assigns the index) and /api/role (shows the SAME number on the page).
const CATALOG_SRC_ORDER = { tracker: 0, pool: 1, aviation: 2, aecom: 3, indeed: 4, loose: 5 };
function catalogOrder(roles) {
  return [...roles].sort((a, b) =>
    ((CATALOG_SRC_ORDER[a.source] ?? 9) - (CATALOG_SRC_ORDER[b.source] ?? 9)) ||
    (a.source === 'tracker' ? ((a.num || 0) - (b.num || 0))
      : a.source === 'pool' ? ((a.rank || 0) - (b.rank || 0))
      : String(a.company || '').localeCompare(String(b.company || ''))));
}

// Last logged touch per app (data/follow-ups.md) — shared by loadData, the
// groups endpoint, and the cadence mirror.
async function readTouchesByNum() {
  const map = new Map();
  let content = '';
  try { content = await fs.readFile(path.join(DATA_DIR, 'follow-ups.md'), 'utf8'); } catch { return map; }
  for (const row of parseMarkdownTable(content)) {
    const appNum = stripMd(row['app_'] || row['app_num'] || '');
    const date = stripMd(row['date'] || '');
    if (!appNum || !/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    if (!map.has(appNum) || date > map.get(appNum)) map.set(appNum, date);
  }
  return map;
}

// Create a tracker row for a pool-only or email-only role at classification
// time. Direct single-row append with the same guarantees the TSV+merge batch
// path provides — max+1 numbering, company+role dedup, canonical status —
// but DATA_DIR-aware so smoke tests never touch the real tracker.
async function createTrackerRowFor({ poolKey, company, role, date, note } = {}) {
  const filePath = path.join(DATA_DIR, 'applications.md');
  let content;
  try { content = await fs.readFile(filePath, 'utf8'); } catch { throw new Error('applications.md not found'); }
  const index = await getRoleIndex(true);
  const pool = poolKey && index.byKey ? index.byKey[poolKey] : null;
  const co = ((pool && pool.company) || company || '').trim();
  const ro = ((pool && pool.role) || role || '').trim();
  if (!co || !ro) throw new Error('company and role required');
  // Pipeline-integrity rule: company+role must never duplicate — reuse.
  const existing = (index.roles || []).find(r => r.num != null &&
    String(r.company).toLowerCase() === co.toLowerCase() && String(r.role).toLowerCase() === ro.toLowerCase());
  if (existing) return String(existing.num);
  let maxNum = 0;
  for (const line of content.split('\n')) {
    const m = line.match(/^\|\s*(\d+)\s*\|/);
    if (m) maxNum = Math.max(maxNum, parseInt(m[1], 10));
  }
  const num = String(maxNum + 1);
  const d = (pool && pool.appliedOn) || date || new Date().toISOString().slice(0, 10);
  const clean = (s) => String(s).replace(/[|\n]/g, '/');
  const noteText = clean(note || (pool ? 'Pool-applied (rank ' + pool.rank + '); tracker row created from email classification' : 'Tracker row created from email classification'));
  // Score on the spot (user rule 2026-06-13: new rows never land scoreless) —
  // pool rows score from their tier/archetype, hand-created ones from the
  // title heuristic. The trailing * marks an auto-fit, not an eval report.
  const fit = autoFitScore({
    title: ro,
    tier: pool ? (pool.tier ?? (pool.pool && pool.pool.tier) ?? null) : null,
    archetype: pool ? (pool.archetype || (pool.pool && pool.pool.archetype) || null) : null,
    ats: pool ? pool.ats : null,
  });
  const row = '| ' + num + ' | ' + d + ' | ' + clean(co) + ' | ' + clean(ro) + ' | ' + fit.display + ' | Applied | ' + (pool && pool.cvPath ? '✅' : '❌') + ' | ' + (pool ? 'Pool' : 'Email') + ' | ' + noteText + ' |';
  const lines = content.split('\n');
  const sepIdx = lines.findIndex(l => /^\|[\s|:-]+\|$/.test(l.trim()) && l.includes('-'));
  if (sepIdx >= 0) lines.splice(sepIdx + 1, 0, row); else lines.push(row);
  await fs.writeFile(filePath, lines.join('\n'), 'utf8');
  try {
    appendHistory(HISTORY_FILE, { ts: new Date().toISOString().slice(0, 16), num, company: co, role: ro, field: 'status', old: '', neu: 'Applied', source: 'classify-create' });
  } catch { /* best-effort */ }
  invalidateRoleIndex();
  return num;
}

// Pull the ranking rationale out of an evaluation report. SKIP-grade reports
// carry a dedicated "## E) Verdict" block; apply-worthy ones argue their case
// in "## C) Level & Strategy" and close it in "## D) Comp & Demand".
function parseReportRationale(text) {
  const out = { score: null, legitimacy: null, verdict: null, rationale: null };
  const score = text.match(/\*\*Score:\*\*\s*([\d.]+\s*\/\s*5)/);
  if (score) out.score = score[1].replace(/\s+/g, '');
  const legit = text.match(/\*\*Legitimacy:\*\*\s*([^\n]+)/);
  if (legit) out.legitimacy = legit[1].trim();
  const section = (letter) => {
    const m = text.match(new RegExp('##\\s*' + letter + '\\)[^\\n]*\\n([\\s\\S]*?)(?=\\n##\\s|$)'));
    return m ? m[1].trim() : null;
  };
  const verdictBlock = text.match(/##\s*[A-Z]\)\s*Verdict[^\n]*\n([\s\S]*?)(?=\n##\s|$)/);
  if (verdictBlock) {
    out.verdict = verdictBlock[1].trim().split(/\n\n/)[0].replace(/\*\*/g, '').slice(0, 600);
    out.rationale = out.verdict;
    return out;
  }
  const c = section('C');
  const d = section('D');
  const bits = [];
  if (c) bits.push(c.replace(/\*\*/g, '').replace(/\|[^\n]*\n?/g, '').trim().split(/\n+/).slice(0, 3).join(' ').slice(0, 450));
  if (d) {
    const sentences = d.replace(/\*\*/g, '').trim().split(/(?<=[.!])\s+/);
    const last = sentences[sentences.length - 1];
    if (last && last.length < 200) bits.push(last);
  }
  out.rationale = bits.filter(Boolean).join(' — ').trim() || null;
  return out;
}

// Cached exec of the two analyzers (the Second Brain shells out to the same
// scripts — one logic, two surfaces).
const analyzerCache = new Map();
function runAnalyzer(rel, ttlMs) {
  const hit = analyzerCache.get(rel);
  if (hit && Date.now() - hit.at < ttlMs) return Promise.resolve(hit.value);
  return new Promise((resolve) => {
    let out = '';
    const child = spawn(process.execPath, [path.join(ROOT, rel)], { cwd: ROOT, stdio: ['ignore', 'pipe', 'ignore'] });
    child.stdout.on('data', (c) => { out += c; });
    const done = () => {
      let value = null;
      try { value = JSON.parse(out); } catch { value = hit?.value ?? null; }
      analyzerCache.set(rel, { at: Date.now(), value });
      resolve(value);
    };
    child.on('close', done);
    child.on('error', done);
    setTimeout(() => { try { child.kill(); } catch {} }, 30_000);
  });
}

// "Devyn Kelly <devyn.kelly@compass-canada.com>" → "Compass Canada".
// Best-effort display name for signals that match no tracker row. Freemail
// domains say nothing about the company — use the sender's display name
// instead (a recruiter on gmail.com shouldn't render as company "Gmail").
const FREEMAIL_RE = /^(gmail|googlemail|outlook|hotmail|live|yahoo|icloud|me|proton|protonmail|aol)\./i;
// Best-effort employer name from an email. ATS RELAY senders
// (generac@myworkday.com) never identify the employer, so for those we read the
// real company out of the subject/body ("...interest in Generac") and NEVER
// fall back to the relay root — otherwise every Workday ack collapses into one
// "Myworkday" card (2026-06-17).
function guessCompanyFromSender(from, subject = '', snippet = '', bodyText = '') {
  const dom = (String(from).match(/@([a-z0-9.-]+)/i) || [])[1] || '';
  const relay = isAtsDomain(senderDomain(from) || dom.toLowerCase());
  if (relay) {
    const fromText = deriveCompanyFromText(subject, snippet, bodyText);
    if (fromText) return fromText;
    return ''; // never label a group after the relay; caller leaves it blank
  }
  const root = dom.replace(/\.[a-z]{2,4}(\.[a-z]{2})?$/i, '').split('.').pop() || '';
  if (FREEMAIL_RE.test(root + '.')) {
    const disp = String(from).replace(/<[^>]*>/, '').replace(/["']/g, '').trim();
    if (disp && !disp.includes('@')) return disp;
  }
  const words = root.split(/[-_]/).filter(Boolean).map(w => w.charAt(0).toUpperCase() + w.slice(1));
  return words.join(' ') || dom || 'Unknown sender';
}

function parseEmailDate(raw) {
  const d = new Date(raw || '');
  return isNaN(d.getTime()) ? null : d;
}

// A detected user reply is a REAL touch — log it to data/follow-ups.md so the
// cadence radar anchors to it, exactly as a hand-logged nudge would. Idempotent
// by the sent message id embedded in the notes column.
async function logGmailTouch(signal) {
  if (!signal.num || !signal.userReplyId) return false;
  const file = path.join(DATA_DIR, 'follow-ups.md');
  let content;
  try { content = await fs.readFile(file, 'utf8'); } catch { return false; }
  const marker = `[gmail:${signal.userReplyId}]`;
  if (content.includes(marker)) return false;
  let maxNum = 0;
  for (const line of content.split('\n')) {
    const m = line.match(/^\|\s*(\d+)\s*\|/);
    if (m) maxNum = Math.max(maxNum, parseInt(m[1], 10));
  }
  const date = (signal.respondedAt || new Date().toISOString()).slice(0, 10);
  const contact = (signal.userReplyTo || signal.from || '').replace(/^.*</, '').replace(/>.*$/, '').trim();
  const row = `| ${maxNum + 1} | ${signal.num} | ${date} | ${signal.company} | ${signal.role || ''} | email | ${contact} | Reply sent — auto-logged from Gmail ${marker} |`;
  await fs.writeFile(file, content.trimEnd() + '\n' + row + '\n', 'utf8');
  return true;
}

// A user clicking "Responded" / "Acknowledge" on the follow-up radar is a real
// touch — log it to data/follow-ups.md so the cadence clock resets and the row
// drops off the radar, re-surfacing in 7 days if still silent. This is the user's
// "an invite that needs no reply — let me acknowledge it and remind me later if
// nothing happens" ask (2026-06-17). Idempotent per day via a [tag:num:date]
// marker so double-clicks don't stack rows.
async function logRadarTouch(num, kind) {
  if (!num) return false;
  const file = path.join(DATA_DIR, 'follow-ups.md');
  let content;
  try { content = await fs.readFile(file, 'utf8'); } catch { content = '# Follow-ups\n\n| # | App # | Date | Company | Role | Type | Contact | Notes |\n|---|---|---|---|---|---|---|---|\n'; }
  const date = new Date().toISOString().slice(0, 10);
  const tag = kind === 'responded' ? 'reply' : 'ack';
  const marker = `[${tag}:${num}:${date}]`;
  if (content.includes(marker)) return true; // already logged today
  let company = '', role = '';
  try {
    const apps = parseMarkdownTable(await fs.readFile(path.join(DATA_DIR, 'applications.md'), 'utf8'));
    const r = apps.find(x => stripMd(x['#'] || x['num'] || '') === String(num));
    if (r) { company = stripMd(r['company'] || ''); role = stripMd(r['role'] || ''); }
  } catch { /* tracker optional */ }
  let maxNum = 0;
  for (const line of content.split('\n')) { const m = line.match(/^\|\s*(\d+)\s*\|/); if (m) maxNum = Math.max(maxNum, parseInt(m[1], 10)); }
  const note = kind === 'responded'
    ? `Marked responded from radar ${marker}`
    : `Acknowledged — no reply needed, tracking for follow-up ${marker}`;
  const row = `| ${maxNum + 1} | ${num} | ${date} | ${company} | ${role} | ${tag} | — | ${note} |`;
  await fs.writeFile(file, content.trimEnd() + '\n' + row + '\n', 'utf8');
  return true;
}

async function scanGmailInbox() {
  const token = await getAccessToken();
  if (!token) return;

  // Load companies from applications.md to match against
  let appsContent = '';
  try { appsContent = await fs.readFile(path.join(DATA_DIR, 'applications.md'), 'utf8'); } catch { return; }
  const apps = parseMarkdownTable(appsContent)
    .filter(r => (r['num'] || r['#']) && /\d/.test(r['num'] || r['#'] || ''))
    .map(r => ({ num: stripMd(r['num']||r['#']||''), company: stripMd(r['company']||''), role: stripMd(r['role']||''), status: stripMd(r['status']||'').toLowerCase() }));

  if (!apps.length) return;
  const roleIndex = await getRoleIndex(true);

  // Fetch recent messages (last 14 days, job-related senders)
  const q = encodeURIComponent('newer_than:14d');
  const listRes = await gmailApiGet(`messages?q=${q}&maxResults=100`, token);
  if (listRes.status !== 200) return;

  let messages;
  try { messages = JSON.parse(listRes.body).messages || []; } catch { return; }

  const signals = [];
  // Prior scan's signals, by message id — used both to carry forward the
  // auto-applied marker (so a status is written once, not on every rescan)
  // and for the dismissed-state merge at the end.
  const existingById = Object.fromEntries((gmailCache.signals || []).map(s => [s.id, s]));

  // Only detail-fetch messages we haven't classified yet. Idempotency is by
  // message id, so the read/unread state is irrelevant — mail that arrived
  // (and was even read + answered by hand) while the server was down still
  // gets scanned on relaunch. The per-scan cap bounds a cold backlog without
  // re-burning API calls on every 5-minute rescan.
  const toFetch = messages.filter(m => !existingById[m.id]).slice(0, 80);

  for (const msg of toFetch) {
    const msgRes = await gmailApiGet(`messages/${msg.id}?format=full`, token);
    if (msgRes.status !== 200) continue;

    let parsed;
    try { parsed = JSON.parse(msgRes.body); } catch { continue; }

    // The unfiltered list query returns ALL mail — the user's own sent
    // replies included. Those are never inbound signals (they showed up as
    // company "Ramy Sherif" review cards on the first live run).
    if ((parsed.labelIds || []).includes('SENT') || (parsed.labelIds || []).includes('DRAFT')) continue;

    const headers = parsed.payload?.headers || [];
    const from    = headers.find(h => h.name === 'From')?.value || '';
    const subject = headers.find(h => h.name === 'Subject')?.value || '';
    const date    = headers.find(h => h.name === 'Date')?.value || '';
    const snippet = parsed.snippet || '';
    const bodyText = extractTextFromPayload(parsed.payload);

    // Match against the ROLE INDEX (tracker ∪ apply pool) — pool-applied
    // roles never enter applications.md by convention, which is exactly how
    // SMS Equipment's interview arc rendered as "not in tracker" (it was
    // pool rank 47, applied 2026-05-29). Role extracted from the subject
    // narrows multi-role companies before the open-over-closed tiebreak.
    const extracted = extractRoleFromEmail(subject, snippet);
    const matchedRole = matchEmailToRole(roleIndex, { from, subject, text: snippet + ' ' + bodyText, roleHint: extracted.role || '' });
    const matched = matchedRole && matchedRole.num != null
      ? { num: String(matchedRole.num), company: matchedRole.company, role: matchedRole.role, status: (matchedRole.status || '').toLowerCase() }
      : null;
    const signal = detectSignal(subject, snippet, bodyText, from);

    // Verification / security-code emails are pure transactional noise. Greenhouse
    // sends them ALL from one address (no-reply@greenhouse-mail.io), so once they
    // became groupable signals their codes cross-pollinated applications — a
    // StackAdapt security code rendered inside the Ada conversation (2026-06-17).
    // Harvest the code for the apply flow, then NEVER let a code email be a signal.
    if (signal.type === 'verification') {
      if (signal.codes?.length) {
        const now = Date.now();
        // Expiry is anchored to the EMAIL's received time, NOT now(). Verification
        // emails are never stored as signals, so they fall outside existingById and
        // get re-fetched on every poll — stamping expiry from now() made every code
        // from the last 14 days show "9m left" forever and flooded the codes panel
        // (2026-06-17). Real-date expiry keeps only genuinely fresh codes (≤10 min
        // old, i.e. an apply in progress) visible.
        const recvMs = parseEmailDate(date)?.getTime?.() || now;
        for (const c of signal.codes) {
          if (!verificationCodes.some(v => v.value === c.value && v.messageId === msg.id)) {
            verificationCodes.push({
              value: c.value, type: c.type, company: matched?.company || null,
              from: from.substring(0, 80), subject: subject.substring(0, 120),
              receivedAt: recvMs, expiresAt: recvMs + 10 * 60 * 1000, messageId: msg.id,
            });
          }
        }
        verificationCodes = verificationCodes.filter(v => v.expiresAt > now);
      }
      continue;
    }

    if (!matched) {
      if (signal.type === 'other') continue;
      // Pool-only match: it IS one of ours (applied via the pool lane), there
      // is just no tracker row yet. Never auto-write; classification by the
      // user creates the row (TSV + merge — the sanctioned add path).
      if (matchedRole) {
        const closedPool = ['rejected', 'discarded', 'skip', 'expired'].includes(matchedRole.status);
        if (signal.type === 'received' || signal.type === 'verification') continue;
        signals.push({
          id: msg.id, threadId: parsed.threadId || null,
          num: null, poolKey: matchedRole.key, unmatched: false,
          company: matchedRole.company,
          role: matchedRole.role || extracted.role || '',
          extractedRole: extracted.role || '',
          currentStatus: matchedRole.status || null,
          signal: signal.type, codes: [],
          subject: subject.substring(0, 120),
          snippet: snippet.substring(0, 200),
          from: from.substring(0, 80),
          date,
          suggestedStatus: null,
          dismissed: closedPool && ['unknown', 'interview'].includes(signal.type),
        });
        continue;
      }
      // Plain confirmation ("Thank you for your interest in StackAdapt!") that
      // didn't bind to a unique role — there are several StackAdapt rows and the
      // subject names none. Recall over precision (user doctrine): if the
      // EMPLOYER is one we've applied to, auto-file it as a company-level
      // confirmation (dismissed → counts in the "N auto-filed" tally) instead of
      // letting it stack in Needs Review. A unique role is NOT required for an
      // ack (2026-06-17). Only confirmations get this — interview/rejection keep
      // their confidence gate.
      if (signal.type === 'received') {
        const ackCompany = extracted.company || guessCompanyFromSender(from, subject, snippet, bodyText);
        const knownCompany = !!ackCompany && (roleIndex?.roles || []).some(r => companiesMatch(r.company, ackCompany));
        if (knownCompany) {
          signals.push({
            id: msg.id, threadId: parsed.threadId || null,
            num: null, unmatched: true,
            company: ackCompany,
            role: extracted.role || '', extractedRole: extracted.role || '',
            currentStatus: null,
            signal: 'received', codes: [],
            subject: subject.substring(0, 120),
            snippet: snippet.substring(0, 200),
            from: from.substring(0, 80),
            date,
            suggestedStatus: null,
            dismissed: true, // company-level confirmation — auto-filed, never review
          });
        }
        continue; // unknown employer ack = drop (keep personal mail out)
      }
      // No index match at all — historically dropped on the floor, which is
      // how a real recruiter invite for an untracked application went unseen
      // (Compass Group, 2026-06-12). Strong signals surface as "unmatched"
      // needs-review cards; weak/ambiguous ones stay dropped to keep
      // personal mail out of the dashboard.
      const strong = signal.type === 'rejected' || (signal.type === 'interview' && signal.confident);
      if (!strong) continue;
      signals.push({
        id: msg.id, threadId: parsed.threadId || null,
        num: null, unmatched: true,
        company: extracted.company || guessCompanyFromSender(from, subject, snippet, bodyText),
        role: extracted.role || '', extractedRole: extracted.role || '',
        currentStatus: null,
        signal: signal.type, codes: [],
        subject: subject.substring(0, 120),
        snippet: snippet.substring(0, 200),
        from: from.substring(0, 80),
        date,
        suggestedStatus: null,
        dismissed: false,
      });
      continue;
    }

    if (signal.type === 'other') continue;

    // Don't re-surface already-closed applications for non-status-changing signals
    const done = ['rejected','discarded','skip','offer'].includes(matched.status);
    if (done && signal.type === 'received') continue;

    const signalObj = {
      id: msg.id,
      threadId: parsed.threadId || null,
      num: matched.num,
      company: matched.company,
      role: matched.role,
      extractedRole: extracted.role || '',
      currentStatus: matched.status,
      signal: signal.type,
      codes: signal.codes || [],
      subject: subject.substring(0, 120),
      snippet: snippet.substring(0, 200),
      from: from.substring(0, 80),
      date,
      // 'received' = auto-ack ("we got your application") — that is NOT a
      // response, so no status suggestion; the row stays Applied. Only a
      // genuine human/interview/rejection signal earns a "Mark as" button.
      // 'unknown' = response, reasoning unknown — the USER classifies it, so
      // no suggestion and never an auto-write.
      suggestedStatus: signal.type === 'interview' ? 'Interview' : signal.type === 'rejected' ? 'Rejected' : 'Responded',
      // Auto-acks ("we received your application") are informational only —
      // filed as dismissed at scan time so they never demand a click. The UI
      // shows them as a passive "N confirmations auto-filed" line instead of
      // action cards. Real signals (interview/rejection) still surface live.
      dismissed: signal.type === 'received',
    };
    if (signal.type === 'received' || signal.type === 'verification' || signal.type === 'unknown') signalObj.suggestedStatus = null;

    // Auto-sort (user decision 2026-06-11, replaces the Mark-as/Dismiss
    // buttons): confident signals write the tracker status directly, once
    // per message. Low-confidence next-step flags stay visible for review
    // without touching the tracker.
    const prior = existingById[msg.id];
    if (prior?.autoApplied) {
      signalObj.autoApplied = prior.autoApplied;
      signalObj.dismissed = true;
    } else if (signal.type === 'rejected' && ['applied', 'evaluated', 'responded', 'interview'].includes(matched.status)) {
      try {
        await updateApplicationStatus(matched.num, 'Rejected');
        signalObj.autoApplied = 'Rejected';
        signalObj.dismissed = true;
      } catch { /* row vanished or malformed — leave the signal visible */ }
    } else if (signal.type === 'interview' && signal.confident && ['applied', 'evaluated', 'responded'].includes(matched.status)) {
      try {
        await updateApplicationStatus(matched.num, 'Interview');
        signalObj.autoApplied = 'Interview';
        signalObj.dismissed = true;
      } catch { /* ditto */ }
    } else if ((signal.type === 'interview' && ['interview', 'offer'].includes(matched.status)) ||
               (signal.type === 'rejected' && ['rejected', 'discarded', 'skip'].includes(matched.status))) {
      // Status already reflects the signal (e.g. interview reminders for a
      // row that's already Interview) — file quietly, nothing to review.
      signalObj.dismissed = true;
    } else if (done && ['unknown', 'interview'].includes(signal.type)) {
      // Chatter on a CLOSED row (reminders, scheduling echoes, stale invites
      // for a chase the user already ended) — file quietly. The user closed
      // the row deliberately; a genuine reopen still lands in the inbox feed
      // history, and re-opening is a tracker-status decision, not auto-sort's.
      signalObj.dismissed = true;
    }
    signals.push(signalObj);
  }

  // Merge with existing cache (keep dismissed state, avoid dups). Previously
  // classified messages weren't re-fetched, so carry their signals forward
  // verbatim; prune anything older than 30 days to bound the cache.
  const newIds = new Set(signals.map(s => s.id));
  const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
  for (const prior of (gmailCache.signals || [])) {
    if (newIds.has(prior.id)) continue;
    const d = parseEmailDate(prior.date);
    if (d && d.getTime() < cutoff) continue;
    signals.push(prior);
  }
  const merged = signals.map(s => ({ ...s, dismissed: s.dismissed || existingById[s.id]?.dismissed || false }));

  // ── Sent-mail awareness ────────────────────────────────────────────────────
  // The cache keeps a SENT INDEX (id/threadId/recipient/date for the last 14
  // days of outgoing mail). Two consumers:
  //  1. thread-level: a reply in a signal's own thread marks it userResponded
  //     + auto-logs the touch to data/follow-ups.md (idempotent);
  //  2. group-level (the Kong fix): replies in OTHER threads or fresh composes
  //     to the recruiter are matched by recipient/domain at grouping time —
  //     one reply counts for the whole application, not just its thread.
  let sentIndex = (gmailCache.sentIndex || []);
  try {
    const sq = encodeURIComponent('in:sent newer_than:14d');
    const sentList = await gmailApiGet(`messages?q=${sq}&maxResults=100`, token);
    if (sentList.status === 200) {
      const sentMsgs = JSON.parse(sentList.body).messages || [];
      const have = new Set(sentIndex.map(e => e.id));
      const liveIds = new Set(sentMsgs.map(m => m.id));
      for (const sm of sentMsgs.filter(m => !have.has(m.id)).slice(0, 60)) {
        const metaRes = await gmailApiGet(`messages/${sm.id}?format=metadata&metadataHeaders=Date&metadataHeaders=To`, token);
        if (metaRes.status !== 200) continue;
        let meta; try { meta = JSON.parse(metaRes.body); } catch { continue; }
        const mh = meta.payload?.headers || [];
        const sentDate = parseEmailDate(mh.find(h => h.name === 'Date')?.value);
        if (!sentDate) continue;
        sentIndex.push({
          id: sm.id, threadId: sm.threadId || meta.threadId || null,
          to: (mh.find(h => h.name === 'To')?.value || '').substring(0, 120),
          date: sentDate.toISOString(),
        });
      }
      // prune sent entries that left the 14d window
      sentIndex = sentIndex.filter(e => liveIds.has(e.id));
    }

    // Thread-level userResponded + touch logging (unchanged semantics).
    const byThread = new Map();
    for (const e of sentIndex) if (e.threadId) {
      const prev = byThread.get(e.threadId);
      if (!prev || e.date > prev.date) byThread.set(e.threadId, e);
    }
    for (const sig of merged) {
      if (sig.userResponded || !sig.threadId) continue;
      if (!['interview', 'unknown', 'rejected'].includes(sig.signal)) continue;
      const sent = byThread.get(sig.threadId);
      if (!sent) continue;
      const inboundDate = parseEmailDate(sig.date);
      if (inboundDate && new Date(sent.date) < inboundDate) continue;
      sig.userResponded = true;
      sig.respondedAt = sent.date;
      sig.userReplyId = sent.id;
      sig.userReplyTo = (sent.to || '').substring(0, 80);
    }
    // Log newly detected replies as real touches (idempotent per sent msg id).
    for (const sig of merged) {
      if (sig.userResponded && !sig.touchLogged && sig.num && ['interview', 'unknown'].includes(sig.signal)) {
        try { await logGmailTouch(sig); sig.touchLogged = true; } catch { /* next scan retries */ }
      }
    }
  } catch { /* sent-scan is best-effort — inbox signals already saved below */ }

  gmailCache = { v: 2, signals: merged, sentIndex, scanned_at: new Date().toISOString() };
  await saveGmailCache();
}

let scanInterval = null;
let fastPollingActive = false;

function startGmailPolling(fast = false) {
  if (!GMAIL_CLIENT_ID || !GMAIL_CLIENT_SECRET) return;
  clearInterval(scanInterval);
  fastPollingActive = fast;
  const interval = fast ? 15 * 1000 : 5 * 60 * 1000;
  scanInterval = setInterval(() => { scanGmailInbox().catch(() => {}); }, interval);
  scanGmailInbox().catch(() => {});
}

function setFastPolling(active) {
  if (fastPollingActive === active) return;
  if (gmailTokens?.refresh_token) startGmailPolling(active);
}

// ── Auto-apply: state + profile loader + Playwright orchestrator ─────────────

let autoApplyState = {
  active: false, mode: 'auto', queue: [], current: null,
  completed: [], startedAt: null, stoppable: true,
};

// Bound the completed array so a long-running session (200+ apps) doesn't
// leak memory unbounded. Mirrors the autopilotState.log cap below. Audit S3.
const COMPLETED_CAP = 200;
function pushCompleted(entry) {
  autoApplyState.completed.push(entry);
  if (autoApplyState.completed.length > COMPLETED_CAP) {
    autoApplyState.completed = autoApplyState.completed.slice(-COMPLETED_CAP);
  }
}

// Wizard PDF generation tracking — read by /api/onboard/pdf-status.
let lastPdfGenStart = 0;
let lastPdfGenError = null;

let autopilotState = {
  running: false, applied: 0, failed: 0, skipped: 0,
  currentCompany: null, currentStep: null, startedAt: null,
  threshold: 3.5,
  log: [],       // { ts, num, company, role, status, error?, url? }
  cycles: 0,
};

const AUTOPILOT_LOG_FILE = path.join(DATA_DIR, 'autopilot-log.json');
// Apps that need manual apply (CAPTCHA, no-form, Ashby, etc.) — persists across restarts
const AUTOPILOT_MANUAL_FILE = path.join(DATA_DIR, 'autopilot-manual.json');

async function loadManualSkips() {
  try {
    const raw = await fs.readFile(AUTOPILOT_MANUAL_FILE, 'utf8');
    const data = JSON.parse(raw);
    return new Set((data.nums || []).map(String));
  } catch { return new Set(); }
}

async function saveManualSkip(num, reason) {
  try {
    let data = { nums: [], reasons: {} };
    try {
      const raw = await fs.readFile(AUTOPILOT_MANUAL_FILE, 'utf8');
      data = JSON.parse(raw);
    } catch {}
    const key = String(num);
    if (!data.nums.includes(key)) data.nums.push(key);
    data.reasons = data.reasons || {};
    data.reasons[key] = reason || 'needs manual apply';
    await fs.writeFile(AUTOPILOT_MANUAL_FILE, JSON.stringify(data, null, 2), 'utf8');
  } catch {}
}

async function saveAutopilotLog() {
  try {
    await fs.writeFile(AUTOPILOT_LOG_FILE, JSON.stringify({
      applied: autopilotState.applied,
      failed: autopilotState.failed,
      skipped: autopilotState.skipped,
      cycles: autopilotState.cycles,
      startedAt: autopilotState.startedAt,
      log: autopilotState.log.slice(-200),
    }, null, 2), 'utf8');
  } catch {}
}

async function loadAutopilotLog() {
  try {
    const raw = await fs.readFile(AUTOPILOT_LOG_FILE, 'utf8');
    const data = JSON.parse(raw);
    autopilotState.log = data.log || [];
  } catch {}
}

async function findChromiumPath() {
  const candidates = [
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    // Windows Chrome
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe') : null,
    path.join('C:', 'Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join('C:', 'Program Files (x86)', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    // Windows Edge
    path.join('C:', 'Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join('C:', 'Program Files', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    // Linux
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
  ].filter(Boolean);
  for (const p of candidates) {
    try { await fs.access(p); return p; } catch {}
  }
  return undefined;
}

async function launchBrowser() {
  const pw = await import('playwright');
  const execPath = await findChromiumPath();
  const isDocker = await fs.access('/.dockerenv').then(() => true).catch(() => false);

  // WATERFALL:
  // 1. Non-headless on Windows/Mac (visible browser, user can solve CAPTCHAs)
  // 2. Headless in Docker (fallback, CAPTCHAs will block)
  const strategies = isDocker
    ? [{ headless: true, name: 'Docker headless' }]
    : [
        { headless: false, name: 'Visible browser (CAPTCHA-ready)' },
        { headless: true, name: 'Headless fallback' },
      ];

  for (const strat of strategies) {
    try {
      console.log(`Autopilot: trying ${strat.name}...`);
      const browser = await pw.chromium.launch({
        headless: strat.headless,
        ...(execPath ? { executablePath: execPath } : {}),
        args: [
          '--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage',
          '--disable-blink-features=AutomationControlled',
          '--window-size=1280,900',
        ],
      });
      console.log(`Autopilot: launched ${strat.name}`);
      return { pw, browser, mode: strat.name };
    } catch (err) {
      console.log(`Autopilot: ${strat.name} failed: ${err.message.substring(0, 80)}`);
    }
  }
  throw new Error('All browser launch strategies failed');
}

async function loadProfile() {
  // All defaults are empty strings — the autopilot's compose* helpers turn
  // empty fields into "skip the question" so we never inject another user's
  // PII into someone else's application.
  const p = {
    full_name: '', email: '', phone: '', location: '', linkedin: '',
    portfolio_url: '', github: '',
    headline: '', exit_story: '', best_achievement: '',
    target_range: '', minimum: '', currency: '',
    visa_status: '',
    legally_authorized_to_work: '',
    require_sponsorship: '',
    work_permit_type: '',
    gender: '', race_ethnicity: '', veteran_status: '', disability_status: '',
    school: '', degree: '', discipline: '',
  };
  try {
    const yml = await fs.readFile(path.join(CONFIG_DIR, 'profile.yml'), 'utf8');
    const get = (key) => { const m = yml.match(new RegExp(`${key}:\\s*"?([^"\\n]+)"?`)); return m ? m[1].trim() : ''; };
    p.full_name = get('full_name');
    p.email = get('email');
    p.phone = get('phone');
    p.location = get('location');
    p.linkedin = get('linkedin');
    p.portfolio_url = get('portfolio_url');
    p.github = get('github');
    p.headline = get('headline');
    p.exit_story = get('exit_story');
    p.best_achievement = get('best_achievement');
    p.target_range = get('target_range');
    p.minimum = get('minimum');
    p.currency = get('currency');
    p.visa_status = get('visa_status');
    // Work authorization (wizard Step 4) — autopilot's primary visa source.
    p.legally_authorized_to_work = get('legally_authorized_to_work');
    p.require_sponsorship        = get('require_sponsorship');
    p.work_permit_type           = get('work_permit_type');
    // EEO self-identification (use real answers, never "prefer not to say" unless blank)
    p.gender            = get('gender');
    p.race_ethnicity    = get('race_ethnicity');
    p.veteran_status    = get('veteran_status');
    p.disability_status = get('disability_status');
    // Education (for application forms that require School / Degree / Discipline)
    p.school     = get('school');
    p.degree     = get('degree');
    p.discipline = get('discipline');
  } catch {}
  return p;
}

// ─── Autopilot answer composition (profile-driven, no hardcoded PII) ─────────
//
// These helpers turn profile.yml into form answers. Each returns null when
// the relevant profile field is empty so the autopilot can skip the field
// rather than fall back to someone else's data. Keep the strings concise and
// neutral — they're appended to whatever the user writes in profile.yml.

function composeSalary(profile) {
  const pkg = currentPkg();
  if (pkg && pkg.salary) return pkg.salary;   // role-specific salary from batch package
  if (!profile.target_range) return null;
  const cur = profile.currency ? ` ${profile.currency}` : '';
  return `My target range is ${profile.target_range}${cur} depending on total compensation package, equity, and role scope. I'm flexible on structure.`;
}

function composeMotivation(profile) {
  // "Why this role / company" — prefer the role-specific "why" from the batch
  // package; otherwise fall back to the user's exit story.
  const pkg = currentPkg();
  if (pkg && pkg.why) return pkg.why;
  return profile.exit_story || null;
}

function composeAchievement(profile) {
  // "Describe an experience / specific example / proudest moment".
  return profile.best_achievement || null;
}

function composeCoverLetter(profile) {
  const pkg = currentPkg();
  if (pkg && pkg.why) return pkg.why;   // role-specific text for "anything else"/cover fields
  const bits = [profile.headline, profile.exit_story, profile.best_achievement].filter(Boolean);
  return bits.length ? bits.join(' ') : null;
}

function composeVisa(profile) {
  // Prefer the wizard's structured work_authorization fields; fall back to a
  // freeform location.visa_status if the user hand-edited profile.yml.
  const auth = (profile.legally_authorized_to_work || '').trim();
  const sponsor = (profile.require_sponsorship || '').trim();
  const permit = (profile.work_permit_type || '').trim();
  if (!auth && !sponsor && !permit) return profile.visa_status || null;
  const parts = [];
  if (auth)    parts.push(`Authorized to work: ${auth}.`);
  if (sponsor) parts.push(`Require sponsorship: ${sponsor}.`);
  if (permit)  parts.push(`Work permit: ${permit}.`);
  return parts.join(' ');
}

function composeProfileSummary(profile) {
  return profile.headline || profile.exit_story || null;
}

function composeAiExperiment(profile) {
  // No dedicated profile field for "last AI experiment"; the closest match is
  // the best achievement. Returns null if the user hasn't written one.
  return profile.best_achievement || null;
}

// ─── Resume path resolver ────────────────────────────────────────────────────
//
// The PDF generator writes to `output/<kebab(full_name)>-cv.pdf`. We try that
// first, then fall back to a generic `output/cv.pdf` so a freshly-cloned repo
// without a profile still has somewhere to look. Never hard-codes a person's
// name.

function resumeCandidatePaths(profile) {
  const out = [];
  if (profile && profile.full_name) {
    const slug = String(profile.full_name).toLowerCase()
      .normalize('NFKD').replace(/[̀-ͯ]/g, '')
      .replace(/[^a-z0-9\s-]/g, '')
      .trim().replace(/\s+/g, '-');
    if (slug) out.push(path.join(ROOT, 'output', `${slug}-cv.pdf`));
  }
  out.push(path.join(ROOT, 'output', 'cv.pdf'));
  return out;
}

// Prefer a role-tailored CV (output/cv-<name>-<num|company>-*.pdf) for the job
// currently being applied to; fall back to the generic resume paths.
async function findTailoredCv(profile, hint) {
  if (!hint || (hint.num == null && !hint.company)) return null;
  if (!profile || !profile.full_name) return null;
  const nameKebab = String(profile.full_name).toLowerCase()
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9\s-]/g, '').trim().replace(/\s+/g, '-');
  if (!nameKebab) return null;
  let files;
  try { files = await fs.readdir(path.join(ROOT, 'output')); } catch { return null; }
  const cands = files.filter(f => f.startsWith(`cv-${nameKebab}-`) && f.toLowerCase().endsWith('.pdf'));
  if (!cands.length) return null;
  // 1) Match by report number (e.g. cv-jane-example-060-... for app #60), padded or raw
  if (hint.num != null) {
    const padded = String(hint.num).padStart(3, '0');
    const byNum = cands.find(f => f.includes(`-${padded}-`) || f.includes(`-${hint.num}-`));
    if (byNum) return path.join(ROOT, 'output', byNum);
  }
  // 2) Match by a company-name token (e.g. "Coconut Software" -> "coconut"),
  //    but ONLY when exactly one candidate matches — otherwise we'd risk
  //    attaching the wrong role's CV for a multi-role company (e.g. 3x BMO).
  if (hint.company) {
    const tokens = String(hint.company).toLowerCase().replace(/[^a-z0-9]+/g, ' ')
      .split(' ').filter(t => t.length >= 3);
    const matches = cands.filter(f => tokens.some(tok => f.toLowerCase().includes(tok)));
    if (matches.length === 1) return path.join(ROOT, 'output', matches[0]);
  }
  return null;
}

async function findResumePdf(profile) {
  // Prefer the current role's package CV (clean recruiter-facing filename,
  // e.g. output/uploads/<num>/Jane Example - Resume.pdf).
  const pkg = currentPkg();
  if (pkg && pkg.cvPath) {
    const abs = path.isAbsolute(pkg.cvPath) ? pkg.cvPath : path.join(ROOT, pkg.cvPath);
    try { await fs.access(abs); return abs; } catch {}
  }
  // Use the role-tailored CV for the job currently being filled, if one exists.
  const hint = (typeof autoApplyState !== 'undefined' && autoApplyState && autoApplyState.current) ? autoApplyState.current : null;
  try {
    const tailored = await findTailoredCv(profile, hint);
    if (tailored) return tailored;
  } catch {}
  for (const p of resumeCandidatePaths(profile)) {
    try { await fs.access(p); return p; } catch {}
  }
  return null;
}

// Per-role application package, written by the batch generator to
// output/autoapply/<num>.json: { salary, why, coverPath } — lets the
// auto-applier use role-specific answers/cover letters instead of generics.
async function loadRolePackage(num) {
  if (num == null) return null;
  try {
    const raw = await fs.readFile(path.join(ROOT, 'output', 'autoapply', `${num}.json`), 'utf8');
    return JSON.parse(raw);
  } catch { return null; }
}
function currentPkg() {
  return (typeof autoApplyState !== 'undefined' && autoApplyState && autoApplyState.current && autoApplyState.current.pkg) || null;
}
// Attach the role's tailored cover-letter PDF to a cover-letter file input, if both exist.
async function attachCoverLetter(page) {
  const pkg = currentPkg();
  if (!pkg || !pkg.coverPath) return;
  const abs = path.isAbsolute(pkg.coverPath) ? pkg.coverPath : path.join(ROOT, pkg.coverPath);
  try { await fs.access(abs); } catch { return; }
  try {
    const inp = page.locator('input[type="file"][id*="cover" i], input[type="file"][name*="cover" i], input[type="file"][aria-label*="cover" i]').first();
    if (await inp.count() > 0) await inp.setInputFiles(abs);
  } catch {}
}

async function runAutoApply() {
  let browser = null;
  try {
    const profile = await loadProfile();
    const launched = await launchBrowser();
    browser = launched.browser;
    const context = await browser.newContext({
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    });

    while (autoApplyState.queue.length > 0) {
      if (!autoApplyState.stoppable) break;
      const item = autoApplyState.queue.shift();
      autoApplyState.current = { ...item, step: 'Opening page' };
      // Load the role's batch package (salary / why / cover-letter path) so the
      // form-fillers use role-specific answers, not generic profile defaults.
      autoApplyState.current.pkg = await loadRolePackage(item.num);

      try {
        const page = await context.newPage();
        await page.goto(item.url, { waitUntil: 'domcontentloaded', timeout: 30000 });
        autoApplyState.current.step = 'Detecting form fields';

        // Detect platform from the URL's HOSTNAME (never substring-match)
        const ats = detectAts(item.url);
        let filled = false;

        if (ats === 'greenhouse') {
          filled = await fillGreenhouseForm(page, profile);
        } else if (ats === 'lever') {
          filled = await fillLeverForm(page, profile);
        } else if (ats === 'ashby') {
          filled = await fillAshbyForm(page, profile);
        } else if (ats === 'workable') {
          filled = await fillWorkableForm(page, profile);
        } else if (ats === 'recruitee') {
          filled = await fillRecruiteeForm(page, profile);
        } else if (ats === 'smartrecruiters') {
          filled = await fillSmartRecruitersForm(page, profile);
        } else {
          filled = await fillGenericForm(page, profile);
        }

        // Check if verification code is needed (require BOTH a code input field AND explicit "sent code" language)
        autoApplyState.current.step = filled ? 'Checking for verification' : 'No form fields found';
        const pageText = await page.textContent('body').catch(() => '');
        const codeInputExists = await page.locator('input[name*="code"], input[name*="otp"], input[name*="token"], input[placeholder*="code" i], input[placeholder*="otp" i], input[maxlength="6"], input[maxlength="4"]').count();
        const sentCodeText = /we sent|sent a code|enter the code|check your email.*code|code was sent|verify your email.*code|enter.*verification code/i.test(pageText);
        if (codeInputExists > 0 && sentCodeText) {
          autoApplyState.current.step = 'Waiting for verification code...';
          const code = await waitForVerificationCode(item.company, 180000);
          if (code) {
            autoApplyState.current.step = 'Entering verification code: ' + code;
            const codeInput = page.locator('input[type="text"], input[type="number"], input[name*="code"], input[name*="otp"], input[placeholder*="code"]').first();
            await codeInput.fill(code, { timeout: 5000 }).catch(() => {});
          }
        }

        // Submit + confirmation gate (consistent with the CLI auto-apply.mjs):
        // flip the tracker to "Applied" ONLY when a confirmation is detected;
        // otherwise mark "Submitted?" so a captcha-blocked or unverified attempt
        // is never falsely counted as Applied.
        let confirmed = false;
        let attempted = false;
        autoApplyState.skipCurrent = false;   // reset per role
        if (filled) {
          // Tight confirmation test (a loose regex once matched job-description
          // text and false-flagged Applied). A still-visible Submit button means
          // we're still on the form, so it is NOT confirmed regardless of text.
          const CONFIRM_RE = /thank you|thanks for applying|application (received|submitted|complete|has been (received|submitted))|successfully submitted|we['’ ]?ve received your/i;
          const startUrl = page.url();
          const isConfirmed = async () => {
            const body = await page.textContent('body').catch(() => '');
            const urlNow = page.url();
            const textOk = CONFIRM_RE.test(body);
            const urlOk = urlNow !== startUrl && /thank|confirm|success|submitted|complete|received/i.test(urlNow);
            const stillOnForm = await page.locator('button[type="submit"]:visible, input[type="submit"]:visible').count().catch(() => 0);
            return (textOk || urlOk) && stillOnForm === 0;
          };

          if (autoApplyState.mode === 'auto') {
            // Auto-submit, then watch briefly for confirmation.
            autoApplyState.current.step = 'Submitting application';
            const submitBtn = page.locator('button[type="submit"], input[type="submit"], button:has-text("Submit"), button:has-text("Apply"), button:has-text("Send")').first();
            await submitBtn.scrollIntoViewIfNeeded().catch(() => {});
            await submitBtn.click({ timeout: 5000 }).catch(() => {});
            attempted = true;
            for (let a = 0; a < 4 && !confirmed && autoApplyState.stoppable; a++) {
              await page.waitForTimeout(a === 0 ? 4000 : 7000);
              if (await isConfirmed()) { confirmed = true; break; }
            }
          } else {
            // ASSISTED (human-in-the-loop): the form is filled. Wait patiently for
            // the user to review, solve any CAPTCHA, and click Submit themselves.
            // Advance the instant a real confirmation appears. The user can POST
            // /api/auto-apply/skip to pass on this role, or /stop to halt.
            autoApplyState.current.step = '✋ ' + item.company + ': review the filled form, solve the CAPTCHA, click Submit — I will detect the confirmation and open the next role (or POST /api/auto-apply/skip to pass)';
            const maxMs = 15 * 60 * 1000;   // patient: up to 15 min per role
            const start = Date.now();
            while (Date.now() - start < maxMs && autoApplyState.stoppable && !autoApplyState.skipCurrent) {
              await page.waitForTimeout(3000);
              if (await isConfirmed()) { confirmed = true; attempted = true; break; }
            }
          }
        }

        // Screenshot for the audit trail.
        try {
          const shotDir = path.join(ROOT, 'output', 'autoapply', 'screenshots');
          await fs.mkdir(shotDir, { recursive: true });
          await page.screenshot({ path: path.join(shotDir, `${item.num}-${confirmed ? 'confirmed' : 'unconfirmed'}-dash-${new Date().toISOString().slice(0,10)}.png`), fullPage: true }).catch(() => {});
        } catch {}

        if (confirmed) {
          await updateApplicationStatus(item.num, 'Applied').catch(() => {});
          pushCompleted({ num: item.num, company: item.company, status: 'success' });
        } else if (autoApplyState.skipCurrent) {
          // User passed on this role — leave it Evaluated, move to the next.
          pushCompleted({ num: item.num, company: item.company, status: 'skipped (left Evaluated)' });
        } else if (!filled) {
          // Form couldn't be reached/filled (e.g. generic/JS careers page) — leave
          // Evaluated for manual apply, do NOT mark Submitted?.
          pushCompleted({ num: item.num, company: item.company, status: 'form not reachable — apply manually' });
        } else {
          // Filled + submit attempted but no confirmation — never falsely Applied.
          await updateApplicationStatus(item.num, 'Submitted?').catch(() => {});
          pushCompleted({ num: item.num, company: item.company, status: attempted ? 'unconfirmed (verify manually)' : 'not submitted (timed out)' });
        }
        await page.close();
      } catch (err) {
        pushCompleted({ num: item.num, company: item.company, status: 'failed', error: err.message.substring(0, 100) });
      }
    }
  } catch (err) {
    // Playwright not available or launch failed
    for (const item of autoApplyState.queue) {
      pushCompleted({ num: item.num, company: item.company, status: 'failed', error: 'Browser error: ' + err.message.substring(0, 80) });
    }
    autoApplyState.queue = [];
  } finally {
    if (browser) await browser.close().catch(() => {});
    autoApplyState.active = false;
    autoApplyState.current = null;
    setFastPolling(false);
  }
}

async function waitForVerificationCode(company, timeoutMs) {
  const start = Date.now();
  const companyLower = company.toLowerCase();
  while (Date.now() - start < timeoutMs) {
    const now = Date.now();
    verificationCodes = verificationCodes.filter(v => v.expiresAt > now);
    const match = verificationCodes.find(v =>
      v.company.toLowerCase().includes(companyLower) && v.type === 'numeric'
    );
    if (match) return match.value;
    await new Promise(r => setTimeout(r, 10000));
    await scanGmailInbox().catch(() => {});
  }
  return null;
}

// ── Autopilot loop ──

async function runAutopilot() {
  if (autopilotState.running) return;
  autopilotState.running = true;
  autopilotState.applied = 0;
  autopilotState.failed = 0;
  autopilotState.skipped = 0;
  autopilotState.cycles = 0;
  autopilotState.log = [];
  autopilotState.startedAt = new Date().toISOString();
  setFastPolling(true);
  await loadAutopilotLog();

  const addLog = (num, company, role, status, error, url) => {
    autopilotState.log.push({ ts: new Date().toISOString(), num, company, role, status, error: error || null, url: url || null });
    if (autopilotState.log.length > 200) autopilotState.log = autopilotState.log.slice(-200);
    saveAutopilotLog().catch(() => {});
  };

  // Track apps that need manual apply — persists across restarts via file
  const manualSkips = await loadManualSkips();
  // Track apps skipped this session (in-memory) — includes manual skips loaded from file
  const sessionSkipped = new Set([...manualSkips]);

  // Outer loop: auto-restart browser on crash
  while (autopilotState.running) {
    let browser = null;
    try {
      const profile = await loadProfile();
      autopilotState.currentStep = 'Launching browser...';
      const launched = await launchBrowser();
      browser = launched.browser;
      autopilotState.currentStep = launched.mode;
      const context = await browser.newContext({
        userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
        viewport: { width: 1280, height: 900 },
      });
      // Hide automation flags
      await context.addInitScript(() => {
        Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
      });

      // Inner loop: process eligible roles
      while (autopilotState.running) {
        const data = await loadData();
        const eligible = data.applications.filter(a =>
          a.status === 'evaluated' &&
          parseFloat(a.score) >= autopilotState.threshold &&
          !sessionSkipped.has(String(a.num))
        );

        if (!eligible.length) {
          autopilotState.currentCompany = null;
          autopilotState.currentStep = 'Idle — waiting for new evaluated roles...';
          for (let i = 0; i < 12 && autopilotState.running; i++) {
            await new Promise(r => setTimeout(r, 5000));
          }
          continue;
        }

        autopilotState.cycles++;
        for (const app of eligible) {
          if (!autopilotState.running) break;

          // Get URL from report — use reportLink field (e.g. "reports/097-anthropic-....md")
          let url = null;
          if (app.reportLink) {
            const reportPath = path.join(ROOT, app.reportLink);
            try {
              const content = await fs.readFile(reportPath, 'utf8');
              const m = content.match(/\*\*URL[^:*]*:\*\*\s*(https?:\/\/[^\s|]+)/);
              url = m ? m[1].trim() : null;
            } catch {}
          }
          // Fallback: search by num with zero-padding
          if (!url) {
            const files = await fs.readdir(REPORTS_DIR).catch(() => []);
            const reportFile = files.find(f => f.startsWith(String(app.num).padStart(3, '0') + '-') || f.startsWith(app.num + '-'));
            if (reportFile) {
              const content = await fs.readFile(path.join(REPORTS_DIR, reportFile), 'utf8');
              const m = content.match(/\*\*URL[^:*]*:\*\*\s*(https?:\/\/[^\s|]+)/);
              url = m ? m[1].trim() : null;
            }
          }
          if (!url) {
            autopilotState.skipped++;
            addLog(app.num, app.company, app.role, 'skipped', 'No URL in report');
            continue;
          }

          autopilotState.currentCompany = app.company;
          autopilotState.currentStep = 'Opening ' + app.company;

          let page = null;
          try {
            page = await context.newPage();
            await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });

            // Step 1: Click the "Apply" button on the job listing to reach the form
            autopilotState.currentStep = 'Looking for Apply button at ' + app.company;
            const applyClicked = await clickApplyButton(page);
            if (applyClicked) {
              await page.waitForTimeout(2000);
              autopilotState.currentStep = 'Apply form opened at ' + app.company;
            }

            // Step 2: Fill the form
            autopilotState.currentStep = 'Filling form at ' + app.company;
            const ats = detectAts(url);
            let filled = false;
            if (ats === 'greenhouse') {
              filled = await fillGreenhouseForm(page, profile);
            } else if (ats === 'lever') {
              filled = await fillLeverForm(page, profile);
            } else if (ats === 'ashby') {
              filled = await fillAshbyForm(page, profile);
            } else if (ats === 'workable') {
              filled = await fillWorkableForm(page, profile);
            } else if (ats === 'recruitee') {
              filled = await fillRecruiteeForm(page, profile);
            } else if (ats === 'smartrecruiters') {
              filled = await fillSmartRecruitersForm(page, profile);
            } else {
              filled = await fillGenericForm(page, profile);
            }

            // Step 3: Check for verification code (require code input field + explicit "sent code" text)
            const pageText = await page.textContent('body').catch(() => '');
            const codeInputExistsAP = await page.locator('input[name*="code"], input[name*="otp"], input[name*="token"], input[placeholder*="code" i], input[placeholder*="otp" i], input[maxlength="6"], input[maxlength="4"]').count();
            const sentCodeTextAP = /we sent|sent a code|enter the code|check your email.*code|code was sent|verify your email.*code|enter.*verification code/i.test(pageText);
            if (codeInputExistsAP > 0 && sentCodeTextAP) {
              autopilotState.currentStep = 'Waiting for code (' + app.company + ')';
              const code = await waitForVerificationCode(app.company, 120000);
              if (code) {
                autopilotState.currentStep = 'Entering code: ' + code;
                const codeInput = page.locator('input[type="text"], input[type="number"], input[name*="code"], input[name*="otp"], input[placeholder*="code"]').first();
                await codeInput.fill(code, { timeout: 5000 }).catch(() => {});
              }
            }

            // Step 4: SUPERVISOR — verify every field before submitting
            if (filled) {
              autopilotState.currentStep = 'Validating form at ' + app.company;
              const validation = await validateFormBeforeSubmit(page, profile);
              if (!validation.ok) {
                // Fields are wrong — try to fix them
                autopilotState.currentStep = 'Fixing ' + validation.issues.length + ' field(s) at ' + app.company;
                for (const issue of validation.issues) {
                  try {
                    if (issue.fix) {
                      await page.locator('#' + issue.id).click().catch(() => {});
                      await page.locator('#' + issue.id).fill('').catch(() => {});
                      await page.locator('#' + issue.id).type(issue.fix, { delay: 10 }).catch(() => {});
                    }
                  } catch {}
                }
                // Re-validate after fixes
                const recheck = await validateFormBeforeSubmit(page, profile);
                if (!recheck.ok) {
                  autopilotState.failed++;
                  sessionSkipped.add(String(app.num)); // don't retry failed apps this session
                  addLog(app.num, app.company, app.role, 'failed', 'Validation failed: ' + recheck.issues.map(i => i.field + '=' + i.value?.substring(0, 20)).join(', '), url);
                  await page.close().catch(() => {});
                  continue;
                }
              }

              autopilotState.currentStep = 'Submitting at ' + app.company;

              // Click submit
              const submitBtn = page.locator('button[type="submit"], input[type="submit"]').first();
              await submitBtn.scrollIntoViewIfNeeded().catch(() => {});
              await submitBtn.click({ timeout: 5000 }).catch(async () => {
                const altBtn = page.locator('button:has-text("Submit Application"), button:has-text("Submit"), button:has-text("Send Application")').first();
                await altBtn.click({ timeout: 3000 }).catch(() => {});
              });

              // WATERFALL: Check result → detect CAPTCHA → wait for user → verify
              let submitted = false;
              for (let attempt = 0; attempt < 3 && !submitted; attempt++) {
                await page.waitForTimeout(attempt === 0 ? 5000 : 10000);
                const currentUrl = page.url();
                const bodyText = await page.textContent('body').catch(() => '');

                // Success: thank-you / received text AND no Submit button still
                // on the page. Tight regex + submit-button guard so job-description
                // text never false-flags a confirmation.
                const CONFIRM_RE_AP = /thank you|thanks for applying|application (received|submitted|complete|has been (received|submitted))|successfully submitted|we['’ ]?ve received your/i;
                const stillOnFormAP = await page.locator('button[type="submit"]:visible, input[type="submit"]:visible').count().catch(() => 0);
                if (CONFIRM_RE_AP.test(bodyText) && stillOnFormAP === 0) {
                  submitted = true;
                  await updateApplicationStatus(app.num, 'Applied').catch(() => {});
                  autopilotState.applied++;
                  addLog(app.num, app.company, app.role, 'applied', 'Confirmed submitted', url);
                  break;
                }

                // Check for CAPTCHA or validation errors
                const hasCaptcha = await page.locator('iframe[src*="recaptcha"], iframe[src*="captcha"], .g-recaptcha').count().catch(() => 0);
                const hasErrors = await page.locator('[class*="error"]:visible').count().catch(() => 0);

                if (hasCaptcha > 0) {
                  if (attempt < 2) {
                    // CAPTCHA detected — wait for user to solve it in the visible browser
                    autopilotState.currentStep = 'CAPTCHA at ' + app.company + ' — solve it in the browser window';
                    // Wait up to 90s for user to solve CAPTCHA
                    for (let w = 0; w < 18 && autopilotState.running; w++) {
                      await page.waitForTimeout(5000);
                      const stillCaptcha = await page.locator('iframe[src*="recaptcha"]:visible').count().catch(() => 0);
                      const nowThankYou = /thank you|application.*received|successfully/i.test(await page.textContent('body').catch(() => ''));
                      if (nowThankYou || stillCaptcha === 0) break;
                    }
                    // Check if user solved it and form submitted
                    continue;
                  } else {
                    // CAPTCHA still unsolved on final attempt — needs manual apply
                    autopilotState.failed++;
                    sessionSkipped.add(String(app.num)); // don't retry failed apps this session
                    saveManualSkip(app.num, 'CAPTCHA required').catch(() => {}); // persist across restarts
                    addLog(app.num, app.company, app.role, 'failed', 'CAPTCHA required — needs manual apply', url);
                    submitted = true;
                    break;
                  }
                }

                if (hasErrors > 0) {
                  const errTexts = await page.locator('[class*="error"]:visible').allTextContents().catch(() => []);
                  const resumeMissing = errTexts.some(e => /resume|cv.*required/i.test(e));
                  const termsMissing = errTexts.some(e => /terms|privacy|accept|consent/i.test(e));
                  if (resumeMissing) {
                    // Re-upload resume and retry submit
                    autopilotState.currentStep = 'Re-uploading resume at ' + app.company;
                    try {
                      const cvMd = path.join(ROOT, 'cv.md');
                      let rp = await findResumePdf(profile);
                      if (!rp) { try { await fs.access(cvMd); rp = cvMd; } catch {} }
                      if (rp) await page.locator('#resume, input[type="file"]').first().setInputFiles(rp);
                    } catch {}
                    await page.waitForTimeout(1000);
                    await submitBtn.click({ timeout: 3000 }).catch(() => {});
                    continue;
                  }
                  if (termsMissing && attempt < 2) {
                    // Terms not accepted — force-check ALL unchecked checkboxes via JS and retry
                    autopilotState.currentStep = 'Accepting terms at ' + app.company;
                    await page.evaluate(() => {
                      document.querySelectorAll('input[type="checkbox"]:not(:checked)').forEach(cb => {
                        cb.checked = true;
                        cb.dispatchEvent(new Event('change', { bubbles: true }));
                        cb.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
                        const lbl = document.querySelector(`label[for="${cb.id}"]`) || cb.closest('label');
                        if (lbl) lbl.click();
                      });
                      document.querySelectorAll('[role="checkbox"]:not([aria-checked="true"])').forEach(el => {
                        el.setAttribute('aria-checked', 'true');
                        el.click();
                      });
                    }).catch(() => {});
                    await page.waitForTimeout(800);
                    await submitBtn.click({ timeout: 3000 }).catch(() => {});
                    continue;
                  }
                  // Other validation errors — log and move on
                  autopilotState.failed++;
                  sessionSkipped.add(String(app.num)); // don't retry failed apps this session
                  addLog(app.num, app.company, app.role, 'failed', 'Validation: ' + errTexts.join('; ').substring(0, 100), url);
                  submitted = true; // exit loop
                  break;
                }

                // No CAPTCHA, no errors, no thank-you — unconfirmed. Do NOT call
                // it Applied; mark "Submitted?" so it's flagged for manual verify
                // (consistent with the CLI confirmation gate).
                if (attempt === 2) {
                  await updateApplicationStatus(app.num, 'Submitted?').catch(() => {});
                  autopilotState.skipped++;
                  addLog(app.num, app.company, app.role, 'submitted?', 'Unconfirmed — verify manually (check email)', url);
                  submitted = true;
                }
              }
            } else {
              autopilotState.skipped++;
              sessionSkipped.add(String(app.num));
              saveManualSkip(app.num, 'No fillable form found').catch(() => {}); // persist across restarts
              addLog(app.num, app.company, app.role, 'skipped', 'No fillable form found — needs manual apply', url);
            }
          } catch (err) {
            autopilotState.failed++;
            sessionSkipped.add(String(app.num)); // don't retry failed apps this session
            addLog(app.num, app.company, app.role, 'failed', err.message?.substring(0, 120), url);
          } finally {
            if (page) await page.close().catch(() => {});
          }

          // Pause between applications
          if (autopilotState.running) {
            await new Promise(r => setTimeout(r, 3000));
          }
        }

        // Cycle done, wait before next scan
        if (autopilotState.running) {
          autopilotState.currentCompany = null;
          autopilotState.currentStep = 'Cycle ' + autopilotState.cycles + ' done. Next scan in 2 min...';
          for (let i = 0; i < 24 && autopilotState.running; i++) {
            await new Promise(r => setTimeout(r, 5000));
          }
        }
      }
    } catch (err) {
      console.error('Autopilot browser crash:', err.message);
      addLog('-', '-', '-', 'crash', 'Browser crashed: ' + err.message?.substring(0, 100));
      // Auto-restart: close browser, wait 10s, loop will relaunch
      autopilotState.currentStep = 'Browser crashed — restarting in 10s...';
    } finally {
      if (browser) await browser.close().catch(() => {});
    }

    // If still running after crash, wait then auto-restart
    if (autopilotState.running) {
      await new Promise(r => setTimeout(r, 10000));
    }
  }

  // Cleanup when stopped
  autopilotState.running = false;
  autopilotState.currentCompany = null;
  autopilotState.currentStep = null;
  setFastPolling(false);
  await saveAutopilotLog();
}

// ── Click Apply button (navigate from listing to form) ──

async function clickApplyButton(page) {
  // Try platform-specific Apply buttons, then generic patterns
  const selectors = [
    // Greenhouse
    'a#apply_button', 'a.postings-btn', 'a[href*="/application"]',
    'button#apply_button', '.application--header a',
    // Lever
    'a.postings-btn-wrapper', 'a[href*="/apply"]', '.posting-btn-submit',
    // Ashby
    'a[data-testid="apply-button"]', 'button[data-testid="apply-button"]',
    // Generic patterns
    'a:has-text("Apply for this job")', 'a:has-text("Apply Now")',
    'a:has-text("Apply now")', 'a:has-text("Apply")',
    'button:has-text("Apply for this job")', 'button:has-text("Apply Now")',
    'button:has-text("Apply now")', 'button:has-text("Apply")',
    'a:has-text("I\'m interested")', 'button:has-text("I\'m interested")',
    // Workday
    'a[data-automation-id="jobPostingApplyButton"]',
  ];

  for (const sel of selectors) {
    try {
      const btn = page.locator(sel).first();
      if (await btn.isVisible({ timeout: 1000 })) {
        await btn.click();
        await page.waitForTimeout(1500);
        return true;
      }
    } catch {}
  }
  return false;
}

// ── Form validation supervisor ──

async function validateFormBeforeSubmit(page, profile) {
  const issues = [];
  const firstName = profile.full_name.split(' ')[0] || '';
  const lastName = profile.full_name.split(' ').slice(1).join(' ') || '';

  // Read back all visible field values
  const fields = await page.evaluate(() => {
    return Array.from(document.querySelectorAll('input, textarea')).filter(el => el.offsetParent !== null && el.id).map(el => {
      const label = document.querySelector('label[for="' + el.id + '"]')?.textContent?.trim()?.substring(0, 80) ||
                    el.closest('label')?.textContent?.trim()?.substring(0, 80) || el.id;
      return { id: el.id, label: label.toLowerCase(), value: el.value || '', type: el.type };
    });
  });

  // Rule 1: First Name must be exactly the first name, not a paragraph
  const fnField = fields.find(f => f.id === 'first_name' || f.label.includes('first name'));
  if (fnField) {
    if (!fnField.value || fnField.value.length > 30 || fnField.value.includes('years') || fnField.value.includes('enterprise') || fnField.value !== firstName) {
      issues.push({ id: fnField.id, field: 'First Name', value: fnField.value, fix: firstName });
    }
  }

  // Rule 2: Last Name must be exactly the last name
  const lnField = fields.find(f => f.id === 'last_name' || f.label.includes('last name'));
  if (lnField) {
    if (!lnField.value || lnField.value.length > 30 || lnField.value.includes('years') || lnField.value !== lastName) {
      issues.push({ id: lnField.id, field: 'Last Name', value: lnField.value, fix: lastName });
    }
  }

  // Rule 3: Email must be a valid email, not a paragraph
  const emField = fields.find(f => f.id === 'email' || f.label.includes('email'));
  if (emField) {
    if (!emField.value || !emField.value.includes('@') || emField.value.length > 60) {
      issues.push({ id: emField.id, field: 'Email', value: emField.value, fix: profile.email });
    }
  }

  // Rule 4: Phone should look like a phone number
  const phField = fields.find(f => f.id === 'phone' || f.label.includes('phone'));
  if (phField && phField.value) {
    if (phField.value.length > 20 || !/\d{7,}/.test(phField.value.replace(/\D/g, ''))) {
      issues.push({ id: phField.id, field: 'Phone', value: phField.value, fix: profile.phone });
    }
  }

  // Rule 5: No field should contain "I bring" or "enterprise IT transformation" (catch-all leak)
  const leakPatterns = /I bring \d+|enterprise IT transformation|manager-hours|annual savings|ecosystem architecture/i;
  for (const f of fields) {
    if (['first_name', 'last_name', 'email', 'phone', 'country'].includes(f.id) && leakPatterns.test(f.value)) {
      const fix = f.id === 'first_name' ? firstName : f.id === 'last_name' ? lastName : f.id === 'email' ? profile.email : f.id === 'phone' ? profile.phone : profile.location;
      issues.push({ id: f.id, field: f.id, value: f.value.substring(0, 30), fix });
    }
  }

  // Rule 6: Resume should be attached
  const resumeField = fields.find(f => f.id === 'resume' || f.label.includes('resume') || f.label.includes('cv'));
  if (resumeField && resumeField.type === 'file') {
    const fileCount = await page.evaluate(id => document.getElementById(id)?.files?.length || 0, resumeField.id).catch(() => 0);
    if (fileCount === 0) {
      issues.push({ id: resumeField.id, field: 'Resume', value: 'no file', fix: null }); // will trigger re-upload in waterfall
    }
  }

  return { ok: issues.length === 0, issues };
}

// ── Form fillers (resolver-driven — shared with the CLI via autoapply-core.mjs) ──
//
// All four ATS fillers now delegate to fillFormViaResolver, which uses the SAME
// answer-resolution logic as auto-apply.mjs (autoapply-core.mjs). This keeps the
// dashboard autopilot and the CLI exactly consistent: identity, EEO, education,
// work-auth, per-role package answers, the global Q&A bank, and the role-pitch
// fallback all behave identically. Browser mechanics (React-select clicking,
// uploads) live here.

function buildResolver() {
  return createResolver({
    projectDir: ROOT,
    profileFile: path.join(CONFIG_DIR, 'profile.yml'),
    autoapplyDir: path.join(ROOT, 'output', 'autoapply'),
  });
}

async function fillFormViaResolver(page, profile, pkgArg) {
  let RES;
  try { RES = buildResolver(); }
  catch (e) { console.log('[autopilot] resolver init failed:', e.message); return false; }

  const pkg = pkgArg || currentPkg() || {};
  let filled = false;

  // Let React render custom questions (dropdowns re-render the form).
  await page.waitForTimeout(1500);
  try { await page.waitForLoadState('networkidle', { timeout: 5000 }); } catch {}

  // Ensure we're on the application FORM, not the job listing. Some callers
  // (runAutoApply) navigate straight to the job URL without clicking Apply, so
  // the page would otherwise have no real fields to fill. Idempotent: only acts
  // when no form is present yet.
  const formPresent = async () => (await page.locator('form, [role="form"], input[type="file"], input#first_name, input[name*="first" i]').count().catch(() => 0)) > 0;
  if (!(await formPresent())) {
    const u = page.url();
    if (/greenhouse\.io/i.test(u) && !/\/apply(\b|$)/.test(u)) {
      await page.goto(u.replace(/\/$/, '') + '/apply', { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
      await page.waitForTimeout(1500);
    } else if (/ashbyhq\.com/i.test(u) && !/\/application$/.test(u)) {
      await page.goto(u.replace(/\/$/, '') + '/application', { waitUntil: 'networkidle', timeout: 30000 }).catch(() => {});
      await page.waitForTimeout(1500);
    } else if (/workable\.com/i.test(u) && !/\/apply\/?$/.test(u)) {
      await page.goto(u.replace(/\/$/, '') + '/apply/', { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
      await page.waitForTimeout(1500);
    }
    // Recruitee (.../o/<role>) and SmartRecruiters (jobs.smartrecruiters.com/...) expose
    // the form behind an Apply / "I'm interested" button → handled by clickApplyButton below.
    if (!(await formPresent())) {   // still no form → click an Apply button
      await clickApplyButton(page).catch(() => {});
      await page.waitForTimeout(2000);
    }
    try { await page.waitForLoadState('networkidle', { timeout: 4000 }); } catch {}
  }

  let fields;
  try { fields = await page.evaluate(extractFieldsInPage); } catch { fields = []; }
  if (!fields || !fields.length) return false;

  // SAME resolution as the CLI: identity → profile post-processor → package
  // answers → Q&A bank → role-pitch fallback.
  let answers = RES.resolveAnswers(fields, pkg);
  answers = RES.mergeIdentity(answers, fields);
  RES.applyProfileAnswers(answers, fields);

  // Kimi smart-fill OVERLAY (when KIMI_API_KEY is set): the LLM reasons over every
  // field (label + options + facts) and its value WINS over the deterministic one
  // where it returns something concrete; deterministic stays the fallback. This is
  // what lets the dashboard match quirky dropdowns the rule-matcher missed.
  try {
    const kimiMap = await kimiFillFields(fields, RES, pkg);
    let used = 0;
    for (const f of fields) {
      const k = kimiMap[f.id];
      if (k === undefined || k === '' || RES.isDecline(k)) continue;
      let v = k;
      const lim = (f.label || '').match(/(\d{2,4})\s*characters?/i);   // hard-enforce stated char limits
      if (lim && typeof v === 'string' && v.length > +lim[1]) v = v.slice(0, +lim[1]).trim();
      answers[f.id] = v; used++;
    }
    if (used) console.log(`[kimi-fill] applied ${used}/${fields.length} field answers from Kimi`);
  } catch (e) { console.log('[kimi-fill] overlay skipped:', e.message); }

  // React-select / native-select handler, matched to a field by its label text.
  const selectByLabel = async (label, value) => {
    if (!label) return false;
    const labelLower = String(label).toLowerCase().slice(0, 60);
    const short = value.length > 12 ? (/^yes/i.test(value) ? 'Yes' : /^no/i.test(value) ? 'No' : value.slice(0, 40)) : value;
    const selects = page.locator('.select__control, [class*="Select-control"], [class*="select-control"], [role="combobox"], [aria-haspopup="listbox"]');
    const count = await selects.count().catch(() => 0);
    for (let i = 0; i < count; i++) {
      const parentLabel = await selects.nth(i).evaluate(el => {
        let node = el;
        for (let t = 0; t < 8; t++) { node = node.parentElement; if (!node) break; const l = node.querySelector('label'); if (l) return (l.textContent || '').trim().slice(0, 150); }
        const p = el.closest('[class*="field"],[class*="question"],[class*="form-group"],[class*="row"]');
        return (p && p.querySelector('label') ? p.querySelector('label').textContent : '').trim().slice(0, 150);
      }).catch(() => '');
      if (parentLabel && (parentLabel.toLowerCase().includes(labelLower) || labelLower.includes(parentLabel.toLowerCase().slice(0, 40)))) {
        try {
          await selects.nth(i).click(); await page.waitForTimeout(350);
          await page.keyboard.type(short, { delay: 25 }); await page.waitForTimeout(450);
          const opt = page.locator('[class*="option"]:not([class*="disabled"]):not([class*="no-option"]), [role="option"]').filter({ visible: true });
          const oc = await opt.count().catch(() => 0);
          let clicked = false;
          for (let j = 0; j < Math.min(oc, 15); j++) {
            const ot = await opt.nth(j).textContent().catch(() => '');
            if (ot && ot.toLowerCase().includes(short.toLowerCase())) { await opt.nth(j).click().catch(() => {}); clicked = true; break; }
          }
          if (!clicked && oc > 0) { await opt.nth(0).click().catch(() => {}); clicked = true; }
          if (!clicked) await page.keyboard.press('Enter');
          await page.waitForTimeout(300); filled = true; return true;
        } catch {}
      }
    }
    const nat = page.locator('select');
    const nc = await nat.count().catch(() => 0);
    for (let i = 0; i < nc; i++) {
      const info = await nat.nth(i).evaluate(el => {
        const id = el.id; const le = id ? document.querySelector('label[for="' + id + '"]') : null;
        const fl = (le ? le.textContent : (el.closest('[class*="field"],[class*="question"],[class*="form-group"]') && el.closest('[class*="field"],[class*="question"],[class*="form-group"]').querySelector('label') ? el.closest('[class*="field"],[class*="question"],[class*="form-group"]').querySelector('label').textContent : '')) || '';
        return { label: fl.trim().slice(0, 150), opts: Array.from(el.options).map(o => o.text.trim()).filter(Boolean) };
      }).catch(() => ({ label: '', opts: [] }));
      if (info.label && info.label.toLowerCase().includes(labelLower)) {
        try {
          const sel = nat.nth(i);
          const m = info.opts.find(o => o.toLowerCase().includes(short.toLowerCase()));
          if (m) await sel.selectOption({ label: m });
          else await sel.selectOption({ label: value }).catch(() => {});
          await page.waitForTimeout(200); filled = true; return true;
        } catch {}
      }
    }
    return false;
  };

  const fillText = async (f, value) => {
    for (const s of [f.id ? '[id="' + f.id + '"]' : null, f.name ? '[name="' + f.name + '"]' : null].filter(Boolean)) {
      try {
        const el = page.locator(s).first();
        if (await el.count() > 0 && await el.isVisible({ timeout: 1000 }).catch(() => false)) { await el.fill(String(value)); filled = true; return true; }
      } catch {}
    }
    return false;
  };

  // selectByLabel matches a control by its LABEL, so duplicate-rendered fields
  // (Greenhouse renders some twice) would make it act on the SAME control twice
  // (e.g. typing "Canada" → "Canada Canada"). Dedupe: run the label-matched path
  // at most once per distinct question label.
  // SAFE-ONLY filling. Every action targets ONE element by its unique id/name and
  // SETS the value (never appends, never types into comboboxes). This eliminates
  // the doubled values ("CanadaCanada", "77") and the React "freak-out/blank" that
  // the old click+keyboard.type combobox path caused. React-select comboboxes
  // (Greenhouse Country/EEO) are intentionally left for the user to click — the
  // user reviews every form anyway, so reliability beats over-filling.
  for (const f of fields) {
    const value = answers[f.id] !== undefined ? answers[f.id] : answers[f.name];
    if (value == null || value === '') continue;
    if (f.type === 'file') continue; // uploads handled below
    const byId = f.id ? '[id="' + f.id + '"]' : (f.name ? '[name="' + f.name + '"]' : null);
    if (!byId) continue;

    try {
      if (f.type === 'checkbox') {
        if (value === 'CHECK') {
          const el = page.locator(byId).first();
          if (await el.count() > 0 && !(await el.isChecked().catch(() => false))) { await el.check({ timeout: 2000 }).catch(() => {}); filled = true; }
        }
      } else if (f.type === 'radio') {
        const r = page.locator('input[name="' + f.name + '"][value="' + String(value) + '"]').first();
        if (await r.count() > 0) { await r.check({ timeout: 2000 }).catch(() => {}); filled = true; }
      } else if (f.type === 'select') {
        // Native <select> only (safe). React-select renders as type 'text' and is skipped.
        const el = page.locator('select' + byId).first();
        if (await el.count() > 0) {
          await el.selectOption({ label: String(value) }, { timeout: 1500 })
            .catch(async () => { await el.selectOption(String(value), { timeout: 1000 }).catch(() => {}); });
          filled = true;
        }
      } else {
        // text / textarea / email / tel / number — el.fill REPLACES the value, so
        // it can never produce a doubled string.
        const el = page.locator(byId).first();
        if (await el.count() > 0
            && await el.isVisible({ timeout: 800 }).catch(() => false)
            && await el.isEditable({ timeout: 800 }).catch(() => false)) {
          await el.fill(String(value)).catch(() => {});
          filled = true;
        }
      }
    } catch { /* per-field best effort */ }
  }

  // Uploads: role-tailored resume to the first non-cover file input; cover PDF
  // to the cover input. Mirrors the CLI's ensureUploads guarantee.
  try {
    const resumePath = await findResumePdf(profile);
    if (resumePath) {
      const fileInputs = page.locator('input[type="file"]');
      const fc = await fileInputs.count().catch(() => 0);
      let resumeDone = false;
      for (let i = 0; i < fc; i++) {
        const el = fileInputs.nth(i);
        const has = await el.evaluate(n => n.files && n.files.length > 0).catch(() => false);
        if (has) continue;
        const ctx = (await el.evaluate(n => {
          const l = n.id ? document.querySelector('label[for="' + n.id + '"]') : null;
          return (l ? l.textContent : '') + ' ' + (n.name || '') + ' ' + (n.id || '') + ' ' + (n.getAttribute('aria-label') || '');
        }).catch(() => '')).toLowerCase();
        if (/cover|motivation/.test(ctx)) continue;
        await el.setInputFiles(resumePath).catch(() => {}); resumeDone = true; filled = true; break;
      }
      if (!resumeDone) { const fi = fileInputs.first(); if (await fi.count() > 0) { await fi.setInputFiles(resumePath).catch(() => {}); filled = true; } }
    }
    await attachCoverLetter(page);
  } catch {}

  return filled;
}

async function fillGenericForm(page, profile)        { return fillFormViaResolver(page, profile); }
async function fillGreenhouseForm(page, profile)     { return fillFormViaResolver(page, profile); }
async function fillLeverForm(page, profile)          { return fillFormViaResolver(page, profile); }
async function fillAshbyForm(page, profile)          { return fillFormViaResolver(page, profile); }
async function fillWorkableForm(page, profile)       { return fillFormViaResolver(page, profile); }
async function fillRecruiteeForm(page, profile)      { return fillFormViaResolver(page, profile); }
async function fillSmartRecruitersForm(page, profile){ return fillFormViaResolver(page, profile); }

// ── Kimi extract (for onboarding) ────────────────────────────────────────────

async function callKimiExtract(resumeText) {
  const apiKey = process.env.KIMI_API_KEY || '';
  const baseUrl = (process.env.KIMI_BASE_URL || 'https://api.moonshot.cn/v1').replace(/\/$/, '');
  if (!apiKey) throw new Error('KIMI_API_KEY not configured');

  const prompt = `You are a professional resume parser. Extract structured profile information from the resume below.
Return ONLY a valid JSON object (no markdown fences) with exactly these fields:
{
  "full_name": "candidate's full name",
  "email": "email address",
  "phone": "phone number",
  "location": "city, country/province",
  "linkedin": "linkedin URL or handle",
  "headline": "one-line professional summary (max 120 chars)",
  "target_roles": ["3-5 most likely role titles this person targets"],
  "skills": ["top 10 skills"],
  "salary_target": "salary expectation if mentioned, else empty string",
  "cv_markdown": "the FULL resume converted to clean markdown (keep all detail)"
}

Resume:
${resumeText.slice(0, 12000)}`;

  const body = JSON.stringify({
    model: process.env.KIMI_MODEL || 'moonshot-v1-8k',
    messages: [{ role: 'user', content: prompt }],
    temperature: 0.1,
  });

  return new Promise((resolve, reject) => {
    const parsedUrl = new URL('/v1/chat/completions', baseUrl);
    const opts = {
      hostname: parsedUrl.hostname,
      port: 443,
      path: parsedUrl.pathname,
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      },
    };
    const req = https.request(opts, r => {
      let data = '';
      r.on('data', c => { data += c; });
      r.on('end', () => {
        if (r.statusCode !== 200) { reject(new Error(`Kimi ${r.statusCode}: ${data}`)); return; }
        try {
          const parsed = JSON.parse(data);
          resolve(parsed.choices[0].message.content);
        } catch (e) { reject(e); }
      });
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

// ── Kimi smart-fill (LLM reasons over every field) ───────────────────────────
// Returns a { fieldId: value } map. Kimi sees each field's label + options + the
// candidate's real facts/resume, so it matches quirky dropdowns ("Middle Eastern"
// → "...MENA") and drafts grounded essays. Empty {} when KIMI_API_KEY is unset
// (caller then keeps the deterministic resolver answers — graceful fallback).
let _cvMdCache;
async function kimiFillFields(fields, RES, pkg) {
  const key = process.env.KIMI_API_KEY || '';
  if (!key || !fields?.length) return {};
  const base = (process.env.KIMI_BASE_URL || 'https://integrate.api.nvidia.com/v1').replace(/\/$/, '');
  const model = process.env.KIMI_MODEL || 'moonshotai/kimi-k2.6';
  const C = RES.candidate;
  const name = `${C.firstName} ${C.lastName}`.trim() || 'the candidate';
  if (_cvMdCache === undefined) { try { _cvMdCache = readFileSync(path.join(ROOT, 'cv.md'), 'utf8').slice(0, 6000); } catch { _cvMdCache = ''; } }
  const FACTS = [
    `Name: ${C.firstName} ${C.lastName}`, `Email: ${C.email}`, `Phone: ${C.phone}`,
    `Location: ${C.location} (City: ${C.city}; Country: ${C.country})`, `LinkedIn: ${C.linkedin}`,
    `Education: ${JSON.stringify(C.education)}`, `Work authorization: ${JSON.stringify(C.workAuth)}`,
    `EEO / voluntary: ${JSON.stringify(C.eeo)}`, `Logistics: ${JSON.stringify(C.appAnswers)}`,
    `Salary target: ${RES.salaryFallback}`,
  ].join('\n');
  const compact = fields.map(f => ({ id: f.id, label: (f.label || '').slice(0, 200), type: f.type, options: (f.options || []).slice(0, 50) }));
  const job = `${pkg?.company || ''} — ${pkg?.role || ''}\n${pkg?.why || ''}`.trim();
  const sys = `You fill job application forms AS the candidate ${name}, first person. RULES:
- Use ONLY the candidate FACTS and RESUME. NEVER invent employers, titles, dates, degrees, or metrics.
- select/radio: choose EXACTLY ONE string copied verbatim from that field's "options". If none truly fit, "".
- text/tel/email/number: short factual answers from FACTS (name, email, phone, city, salary, yes/no logistics).
- textarea/essays: 3-5 honest sentences grounded in RESUME + JOB; if the resume lacks the asked experience, say so briefly and pivot to transferable strengths.
- Respect any character limit stated in a label. NEVER pick a "prefer not to say"/decline option. If you can't ground an answer, "". No markdown, no em-dashes.
Return ONLY a JSON object mapping field id to value. No prose, no fences.`;
  const usr = `CANDIDATE FACTS:\n${FACTS}\n\nRESUME:\n${_cvMdCache}\n\nJOB:\n${job}\n\nFIELDS (JSON):\n${JSON.stringify(compact)}`;
  try {
    const r = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, messages: [{ role: 'system', content: sys }, { role: 'user', content: usr }], temperature: 0.3, max_tokens: 2200 }),
    });
    if (!r.ok) { console.log('[kimi-fill] HTTP', r.status); return {}; }
    const j = await r.json();
    const m = (j.choices?.[0]?.message?.content || '').match(/\{[\s\S]*\}/);
    if (!m) return {};
    const obj = JSON.parse(m[0]);
    for (const k of Object.keys(obj)) if (typeof obj[k] === 'string') obj[k] = obj[k].replace(/—/g, '-');
    return obj;
  } catch (e) { console.log('[kimi-fill] failed:', e.message); return {}; }
}

// ── HTML ──────────────────────────────────────────────────────────────────────

const gmailSetupRequired = !GMAIL_CLIENT_ID || !GMAIL_CLIENT_SECRET;

const HTML = /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover">
  <title>Hireloom — Your AI-Powered Career Accelerator</title>
  <meta name="description" content="A quiet, deliberate system for weaving a career — one application at a time, none of them spam.">
  <meta name="theme-color" content="#0a0612" media="(prefers-color-scheme: dark)">
  <meta name="theme-color" content="#fafaf9" media="(prefers-color-scheme: light)">
  <meta name="color-scheme" content="dark light">

  <!-- Brand assets: SVG favicon scales perfectly in tabs and PWAs.
       Light-mode variant kicks in when the OS prefers light, so the
       gradient pops on white tabs without needing a separate ICO. -->
  <link rel="icon" type="image/svg+xml" href="/favicon.svg" media="(prefers-color-scheme: dark)">
  <link rel="icon" type="image/svg+xml" href="/favicon-light.svg" media="(prefers-color-scheme: light)">
  <link rel="apple-touch-icon" href="/favicon.svg">
  <link rel="manifest" href="/manifest.webmanifest">

  <!-- Open Graph + Twitter cards: shareable preview matches the brand graphic. -->
  <meta property="og:type" content="website">
  <meta property="og:title" content="Hireloom — Your AI-Powered Career Accelerator">
  <meta property="og:description" content="A quiet, deliberate system for weaving a career — one application at a time.">
  <meta property="og:image" content="/og-image.svg">
  <meta property="og:image:width" content="1200">
  <meta property="og:image:height" content="630">
  <meta property="og:image:type" content="image/svg+xml">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:title" content="Hireloom — Your AI-Powered Career Accelerator">
  <meta name="twitter:description" content="A quiet, deliberate system for weaving a career — one application at a time.">
  <meta name="twitter:image" content="/og-image.svg">

  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Fraunces:opsz,wght,SOFT@9..144,400,0..100;9..144,500,0..100;9..144,600,0..100;9..144,700,0..100&family=DM+Sans:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500&display=swap">
  <style>
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }

    :root {
      color-scheme: dark;

      /* ── Hireloom: midnight-velvet palette ────────────────────────────
         A luxurious dark + vivid-violet system. Near-black backgrounds
         with a subtle purple tint (no pure #000 — that reads "tech
         demo"); vibrant violet for action, lighter periwinkle for
         text-accents and gradient finals. Every hairline carries a
         faint violet cast so the whole UI feels woven from a single
         color, not assembled from separate ones. ─────────────────────── */

      /* ── Surfaces (deep purple-black, not OLED) ──────────────────── */
      --bg:           #0a0612;          /* near-black, faint purple tint */
      --bg-elevated:  #110b1e;
      --surface:      #1a1330;
      --surface2:     #221a3d;
      --surface3:     #2d234d;
      --surface-hover: rgba(192,132,252,.06);
      /* Translucent materials — violet-tinted */
      --mat-thin:     rgba(20,12,32,.58);
      --mat-regular:  rgba(26,19,48,.74);
      --mat-thick:    rgba(34,26,61,.88);
      /* Hairlines — periwinkle-tinted, 0.5px max */
      --hairline:     rgba(192,132,252,.08);
      --hairline-2:   rgba(192,132,252,.16);
      --separator:    var(--hairline);
      --separator2:   var(--hairline-2);
      /* Edge sheen — faint violet glint on card tops */
      --edge-sheen:   inset 0 .5px 0 rgba(192,132,252,.10);

      /* ── Text scale (cool warm-white over midnight) ──────────────── */
      /* All over the deep --bg = #0a0612 (luminance ~.008):
           .97 → 19.2:1 (AAA)
           .72 → 11.2:1 (AAA)
           .62 →  8.8:1 (AAA, well past WCAG AA)
           .30 →  3.0:1 (decorative only) */
      --text:         rgba(247,242,255,.97);
      --text-sec:     rgba(225,215,245,.72);
      --text-ter:     rgba(215,205,240,.62);
      --text-quad:    rgba(205,195,230,.34);

      /* ── Accent (vibrant violet primary, periwinkle flourish) ────── */
      --accent:       #a855f7;          /* vivid violet — primary action */
      --accent-2:     #c084fc;          /* periwinkle — gradient & accents */
      --accent-bg:    rgba(168,85,247,.14);
      --accent-ring:  rgba(168,85,247,.40);
      /* Brand glints + soft halos */
      --violet-glow:  0 0 30px rgba(168,85,247,.22);
      --violet-soft:  rgba(192,132,252,.10);
      /* Link/text-accent — used wherever the accent appears as TEXT
         (links, badges, value highlights). On dark, periwinkle (#c084fc)
         hits 9.6:1 over --bg vs vivid violet's 5.8:1, so this maps to
         the lighter shade for any TEXT use. */
      --link:         #c084fc;
      --link-hover:   #d6acff;

      /* ── Semantic status colors (heritage-recoloured, lower-saturation) */
      --green:   #6e9b5b; --green-bg:  rgba(110,155,91,.14);   /* sage */
      --blue:    #6b8caf; --blue-bg:   rgba(107,140,175,.14);  /* slate */
      --cyan:    #7eb0b8; --cyan-bg:   rgba(126,176,184,.14);  /* patina */
      --yellow:  #d4a843; --yellow-bg: rgba(212,168,67,.14);   /* mustard */
      --orange:  #c97a3c; --orange-bg: rgba(201,122,60,.14);   /* burnt sienna */
      --red:     #a8253a; --red-bg:    rgba(168,37,58,.14);    /* oxblood */
      --pink:    #b65567; --pink-bg:   rgba(182,85,103,.12);   /* dusty rose */
      --purple:  #8a6fa6; --purple-bg: rgba(138,111,166,.12);  /* aubergine */
      --gray:    rgba(220,200,185,.30); --gray-bg: rgba(201,168,106,.05);

      /* ── Radius scale (Linear-tight — no overrounded corners) ──
         Skill ban: cards >12px, buttons >8px, "pills on everything".
         All component radii cap here. */
      --r-xs: 4px;
      --r-sm: 6px;
      --r-md: 8px;
      --r-lg: 10px;
      --r-xl: 12px;
      --r-pill: 999px;       /* reserved for genuine pills only (status dots) */

      /* ── Spacing — 4px base, 8px most-used ─────────────────────────── */
      --space-1: 4px;
      --space-2: 8px;
      --space-3: 12px;
      --space-4: 16px;
      --space-5: 20px;
      --space-6: 24px;
      --space-7: 32px;
      --space-8: 40px;

      /* ── Typography ─────────────────────────────────────────────────
         DM Sans (body) — distinctive but professional, NOT Inter/Roboto.
         Fraunces (display) — variable serif with optical-size + soft
         axis; reads as proper letterpress at large sizes. JetBrains
         Mono for monospace surfaces. All loaded via <link rel="preconnect">
         + Google Fonts in <head>. System fallbacks listed only as the
         last resort while the webfont loads. */
      --font: "DM Sans", -apple-system, BlinkMacSystemFont, "Helvetica Neue", system-ui, sans-serif;
      --font-mono: "JetBrains Mono", "SF Mono", "Fira Code", ui-monospace, monospace;
      --font-display: "Fraunces", "Big Caslon", "Hoefler Text", Georgia, "Times New Roman", serif;
      /* Modular type scale — 14px base, 1.18 ratio. Restraint over drama. */
      --t-display:    32px;
      --t-title-1:    24px;
      --t-title-2:    20px;
      --t-title-3:    17px;
      --t-headline:   15px;
      --t-body:       14px;
      --t-callout:    13px;
      --t-subhead:    12px;
      --t-footnote:   12px;
      --t-caption:    11px;

      /* ── Elevation — Linear-restrained. Anti-slop ban: no dramatic
         shadows, no colored shadows, no exceeding 0 8px 24px. */
      --shadow-1: 0 1px 2px rgba(0,0,0,.20);
      --shadow-2: 0 2px 6px rgba(0,0,0,.22);
      --shadow-3: 0 4px 12px rgba(0,0,0,.28);
      --shadow-4: 0 8px 24px rgba(0,0,0,.32);
      --shadow-glow-accent: 0 0 0 1px rgba(201,168,106,.18);
      --shadow-sm: var(--shadow-1);
      --shadow-md: var(--shadow-2);
      --shadow-lg: var(--shadow-3);

      /* ── Motion ───────────────────────────────────────────────────── */
      /* Hireloom cadence: deliberate, not snappy. Luxury motion lingers
         a beat longer than utility motion — the customer-experience
         difference between a Mont Blanc nib and a Bic. The "glide"
         curve below is gentler than Apple's "out" — ease-in cleared
         entirely so motion never lurches. */
      --ease-out:    cubic-bezier(0.22, 1, 0.36, 1);   /* Apple "out" (kept for compat) */
      --ease-glide:  cubic-bezier(0.16, 1, 0.30, 1);   /* Hireloom glide — slower tail */
      --ease-spring: cubic-bezier(0.34, 1.56, 0.64, 1); /* gentle spring */
      --dur-fast: 150ms;
      --dur-med:  320ms;
      --dur-slow: 520ms;
    }

    @media (prefers-reduced-motion: reduce) {
      :root { --dur-fast: 0ms; --dur-med: 0ms; --dur-slow: 0ms; }
      *, *::before, *::after { animation-duration: .01ms !important; transition-duration: .01ms !important; }
    }

    /* ── Light mode ────────────────────────────────────────────────────────
       Apple's iOS/macOS Light palette. Maps every dark-mode token to its
       light counterpart so all components ripple through without per-rule
       overrides. Activated by either:
         - OS setting: @media (prefers-color-scheme: light) — automatic
         - Manual:     <html data-theme="light"> — set by the theme toggle
                       (persisted in localStorage as 'careerops:theme=light')
       data-theme="dark" force-keeps the dark palette regardless of OS.
       ───────────────────────────────────────────────────────────────────── */
    @media (prefers-color-scheme: light) {
      :root:not([data-theme="dark"]) {
        color-scheme: light;
        /* ── Hireloom light: cream paper, walnut ink, oxblood seal ──
           Inspired by hand-bound atelier journals — warm cream stock
           (not stark white), walnut-brown ink (not jet black), oxblood
           wax seal for action, brass plate for accents. */
        --bg:           #faf6f0;          /* warm cream paper */
        --bg-elevated:  #f5efe3;
        --surface:      #f3ece1;          /* bone */
        --surface2:     #ebe2d3;
        --surface3:     #ddd1bd;
        --surface-hover: rgba(58,30,15,.04);
        --mat-thin:     rgba(250,246,240,.55);
        --mat-regular:  rgba(250,246,240,.72);
        --mat-thick:    rgba(252,248,242,.86);
        /* Hairlines — walnut-tinted, 0.5px max */
        --hairline:     rgba(58,30,15,.10);
        --hairline-2:   rgba(58,30,15,.14);
        --separator:    var(--hairline);
        --separator2:   var(--hairline-2);
        --edge-sheen:   inset 0 .5px 0 rgba(255,250,240,.55);

        /* Walnut ink scale — measured over cream #faf6f0 (luminance .91):
             text  walnut .88 → 12.6:1 (AAA)
             text-sec stone .65 → 5.5:1 (AA)
             text-ter stone .80 → 4.7:1 (AA body)  ← was .74 = 4.14:1 (failed)
             text-quad stone .32 → 2.0:1 (decorative) */
        --text:         rgba(38,24,12,.92);
        --text-sec:     rgba(72,52,38,.72);
        --text-ter:     rgba(95,70,50,.80);
        --text-quad:    rgba(95,70,50,.32);

        /* Vivid violet, deepened for AAA contrast on paper. The light
           theme inverts the dark midnight system but keeps the same
           hue: vivid violet for primary, deeper grape for text-accent
           use so links don't fail WCAG over the warm canvas. */
        --accent:       #7e22ce;          /* deep violet — ~9.7:1 on paper */
        --accent-2:     #a855f7;          /* mid violet — gradient + halos */
        --accent-bg:    rgba(126,34,206,.10);
        --accent-ring:  rgba(126,34,206,.32);
        --violet-glow:  0 0 0 1px rgba(126,34,206,.18), 0 8px 28px rgba(126,34,206,.14);
        --violet-soft:  rgba(168,85,247,.10);
        /* Link/text-accent — deep violet on paper is ~9.7:1 AAA, so
           --link maps directly to --accent in light (mirrors the dark
           periwinkle mapping; one variable, both modes). */
        --link:         #7e22ce;
        --link-hover:   #6b1ba8;

        /* Heritage semantic colors — deepened so each clears WCAG AA
           body (4.5:1) on cream paper without leaning on the colored
           bg shim. Saturation kept lower than Apple's iOS palette. */
        --green:   #4d6b3e; --green-bg:  rgba(90,125,74,.14);   /* sage */
        --blue:    #5572a0; --blue-bg:   rgba(85,114,160,.14);  /* slate */
        --cyan:    #4e7980; --cyan-bg:   rgba(78,121,128,.14);  /* patina */
        --yellow:  #97751e; --yellow-bg: rgba(176,136,36,.16);  /* honey */
        --orange:  #8c4d1c; --orange-bg: rgba(140,77,28,.14);   /* burnt sienna */
        --red:     #7a1424; --red-bg:    rgba(122,20,36,.10);   /* oxblood */
        --pink:    #944050; --pink-bg:   rgba(148,64,80,.10);   /* dusty rose */
        --purple:  #6e527e; --purple-bg: rgba(110,82,126,.10);  /* aubergine */
        --gray:    rgba(95,70,50,.30);  --gray-bg: rgba(58,30,15,.04);

        /* Warm-brown shadows — pure black on cream looks artificial */
        --shadow-1: 0 1px 2px rgba(58,30,15,.06);
        --shadow-2: 0 2px 8px rgba(58,30,15,.08), 0 1px 2px rgba(58,30,15,.05);
        --shadow-3: 0 8px 24px rgba(58,30,15,.10), 0 2px 6px rgba(58,30,15,.05);
        --shadow-4: 0 16px 48px rgba(58,30,15,.16), 0 4px 12px rgba(58,30,15,.08);
        --shadow-glow-accent: 0 0 0 1px rgba(122,20,36,.20), 0 8px 28px rgba(122,20,36,.14);
      }
    }
    /* Manual override: forced light regardless of OS. Same midnight
       palette pivoted to a paper canvas — the violet hue stays, only
       the lightness inverts. */
    :root[data-theme="light"] {
      color-scheme: light;
      --bg:           #faf6f0;
      --bg-elevated:  #f5efe3;
      --surface:      #f3ece1;
      --surface2:     #ebe2d3;
      --surface3:     #ddd1bd;
      --surface-hover: rgba(126,34,206,.04);
      --mat-thin:     rgba(250,246,240,.55);
      --mat-regular:  rgba(250,246,240,.72);
      --mat-thick:    rgba(252,248,242,.86);
      --hairline:     rgba(126,34,206,.10);
      --hairline-2:   rgba(126,34,206,.16);
      --separator:    var(--hairline);
      --separator2:   var(--hairline-2);
      --edge-sheen:   inset 0 .5px 0 rgba(255,250,240,.55);
      --text:         rgba(38,24,12,.92);
      --text-sec:     rgba(72,52,38,.72);
      /* WCAG AA on cream #faf6f0: stone .80 = 4.7:1 (passes 4.5:1) */
      --text-ter:     rgba(95,70,50,.80);
      --text-quad:    rgba(95,70,50,.32);
      --accent:       #7e22ce;
      --accent-2:     #a855f7;
      --accent-bg:    rgba(126,34,206,.10);
      --accent-ring:  rgba(126,34,206,.32);
      --violet-glow:  0 0 0 1px rgba(126,34,206,.18), 0 8px 28px rgba(126,34,206,.14);
      --violet-soft:  rgba(168,85,247,.10);
      --link:         #7e22ce;
      --link-hover:   #6b1ba8;
      --green:   #4d6b3e; --green-bg:  rgba(90,125,74,.14);
      --blue:    #5572a0; --blue-bg:   rgba(85,114,160,.14);
      --cyan:    #4e7980; --cyan-bg:   rgba(78,121,128,.14);
      --yellow:  #97751e; --yellow-bg: rgba(176,136,36,.16);
      --orange:  #8c4d1c; --orange-bg: rgba(140,77,28,.14);
      --red:     #7a1424; --red-bg:    rgba(122,20,36,.10);
      --pink:    #944050; --pink-bg:   rgba(148,64,80,.10);
      --purple:  #6e527e; --purple-bg: rgba(110,82,126,.10);
      --gray:    rgba(95,70,50,.30);  --gray-bg: rgba(58,30,15,.04);
      --shadow-1: 0 1px 2px rgba(58,30,15,.06);
      --shadow-2: 0 2px 8px rgba(58,30,15,.08), 0 1px 2px rgba(58,30,15,.05);
      --shadow-3: 0 8px 24px rgba(58,30,15,.10), 0 2px 6px rgba(58,30,15,.05);
      --shadow-4: 0 16px 48px rgba(58,30,15,.16), 0 4px 12px rgba(58,30,15,.08);
      --shadow-glow-accent: 0 0 0 1px rgba(122,20,36,.20), 0 8px 28px rgba(122,20,36,.14);
    }

    html { height: 100%; }

    body {
      /* Layered: deep midnight base + two soft radial-violet auras —
         one anchored top-left (cool periwinkle), one bottom-right
         (vivid violet) — so the canvas feels like polished velvet
         under stage lighting, not a flat color block. Fixed background
         attachment keeps the auras from sliding while the user scrolls
         the data table. */
      background:
        radial-gradient(60% 50% at 8% -10%,  rgba(192,132,252,.10) 0%, transparent 60%),
        radial-gradient(70% 60% at 100% 100%, rgba(168, 85,247,.12) 0%, transparent 65%),
        var(--bg);
      background-attachment: fixed;
      color: var(--text);
      font-family: var(--font);
      font-size: 14px;
      line-height: 1.5;
      min-height: 100vh;
      -webkit-font-smoothing: antialiased;
    }

    /* ── Header ── Floating glass capsule. Inspired by command-center
       SaaS layouts — a single dark pill that hovers over the page rather
       than a full-bleed bar that competes with the data. The capsule has
       rounded edges, a subtle border, and just enough backdrop blur to
       feel premium without going full glassmorphism. */
    .header {
      position: sticky;
      top: 12px;
      z-index: 200;
      margin: 12px auto 0;
      max-width: 1280px;
      padding: 8px 14px 8px 16px;
      height: 60px;
      display: flex;
      align-items: center;
      gap: var(--space-3);
      background: color-mix(in srgb, var(--bg-elevated) 92%, transparent);
      backdrop-filter: blur(18px) saturate(140%);
      -webkit-backdrop-filter: blur(18px) saturate(140%);
      border: 1px solid var(--separator2);
      border-radius: 999px;
      box-shadow:
        0 1px 0 rgba(255,255,255,.04) inset,
        0 8px 32px rgba(0,0,0,.28),
        0 1px 2px rgba(0,0,0,.18);
    }
    @media (max-width: 1320px) {
      .header { margin-left: 16px; margin-right: 16px; }
    }
    /* ── Tablet portrait + small laptop: tighten the header capsule but
       keep all action pills visible. Below 980px we already shrink
       the layout in other rules; here we just match the header. */
    @media (max-width: 1024px) {
      .header { margin-left: 12px; margin-right: 12px; padding: 8px 12px; }
      .header-actions { gap: 6px; }
      .btn { padding: 8px 12px; font-size: 13px; }
    }
    /* ── Tablet (≤768px): icon-only action pills + scrollable header.
       The "Apply" button keeps its label as the primary CTA, others
       collapse to their leading glyph. The whole row gains horizontal
       scroll-snap so users can flick to each pill on touch.
       Selectors are scoped to header.header so they outrank the base
       .btn rule (which lives later in source order). */
    @media (max-width: 768px) {
      .header {
        margin: 8px 8px 0;
        padding: 6px 8px;
        flex-wrap: nowrap;
        overflow-x: auto;
        scrollbar-width: none;
        -webkit-overflow-scrolling: touch;
      }
      .header::-webkit-scrollbar { display: none; }
      .header-actions { gap: 4px; }
      header.header .btn,
      header.header .btn-gmail,
      header.header a.btn,
      header.header a.btn-gmail {
        min-height: 44px;       /* WCAG 2.2 AA touch target */
        padding: 8px 10px;
        font-size: 12.5px;
      }
      header.header .btn-ghost .btn-label { display: none; }
      .last-updated { display: none; }
      .logo { padding: 4px 12px 4px 6px; font-size: 12px; letter-spacing: .10em; }
      .logo-mark { width: 26px; height: 26px; }
    }
    /* ── Phone (≤480px): everything stacks. Logo + theme toggle stay
       in the floating header; the action bar drops below into its own
       row with horizontal scroll. Stats grid collapses to 2x2. */
    @media (max-width: 480px) {
      .header {
        flex-wrap: wrap;
        padding: 6px;
        border-radius: 14px;
      }
      .header-spacer { display: none; }
      .header-actions {
        flex: 1 1 100%;
        order: 3;
        margin-top: 6px;
        padding-top: 6px;
        border-top: 1px solid var(--separator2);
        overflow-x: auto;
        scrollbar-width: none;
      }
      .header-actions::-webkit-scrollbar { display: none; }
      header.header .btn,
      header.header .btn-gmail,
      header.header a.btn,
      header.header a.btn-gmail {
        flex: 0 0 auto;
        min-height: 44px;
      }
      header.header .btn-apply-batch {
        flex: 1 1 auto;
        min-width: 96px;
      }
      .stats-grid, .kpi-grid {
        grid-template-columns: repeat(2, 1fr) !important;
        gap: 8px !important;
      }
      .layout {
        padding: 12px 8px !important;
        gap: 12px !important;
      }
      .page-title { font-size: 22px !important; }
      .table-wrap, .pipeline-table {
        font-size: 12px;
      }
    }
    /* ── Hireloom wordmark — sits inside its own brand-pill on the left
       of the floating header. The hexagonal logo mark is paired with
       a confident uppercase "HIRELOOM" lockup that mirrors the official
       brand graphic. The whole capsule picks up the same dark surface
       treatment as the action pills on the right so the top reads as
       one continuous bar. */
    .logo {
      position: relative;
      display: inline-flex;
      align-items: center;
      gap: 10px;
      padding: 6px 16px 6px 8px;
      background: var(--surface);
      border: 1px solid var(--separator2);
      border-radius: 999px;
      font-family: var(--font-display);
      font-weight: 700;
      font-size: 14px;
      font-variation-settings: "opsz" 14, "SOFT" 30;
      letter-spacing: .12em;
      text-transform: uppercase;
      color: var(--text);
      flex-shrink: 0;
      cursor: default;
      transition: border-color 220ms ease, background 220ms ease;
    }
    .logo:hover {
      border-color: rgba(94,166,255,.30);
      background: linear-gradient(180deg,
        var(--surface) 0%,
        color-mix(in srgb, var(--surface) 88%, #0ea5e9 12%) 100%);
    }

    /* ── Brand seal — hexagonal "H" rendered as inline SVG with a
       blue-to-teal gradient and a soft cyan halo. The mark is the
       official Hireloom logo; it deliberately reads "tech / accelerator"
       against the violet UI around it (logo as focal contrast). */
    .logo-mark {
      width: 30px; height: 30px;
      display: inline-flex; align-items: center; justify-content: center;
      flex-shrink: 0;
      filter:
        drop-shadow(0 0 6px rgba(20,184,166,.42))
        drop-shadow(0 0 14px rgba(37,99,235,.30));
      transition: filter 220ms ease, transform 220ms ease;
    }
    .logo:hover .logo-mark {
      filter:
        drop-shadow(0 0 8px rgba(20,184,166,.55))
        drop-shadow(0 0 18px rgba(37,99,235,.42));
      transform: translateY(-.5px);
    }
    .logo-mark svg {
      display: block;
      width: 100%;
      height: 100%;
      overflow: visible;
    }
    @media (prefers-reduced-motion: reduce) {
      .logo-mark { transition: none; }
      .logo:hover .logo-mark { transform: none; }
    }
    /* Legacy text fallback — invisible once SVG renders, but kept in DOM
       for screen readers that prefer text over inline SVG. */
    .logo-glyph {
      position: absolute;
      width: 1px; height: 1px;
      overflow: hidden;
      clip: rect(0 0 0 0);
      white-space: nowrap;
    }
    .header-spacer { flex: 1; }
    .header-actions {
      display: flex; align-items: center; gap: var(--space-2);
    }
    .last-updated {
      font-size: var(--t-footnote);
      color: var(--text-ter);
      letter-spacing: -.005em;
      font-variant-numeric: tabular-nums;
    }
    /* ── Buttons — pill-shaped to match the floating header capsule.
       Soft rounded-full edges, subtle hover, no transforms or springs. */
    .btn {
      display: inline-flex; align-items: center; justify-content: center;
      gap: 6px;
      padding: 8px 14px;
      min-height: 36px;
      font-size: var(--t-subhead); font-family: var(--font); font-weight: 500;
      letter-spacing: -.003em;
      border-radius: 999px;
      border: 1px solid transparent;
      cursor: pointer;
      transition: background 120ms ease, color 120ms ease, border-color 120ms ease;
      white-space: nowrap;
      text-decoration: none;
      user-select: none;
    }
    .btn:focus-visible {
      outline: none;
      box-shadow: 0 0 0 3px var(--accent-ring);
    }
    /* ── Skip-to-content link ──
       Visible only when focused. Slides down from the top with a
       high-contrast violet pill so keyboard users can bypass the
       floating header in one Tab + Enter. Required by WCAG 2.4.1. */
    .skip-to-content {
      position: fixed;
      top: 8px;
      left: 50%;
      transform: translate(-50%, -200%);
      z-index: 9999;
      padding: 10px 20px;
      background: var(--accent);
      color: #fff;
      border-radius: 999px;
      font-family: var(--font);
      font-size: 14px;
      font-weight: 600;
      text-decoration: none;
      box-shadow: 0 4px 16px rgba(0,0,0,.30);
      transition: transform 180ms ease;
    }
    .skip-to-content:focus,
    .skip-to-content:focus-visible {
      transform: translate(-50%, 0);
      outline: 3px solid rgba(255,255,255,.65);
      outline-offset: 2px;
    }
    /* Make the main landmark focusable target visually quiet — the focus
       only triggers when the skip link sends users here. No persistent
       focus ring on the entire main column. */
    main#main-content:focus { outline: none; }
    main#main-content:focus-visible { outline: none; }
    .btn:active { background-color: var(--surface3); }
    .btn:disabled, .btn[disabled] {
      opacity: .42; cursor: not-allowed; pointer-events: none;
    }

    /* Ghost — dark capsule with hairline border. Hover blooms a soft
       violet ring (matches the reference's nav-pill hover treatment),
       so any clickable header button feels like part of the same
       interactive system as the active filters. */
    .btn-ghost {
      background: var(--surface);
      color: var(--text);
      border-color: var(--separator2);
      transition:
        background 200ms ease,
        border-color 200ms ease,
        color 200ms ease,
        box-shadow 200ms ease;
    }
    .btn-ghost:hover {
      background: var(--surface2);
      border-color: color-mix(in srgb, var(--accent) 32%, var(--hairline-2));
      box-shadow: 0 0 14px rgba(168,85,247,.22);
    }
    .btn-ghost:active { background: var(--surface3); }
    .btn-ghost.is-active {
      background: var(--bg);
      border-color: color-mix(in srgb, var(--accent) 60%, transparent);
      box-shadow:
        0 0 14px rgba(168,85,247,.45),
        0 0 28px rgba(192,132,252,.20);
    }

    /* Primary — accent fill */
    .btn-primary {
      background: linear-gradient(180deg, color-mix(in srgb, var(--accent) 92%, white 8%), var(--accent));
      color: #fff;
      box-shadow: var(--edge-sheen), 0 1px 2px rgba(0,0,0,.18);
    }
    .btn-primary:hover { filter: brightness(1.06); }
    .btn-primary:active { filter: brightness(.96); }

    /* Gmail — adaptive contrast pill. In dark mode this lands on a near-white
       chip (Google brand affordance); in light mode it inverts to a near-black
       chip so the affordance still pops against the bright canvas. Driven by
       custom props that are defined below per theme. */
    .btn-gmail {
      background: var(--gmail-pill-bg, #ffffff);
      color: var(--gmail-pill-fg, #1f1f1f);
      font-size: var(--t-footnote);
      padding: 6px 12px;
      box-shadow: var(--shadow-1);
    }
    .btn-gmail:hover { background: var(--gmail-pill-bg-hover, #f5f5f7); }
    /* Light mode (auto + manual): flip the pill to dark for visibility. */
    @media (prefers-color-scheme: light) {
      html:not([data-theme="dark"]) {
        --gmail-pill-bg: #1d1d1f;
        --gmail-pill-bg-hover: #2c2c2e;
        --gmail-pill-fg: #ffffff;
      }
    }
    html[data-theme="light"] {
      --gmail-pill-bg: #1d1d1f;
      --gmail-pill-bg-hover: #2c2c2e;
      --gmail-pill-fg: #ffffff;
    }

    /* Theme toggle button — sun/moon icon, 38×34 to match other ghost btns */
    .btn-theme {
      min-width: 38px; padding: 6px 10px;
      font-size: 16px; line-height: 1;
    }
    .btn-theme #theme-icon { display: inline-block; transition: opacity 120ms ease; }
    .btn-theme:hover #theme-icon { opacity: .7; }

    /* Primary CTA — pure white pill with vivid-violet text + chevron.
       Mirrors the "Launch Calculator" treatment from the reference
       design: in dark luxurious systems, the loudest action is the
       inverse of the canvas. The button gets a soft violet halo on
       hover (uses --violet-glow) so the eye lands on it without a
       neon billboard treatment. */
    .btn-apply-batch {
      background: #ffffff;
      color: var(--accent);
      font-weight: 700;
      letter-spacing: -.005em;
      border-color: rgba(0,0,0,.06);
      box-shadow:
        0 1px 0 rgba(255,255,255,.45) inset,
        0 1px 2px rgba(0,0,0,.18),
        0 0 0 0 rgba(168,85,247,0);
      transition:
        box-shadow 200ms var(--ease-out),
        transform  160ms var(--ease-out),
        filter     120ms ease;
    }
    .btn-apply-batch:hover {
      filter: brightness(1.02);
      transform: translateY(-1px);
      box-shadow:
        0 1px 0 rgba(255,255,255,.45) inset,
        0 6px 18px rgba(0,0,0,.32),
        0 0 0 6px rgba(168,85,247,.18);
    }
    .btn-apply-batch:active { transform: translateY(0); filter: brightness(.96); }
    /* Right-arrow chevron rendered via CSS so we don't need extra markup
       on every CTA. Same hue as the button text — never a stray gray. */
    .btn-apply-batch::after {
      content: "→";
      font-family: var(--font);
      font-weight: 600;
      margin-left: 4px;
      color: var(--accent);
      transition: transform 200ms var(--ease-out);
    }
    .btn-apply-batch:hover::after { transform: translateX(3px); }
    @media (prefers-reduced-motion: reduce) {
      .btn-apply-batch:hover, .btn-apply-batch:hover::after { transform: none; }
    }

    /* ── Apply modal ── */
    .modal-overlay {
      position: fixed; inset: 0;
      background: rgba(0,0,0,.55);
      backdrop-filter: blur(20px);
      -webkit-backdrop-filter: blur(20px);
      z-index: 5000;
      display: flex; align-items: center; justify-content: center;
      padding: var(--space-6);
      opacity: 0; pointer-events: none;
      transition: opacity var(--dur-med) var(--ease-out);
    }
    .modal-overlay.open { opacity: 1; pointer-events: all; }
    .modal-content {
      background: var(--mat-thick);
      backdrop-filter: blur(40px) saturate(180%);
      -webkit-backdrop-filter: blur(40px) saturate(180%);
      border: .5px solid var(--hairline-2);
      border-radius: var(--r-lg);
      box-shadow: var(--edge-sheen), var(--shadow-4);
      width: 100%; max-width: 720px;
      max-height: 84vh;
      display: flex; flex-direction: column;
      transform: scale(.98) translateY(16px);
      transition: transform var(--dur-med) var(--ease-spring);
    }
    .modal-overlay.open .modal-content { transform: none; }
    .modal-header {
      padding: 22px 24px 16px;
      border-bottom: .5px solid var(--hairline);
      display: flex; align-items: center; gap: var(--space-3);
      flex-shrink: 0;
    }
    .modal-title { font-size: var(--t-title-3); font-weight: 700; letter-spacing: -.022em; flex: 1; }
    .modal-close {
      background: rgba(255,255,255,.08); border: none; color: var(--text-sec);
      width: 30px; height: 30px; border-radius: 50%;
      font-size: 14px; cursor: pointer;
      display: flex; align-items: center; justify-content: center;
      transition: background var(--dur-fast) var(--ease-out),
                  color var(--dur-fast) var(--ease-out),
                  transform var(--dur-fast) var(--ease-spring);
    }
    .modal-close:hover { background: rgba(255,255,255,.14); color: var(--text); }
    .modal-close:active { transform: scale(.94); }
    @media (max-width: 640px) {
      .modal-overlay { padding: 0; align-items: flex-end; }
      .modal-content { max-height: 92vh; border-radius: var(--r-lg) var(--r-lg) 0 0; }
      .modal-overlay .modal-content { transform: translateY(40px); }
      .modal-overlay.open .modal-content { transform: none; }
    }

    /* ── Gmail Setup Modal ── */
    .gsm-content {
      max-width: 480px; padding: 28px 28px 22px; position: relative;
      max-height: min(80vh, 720px); overflow-y: auto;
    }
    .gsm-content .modal-close { position: absolute; top: 16px; right: 16px; }
    .gsm-body h2 {
      font-size: 22px; font-weight: 700; letter-spacing: -.01em;
      margin: 0 0 4px;
    }
    .gsm-sub { font-size: 13px; color: var(--text-sec); margin: 0 0 20px; }
    .gsm-loading { color: var(--text-ter); font-size: 13px; padding: 12px 0; }
    .gsm-checklist {
      list-style: none; padding: 0; margin: 0 0 20px;
      background: var(--surface2); border: .5px solid var(--separator2);
      border-radius: 10px;
    }
    .gsm-checklist li {
      display: flex; align-items: center; gap: 10px;
      padding: 10px 14px;
      border-bottom: .5px solid var(--separator2);
      font-size: 13px; color: var(--text);
    }
    .gsm-checklist li:last-child { border-bottom: none; }
    .gsm-checklist li em { color: var(--text-ter); font-style: normal; font-size: 11px; margin-left: 4px; }
    .gsm-dot {
      width: 10px; height: 10px; border-radius: 50%;
      flex-shrink: 0;
    }
    .gsm-dot.ok  { background: var(--green); box-shadow: 0 0 6px rgba(110,155,91,.5); }
    .gsm-dot.bad { background: var(--text-ter); }
    .gsm-meta {
      background: var(--surface2); border: .5px solid var(--separator2);
      border-radius: 10px; padding: 12px 14px;
      font-size: 12px; color: var(--text-sec);
      margin-bottom: 20px;
    }
    .gsm-meta-label {
      display: block; font-size: 10px; font-weight: 600;
      color: var(--text-ter); text-transform: uppercase; letter-spacing: .05em;
      margin-bottom: 3px;
    }
    .gsm-meta code {
      font-size: 12px; background: var(--surface3); padding: 1px 6px;
      border-radius: 4px; color: var(--text);
    }
    .gsm-copy {
      display: flex; align-items: stretch; gap: 6px; margin-top: 4px;
    }
    .gsm-copy code {
      flex: 1; padding: 7px 10px; background: var(--bg-base, #000);
      border: .5px solid var(--separator2); border-radius: 6px;
      user-select: all; word-break: break-all; font-size: 12px;
    }
    .gsm-copy-btn {
      background: rgba(201,168,106,.10); color: var(--link);
      border: .5px solid rgba(201,168,106,.30); border-radius: 6px;
      padding: 0 12px; font-size: 12px; font-weight: 600; cursor: pointer;
      transition: background .15s;
    }
    .gsm-copy-btn:hover { background: rgba(201,168,106,.18); }
    .gsm-actions {
      display: flex; gap: 8px; flex-wrap: wrap;
    }
    .gsm-actions .btn { flex: 1; min-width: 0; justify-content: center; padding: 9px 14px; }
    .gsm-footer {
      margin-top: 18px; padding-top: 14px;
      border-top: .5px solid var(--separator2);
      display: flex; gap: 16px; flex-wrap: wrap;
    }
    .gsm-link { color: var(--link); font-size: 12px; text-decoration: none; }
    .gsm-link:hover { text-decoration: underline; }
    .modal-threshold {
      padding: 14px 24px;
      border-bottom: .5px solid var(--separator);
      display: flex; align-items: center; gap: 12px;
      flex-shrink: 0;
      background: var(--surface2);
    }
    .threshold-label { font-size: 13px; color: var(--text-sec); white-space: nowrap; }
    .threshold-slider {
      flex: 1; accent-color: var(--orange);
      cursor: pointer; height: 4px;
    }
    .threshold-val {
      font-size: 14px; font-weight: 700; font-variant-numeric: tabular-nums;
      color: var(--orange); white-space: nowrap; min-width: 36px;
    }
    .modal-select-bar {
      padding: 8px 24px;
      display: flex; align-items: center; gap: 10px;
      border-bottom: .5px solid var(--separator);
      flex-shrink: 0;
    }
    .modal-select-count { font-size: 12px; color: var(--text-ter); flex: 1; }
    .modal-body {
      overflow-y: auto; flex: 1;
      padding: 8px 0;
    }
    .apply-item {
      display: flex; align-items: center; gap: 14px;
      padding: 10px 24px;
      border-bottom: .5px solid var(--separator);
      transition: background .1s;
      cursor: pointer;
    }
    .apply-item:last-child { border-bottom: none; }
    .apply-item:hover { background: var(--surface2); }
    .apply-item input[type="checkbox"] {
      width: 16px; height: 16px; cursor: pointer;
      accent-color: var(--orange); flex-shrink: 0;
    }
    .apply-item-info { flex: 1; min-width: 0; }
    .apply-item-company { font-size: 13px; font-weight: 600; display: flex; align-items: center; gap: 8px; }
    .apply-item-role { font-size: 12px; color: var(--text-sec); }
    .apply-item-num { font-size: 11px; color: var(--text-ter); font-family: var(--font-mono); }
    .apply-item-report { font-size: 11px; color: var(--link); text-decoration: none; opacity: .8; }
    .apply-item-report:hover { opacity: 1; }
    .modal-footer {
      padding: 16px 24px;
      border-top: .5px solid var(--separator);
      display: flex; align-items: center; justify-content: flex-end; gap: 10px;
      flex-shrink: 0;
      background: var(--surface2);
      border-radius: 0 0 var(--r-xl) var(--r-xl);
    }
    .modal-empty {
      padding: 40px 24px; text-align: center;
      color: var(--text-ter); font-size: 13px;
    }

    /* ── Per-row apply button ── */
    .btn-row-apply {
      display: inline-flex; align-items: center; gap: 4px;
      padding: 3px 10px;
      font-size: 11px; font-weight: 600; font-family: var(--font);
      border-radius: 6px; border: .5px solid rgba(212,168,67,.4);
      background: rgba(212,168,67,.1); color: var(--orange);
      cursor: pointer; white-space: nowrap;
      transition: background .15s, opacity .15s;
    }
    .btn-row-apply:hover { background: rgba(212,168,67,.2); }

    /* ── Per-row open URL button ── */
    .btn-row-open {
      display: inline-flex; align-items: center; gap: 3px;
      padding: 3px 8px;
      font-size: 11px; font-weight: 600; font-family: var(--font);
      border-radius: 6px; border: .5px solid rgba(107,140,175,.35);
      background: rgba(107,140,175,.1); color: var(--link);
      cursor: pointer; white-space: nowrap;
      transition: background .15s, opacity .15s;
      text-decoration: none;
      margin-right: 4px;
    }
    .btn-row-open:hover { background: rgba(107,140,175,.2); }
    .btn-row-open.disabled { opacity: .35; cursor: not-allowed; }

    /* ── Comp cell ── */
    .td-comp {
      font-family: var(--font-mono);
      font-size: 11.5px;
      color: var(--text-sec);
      white-space: nowrap;
      letter-spacing: -.01em;
    }
    .td-comp.high {
      color: var(--green);
      font-weight: 600;
    }
    .td-comp.premium {
      color: var(--yellow);
      font-weight: 600;
    }
    .comp-tier {
      display: inline-block;
      width: 6px; height: 6px;
      border-radius: 50%;
      margin-right: 6px;
      vertical-align: 1px;
    }
    .comp-tier.premium { background: var(--yellow); box-shadow: 0 0 4px var(--yellow); }
    .comp-tier.high { background: var(--green); }
    .comp-tier.unknown { background: var(--text-ter); }

    /* (today-panel + today-cell + today-* selectors removed in the
       Linear-clean redesign — the page header replaced them. The
       backing JS still updates hidden #today-* spans for script
       compat, but no visual treatment is needed.) */

    /* ── Money filter pill ── tinted but not gaudy */
    .filter-pill.money {
      background: rgba(255,214,10,.10);
      border-color: rgba(255,214,10,.28);
      color: var(--yellow);
      font-weight: 700;
    }
    .filter-pill.money:hover { background: rgba(255,214,10,.16); color: var(--yellow); }
    .filter-pill.money.active {
      background: linear-gradient(180deg, color-mix(in srgb, var(--yellow) 92%, white 8%), var(--yellow));
      color: #1a1a1a;
      border-color: transparent;
      box-shadow: var(--edge-sheen), 0 4px 12px rgba(255,214,10,.30);
    }
    .gmail-dot {
      width: 7px; height: 7px;
      border-radius: 50%;
      background: var(--green);
      box-shadow: 0 0 6px var(--green);
      animation: pulse 2.5s ease-in-out infinite;
    }
    @keyframes pulse { 0%,100% { opacity: 1; } 50% { opacity: .4; } }

    /* ── Page-load reveal — staggered fade-up for elements that wear
       the .reveal class. Each card animates in 60ms after the previous,
       so the stat band assembles itself top-down without feeling like
       a JS-driven cascade. The :nth-child overrides handle the stagger
       inside common parents (.stats); freeform reveals can set
       --reveal-delay inline. */
    @keyframes hl-reveal {
      from { opacity: 0; transform: translateY(10px); }
      to   { opacity: 1; transform: translateY(0); }
    }
    .reveal {
      opacity: 0;
      animation: hl-reveal 600ms cubic-bezier(0.16, 1, 0.30, 1) forwards;
      animation-delay: var(--reveal-delay, 0ms);
    }
    .stats > .reveal:nth-child(1) { --reveal-delay:  60ms; }
    .stats > .reveal:nth-child(2) { --reveal-delay: 120ms; }
    .stats > .reveal:nth-child(3) { --reveal-delay: 180ms; }
    .stats > .reveal:nth-child(4) { --reveal-delay: 240ms; }
    @media (prefers-reduced-motion: reduce) {
      .reveal { animation: none; opacity: 1; }
    }

    /* ── Footer credit — subtle line beneath the layout. Just an
       attribution + source-code link; floats inside its own pill so
       it picks up the same capsule language as the rest of the chrome. */
    .built-by {
      max-width: 1280px;
      margin: 32px auto 24px;
      padding: 0 16px;
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 12px;
      font-size: 12px;
      color: var(--text-ter);
      letter-spacing: .01em;
    }
    .built-by-pill {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      padding: 7px 14px;
      background: var(--surface);
      border: 1px solid var(--separator2);
      border-radius: 999px;
      color: var(--text-sec);
      text-decoration: none;
      transition: background 200ms ease, border-color 200ms ease, color 200ms ease;
    }
    .built-by-pill:hover {
      background: var(--surface2);
      border-color: color-mix(in srgb, var(--accent) 38%, var(--separator2));
      color: var(--text);
    }
    .built-by-pill .built-by-dot {
      width: 6px; height: 6px;
      border-radius: 999px;
      background: var(--accent);
      box-shadow: 0 0 8px rgba(168,85,247,.55);
    }

    /* ── Layout — Linear-style: 1fr content + 280px sidebar.
       The 84px top reserve covers the floating header capsule (60px) +
       its 12px top margin + 12px breathing gap below it. */
    /* Single column since the tabbed HB layout (2026-06-12): the old right
       sidebar's sections live inside tabs now (Inbox, Apply Queue) or float
       (verification codes). */
    .layout {
      display: grid;
      grid-template-columns: minmax(0, 1fr);
      gap: 0;
      min-height: calc(100vh - 84px);
      max-width: 1280px;
      margin: 0 auto;
    }
    .main { padding: 0 32px 32px; min-width: 0; }
    .sidebar {
      border-left: 1px solid var(--separator2);
      display: flex; flex-direction: column;
      min-width: 0;
      padding: 8px 0;
    }
    @media (max-width: 980px) {
      .layout { grid-template-columns: 1fr; }
      .sidebar { border-left: none; border-top: 1px solid var(--separator2); }
    }

    /* ── Page header — title row with a subtle gradient on the title.
       Mirrors the reference's "second-line accent" gesture (where a key
       phrase shifts from white to the brand accent) without committing
       to a full hero. The gradient runs from --text into --accent so
       the eye lands on the brand color at the end of the word. */
    .page-header {
      display: flex; align-items: baseline; justify-content: space-between;
      gap: var(--space-4);
      padding: 28px 0 20px;
      margin-bottom: var(--space-4);
      border-bottom: 1px solid var(--separator2);
    }
    .page-title {
      font-family: var(--font-display);
      font-weight: 600;
      font-size: var(--t-display);
      font-variation-settings: "opsz" 96, "SOFT" 30;
      letter-spacing: -.022em;
      /* White → vivid-violet gradient with a 200% over-extended
         background so the keyframe animation can pan the violet stop
         across the text for a slow shimmer (12s cycle, almost
         imperceptible — but the eye notices when it stops). */
      background:
        linear-gradient(96deg,
          var(--text) 0%,
          #e9d8ff 30%,
          #c084fc 60%,
          #a855f7 100%);
      background-size: 200% 100%;
      background-position: 0% 50%;
      -webkit-background-clip: text;
      background-clip: text;
      -webkit-text-fill-color: transparent;
      color: transparent;
      animation: titleShimmer 12s ease-in-out infinite;
    }
    @keyframes titleShimmer {
      0%, 100% { background-position: 0% 50%; }
      50%      { background-position: 100% 50%; }
    }
    @media (prefers-reduced-motion: reduce) {
      .page-title { animation: none; }
    }
    .page-subtitle {
      font-size: var(--t-callout);
      color: var(--text-ter);
      font-variant-numeric: tabular-nums;
    }

    /* ── Stat strip — 4 module-style cards with vibrant icon tile +
       eyebrow + huge number. The icon tile is a 40px square with a
       saturated fill driven by --status-color, hosting a Unicode glyph
       in white. Hover gently lifts the card and brightens the tile —
       the page-load stagger fades each card in sequence so the band
       feels assembled, not dropped. */
    .stats {
      display: grid;
      grid-template-columns: repeat(4, 1fr);
      gap: 14px;
      margin-bottom: var(--space-6);
    }
    .stat-card {
      position: relative;
      background:
        radial-gradient(120% 80% at 0% 0%, color-mix(in srgb, var(--status-color, var(--accent)) 8%, transparent) 0%, transparent 60%),
        var(--bg-elevated);
      padding: 18px 20px 20px;
      cursor: pointer;
      transition:
        background 200ms ease,
        border-color 200ms ease,
        transform 200ms var(--ease-out),
        box-shadow 200ms var(--ease-out);
      border: 1px solid var(--separator2);
      border-radius: 16px;
      display: flex; flex-direction: column; gap: 14px;
      overflow: hidden;
      box-shadow: 0 1px 0 rgba(255,255,255,.03) inset, 0 1px 2px rgba(0,0,0,.18);
    }
    .stat-card:hover {
      background:
        radial-gradient(120% 80% at 0% 0%, color-mix(in srgb, var(--status-color, var(--accent)) 14%, transparent) 0%, transparent 60%),
        var(--surface);
      border-color: color-mix(in srgb, var(--status-color, var(--accent)) 32%, var(--separator2));
      transform: translateY(-2px);
      box-shadow:
        0 1px 0 rgba(255,255,255,.05) inset,
        0 12px 28px rgba(0,0,0,.28),
        0 0 16px color-mix(in srgb, var(--status-color, var(--accent)) 28%, transparent),
        0 0 32px color-mix(in srgb, var(--status-color, var(--accent)) 14%, transparent);
    }
    /* Active stat card — full violet ring (matches reference's "Home"
       pill recipe), the strongest signal that this card is filtering
       the table. Status-color drives the halo so each card glows in
       its own hue when active. */
    .stat-card.active {
      background:
        radial-gradient(120% 80% at 0% 0%, color-mix(in srgb, var(--status-color, var(--accent)) 22%, transparent) 0%, transparent 65%),
        var(--surface);
      border-color: color-mix(in srgb, var(--status-color, var(--accent)) 70%, transparent);
      box-shadow:
        0 1px 0 rgba(255,255,255,.06) inset,
        0 0 18px color-mix(in srgb, var(--status-color, var(--accent)) 50%, transparent),
        0 0 36px color-mix(in srgb, var(--status-color, var(--accent)) 22%, transparent),
        0 8px 24px rgba(0,0,0,.30);
    }
    .stat-card:focus-visible {
      outline: none;
      box-shadow:
        0 0 0 2px color-mix(in srgb, var(--status-color, var(--accent)) 60%, transparent),
        0 0 24px color-mix(in srgb, var(--status-color, var(--accent)) 30%, transparent);
    }
    .stat-bar { display: none; }
    /* Eyebrow row: vibrant icon tile + uppercase label */
    .stat-label {
      font-size: 11px;
      font-weight: 600;
      color: var(--text-ter);
      letter-spacing: .08em;
      text-transform: uppercase;
      display: flex;
      align-items: center;
      gap: 10px;
    }
    .stat-icon {
      width: 32px; height: 32px;
      border-radius: 9px;
      background: linear-gradient(160deg,
        color-mix(in srgb, var(--status-color, var(--accent)) 100%, white 0%) 0%,
        color-mix(in srgb, var(--status-color, var(--accent)) 78%, black 22%) 100%);
      display: inline-flex; align-items: center; justify-content: center;
      font-size: 16px;
      color: rgba(252,250,255,.97);
      flex-shrink: 0;
      box-shadow:
        inset 0 .5px 0 rgba(255,255,255,.30),
        0 6px 14px color-mix(in srgb, var(--status-color, var(--accent)) 32%, transparent);
      transition: transform 200ms var(--ease-out), box-shadow 200ms var(--ease-out);
    }
    .stat-card:hover .stat-icon {
      transform: scale(1.06);
      box-shadow:
        inset 0 .5px 0 rgba(255,255,255,.40),
        0 8px 18px color-mix(in srgb, var(--status-color, var(--accent)) 40%, transparent);
    }
    .stat-value {
      font-family: var(--font-display);
      font-variation-settings: "opsz" 96, "SOFT" 30;
      font-size: 48px;
      font-weight: 600;
      line-height: 1;
      letter-spacing: -.028em;
      color: var(--text);
      font-variant-numeric: tabular-nums;
    }
    @media (prefers-reduced-motion: reduce) {
      .stat-card:hover { transform: none; }
      .stat-card:hover .stat-icon { transform: none; }
    }
    @media (max-width: 900px) {
      .stats { grid-template-columns: repeat(2, 1fr); gap: 10px; }
      .stat-value { font-size: 38px; }
    }
    /* Legacy zero-state hero — kept hidden, replaced by page-header.
       (Selectors retained as no-ops so any leftover JS toggling them
       doesn't error; the hero card is no longer rendered.) */
    .stats-zero,
    .stats-zero-icon,
    .stats-zero-body,
    .stats-zero-title,
    .stats-zero-sub,
    .stats-zero-actions { display: none !important; }

    /* ── Section ── */
    .section-header {
      display: flex; align-items: center; gap: 8px;
      margin-bottom: 12px;
    }
    .section-title {
      font-size: 13px; font-weight: 600;
      color: var(--text-sec);
      text-transform: uppercase;
      letter-spacing: .06em;
    }
    .badge-count {
      font-size: 11px; font-weight: 600;
      padding: 1px 7px; border-radius: 20px;
      background: var(--surface3);
      color: var(--text-ter);
    }

    /* ── Search + filter bar ── */
    .controls {
      display: flex; align-items: center; gap: 8px;
      margin-bottom: 12px;
      flex-wrap: wrap;
    }
    .search-wrap {
      position: relative; flex: 1; min-width: 180px;
    }
    .search-icon {
      position: absolute; left: 10px; top: 50%; transform: translateY(-50%);
      color: var(--text-ter); font-size: 14px; pointer-events: none;
    }
    .search-input {
      width: 100%; padding: 7px 12px 7px 32px;
      font-size: 13px; font-family: var(--font);
      background: var(--surface);
      border: .5px solid var(--separator2);
      border-radius: var(--r-sm);
      color: var(--text);
      outline: none;
      transition: border-color .15s, box-shadow .15s;
    }
    .search-input::placeholder { color: var(--text-ter); }
    .search-input:focus {
      border-color: var(--link);
      box-shadow: 0 0 0 3px var(--accent-ring);
    }
    /* ── Segmented control — single rounded container, hairline dividers.
       Replaces the previous 6-pill scatter. Skill ban: no pill shapes
       on everything. */
    /* ── Filter pills — proper standalone capsules instead of an
       attached row inside a single bordered container. Each pill floats
       on its own surface; the active pill picks up the oxblood-tinted
       fill so the selection stands out without an underline-cheat. */
    .filter-pills {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
      max-width: 100%;
    }
    .filter-pill {
      padding: 7px 14px;
      min-height: 32px;
      font-size: var(--t-subhead);
      font-weight: 500;
      font-family: var(--font);
      border: 1px solid var(--separator2);
      background: var(--surface);
      color: var(--text-sec);
      cursor: pointer;
      transition: background 120ms ease, color 120ms ease, border-color 120ms ease;
      letter-spacing: -.003em;
      white-space: nowrap;
      border-radius: 999px;
    }
    .filter-pill:hover {
      background: var(--surface2);
      color: var(--text);
      border-color: color-mix(in srgb, var(--accent) 22%, var(--hairline-2));
      box-shadow: 0 0 12px rgba(168,85,247,.18);
    }
    .filter-pill:focus-visible { outline: 2px solid var(--accent-ring); outline-offset: 2px; }
    /* Active filter pill — direct port of the reference's "Home" treatment.
       Inset darker fill, vivid violet hairline, layered violet bloom
       (14px inner halo + 28px outer halo) so the glow reads as a soft
       ring around the pill rather than a billboard glow. */
    .filter-pill.active {
      background: var(--bg);
      color: var(--text);
      border-color: color-mix(in srgb, var(--accent) 70%, transparent);
      box-shadow:
        0 0 14px rgba(168,85,247,.50),
        0 0 28px rgba(192,132,252,.22),
        inset 0 1px 0 rgba(255,255,255,.04);
    }
    /* The "money" filter keeps a small champagne tint to flag the only
       monetary filter — but no longer a colored pill island. */
    .filter-pill.money.active {
      box-shadow: inset 0 -2px 0 var(--yellow);
      color: var(--text);
    }

    /* ── Table — solid surface, single border, no glass.
       overflow-x: auto (not hidden) — on narrow windows the columns
       overflow and must scroll sideways; hidden just amputated them. */
    .table-card {
      background: var(--bg-elevated);
      border-radius: var(--r-md);
      border: 1px solid var(--separator2);
      overflow-x: auto;
      overflow-y: hidden;
    }
    table { width: 100%; border-collapse: collapse; }
    .table-card table { min-width: 880px; }
    thead th {
      padding: 11px 16px;
      text-align: left;
      font-size: var(--t-caption); font-weight: 600;
      color: var(--text-ter);
      text-transform: uppercase;
      letter-spacing: .055em;
      background: var(--surface);
      border-bottom: 1px solid var(--separator2);
      white-space: nowrap;
      cursor: pointer;
      user-select: none;
      /* NOT sticky: a sticky thead inside the card used to ride down over
         the first rows on page scroll, hiding them under a "banner". */
      transition: color 120ms ease;
    }
    thead th:hover { color: var(--text-sec); }
    thead th .sort-arrow { margin-left: 4px; opacity: .5; }
    tbody tr {
      border-bottom: .5px solid var(--hairline);
      transition: background var(--dur-fast) var(--ease-out);
      cursor: pointer;
    }
    tbody tr:last-child { border-bottom: none; }
    /* Subtle violet wash on hover so the row picks up the same hue
       as the rest of the active-state system. The base alpha is low
       enough that it never competes with the data inside the row. */
    tbody tr:hover { background: rgba(168,85,247,.06); }
    tbody tr.followup-row { background: rgba(212,168,67,.04); box-shadow: inset 2px 0 0 var(--orange); }
    tbody tr.followup-row:hover { background: rgba(212,168,67,.08); }
    td {
      padding: 12px 16px;
      font-size: var(--t-subhead);
      vertical-align: middle;
    }
    .td-num { color: var(--text-ter); font-size: var(--t-caption); font-family: var(--font-mono); font-variant-numeric: tabular-nums; }
    .apps-count { color: var(--text-ter); font-size: var(--t-caption); font-family: var(--font-mono); align-self: center; margin-left: 2px; }
    .hb-edit-l { display: block; font-size: 11px; color: var(--text-ter); margin-top: 8px; }
    .hb-edit-l input, .hb-edit-l select, .hb-edit-l textarea {
      display: block; width: 100%; margin-top: 3px; background: var(--surface); color: var(--text);
      border: 1px solid var(--separator2); border-radius: 8px; padding: 6px 8px; font-size: 13px; font-family: inherit; box-sizing: border-box; }
    .td-company { font-weight: 600; display: flex; align-items: center; gap: var(--space-2); letter-spacing: -.01em; }
    .company-avatar {
      width: 26px; height: 26px; border-radius: var(--r-xs);
      background: var(--surface3);
      display: flex; align-items: center; justify-content: center;
      font-size: var(--t-caption); font-weight: 700;
      box-shadow: var(--edge-sheen);
      flex-shrink: 0;
      color: var(--text-sec);
    }
    .td-role { color: var(--text-sec); font-size: 12px; }
    .td-date { color: var(--text-ter); font-size: 11px; font-family: var(--font-mono); white-space: nowrap; }
    .td-notes { color: var(--text-ter); font-size: 11px; max-width: 220px; line-height: 1.4; }
    .td-actions { text-align: right; }

    /* ── Status badges ── borderless capsule with leading dot */
    .status-badge {
      display: inline-flex; align-items: center; gap: 6px;
      padding: 3px 10px 3px 8px; border-radius: var(--r-pill);
      font-size: var(--t-caption); font-weight: 600;
      letter-spacing: -.005em;
      white-space: nowrap;
      cursor: pointer;
      transition: filter var(--dur-fast) var(--ease-out),
                  transform var(--dur-fast) var(--ease-spring);
      position: relative;
    }
    .status-badge:hover { filter: brightness(1.15); }
    .status-badge::before {
      content: '';
      width: 5px; height: 5px; border-radius: 50%;
      background: currentColor;
      box-shadow: 0 0 6px currentColor;
    }
    .s-evaluated { color: var(--text-sec); background: rgba(255,255,255,.06); }
    .s-applied   { color: var(--blue);     background: var(--blue-bg); }
    .s-responded { color: var(--cyan);     background: var(--cyan-bg); }
    .s-interview { color: var(--yellow);   background: var(--yellow-bg); }
    .s-offer     { color: var(--green);    background: var(--green-bg); }
    .s-rejected  { color: var(--red);      background: var(--red-bg); }
    .s-discarded { color: var(--text-ter); background: rgba(255,255,255,.04); }
    .s-skip      { color: var(--purple);   background: var(--purple-bg); }

    /* ── Follow-up tag ── */
    .followup-tag {
      display: inline-flex; align-items: center; gap: 4px;
      margin-left: 6px;
      padding: 2px 6px; border-radius: 10px;
      font-size: 10px; font-weight: 700;
      color: var(--orange);
      background: var(--orange-bg);
      border: .5px solid rgba(212,168,67,.25);
      animation: pulse 2s ease-in-out infinite;
    }

    /* ── Score pill ── tighter, borderless */
    .score {
      display: inline-block;
      padding: 3px 10px; border-radius: var(--r-pill);
      font-size: var(--t-footnote); font-weight: 700;
      letter-spacing: -.01em;
      font-variant-numeric: tabular-nums;
    }
    .score-high { color: var(--green);  background: var(--green-bg); }
    .score-mid  { color: var(--yellow); background: var(--yellow-bg); }
    .score-low  { color: var(--red);    background: var(--red-bg); }

    /* ── Age badge ── */
    .age-badge {
      font-size: 11px; font-variant-numeric: tabular-nums;
      color: var(--text-ter);
    }
    .age-badge.stale { color: var(--orange); font-weight: 600; }

    /* ── Empty + loading states ── */
    .empty {
      padding: 72px 24px;
      text-align: center;
    }
    .empty-icon {
      font-size: 40px; margin-bottom: var(--space-3); opacity: .55;
      filter: drop-shadow(0 4px 10px rgba(0,0,0,.30));
    }
    .empty-title {
      font-size: var(--t-headline); font-weight: 700; letter-spacing: -.018em;
      margin-bottom: var(--space-1);
    }
    .empty-sub { font-size: var(--t-subhead); color: var(--text-sec); line-height: 1.5; }

    .loading-row td { padding: 40px; text-align: center; }
    .spinner {
      display: inline-block; width: 16px; height: 16px;
      border: 2px solid var(--separator2);
      border-top-color: var(--link);
      border-radius: 50%;
      animation: spin .6s linear infinite;
    }
    @keyframes spin { to { transform: rotate(360deg); } }

    /* ── Sidebar — clean panels, no dotted hairlines, refined headers. */
    .sidebar-section {
      padding: 18px 20px;
      border-top: 1px solid var(--separator2);
    }
    .sidebar-section:first-child { border-top: none; }
    .sidebar-title {
      font-size: var(--t-caption);
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: .065em;
      color: var(--text-ter);
      margin-bottom: 14px;
      display: flex; align-items: center; justify-content: space-between;
    }
    .sidebar-refresh {
      background: transparent;
      border: 1px solid var(--separator2);
      color: var(--text-sec);
      font-size: var(--t-caption);
      font-family: var(--font);
      font-weight: 500;
      letter-spacing: .02em;
      cursor: pointer;
      padding: 3px 8px;
      border-radius: var(--r-xs);
      transition: background 120ms ease, color 120ms ease, border-color 120ms ease;
      text-transform: none;
    }
    .sidebar-refresh:hover { background: var(--surface); color: var(--text); border-color: var(--hairline-2); }

    /* ── Gmail connect card — flat, NOT a centered pitch box. */
    .gmail-connect-card {
      background: var(--surface);
      border: 1px solid var(--separator2);
      border-radius: var(--r-md);
      padding: 14px;
    }
    .gmail-connect-card p { font-size: 12px; color: var(--text-sec); margin-bottom: 10px; line-height: 1.5; }
    .gmail-setup-notice {
      font-size: 11px; color: var(--text-ter); margin-top: 8px; line-height: 1.4;
    }
    .gmail-setup-notice code {
      font-family: var(--font-mono); background: var(--surface3);
      padding: 1px 4px; border-radius: 3px; font-size: 10px;
    }

    /* ── Gmail signals ── */
    .signal-card {
      background: var(--surface2);
      border-radius: var(--r-md);
      padding: 12px;
      margin-bottom: 8px;
      border: .5px solid var(--separator2);
      transition: background .15s;
    }
    .signal-card:hover { background: var(--surface3); }
    .signal-header {
      display: flex; align-items: flex-start; justify-content: space-between; gap: 8px;
      margin-bottom: 6px;
    }
    .signal-company { font-size: 13px; font-weight: 600; }
    .signal-type {
      font-size: 10px; font-weight: 700;
      padding: 2px 7px; border-radius: 10px;
      flex-shrink: 0;
      border: .5px solid;
    }
    .signal-interview { color: var(--yellow); background: var(--yellow-bg); border-color: rgba(255,214,10,.25); }
    .signal-rejected  { color: var(--red);    background: var(--red-bg);    border-color: rgba(255,69,58,.25); }
    .signal-received  { color: var(--blue);   background: var(--blue-bg);   border-color: rgba(107,140,175,.25); }
    .signal-subject { font-size: 11px; color: var(--text-sec); margin-bottom: 4px; line-height: 1.4; }
    .signal-snippet { font-size: 11px; color: var(--text-ter); margin-bottom: 8px; line-height: 1.4; }
    .signal-actions { display: flex; gap: 6px; flex-wrap: wrap; }
    .signal-btn {
      padding: 4px 10px;
      font-size: 11px; font-weight: 600; font-family: var(--font);
      border-radius: 6px; border: none; cursor: pointer;
      transition: opacity .15s;
    }
    .signal-btn:hover { opacity: .8; }
    .signal-btn-confirm { background: var(--accent); color: #fff; }
    .signal-btn-dismiss { background: var(--surface3); color: var(--text-sec); }

    /* ── Verification codes ── */
    .signal-verification { color: var(--purple); background: var(--purple-bg); border-color: rgba(191,90,242,.25); }
    .signal-unknown { color: var(--orange); background: var(--orange-bg, rgba(255,159,10,.12)); border-color: rgba(255,159,10,.25); }
    .vcode-card {
      background: var(--surface2); border-radius: var(--r-md);
      padding: 12px; margin-bottom: 8px;
      border: .5px solid rgba(191,90,242,.25);
      position: relative;
    }
    .vcode-company { font-size: 12px; font-weight: 600; color: var(--text); }
    .vcode-value {
      font-size: 28px; font-weight: 700; font-family: var(--font-mono);
      color: var(--purple); letter-spacing: .18em; margin: 6px 0;
    }
    .vcode-meta { font-size: 11px; color: var(--text-ter); }
    .vcode-copy {
      position: absolute; top: 10px; right: 10px;
      background: var(--surface3); border: none; color: var(--text-sec);
      padding: 4px 10px; border-radius: 6px; font-size: 11px;
      cursor: pointer; font-family: var(--font);
    }
    .vcode-copy:hover { color: var(--text); background: var(--purple-bg); }
    .vcode-copy.copied { color: var(--green); }
    .vcode-expire { font-size: 10px; color: var(--orange); font-weight: 600; }
    .vcode-link {
      font-size: 11px; color: var(--link); word-break: break-all;
      display: block; margin-top: 4px;
    }

    /* ── Auto-apply ── */
    /* Auto-apply (Playwright form-filling) — secondary CTA, aubergine
       solid, no gradient. Distinguishes from primary oxblood "Open &
       Mark Applied" without leaving the heritage palette. */
    .btn-auto-apply {
      background: var(--purple);
      color: rgba(245,235,225,.96);
      font-weight: 500;
      border-color: rgba(0,0,0,.20);
    }
    .btn-auto-apply:hover { background: #9a82b3; }
    .btn-auto-apply:active { background: #7d6594; }

    /* Autopilot toggle — when active, switches to a brass-warm sage
       gradient (the only place green appears in the brand). The pulse
       slows to 4s — a luxury "running quietly", not a tech alarm. */
    .btn-autopilot {
      background: var(--surface3); color: var(--text-sec);
      font-weight: 600; transition: all var(--dur-med) var(--ease-glide, var(--ease-out));
    }
    .btn-autopilot:hover { opacity: .85; }
    .btn-autopilot.active {
      background:
        radial-gradient(circle at 30% 0%, rgba(255,245,225,.22), transparent 55%),
        linear-gradient(135deg, #6e9b5b 0%, #4d7240 100%);
      color: rgba(250,246,240,.98);
      border-color: rgba(0,0,0,.18);
      box-shadow:
        inset 0 .5px 0 rgba(255,245,225,.20),
        0 0 14px rgba(110,155,91,.42),
        0 0 22px rgba(201,168,106,.16);
      animation: autopilot-glow 4s ease-in-out infinite;
    }
    @keyframes autopilot-glow {
      0%,100% { box-shadow: inset 0 .5px 0 rgba(255,245,225,.20), 0 0 14px rgba(110,155,91,.42), 0 0 22px rgba(201,168,106,.16); }
      50%     { box-shadow: inset 0 .5px 0 rgba(255,245,225,.24), 0 0 22px rgba(110,155,91,.58), 0 0 32px rgba(201,168,106,.26); }
    }
    /* Autopilot status bar — pulled into the midnight-velvet system.
       The "running" pulse on the dot communicates state; the soft
       violet wash + thin violet border tie it to the rest of the
       active-state language. */
    .autopilot-bar {
      display: none;
      background:
        radial-gradient(140% 110% at 0% 0%, rgba(168,85,247,.10) 0%, transparent 60%),
        var(--surface);
      border: 1px solid color-mix(in srgb, var(--accent) 32%, var(--separator2));
      border-radius: 14px;
      padding: 12px 18px;
      margin-bottom: 16px;
      align-items: center; gap: 12px;
      box-shadow:
        0 1px 0 rgba(255,255,255,.05) inset,
        0 0 16px rgba(168,85,247,.16);
    }
    .autopilot-bar.show { display: flex; }
    .autopilot-bar-dot {
      width: 8px; height: 8px; border-radius: 50%;
      background: var(--accent); flex-shrink: 0;
      box-shadow: 0 0 8px var(--accent), 0 0 14px rgba(168,85,247,.55);
      animation: pulse 2s ease-in-out infinite;
    }
    .autopilot-bar-text { flex: 1; }
    .autopilot-bar-title { font-size: 13px; font-weight: 600; color: var(--link); }
    .autopilot-bar-sub { font-size: 11px; color: var(--text-sec); margin-top: 2px; }
    .autopilot-bar-stats {
      display: flex; gap: 14px; font-size: 12px; font-family: var(--font-mono);
      color: var(--text-sec);
    }
    .autopilot-bar-stats span { color: var(--link); font-weight: 700; }
    /* Pipeline status pill — a slim glass capsule above the page header.
       Picks up the same violet halo when running, mutes to a quiet
       hairline when idle. */
    .pipeline-bar {
      display: flex; align-items: center; gap: var(--space-3);
      padding: 9px 16px; margin-bottom: var(--space-3);
      background: var(--mat-thin);
      backdrop-filter: blur(20px) saturate(180%);
      -webkit-backdrop-filter: blur(20px) saturate(180%);
      border: .5px solid var(--hairline);
      border-radius: var(--r-pill);
      font-size: var(--t-footnote); color: var(--text-sec);
      box-shadow: var(--edge-sheen);
    }
    .pipeline-bar-dot {
      width: 7px; height: 7px; border-radius: 50%;
      background: var(--accent); flex-shrink: 0;
      box-shadow: 0 0 8px currentColor;
      color: var(--accent);
    }
    .pipeline-bar-dot.idle { background: var(--text-ter); color: transparent; box-shadow: none; }
    .pipeline-bar-dot.running { animation: pulse 1.5s ease-in-out infinite; }
    .pipeline-bar-label { font-weight: 700; color: var(--link); letter-spacing: -.005em; }
    .pipeline-bar-label.idle { color: var(--text-sec); }
    .pipeline-bar-next { margin-left: auto; color: var(--text-ter); font-family: var(--font-mono); font-size: var(--t-caption); }
    .auto-apply-overlay {
      position: fixed; inset: 0;
      background: rgba(0,0,0,.85);
      backdrop-filter: blur(12px);
      -webkit-backdrop-filter: blur(12px);
      z-index: 6000;
      display: none; align-items: center; justify-content: center;
      padding: 24px;
    }
    .auto-apply-overlay.active { display: flex; }
    .auto-apply-panel {
      background: var(--bg-elevated);
      border: .5px solid var(--separator2);
      border-radius: var(--r-xl);
      box-shadow: var(--shadow-lg);
      width: 100%; max-width: 520px;
      padding: 28px;
    }
    .aa-title { font-size: 18px; font-weight: 700; margin-bottom: 16px; display: flex; align-items: center; gap: 10px; }
    .aa-current {
      background: var(--surface2); border-radius: var(--r-md);
      padding: 14px; margin-bottom: 16px;
    }
    .aa-current-company { font-size: 14px; font-weight: 600; }
    .aa-current-step { font-size: 12px; color: var(--purple); margin-top: 4px; }
    .aa-progress {
      height: 4px; background: var(--surface3); border-radius: 2px;
      margin-bottom: 16px; overflow: hidden;
    }
    .aa-progress-bar {
      height: 100%; background: linear-gradient(90deg, var(--purple), var(--accent));
      border-radius: 2px; transition: width .3s;
    }
    .aa-log {
      max-height: 200px; overflow-y: auto;
      font-size: 12px; font-family: var(--font-mono);
      color: var(--text-sec); line-height: 1.6;
    }
    .aa-log-ok { color: var(--green); }
    .aa-log-err { color: var(--red); }
    .aa-log-skip { color: var(--orange); }
    .aa-actions { margin-top: 16px; display: flex; gap: 10px; justify-content: flex-end; }

    /* Autopilot activity log panel */
    .autopilot-log-panel {
      background: var(--surface);
      border: .5px solid var(--separator2);
      border-radius: var(--r-lg);
      padding: 14px 18px;
      margin-bottom: 16px;
    }
    .ap-log-entry {
      display: flex; align-items: center; gap: 10px;
      padding: 4px 0;
      border-bottom: .5px solid var(--separator);
    }
    .ap-log-entry:last-child { border-bottom: none; }
    .ap-log-ts { font-size: 10px; color: var(--text-ter); font-family: var(--font-mono); min-width: 52px; }
    .ap-log-icon { font-size: 12px; min-width: 16px; text-align: center; }
    .ap-log-company { font-size: 12px; font-weight: 600; color: var(--text); flex: 1; }
    .ap-log-role { font-size: 11px; color: var(--text-sec); flex: 2; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .ap-log-status { font-size: 10px; font-weight: 700; padding: 1px 6px; border-radius: 8px; white-space: nowrap; }
    .ap-log-applied { color: var(--green); background: var(--green-bg); }
    .ap-log-failed { color: var(--red); background: var(--red-bg); }
    .ap-log-skipped { color: var(--orange); background: var(--orange-bg); }
    .ap-log-crash { color: var(--red); background: var(--red-bg); }

    /* ── Pipeline sidebar section ── */
    .pipeline-item {
      display: flex; align-items: center; gap: 10px;
      padding: 7px 0;
      border-bottom: .5px solid var(--separator);
    }
    .pipeline-item:last-child { border-bottom: none; }
    .pipeline-dot {
      width: 6px; height: 6px; border-radius: 50%; flex-shrink: 0;
    }
    .dot-pending { background: var(--accent); box-shadow: 0 0 5px var(--accent); }
    .dot-done    { background: var(--surface3); }
    .pipeline-url {
      flex: 1; font-size: 11px; color: var(--text-ter);
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    }

    /* ── Manual Apply Queue sidebar section ── */
    .mq-item {
      display: flex; flex-direction: column; gap: 4px;
      padding: 8px 0;
      border-bottom: .5px solid var(--separator);
    }
    .mq-item:last-child { border-bottom: none; }
    .mq-header { display: flex; align-items: center; gap: 6px; }
    .mq-company { font-size: 13px; font-weight: 600; color: var(--text); flex: 1; }
    .mq-score { font-size: 11px; color: var(--text-ter); }
    .mq-role { font-size: 11px; color: var(--text-sec); line-height: 1.3; }
    .mq-reason {
      font-size: 10px; font-weight: 600; letter-spacing: .04em;
      color: var(--orange); text-transform: uppercase;
    }
    .mq-actions { display: flex; align-items: center; gap: 6px; margin-top: 2px; flex-wrap: wrap; }
    .mq-link {
      font-size: 11px; color: var(--link); text-decoration: none;
      padding: 2px 6px; border-radius: 4px;
      border: .5px solid rgba(107,140,175,.25);
      white-space: nowrap;
      transition: background .15s;
    }
    .mq-link:hover { background: rgba(107,140,175,.1); }
    .mq-done-btn {
      font-size: 11px; color: var(--green); cursor: pointer;
      padding: 2px 8px; border-radius: 4px;
      border: .5px solid rgba(110,155,91,.25);
      background: none; white-space: nowrap;
      transition: background .15s;
      margin-left: auto;
    }
    .mq-done-btn:hover { background: rgba(110,155,91,.12); }
    #manual-queue-section { display: none; }

    /* ── Onboarding modal ── */
    .onboard-modal {
      display: none; position: fixed; inset: 0; z-index: 9000;
      background: radial-gradient(ellipse at center, rgba(107,140,175,.08), rgba(0,0,0,.78) 70%);
      backdrop-filter: blur(20px) saturate(140%);
      -webkit-backdrop-filter: blur(20px) saturate(140%);
      align-items: center; justify-content: center; padding: 20px;
    }
    .onboard-modal.open { display: flex; }
    .onboard-box {
      position: relative;
      /* Liquid-glass surface: translucent base + saturate boost so the backdrop
         picks up subtle color from anything behind it */
      background: linear-gradient(180deg, rgba(40,40,42,.85) 0%, rgba(28,28,30,.85) 100%);
      backdrop-filter: blur(40px) saturate(180%);
      -webkit-backdrop-filter: blur(40px) saturate(180%);
      border: .5px solid rgba(255,255,255,.12);
      border-radius: var(--r-xl);
      box-shadow:
        0 24px 60px rgba(0,0,0,.55),
        0 1px 0 rgba(255,255,255,.06) inset,
        0 0 0 1px rgba(255,255,255,.02) inset;
      width: 100%; max-width: 580px;
      max-height: 90vh; overflow-y: auto;
      padding: 28px;
      isolation: isolate;
    }
    /* Prismatic edge — a faint conic-gradient ring around the modal */
    .onboard-box::before {
      content: '';
      position: absolute; inset: -1px; border-radius: inherit;
      padding: 1px;
      background: conic-gradient(from 180deg at 50% 50%,
        rgba(107,140,175,.45),
        rgba(138,111,166,.40),
        rgba(191,90,242,.35),
        rgba(182,85,103,.35),
        rgba(212,168,67,.35),
        rgba(110,155,91,.40),
        rgba(107,140,175,.45));
      -webkit-mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0);
      -webkit-mask-composite: xor; mask-composite: exclude;
      opacity: .55;
      pointer-events: none;
      z-index: -1;
    }
    .onboard-header {
      display: flex; align-items: flex-start; justify-content: space-between; gap: 12px;
      margin-bottom: 20px;
    }
    .onboard-title { font-size: 20px; font-weight: 700; letter-spacing: -.02em; line-height: 1.2; }
    .onboard-sub { font-size: 13px; color: var(--text-sec); margin-top: 4px; }
    .onboard-close {
      background: var(--surface3); border: none; border-radius: 50%;
      width: 28px; height: 28px; font-size: 14px;
      color: var(--text-sec); cursor: pointer; flex-shrink: 0;
      display: flex; align-items: center; justify-content: center;
    }
    .drop-zone {
      border: 1.5px dashed var(--separator2);
      border-radius: var(--r-lg);
      padding: 32px 20px;
      text-align: center;
      cursor: pointer;
      transition: border-color .15s, background .15s;
      margin-bottom: 16px;
      position: relative;
    }
    .drop-zone.drag-over { border-color: var(--link); background: var(--accent-bg); }
    /* Keyboard users can tab the file input — but it has opacity:0, so without
       this the focus ring is invisible. Project the ring onto the parent. */
    .drop-zone:focus-within {
      outline: 2px solid var(--accent);
      outline-offset: 2px;
      border-color: var(--link);
    }
    .drop-zone input[type="file"] {
      position: absolute; inset: 0; opacity: 0; cursor: pointer;
    }
    .drop-icon { font-size: 32px; margin-bottom: 10px; opacity: .5; }
    .drop-label { font-size: 13px; font-weight: 600; margin-bottom: 4px; }
    .drop-hint { font-size: 11px; color: var(--text-ter); }
    .onboard-divider {
      display: flex; align-items: center; gap: 10px;
      font-size: 11px; color: var(--text-ter); margin: 12px 0;
    }
    .onboard-divider::before, .onboard-divider::after {
      content: ''; flex: 1; height: .5px; background: var(--separator);
    }
    .onboard-textarea {
      width: 100%; min-height: 160px; resize: vertical;
      background: var(--surface2); border: .5px solid var(--separator2);
      border-radius: var(--r-md); padding: 12px;
      color: var(--text); font-family: var(--font-mono); font-size: 12px;
      line-height: 1.6; outline: none;
      transition: border-color .15s;
    }
    .onboard-textarea:focus { border-color: var(--link); }
    .onboard-actions { display: flex; gap: 10px; margin-top: 16px; }
    .onboard-actions .btn { flex: 1; justify-content: center; }
    .onboard-result {
      background: var(--surface2); border-radius: var(--r-md);
      padding: 16px; margin-top: 16px;
      border: .5px solid var(--separator2);
      display: none;
    }
    .onboard-result.show { display: block; }
    .onboard-result-title { font-size: 12px; font-weight: 600; margin-bottom: 10px; color: var(--green); }
    .onboard-field { font-size: 12px; color: var(--text-sec); margin-bottom: 4px; }
    .onboard-field strong { color: var(--text); }
    .onboard-tags { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 4px; }
    .onboard-tag {
      font-size: 10px; padding: 2px 8px; border-radius: 10px;
      background: var(--accent-bg); color: var(--link);
      border: .5px solid rgba(107,140,175,.25);
    }
    .onboard-spinner { display: none; }
    .onboard-spinner.show { display: inline-block; }

    /* ── Wizard step machinery ──────────────────────────────────────── */
    .wiz-steps {
      display: flex; align-items: center; gap: 6px; margin: 0 0 18px;
      font-size: 11px; color: var(--text-ter);
    }
    .wiz-dot {
      width: 22px; height: 22px; border-radius: 50%;
      background: var(--surface3); color: var(--text-ter);
      display: inline-flex; align-items: center; justify-content: center;
      font-weight: 600; font-size: 11px; flex-shrink: 0;
      transition: background .25s, color .25s, box-shadow .25s, transform .2s;
      position: relative;
    }
    /* Prismatic glow on the active step */
    .wiz-dot.active {
      background: linear-gradient(135deg, #0a84ff, #5e5ce6 45%, #bf5af2);
      color: #fff;
      box-shadow:
        0 0 0 3px rgba(107,140,175,.15),
        0 0 14px rgba(138,111,166,.45),
        0 0 28px rgba(191,90,242,.18);
      transform: scale(1.08);
    }
    .wiz-dot.done {
      background: linear-gradient(135deg, #30d158, #34c759);
      color: #fff;
      box-shadow: 0 0 0 2px rgba(110,155,91,.18);
    }
    .wiz-dot-line { flex: 1; height: 1px; background: var(--separator); }
    .wiz-step { display: none; }
    /* Spring-eased slide-up + fade. ~360ms with overshoot curve so each step
       feels like a card snapping into place rather than a fade. The
       cubic-bezier(.22,1,.36,1) is the Apple-standard "expressive" easing. */
    .wiz-step.active {
      display: block;
      animation: wiz-slide .36s cubic-bezier(.22,1,.36,1);
    }
    @keyframes wiz-slide {
      from { opacity: 0; transform: translateY(14px); filter: blur(2px); }
      60%  { opacity: 1; filter: blur(0); }
      to   { opacity: 1; transform: translateY(0);    filter: blur(0); }
    }
    @media (prefers-reduced-motion: reduce) {
      .wiz-step.active { animation: none; }
    }
    .wiz-label {
      display: block; font-size: 11px; font-weight: 600;
      color: var(--text-sec); text-transform: uppercase; letter-spacing: .04em;
      margin: 14px 0 6px;
    }
    .wiz-hint {
      font-size: 11px; color: var(--text-ter); margin: 4px 0 8px;
    }
    .wiz-count {
      display: inline-block; margin-left: 8px; padding: 1px 8px;
      font-size: 10px; font-weight: 600; letter-spacing: .02em;
      color: var(--text-ter); background: var(--surface2);
      border: .5px solid var(--separator2); border-radius: 999px;
      transition: color .15s, border-color .15s, background .15s;
    }
    .wiz-count.has-selection {
      color: var(--link); border-color: rgba(201,168,106,.45);
      background: rgba(201,168,106,.10);
    }
    .wiz-input, .wiz-textarea {
      width: 100%;
      background: var(--surface2); border: .5px solid var(--separator2);
      border-radius: var(--r-md); padding: 9px 12px;
      color: var(--text); font-size: 13px; font-family: inherit;
      outline: none; transition: border-color .15s;
    }
    .wiz-textarea { font-family: var(--font-mono); font-size: 12px; min-height: 84px; resize: vertical; line-height: 1.5; }
    .wiz-input:focus, .wiz-textarea:focus { border-color: var(--link); }
    .wiz-row { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
    .wiz-row .wiz-input { width: 100%; }
    .wiz-chips {
      display: flex; flex-wrap: wrap; gap: 6px; margin-top: 4px;
    }
    .wiz-chip {
      font-size: 13px;
      padding: 9px 14px;
      min-height: 36px;
      display: inline-flex; align-items: center;
      border-radius: 12px;
      background: var(--surface2); color: var(--text-sec);
      border: .5px solid var(--separator2); cursor: pointer;
      transition: background .12s, border-color .12s, color .12s, transform .12s;
      user-select: none;
    }
    .wiz-chip:hover { border-color: var(--separator2); color: var(--text); transform: translateY(-1px); }
    /* Coarse pointer (touch) → bump to ≥44px per WCAG 2.5.5 + Apple HIG. */
    @media (pointer: coarse) {
      .wiz-chip { min-height: 44px; padding: 11px 16px; font-size: 14px; }
    }
    .wiz-chip:focus-visible {
      outline: 2px solid var(--accent);
      outline-offset: 2px;
    }
    .wiz-chip.selected {
      background: linear-gradient(180deg, rgba(107,140,175,.18), rgba(107,140,175,.10));
      color: #6cb2ff;
      border-color: rgba(107,140,175,.45);
      box-shadow: 0 0 0 1px rgba(107,140,175,.25), 0 4px 14px rgba(107,140,175,.15);
    }
    .wiz-chip.selected.deal-breaker {
      background: linear-gradient(180deg, rgba(255,69,58,.18), rgba(255,69,58,.10));
      color: #ff7a72;
      border-color: rgba(255,69,58,.45);
      box-shadow: 0 0 0 1px rgba(255,69,58,.22), 0 4px 14px rgba(255,69,58,.12);
    }

    /* Prismatic primary CTA — only when in wizard context */
    #onboard-btn {
      position: relative;
      background: linear-gradient(180deg, #0a84ff 0%, #0066cc 100%);
      border: none;
      box-shadow:
        0 0 0 .5px rgba(255,255,255,.18) inset,
        0 1px 0 rgba(255,255,255,.20) inset,
        0 6px 18px rgba(107,140,175,.30);
      transition: transform .12s ease, box-shadow .25s ease, filter .2s ease;
      overflow: hidden;
    }
    #onboard-btn::after {
      content: '';
      position: absolute; inset: 0; pointer-events: none;
      background: linear-gradient(120deg,
        transparent 0%, transparent 35%,
        rgba(255,255,255,.18) 50%,
        transparent 65%, transparent 100%);
      transform: translateX(-100%);
      transition: transform .9s ease;
    }
    #onboard-btn:hover::after { transform: translateX(100%); }
    #onboard-btn:hover {
      filter: brightness(1.08);
      box-shadow:
        0 0 0 .5px rgba(255,255,255,.22) inset,
        0 1px 0 rgba(255,255,255,.24) inset,
        0 8px 26px rgba(107,140,175,.45),
        0 0 0 4px rgba(138,111,166,.10);
    }
    #onboard-btn:active { transform: translateY(1px); }
    #onboard-btn:disabled { filter: grayscale(.4) brightness(.7); cursor: not-allowed; }
    .wiz-add-row { display: flex; gap: 6px; margin-top: 8px; }
    .wiz-add-row .wiz-input { flex: 1; }
    .wiz-add-row .wiz-add-btn {
      background: var(--surface3); border: none; border-radius: var(--r-md);
      padding: 0 14px; color: var(--text); cursor: pointer;
      font-size: 13px; font-weight: 600;
    }
    .wiz-proof {
      background: var(--surface2); border: .5px solid var(--separator2);
      border-radius: var(--r-md); padding: 10px; margin-top: 8px;
      display: grid; grid-template-columns: 1fr 1fr 1fr auto; gap: 6px; align-items: center;
    }
    .wiz-proof .wiz-input { font-size: 12px; padding: 6px 9px; }
    .wiz-proof-rm {
      background: transparent; border: none; color: var(--text-ter);
      cursor: pointer; padding: 4px 8px; font-size: 16px;
    }
    .wiz-summary {
      background: var(--surface2); border: .5px solid var(--separator2);
      border-radius: var(--r-md); padding: 14px; margin-top: 4px;
      font-size: 12px; line-height: 1.7;
    }
    .wiz-summary strong { color: var(--text); }
    .wiz-summary .wiz-summary-row { color: var(--text-sec); margin-bottom: 4px; }
    .wiz-summary .wiz-summary-row em { color: var(--text-ter); font-style: normal; }
    .wiz-empty { color: var(--text-ter); font-style: italic; font-size: 11px; }

    /* Inline banners for empty-state / PDF-detected / existing-profile flows */
    .wiz-banner {
      display: flex; align-items: flex-start; gap: 10px;
      padding: 10px 12px; margin-bottom: 14px;
      border-radius: var(--r-md); font-size: 12px; line-height: 1.45;
      border: .5px solid transparent;
    }
    .wiz-banner-info {
      background: rgba(107,140,175,.08); color: #6cb2ff;
      border-color: rgba(107,140,175,.22);
    }
    .wiz-banner-warn {
      background: rgba(212,168,67,.08); color: #ffb340;
      border-color: rgba(212,168,67,.25);
    }
    .wiz-banner-icon { font-size: 14px; line-height: 1.2; flex-shrink: 0; }
    .wiz-banner-action {
      margin-left: auto; background: transparent; border: .5px solid currentColor;
      color: inherit; padding: 3px 9px; border-radius: 6px; cursor: pointer;
      font-size: 11px; font-weight: 600;
    }
    .wiz-banner-action:hover { background: currentColor; color: var(--surface); }

    /* Mobile: stack the two-column rows */
    @media (max-width: 520px) {
      .onboard-box { padding: 18px; max-width: 96vw; }
      .wiz-row { grid-template-columns: 1fr; }
      .wiz-proof { grid-template-columns: 1fr; }
      .wiz-proof-rm { justify-self: end; }
      .onboard-actions { flex-wrap: wrap; }
    }

    /* Inline validation: red ring on invalid input + helper text below */
    .wiz-input[aria-invalid="true"], .wiz-textarea[aria-invalid="true"] {
      border-color: rgba(255,69,58,.55);
      box-shadow: 0 0 0 3px rgba(255,69,58,.10);
    }
    .wiz-field-error {
      display: none; color: #ff7a72; font-size: 11px; margin: 4px 2px 0;
    }
    .wiz-field-error.show { display: block; }

    /* Step indicator dots show their step name on hover (desktop) */
    .wiz-dot[title]:hover::after {
      content: attr(title);
      position: absolute; left: 50%; transform: translateX(-50%);
      bottom: calc(100% + 6px);
      background: var(--surface3); color: var(--text); font-size: 10px;
      padding: 3px 8px; border-radius: 4px; white-space: nowrap;
      pointer-events: none; box-shadow: 0 2px 8px rgba(0,0,0,.3);
    }

    /* ── Apply banner — hero CTA card with a violet aurora wash. Reads
       as "the action you came here for" against the midnight canvas;
       the left-edge accent ribbon picks up both violet stops so it
       echoes the gradient direction of the page title. */
    .apply-banner {
      display: none;
      position: relative;
      background:
        radial-gradient(140% 110% at 0% 0%, rgba(168,85,247,.20) 0%, transparent 60%),
        radial-gradient(120% 100% at 100% 100%, rgba(192,132,252,.12) 0%, transparent 65%),
        var(--surface);
      border: 1px solid color-mix(in srgb, var(--accent) 32%, var(--separator2));
      border-radius: 18px;
      padding: 20px 22px 20px 26px;
      margin-bottom: var(--space-4);
      align-items: center; gap: var(--space-4);
      box-shadow:
        0 1px 0 rgba(255,255,255,.06) inset,
        0 12px 36px rgba(168,85,247,.10),
        0 1px 2px rgba(0,0,0,.22);
    }
    .apply-banner::before {
      content: "";
      position: absolute;
      inset: 14px auto 14px 0;
      width: 3px;
      border-radius: 999px;
      background: linear-gradient(180deg, #c084fc 0%, #a855f7 50%, #7e22ce 100%);
      box-shadow: 0 0 12px rgba(168,85,247,.45);
    }
    .apply-banner.show { display: flex; }
    .apply-banner-text { flex: 1; min-width: 0; }
    .apply-banner-title {
      font-family: var(--font-display);
      font-weight: 500;
      font-size: 22px;
      color: var(--text);
      letter-spacing: -.012em;
      font-variation-settings: "opsz" 36, "SOFT" 30;
    }
    .apply-banner-sub {
      font-size: var(--t-subhead);
      color: var(--text-sec);
      margin-top: 4px;
      line-height: 1.5;
    }

    /* ── Follow-up list — sidebar items pick up a soft violet hover
       so the same interactive language flows from the main table to
       the sidebar without needing a separate hover hue. */
    .followup-item {
      display: flex; align-items: center; gap: 10px;
      padding: 8px 10px;
      margin: 0 -10px;
      border-bottom: .5px solid var(--separator);
      border-radius: 8px;
      transition: background 200ms ease;
    }
    .followup-item:hover { background: rgba(168,85,247,.08); }
    .followup-item:last-child { border-bottom: none; }
    .followup-info { flex: 1; }
    .followup-company { font-size: 12px; font-weight: 600; }
    .followup-age { font-size: 11px; color: var(--orange); font-weight: 600; }

    /* ── Status dropdown (inline) ── */
    .status-dropdown {
      position: absolute; top: calc(100% + 4px); left: 0;
      background: var(--surface2);
      border: .5px solid var(--separator2);
      border-radius: var(--r-md);
      box-shadow: var(--shadow-lg);
      padding: 6px;
      min-width: 160px;
      z-index: 1000;
      display: none;
    }
    .status-dropdown.open { display: block; }
    .status-option {
      display: flex; align-items: center; gap: 8px;
      padding: 7px 10px;
      border-radius: 6px;
      font-size: 12px; font-weight: 500;
      cursor: pointer;
      color: var(--text-sec);
      transition: background .1s;
    }
    .status-option:hover { background: var(--surface3); color: var(--text); }
    .status-option::before {
      content: '';
      width: 6px; height: 6px; border-radius: 50%;
      background: var(--dot-color, var(--text-ter));
      flex-shrink: 0;
    }

    /* ── Toast ── floats above content with material backdrop */
    .toast {
      position: fixed; bottom: var(--space-6); right: var(--space-6);
      background: var(--mat-thick);
      backdrop-filter: blur(28px) saturate(180%);
      -webkit-backdrop-filter: blur(28px) saturate(180%);
      border: .5px solid var(--hairline-2);
      border-radius: var(--r-md);
      padding: 12px 18px;
      font-size: var(--t-subhead); font-weight: 590;
      letter-spacing: -.005em;
      color: var(--text);
      box-shadow: var(--edge-sheen), var(--shadow-3);
      opacity: 0; transform: translateY(14px) scale(.96);
      transition: opacity var(--dur-med) var(--ease-out),
                  transform var(--dur-med) var(--ease-spring);
      pointer-events: none;
      max-width: 360px;
      z-index: 9999;
    }
    .toast.show { opacity: 1; transform: none; }
    .toast-success { box-shadow: var(--edge-sheen), var(--shadow-3), inset 3px 0 0 var(--green); }
    .toast-error   { box-shadow: var(--edge-sheen), var(--shadow-3), inset 3px 0 0 var(--red); }
    .toast-info    { box-shadow: var(--edge-sheen), var(--shadow-3), inset 3px 0 0 var(--accent); }
    @media (max-width: 640px) {
      .toast { left: var(--space-3); right: var(--space-3); bottom: var(--space-3); max-width: none; }
    }

    /* ── Report viewer ── */
    .report-btn {
      display: inline-flex; align-items: center;
      color: var(--link); font-size: 12px;
      text-decoration: none; opacity: .7;
      transition: opacity .15s;
    }
    .report-btn:hover { opacity: 1; }

    /* ── Responsive ── */
    /* Tablet: stack sidebar below main so the apps table gets full width.
       Threshold matches Apple HIG split-view collapse points. */
    @media (max-width: 1100px) {
      .layout { grid-template-columns: 1fr; }
      .sidebar { border-left: none; border-top: .5px solid var(--separator); }
    }
    /* Phone: tighten paddings and let the header wrap onto two lines. */
    @media (max-width: 640px) {
      .header { flex-wrap: wrap; height: auto; min-height: 52px; padding: 8px 14px; gap: 8px; }
      .header-spacer { display: none; }
      .header-actions { width: 100%; flex-wrap: wrap; gap: 6px; }
      .last-updated { font-size: 11px; }
      .main { padding: 14px; }
      .stats { gap: 8px; }
      .stat-card { padding: 11px 12px; }
      .stat-value { font-size: 24px; }
      /* WCAG 2.2 — bump tap targets on phones. */
      .btn { padding: 9px 14px; font-size: 13px; }
    }

    /* ════════════════════════════════════════════════════════════════════
       HB — the Hireloom Brain skin, ported from the Obsidian plugin
       (second-brain/plugin/styles.css) so both surfaces share one visual
       language. Component classes are verbatim-shaped; the COLOR TOKENS
       map onto the dashboard's existing theme variables so light mode and
       the theme e2e tests keep working — the Obsidian look is the layout,
       pills, KPI cards and glow language, not a hardcoded palette.
       ════════════════════════════════════════════════════════════════════ */
    :root {
      --hb-card: var(--surface);
      --hb-card2: var(--surface2);
      --hb-border: var(--hairline-2);
      --hb-accent: var(--accent);
      --hb-accent-hi: var(--accent-2);
      --hb-glow: var(--accent-ring);
      --hb-gold: var(--yellow);
      --hb-green: var(--green);
      --hb-orange: var(--orange);
      --hb-teal: var(--cyan);
      --hb-red: var(--red);
      --hb-text: var(--text);
      --hb-muted: var(--text-sec);
      --hb-faint: var(--text-ter);
    }
    .hb-empty { color: var(--hb-muted); font-style: italic; padding: 22px 8px; }
    .hb-meta { color: var(--hb-faint); font-size: 11px; margin: 2px 0 12px; letter-spacing: .02em; }
    /* Hero */
    .hb-hero { margin: 6px 0 14px; }
    .hb-hero-top { display: flex; align-items: baseline; gap: 12px; }
    .hb-greet { font-size: 22px; font-weight: 800; letter-spacing: .01em; font-family: var(--font-display); }
    .hb-hero-right { margin-left: auto; display: flex; align-items: center; gap: 8px; font-size: 11px; color: var(--hb-muted); }
    .hb-dot { width: 9px; height: 9px; border-radius: 50%; display: inline-block; }
    .hb-dot.is-fresh { background: var(--hb-green); box-shadow: 0 0 8px var(--green-bg); }
    .hb-dot.is-stale { background: var(--hb-orange); box-shadow: 0 0 8px var(--orange-bg); }
    .hb-subline { color: var(--hb-muted); font-size: 12px; margin: 4px 0 12px; }
    /* KPI cards */
    .hb-kpis { display: flex; gap: 10px; flex-wrap: wrap; margin-bottom: 12px; }
    .hb-kpi { min-width: 112px; flex: 1; max-width: 175px; padding: 11px 13px; border-radius: 12px; background: linear-gradient(160deg, var(--hb-card), var(--hb-card2)); border: 1px solid var(--hb-border); transition: transform .12s ease, box-shadow .12s ease; }
    .hb-kpi:hover { transform: translateY(-2px); box-shadow: var(--shadow-3), 0 0 10px var(--hb-glow); border-color: var(--hb-accent); }
    .hb-kpi-v { font-size: 24px; font-weight: 800; color: var(--hb-kpi-accent, var(--hb-gold)); line-height: 1.1; }
    .hb-kpi-l { font-size: 9.5px; text-transform: uppercase; letter-spacing: .1em; color: var(--hb-muted); margin-top: 4px; }
    .hb-acc-ox { --hb-kpi-accent: var(--hb-red); }
    .hb-acc-ember { --hb-kpi-accent: var(--hb-orange); }
    .hb-acc-gold { --hb-kpi-accent: var(--hb-gold); }
    .hb-acc-sage { --hb-kpi-accent: var(--hb-green); }
    .hb-acc-slate { --hb-kpi-accent: var(--hb-teal); }
    .hb-acc-violet { --hb-kpi-accent: var(--hb-accent-hi); }
    /* Stacked pipeline bar */
    .hb-stack { display: flex; height: 10px; border-radius: 6px; overflow: hidden; gap: 2px; margin-bottom: 4px; }
    .hb-seg { min-width: 4px; }
    .hb-seg-0 { background: #5b21b6; } .hb-seg-1 { background: var(--hb-accent); } .hb-seg-2 { background: var(--hb-orange); } .hb-seg-3 { background: var(--hb-gold); } .hb-seg-4 { background: var(--hb-teal); }
    /* Tabs */
    .hb-tabs { display: flex; gap: 6px; flex-wrap: wrap; margin-bottom: 14px; padding-bottom: 10px; border-bottom: 1px solid var(--hb-border); align-items: center; }
    .hb-tab { padding: 5px 13px; border-radius: 999px; cursor: pointer; font-size: 12.5px; color: var(--hb-muted); border: 1px solid transparent; transition: all .15s ease; background: transparent; font-family: inherit; }
    .hb-tab:hover { color: var(--hb-text); border-color: var(--hb-accent); }
    .hb-tab.is-active { color: #fff; background: var(--hb-accent); box-shadow: 0 0 14px var(--hb-glow); font-weight: 600; }
    .hb-count { opacity: .85; font-size: 10.5px; margin-left: 5px; background: rgba(255,255,255,.14); padding: 0 6px; border-radius: 8px; }
    .hb-tab:not(.is-active) .hb-count { background: var(--accent-bg); }
    .hb-actions { margin-left: auto; display: flex; gap: 6px; }
    /* Buttons */
    .hb-btn { font-size: 11px; padding: 3px 11px; border-radius: 999px; background: var(--hb-card); border: 1px solid var(--hb-border); color: var(--hb-text); cursor: pointer; transition: all .15s ease; font-family: inherit; }
    .hb-btn:hover { background: var(--hb-accent); color: #fff; box-shadow: 0 0 10px var(--hb-glow); }
    a.hb-btn { text-decoration: none; display: inline-block; }
    .hb-btn-ghost { opacity: .85; }
    .hb-btn-respond { background: var(--accent-bg); border-color: var(--hb-accent); font-weight: 650; }
    .hb-btn-respond:hover { background: var(--hb-accent); }
    /* Overview colored cards */
    .hb-cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(250px, 1fr)); gap: 12px; }
    .hb-ccard { background: linear-gradient(170deg, var(--hb-card), var(--hb-card2)); border: 1px solid var(--hb-border); border-top: 2px solid var(--hb-cc, var(--hb-accent)); border-radius: 14px; padding: 12px 14px; transition: transform .12s ease, box-shadow .12s ease; }
    .hb-ccard:hover { transform: translateY(-2px); box-shadow: var(--shadow-4); }
    .hb-ccard-h { display: flex; align-items: center; gap: 7px; font-size: 10.5px; font-weight: 800; text-transform: uppercase; letter-spacing: .12em; color: var(--hb-cc, var(--hb-accent-hi)); margin-bottom: 9px; }
    .hb-ccard-h .hb-cdot { width: 7px; height: 7px; border-radius: 50%; background: var(--hb-cc, var(--hb-accent)); box-shadow: 0 0 6px var(--hb-cc, var(--hb-accent)); }
    .hb-cc-violet { --hb-cc: var(--hb-accent-hi); } .hb-cc-orange { --hb-cc: var(--hb-orange); } .hb-cc-gold { --hb-cc: var(--hb-gold); } .hb-cc-green { --hb-cc: var(--hb-green); } .hb-cc-teal { --hb-cc: var(--hb-teal); }
    .hb-big { font-size: 27px; font-weight: 850; color: var(--hb-cc, var(--hb-gold)); line-height: 1.05; }
    .hb-big-sub { font-size: 10.5px; color: var(--hb-muted); margin: 2px 0 8px; }
    .hb-statgrid { display: grid; grid-template-columns: 1fr 1fr; gap: 4px 12px; font-size: 11.5px; }
    .hb-statgrid .k { color: var(--hb-faint); font-size: 10px; text-transform: uppercase; letter-spacing: .06em; }
    .hb-statgrid .v { font-weight: 700; }
    .hb-line { display: flex; gap: 8px; font-size: 12px; padding: 4px 0; border-bottom: 1px solid var(--hairline); align-items: baseline; }
    .hb-line:last-child { border-bottom: none; }
    .hb-line .hb-co { font-weight: 650; }
    /* Kanban board */
    .hb-board { display: flex; gap: 12px; overflow-x: auto; align-items: flex-start; padding-bottom: 8px; }
    .hb-col { min-width: 215px; max-width: 250px; background: linear-gradient(180deg, var(--hb-card), var(--hb-card2)); border: 1px solid var(--hb-border); border-radius: 12px; padding: 9px; }
    .hb-col-h { font-weight: 700; font-size: 11px; margin-bottom: 8px; display: flex; justify-content: space-between; align-items: baseline; border-bottom: 2px solid; border-image: linear-gradient(90deg, var(--hb-accent), transparent) 1; padding-bottom: 5px; text-transform: uppercase; letter-spacing: .08em; color: var(--hb-text); }
    .hb-kcard { background: linear-gradient(135deg, var(--accent-bg), transparent 55%), var(--hb-card); border: 1px solid var(--hb-border); border-left: 3px solid var(--hb-accent); border-radius: 9px; padding: 7px 9px; margin-bottom: 7px; font-size: 12px; transition: transform .12s ease, box-shadow .12s ease; cursor: pointer; }
    .hb-kcard:hover { transform: translateY(-2px); box-shadow: var(--shadow-3), 0 0 10px var(--hb-glow); }
    .hb-kcard .hb-co { font-weight: 650; }
    .hb-kcard .hb-role { color: var(--hb-muted); font-size: 11.5px; margin-top: 1px; }
    .hb-kcard .hb-sub { color: var(--hb-faint); font-size: 10.5px; margin-top: 4px; display: flex; gap: 9px; }
    /* List rows */
    .hb-row { display: flex; gap: 10px; padding: 7px 6px; border-bottom: 1px solid var(--hairline); font-size: 12.5px; align-items: baseline; border-radius: 6px; transition: background .12s ease; }
    .hb-row:hover { background: var(--surface-hover); }
    .hb-row .hb-co { font-weight: 650; min-width: 135px; }
    /* Chips, numerals, links, section heads, bars */
    .hb-chip { display: inline-block; padding: 1px 8px; border-radius: 999px; font-size: 10px; background: var(--accent-bg); border: 1px solid var(--hb-accent); color: var(--hb-text); margin-right: 4px; }
    .hb-chip.hb-hot { background: linear-gradient(135deg, var(--hb-orange), var(--hb-red)); color: #fff; border-color: transparent; animation: hb-pulse 2.4s ease-in-out infinite; }
    .hb-chip.hb-warm { background: var(--orange-bg); border-color: var(--hb-orange); }
    .hb-num { color: var(--hb-faint); font-size: 10.5px; }
    .hb-link { color: var(--hb-accent-hi); }
    .hb-section-h { font-weight: 750; margin: 14px 0 5px; font-size: 11px; text-transform: uppercase; letter-spacing: .1em; color: var(--hb-muted); }
    .hb-bar { height: 9px; border-radius: 5px; background: linear-gradient(90deg, var(--hb-accent-hi), var(--hb-accent)); box-shadow: 0 0 8px var(--hb-glow); }
    /* Review cards, mail actions, clickable nav */
    .hb-clickable { cursor: pointer; }
    .hb-kpi.hb-clickable:hover, .hb-ccard.hb-clickable:hover { border-color: var(--hb-accent); box-shadow: 0 0 12px var(--hb-glow); transform: translateY(-1px); transition: all .15s ease; }
    .hb-jump { margin-left: auto; color: var(--hb-muted); font-size: 12px; }
    .hb-ccard.hb-clickable:hover .hb-jump { color: var(--hb-accent-hi); }
    .hb-review-card { background: var(--hb-card); border: 1px solid var(--hb-border); border-radius: 10px; padding: 9px 12px; margin: 7px 0; }
    .hb-review-subj { font-weight: 650; margin: 5px 0 2px; font-size: 12.5px; }
    .hb-review-snip { color: var(--hb-muted); font-size: 11.5px; line-height: 1.45; }
    /* All Roles — compact enough for a half-sized window (user ask 06-13):
       tighter cells, no avatars, identity columns ellipsize instead of wrap. */
    #view-roles table { font-size: 12px; }
    #view-roles th, #view-roles td { padding: 5px 8px; white-space: nowrap; }
    #view-roles .company-avatar { display: none; }
    #view-roles .td-company, #view-roles .td-role { max-width: 220px; overflow: hidden; text-overflow: ellipsis; }
    .hb-mail-actions { display: flex; gap: 7px; margin-top: 7px; align-items: center; flex-wrap: wrap; }
    .hb-row .hb-mail-actions { margin-top: 0; margin-left: auto; }
    @keyframes hb-pulse { 0%,100% { box-shadow: 0 0 5px var(--orange-bg); } 50% { box-shadow: 0 0 13px var(--orange-bg); } }
    /* Group cards (Inbox / Review / Radar): collapsed header + expandable email list */
    .hb-group { background: var(--hb-card); border: 1px solid var(--hb-border); border-radius: 10px; margin: 7px 0; overflow: hidden; }
    .hb-group-h { display: flex; gap: 10px; align-items: baseline; padding: 9px 12px; cursor: pointer; transition: background .12s ease; flex-wrap: wrap; }
    .hb-group-h:hover { background: var(--surface-hover); }
    .hb-group-arrow { color: var(--hb-faint); font-size: 10px; transition: transform .15s ease; width: 12px; display: inline-block; }
    .hb-group.is-open .hb-group-arrow { transform: rotate(90deg); }
    .hb-group-body { display: none; border-top: 1px solid var(--hairline); padding: 4px 12px 9px; }
    .hb-group.is-open .hb-group-body { display: block; }
    .hb-group-email { padding: 7px 0; border-bottom: 1px solid var(--hairline); }
    .hb-group-email:last-child { border-bottom: none; }
    .hb-classify { display: flex; gap: 6px; flex-wrap: wrap; margin-top: 7px; }
    .hb-classify .hb-btn { font-weight: 600; }
    /* Floating verification codes (visible from any tab — codes are time-critical) */
    .hb-float-codes { position: fixed; right: 18px; bottom: 18px; z-index: 60; width: 260px; background: var(--mat-thick); backdrop-filter: blur(14px); border: 1px solid var(--hb-accent); border-radius: 12px; padding: 10px 12px; box-shadow: var(--shadow-4), 0 0 14px var(--hb-glow); }
    /* Views */
    .hb-view { display: none; }
    .hb-view.is-active { display: block; }
    /* ── Settings (Phase A1) ─────────────────────────────────────────────── */
    .hb-settings { display: flex; gap: 18px; align-items: flex-start; }
    .hb-set-nav { display: flex; flex-direction: column; gap: 3px; min-width: 170px; flex-shrink: 0; position: sticky; top: 8px; }
    .hb-set-nav button { text-align: left; padding: 8px 12px; border-radius: 9px; background: transparent; border: 1px solid transparent; color: var(--hb-muted); cursor: pointer; font-size: 13px; font-family: inherit; transition: all .14s ease; }
    .hb-set-nav button:hover { color: var(--hb-text); border-color: var(--hb-border); }
    .hb-set-nav button.is-active { color: #fff; background: var(--hb-accent); box-shadow: 0 0 12px var(--hb-glow); font-weight: 600; }
    .hb-set-panel { flex: 1; min-width: 0; }
    .hb-set-card { background: linear-gradient(170deg, var(--hb-card), var(--hb-card2)); border: 1px solid var(--hb-border); border-radius: 14px; padding: 16px 18px; margin-bottom: 14px; }
    .hb-set-h { font-size: 15px; font-weight: 750; margin: 0 0 3px; font-family: var(--font-display); }
    .hb-set-sub { color: var(--hb-muted); font-size: 12px; margin: 0 0 14px; line-height: 1.5; }
    .hb-field { margin-bottom: 12px; max-width: 560px; }
    .hb-field.wide { max-width: 760px; }
    .hb-label { display: block; font-size: 9.5px; text-transform: uppercase; letter-spacing: .1em; color: var(--hb-muted); margin-bottom: 4px; }
    .hb-input, .hb-textarea, .hb-select {
      width: 100%; background: var(--hb-card); border: 1px solid var(--hb-border); border-radius: 8px;
      color: var(--hb-text); padding: 8px 11px; font-size: 13px; font-family: inherit; transition: border-color .14s ease, box-shadow .14s ease; }
    .hb-input:focus, .hb-textarea:focus, .hb-select:focus { outline: none; border-color: var(--hb-accent); box-shadow: 0 0 0 3px var(--accent-bg); }
    .hb-textarea { resize: vertical; min-height: 88px; line-height: 1.55; font-family: var(--font-mono); }
    .hb-textarea.code { min-height: 420px; font-size: 12.5px; }
    .hb-help { color: var(--hb-faint); font-size: 11px; margin-top: 4px; line-height: 1.45; }
    .hb-set-actions { display: flex; gap: 8px; align-items: center; margin-top: 6px; }
    .hb-badge { display: inline-block; font-size: 9.5px; font-weight: 700; text-transform: uppercase; letter-spacing: .08em; padding: 2px 8px; border-radius: 999px; border: 1px solid var(--hb-border); }
    .hb-badge.ok { color: var(--hb-green); border-color: var(--hb-green); background: var(--green-bg); }
    .hb-badge.env { color: var(--hb-teal); border-color: var(--hb-teal); }
    .hb-badge.none { color: var(--hb-faint); }
    .hb-keyrow { display: flex; gap: 8px; align-items: flex-end; }
    .hb-keyrow .hb-field { flex: 1; margin-bottom: 0; }
    .hb-set-rolelist { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 8px; }
    .hb-rolechip { display: inline-flex; align-items: center; gap: 6px; padding: 3px 6px 3px 11px; border-radius: 999px; background: var(--accent-bg); border: 1px solid var(--hb-accent); font-size: 12px; }
    .hb-rolechip button { background: none; border: none; color: var(--hb-muted); cursor: pointer; font-size: 14px; line-height: 1; padding: 0 2px; }
    .hb-rolechip button:hover { color: var(--hb-red); }
    @media (max-width: 720px) { .hb-settings { flex-direction: column; } .hb-set-nav { flex-direction: row; flex-wrap: wrap; position: static; min-width: 0; } }
    @media (max-width: 640px) { .hb-kpi { min-width: 96px; } .hb-row .hb-co { min-width: 100px; } }
  </style>
</head>
<body>

<!-- Skip-to-content link: only visible on keyboard focus. Lets keyboard
     users + screen-reader users bypass the floating header capsule and
     jump straight to the main content. WCAG 2.4.1 (Bypass Blocks). -->
<a href="#main-content" class="skip-to-content">Skip to main content</a>

<header class="header">
  <div class="logo">
    <div class="logo-mark" role="img" aria-label="Hireloom">
      <svg viewBox="0 0 40 40" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" focusable="false">
        <defs>
          <linearGradient id="hl-mark-grad" x1="20" y1="2" x2="20" y2="38" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stop-color="#3b82f6"/>
            <stop offset="45%" stop-color="#0ea5e9"/>
            <stop offset="100%" stop-color="#14b8a6"/>
          </linearGradient>
          <linearGradient id="hl-mark-sheen" x1="0" y1="0" x2="40" y2="40" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stop-color="rgba(255,255,255,.55)"/>
            <stop offset="55%" stop-color="rgba(255,255,255,0)"/>
          </linearGradient>
        </defs>
        <!-- Hexagonal H: two hex pillars joined by a horizontal bar. The
             outline is a single closed path so the gradient flows across
             the whole mark without seams. -->
        <path d="M4 12 L9 4 L14 12 L14 16 L26 16 L26 12 L31 4 L36 12 L36 28 L31 36 L26 28 L26 24 L14 24 L14 28 L9 36 L4 28 Z"
              fill="url(#hl-mark-grad)"/>
        <!-- Subtle diagonal sheen — gives the geometry a polished, almost
             glassy finish without overpowering the gradient. -->
        <path d="M4 12 L9 4 L14 12 L14 16 L26 16 L26 12 L31 4 L36 12 L36 28 L31 36 L26 28 L26 24 L14 24 L14 28 L9 36 L4 28 Z"
              fill="url(#hl-mark-sheen)" opacity=".35"/>
      </svg>
      <span class="logo-glyph">H</span>
    </div>
    Hireloom
  </div>
  <div class="header-spacer"></div>
  <div class="header-actions">
    <span class="last-updated" id="last-updated">Loading…</span>
    <button class="btn btn-ghost" id="settings-btn" onclick="hbSwitchTab('settings')" title="Settings — profile, API keys, CV, scan config, Gmail">⚙ Settings</button>
    <button class="btn btn-apply-batch" onclick="openApplyModal()">⚡ Apply</button>
    <button class="btn btn-autopilot" id="autopilot-btn" onclick="toggleAutopilot()">🤖 Autopilot</button>
    <button class="btn btn-ghost" onclick="refresh()">↻ Refresh</button>
    <button class="btn btn-ghost btn-theme" id="theme-btn" type="button"
            aria-label="Toggle light/dark theme"
            title="Toggle light/dark (Shift+T)"
            onclick="toggleTheme()">
      <span aria-hidden="true" id="theme-icon">☾</span>
    </button>
  </div>
</header>

<div class="layout">
  <!-- Main content -->
  <main class="main" id="main-content" tabindex="-1">
    <!-- Autopilot status bar -->
    <div class="autopilot-bar" id="autopilot-bar">
      <div class="autopilot-bar-dot"></div>
      <div class="autopilot-bar-text">
        <div class="autopilot-bar-title">Autopilot Active</div>
        <div class="autopilot-bar-sub" id="autopilot-bar-sub">Applying to evaluated roles...</div>
      </div>
      <div class="autopilot-bar-stats">
        <div>Applied: <span id="ap-applied">0</span></div>
        <div>Failed: <span id="ap-failed" style="color:var(--red)">0</span></div>
        <div>Skipped: <span id="ap-skipped" style="color:var(--orange)">0</span></div>
        <div>Cycles: <span id="ap-cycles" style="color:var(--cyan)">0</span></div>
      </div>
      <button class="btn btn-ghost" onclick="toggleAutopilot()" style="color:var(--red);border-color:rgba(255,69,58,.3)">Stop</button>
    </div>
    <!-- Autopilot activity log -->
    <div class="autopilot-log-panel" id="autopilot-log-panel" style="display:none">
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:8px">
        <span style="font-size:11px;font-weight:600;color:var(--text-ter);text-transform:uppercase;letter-spacing:.06em">Activity Log</span>
        <span style="font-size:11px;color:var(--text-ter)" id="ap-uptime"></span>
      </div>
      <div id="ap-log-entries" style="max-height:180px;overflow-y:auto;font-size:12px;font-family:var(--font-mono);line-height:1.7"></div>
    </div>

    <!-- Pipeline status bar -->
    <div class="pipeline-bar" id="pipeline-bar" style="display:none">
      <div class="pipeline-bar-dot idle" id="pipeline-dot"></div>
      <span class="pipeline-bar-label idle" id="pipeline-label">Pipeline</span>
      <span id="pipeline-status-text">Idle</span>
      <span class="pipeline-bar-next" id="pipeline-next"></span>
    </div>

    <!-- Page header — Linear-style, NOT a hero. -->
    <!-- HB hero — greeting, where-things-stand subline, clickable KPI cards,
         stacked pipeline bar. Mirrors the Obsidian Brain hero 1:1. -->
    <section class="hb-hero" aria-label="Overview statistics">
      <div class="hb-hero-top">
        <h1 class="hb-greet" id="hb-greet">Hireloom</h1>
        <div class="hb-hero-right"><span id="today-date">—</span></div>
      </div>
      <div class="hb-subline" id="hb-subline">Loading…</div>
      <div class="hb-kpis" id="hb-kpis"></div>
      <div class="hb-stack" id="hb-stack" style="display:none"></div>
    </section>

    <!-- HB tab bar — every surface is a tab; counts mirror the views -->
    <nav class="hb-tabs" id="hb-tabs" aria-label="Dashboard sections"></nav>

    <!-- Legacy stat values + today spans: hidden, still updated — the
         Second-Brain tab-binding contract and older automations read them. -->
    <span hidden id="s-pending">–</span>
    <span hidden id="s-applied">–</span>
    <span hidden id="s-interview">–</span>
    <span hidden id="s-offer">–</span>
    <span hidden id="s-total">–</span>
    <span hidden id="s-followup">–</span>
    <span hidden id="s-rejected">–</span>
    <span hidden id="s-responded">–</span>
    <span hidden id="s-evaluated">–</span>
    <span hidden id="today-applied">0</span>
    <span hidden id="today-pending">0</span>
    <span hidden id="today-interviews">0</span>
    <span hidden id="today-high-paying">0</span>
    <span hidden id="today-applied-sub"></span>
    <span hidden id="today-pending-sub"></span>
    <span hidden id="today-interviews-sub"></span>
    <span hidden id="today-high-paying-sub"></span>

    <!-- ── Views: one per tab; switchTab()/route() toggle .is-active ── -->

    <!-- Overview — the command-center landing (ccards grid) -->
    <section class="hb-view" id="view-overview" aria-label="Overview">
      <div class="hb-cards" id="overview-cards"><span class="spinner"></span></div>
    </section>

    <!-- Pipeline — kanban by canonical state -->
    <section class="hb-view" id="view-pipeline" aria-label="Pipeline kanban">
      <div class="hb-meta">Kanban by state · source: data/applications.md</div>
      <div class="hb-board" id="pipeline-board"><span class="spinner"></span></div>
    </section>

    <!-- Apply Queue — ranked pool head + the manual-apply queue -->
    <section class="hb-view" id="view-queue" aria-label="Apply queue">
      <div id="queue-content"><span class="spinner"></span></div>
      <div id="manual-queue-section">
        <div class="hb-section-h">⚠️ Manual Apply Queue <span id="mq-count" style="color:var(--orange)"></span></div>
        <div id="manual-queue-list"></div>
      </div>
    </section>

    <!-- Follow-up Radar — grouped conversations needing action, Respond lives HERE -->
    <section class="hb-view" id="view-radar" aria-label="Follow-up radar">
      <div id="radar-content"><span class="spinner"></span></div>
      <div id="followup-list" hidden></div>
    </section>

    <!-- Needs Review — the classification desk: open the email, pick what it was -->
    <section class="hb-view" id="view-review" aria-label="Needs review">
      <div id="review-content"><span class="spinner"></span></div>
    </section>

    <!-- Interviews — every interview-stage role with its date -->
    <section class="hb-view" id="view-interviews" aria-label="Interviews">
      <div id="interviews-content"><span class="spinner"></span></div>
    </section>

    <!-- Rejected — closed roles with when + why -->
    <section class="hb-view" id="view-rejected" aria-label="Rejected">
      <div id="rejected-content"><span class="spinner"></span></div>
    </section>

    <!-- Scan Feed — newest scanner discoveries -->
    <section class="hb-view" id="view-scan" aria-label="Scan feed">
      <div id="scan-content"><span class="spinner"></span></div>
    </section>

    <!-- Patterns — outcome analytics -->
    <section class="hb-view" id="view-patterns" aria-label="Patterns">
      <div id="patterns-content"><span class="spinner"></span></div>
    </section>

    <!-- Inbox — grouped email signals (with Dismiss) + pending URLs -->
    <section class="hb-view" id="view-inbox" aria-label="Inbox">
      <div style="display:flex;align-items:center;gap:8px;margin-bottom:4px">
        <span class="hb-section-h" style="margin:0">Email signals</span>
        <button class="hb-btn" onclick="refreshGmail()">↻ Scan now</button>
      </div>
      <div id="gmail-content">
        <div class="gmail-connect-card">
          <p>Connect Gmail to auto-detect interviews, rejections, and responses from companies in your pipeline.</p>
          <a id="gmail-connect-btn" href="/auth/gmail" class="btn btn-gmail">🔗 Connect Gmail</a>
          ${gmailSetupRequired ? `<div class="gmail-setup-notice">
            Add <code>GMAIL_CLIENT_ID</code> and <code>GMAIL_CLIENT_SECRET</code> to your <code>.env</code> file first.
            <a href="#" style="color:var(--link);font-size:11px" onclick="showGmailSetup()">Setup guide</a>
          </div>` : ''}
        </div>
      </div>
      <div class="hb-section-h">Pending URLs <span id="sidebar-pipeline-count" style="font-weight:400"></span></div>
      <div id="pipeline-list"><span class="spinner"></span></div>
    </section>

    <!-- All Roles — the sortable, searchable master table (rows click → role page) -->
    <section class="hb-view" id="view-roles" aria-label="All roles">
      <div class="controls" id="controls">
        <div class="search-wrap">
          <span class="search-icon">⌕</span>
          <input class="search-input" id="search-input" type="search" placeholder="Search company, role, notes, status…" aria-label="Search applications by company, role, or notes" oninput="applyFilter()">
        </div>
        <div class="filter-pills">
          <button class="filter-pill active" onclick="setFilter('all',this)" data-filter="all">All</button>
          <button class="filter-pill" onclick="setFilter('followup',this)" data-filter="followup">⚡ Follow-up</button>
          <button class="filter-pill" onclick="setFilter('pending',this)" data-filter="pending">Pipeline</button>
          <button class="filter-pill" onclick="setFilter('applied',this)" data-filter="applied">Applied</button>
          <button class="filter-pill" onclick="setFilter('interview',this)" data-filter="interview">Interview</button>
          <button class="filter-pill" onclick="setFilter('offer',this)" data-filter="offer">Offer</button>
          <button class="filter-pill" onclick="setFilter('evaluated',this)" data-filter="evaluated">Evaluated</button>
          <button class="filter-pill" onclick="setFilter('rejected',this)" data-filter="rejected">Rejected</button>
          <!-- least-used pill rides at the far right (user ask 06-13) -->
          <button class="filter-pill money" onclick="setFilter('high-paying',this)" data-filter="high-paying" title="$200K+ base, $300K+ TC/OTE, or premium-tier company (Anthropic, OpenAI, NVIDIA, etc.)">💰 High-Paying</button>
        </div>
        <select id="roles-per-page" onchange="rolesPerPageChange()" aria-label="Rows per page"
                style="background:var(--surface);border:1px solid var(--separator2);border-radius:8px;color:var(--text-sec);padding:6px 8px;font-size:12px">
          <option value="16">16 / page</option>
          <option value="32" selected>32 / page</option>
          <option value="64">64 / page</option>
          <option value="128">128 / page</option>
        </select>
        <button class="filter-pill" onclick="location.hash='#create-role'" title="Add a role to the directory by hand (URL/JD optional)" style="font-weight:650">＋ Create role</button>
        <span id="apps-count" class="apps-count" aria-live="polite" title="matching of total roles in the directory"></span>
      </div>
      <div class="table-card">
        <table>
          <thead>
            <tr>
              <th onclick="sortBy('num')">#<span class="sort-arrow" id="sort-num">↑</span></th>
              <th onclick="sortBy('company')">Company<span class="sort-arrow" id="sort-company"></span></th>
              <th>Role</th>
              <th onclick="sortBy('date')">Date<span class="sort-arrow" id="sort-date"></span></th>
              <th>Age</th>
              <th onclick="sortBy('score')" title="Eval-report score, or auto-fit estimate (marked *)">Score<span class="sort-arrow" id="sort-score"></span></th>
              <th onclick="sortBy('comp')" title="Sort by compensation (highest first)">Comp<span class="sort-arrow" id="sort-comp"></span></th>
              <th onclick="sortBy('status')">Status<span class="sort-arrow" id="sort-status"></span></th>
            </tr>
          </thead>
          <tbody id="apps-tbody">
            <tr class="loading-row"><td colspan="8"><span class="spinner"></span></td></tr>
          </tbody>
        </table>
      </div>
      <div id="roles-pager"></div>
    </section>

    <!-- All-in-one Role page (#role/<key>) -->
    <section class="hb-view" id="view-role" aria-label="Role detail">
      <div id="role-content"><span class="spinner"></span></div>
    </section>

    <!-- Attach picker (#attach/<key> or #attach/sig:<groupKey>) -->
    <section class="hb-view" id="view-attach" aria-label="Attach to existing role">
      <div id="attach-content"><span class="spinner"></span></div>
    </section>

    <!-- Create Role form (#create-role) -->
    <section class="hb-view" id="view-create" aria-label="Create role">
      <div id="create-content"><span class="spinner"></span></div>
    </section>

    <!-- Settings — profile, API keys, CV, scan config, Gmail -->
    <section class="hb-view" id="view-settings" aria-label="Settings">
      <div id="settings-content"><span class="spinner"></span></div>
    </section>
  </main>
</div>

<!-- Verification codes float — time-critical, visible from every tab -->
<div class="hb-float-codes" id="verification-section" style="display:none">
  <div class="hb-section-h" style="margin-top:0">Verification Codes <span id="vcode-count" style="color:var(--purple)"></span></div>
  <div id="verification-list"></div>
</div>

<!-- Gmail setup modal -->
<div class="modal-overlay gsm-overlay" id="gmail-setup-modal" onclick="if(event.target===this)closeGmailSetup()">
  <div class="modal-content gsm-content" role="dialog" aria-modal="true" aria-labelledby="gsm-title">
    <button class="modal-close" onclick="closeGmailSetup()" aria-label="Close">✕</button>
    <div class="gsm-body" id="gsm-body"></div>
    <div class="gsm-footer">
      <a class="gsm-link" href="https://console.cloud.google.com/apis/credentials" target="_blank" rel="noopener">Google Cloud Console ↗</a>
      <a class="gsm-link" href="https://myaccount.google.com/permissions" target="_blank" rel="noopener">Manage permissions ↗</a>
    </div>
  </div>
</div>

<!-- Apply modal -->
<div class="modal-overlay" id="apply-modal" onclick="closeApplyModal(event)">
  <div class="modal-content">
    <div class="modal-header">
      <div class="modal-title">⚡ Apply to Evaluated Roles</div>
      <button class="modal-close" onclick="closeApplyModal()" aria-label="Close">✕</button>
    </div>
    <div class="modal-threshold">
      <span class="threshold-label">Minimum score:</span>
      <input class="threshold-slider" type="range" id="apply-threshold" min="1.0" max="5.0" step="0.1" value="1.0" aria-label="Minimum score threshold for batch apply" oninput="updateApplyList()">
      <span class="threshold-val" id="apply-threshold-val">4.0</span>
    </div>
    <div class="modal-select-bar">
      <span class="modal-select-count" id="apply-select-count">0 roles selected</span>
      <button class="btn btn-ghost" style="font-size:12px;padding:4px 10px" onclick="applySelectAll(true)">Select all</button>
      <button class="btn btn-ghost" style="font-size:12px;padding:4px 10px" onclick="applySelectAll(false)">None</button>
    </div>
    <div class="modal-body" id="apply-list"></div>
    <div class="modal-footer">
      <button class="btn btn-ghost" onclick="closeApplyModal()">Cancel</button>
      <button class="btn btn-auto-apply" id="auto-apply-btn" onclick="autoApplySelected()" title="Fill forms automatically with Playwright">🤖 Auto Apply</button>
      <button class="btn btn-apply-batch" id="apply-confirm-btn" onclick="applySelected()">Open &amp; Mark Applied</button>
    </div>
  </div>
</div>

<!-- Auto-apply progress overlay -->
<div class="auto-apply-overlay" id="auto-apply-overlay">
  <div class="auto-apply-panel">
    <div class="aa-title">🤖 Auto-Applying</div>
    <div class="aa-current" id="aa-current">
      <div class="aa-current-company" id="aa-company">Starting...</div>
      <div class="aa-current-step" id="aa-step">Initializing browser</div>
    </div>
    <div class="aa-progress">
      <div class="aa-progress-bar" id="aa-progress" style="width:0%"></div>
    </div>
    <div class="aa-log" id="aa-log"></div>
    <div class="aa-actions">
      <button class="btn btn-ghost" id="aa-stop-btn" onclick="stopAutoApply()">Stop</button>
      <button class="btn btn-ghost" id="aa-close-btn" onclick="closeAutoApply()" style="display:none">Close</button>
    </div>
  </div>
</div>

<!-- Status dropdown (shared, moved by JS) -->
<div class="status-dropdown" id="status-dropdown" role="menu" aria-label="Set application status">
  <div class="status-option" role="menuitem" tabindex="0" style="--dot-color:rgba(255,255,255,.3)" onclick="applyStatus('Evaluated')" onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();applyStatus('Evaluated')}">Evaluated</div>
  <div class="status-option" role="menuitem" tabindex="0" style="--dot-color:var(--blue)"   onclick="applyStatus('Applied')" onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();applyStatus('Applied')}">Applied</div>
  <div class="status-option" role="menuitem" tabindex="0" style="--dot-color:var(--cyan)"   onclick="applyStatus('Responded')" onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();applyStatus('Responded')}">Responded</div>
  <div class="status-option" role="menuitem" tabindex="0" style="--dot-color:var(--yellow)" onclick="applyStatus('Interview')" onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();applyStatus('Interview')}">Interview</div>
  <div class="status-option" role="menuitem" tabindex="0" style="--dot-color:var(--green)"  onclick="applyStatus('Offer')" onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();applyStatus('Offer')}">Offer</div>
  <div class="status-option" role="menuitem" tabindex="0" style="--dot-color:var(--red)"    onclick="applyStatus('Rejected')" onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();applyStatus('Rejected')}">Rejected</div>
  <div class="status-option" role="menuitem" tabindex="0" style="--dot-color:var(--text-ter)" onclick="applyStatus('Discarded')" onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();applyStatus('Discarded')}">Discarded</div>
  <div class="status-option" role="menuitem" tabindex="0" style="--dot-color:var(--purple)" onclick="applyStatus('SKIP')" onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();applyStatus('SKIP')}">SKIP</div>
</div>

<div class="toast" id="toast" role="status" aria-live="polite" aria-atomic="true"></div>

<!-- Onboarding / Resume Drop modal -->
<div class="onboard-modal" id="onboard-modal" role="dialog" aria-modal="true" aria-labelledby="wiz-title" aria-describedby="wiz-subtitle">
  <div class="onboard-box">
    <div class="onboard-header">
      <div>
        <div class="onboard-title" id="wiz-title">Drop Your Resume</div>
        <div class="onboard-sub" id="wiz-subtitle">Step 1 of 6 · We'll read it and ask a few questions.</div>
      </div>
      <button class="onboard-close" onclick="closeOnboard()" aria-label="Close onboarding wizard">✕</button>
    </div>

    <div class="wiz-steps" id="wiz-steps" aria-label="Wizard progress"></div>

    <!-- Banner slot: existing profile / PDF instructions / empty-state messages -->
    <div id="wiz-banner-slot" aria-live="polite"></div>

    <!-- Step 1: Resume -->
    <div class="wiz-step active" data-step="1">
      <div class="drop-zone" id="drop-zone"
           ondragover="handleDragOver(event)" ondragleave="handleDragLeave(event)" ondrop="handleDrop(event)">
        <input type="file" accept=".txt,.md,.pdf" onchange="handleFileSelect(event)" aria-label="Upload your CV (TXT, Markdown, or PDF)">
        <div class="drop-icon">📄</div>
        <div class="drop-label">Drop your CV here</div>
        <div class="drop-hint">TXT or Markdown — or click to browse</div>
      </div>
      <div class="onboard-divider">or paste text</div>
      <textarea class="onboard-textarea" id="onboard-text"
        aria-label="Paste your resume or CV text here"
        placeholder="Paste your resume / CV text here…&#10;&#10;We'll extract your name, contact info, headline, and skills, then ask 5 quick questions to dial in your search."></textarea>
    </div>

    <!-- Step 2: Confirm basics -->
    <div class="wiz-step" data-step="2">
      <span class="wiz-label">Your basics — edit if anything is off</span>
      <div class="wiz-row" style="margin-bottom:6px">
        <div>
          <input class="wiz-input" id="wiz-full-name" placeholder="Full name" aria-label="Full name" required aria-describedby="err-full-name">
          <div class="wiz-field-error" id="err-full-name">Full name required (2+ characters)</div>
        </div>
        <div>
          <input class="wiz-input" id="wiz-email" placeholder="Email" aria-label="Email address" type="email" required aria-describedby="err-email">
          <div class="wiz-field-error" id="err-email">Valid email required</div>
        </div>
      </div>
      <div class="wiz-row" style="margin: 4px 0 6px">
        <input class="wiz-input" id="wiz-phone" placeholder="Phone (optional)" aria-label="Phone number (optional)">
        <input class="wiz-input" id="wiz-location" placeholder="City, State/Country" aria-label="Location (city, state, country)">
      </div>
      <input class="wiz-input" id="wiz-linkedin" placeholder="LinkedIn URL or handle (linkedin.com/in/…)" aria-label="LinkedIn URL or handle" style="margin-bottom:8px">
      <input class="wiz-input" id="wiz-headline" placeholder="One-line headline (e.g. 'Strategic operator turning AI into shipped systems')" aria-label="Professional headline">
      <span class="wiz-label" style="margin-top:12px">Education &amp; certifications — printed on every generated CV</span>
      <div class="wiz-row" style="margin:4px 0 6px">
        <input class="wiz-input" id="wiz-edu-degree" placeholder="Degree (e.g. BSc, Computer Science)" aria-label="Degree">
        <input class="wiz-input" id="wiz-edu-org" placeholder="School (e.g. University of Toronto)" aria-label="School or institution">
      </div>
      <div class="wiz-row">
        <input class="wiz-input" id="wiz-edu-date" placeholder="Dates (e.g. 2014 – 2018)" aria-label="Education dates">
        <input class="wiz-input" id="wiz-certs" placeholder="Certifications, comma-separated (e.g. PMP — PMI, CSM)" aria-label="Certifications, comma-separated">
      </div>
    </div>

    <!-- Step 3: Target roles + comp -->
    <div class="wiz-step" data-step="3">
      <span class="wiz-label">Roles you're optimizing for <span class="wiz-count" id="wiz-roles-count" aria-live="polite"></span></span>
      <div class="wiz-hint">Tap any that fit. You can add custom titles below.</div>
      <div class="wiz-chips" id="wiz-roles-chips"></div>
      <div class="wiz-add-row">
        <input class="wiz-input" id="wiz-role-add" placeholder="Add another role title…" aria-label="Add custom target role" onkeydown="if(event.key==='Enter'){event.preventDefault();wizAddCustom('roles');}">
        <button class="wiz-add-btn" onclick="wizAddCustom('roles')">Add</button>
      </div>
      <span class="wiz-label">Comp targets</span>
      <div class="wiz-row" style="margin-bottom:10px">
        <input class="wiz-input" id="wiz-comp-target" placeholder="Target (e.g. $200K-260K)" aria-label="Compensation target range">
        <input class="wiz-input" id="wiz-comp-min" placeholder="Walk-away minimum (e.g. $170K)" aria-label="Minimum acceptable compensation">
      </div>
      <div class="wiz-row">
        <select class="wiz-input" id="wiz-comp-currency" aria-label="Compensation currency">
          <option value="USD">USD</option><option value="CAD">CAD</option>
          <option value="EUR">EUR</option><option value="GBP">GBP</option>
          <option value="CHF">CHF</option><option value="AUD">AUD</option>
        </select>
        <input class="wiz-input" id="wiz-location-pref" placeholder="Location preference (e.g. Remote, Hybrid 2d, Onsite NYC)" aria-label="Location preference / flexibility">
      </div>
    </div>

    <!-- Step 4: Deal-breakers + work authorization -->
    <div class="wiz-step" data-step="4">
      <span class="wiz-label">Deal-breakers — what would make you say no? <span class="wiz-count" id="wiz-dealbreakers-count" aria-live="polite"></span></span>
      <div class="wiz-hint">Tap to flag. We'll auto-skip postings that match these.</div>
      <div class="wiz-chips" id="wiz-dealbreakers-chips"></div>
      <div class="wiz-add-row">
        <input class="wiz-input" id="wiz-dealbreaker-add" aria-label="Add custom deal-breaker" placeholder="Anything else? (e.g. 'No on-call rotation')" onkeydown="if(event.key==='Enter'){event.preventDefault();wizAddCustom('dealbreakers');}">
        <button class="wiz-add-btn" onclick="wizAddCustom('dealbreakers')">Add</button>
      </div>

      <span class="wiz-label" style="margin-top:18px">Work authorization</span>
      <div class="wiz-hint">Every application asks these two. The autopilot skips them entirely if you leave them blank.</div>
      <label class="wiz-label" for="wiz-auth-authorized" style="margin-top:8px;font-weight:500;text-transform:none;letter-spacing:0">Are you legally authorized to work where you're applying?</label>
      <select class="wiz-input" id="wiz-auth-authorized" aria-label="Legally authorized to work">
        <option value="">— prefer not to say —</option>
        <option value="Yes">Yes</option>
        <option value="No">No</option>
      </select>
      <label class="wiz-label" for="wiz-auth-sponsorship" style="margin-top:10px;font-weight:500;text-transform:none;letter-spacing:0">Do you require visa sponsorship?</label>
      <select class="wiz-input" id="wiz-auth-sponsorship" aria-label="Require visa sponsorship">
        <option value="">— prefer not to say —</option>
        <option value="No">No</option>
        <option value="Yes">Yes</option>
      </select>
      <label class="wiz-label" for="wiz-auth-permit" style="margin-top:10px;font-weight:500;text-transform:none;letter-spacing:0">Work permit / visa type (optional)</label>
      <input class="wiz-input" id="wiz-auth-permit" placeholder="e.g. US Citizen, Green Card, EU Blue Card, H-1B" aria-label="Work permit type">
    </div>

    <!-- Step 5: Narrative (superpowers, achievement, proof) -->
    <div class="wiz-step" data-step="5">
      <span class="wiz-label">Your superpowers (3 short bullets) <em style="text-transform:none;color:var(--text-ter);font-weight:400;font-style:normal;letter-spacing:0">— optional but high-leverage</em></span>
      <div class="wiz-hint">What can you do that most people in your space typically can't? Be concrete.</div>
      <input class="wiz-input" id="wiz-super-1" placeholder="Superpower 1" aria-label="Superpower 1 — what most people in your space typically can't do" style="margin-bottom:6px">
      <input class="wiz-input" id="wiz-super-2" placeholder="Superpower 2" aria-label="Superpower 2 — what most people in your space typically can't do" style="margin-bottom:6px">
      <input class="wiz-input" id="wiz-super-3" placeholder="Superpower 3" aria-label="Superpower 3 — what most people in your space typically can't do" style="margin-bottom:14px">

      <span class="wiz-label">Best achievement (lead with this in interviews)</span>
      <div class="wiz-hint">Situation → action → measurable result. Specific numbers beat adjectives.</div>
      <textarea class="wiz-textarea" id="wiz-best"
        aria-label="Best achievement — situation, action, measurable result"
        placeholder="e.g. Led the migration of legacy ETL pipelines to a unified data platform serving 200+ analysts; cut nightly batch runtime from 6h to 45min and saved $2.4M/yr in cloud spend."></textarea>

      <span class="wiz-label">Proof points (optional but high-leverage)</span>
      <div class="wiz-hint">Public-facing things you can point to: case study, repo, talk, article, dashboard.</div>
      <div id="wiz-proof-list"></div>
      <button class="wiz-add-btn" onclick="wizAddProof()" style="margin-top:8px;width:100%">+ Add proof point</button>
    </div>

    <!-- Step 6: Review & generate -->
    <div class="wiz-step" data-step="6">
      <span class="wiz-label">Ready to ship</span>
      <div class="wiz-hint">We'll save your profile, render your CV PDF, and arm the pipeline. You can edit any field later in <code>config/profile.yml</code>.</div>
      <div class="wiz-summary" id="wiz-summary"></div>
    </div>

    <div class="onboard-actions">
      <button class="btn btn-ghost" id="wiz-back" onclick="wizBack()" style="display:none">← Back</button>
      <button class="btn btn-ghost" onclick="closeOnboard()" id="wiz-cancel">Cancel</button>
      <button class="btn btn-ghost" id="wiz-skip" onclick="wizSkip()" style="display:none" title="Skip this optional step (you can edit later in config/profile.yml)">Skip →</button>
      <button class="btn btn-apply-batch" id="onboard-btn" onclick="wizNext()">
        <span class="spinner onboard-spinner" id="onboard-spinner"></span>
        <span id="onboard-btn-label">✦ Scan &amp; Continue</span>
      </button>
    </div>
  </div>
</div>

<script>
  /* ── State ── */
  let allApps = [];
  let currentFilter = 'all';
  let searchQuery = '';
  let sortField = 'num';  // default to the catalog index → the directory opens 1→N
  let sortAsc = true;
  let activeDropdownKey = null;
  let refreshTimer = null;

  /* ── Theme (light/dark) ──
   * Three-state: 'light' | 'dark' | 'auto'
   * Default = 'auto' → respects OS prefers-color-scheme
   * Manual override persisted in localStorage as 'careerops:theme'
   * Sun/moon icon flips based on the *resolved* mode (what user sees).
   * Shift+T cycles through dark → light → auto. */
  const THEME_KEY = 'careerops:theme';
  function resolvedTheme() {
    const stored = localStorage.getItem(THEME_KEY);
    if (stored === 'light' || stored === 'dark') return stored;
    return matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  }
  function applyTheme() {
    const stored = localStorage.getItem(THEME_KEY);
    const root = document.documentElement;
    if (stored === 'light' || stored === 'dark') {
      root.setAttribute('data-theme', stored);
    } else {
      root.removeAttribute('data-theme'); // auto — let @media decide
    }
    const icon = document.getElementById('theme-icon');
    if (icon) icon.textContent = resolvedTheme() === 'light' ? '☼' : '☾';
  }
  function toggleTheme() {
    const cur = localStorage.getItem(THEME_KEY);
    // dark → light → auto → dark (cycle)
    const next = cur === 'dark' ? 'light' : cur === 'light' ? null : 'dark';
    if (next) localStorage.setItem(THEME_KEY, next);
    else      localStorage.removeItem(THEME_KEY);
    applyTheme();
    if (typeof showToast === 'function') {
      const label = next === 'light' ? 'Light theme' : next === 'dark' ? 'Dark theme' : 'Auto theme (follows OS)';
      showToast(label, 'info', 1800);
    }
  }
  // Listen for OS-level changes so 'auto' actually re-resolves.
  matchMedia('(prefers-color-scheme: light)').addEventListener('change', applyTheme);
  applyTheme();

  /* ── Helpers ── */
  // HTML-escape: protects element content + double-quoted attribute values.
  // Single quotes and backticks are escaped too because the table renderer
  // interpolates esc() output into single-quoted onclick="..." JS string
  // literals; without escaping ' an attacker-controlled company/role/notes
  // value (e.g. from a malicious JD) could break out of the JS string.
  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g,'&amp;')
      .replace(/</g,'&lt;')
      .replace(/>/g,'&gt;')
      .replace(/"/g,'&quot;')
      .replace(/'/g,'&#39;')
      .replace(/\\\`/g,'&#96;');
  }

  function statusClass(s) {
    const map = { evaluated:'s-evaluated', applied:'s-applied', responded:'s-responded',
                  interview:'s-interview', offer:'s-offer', rejected:'s-rejected',
                  discarded:'s-discarded', skip:'s-skip' };
    return map[(s||'').toLowerCase()] || 's-evaluated';
  }

  function scorePill(score) {
    if (!score) return '<span style="color:var(--text-ter)">—</span>';
    const n = parseFloat(score);
    const cls = isNaN(n) ? '' : n >= 4.0 ? ' score-high' : n >= 3.0 ? ' score-mid' : ' score-low';
    return '<span class="score' + cls + '">' + esc(score) + '</span>';
  }

  function ageLabel(days, needsFu) {
    if (days === null || days === undefined) return '—';
    const label = days === 0 ? 'today' : days + 'd';
    const cls = needsFu ? 'age-badge stale' : 'age-badge';
    return '<span class="' + cls + '">' + label + '</span>';
  }

  function avatarLetter(company) {
    return (company||'?').charAt(0).toUpperCase();
  }

  /* ── Comp cell rendering ── */
  function compCell(a) {
    if (!a.comp && !a.compPremium) {
      return '<td class="td-comp"><span style="color:var(--text-ter)">—</span></td>';
    }
    let cls = 'td-comp';
    let dotCls = 'unknown';
    if (a.compPremium) { cls += ' premium'; dotCls = 'premium'; }
    else if (a.highPaying) { cls += ' high'; dotCls = 'high'; }
    const dot = '<span class="comp-tier ' + dotCls + '"></span>';
    const label = a.comp || (a.compPremium ? 'premium' : '—');
    const tip = a.compPremium ? 'Premium-tier company (auto-included in High-Paying filter)' : (a.highPaying ? 'Meets high-paying threshold' : '');
    return '<td class="' + cls + '"' + (tip ? ' title="' + esc(tip) + '"' : '') + '>' + dot + esc(label) + '</td>';
  }

  /* ── Render applications table ── */
  function renderApps(apps) {
    const tbody = document.getElementById('apps-tbody');
    if (!apps.length) {
      // Empty-state copy adapts to setup status: pre-CV vs profile-but-no-apps.
      // window.cvExists is set by checkSetupStatus() on boot.
      const filterApplied = (typeof currentFilter !== 'undefined' && currentFilter && currentFilter !== 'all');
      let icon, title, sub;
      if (filterApplied) {
        icon = '🔍'; title = 'No applications match this filter';
        sub = 'Try clearing the filter or switching to "All".';
      } else if (window.cvExists === false) {
        icon = '📄'; title = 'Drop your resume to begin';
        sub = 'Press ⌘ , to import your CV. Takes ~2 min.';
      } else {
        icon = '🚀'; title = 'Profile is set — ready to hunt';
        sub = 'Add a job URL to <code>data/pipeline.md</code> or run <code>/career-ops scan</code> to find offers.';
      }
      tbody.innerHTML = '<tr><td colspan="8"><div class="empty"><div class="empty-icon">' + icon + '</div>' +
        '<div class="empty-title">' + title + '</div>' +
        '<div class="empty-sub">' + sub + '</div></div></td></tr>';
      return;
    }
    // Rows are doorways: the whole row clicks through to the role page (the
    // old ↗ Open button died with PR — it errored on report-less pool/Indeed
    // rows; the posting URL lives on the role page now). Apply stays per-row
    // for Evaluated roles; the report icon stays a direct shortcut.
    tbody.innerHTML = apps.map(a => {
      const isTracker = a.num != null; // a tracked application (applications.md row)
      const fuTag = a.needsFollowUp ? '<span class="followup-tag">⚡ ' + a.age + 'd</span>' : '';
      const cls = a.needsFollowUp ? ' class="followup-row"' : '';
      const reportBtn = a.reportLink
        ? '<a class="report-btn" href="/reports/' + esc(a.reportLink) + '" target="_blank" onclick="event.stopPropagation()" aria-label="Open report for ' + esc(a.company || a.index) + '" title="Open evaluation report">📄</a> '
        : '';
      const applyBtn = isTracker && a.status === 'evaluated'
        ? '<button class="btn-row-apply" onclick="event.stopPropagation();applyOne(\\'' + esc(a.num) + '\\')" aria-label="Apply to ' + esc(a.company || a.num) + ' and mark applied" title="Open job URL and mark Applied">Apply →</button>'
        : '';
      // Pending-review rows show NO real status until the user classifies (the
      // review-desk rule). Every other row's status is editable in place — the
      // dropdown writes applications.md for tracker rows, data/role-overrides
      // for the other lanes (openDropdown routes by key). Catalog # is shown
      // for ALL rows so the directory reads 1→N with no gaps.
      const statusBadge = a.pendingReview
        ? '<span class="status-badge" style="background:rgba(255,159,10,.16);color:var(--orange,#ff9f0a)" onclick="event.stopPropagation();hbSwitchTab(\\'review\\')" title="Emails awaiting your classification (tracker: ' + esc(a.status||'—') + ') — click to open Needs Review">pending review</span>'
        : '<span class="status-badge ' + statusClass(a.status) + '" onclick="event.stopPropagation();openDropdown(\\'' + esc(a.key) + '\\',this)" data-key="' + esc(a.key) + '" title="Click to change status">' + esc(a.status||'pending') + '</span>';
      // Column order is the user's scan order: identity + dates first,
      // verdict columns (score · comp · status) pinned at the right edge.
      return '<tr' + cls + ' onclick="rowClick(event,\\'' + esc(a.key) + '\\')" title="' + esc(a.notes || 'Open role page') + '">' +
        '<td class="td-num">' + esc(a.index) + '</td>' +
        '<td><div class="td-company"><div class="company-avatar">' + avatarLetter(a.company) + '</div>' + reportBtn + esc(a.company) + '</div></td>' +
        '<td class="td-role">' + esc(a.role) + '</td>' +
        '<td class="td-date">' + esc(a.date||'—') + '</td>' +
        '<td>' + ageLabel(a.age, a.needsFollowUp) + '</td>' +
        '<td>' + scorePill(a.score) + '</td>' +
        compCell(a) +
        '<td>' + statusBadge + fuTag + applyBtn + '</td>' +
        '</tr>';
    }).join('');
  }

  /* ── Open job URL in new tab (fetches URL from report) ── */
  async function openJobUrl(num, btn) {
    if (btn) btn.classList.add('disabled');
    try {
      const res = await fetch('/api/job-url?num=' + encodeURIComponent(num));
      const data = await res.json();
      if (data.ok && data.url) {
        window.open(data.url, '_blank', 'noopener,noreferrer');
      } else {
        showToast('No URL found in report for #' + num, 'error');
      }
    } catch (err) {
      showToast('Error opening URL: ' + err.message, 'error');
    } finally {
      if (btn) setTimeout(() => btn.classList.remove('disabled'), 800);
    }
  }

  /* ── Sorting ── */
  function sortBy(field) {
    if (sortField === field) sortAsc = !sortAsc;
    // Comp, score, date all default to descending (highest/most-recent first)
    else { sortField = field; sortAsc = !(field === 'date' || field === 'score' || field === 'comp'); }
    ['num','company','status','score','comp','date'].forEach(f => {
      const el = document.getElementById('sort-' + f);
      if (el) el.textContent = '';
    });
    const el = document.getElementById('sort-' + field);
    if (el) el.textContent = sortAsc ? '↑' : '↓';
    applyFilter();
  }

  function getSortVal(app, field) {
    if (field === 'score') return parseFloat(app.score) || 0;
    // Pool rows have no tracker number — they sort after tracker rows, in
    // rank order.
    if (field === 'num')   return app.index != null ? app.index : (app.num != null ? (parseInt(app.num) || 0) : 100000 + (app.rank || 0));
    if (field === 'date')  return app.date || '';
    if (field === 'comp')  return app.compSort || 0;
    return (app[field] || '').toLowerCase();
  }

  /* ── Filter + search ── */
  function setFilter(f, el) {
    currentFilter = f;
    // Update stat cards
    document.querySelectorAll('.stat-card').forEach(c => c.classList.remove('active'));
    document.querySelectorAll('[data-filter="' + f + '"]').forEach(c => c.classList.add('active'));
    // Update pills
    document.querySelectorAll('.filter-pill').forEach(p => p.classList.remove('active'));
    document.querySelectorAll('.filter-pill[data-filter="' + f + '"]').forEach(p => p.classList.add('active'));
    applyFilter();
  }

  // All Roles is the WHOLE directory: every lane (tracker, pool, aviation,
  // aecom, indeed, loose) folded into one gapless 1→N catalog from /api/roles
  // (user ask 06-12: "one concrete list of roles, no more overlapping
  // queues"). Tracker rows are enriched with the rich comp/age/follow-up
  // fields /api/data computes; other lanes derive age from their date. Every
  // row has a key and a role page — All Roles is a directory of those pages.
  var allRoles = [];
  async function refreshAllRoles() {
    try {
      const data = await (await fetch('/api/roles')).json();
      const rich = {};
      for (const a of allApps) rich['t' + a.num] = a;
      allRoles = (data.roles || []).map(r => {
        const x = rich[r.key] || {};
        return {
          key: r.key, index: r.index, num: r.num, rank: r.rank,
          company: r.company, role: r.role, source: r.source, lanes: r.lanes || [r.source],
          status: r.status || 'pending', date: r.date || null,
          score: r.score || x.score || null, notes: r.notes || x.notes || '',
          pendingReview: !!r.pendingReview, edited: !!r.edited,
          comp: r.comp || x.comp || null, compSort: x.compSort || 0,
          compLow: x.compLow, compHigh: x.compHigh, compKind: x.compKind, compPremium: x.compPremium,
          highPaying: !!x.highPaying, needsFollowUp: !!x.needsFollowUp, nextStepEmail: x.nextStepEmail || null,
          hasPdf: x.hasPdf, reportLink: x.reportLink || null, statusDate: x.statusDate || null,
          age: x.age != null ? x.age : (r.date ? Math.max(0, Math.floor((Date.now() - Date.parse(r.date)) / 86400000)) : null),
        };
      });
      applyFilter();
    } catch { /* the table keeps whatever was last rendered */ }
  }

  var rolesPage = 0, rolesPerPage = 32; // standard steps: 16/32/64/128
  function rolesGo(p) { rolesPage = p; applyFilter(); }
  function rolesPerPageChange() {
    rolesPerPage = parseInt(document.getElementById('roles-per-page')?.value, 10) || 32;
    rolesPage = 0;
    applyFilter();
  }

  function applyFilter() {
    searchQuery = (document.getElementById('search-input')?.value || '').toLowerCase().trim();
    let filtered = allRoles.slice();
    if (currentFilter === 'followup')      filtered = filtered.filter(a => a.needsFollowUp);
    else if (currentFilter === 'high-paying') filtered = filtered.filter(a => a.highPaying);
    else if (currentFilter === 'pipeline') filtered = filtered.filter(a => a.num == null); // never-applied inventory
    else if (currentFilter !== 'all')      filtered = filtered.filter(a => a.status === currentFilter);
    if (searchQuery) {
      // Multi-term AND across every visible field — "kong rejected" or
      // "manager 4.2" find what a single-field substring search can't.
      const terms = searchQuery.split(/\\s+/).filter(Boolean);
      filtered = filtered.filter(a => {
        const hay = ((a.company||'') + ' ' + (a.role||'') + ' ' + (a.notes||'') + ' ' +
          (a.status||'') + ' ' + (a.num||'') + ' #' + (a.index||'') + ' ' + (a.date||'') + ' ' +
          (a.score||'') + ' ' + (a.comp||'') + ' ' + (a.source||'') + ' ' + ((a.lanes||[]).join(' '))).toLowerCase();
        return terms.every(t => hay.includes(t));
      });
    }
    // Sort
    filtered = [...filtered].sort((a, b) => {
      const av = getSortVal(a, sortField), bv = getSortVal(b, sortField);
      return sortAsc ? (av > bv ? 1 : -1) : (av < bv ? 1 : -1);
    });
    // Paginate (per-page selector: 16/32/64/128)
    const pages = Math.max(1, Math.ceil(filtered.length / rolesPerPage));
    if (rolesPage >= pages) rolesPage = pages - 1;
    document.getElementById('apps-count') && (document.getElementById('apps-count').textContent =
      filtered.length + ' of ' + allRoles.length);
    renderApps(filtered.slice(rolesPage * rolesPerPage, (rolesPage + 1) * rolesPerPage));
    const pager = document.getElementById('roles-pager');
    if (pager) pager.innerHTML = hbPager(rolesPage, pages, 'rolesGo');
  }

  /* ── Render sidebar sections ── */
  function renderFollowUps(apps) {
    const list = document.getElementById('followup-list');
    const fu = apps.filter(a => a.needsFollowUp);
    if (!fu.length) {
      list.innerHTML = '<div style="font-size:12px;color:var(--text-ter);padding:8px 0">No follow-ups needed</div>';
      return;
    }
    list.innerHTML = fu.slice(0, 10).map(a =>
      '<div class="followup-item">' +
        '<div class="followup-info">' +
          '<div class="followup-company">' + esc(a.company) + '</div>' +
          '<div class="followup-age">' + (a.nextStepEmail ? '✉ possible next step — check email' : (a.silenceDays ?? a.age) + 'd silent — follow up now') + '</div>' +
        '</div>' +
        '<span class="status-badge ' + statusClass(a.status) + '" style="cursor:pointer" onclick="openDropdown(\\'' + esc(a.num) + '\\',this)" data-num="' + esc(a.num) + '">' + esc(a.status||'—') + '</span>' +
      '</div>'
    ).join('');
  }

  function renderPipeline(pipeline) {
    const list = document.getElementById('pipeline-list');
    const pending = (pipeline.pending||[]).filter(p => !p.done);
    const processed = (pipeline.processed||[]).slice(0, 5);
    document.getElementById('sidebar-pipeline-count').textContent = pending.length + ' pending';

    if (!pending.length && !processed.length) {
      list.innerHTML = '<div style="font-size:12px;color:var(--text-ter);padding:8px 0">Queue empty — add URLs to data/pipeline.md</div>';
      return;
    }
    list.innerHTML = [
      ...pending.map(p => '<div class="pipeline-item"><div class="pipeline-dot dot-pending"></div><div class="pipeline-url" title="' + esc(p.url) + '">' + esc(p.url) + '</div></div>'),
      ...processed.map(p => '<div class="pipeline-item"><div class="pipeline-dot dot-done"></div><div class="pipeline-url" title="' + esc(p.url) + '" style="opacity:.4">' + esc(p.url) + '</div></div>'),
    ].join('');
  }

  /* ── Stats ── */
  function renderStats(stats) {
    // Zero-state: replace the 9-card wall-of-zeros with a friendlier hero.
    // We only swap when BOTH lifetime stats and pipeline are empty —
    // otherwise the user has signal worth showing.
    const isEmpty = (stats.total | 0) === 0 && (stats.pending | 0) === 0;
    const grid = document.getElementById('stats-grid');
    const zero = document.getElementById('stats-zero');
    if (zero && grid) {
      if (isEmpty) {
        grid.style.display = 'none';
        zero.hidden = false;
      } else {
        grid.style.display = '';
        zero.hidden = true;
      }
    }

    document.getElementById('s-total').textContent     = stats.total;
    document.getElementById('s-applied').textContent   = stats.applied;
    document.getElementById('s-responded').textContent = stats.responded;
    document.getElementById('s-interview').textContent = stats.interview;
    document.getElementById('s-offer').textContent     = stats.offer;
    document.getElementById('s-followup').textContent  = stats.followUp;
    document.getElementById('s-evaluated').textContent = stats.evaluated;
    document.getElementById('s-rejected').textContent  = stats.rejected;
    document.getElementById('s-pending').textContent   = stats.pending;

    // Today's Activity panel
    if (stats.today) {
      const t = stats.today;
      document.getElementById('today-applied').textContent    = t.applied;
      document.getElementById('today-pending').textContent    = stats.pending;
      document.getElementById('today-interviews').textContent = stats.interview;
      document.getElementById('today-high-paying').textContent = stats.highPaying || 0;
      document.getElementById('today-applied-sub').textContent = t.applied === 1 ? 'submission' : 'submissions';
      // Date in local format (e.g., "Mon May 4")
      const d = new Date(t.date + 'T00:00:00');
      const dateStr = d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
      document.getElementById('today-date').textContent = dateStr;
    }
  }

  // Apply banner removed at user request (2026-06-13) — it was noise. The
  // Apply Queue tab + the per-row Apply button cover the same ground.
  function updateApplyBanner() { /* no-op: banner removed */ }

  /* ── Status dropdown ── (works on ANY lane via the role key) */
  function openDropdown(key, triggerEl) {
    activeDropdownKey = key;
    const dd = document.getElementById('status-dropdown');
    dd.classList.toggle('open');
    if (dd.classList.contains('open')) {
      const rect = triggerEl.getBoundingClientRect();
      dd.style.position = 'fixed';
      dd.style.top = (rect.bottom + 4) + 'px';
      dd.style.left = rect.left + 'px';
    }
  }

  async function applyStatus(newStatus) {
    const key = activeDropdownKey;
    document.getElementById('status-dropdown').classList.remove('open');
    if (!key) return;
    // Tracker rows keep their status canonical in applications.md (the existing
    // path, num = key without the 't'); every other lane writes to
    // data/role-overrides.json via /api/role/update.
    const isTracker = /^t\\d/.test(String(key));
    try {
      const res = isTracker
        ? await fetch('/api/update-status', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ num: String(key).slice(1), status: newStatus }) })
        : await fetch('/api/role/update', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key, status: newStatus }) });
      const data = await res.json();
      if (data.ok) { showToast('Updated ' + key + ' → ' + newStatus, 'success'); refresh(); }
      else showToast(data.error || 'Update failed', 'error');
    } catch { showToast('Network error', 'error'); }
  }

  document.addEventListener('click', e => {
    const dd = document.getElementById('status-dropdown');
    if (dd.classList.contains('open') && !dd.contains(e.target) && !e.target.closest('.status-badge')) {
      dd.classList.remove('open');
    }
  });

  function rowClick(event, numOrKey) {
    // The whole row is a doorway to the all-in-one role page. Tracker rows
    // pass a bare number; pool rows pass their full key ('p18').
    const s = String(numOrKey);
    goRole(/^[tpvaix]\\d/.test(s) ? s : 't' + s);
  }

  /* ── Gmail ── */
  // Holds the latest /api/gmail/status snapshot so multiple UI bits
  // (header pill, sidebar card, modal) read from one source of truth.
  let gmailStatus = null;

  async function refreshGmail() {
    try {
      // Status is the gate. /api/gmail/inbox 401s when not configured or no
      // tokens — no point burning that request and littering the network
      // panel with red rows. Only hit /inbox once we know we can authenticate.
      const statusRes = await fetch('/api/gmail/status');
      gmailStatus = statusRes.ok ? await statusRes.json() : null;
      if (!gmailStatus || !gmailStatus.configured || !gmailStatus.hasTokens || gmailStatus.refreshFailed) {
        renderGmailConnect();
        return;
      }
      const inboxRes = await fetch('/api/gmail/inbox');
      if (inboxRes.status === 401) { renderGmailConnect(); return; }
      // Connected: the grouped Inbox view (hbRenderInbox via refreshBrain) owns
      // #gmail-content from here — one conversation group per company+role.
      const btn = document.getElementById('gmail-header-status');
      if (btn) btn.innerHTML = '<span class="gmail-dot"></span><span style="font-size:12px;color:var(--text-sec);margin-left:6px">Gmail</span>';
      refreshBrain();
    } catch {}
  }

  function renderGmailConnect() {
    const c = document.getElementById('gmail-content');
    const btn = document.getElementById('gmail-header-status');
    const s = gmailStatus;
    // Header pill summarizes status at a glance.
    if (btn) {
      if (!s) {
        btn.innerHTML = '<a href="/auth/gmail" class="btn btn-gmail">🔗 Connect Gmail</a>';
      } else if (!s.configured) {
        btn.innerHTML = '<button class="btn btn-gmail" onclick="showGmailSetup()" title="Gmail credentials missing in .env">⚙ Gmail setup</button>';
      } else if (s.refreshFailed) {
        btn.innerHTML = '<a href="/auth/gmail" class="btn btn-gmail" title="Saved Gmail authorization is no longer valid — re-authorize">🔄 Reconnect Gmail</a>';
      } else {
        btn.innerHTML = '<a href="/auth/gmail" class="btn btn-gmail">🔗 Connect Gmail</a>';
      }
    }
    // Inline sidebar card mirrors the header but with more guidance.
    if (c && s) {
      if (!s.configured) {
        c.innerHTML =
          '<div class="gmail-connect-card">' +
            '<p style="font-size:13px;color:var(--text-sec);margin-bottom:10px">Gmail credentials are <strong style="color:var(--orange)">not configured</strong> in your <code>.env</code>.</p>' +
            '<p style="font-size:11px;color:var(--text-ter);margin-bottom:14px">Missing: ' + s.missingEnv.map(m => '<code>' + esc(m) + '</code>').join(', ') + '</p>' +
            '<a class="btn btn-gmail" href="/auth/gmail" style="display:block;text-align:center">Open setup guide →</a>' +
            '<button onclick="showGmailSetup()" style="background:none;border:none;color:var(--link);font-size:11px;cursor:pointer;margin-top:8px;padding:0;width:100%">View status &amp; diagnostic</button>' +
          '</div>';
      } else if (s.refreshFailed) {
        c.innerHTML =
          '<div class="gmail-connect-card">' +
            '<p style="font-size:13px;color:var(--text-sec);margin-bottom:10px">Gmail authorization is <strong style="color:var(--orange)">no longer valid</strong>' + (s.refreshError ? ' (<code>' + esc(s.refreshError) + '</code>)' : '') + '. This happens when the OAuth client in <code>.env</code> changes — the saved tokens can’t refresh anymore.</p>' +
            '<a class="btn btn-gmail" href="/auth/gmail" style="display:block;text-align:center">🔄 Reconnect Gmail</a>' +
            '<p style="font-size:11px;color:var(--text-ter);margin-top:10px">Scope: <code>gmail.readonly</code> · We never send or delete.</p>' +
          '</div>';
      } else {
        c.innerHTML =
          '<div class="gmail-connect-card">' +
            '<p style="font-size:13px;color:var(--text-sec);margin-bottom:10px">Watch for recruiter replies, interview invites, and verification codes.</p>' +
            '<a id="gmail-connect-btn" href="/auth/gmail" class="btn btn-gmail" style="display:block;text-align:center">🔗 Connect Gmail</a>' +
            '<p style="font-size:11px;color:var(--text-ter);margin-top:10px">Scope: <code>gmail.readonly</code> · We never send or delete.</p>' +
          '</div>';
      }
    }
  }

  // In-app modal that surfaces the live /api/gmail/status diagnostic +
  // step-by-step setup. Replaces the prior JS alert() which was unreadable.
  async function showGmailSetup() {
    let s = gmailStatus;
    if (!s) {
      try { s = await (await fetch('/api/gmail/status')).json(); } catch { s = null; }
    }
    const overlay = document.getElementById('gmail-setup-modal');
    if (!overlay) return;
    const body = overlay.querySelector('.gsm-body');
    const dot = (ok) => '<span class="gsm-dot ' + (ok ? 'ok' : 'bad') + '"></span>';
    const steps = !s ? '<div class="gsm-loading">Loading diagnostic…</div>' : (
      '<ul class="gsm-checklist">' +
        '<li>' + dot(s.hasClientId) + 'GMAIL_CLIENT_ID</li>' +
        '<li>' + dot(s.hasClientSecret) + 'GMAIL_CLIENT_SECRET</li>' +
        '<li>' + dot(s.hasTokens && !s.refreshFailed) + 'OAuth tokens saved' + (s.refreshFailed ? ' <em>(refresh failing — reconnect required)</em>' : s.tokenExpired ? ' <em>(expired — will auto-refresh)</em>' : '') + '</li>' +
        '<li>' + dot(s.polling) + 'Inbox polling active' + (s.fastPolling ? ' <em>(fast mode)</em>' : '') + '</li>' +
      '</ul>' +
      '<div class="gsm-meta">' +
        '<div><span class="gsm-meta-label">Redirect URI</span><div class="gsm-copy"><code id="gsm-redirect">' + esc(s.redirectUri) + '</code><button class="gsm-copy-btn" data-target="gsm-redirect">Copy</button></div></div>' +
        '<div style="margin-top:10px"><span class="gsm-meta-label">Scope</span><div><code>' + esc(s.scope) + '</code></div></div>' +
        (s.lastScannedAt ? '<div style="margin-top:10px"><span class="gsm-meta-label">Last scan</span><div>' + new Date(s.lastScannedAt).toLocaleString() + '</div></div>' : '') +
        (s.cachedSignalCount ? '<div style="margin-top:10px"><span class="gsm-meta-label">Cached signals</span><div>' + s.cachedSignalCount + ' total · ' + s.activeSignalCount + ' unread</div></div>' : '') +
      '</div>' +
      '<div class="gsm-actions">' +
        (!s.configured
          ? '<a class="btn btn-apply-batch" href="/auth/gmail">Open setup guide →</a>'
          : (s.hasTokens
            ? '<a class="' + (s.refreshFailed ? 'btn btn-apply-batch' : 'btn btn-ghost') + '" href="/auth/gmail">' + (s.refreshFailed ? 'Reconnect Gmail →' : 'Re-authorize') + '</a><button class="btn btn-ghost" style="color:var(--red);border-color:rgba(255,69,58,.3)" onclick="disconnectGmail()">Disconnect</button>'
            : '<a class="btn btn-apply-batch" href="/auth/gmail">Connect Gmail →</a>')) +
      '</div>'
    );
    body.innerHTML =
      '<h2>Gmail connection</h2>' +
      '<p class="gsm-sub">Diagnostic + setup guide. Status refreshes every time you open this dialog.</p>' +
      steps;
    overlay.classList.add('open');
    // Wire copy buttons (delegated each open)
    overlay.querySelectorAll('.gsm-copy-btn').forEach(btn => {
      btn.onclick = async () => {
        const target = document.getElementById(btn.dataset.target);
        try {
          await navigator.clipboard.writeText(target.textContent.trim());
          const orig = btn.textContent;
          btn.textContent = '✓ Copied';
          setTimeout(() => { btn.textContent = orig; }, 1500);
        } catch { btn.textContent = 'Press ⌘C'; }
      };
    });
  }

  function closeGmailSetup() {
    const overlay = document.getElementById('gmail-setup-modal');
    if (overlay) overlay.classList.remove('open');
  }

  async function disconnectGmail() {
    if (!confirm('Disconnect Gmail? Your tokens will be wiped from this server. You can reconnect anytime.')) return;
    try {
      const res = await fetch('/api/gmail/disconnect', { method: 'POST' });
      const data = await res.json();
      if (data.ok) {
        showToast('Gmail disconnected · revoke fully at myaccount.google.com/permissions', 'info', 5000);
        closeGmailSetup();
        await refreshGmail();
      } else {
        showToast('Disconnect failed', 'error');
      }
    } catch { showToast('Disconnect failed (network)', 'error'); }
  }

  function renderGmailSignals(signals, scannedAt, connected) {
    const c = document.getElementById('gmail-content');
    const btn = document.getElementById('gmail-header-status');

    if (!connected) { renderGmailConnect(); return; }

    if (btn) btn.innerHTML = '<span class="gmail-dot"></span><span style="font-size:12px;color:var(--text-sec);margin-left:6px">Gmail</span>';

    // Auto-sort feed: no Mark-as/Dismiss buttons. Confident signals already
    // wrote the tracker at scan time; confirmations are auto-filed; only
    // low-confidence "possible next step" flags ask for a human glance.
    const acks = signals.filter(s => s.signal === 'received');
    const ackLine = acks.length
      ? '<div style="font-size:11px;color:var(--text-ter);text-align:center;padding:8px 0 2px" title="' + esc(acks.map(a => a.company).join(', ')) + '">✓ ' + acks.length + ' application confirmation' + (acks.length === 1 ? '' : 's') + ' auto-filed</div>'
      : '';
    // Feed = things worth a glance: auto-applied updates (✓ receipts) and
    // low-confidence next-step flags. Quietly-filed signals (status already
    // correct, or dismissed in the pre-auto-sort era) stay out.
    const feed = signals.filter(s => s.signal !== 'received' && (!s.dismissed || s.autoApplied))
      .sort((a, b) => (new Date(b.date).getTime() || 0) - (new Date(a.date).getTime() || 0));
    if (!feed.length) {
      c.innerHTML = '<div style="font-size:12px;color:var(--text-ter);text-align:center;padding:12px 0 4px">' +
        (scannedAt ? 'No new signals since ' + new Date(scannedAt).toLocaleTimeString() : 'No signals detected yet.') +
        '</div>' + ackLine;
      return;
    }

    c.innerHTML = feed.slice(0, 8).map(s => {
      const typeClass = 'signal-' + s.signal;
      const typeLabel = s.signal === 'unknown' ? 'Response?' : s.signal.charAt(0).toUpperCase() + s.signal.slice(1);
      const codeDisplay = (s.signal === 'verification' && s.codes && s.codes.length)
        ? s.codes.map(c => c.type === 'numeric'
            ? '<div class="vcode-value" style="margin:6px 0;font-size:22px">' + esc(c.value) + '</div>'
            : '<a class="vcode-link" href="' + esc(c.value) + '" target="_blank">Confirm link →</a>'
          ).join('')
        : '';
      const outcome = s.autoApplied
        ? '<div style="font-size:11px;color:var(--green,#34c759);padding-top:6px">✓ Tracker auto-updated: #' + esc(s.num) + ' → ' + esc(s.autoApplied) + '</div>'
        : s.userResponded
        ? '<div style="font-size:11px;color:var(--green,#34c759);padding-top:6px">✓ You replied ' + esc(String(s.respondedAt || '').slice(0, 10)) + '</div>'
        : (s.signal === 'unknown'
          ? '<div style="font-size:11px;color:var(--orange,#ff9f0a);padding-top:6px">🧐 Response — reasoning unknown. Read it, then tell the agent what it was.</div>'
          : s.unmatched
          ? '<div style="font-size:11px;color:var(--orange,#ff9f0a);padding-top:6px">⚠ Not in your tracker — untracked application?</div>'
          : s.signal === 'interview'
          ? '<div style="font-size:11px;color:var(--orange,#ff9f0a);padding-top:6px">⚠ Possible next step — check the email</div>'
          : '');
      // Respond = pre-filled Gmail COMPOSE in a new tab. Never sends — the
      // user always hits Send themselves (ethics rule: no auto-send, ever).
      const mailBtns = (!s.autoApplied && !s.userResponded && ['interview', 'unknown', 'rejected'].includes(s.signal))
        ? '<div class="signal-actions">' +
            '<a class="signal-btn" style="text-decoration:none" href="https://mail.google.com/mail/u/0/#all/' + esc(s.id) + '" target="_blank" rel="noopener">✉ Open email</a>' +
            (gmailReplyAddr(s.from)
              ? '<a class="signal-btn signal-btn-confirm" style="text-decoration:none;background:var(--purple)" href="' + esc(gmailComposeUrl(s)) + '" target="_blank" rel="noopener" title="Opens a pre-filled Gmail draft — nothing sends until you hit Send">↩ Respond</a>'
              : '') +
          '</div>'
        : '';
      return '<div class="signal-card" data-id="' + esc(s.id) + '">' +
        '<div class="signal-header">' +
          '<div class="signal-company">' + esc(s.company) + (s.num ? ' <span style="color:var(--text-ter)">#' + esc(s.num) + '</span>' : '') + '</div>' +
          '<span class="signal-type ' + typeClass + '">' + typeLabel + '</span>' +
        '</div>' +
        '<div class="signal-subject">' + esc(s.subject) + '</div>' +
        codeDisplay +
        (codeDisplay ? '' : '<div class="signal-snippet">' + esc(s.snippet.substring(0,120)) + '…</div>') +
        (s.signal === 'verification' && s.codes?.length && s.codes[0].type === 'numeric'
          ? '<div class="signal-actions"><button class="signal-btn signal-btn-confirm" style="background:var(--purple)" onclick="copyCode(\\'' + esc(s.codes[0].value) + '\\',this)">Copy code</button></div>'
          : '') +
        mailBtns +
        outcome +
      '</div>';
    }).join('') + ackLine;
  }

  // Reply helpers — links only; the dashboard never sends mail.
  function gmailReplyAddr(from) {
    const m = (from || '').match(/<([^>]+)>/) || (from || '').match(/[\\w.+-]+@[\\w.-]+/);
    return m ? (m[1] || m[0]) : '';
  }
  function gmailComposeUrl(s) {
    const to = gmailReplyAddr(s.from);
    const disp = (s.from || '').replace(/<[^>]*>/, '').replace(/["']/g, '').trim();
    let name = 'there';
    if (disp && disp.indexOf('@') === -1) {
      const parts = disp.split(/[\\s,]+/).filter(Boolean);
      name = disp.indexOf(',') !== -1 ? parts[parts.length - 1] : parts[0];
    } else if (to) {
      const local = to.split('@')[0].split(/[._-]/)[0];
      name = local ? local.charAt(0).toUpperCase() + local.slice(1) : 'there';
    }
    const about = s.role ? 'the ' + s.role + ' role' : 'my application' + (s.company ? ' to ' + s.company : '');
    const body = 'Hi ' + name + ',\\n\\nThank you for your email regarding ' + about + '. ';
    return 'https://mail.google.com/mail/?view=cm&fs=1&to=' + encodeURIComponent(to) +
      '&su=' + encodeURIComponent('Re: ' + (s.subject || '')) + '&body=' + encodeURIComponent(body);
  }

  // showGmailSetup is defined above (in the Gmail block) — it now opens a
  // proper modal with live diagnostic. This stub remains only to keep older
  // event-handler references alive during partial refreshes.

  /* ── Verification Codes ── */
  async function renderVerificationCodes() {
    try {
      const res = await fetch('/api/gmail/codes');
      const { codes } = await res.json();
      const section = document.getElementById('verification-section');
      const list = document.getElementById('verification-list');
      const countEl = document.getElementById('vcode-count');
      if (!codes || !codes.length) { section.style.display = 'none'; return; }
      section.style.display = '';
      countEl.textContent = codes.length;
      const now = Date.now();
      list.innerHTML = codes.map(c => {
        const mins = Math.max(0, Math.ceil((c.expiresAt - now) / 60000));
        if (c.type === 'link') {
          return '<div class="vcode-card">' +
            '<div class="vcode-company">' + esc(c.company) + '</div>' +
            '<a class="vcode-link" href="' + esc(c.value) + '" target="_blank" rel="noopener">Confirm link →</a>' +
            '<div class="vcode-meta">' + esc(c.subject) + '</div>' +
            '<span class="vcode-expire">' + mins + 'm left</span>' +
          '</div>';
        }
        return '<div class="vcode-card">' +
          '<button class="vcode-copy" onclick="copyCode(\\'' + esc(c.value) + '\\',this)">Copy</button>' +
          '<div class="vcode-company">' + esc(c.company) + '</div>' +
          '<div class="vcode-value">' + esc(c.value) + '</div>' +
          '<div class="vcode-meta">' + esc(c.subject) + '</div>' +
          '<span class="vcode-expire">' + mins + 'm left</span>' +
        '</div>';
      }).join('');
    } catch {}
  }

  function copyCode(value, btn) {
    navigator.clipboard.writeText(value).then(() => {
      btn.textContent = 'Copied!';
      btn.classList.add('copied');
      showToast('Code ' + value + ' copied', 'success');
      setTimeout(() => { btn.textContent = 'Copy'; btn.classList.remove('copied'); }, 2000);
    });
  }

  /* ── Auto-Apply ── */
  let aaPolling = null;

  async function autoApplySelected() {
    const checked = [...document.querySelectorAll('.apply-checkbox:checked')];
    if (!checked.length) return;

    const nums = checked.map(cb => cb.dataset.num);
    document.getElementById('apply-modal').classList.remove('open');
    document.getElementById('auto-apply-overlay').classList.add('active');
    document.getElementById('aa-log').innerHTML = '';
    document.getElementById('aa-company').textContent = 'Starting...';
    document.getElementById('aa-step').textContent = 'Initializing browser';
    document.getElementById('aa-progress').style.width = '0%';
    document.getElementById('aa-stop-btn').style.display = '';
    document.getElementById('aa-close-btn').style.display = 'none';

    try {
      const res = await fetch('/api/auto-apply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ nums, mode: 'auto' }),
      });
      const data = await res.json();
      if (!data.ok) { showToast(data.error || 'Failed to start', 'error'); closeAutoApply(); return; }
      aaPolling = setInterval(pollAutoApplyStatus, 2000);
    } catch (err) {
      showToast('Error: ' + err.message, 'error');
      closeAutoApply();
    }
  }

  async function pollAutoApplyStatus() {
    try {
      const res = await fetch('/api/auto-apply/status');
      const s = await res.json();
      const total = s.completed.length + s.remaining + (s.current ? 1 : 0);
      const done = s.completed.length;
      document.getElementById('aa-progress').style.width = (total > 0 ? (done / total * 100) : 0) + '%';

      if (s.current) {
        document.getElementById('aa-company').textContent = s.current.company || 'Processing...';
        document.getElementById('aa-step').textContent = s.current.step || 'Working...';
      }

      const log = document.getElementById('aa-log');
      log.innerHTML = s.completed.map(c => {
        const cls = c.status === 'success' ? 'aa-log-ok' : c.status === 'skipped' ? 'aa-log-skip' : 'aa-log-err';
        const icon = c.status === 'success' ? '✓' : c.status === 'skipped' ? '→' : '✗';
        return '<div class="' + cls + '">' + icon + ' #' + esc(c.num) + ' ' + esc(c.company || '') + (c.error ? ' — ' + esc(c.error) : '') + '</div>';
      }).join('');
      log.scrollTop = log.scrollHeight;

      if (!s.active) {
        clearInterval(aaPolling);
        aaPolling = null;
        document.getElementById('aa-company').textContent = 'Done';
        document.getElementById('aa-step').textContent = done + ' processed';
        document.getElementById('aa-progress').style.width = '100%';
        document.getElementById('aa-stop-btn').style.display = 'none';
        document.getElementById('aa-close-btn').style.display = '';
        refresh();
      }
    } catch {}
  }

  async function stopAutoApply() {
    try {
      await fetch('/api/auto-apply/stop', { method: 'POST' });
      document.getElementById('aa-step').textContent = 'Stopping...';
    } catch {}
  }

  function closeAutoApply() {
    document.getElementById('auto-apply-overlay').classList.remove('active');
    clearInterval(aaPolling);
    aaPolling = null;
    refresh();
  }

  /* ── Autopilot ── */
  let autopilotPolling = null;

  async function toggleAutopilot() {
    try {
      const res = await fetch('/api/autopilot/toggle', { method: 'POST' });
      const data = await res.json();
      updateAutopilotUI(data.running);
      if (data.running) {
        showToast('Autopilot started — applying to all eligible roles', 'success');
        autopilotPolling = setInterval(pollAutopilotStatus, 3000);
        pollAutopilotStatus();
      } else {
        showToast('Autopilot stopped', 'success');
        clearInterval(autopilotPolling);
        autopilotPolling = null;
        refresh();
      }
    } catch (err) {
      showToast('Error: ' + err.message, 'error');
    }
  }

  function updateAutopilotUI(running) {
    const btn = document.getElementById('autopilot-btn');
    const bar = document.getElementById('autopilot-bar');
    const logPanel = document.getElementById('autopilot-log-panel');
    if (running) {
      btn.classList.add('active');
      btn.textContent = '🤖 Autopilot ON';
      bar.classList.add('show');
    } else {
      btn.classList.remove('active');
      btn.textContent = '🤖 Autopilot';
      bar.classList.remove('show');
      if (logPanel) logPanel.style.display = 'none';
    }
  }

  async function pollAutopilotStatus() {
    try {
      const res = await fetch('/api/autopilot/status');
      const s = await res.json();
      if (!s.running) {
        updateAutopilotUI(false);
        clearInterval(autopilotPolling);
        autopilotPolling = null;
        refresh();
        renderManualQueue(); // show any new manual-apply apps after cycle ends
        return;
      }
      document.getElementById('ap-applied').textContent = s.applied;
      document.getElementById('ap-failed').textContent = s.failed;
      const skippedEl = document.getElementById('ap-skipped');
      const cyclesEl = document.getElementById('ap-cycles');
      if (skippedEl) skippedEl.textContent = s.skipped;
      if (cyclesEl) cyclesEl.textContent = s.cycles;

      const sub = document.getElementById('autopilot-bar-sub');
      if (s.currentCompany) {
        sub.textContent = s.currentStep || ('Processing ' + s.currentCompany);
      } else if (s.currentStep) {
        sub.textContent = s.currentStep;
      } else {
        sub.textContent = 'Scanning for new roles...';
      }

      // Uptime
      if (s.startedAt) {
        const mins = Math.floor((Date.now() - new Date(s.startedAt).getTime()) / 60000);
        const hrs = Math.floor(mins / 60);
        const uptimeEl = document.getElementById('ap-uptime');
        if (uptimeEl) uptimeEl.textContent = hrs > 0 ? hrs + 'h ' + (mins % 60) + 'm uptime' : mins + 'm uptime';
      }

      // Render activity log
      const logPanel = document.getElementById('autopilot-log-panel');
      const logEntries = document.getElementById('ap-log-entries');
      if (s.log && s.log.length > 0) {
        logPanel.style.display = '';
        logEntries.innerHTML = s.log.slice().reverse().slice(0, 30).map(e => {
          const ts = new Date(e.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
          const icon = e.status === 'applied' ? '\\u2713' : e.status === 'failed' ? '\\u2717' : e.status === 'crash' ? '\\u26A0' : '\\u2192';
          const statusCls = 'ap-log-' + e.status;
          const statusLabel = e.status.charAt(0).toUpperCase() + e.status.slice(1);
          return '<div class="ap-log-entry">' +
            '<span class="ap-log-ts">' + ts + '</span>' +
            '<span class="ap-log-company">' + esc(e.company || '-') + '</span>' +
            '<span class="ap-log-role">' + esc(e.role || '') + '</span>' +
            '<span class="ap-log-status ' + statusCls + '">' + statusLabel + '</span>' +
            (e.error ? '<span style="font-size:10px;color:var(--text-ter);max-width:200px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="' + esc(e.error) + '">' + esc(e.error.substring(0, 40)) + '</span>' : '') +
            '</div>';
        }).join('');
      } else {
        logPanel.style.display = 'none';
      }
    } catch {}
  }

  // Check if autopilot was already running on page load
  async function checkAutopilotStatus() {
    try {
      const res = await fetch('/api/autopilot/status');
      const s = await res.json();
      if (s.running) {
        updateAutopilotUI(true);
        autopilotPolling = setInterval(pollAutopilotStatus, 3000);
        pollAutopilotStatus();
      }
    } catch {}
  }

  /* ── Manual Apply Queue ── */
  async function renderManualQueue() {
    try {
      const res = await fetch('/api/autopilot/manual');
      const { queue } = await res.json();
      const section = document.getElementById('manual-queue-section');
      const list = document.getElementById('manual-queue-list');
      const countEl = document.getElementById('mq-count');
      if (!queue || queue.length === 0) {
        section.style.display = 'none';
        return;
      }
      section.style.display = '';
      countEl.textContent = queue.length + ' app' + (queue.length !== 1 ? 's' : '');
      list.innerHTML = queue.map(item => {
        const applyLink = item.url
          ? '<a class="mq-link" href="' + esc(item.url) + '" target="_blank" rel="noopener">🔗 Apply</a>'
          : '';
        const reportLink = item.reportLink
          ? '<a class="mq-link" href="/' + esc(item.reportLink) + '" target="_blank" rel="noopener">📄 Report</a>'
          : '';
        const reasonLabel = item.reason === 'CAPTCHA required'
          ? '🔒 CAPTCHA'
          : item.reason === 'No fillable form found'
          ? '📋 No auto-form'
          : esc(item.reason);
        return '<div class="mq-item">' +
          '<div class="mq-header">' +
            '<span class="mq-company">' + esc(item.company) + '</span>' +
            '<span class="mq-score">' + esc(item.score) + '</span>' +
          '</div>' +
          '<div class="mq-role">' + esc(item.role) + '</div>' +
          '<div class="mq-reason">' + reasonLabel + '</div>' +
          '<div class="mq-actions">' +
            applyLink +
            reportLink +
            '<button class="mq-done-btn" onclick="markManualDone(' + esc(item.num) + ')">✓ Mark Applied</button>' +
          '</div>' +
        '</div>';
      }).join('');
    } catch {}
  }

  async function markManualDone(num) {
    try {
      await fetch('/api/autopilot/manual?num=' + encodeURIComponent(num), { method: 'DELETE' });
      // Also update status to Applied in tracker
      try {
        await fetch('/api/update-status', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ num: String(num), status: 'Applied' }),
        });
      } catch {}
      showToast('Marked #' + num + ' as Applied', 'success');
      renderManualQueue();
      refresh();
    } catch (err) {
      showToast('Error: ' + err.message, 'error');
    }
  }

  /* ── Toast ── */
  let toastTimer;
  function showToast(msg, type = 'success', durationMs = 3000) {
    const t = document.getElementById('toast');
    t.textContent = msg;
    t.className = 'toast show toast-' + type;
    // Errors get role=alert (interrupting) so AT users hear them immediately;
    // success/info stay role=status (polite) so they don't barge in.
    t.setAttribute('role', type === 'error' ? 'alert' : 'status');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), durationMs);
  }

  /* ── Apply modal ── */
  function openApplyModal() {
    document.getElementById('apply-modal').classList.add('open');
    updateApplyList();
  }

  function closeApplyModal(event) {
    if (event && event.target !== document.getElementById('apply-modal')) return;
    document.getElementById('apply-modal').classList.remove('open');
  }

  function updateApplyList() {
    const slider = document.getElementById('apply-threshold');
    const threshold = parseFloat(slider.value);
    document.getElementById('apply-threshold-val').textContent = threshold.toFixed(1);

    const eligible = allApps.filter(a => {
      const s = parseFloat(a.score);
      return a.status === 'evaluated' && !isNaN(s) && s >= threshold;
    }).sort((a, b) => (parseFloat(b.score) || 0) - (parseFloat(a.score) || 0));

    const list = document.getElementById('apply-list');
    if (!eligible.length) {
      list.innerHTML = '<div class="modal-empty">No evaluated roles above ' + threshold.toFixed(1) + '/5.<br>Lower the threshold or run more evaluations.</div>';
      updateApplySelectCount();
      return;
    }

    list.innerHTML = eligible.map(a => {
      const reportHref = a.reportLink ? '/reports/' + esc(a.reportLink) : '';
      const reportLink = reportHref
        ? '<a class="apply-item-report" href="' + reportHref + '" target="_blank" onclick="event.stopPropagation()">📄 report</a>'
        : '';
      const scoreN = parseFloat(a.score);
      const scoreClass = scoreN >= 4.5 ? 'score-high' : scoreN >= 4.0 ? 'score-mid' : '';
      return '<label class="apply-item" onclick="event.stopPropagation()">' +
        '<input type="checkbox" class="apply-checkbox" data-num="' + esc(a.num) + '" checked onchange="updateApplySelectCount()">' +
        '<div class="apply-item-info">' +
          '<div class="apply-item-company">' +
            '<span class="company-avatar" style="display:inline-flex">' + avatarLetter(a.company) + '</span>' +
            esc(a.company) +
            reportLink +
          '</div>' +
          '<div class="apply-item-role">' + esc(a.role) + '</div>' +
        '</div>' +
        '<span class="score ' + scoreClass + '">' + esc(a.score) + '</span>' +
        '<span class="apply-item-num">#' + esc(a.num) + '</span>' +
        '</label>';
    }).join('');

    updateApplySelectCount();
  }

  function updateApplySelectCount() {
    const checked = document.querySelectorAll('.apply-checkbox:checked').length;
    const total   = document.querySelectorAll('.apply-checkbox').length;
    const countEl = document.getElementById('apply-select-count');
    if (countEl) countEl.textContent = checked + ' of ' + total + ' selected';
    const btn = document.getElementById('apply-confirm-btn');
    if (btn) btn.disabled = checked === 0;
  }

  function applySelectAll(state) {
    document.querySelectorAll('.apply-checkbox').forEach(cb => { cb.checked = state; });
    updateApplySelectCount();
  }

  async function applySelected() {
    const checked = [...document.querySelectorAll('.apply-checkbox:checked')];
    if (!checked.length) return;

    const btn = document.getElementById('apply-confirm-btn');
    btn.disabled = true;
    btn.textContent = 'Opening…';

    const nums = checked.map(cb => cb.dataset.num);
    let opened = 0, failed = 0;

    for (const num of nums) {
      try {
        // Get the JD URL from the report file
        const urlRes = await fetch('/api/report-url', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ num }),
        });
        const urlData = await urlRes.json();
        if (urlData.url) {
          window.open(urlData.url, '_blank', 'noopener');
        }

        // Mark as Applied
        const applyRes = await fetch('/api/apply', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ nums: [num] }),
        });
        const applyData = await applyRes.json();
        if (applyData.ok) opened++;
        else failed++;
      } catch { failed++; }
    }

    document.getElementById('apply-modal').classList.remove('open');
    if (opened > 0) {
      showToast(opened + ' role' + (opened > 1 ? 's' : '') + ' opened & marked Applied', 'success');
    }
    if (failed > 0) {
      showToast(failed + ' failed to update — check console', 'error');
    }
    refresh();
  }

  async function applyOne(num) {
    try {
      // Get URL from report
      const urlRes = await fetch('/api/report-url', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ num }),
      });
      const urlData = await urlRes.json();
      if (urlData.url) {
        window.open(urlData.url, '_blank', 'noopener');
      } else {
        showToast('No URL found in report — opening manually', 'error');
      }

      // Mark Applied
      const res = await fetch('/api/apply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ nums: [num] }),
      });
      const data = await res.json();
      if (data.ok) {
        showToast('#' + num + ' → Applied', 'success');
        refresh();
      } else {
        showToast(data.error || 'Failed to mark Applied', 'error');
      }
    } catch (err) {
      showToast('Error: ' + err.message, 'error');
    }
  }

  /* ── Onboarding wizard ──────────────────────────────────────────────
     6 steps: resume → basics → roles+comp → dealbreakers → narrative → review.
     State lives on window.wizState. Each step has an enter/leave hook. */

  const WIZ_STEPS = 6;
  // Conversational subtitles — each step reads like the AI's next prompt to
  // the user. Keeps the "drop resume → exchange with AI → AI works" feel.
  const WIZ_TITLES = [
    null,
    { title: 'Hi — let\\'s start with your resume',
      sub: 'Step 1 of 6 · Drop a .txt / .md file or paste it. I\\'ll read everything I can so you don\\'t have to type it twice.' },
    { title: 'Did I get these right?',
      sub: 'Step 2 of 6 · Tap any field to fix. The pencil icons mark what I pulled from your resume.' },
    { title: 'What kind of role are you after?',
      sub: 'Step 3 of 6 · Pick everything that fits. I\\'ll filter postings against this list.' },
    { title: 'Hard nos + work authorization',
      sub: 'Step 4 of 6 · Deal-breakers auto-skip postings. Work-auth answers fill the two questions every application asks.' },
    { title: 'Tell me what makes you, you',
      sub: 'Step 5 of 6 · Optional but high-leverage — these go into every tailored CV and cover letter.' },
    { title: 'Ready when you are',
      sub: 'Step 6 of 6 · I\\'ll save your profile, render your CV PDF, and arm the pipeline. Takes ~10s.' },
  ];
  // Steps where Skip → jump straight to step 6.
  const WIZ_SKIPPABLE = new Set([4, 5]);

  const ROLE_PRESETS = [
    'Chief of Staff', 'Head of AI', 'VP AI', 'Director of AI Innovation',
    'Director Professional Services', 'VP Customer Success', 'Solutions Engineering Director',
    'AI Practice Lead', 'Director Digital Transformation', 'Strategic Partnerships Lead',
    'Senior Backend Engineer', 'Staff ML Engineer', 'Senior Frontend Engineer',
    'Senior Data Engineer', 'Engineering Manager', 'Senior Product Manager',
  ];

  const DEALBREAKER_PRESETS = [
    'No relocation', 'Remote required', 'No on-call rotation',
    'No commission-only', 'No early-stage (<20 ppl)', 'No public-only companies',
    'No Java shops', 'No travel >25%', 'No nights/weekends',
  ];

  function defaultWizState() {
    return {
      step: 1,
      extracted: null,
      basics: { full_name: '', email: '', phone: '', location: '', linkedin: '', headline: '' },
      cv: { edu_degree: '', edu_org: '', edu_date: '', certs: '' },
      roles: { selected: new Set(), custom: [], comp_target: '', comp_min: '', comp_currency: 'USD', location_pref: '' },
      dealbreakers: { selected: new Set(), custom: [] },
      // Work authorization — every US/CA/EU application asks both questions.
      // Empty values are valid (autopilot will skip the field rather than
      // guess on someone's behalf).
      work_authorization: {
        legally_authorized_to_work: '',  // 'Yes' | 'No' | ''
        require_sponsorship: '',         // 'Yes' | 'No' | ''
        work_permit_type: '',            // free-text (e.g. "US Citizen", "EU Blue Card")
      },
      narrative: { superpowers: ['','',''], best_achievement: '', proof_points: [] },
    };
  }

  // Save the element that opened the modal so we can restore focus on close
  // (a11y H1: screen-reader users were dumped to <body> on Esc/Cancel).
  let _onboardOpener = null;
  async function openOnboard() {
    window.wizState = defaultWizState();
    _onboardOpener = document.activeElement;
    const modal = document.getElementById('onboard-modal');
    modal.classList.add('open');
    document.getElementById('onboard-text').value = '';
    document.getElementById('wiz-banner-slot').innerHTML = '';

    // Detect existing profile + saved draft in parallel — both inform what
    // banner(s) we show on step 1.
    let summary = null, draft = null;
    try {
      const [r] = await Promise.all([
        fetch('/api/onboard/profile-summary').catch(() => null),
      ]);
      if (r && r.ok) summary = await r.json();
    } catch { /* non-fatal */ }
    draft = wizLoadDraft();

    if (draft && draft.step > 1) {
      wizShowBanner({
        type: 'info',
        icon: '↺',
        html: 'You have an unfinished wizard run from <strong>' + esc(wizDraftAgeText(draft)) + '</strong> (step ' + draft.step + ' of ' + WIZ_STEPS + '). Resume?',
        actionLabel: 'Resume',
        onAction: () => {
          wizApplyDraft(draft);
          wizClearBanners();
          wizGoTo(window.wizState.step);
          wizFocusFirst();
        },
      });
    } else if (summary && summary.exists && (summary.full_name || (summary.target_roles && summary.target_roles.length))) {
      wizShowBanner({
        type: 'warn',
        icon: '⚠',
        html: 'Existing profile detected for <strong>' + esc(summary.full_name || '(no name)') + '</strong>'
            + (summary.target_roles && summary.target_roles.length ? ' · ' + summary.target_roles.length + ' target roles' : '')
            + '. Re-running the wizard will overwrite it (a backup is saved automatically).',
      });
    }

    wizGoTo(1);
    wizAttachFocusTrap();
    wizFocusFirst();
  }
  function closeOnboard() {
    document.getElementById('onboard-modal').classList.remove('open');
    wizDetachFocusTrap();
    // Restore focus to whatever opened the wizard so SR users land back where
    // they were instead of at the top of <body>.
    if (_onboardOpener && typeof _onboardOpener.focus === 'function') {
      _onboardOpener.focus();
      _onboardOpener = null;
    }
    // Don't clear draft here — closing without finalize means user might
    // come back. Draft is cleared explicitly on successful finalize.
  }

  // Inline banner helper
  function wizShowBanner({ type = 'info', icon = 'ℹ', html, actionLabel, onAction, append = false }) {
    const slot = document.getElementById('wiz-banner-slot');
    const cls = type === 'warn' ? 'wiz-banner-warn' : 'wiz-banner-info';
    const id = 'wiz-banner-' + Math.random().toString(36).slice(2, 8);
    const action = actionLabel
      ? '<button class="wiz-banner-action" id="' + id + '">' + esc(actionLabel) + '</button>'
      : '';
    const banner = '<div class="wiz-banner ' + cls + '">'
      + '<span class="wiz-banner-icon">' + esc(icon) + '</span>'
      + '<div>' + html + '</div>'
      + action + '</div>';
    if (append) slot.insertAdjacentHTML('beforeend', banner);
    else slot.innerHTML = banner;
    if (actionLabel && onAction) {
      document.getElementById(id).onclick = onAction;
    }
  }
  function wizClearBanners() {
    document.getElementById('wiz-banner-slot').innerHTML = '';
  }

  // Focus trap — tab/shift+tab cycle within the modal; Escape closes
  let _wizFocusables = [];
  let _wizKeyHandler = null;
  function wizAttachFocusTrap() {
    _wizKeyHandler = (e) => {
      const modal = document.getElementById('onboard-modal');
      if (!modal.classList.contains('open')) return;
      if (e.key === 'Escape') {
        e.preventDefault(); closeOnboard(); return;
      }
      if (e.key === 'Enter' && e.target.tagName === 'INPUT' && !e.target.matches('textarea')) {
        // Enter on an input advances unless it's the proof-point row inputs
        // (where Enter would clobber the user's row).
        if (e.target.closest('.wiz-proof')) return;
        e.preventDefault(); wizNext(); return;
      }
      if (e.key !== 'Tab') return;
      const focusables = Array.from(modal.querySelectorAll(
        'button, [href], input:not([type="hidden"]), select, textarea, [tabindex]:not([tabindex="-1"])'
      )).filter(el => !el.disabled && el.offsetParent !== null);
      if (focusables.length === 0) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault(); last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault(); first.focus();
      }
    };
    document.addEventListener('keydown', _wizKeyHandler);
  }
  function wizDetachFocusTrap() {
    if (_wizKeyHandler) document.removeEventListener('keydown', _wizKeyHandler);
    _wizKeyHandler = null;
  }
  function wizFocusFirst() {
    const modal = document.getElementById('onboard-modal');
    const target = modal.querySelector('.wiz-step.active textarea, .wiz-step.active input:not([type=hidden]), .wiz-step.active button');
    if (target) target.focus();
  }

  // ── Draft persistence (localStorage) ──────────────────────────────────────
  // Save wizard state on every step transition. If the user closes the modal
  // mid-wizard and reopens within 24h, offer to resume where they left off.

  const WIZ_DRAFT_KEY = 'careerops:wizard:draft';
  const WIZ_DRAFT_TTL_MS = 24 * 60 * 60 * 1000;

  function wizSaveDraft() {
    try {
      const s = window.wizState;
      if (!s) return;
      // Sets aren't JSON-serializable — convert to arrays
      const snapshot = {
        ts: Date.now(),
        step: s.step,
        extracted: s.extracted,
        basics: s.basics,
        roles: { ...s.roles, selected: [...s.roles.selected] },
        dealbreakers: { ...s.dealbreakers, selected: [...s.dealbreakers.selected] },
        narrative: s.narrative,
      };
      localStorage.setItem(WIZ_DRAFT_KEY, JSON.stringify(snapshot));
    } catch { /* localStorage may be disabled — non-fatal */ }
  }
  function wizLoadDraft() {
    try {
      const raw = localStorage.getItem(WIZ_DRAFT_KEY);
      if (!raw) return null;
      const draft = JSON.parse(raw);
      if (!draft || !draft.ts || (Date.now() - draft.ts) > WIZ_DRAFT_TTL_MS) {
        localStorage.removeItem(WIZ_DRAFT_KEY);
        return null;
      }
      return draft;
    } catch { return null; }
  }
  function wizClearDraft() {
    try { localStorage.removeItem(WIZ_DRAFT_KEY); } catch {}
  }
  function wizApplyDraft(draft) {
    if (!draft) return;
    window.wizState = {
      step: draft.step || 1,
      extracted: draft.extracted || null,
      basics: { ...defaultWizState().basics, ...(draft.basics || {}) },
      cv: { ...defaultWizState().cv, ...(draft.cv || {}) },
      roles: { ...defaultWizState().roles, ...(draft.roles || {}), selected: new Set(draft.roles?.selected || []) },
      dealbreakers: { ...defaultWizState().dealbreakers, ...(draft.dealbreakers || {}), selected: new Set(draft.dealbreakers?.selected || []) },
      work_authorization: { ...defaultWizState().work_authorization, ...(draft.work_authorization || {}) },
      narrative: { ...defaultWizState().narrative, ...(draft.narrative || {}) },
    };
    // Re-populate inputs
    const setVal = (id, val) => { const el = document.getElementById(id); if (el && val != null) el.value = val; };
    setVal('wiz-full-name', window.wizState.basics.full_name);
    setVal('wiz-email',     window.wizState.basics.email);
    setVal('wiz-phone',     window.wizState.basics.phone);
    setVal('wiz-location',  window.wizState.basics.location);
    setVal('wiz-linkedin',  window.wizState.basics.linkedin);
    setVal('wiz-headline',  window.wizState.basics.headline);
    setVal('wiz-edu-degree', window.wizState.cv.edu_degree);
    setVal('wiz-edu-org',    window.wizState.cv.edu_org);
    setVal('wiz-edu-date',   window.wizState.cv.edu_date);
    setVal('wiz-certs',      window.wizState.cv.certs);
    setVal('wiz-comp-target',   window.wizState.roles.comp_target);
    setVal('wiz-comp-min',      window.wizState.roles.comp_min);
    setVal('wiz-comp-currency', window.wizState.roles.comp_currency);
    setVal('wiz-location-pref', window.wizState.roles.location_pref);
    setVal('wiz-auth-authorized',  window.wizState.work_authorization.legally_authorized_to_work || '');
    setVal('wiz-auth-sponsorship', window.wizState.work_authorization.require_sponsorship || '');
    setVal('wiz-auth-permit',      window.wizState.work_authorization.work_permit_type || '');
    setVal('wiz-super-1', window.wizState.narrative.superpowers[0] || '');
    setVal('wiz-super-2', window.wizState.narrative.superpowers[1] || '');
    setVal('wiz-super-3', window.wizState.narrative.superpowers[2] || '');
    setVal('wiz-best',    window.wizState.narrative.best_achievement || '');
  }
  function wizDraftAgeText(draft) {
    if (!draft || !draft.ts) return '';
    const mins = Math.round((Date.now() - draft.ts) / 60000);
    if (mins < 1) return 'just now';
    if (mins < 60) return mins + ' min ago';
    const hrs = Math.round(mins / 60);
    return hrs + ' hour' + (hrs === 1 ? '' : 's') + ' ago';
  }

  function handleDragOver(e) {
    e.preventDefault();
    document.getElementById('drop-zone').classList.add('drag-over');
  }
  function handleDragLeave(e) {
    document.getElementById('drop-zone').classList.remove('drag-over');
  }
  async function handleDrop(e) {
    e.preventDefault();
    document.getElementById('drop-zone').classList.remove('drag-over');
    const file = e.dataTransfer.files[0];
    if (file) await readFileIntoTextarea(file);
  }
  async function handleFileSelect(e) {
    const file = e.target.files[0];
    if (file) await readFileIntoTextarea(file);
  }
  async function readFileIntoTextarea(file) {
    if (file.type === 'application/pdf') {
      // PDFs need a text layer — easiest path is to open the PDF in a new tab,
      // user copies (Cmd/Ctrl+A → Cmd/Ctrl+C), then pastes into the textarea.
      const isMac = /Mac|iPad|iPhone/.test(navigator.platform);
      const cmd = isMac ? '⌘' : 'Ctrl';
      const url = URL.createObjectURL(file);
      wizShowBanner({
        type: 'warn',
        icon: '📄',
        html: 'PDFs need a quick copy step. Open it, press <strong>' + cmd + '+A</strong> then <strong>' + cmd + '+C</strong>, come back here and paste below.',
        actionLabel: 'Open PDF →',
        onAction: () => window.open(url, '_blank', 'noopener'),
      });
      // Auto-detect when user pastes back: focus the textarea and watch for a paste event.
      const ta = document.getElementById('onboard-text');
      ta.focus();
      const handlePaste = () => {
        setTimeout(() => {
          if (ta.value.trim().length >= 80) {
            wizClearBanners();
            wizShowBanner({ type: 'info', icon: '✓', html: 'Looks good — click Continue when ready.' });
          }
        }, 50);
      };
      ta.addEventListener('paste', handlePaste, { once: true });
      return;
    }
    const text = await file.text();
    document.getElementById('onboard-text').value = text;
    document.getElementById('drop-zone').querySelector('.drop-label').textContent = '✓ ' + file.name;
  }

  // Short labels for the step-indicator tooltips
  const WIZ_STEP_LABELS = ['Resume', 'Basics', 'Roles & Comp', 'Deal-breakers', 'Narrative', 'Review'];

  function wizRenderSteps() {
    const el = document.getElementById('wiz-steps');
    const out = [];
    for (let i = 1; i <= WIZ_STEPS; i++) {
      const cls = i < window.wizState.step ? 'wiz-dot done' : i === window.wizState.step ? 'wiz-dot active' : 'wiz-dot';
      const status = i < window.wizState.step ? 'done' : i === window.wizState.step ? 'in progress' : 'pending';
      const label = WIZ_STEP_LABELS[i - 1];
      out.push('<span class="' + cls + '" title="Step ' + i + ': ' + label + '" aria-label="Step ' + i + ' of ' + WIZ_STEPS + ': ' + label + ' — ' + status + '">' + (i < window.wizState.step ? '✓' : i) + '</span>');
      if (i < WIZ_STEPS) out.push('<span class="wiz-dot-line" aria-hidden="true"></span>');
    }
    el.innerHTML = out.join('');
  }

  function wizGoTo(n) {
    window.wizState.step = n;
    document.querySelectorAll('.wiz-step').forEach(el => {
      el.classList.toggle('active', Number(el.dataset.step) === n);
    });
    wizRenderSteps();
    const meta = WIZ_TITLES[n];
    document.getElementById('wiz-title').textContent = meta.title;
    document.getElementById('wiz-subtitle').textContent = meta.sub;
    document.getElementById('wiz-back').style.display = n > 1 ? 'inline-flex' : 'none';
    document.getElementById('wiz-cancel').style.display = n === 1 ? 'inline-flex' : 'none';
    document.getElementById('wiz-skip').style.display = WIZ_SKIPPABLE.has(n) ? 'inline-flex' : 'none';
    const label = document.getElementById('onboard-btn-label');
    label.textContent = n === 1 ? '✦ Scan & Continue'
      : n === WIZ_STEPS ? '🚀 Generate My Pipeline'
      : 'Continue →';
    if (n === 2) wizBindFieldValidation();
    if (n === 3) wizRenderChips('roles');
    if (n === 4) wizRenderChips('dealbreakers');
    if (n === 5) wizRenderProof();
    if (n === WIZ_STEPS) wizRenderSummary();
    wizSaveDraft();
  }

  function wizBack() {
    if (window.wizState.step > 1) wizGoTo(window.wizState.step - 1);
  }

  // Skip optional step → jump straight to the review screen. We deliberately
  // don't try to "fast-forward" through intermediate optional steps; if a user
  // skips step 4 we still want to show step 5 in case they have a narrative.
  // Only step 5 → 6 is the true "skip to end" jump.
  function wizSkip() {
    const s = window.wizState.step;
    if (!WIZ_SKIPPABLE.has(s)) return;
    if (s === 4) wizGoTo(5);
    else if (s === 5) wizGoTo(WIZ_STEPS);
    // Move focus into the new step so keyboard users don't have to tab
    // through the action row again.
    wizFocusFirst();
  }

  async function wizNext() {
    const s = window.wizState.step;
    const btn = document.getElementById('onboard-btn');
    btn.disabled = true;
    try {
      if (s === 1) await wizSubmitStep1();
      else if (s === 2) wizCollectStep2();
      else if (s === 3) wizCollectStep3();
      else if (s === 4) wizCollectStep4();
      else if (s === 5) wizCollectStep5();
      else if (s === 6) { await wizFinalize(); return; }
      wizGoTo(s + 1);
    } catch (err) {
      showToast(err.message || 'Something went wrong', 'error');
    } finally {
      btn.disabled = false;
    }
  }

  async function wizSubmitStep1() {
    const text = document.getElementById('onboard-text').value.trim();
    if (text.length < 80) throw new Error('Paste your full resume text first (or drop a .txt/.md file)');

    const spinner = document.getElementById('onboard-spinner');
    const label = document.getElementById('onboard-btn-label');
    spinner.classList.add('show');
    label.textContent = 'Scanning…';

    try {
      const res = await fetch('/api/onboard', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text }),
      });
      const data = await res.json();
      if (!data.ok) throw new Error(data.error || 'Could not parse resume');
      window.wizState.extracted = data.profile;
      // Pre-fill step 2 — but only overwrite when the extractor returned a
      // value. If a user already typed something into step 2 and is going
      // Back→Continue (e.g. to fix a typo in their pasted resume), preserve
      // their manual input instead of nuking it with an empty extraction.
      const p = data.profile;
      const setIfExtracted = (id, val) => {
        if (val && String(val).trim()) document.getElementById(id).value = val;
      };
      setIfExtracted('wiz-full-name', p.full_name);
      setIfExtracted('wiz-email',     p.email);
      setIfExtracted('wiz-phone',     p.phone);
      setIfExtracted('wiz-location',  p.location);
      setIfExtracted('wiz-linkedin',  p.linkedin);
      setIfExtracted('wiz-headline',  p.headline);
      const edu0 = (p.education && p.education[0]) || {};
      setIfExtracted('wiz-edu-degree', edu0.degree);
      setIfExtracted('wiz-edu-org',    edu0.org);
      setIfExtracted('wiz-edu-date',   edu0.date);
      if (Array.isArray(p.certifications) && p.certifications.length) {
        setIfExtracted('wiz-certs', p.certifications.map(c => c.org ? c.title + ' — ' + c.org : c.title).join(', '));
      }
      // Empty-state messaging: if we couldn't auto-detect anything, tell the
      // user upfront so they don't think the wizard is broken.
      if ((data.extractedCount || 0) === 0) {
        wizShowBanner({
          type: 'warn',
          icon: '⚠',
          html: "We couldn't auto-detect any fields from that resume. Fill them in manually below — you can paste each piece individually.",
        });
      } else if ((data.extractedCount || 0) < 3) {
        wizShowBanner({
          type: 'info',
          icon: 'ℹ',
          html: 'Only got ' + data.extractedCount + ' field' + (data.extractedCount === 1 ? '' : 's') + ' from your resume. Fill in anything missing below.',
        });
      } else {
        wizClearBanners();
      }
    } finally {
      spinner.classList.remove('show');
    }
  }

  // Field-level validators — also drive the inline aria-invalid + error
  // text under each input. Returns true if valid.
  function wizValidateField(id) {
    const input = document.getElementById(id);
    if (!input) return true;
    const errEl = document.getElementById('err-' + id.replace('wiz-', ''));
    let ok = true;
    if (id === 'wiz-full-name') {
      ok = input.value.trim().length >= 2;
    } else if (id === 'wiz-email') {
      ok = /.+@.+\\..+/.test(input.value.trim());
    }
    input.setAttribute('aria-invalid', ok ? 'false' : 'true');
    if (errEl) errEl.classList.toggle('show', !ok);
    return ok;
  }
  function wizBindFieldValidation() {
    for (const id of ['wiz-full-name', 'wiz-email']) {
      const input = document.getElementById(id);
      if (!input || input.dataset.validated) continue;
      input.dataset.validated = '1';
      input.addEventListener('blur', () => wizValidateField(id));
      input.addEventListener('input', () => {
        // While typing, only clear errors — don't show new ones
        if (input.getAttribute('aria-invalid') === 'true') wizValidateField(id);
      });
    }
  }

  function wizCollectStep2() {
    const v = (id) => document.getElementById(id).value.trim();
    const b = window.wizState.basics;
    b.full_name = v('wiz-full-name');
    b.email     = v('wiz-email');
    b.phone     = v('wiz-phone');
    b.location  = v('wiz-location');
    b.linkedin  = v('wiz-linkedin');
    b.headline  = v('wiz-headline');
    const cv = window.wizState.cv;
    cv.edu_degree = v('wiz-edu-degree');
    cv.edu_org    = v('wiz-edu-org');
    cv.edu_date   = v('wiz-edu-date');
    cv.certs      = v('wiz-certs');
    const nameOk  = wizValidateField('wiz-full-name');
    const emailOk = wizValidateField('wiz-email');
    if (!nameOk || !emailOk) {
      // Focus the first invalid field so the user sees the inline message.
      const firstBad = !nameOk ? 'wiz-full-name' : 'wiz-email';
      document.getElementById(firstBad).focus();
      throw new Error(!nameOk ? 'Full name is required' : 'Valid email is required');
    }
  }

  function wizUpdateChipCounter(kind) {
    const counter = document.getElementById(kind === 'roles' ? 'wiz-roles-count' : 'wiz-dealbreakers-count');
    if (!counter) return;
    const n = window.wizState[kind].selected.size;
    counter.textContent = n === 0 ? 'none yet' : (n === 1 ? '1 selected' : n + ' selected');
    counter.classList.toggle('has-selection', n > 0);
  }

  function wizRenderChips(kind) {
    const presets = kind === 'roles' ? ROLE_PRESETS : DEALBREAKER_PRESETS;
    const state = window.wizState[kind];
    const containerId = kind === 'roles' ? 'wiz-roles-chips' : 'wiz-dealbreakers-chips';
    const container = document.getElementById(containerId);
    const cls = kind === 'dealbreakers' ? 'wiz-chip selected deal-breaker' : 'wiz-chip selected';
    const all = [...presets, ...state.custom];
    // Render with data-value (safely HTML-escaped) and bind clicks via
    // delegation — avoids the injection trap of inline onclick="wizToggleChip(...)".
    container.innerHTML = all.map(opt => {
      const sel = state.selected.has(opt) ? cls : 'wiz-chip';
      return '<span class="' + sel + '" data-value="' + esc(opt) + '" tabindex="0" role="button" aria-pressed="' + (state.selected.has(opt) ? 'true' : 'false') + '">' + esc(opt) + '</span>';
    }).join('');
    if (!container.dataset.bound) {
      container.addEventListener('click', (e) => {
        const chip = e.target.closest('.wiz-chip');
        if (!chip) return;
        wizToggleChip(kind, chip.dataset.value);
      });
      container.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        const chip = e.target.closest('.wiz-chip');
        if (!chip) return;
        e.preventDefault();
        wizToggleChip(kind, chip.dataset.value);
      });
      container.dataset.bound = '1';
    }
    wizUpdateChipCounter(kind);
  }

  function wizToggleChip(kind, value) {
    const s = window.wizState[kind];
    const wasSelected = s.selected.has(value);
    if (wasSelected) s.selected.delete(value);
    else s.selected.add(value);
    // Selective DOM update — only the toggled chip's class + aria-pressed
    // changes. Skips re-rendering the other 15 chips on every click.
    const containerId = kind === 'roles' ? 'wiz-roles-chips' : 'wiz-dealbreakers-chips';
    const container = document.getElementById(containerId);
    const cls = kind === 'dealbreakers' ? 'wiz-chip selected deal-breaker' : 'wiz-chip selected';
    const chip = [...container.querySelectorAll('.wiz-chip')]
      .find(c => c.dataset.value === value);
    if (!chip) { wizRenderChips(kind); return; } // fallback (e.g. just-added custom)
    chip.className = wasSelected ? 'wiz-chip' : cls;
    chip.setAttribute('aria-pressed', wasSelected ? 'false' : 'true');
    wizUpdateChipCounter(kind);
    wizSaveDraft();
  }

  function wizAddCustom(kind) {
    const inputId = kind === 'roles' ? 'wiz-role-add' : 'wiz-dealbreaker-add';
    const input = document.getElementById(inputId);
    const v = input.value.trim();
    if (!v) return;
    const s = window.wizState[kind];
    if (!s.custom.includes(v)) s.custom.push(v);
    s.selected.add(v);
    input.value = '';
    wizRenderChips(kind);
  }

  function wizCollectStep3() {
    const r = window.wizState.roles;
    r.comp_target   = document.getElementById('wiz-comp-target').value.trim();
    r.comp_min      = document.getElementById('wiz-comp-min').value.trim();
    r.comp_currency = document.getElementById('wiz-comp-currency').value;
    r.location_pref = document.getElementById('wiz-location-pref').value.trim();
    if (r.selected.size === 0) throw new Error('Pick at least one target role');
  }

  function wizCollectStep4() {
    // Deal-breakers are optional. Work-authorization fields are also optional
    // — empty just means "let the autopilot skip the question" rather than
    // guessing on the user's behalf.
    const wa = window.wizState.work_authorization || (window.wizState.work_authorization = {});
    const get = (id) => (document.getElementById(id) && document.getElementById(id).value || '').trim();
    wa.legally_authorized_to_work = get('wiz-auth-authorized');
    wa.require_sponsorship        = get('wiz-auth-sponsorship');
    wa.work_permit_type           = get('wiz-auth-permit');
  }

  function wizRenderProof() {
    const list = document.getElementById('wiz-proof-list');
    const items = window.wizState.narrative.proof_points;
    if (!items.length) {
      list.innerHTML = '<div class="wiz-empty">No proof points yet — add one if you have any.</div>';
      return;
    }
    // Use data-attributes + delegated event handlers (same pattern as chips).
    list.innerHTML = items.map((p, i) =>
      '<div class="wiz-proof" data-idx="' + i + '">' +
      '<input class="wiz-input" data-field="name"        placeholder="Name (e.g. Project Atlas)" value="' + esc(p.name || '') + '">' +
      '<input class="wiz-input" data-field="url"         placeholder="URL (optional)"             value="' + esc(p.url || '') + '">' +
      '<input class="wiz-input" data-field="hero_metric" placeholder="Hero metric (e.g. $26M ROI)" value="' + esc(p.hero_metric || '') + '">' +
      '<button class="wiz-proof-rm" data-action="remove" aria-label="Remove proof point">×</button>' +
      '</div>').join('');
    if (!list.dataset.bound) {
      list.addEventListener('input', (e) => {
        const row = e.target.closest('.wiz-proof'); if (!row) return;
        const field = e.target.dataset.field; if (!field) return;
        wizUpdateProof(Number(row.dataset.idx), field, e.target.value);
      });
      list.addEventListener('click', (e) => {
        const row = e.target.closest('.wiz-proof'); if (!row) return;
        if (e.target.dataset.action === 'remove') wizRemoveProof(Number(row.dataset.idx));
      });
      list.dataset.bound = '1';
    }
  }

  function wizAddProof() {
    window.wizState.narrative.proof_points.push({ name: '', url: '', hero_metric: '' });
    wizRenderProof();
  }
  function wizUpdateProof(i, field, val) {
    if (window.wizState.narrative.proof_points[i]) {
      window.wizState.narrative.proof_points[i][field] = val;
    }
  }
  function wizRemoveProof(i) {
    window.wizState.narrative.proof_points.splice(i, 1);
    wizRenderProof();
  }

  function wizCollectStep5() {
    const n = window.wizState.narrative;
    n.superpowers = [
      document.getElementById('wiz-super-1').value.trim(),
      document.getElementById('wiz-super-2').value.trim(),
      document.getElementById('wiz-super-3').value.trim(),
    ].filter(Boolean);
    n.best_achievement = document.getElementById('wiz-best').value.trim();
    n.proof_points = n.proof_points.filter(p => p.name || p.url);
  }

  function wizRenderSummary() {
    const s = window.wizState;
    const rolesAll = [...s.roles.selected];
    const dbAll = [...s.dealbreakers.selected];
    const rows = [
      ['Name',         esc(s.basics.full_name) + ' · <em>' + esc(s.basics.email || '') + '</em>'],
      ['Headline',     s.basics.headline ? esc(s.basics.headline) : '<em>(none)</em>'],
      ['Location',     esc(s.basics.location || '—')],
      ['Target roles', rolesAll.length ? rolesAll.map(esc).join(' · ') : '<em>(none — pick at least one in step 3)</em>'],
      ['Comp',         (esc(s.roles.comp_target || '—')) + ' / min ' + esc(s.roles.comp_min || '—') + ' (' + esc(s.roles.comp_currency) + ')'],
      ['Deal-breakers', dbAll.length ? dbAll.map(esc).join(' · ') : '<em>none flagged</em>'],
      ['Superpowers',  s.narrative.superpowers.length ? s.narrative.superpowers.map(esc).join(' · ') : '<em>(none)</em>'],
      ['Best',         s.narrative.best_achievement ? '<em>' + esc(s.narrative.best_achievement.slice(0, 200)) + (s.narrative.best_achievement.length > 200 ? '…' : '') + '</em>' : '<em>(none)</em>'],
      ['Proof points', s.narrative.proof_points.length ? s.narrative.proof_points.map(p => esc(p.name || p.url || '?')).join(' · ') : '<em>none</em>'],
    ];
    document.getElementById('wiz-summary').innerHTML =
      rows.map(([k, v]) => '<div class="wiz-summary-row"><strong>' + k + '</strong> — ' + v + '</div>').join('');
  }

  async function wizFinalize() {
    const spinner = document.getElementById('onboard-spinner');
    const label = document.getElementById('onboard-btn-label');
    spinner.classList.add('show');
    label.textContent = 'Generating…';
    const payload = {
      basics: window.wizState.basics,
      target_roles: [...window.wizState.roles.selected],
      compensation: {
        target_range: window.wizState.roles.comp_target,
        minimum:      window.wizState.roles.comp_min,
        currency:     window.wizState.roles.comp_currency,
        location_flexibility: window.wizState.roles.location_pref,
      },
      deal_breakers: [...window.wizState.dealbreakers.selected],
      work_authorization: window.wizState.work_authorization,
      narrative: window.wizState.narrative,
      cv: (() => {
        const c = window.wizState.cv || {};
        const education = (c.edu_degree || c.edu_org)
          ? [{ degree: c.edu_degree || '', org: c.edu_org || '', date: c.edu_date || '' }] : [];
        const certifications = (c.certs || '').split(/[,\\n]/).map(s => s.trim()).filter(Boolean)
          .map(s => { const m = s.split(/\\s+[—–-]\\s+/); return { title: m[0], org: m.slice(1).join(' — ') }; });
        return { education, certifications };
      })(),
    };
    try {
      const res = await fetch('/api/onboard/finalize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!data.ok) throw new Error(data.error || 'finalize failed');
      wizClearDraft();
      // Profile is now on disk → flip cvExists so empty-state + button show
      // the post-setup copy on the next render. checkSetupStatus() also
      // refreshes this on boot, but we don't want to wait for a page reload.
      window.cvExists = true;
      const profileBtn = document.getElementById('profile-btn');
      if (profileBtn) {
        profileBtn.textContent = '⊕ Profile';
        profileBtn.style.color = '';
        profileBtn.style.borderColor = '';
      }
      showToast('Profile saved · rendering your CV — I\\'ll handle it from here', 'info', 4500);
      closeOnboard();
      // Brief celebration moment so the user feels the AI "got to work"
      // before the dashboard re-renders with their fresh data.
      try { celebrateOnboarding(); } catch { /* non-fatal */ }
      // Defensive refresh: the disk write + scheduler pickup race means a
      // single setTimeout(800) sometimes lands before the file is visible.
      // Trigger refresh at 800ms AND 3s — both are no-ops if data hasn't
      // changed, but the second one catches the slow-disk case.
      setTimeout(() => refresh(), 800);
      setTimeout(() => refresh(), 3000);
      // Poll the PDF endpoint so the user gets a follow-up toast when the
      // background generation finishes (or fails). Also refreshes the
      // dashboard once the new PDF is visible on disk.
      pollPdfStatus(15);
    } finally {
      spinner.classList.remove('show');
      label.textContent = '🚀 Generate My Pipeline';
    }
  }

  // Brief, non-blocking celebration moment when the user finishes onboarding.
  // Three-burst prismatic celebration — gravity-physics confetti from the
  // brand mark, then a slower secondary burst of mixed shapes + sparkles, then
  // a final shimmer wave. Respects prefers-reduced-motion (skips entirely).
  function celebrateOnboarding() {
    const reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reduce) return;
    const root = document.body;
    const layer = document.createElement('div');
    layer.setAttribute('aria-hidden', 'true');
    Object.assign(layer.style, {
      position: 'fixed', inset: '0', pointerEvents: 'none', zIndex: '9998',
      overflow: 'hidden', perspective: '600px',
    });
    root.appendChild(layer);

    const colors = ['#28b8ff', '#30d158', '#ffd60a', '#ff9f0a', '#ff375f', '#bf5af2', '#5e5ce6', '#64d2ff'];
    const cx = window.innerWidth * 0.5;
    const cy = window.innerHeight * 0.34;

    // Burst 1: Heavy confetti — strips that fall under gravity
    const N1 = 80;
    for (let i = 0; i < N1; i++) {
      const piece = document.createElement('span');
      const c = colors[Math.floor(Math.random() * colors.length)];
      const w = 5 + Math.random() * 4;
      const h = 10 + Math.random() * 8;
      const rot0 = Math.random() * 360;
      const angle = -Math.PI / 2 + (Math.random() - 0.5) * Math.PI * 0.9;
      const v = 380 + Math.random() * 320;
      const vx = Math.cos(angle) * v;
      const vy = Math.sin(angle) * v;
      Object.assign(piece.style, {
        position: 'absolute', left: cx + 'px', top: cy + 'px',
        width: w + 'px', height: h + 'px',
        background: c, borderRadius: '2px',
        boxShadow: '0 0 6px ' + c + 'aa',
        transform: 'translate(-50%, -50%) rotate(' + rot0 + 'deg)',
        willChange: 'transform, opacity',
      });
      layer.appendChild(piece);
      // physics: vx*t  vs vy*t + 0.5*g*t^2 — animate via rAF for ~1.6s
      const start = performance.now();
      const dur = 1600 + Math.random() * 400;
      const g = 1300; // px/s^2
      const spin = (Math.random() - 0.5) * 720; // deg over lifetime
      function step(now) {
        const t = (now - start) / 1000;
        if (t * 1000 >= dur) { piece.remove(); return; }
        const dx = vx * t;
        const dy = vy * t + 0.5 * g * t * t;
        const k = t * 1000 / dur;
        const opacity = 1 - Math.pow(k, 2);
        piece.style.transform = 'translate(calc(' + dx + 'px - 50%), calc(' + dy + 'px - 50%)) rotate(' + (rot0 + spin * k) + 'deg)';
        piece.style.opacity = String(opacity);
        requestAnimationFrame(step);
      }
      requestAnimationFrame(step);
    }

    // Burst 2: Sparkles — 200ms later, smaller dots that drift up + fade
    setTimeout(() => {
      const N2 = 28;
      for (let i = 0; i < N2; i++) {
        const dot = document.createElement('span');
        const c = colors[Math.floor(Math.random() * colors.length)];
        const ang = Math.random() * Math.PI * 2;
        const r = 80 + Math.random() * 240;
        const dx = Math.cos(ang) * r;
        const dy = Math.sin(ang) * r * 0.5 - 60;
        const size = 3 + Math.random() * 3;
        Object.assign(dot.style, {
          position: 'absolute', left: cx + 'px', top: cy + 'px',
          width: size + 'px', height: size + 'px', borderRadius: '50%',
          background: c, boxShadow: '0 0 10px ' + c + ', 0 0 20px ' + c + '99',
          transform: 'translate(-50%, -50%) scale(0)',
          opacity: '0',
          transition: 'transform 1300ms cubic-bezier(.22,1,.36,1), opacity 1300ms ease-out',
        });
        layer.appendChild(dot);
        requestAnimationFrame(() => {
          dot.style.transform = 'translate(calc(' + dx + 'px - 50%), calc(' + dy + 'px - 50%)) scale(1.4)';
          dot.style.opacity = '1';
          setTimeout(() => { dot.style.opacity = '0'; }, 700);
        });
      }
    }, 200);

    // Burst 3: Final radial shimmer — soft prismatic ring
    setTimeout(() => {
      const ring = document.createElement('div');
      Object.assign(ring.style, {
        position: 'absolute', left: cx + 'px', top: cy + 'px',
        width: '20px', height: '20px', borderRadius: '50%',
        background: 'transparent',
        boxShadow: '0 0 0 2px rgba(138,111,166,.5), 0 0 0 6px rgba(201,168,106,.3), 0 0 0 12px rgba(182,85,103,.15)',
        transform: 'translate(-50%, -50%) scale(.5)',
        opacity: '0',
        transition: 'transform 900ms cubic-bezier(.22,1,.36,1), opacity 900ms ease-out',
      });
      layer.appendChild(ring);
      requestAnimationFrame(() => {
        ring.style.transform = 'translate(-50%, -50%) scale(40)';
        ring.style.opacity = '0.8';
        setTimeout(() => { ring.style.opacity = '0'; }, 100);
      });
    }, 100);

    // Cleanup
    setTimeout(() => layer.remove(), 2500);
  }

  // Polls /api/onboard/pdf-status up to N times (1s apart) and updates the
  // user when the background CV PDF generation completes. On success, also
  // refreshes the dashboard so the new CV link is picked up immediately.
  async function pollPdfStatus(maxTries) {
    for (let i = 0; i < maxTries; i++) {
      await new Promise(r => setTimeout(r, 1000));
      try {
        const r = await fetch('/api/onboard/pdf-status');
        if (!r.ok) continue;
        const s = await r.json();
        if (s.ready) {
          showToast('CV PDF ready — pipeline armed', 'success');
          refresh();
          return;
        }
        if (s.error) {
          showToast('PDF generation failed (check logs); profile saved', 'error');
          return;
        }
      } catch { /* keep polling */ }
    }
    showToast('CV PDF still generating — check output/ shortly', 'info');
  }

  // Check setup status on boot — show banner if cv.md or profile.yml missing.
  // Stashes the result on window.cvExists/profileExists so renderApps can pick
  // the right empty-state copy. For a brand-new user (no CV AND no profile),
  // auto-open the onboarding wizard so the very first interaction is "give me
  // your details" rather than a blank dashboard.
  async function checkSetupStatus() {
    try {
      const res = await fetch('/api/setup-status');
      const { cvExists, profileExists } = await res.json();
      window.cvExists = !!cvExists;
      window.profileExists = !!profileExists;
      const freshUser = !cvExists && !profileExists;

      if (!cvExists) {
        const btn = document.getElementById('profile-btn');
        if (btn) {
          btn.textContent = '⚠ Setup';
          btn.style.color = 'var(--orange)';
          btn.style.borderColor = 'rgba(212,168,67,.4)';
        }
      }

      if (freshUser) {
        // Brand-new install — open the wizard immediately. Defer one frame so
        // the dashboard layout has settled before the modal traps focus.
        requestAnimationFrame(() => {
          try { openOnboard(); } catch {}
        });
      } else if (!cvExists) {
        showToast('No CV found — drop your resume to get started', 'error');
      } else if (!profileExists) {
        // CV is there but no profile yet — nudge gently, don't auto-open.
        showToast('Profile not configured yet — click ⊕ Profile to finish setup', 'info');
      }

      // Re-paint the empty-state copy now that cvExists is known. No-op when
      // there ARE applications (renderApps short-circuits).
      if (typeof allApps !== 'undefined' && Array.isArray(allApps) && allApps.length === 0) {
        applyFilter();
      }
    } catch {}
  }

  /* ── Main refresh ── */
  async function refresh() {
    document.getElementById('last-updated').innerHTML = '<span class="spinner"></span>';
    try {
      const res = await fetch('/api/data');
      const data = await res.json();
      allApps = data.applications;
      lastStats = data.stats;
      lastUser = data.user || null;
      refreshAllRoles(); // async — re-applies the filter when it lands
      renderStats(data.stats);
      updateApplyBanner(data.applications);
      applyFilter();
      renderFollowUps(data.applications);
      renderPipeline(data.pipeline);
      hbRenderHero();
      hbRenderTabs();
      hbRenderActiveView();
      const d = new Date(data.updatedAt);
      document.getElementById('last-updated').textContent =
        d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    } catch {
      document.getElementById('last-updated').textContent = 'Error loading data';
      showToast('Failed to load data', 'error');
    }
  }

  function scheduleRefresh() {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => { refresh(); scheduleRefresh(); }, 30000);
  }

  /* ── Pipeline status ── */
  function formatRelativeTime(isoString) {
    if (!isoString) return '';
    const diff = new Date(isoString) - Date.now();
    const abs = Math.abs(diff);
    if (abs < 60000) return diff < 0 ? 'just now' : 'in <1m';
    const mins = Math.round(abs / 60000);
    if (mins < 60) return diff < 0 ? mins + 'm ago' : 'in ' + mins + 'm';
    const hrs = Math.round(abs / 3600000);
    return diff < 0 ? hrs + 'h ago' : 'in ' + hrs + 'h';
  }

  async function checkPipelineStatus() {
    try {
      const res = await fetch('/api/pipeline/status');
      const s = await res.json();
      const bar = document.getElementById('pipeline-bar');
      const dot = document.getElementById('pipeline-dot');
      const label = document.getElementById('pipeline-label');
      const statusText = document.getElementById('pipeline-status-text');
      const nextEl = document.getElementById('pipeline-next');
      bar.style.display = 'flex';
      if (s.running) {
        dot.className = 'pipeline-bar-dot running';
        label.className = 'pipeline-bar-label';
        label.textContent = 'Pipeline';
        statusText.textContent = 'Running scan → eval cycle…';
        nextEl.textContent = '';
      } else {
        dot.className = 'pipeline-bar-dot idle';
        label.className = 'pipeline-bar-label idle';
        label.textContent = 'Pipeline';
        statusText.textContent = s.lastRun ? 'Last: ' + formatRelativeTime(s.lastRun) : 'Standby · first scan in ~1m';
        nextEl.textContent = s.nextRun ? 'Next: ' + formatRelativeTime(s.nextRun) : '';
      }
    } catch {}
  }

  // Global keyboard shortcuts — opens the onboarding wizard. We use comma
  // because it is the macOS-standard "preferences" hotkey and does not
  // collide with browser print (Cmd/Ctrl+P) or find (Cmd/Ctrl+F).
  // Also: bare ? opens a quick shortcuts cheat-sheet.
  document.addEventListener('keydown', (e) => {
    // Skip when typing in a field. Feature-detect matches() because the
    // event target may be the document object itself (synthetic events)
    // which has no matches() method.
    const t = e.target;
    const inField = t && typeof t.matches === 'function'
      && t.matches('input, textarea, select, [contenteditable="true"]');
    if (inField) return;

    if ((e.metaKey || e.ctrlKey) && e.key === ',') {
      const modal = document.getElementById('onboard-modal');
      if (modal && modal.classList.contains('open')) return;
      e.preventDefault();
      openOnboard();
      return;
    }
    // Shift+? (i.e. typing '?') opens the shortcuts cheat-sheet. We exclude
    // ctrl/meta to avoid colliding with browser shortcuts.
    if (!e.metaKey && !e.ctrlKey && !e.altKey && e.key === '?') {
      e.preventDefault();
      showShortcutsHelp();
      return;
    }
    // Shift+T cycles theme: dark → light → auto. Bare 'T' is reserved for
    // potential future shortcuts; require shift so we don't fight typing.
    if (e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey && e.key === 'T') {
      e.preventDefault();
      toggleTheme();
    }
  });

  function showShortcutsHelp() {
    showToast(
      'Shortcuts:  ⌘, import CV  ·  ⇧T theme  ·  Esc close  ·  Tab navigate  ·  Enter advance  ·  ? this help',
      'info', 6000
    );
  }

  /* ════════════════════════════════════════════════════════════════════
     HB tab system + renderers — one visual language with the Obsidian
     Brain. Hash routing: #tab/<id> and #role/<key> (role pages).
     ════════════════════════════════════════════════════════════════════ */
  var HB_TABS = [
    { id: 'overview', label: 'Overview' },
    { id: 'pipeline', label: 'Pipeline' },
    { id: 'queue', label: 'Apply Queue' },
    { id: 'radar', label: 'Follow-up Radar' },
    { id: 'review', label: 'Needs Review' },
    { id: 'interviews', label: 'Interviews' },
    { id: 'rejected', label: 'Rejected' },
    { id: 'scan', label: 'Scan Feed' },
    { id: 'patterns', label: 'Patterns' },
    { id: 'inbox', label: 'Inbox' },
    { id: 'roles', label: 'All Roles' },
  ];
  // Settings is reachable via the header ⚙ button (a routable view, not a tab pill).
  var hbActiveTab = 'overview';
  var hbData = { groups: null, queue: null, scanfeed: null, patterns: null, interviews: null };
  var hbOpenGroups = {};   // group key → expanded?
  var lastStats = null, lastUser = null;

  function hbSwitchTab(id) { location.hash = '#tab/' + id; }
  function goRole(key) { location.hash = '#role/' + encodeURIComponent(key); }

  function hbRoute() {
    const h = location.hash || '';
    document.querySelectorAll('.hb-view').forEach(v => v.classList.remove('is-active'));
    const special = [
      [/^#role\\/(.+)$/, 'role', (m) => hbRenderRole(decodeURIComponent(m[1]))],
      [/^#attach\\/(.+)$/, 'attach', (m) => hbRenderAttach(decodeURIComponent(m[1]))],
      [/^#create-role(?:\\?(.*))?$/, 'create', (m) => hbRenderCreate(m[1] || '')],
    ];
    for (const [re, id, render] of special) {
      const m = h.match(re);
      if (m) {
        hbActiveTab = id;
        const view = document.getElementById('view-' + id);
        if (view) { view.classList.add('is-active'); render(m); }
        hbRenderTabs();
        return;
      }
    }
    const mTab = h.match(/^#tab\\/([a-z-]+)$/);
    hbActiveTab = (mTab && (HB_TABS.some(t => t.id === mTab[1]) || mTab[1] === 'settings')) ? mTab[1] : 'overview';
    const view = document.getElementById('view-' + hbActiveTab);
    if (view) view.classList.add('is-active');
    hbRenderTabs();
    hbRenderActiveView();
  }

  function hbCounts() {
    const g = hbData.groups;
    return {
      overview: null,
      pipeline: lastStats ? lastStats.total : null,
      queue: hbData.queue ? hbData.queue.pendingCount : null,
      radar: g && g.radar && g.radar.metadata ? (g.radar.metadata.pending ?? null) : null,
      review: g && g.review ? g.review.length : null,
      interviews: hbData.interviews ? hbData.interviews.count : (lastStats ? lastStats.interview : null),
      rejected: lastStats ? lastStats.rejected : null,
      scan: hbData.scanfeed ? hbData.scanfeed.total : null,
      patterns: null,
      inbox: g && g.inbox ? (g.inbox.live || []).length : null,
      // The union count — tracker rows + pool-only inventory.
      roles: allRoles.length || (lastStats ? lastStats.total : null),
      settings: null,
    };
  }

  function hbRenderTabs() {
    const host = document.getElementById('hb-tabs');
    if (!host) return;
    const counts = hbCounts();
    host.innerHTML = HB_TABS.map(t =>
      '<button class="hb-tab' + (t.id === hbActiveTab ? ' is-active' : '') + '" onclick="hbSwitchTab(\\'' + t.id + '\\')">' + t.label +
      (counts[t.id] != null ? '<span class="hb-count">' + counts[t.id] + '</span>' : '') + '</button>'
    ).join('');
  }

  function hbRenderActiveView() {
    if (hbActiveTab === 'overview') hbRenderOverview();
    else if (hbActiveTab === 'pipeline') hbRenderPipelineBoard();
    else if (hbActiveTab === 'queue') hbRenderQueue();
    else if (hbActiveTab === 'radar') hbRenderRadar();
    else if (hbActiveTab === 'review') hbRenderReview();
    else if (hbActiveTab === 'interviews') hbRenderInterviews();
    else if (hbActiveTab === 'rejected') hbRenderRejected();
    else if (hbActiveTab === 'scan') hbRenderScan();
    else if (hbActiveTab === 'patterns') hbRenderPatterns();
    else if (hbActiveTab === 'inbox') hbRenderInbox();
    else if (hbActiveTab === 'settings') hbRenderSettings();
    // roles + role views render via refresh()/hbRenderRole directly
  }

  async function refreshBrain() {
    try {
      const [groups, queue, scanfeed, patterns, interviews] = await Promise.all([
        fetch('/api/groups').then(r => r.ok ? r.json() : null).catch(() => null),
        fetch('/api/queue').then(r => r.ok ? r.json() : null).catch(() => null),
        fetch('/api/scanfeed').then(r => r.ok ? r.json() : null).catch(() => null),
        fetch('/api/patterns').then(r => r.ok ? r.json() : null).catch(() => null),
        fetch('/api/interviews').then(r => r.ok ? r.json() : null).catch(() => null),
      ]);
      hbData = { groups, queue, scanfeed, patterns, interviews };
      hbRenderHero(); hbRenderTabs(); hbRenderActiveView();
    } catch (e) { /* views keep their last state */ }
  }

  function hbDate(s) { return s ? String(s).slice(0, 10) : ''; }
  function hbDT(s) { return s ? String(s).slice(0, 16).replace('T', ' ') : ''; }

  function hbRenderHero() {
    const greet = document.getElementById('hb-greet');
    const sub = document.getElementById('hb-subline');
    const kpis = document.getElementById('hb-kpis');
    const stack = document.getElementById('hb-stack');
    if (!greet || !kpis) return;
    const h = new Date().getHours();
    const part = h < 5 ? '🦉 Up late' : h < 12 ? '🌅 Good morning' : h < 18 ? '🌤 Good afternoon' : '🌙 Good evening';
    greet.textContent = part + (lastUser && lastUser.firstName ? ', ' + lastUser.firstName : '');
    const s = lastStats || {};
    const fm = (hbData.groups && hbData.groups.radar && hbData.groups.radar.metadata) || {};
    const bits = [];
    if (s.interview) bits.push(s.interview + ' interview' + (s.interview === 1 ? '' : 's') + ' live');
    if (fm.pending) bits.push(fm.pending + ' follow-up' + (fm.pending === 1 ? '' : 's') + ' pending' + (fm.overdue ? ' (' + fm.overdue + ' overdue)' : ''));
    if (hbData.groups && hbData.groups.review && hbData.groups.review.length) bits.push(hbData.groups.review.length + ' to review');
    if (hbData.queue && hbData.queue.nextRank != null) bits.push('queue head #' + hbData.queue.nextRank);
    sub.innerHTML = new Date().toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric' }) +
      ' · Where things stand: ' + (bits.length ? bits.map(esc).join(' · ') : 'all quiet');
    const kpi = (label, value, accent, tab) =>
      '<div class="hb-kpi hb-acc-' + accent + (tab ? ' hb-clickable" title="Open ' + tab + '" onclick="hbSwitchTab(\\'' + tab + '\\')"' : '"') + '>' +
      '<div class="hb-kpi-v">' + (value ?? '–') + '</div><div class="hb-kpi-l">' + label + '</div></div>';
    kpis.innerHTML =
      kpi('tracked', s.total, 'ox', 'pipeline') +
      kpi('applied', s.applied, 'ember', 'pipeline') +
      kpi('interviews', s.interview, 'gold', 'interviews') +
      kpi('responded', s.responded, 'sage', 'pipeline') +
      kpi('follow-ups pending', fm.pending ?? '–', 'gold', 'radar') +
      kpi('follow-ups overdue', fm.overdue ?? '–', 'ox', 'radar') +
      kpi('needs review', hbData.groups && hbData.groups.review ? hbData.groups.review.length : '–', 'ember', 'review') +
      kpi('queue pending', hbData.queue ? hbData.queue.pendingCount : '–', 'ember', 'queue') +
      kpi('scanned all-time', hbData.scanfeed ? hbData.scanfeed.total : '–', 'slate', 'scan');
    // stacked pipeline bar, canonical order
    const order = [['evaluated', s.evaluated], ['applied', s.applied], ['responded', s.responded],
      ['interview', s.interview], ['offer', s.offer], ['rejected', s.rejected], ['discarded', s.discarded], ['skip', s.skip]];
    const total = order.reduce((a, b) => a + (b[1] || 0), 0);
    if (stack) {
      if (!total) stack.style.display = 'none';
      else {
        stack.style.display = '';
        stack.innerHTML = order.filter(o => o[1]).map((o, i) =>
          '<div class="hb-seg hb-seg-' + (i % 5) + '" style="flex:' + o[1] + '" title="' + o[0] + ': ' + o[1] + '"></div>').join('');
      }
    }
  }

  /* ── Group cards (Inbox / Review / Radar) ───────────────────────────── */
  function hbStatusContext(g, mode) {
    // Review-desk rule (user, 2026-06-13): a role under review has NO status
    // until HE classifies — show "pending your review"; the tracker's value
    // is context only, never presented as the status.
    if (mode === 'review') {
      let txt = 'status: <b style="color:var(--orange)">pending your review</b>';
      if (g.status) txt += ' <span style="opacity:.75">(tracker: ' + esc(g.status) + (g.statusDate ? ' since ' + esc(g.statusDate) : '') + ')</span>';
      txt += ' · email: ' + esc(hbDate(g.latestDate));
      return '<div class="hb-num" style="margin-top:2px">' + txt + '</div>';
    }
    // The stale-email reasoning aid: current status + when it got it vs the
    // email's date — "this predates my rejection call → dismiss".
    if (!g.status) return '';
    let txt = 'status: ' + esc(g.status);
    if (g.statusDate) txt += ' (since ' + esc(g.statusDate) + ')';
    txt += ' · email: ' + esc(hbDate(g.latestDate));
    if (g.statusDate && g.latestDate && hbDate(g.latestDate) > g.statusDate) {
      txt += ' — <b style="color:var(--orange)">arrived AFTER the status was set</b>';
    }
    return '<div class="hb-num" style="margin-top:2px">' + txt + '</div>';
  }

  function hbGroupHeader(g, mode) {
    const late = g.respondBy && !g.handled && g.respondBy < new Date().toISOString().slice(0, 10);
    // In review mode the chip never shows the classifier's guess as if it
    // were a status ("interview" on a confirmation email read as a status
    // flip) — the guess lives on the per-email chips inside the card.
    const kindChip = g.handled
      ? '<span class="hb-chip">✓ ' + (g.handledBy === 'touch' ? 'handled (touch logged)' : 'you replied') + '</span>'
      : mode === 'review'
        ? '<span class="hb-chip' + (late ? ' hb-hot' : ' hb-warm') + '">pending your review</span>'
      : g.num == null && !g.roleKey
        ? '<span class="hb-chip hb-warm">not in tracker</span>'
        : '<span class="hb-chip' + (late ? ' hb-hot' : ' hb-warm') + '">' + esc((g.kinds || []).join(' · ') || 'response') + '</span>';
    const title = esc(g.company) + (g.num ? ' <span class="hb-num">#' + esc(g.num) + '</span>' : '');
    const roles = (g.roles && g.roles.length) ? '<span style="color:var(--text-sec)">' + g.roles.map(esc).join(' · ') + '</span>' : '';
    const right = g.handled
      ? '<span class="hb-num">replied ' + esc(hbDate(g.repliedAt)) + '</span>'
      : '<span class="hb-num">received ' + esc(hbDate(g.latestDate)) + (g.respondBy ? ' · respond by ' + esc(g.respondBy) + (late ? ' — OVERDUE' : '') : '') + '</span>';
    const arrow = '<span class="hb-group-arrow">▶</span>';
    const count = g.emails.length > 1 ? '<span class="hb-count">' + g.emails.length + '</span>' : '';
    const roleLink = g.roleKey || (g.num ? 't' + g.num : null);
    const co = roleLink
      ? '<a class="hb-link" style="font-weight:650" href="#role/' + encodeURIComponent(roleLink) + '" onclick="event.stopPropagation()">' + title + '</a>'
      : '<span class="hb-co" style="min-width:0">' + title + '</span>';
    return arrow + kindChip + co + roles + count + '<span style="margin-left:auto"></span>' + right;
  }

  function hbGroupCard(g, mode) {
    const gid = 'g_' + g.key.replace(/[^a-zA-Z0-9_-]/g, '_');
    const open = hbOpenGroups[g.key] ? ' is-open' : '';
    const latest = g.emails[0] || {};
    const composeSig = { from: latest.from, subject: latest.subject, role: (g.roles && g.roles[0]) || '', company: g.company };
    const mail =
      (latest.id ? '<a class="hb-btn hb-btn-ghost" target="_blank" rel="noopener" href="https://mail.google.com/mail/u/0/#all/' + esc(latest.id) + '">✉ Open email</a>' : '') +
      (mode === 'radar' || mode === 'inbox'
        ? (gmailReplyAddr(latest.from) ? '<a class="hb-btn hb-btn-respond" target="_blank" rel="noopener" title="Pre-filled Gmail draft — nothing sends until you hit Send" href="' + esc(gmailComposeUrl(composeSig)) + '">↩ Respond</a>' : '')
        : '');
    const looseGroup = g.num == null && !g.roleKey;
    const classify = mode === 'review'
      ? '<div class="hb-classify">' +
        '<button class="hb-btn" onclick="hbClassify(\\'' + esc(g.key) + '\\',\\'interview-scheduled\\')">📅 Interview scheduled</button>' +
        '<button class="hb-btn" onclick="hbClassify(\\'' + esc(g.key) + '\\',\\'follow-up\\')">⚡ Requires follow-up</button>' +
        '<button class="hb-btn" onclick="hbClassify(\\'' + esc(g.key) + '\\',\\'rejection\\')">✗ Rejection</button>' +
        '<button class="hb-btn" onclick="hbClassify(\\'' + esc(g.key) + '\\',\\'confirmation\\')">✓ Confirmation</button>' +
        (looseGroup
          ? '</div><div class="hb-classify"><span class="hb-num" style="align-self:center">Role not in tracker:</span>' +
            '<button class="hb-btn" onclick="hbCreateFromGroup(\\'' + esc(g.key) + '\\')">➕ Create new role</button>' +
            '<button class="hb-btn" onclick="goAttach(\\'sig:' + esc(g.key) + '\\')">🔗 Attach to existing role</button>'
          : '') +
        '</div>'
      : '';
    const dismiss = mode === 'inbox'
      ? '<button class="hb-btn hb-btn-ghost" onclick="hbDismissGroup(\\'' + esc(g.key) + '\\')" title="Hide from the inbox (the tracker is untouched)">Dismiss</button>'
      : '';
    const body = g.emails.map(e =>
      '<div class="hb-group-email">' +
        '<div class="hb-row" style="border:none;padding:2px 0">' +
          '<span class="hb-chip' + (e.kind === 'rejected' ? ' hb-hot' : e.kind === 'interview' ? '' : ' hb-warm') + '">' + esc(e.kind || '') + '</span>' +
          '<span class="hb-num">' + esc(hbDate(e.date)) + '</span>' +
          (e.id ? '<a class="hb-link hb-num" target="_blank" rel="noopener" href="https://mail.google.com/mail/u/0/#all/' + esc(e.id) + '">open ↗</a>' : '') +
        '</div>' +
        '<div class="hb-review-subj">“' + esc(e.subject || '') + '”</div>' +
        (e.snippet ? '<div class="hb-review-snip">' + esc(e.snippet) + '</div>' : '') +
      '</div>'
    ).join('');
    return '<div class="hb-group' + open + '" id="' + gid + '">' +
      '<div class="hb-group-h" onclick="hbToggleGroup(\\'' + esc(g.key) + '\\')">' + hbGroupHeader(g, mode) + '</div>' +
      '<div style="padding:0 12px 9px">' + hbStatusContext(g, mode) +
      '<div class="hb-mail-actions">' + mail + dismiss + '</div>' + classify + '</div>' +
      '<div class="hb-group-body">' + body + '</div>' +
    '</div>';
  }

  function hbToggleGroup(key) {
    hbOpenGroups[key] = !hbOpenGroups[key];
    hbRenderActiveView();
  }

  function hbFindGroup(key) {
    const g = hbData.groups;
    if (!g) return null;
    return (g.review || []).find(x => x.key === key) ||
      ((g.inbox && g.inbox.live) || []).find(x => x.key === key) || null;
  }

  async function hbClassify(key, action) {
    const g = hbFindGroup(key);
    if (!g) { showToast('Group not found — refresh and retry', 'error'); return; }
    let interviewAt = null;
    if (action === 'interview-scheduled') {
      interviewAt = prompt('Interview date + time (YYYY-MM-DD HH:MM):', '');
      if (interviewAt === null) return; // user cancelled
      interviewAt = interviewAt.trim().replace(' ', 'T');
      if (interviewAt && !/^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}$/.test(interviewAt)) {
        showToast('Could not parse that date — filing without a time; set it on the role page later', 'info');
        interviewAt = null;
      }
    }
    try {
      const res = await fetch('/api/classify', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action, ids: g.emails.map(e => e.id).filter(Boolean),
          num: g.num || null, poolKey: g.roleKey && g.roleKey.charAt(0) === 'p' ? g.roleKey : null,
          company: g.company, role: (g.roles && g.roles[0]) || '', interviewAt,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || 'classify failed');
      showToast('Filed as ' + action.replace('-', ' ') + (data.num ? ' → #' + data.num : ''), 'success');
      await refresh(); await refreshBrain();
    } catch (err) { showToast('Classify failed: ' + err.message, 'error'); }
  }

  async function hbDismissGroup(key) {
    const g = hbFindGroup(key);
    if (!g) return;
    try {
      await fetch('/api/inbox/dismiss', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: g.emails.map(e => e.id).filter(Boolean) }),
      });
      await refreshBrain();
    } catch (err) { showToast('Dismiss failed: ' + err.message, 'error'); }
  }

  /* ── Tab views ──────────────────────────────────────────────────────── */
  function hbRenderOverview() {
    const host = document.getElementById('overview-cards');
    if (!host) return;
    const g = hbData.groups;
    const card = (color, title, tab, inner) =>
      '<div class="hb-ccard hb-cc-' + color + ' hb-clickable" title="Open ' + tab + '" onclick="hbSwitchTab(\\'' + tab + '\\')">' +
      '<div class="hb-ccard-h"><span class="hb-cdot"></span><span>' + title + '</span><span class="hb-jump">→</span></div>' + inner + '</div>';
    const line = (co, right) => '<div class="hb-line"><span class="hb-co">' + esc(co) + '</span><span class="hb-num" style="margin-left:auto">' + right + '</span></div>';
    let html = '';
    // 🔥 Needs you now — actionable only; 'waiting' conversations live on
    // the Radar tab with their countdowns, they don't need him NOW.
    const radar = ((g && g.radar && g.radar.entries) || []).filter(e => e.urgency !== 'waiting');
    html += card('orange', '🔥 Needs you now', 'radar', radar.length
      ? '<div class="hb-big">' + ((g.radar.metadata && g.radar.metadata.pending) || radar.length) + '</div><div class="hb-big-sub">follow-ups pending</div>' +
        radar.slice(0, 5).map(e => line(e.company, e.nextStepEmail ? '✉ next step?' : e.urgency === 'respond-pending' ? 'respond by ' + esc(e.respondBy || '') : esc(e.urgency))).join('')
      : '<div class="hb-empty">No applied roles awaiting response</div>');
    // 🧐 Needs review
    const review = (g && g.review) || [];
    html += card('orange', '🧐 Needs review', 'review', review.length
      ? '<div class="hb-big">' + review.length + '</div><div class="hb-big-sub">emails to classify — open + decide</div>' +
        review.slice(0, 5).map(r => line(r.company, r.num == null && !r.roleKey ? 'not in tracker' : esc((r.kinds || []).join(' · ')))).join('')
      : '<div class="hb-empty">Nothing needs review</div>');
    // 🎤 Interviews
    const iv = (hbData.interviews && hbData.interviews.rows) || [];
    html += card('gold', '🎤 Interviews', 'interviews', iv.length
      ? '<div class="hb-big">' + iv.length + '</div><div class="hb-big-sub">in interview stage</div>' +
        iv.slice(0, 5).map(r => line(r.company, r.interviewAt ? esc(hbDT(r.interviewAt)) : 'no date yet')).join('')
      : '<div class="hb-empty">Nothing in interview stage yet</div>');
    // 🗂 Apply queue
    const q = hbData.queue;
    html += card('teal', '🗂 Apply queue', 'queue', q && q.head && q.head.length
      ? '<div class="hb-big">' + q.pendingCount + '</div><div class="hb-big-sub">pending of ' + q.total + ' ranked</div>' +
        q.head.slice(0, 4).map(r => line(r.company, '#' + r.rank)).join('')
      : '<div class="hb-empty">No ranked pool</div>');
    // 📊 Pipeline
    const s = lastStats || {};
    html += card('green', '📊 Pipeline', 'pipeline', s.total
      ? '<div class="hb-big">' + s.total + '</div><div class="hb-big-sub">applications tracked</div>' +
        [['Evaluated', s.evaluated], ['Applied', s.applied], ['Responded', s.responded], ['Interview', s.interview], ['Offer', s.offer], ['Rejected', s.rejected]]
          .filter(x => x[1]).map(x => '<div class="hb-statgrid" style="grid-template-columns:1fr auto"><div class="k">' + x[0] + '</div><div class="v">' + x[1] + '</div></div>').join('')
      : '<div class="hb-empty">No applications tracked</div>');
    // 📡 Scanner
    const sc = hbData.scanfeed;
    html += card('violet', '📡 Scanner', 'scan', sc && sc.total
      ? '<div class="hb-big">' + sc.total + '</div><div class="hb-big-sub">discoveries all-time · newest ' + esc(sc.lastSeen || '') + '</div>' +
        (sc.recent || []).slice(0, 3).map(r => line(r.company, esc(r.first_seen || ''))).join('')
      : '<div class="hb-empty">Scanner hasn’t run</div>');
    host.innerHTML = html;
  }

  function hbRenderPipelineBoard() {
    const host = document.getElementById('pipeline-board');
    if (!host) return;
    const order = ['evaluated', 'applied', 'submitted', 'responded', 'interview', 'offer', 'rejected', 'discarded', 'skip'];
    const label = { evaluated: 'Evaluated', applied: 'Applied', submitted: 'Submitted?', responded: 'Responded', interview: 'Interview', offer: 'Offer', rejected: 'Rejected', discarded: 'Discarded', skip: 'SKIP' };
    if (!allApps.length) { host.innerHTML = '<div class="hb-empty">No applications tracked — paste a job URL or run /career-ops scan</div>'; return; }
    host.innerHTML = order.map((st, i) => {
      const inState = allApps.filter(a => a.status === st);
      if (!inState.length) return '';
      return '<div class="hb-col"><div class="hb-col-h"><span>' + label[st] + '</span><span class="hb-count">' + inState.length + '</span></div>' +
        inState.slice().sort((a, b) => (b.date || '').localeCompare(a.date || '')).slice(0, 30).map(a =>
          '<div class="hb-kcard" title="' + esc(a.notes || '') + '" onclick="goRole(\\'t' + esc(a.num) + '\\')">' +
          '<div class="hb-co">' + esc(a.company) + '</div><div class="hb-role">' + esc(a.role) + '</div>' +
          '<div class="hb-sub"><span>' + esc(a.score || '') + '</span><span>' + esc(a.date || '') + '</span><span class="hb-num">#' + esc(a.num) + '</span></div></div>'
        ).join('') + '</div>';
    }).join('');
  }

  var hbQueuePage = 0;
  function hbQueueGo(p) { hbQueuePage = p; hbRenderQueue(); }
  function hbPager(page, pages, fn) {
    if (pages <= 1) return '';
    const btn = (label, p, on) => '<button class="hb-btn hb-btn-ghost"' + (on ? ' onclick="' + fn + '(' + p + ')"' : ' disabled style="opacity:.35"') + '>' + label + '</button>';
    return '<div class="hb-mail-actions" style="margin:8px 0;align-items:center">' +
      btn('◀ prev', page - 1, page > 0) +
      '<span class="hb-num">page ' + (page + 1) + ' / ' + pages + '</span>' +
      btn('next ▶', page + 1, page < pages - 1) + '</div>';
  }
  function hbQueueStatusChip(s) {
    if (s === 'pending') return '<span class="hb-chip hb-warm">pending</span>';
    if (s === 'applied') return '<span class="hb-chip">applied</span>';
    return '<span class="hb-chip hb-hot">' + esc(s) + '</span>';
  }
  function hbRenderQueue() {
    const host = document.getElementById('queue-content');
    if (!host) return;
    const q = hbData.queue;
    const rows = (q && (q.rows && q.rows.length ? q.rows : q.head)) || [];
    if (!rows.length) { host.innerHTML = '<div class="hb-empty">No ranked pool — run the batch pipeline or paste URLs into data/pipeline.md</div>'; return; }
    const PER = 50;
    const pages = Math.max(1, Math.ceil(rows.length / PER));
    if (hbQueuePage >= pages) hbQueuePage = pages - 1;
    const slice = rows.slice(hbQueuePage * PER, hbQueuePage * PER + PER);
    const nav = hbPager(hbQueuePage, pages, 'hbQueueGo');
    host.innerHTML = '<div class="hb-meta">' + q.pendingCount + ' pending of ' + q.total + ' ranked · next rank ' + esc(String(q.nextRank)) + ' · source: output/pool-apply-order.json</div>' +
      nav +
      slice.map(r =>
        '<div class="hb-row"><span class="hb-num">#' + r.rank + '</span>' +
        '<a class="hb-link hb-co" href="#role/' + encodeURIComponent(r.key) + '">' + esc(r.company) + '</a>' +
        '<span>' + esc(r.title) + '</span><span class="hb-chip">' + esc(r.ats || '') + '</span>' +
        hbQueueStatusChip(r.status || 'pending') +
        (r.appliedOn ? '<span class="hb-num">' + esc(r.appliedOn) + '</span>' : '') +
        (r.url ? '<a class="hb-link hb-num" style="margin-left:auto" target="_blank" rel="noopener" href="' + esc(r.url) + '">open ↗</a>' : '') + '</div>'
      ).join('') + nav;
  }

  function hbRenderRadar() {
    const host = document.getElementById('radar-content');
    if (!host) return;
    const g = hbData.groups;
    if (!g) { host.innerHTML = '<span class="spinner"></span>'; return; }
    const entries = (g.radar && g.radar.entries) || [];
    const m = (g.radar && g.radar.metadata) || {};
    // Merge in the email groups by num so Respond has a real recipient.
    const groupByNum = {};
    ((g.inbox && g.inbox.live) || []).concat(g.review || []).forEach(x => { if (x.num) groupByNum[x.num] = x; });
    if (!entries.length) { host.innerHTML = '<div class="hb-empty">No applied roles awaiting response</div>'; return; }
    host.innerHTML = '<div class="hb-meta">' + (m.pending ?? entries.length) + ' pending (' + (m.overdue ?? 0) + ' overdue · ' + (m.urgent ?? 0) + ' check-email · ' + (m.respondPending ?? 0) + ' respond) · source: engine/tracker/followup-cadence.mjs</div>' +
      entries.map(e => {
        const grp = groupByNum[String(e.num)];
        const composeSig = grp && grp.emails && grp.emails[0]
          ? { from: grp.emails[0].from, subject: grp.emails[0].subject, role: e.role, company: e.company }
          : { from: e.inboundFrom || (e.contacts && e.contacts[0] && e.contacts[0].email) || '', subject: e.role + ' — ' + e.company, role: e.role, company: e.company };
        const chipTxt = e.nextStepEmail ? 'next step?' : e.urgency === 'respond-pending' ? 'respond' : e.urgency;
        // Both sides of the conversation clock + a countdown to the next
        // nudge (user ask, 2026-06-13): when they last wrote, when YOU last
        // answered (sent-mail reply or logged touch, whichever is newer),
        // and how long until the cadence says nudge again.
        const inDays = (s) => { const t = Date.parse((s || '') + 'T12:00'); return isFinite(t) ? Math.round((t - Date.now()) / 86400000) : null; };
        const cd = (s) => { const d = inDays(s); return d == null ? '' : d > 0 ? 'in ' + d + 'd' : d === 0 ? 'today' : Math.abs(d) + 'd overdue'; };
        const youReplied = [e.respondedAt, e.lastTouchDate].filter(Boolean).sort().pop() || null;
        const bits = [];
        if (e.nextStepEmail) bits.push('✉ “' + esc((e.nextStepEmail.subject || '').slice(0, 60)) + '” — check the email');
        if (e.inboundDate) bits.push('they wrote ' + esc(hbDate(e.inboundDate)));
        else bits.push('no email from them · applied ' + esc(String(e.daysSinceApplication)) + 'd ago');
        bits.push(youReplied ? 'you replied ' + esc(hbDate(youReplied)) : 'no reply from you yet');
        if (e.awaitingReply && e.respondBy) bits.push('<b>respond by ' + esc(e.respondBy) + ' (' + cd(e.respondBy) + ')</b>');
        else if (e.nextFollowupDate) bits.push('<b>next nudge ' + cd(e.nextFollowupDate) + ' (' + esc(e.nextFollowupDate) + ')</b>');
        const detail = bits.join(' · ');
        const mail = '<span class="hb-mail-actions">' +
          ((grp && grp.emails && grp.emails[0] && grp.emails[0].id) ? '<a class="hb-btn hb-btn-ghost" target="_blank" rel="noopener" href="https://mail.google.com/mail/u/0/#all/' + esc(grp.emails[0].id) + '">✉ open</a>' : '') +
          (gmailReplyAddr(composeSig.from) ? '<a class="hb-btn hb-btn-respond" target="_blank" rel="noopener" title="Pre-filled Gmail draft — nothing sends until you hit Send" href="' + esc(gmailComposeUrl(composeSig)) + '">↩ Respond</a>' : '') +
          // Resolve the row without composing: "Responded" (you replied) or
          // "Acknowledge" (no reply needed) — both log a touch, reset the 7-day
          // clock, and clear any pending flag; the row re-surfaces if still silent.
          (e.num ? '<button class="hb-btn hb-btn-ghost hb-radar-touch" data-num="' + esc(String(e.num)) + '" data-kind="responded" title="You replied — reset the follow-up clock">✓ Responded</button>' : '') +
          (e.num ? '<button class="hb-btn hb-btn-ghost hb-radar-touch" data-num="' + esc(String(e.num)) + '" data-kind="acknowledged" title="No reply needed — acknowledge and remind me in 7 days if nothing happens">✓ Acknowledge</button>' : '') +
          '</span>';
        return '<div class="hb-row"><span class="hb-chip' + (/overdue|urgent/.test(e.urgency) ? ' hb-hot' : e.urgency === 'respond-pending' ? ' hb-warm' : '') + '">' + esc(chipTxt) + '</span>' +
          '<a class="hb-link hb-co" href="#role/t' + esc(String(e.num)) + '">' + esc(e.company) + '</a>' +
          '<span>' + esc(e.role) + '</span><span class="hb-num">' + detail + '</span>' + mail + '</div>';
      }).join('');
  }

  // Follow-up radar: "✓ Responded" / "✓ Acknowledge" — log a touch (resets the
  // 7-day clock + clears any pending flag) and re-render. Acknowledge is for an
  // invite that needs no reply but should still nudge later if it goes quiet.
  async function hbRadarTouch(num, kind, btn) {
    if (btn) { btn.disabled = true; btn.textContent = '…'; }
    try {
      const res = await fetch('/api/followup/touch', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ num: num, kind: kind }) });
      const data = await res.json();
      if (data.ok) {
        showToast(kind === 'responded' ? 'Marked responded' : 'Acknowledged — will nudge in 7d if quiet', 'success');
        refresh();        // stats (/api/data)
        refreshBrain();   // radar/groups (/api/groups) — re-runs the cadence so the chip clears
      } else { showToast(data.error || 'Failed', 'error'); if (btn) btn.disabled = false; }
    } catch { showToast('Network error', 'error'); if (btn) btn.disabled = false; }
  }
  // Delegated click → no inline onclick (avoids the template-literal quote-escape
  // trap that has bitten this file before; data attributes need no escaping).
  document.addEventListener('click', e => {
    const b = e.target.closest && e.target.closest('.hb-radar-touch');
    if (b) hbRadarTouch(b.getAttribute('data-num'), b.getAttribute('data-kind'), b);
  });

  function hbRenderReview() {
    const host = document.getElementById('review-content');
    if (!host) return;
    const g = hbData.groups;
    if (!g) { host.innerHTML = '<span class="spinner"></span>'; return; }
    const review = g.review || [];
    if (!review.length) { host.innerHTML = '<div class="hb-empty">Nothing needs review — unclear responses land here for you to classify</div>'; return; }
    host.innerHTML = '<div class="hb-meta">' + review.length + ' conversation(s) to classify · open the email, then pick what it was · classification writes the tracker</div>' +
      review.slice().sort((a, b) => String(a.respondBy || '9999').localeCompare(String(b.respondBy || '9999'))).map(x => hbGroupCard(x, 'review')).join('');
  }

  function hbRenderInterviews() {
    const host = document.getElementById('interviews-content');
    if (!host) return;
    const iv = hbData.interviews;
    if (!iv) { host.innerHTML = '<span class="spinner"></span>'; return; }
    const rows = iv.rows || [];
    if (!rows.length) { host.innerHTML = '<div class="hb-empty">Nothing in interview stage yet</div>'; return; }
    host.innerHTML = '<div class="hb-meta">' + rows.length + ' in interview stage · dates from classification + notes</div>' +
      rows.map(r =>
        '<div class="hb-row" title="' + esc(r.notes || '') + '">' +
        '<span class="hb-chip' + (r.interviewAt ? '' : ' hb-warm') + '">' + (r.interviewAt ? '📅 ' + esc(hbDT(r.interviewAt)) : 'no date yet') + '</span>' +
        '<a class="hb-link hb-co" href="#role/' + encodeURIComponent(r.key) + '">' + esc(r.company) + '</a>' +
        '<span>' + esc(r.role) + '</span>' +
        '<span class="hb-num" style="margin-left:auto">' + (r.prepFiles && r.prepFiles.length ? r.prepFiles.length + ' prep file(s)' : 'no prep files yet') + '</span></div>'
      ).join('');
  }

  function hbRenderRejected() {
    const host = document.getElementById('rejected-content');
    if (!host) return;
    const rows = allApps.filter(a => a.status === 'rejected' || a.status === 'discarded')
      .sort((a, b) => String(b.statusDate || b.date || '').localeCompare(String(a.statusDate || a.date || '')));
    if (!rows.length) { host.innerHTML = '<div class="hb-empty">Nothing rejected yet — the floor holds</div>'; return; }
    host.innerHTML = '<div class="hb-meta">' + rows.length + ' closed (rejected + discarded) · dates from the status-history log</div>' +
      rows.map(a =>
        '<div class="hb-row"><span class="hb-chip' + (a.status === 'rejected' ? ' hb-hot' : '') + '">' + esc(a.status) + (a.statusDate ? ' ' + esc(a.statusDate) : '') + '</span>' +
        '<a class="hb-link hb-co" href="#role/t' + esc(a.num) + '">' + esc(a.company) + '</a>' +
        '<span>' + esc(a.role) + '</span>' +
        '<span class="hb-num" style="margin-left:auto">applied ' + esc(a.date || '—') + '</span></div>'
      ).join('');
  }

  var hbScanPage = 0;
  function hbScanGo(p) { hbScanPage = p; hbRenderScan(); }
  function hbRenderScan() {
    const host = document.getElementById('scan-content');
    if (!host) return;
    const sc = hbData.scanfeed;
    if (!sc) { host.innerHTML = '<span class="spinner"></span>'; return; }
    if (!sc.total) { host.innerHTML = '<div class="hb-empty">Scanner hasn’t run — node engine/scan/scan.mjs</div>'; return; }
    const rows = sc.recent || [];
    const PER = 50;
    const pages = Math.max(1, Math.ceil(rows.length / PER));
    if (hbScanPage >= pages) hbScanPage = pages - 1;
    const slice = rows.slice(hbScanPage * PER, hbScanPage * PER + PER);
    const nav = hbPager(hbScanPage, pages, 'hbScanGo');
    host.innerHTML = '<div class="hb-meta">' + sc.total + ' discoveries all-time · newest ' + esc(sc.lastSeen || '') + ' · rows click through to the role page · source: data/scan-history.tsv</div>' +
      nav +
      slice.map(r => {
        // The columns ARE the doorway: matched discoveries click through to
        // the all-in-one role page; Open stays the raw listing. Everything
        // is pinned to ONE line — long titles ellipsize into their tooltip
        // (unmatched rows were ballooning to double height).
        const co = '<span class="hb-co" style="flex:0 0 auto;max-width:170px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(r.company || '') + '</span>' +
          '<span style="flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="' + esc(r.title || '') + '">' + esc(r.title || '') + '</span>';
        const body = r.roleKey
          ? '<a class="hb-link" style="display:contents" href="#role/' + encodeURIComponent(r.roleKey) + '">' + co + '</a>'
          : co;
        const st = r.roleKey
          ? '<span class="hb-chip' + (/rejected|discarded|skip|expired/.test(r.roleStatus || '') ? ' hb-hot' : '') + '" style="white-space:nowrap">' + esc(r.roleStatus || 'tracked') + '</span>'
          : '<span class="hb-chip hb-warm" style="white-space:nowrap">not picked up</span>';
        return '<div class="hb-row" style="flex-wrap:nowrap"><span class="hb-num" style="white-space:nowrap">' + esc(r.first_seen || '') + '</span>' + body +
          '<span class="hb-chip" style="white-space:nowrap">' + esc(r.portal || '') + '</span>' + st +
          (r.url ? '<a class="hb-link hb-num" style="margin-left:auto;white-space:nowrap" target="_blank" rel="noopener" href="' + esc(r.url) + '">open ↗</a>' : '') + '</div>';
      }).join('') + nav;
  }

  function hbRenderPatterns() {
    const host = document.getElementById('patterns-content');
    if (!host) return;
    const p = hbData.patterns;
    if (!p) { host.innerHTML = '<span class="spinner"></span>'; return; }
    if (p.error || !p.metadata || !p.metadata.total) { host.innerHTML = '<div class="hb-empty">Too few outcomes to analyze yet</div>'; return; }
    const out = p.metadata.byOutcome || {};
    const total = Object.values(out).reduce((a, b) => a + b, 0) || 1;
    // What each bucket MEANS (mirrors classifyOutcome in analyze-patterns.mjs)
    // — bare labels read as judgments without the status mapping behind them.
    const OUTCOME_DEFS = {
      positive: 'still alive or advanced — Applied · Responded · Interview · Offer',
      negative: 'closed against you — Rejected · Discarded',
      self_filtered: 'you passed — SKIP (didn\\'t fit, never applied)',
      pending: 'evaluated but not applied yet',
    };
    const impactChip = (i) => i ? '<span class="hb-chip' + (i === 'high' ? ' hb-hot' : i === 'medium' ? ' hb-warm' : '') + '">' + esc(i) + ' impact</span>' : '';
    host.innerHTML = '<div class="hb-meta">' + p.metadata.total + ' analyzed · source: engine/tracker/analyze-patterns.mjs</div>' +
      '<div class="hb-section-h">Outcomes</div>' +
      Object.entries(out).map(([k, v]) =>
        '<div class="hb-row"><span class="hb-co" style="min-width:96px">' + esc(k) + '</span><span class="hb-num">' + v + '</span>' +
        '<div class="hb-bar" style="width:' + Math.max(2, Math.round((v / total) * 240)) + 'px"></div>' +
        '<span class="hb-num" style="margin-left:auto">' + (OUTCOME_DEFS[k] || '') + '</span></div>').join('') +
      (Array.isArray(p.recommendations) && p.recommendations.length
        ? '<div class="hb-section-h">Recommendations</div>' + p.recommendations.slice(0, 8).map(r => {
            if (typeof r === 'string') return '<div class="hb-row">' + esc(r) + '</div>';
            // analyzer shape: { action, reasoning, impact } — render it as a
            // sentence, never raw JSON.
            return '<div class="hb-row" style="flex-wrap:wrap">' + impactChip(r.impact) +
              '<span style="font-weight:600">' + esc(r.action || r.text || r.message || '') + '</span>' +
              (r.reasoning ? '<span class="hb-num">' + esc(r.reasoning) + '</span>' : '') + '</div>';
          }).join('')
        : '');
  }

  function hbRenderInbox() {
    const host = document.getElementById('gmail-content');
    if (!host) return;
    const g = hbData.groups;
    if (!g) return; // connect card stays until groups load
    if (!g.connected) return; // renderGmailConnect owns this state
    const live = (g.inbox && g.inbox.live) || [];
    const filed = (g.inbox && g.inbox.autoFiledCount) || 0;
    const wrote = (g.inbox && g.inbox.autoAppliedCount) || 0;
    if (!live.length) {
      host.innerHTML = '<div class="hb-empty">Inbox clear — no live email signals</div>' +
        (filed ? '<div class="hb-num">' + filed + ' emails auto-filed quietly (' + wrote + ' wrote the tracker)</div>' : '');
      return;
    }
    host.innerHTML = '<div class="hb-meta">' + live.length + ' conversation group(s) · ' + filed + ' auto-filed quietly · grouped by company + role; Dismiss hides handled mail</div>' +
      live.map(x => hbGroupCard(x, 'inbox')).join('');
  }

  /* ── All-in-one role page (#role/<key>) ─────────────────────────────── */
  let lastRole = null; // the role currently shown on the role page (for the edit form)
  async function hbRenderRole(key) {
    const host = document.getElementById('role-content');
    if (!host) return;
    host.innerHTML = '<span class="spinner"></span>';
    let r;
    try {
      const res = await fetch('/api/role?key=' + encodeURIComponent(key));
      if (!res.ok) { host.innerHTML = '<div class="hb-empty">Role not found (' + esc(key) + ') — it may have been merged or renumbered.</div>'; return; }
      r = await res.json();
      lastRole = r;
    } catch (e) { host.innerHTML = '<div class="hb-empty">Failed to load role: ' + esc(e.message) + '</div>'; return; }

    const chip = (txt, cls) => '<span class="hb-chip' + (cls || '') + '">' + txt + '</span>';
    const head =
      '<div style="display:flex;align-items:baseline;gap:10px;flex-wrap:wrap;margin-bottom:2px">' +
        '<button class="hb-btn hb-btn-ghost" onclick="history.back()">← back</button>' +
        '<span class="hb-greet" style="font-size:20px">' + esc(r.company) + '</span>' +
        (r.index ? '<span class="hb-num">#' + esc(r.index) + '</span>' : '') +
        (r.num ? chip('tracker #' + esc(r.num)) : chip('not applied — ' + esc(r.source || 'pipeline') + ' lane', ' hb-warm')) +
      '</div>' +
      '<div style="font-size:14px;color:var(--text-sec);margin-bottom:8px">' + esc(r.role || '') + '</div>' +
      '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px">' +
        (r.pendingReview
          // Review-desk rule: no real status until the user classifies.
          ? '<span class="status-badge" style="background:rgba(255,159,10,.16);color:var(--orange,#ff9f0a);cursor:pointer" onclick="hbSwitchTab(\\'review\\')" title="Emails awaiting your classification' + (r.status ? ' (tracker: ' + esc(r.status) + ')' : '') + ' — click to open Needs Review">pending your review</span>'
          : '<span class="status-badge ' + statusClass(r.status) + '" style="cursor:pointer" onclick="openDropdown(\\'' + esc(r.key) + '\\',this)" data-key="' + esc(r.key) + '" title="Click to change status">' + esc(r.status || 'pending') + '</span>') +
        (r.statusDate && !r.pendingReview ? chip('since ' + esc(r.statusDate)) : '') +
        (r.date ? chip('applied ' + esc(r.date)) : '') +
        (r.interviewAt ? chip('📅 interview ' + esc(hbDT(r.interviewAt)), ' hb-warm') : '') +
        (r.score && r.score !== 'N/A' ? chip('score ' + esc(r.score)) : '') +
        (r.rank != null ? chip('pool rank #' + r.rank) : '') +
        (r.archetype ? chip(esc(r.archetype)) : '') +
        (r.loc ? chip(esc(r.loc)) : '') +
        (r.ats ? chip(esc(r.ats)) : '') +
      '</div>';

    const revealBtn = (slot, label) =>
      '<button class="hb-btn" onclick="hbReveal(\\'' + esc(r.key) + '\\',\\'' + esc(slot) + '\\')" title="Show in Finder">📂 ' + esc(label) + '</button>';
    const actions = '<div class="hb-mail-actions" style="margin-bottom:14px">' +
      (r.postingUrl ? '<a class="hb-btn hb-btn-respond" target="_blank" rel="noopener" href="' + esc(r.postingUrl) + '">↗ Open posting</a>' : '') +
      (r.report && r.report.link ? '<a class="hb-btn" target="_blank" href="/reports/' + esc(r.report.link.replace(/^reports\\//, '')) + '">📄 Report</a>' : '') +
      (r.files || []).map(f => revealBtn(f.slot, f.label)).join('') +
      '<button class="hb-btn hb-btn-ghost" onclick="goAttach(\\'' + esc(r.key) + '\\')" title="Merge this role with another tracker row (duplicates, split records)">🔗 Attach to existing role</button>' +
      '<button class="hb-btn hb-btn-ghost" onclick="hbToggleEdit()" title="Edit this role\\'s fields">✎ Edit</button>' +
      '</div><div id="role-edit"></div>';

    const sect = (title, inner) => inner ? '<div class="hb-section-h">' + title + '</div>' + inner : '';
    // Eval-report rationale when one exists; the pool-heuristic explanation
    // otherwise — every queue role WAS ranked 1–350, so "no eval report" was
    // a lie of omission (user catch, 06-13).
    const why = r.report && (r.report.rationale || r.report.verdict)
      ? '<div class="hb-review-card"><div class="hb-review-snip" style="font-size:12.5px;color:var(--text)">' + esc(r.report.rationale || r.report.verdict) + '</div>' +
        (r.report.legitimacy ? '<div class="hb-num" style="margin-top:4px">legitimacy: ' + esc(r.report.legitimacy) + '</div>' : '') + '</div>'
      : r.poolRationale
      ? '<div class="hb-review-card"><div class="hb-review-snip" style="font-size:12.5px;color:var(--text)">' + esc(r.poolRationale) + '</div></div>'
      : (r.num ? '<div class="hb-num">No evaluation report — applied via the ' + (r.rank != null ? 'pool' : 'direct') + ' lane without scoring.</div>' : '');
    const compLine = r.comp && r.comp.display
      ? '<div class="hb-review-card"><b>' + esc(r.comp.display) + '</b> <span class="hb-num">(' + esc(r.comp.kind || 'listed') + ', informational)</span></div>'
      : r.compSuggested && r.compSuggested.display
      ? '<div class="hb-review-card"><span class="hb-num">Not listed in the posting — suggested ask:</span> <b>' + esc(r.compSuggested.display) + '</b> <span class="hb-num">(' + esc(r.compSuggested.kind || 'suggested') + ')</span>' +
        (r.pkg && r.pkg.salary ? '<div class="hb-num" style="margin-top:4px">our answer on file: “' + esc(r.pkg.salary.slice(0, 140)) + '”</div>' : '') + '</div>'
      : '<div class="hb-num">Not listed' + (r.pkg && r.pkg.salary ? ' — our ask on file: “' + esc(r.pkg.salary.slice(0, 140)) + '”' : '') + '</div>';
    const jdPanel = r.jd && r.jd.text
      ? '<details class="hb-review-card"><summary style="cursor:pointer;font-weight:650;font-size:12.5px">📜 Job description <span class="hb-num">(saved locally — ' + esc(r.jd.source) + ')</span></summary>' +
        '<div class="hb-review-snip" style="white-space:pre-wrap;max-height:420px;overflow:auto;margin-top:8px;font-size:12px;color:var(--text)">' + esc(r.jd.text) + '</div></details>'
      : '';
    const pkg = r.pkg && (r.pkg.why || r.pkg.salary)
      ? '<div class="hb-review-card">' +
        (r.pkg.why ? '<div class="hb-review-snip"><b>Why-us answer:</b> ' + esc(r.pkg.why) + '</div>' : '') +
        (r.pkg.salary ? '<div class="hb-review-snip" style="margin-top:5px"><b>Salary answer:</b> ' + esc(r.pkg.salary) + '</div>' : '') + '</div>'
      : '';
    const emails = (r.emails || []).length
      ? r.emails.map(e =>
          '<div class="hb-group-email"><div class="hb-row" style="border:none;padding:2px 0">' +
          '<span class="hb-chip' + (e.kind === 'rejected' ? ' hb-hot' : e.kind === 'interview' ? '' : ' hb-warm') + '">' + esc(e.kind) + '</span>' +
          '<span class="hb-num">' + esc(hbDate(e.date)) + '</span>' +
          (e.userResponded ? '<span class="hb-num">✓ replied</span>' : '') +
          (e.autoApplied ? '<span class="hb-num">→ auto-filed ' + esc(e.autoApplied) + '</span>' : '') +
          (e.classified ? '<span class="hb-num">→ you filed: ' + esc(e.classified) + '</span>' : '') +
          '<a class="hb-link hb-num" style="margin-left:auto" target="_blank" rel="noopener" href="https://mail.google.com/mail/u/0/#all/' + esc(e.id) + '">open ↗</a></div>' +
          '<div class="hb-review-subj">“' + esc(e.subject || '') + '”</div></div>').join('')
      : '<div class="hb-num">No emails on file from this company.</div>';
    const timeline = (r.timeline || []).length
      ? r.timeline.map(t =>
          '<div class="hb-row"><span class="hb-num" style="min-width:110px">' + esc(hbDT(t.at)) + '</span>' +
          '<span class="hb-chip' + (t.kind === 'email' ? ' hb-warm' : '') + '">' + esc(t.kind) + '</span>' +
          '<span style="font-size:12px">' + esc(t.text) + '</span></div>').join('')
      : '<div class="hb-num">No recorded events yet.</div>';
    const absorbed = (r.absorbed || []).length
      ? r.absorbed.map(a => '<div class="hb-row"><span class="hb-chip">merged</span><span class="hb-co">' + esc(a.company) + '</span><span>' + esc(a.role) + '</span><span class="hb-num">' + esc(a.key) + '</span></div>').join('')
      : '';

    host.innerHTML = head + actions +
      sect('Why we ranked it', why) +
      sect('Compensation', compLine) +
      (jdPanel ? sect('Job description', jdPanel) : '') +
      (pkg ? sect('Application answers on file', pkg) : '') +
      sect('Emails (' + (r.emails || []).length + ')', emails) +
      sect('Timeline', timeline) +
      (absorbed ? sect('Attached roles', absorbed) : '') +
      sect('Notes', r.notes ? '<div class="hb-review-snip" style="font-size:12.5px">' + esc(r.notes) + '</div>' : '<div class="hb-num">—</div>');
  }

  async function hbReveal(key, slot) {
    try {
      const res = await fetch('/api/reveal', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key, slot }) });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || 'reveal failed');
      showToast('Revealed in Finder', 'success');
    } catch (e) { showToast('Could not reveal: ' + e.message, 'error'); }
  }

  // Inline edit form on the role page — edits any field on any lane. Status +
  // notes/comp/url/company/role POST to /api/role/update (tracker status routes
  // to applications.md server-side; the rest become data/role-overrides).
  function hbToggleEdit() {
    const box = document.getElementById('role-edit');
    if (!box || !lastRole) return;
    if (box.innerHTML) { box.innerHTML = ''; return; }
    const r = lastRole;
    const STATUSES = ['pending', 'Evaluated', 'Applied', 'Responded', 'Interview', 'Offer', 'Rejected', 'Discarded', 'SKIP', 'expired'];
    const cur = String(r.status || 'pending').toLowerCase();
    const opts = STATUSES.map(s => '<option value="' + s + '"' + (s.toLowerCase() === cur ? ' selected' : '') + '>' + s + '</option>').join('');
    const compVal = (r.comp && r.comp.display) ? r.comp.display : '';
    box.innerHTML =
      '<div class="hb-review-card" style="margin-top:10px">' +
      '<div class="hb-section-h" style="margin-top:0">Edit role · ' + esc(r.key) + '</div>' +
      '<label class="hb-edit-l">Status<select id="edit-status">' + opts + '</select></label>' +
      '<label class="hb-edit-l">Company<input id="edit-company" value="' + esc(r.company || '') + '"></label>' +
      '<label class="hb-edit-l">Role<input id="edit-role" value="' + esc(r.role || '') + '"></label>' +
      '<label class="hb-edit-l">Comp (free text)<input id="edit-comp" value="' + esc(compVal) + '" placeholder="e.g. C$120K–150K"></label>' +
      '<label class="hb-edit-l">Posting URL<input id="edit-url" value="' + esc(r.postingUrl || '') + '"></label>' +
      '<label class="hb-edit-l">Notes<textarea id="edit-notes" rows="2">' + esc(r.notes || '') + '</textarea></label>' +
      '<div style="display:flex;gap:8px;margin-top:10px">' +
      '<button class="hb-btn hb-btn-respond" onclick="hbSaveRoleEdit()">Save</button>' +
      '<button class="hb-btn hb-btn-ghost" onclick="document.getElementById(\\'role-edit\\').innerHTML=\\'\\'">Cancel</button>' +
      '</div></div>';
  }
  async function hbSaveRoleEdit() {
    if (!lastRole) return;
    const key = lastRole.key;
    const val = id => (document.getElementById(id) || {}).value;
    const body = { key, status: val('edit-status'), company: val('edit-company'),
      role: val('edit-role'), comp: val('edit-comp'), url: val('edit-url'), notes: val('edit-notes') };
    try {
      const res = await fetch('/api/role/update', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const data = await res.json();
      if (data.ok) { showToast('Saved ' + key, 'success'); hbRenderRole(key); if (typeof refreshAllRoles === 'function') refreshAllRoles(); }
      else showToast(data.error || 'Save failed', 'error');
    } catch { showToast('Network error', 'error'); }
  }

  function goAttach(key) { location.hash = '#attach/' + encodeURIComponent(key); }

  function hbCreateFromGroup(key) {
    const g = hbFindGroup(key);
    if (!g) { showToast('Group not found — refresh and retry', 'error'); return; }
    const q = 'company=' + encodeURIComponent(g.company || '') +
      '&role=' + encodeURIComponent((g.roles && g.roles[0]) || '') +
      '&ids=' + encodeURIComponent(g.emails.map(e => e.id).filter(Boolean).join(',')) +
      '&groupKey=' + encodeURIComponent(key);
    location.hash = '#create-role?' + q;
  }

  /* ── Attach picker (#attach/<key> or #attach/sig:<groupKey>) ─────────── */
  var hbAllRoles = null;
  async function hbLoadRoles() {
    if (hbAllRoles) return hbAllRoles;
    const res = await fetch('/api/roles');
    hbAllRoles = (await res.json()).roles || [];
    return hbAllRoles;
  }

  async function hbRenderAttach(param) {
    const host = document.getElementById('attach-content');
    if (!host) return;
    host.innerHTML = '<span class="spinner"></span>';
    const sigMode = param.indexOf('sig:') === 0;
    const fromKey = sigMode ? null : param;
    const groupKey = sigMode ? param.slice(4) : null;
    let fromLabel = '';
    if (sigMode) {
      const g = hbFindGroup(groupKey);
      if (!g) { host.innerHTML = '<div class="hb-empty">That email group is gone — refresh and retry.</div>'; return; }
      fromLabel = '“' + esc(g.company) + (g.roles && g.roles[0] ? ' — ' + esc(g.roles[0]) : '') + '” (' + g.emails.length + ' email' + (g.emails.length === 1 ? '' : 's') + ')';
    } else {
      fromLabel = esc(param);
      try {
        const r = await (await fetch('/api/role?key=' + encodeURIComponent(fromKey))).json();
        if (r && r.company) fromLabel = '“' + esc(r.company) + ' — ' + esc(r.role || '') + '” (' + esc(fromKey) + ')';
      } catch {}
    }
    let roles;
    try { roles = await hbLoadRoles(); } catch (e) { host.innerHTML = '<div class="hb-empty">Failed to load roles: ' + esc(e.message) + '</div>'; return; }
    host.innerHTML =
      '<div style="display:flex;align-items:baseline;gap:10px;margin-bottom:4px"><button class="hb-btn hb-btn-ghost" onclick="history.back()">← back</button>' +
      '<span class="hb-greet" style="font-size:18px">Attach ' + (sigMode ? 'these emails' : 'this role') + ' to…</span></div>' +
      '<div class="hb-meta">Attaching ' + fromLabel + '. Pick the existing record it belongs to — one confirm, then everything falls under the target' + (sigMode ? '.' : '; file paths from the incoming role overwrite, blanks keep the target\\'s values, conflicts stay visible on the role page.') + '</div>' +
      '<div class="hb-ask" style="border-radius:10px"><input id="attach-search" placeholder="Search company, role, status, #…" oninput="hbAttachFilter()"></div>' +
      '<div id="attach-list"></div>';
    window._attachCtx = { sigMode, fromKey, groupKey };
    hbAttachFilter();
  }

  function hbAttachFilter() {
    const list = document.getElementById('attach-list');
    if (!list || !hbAllRoles) return;
    const q = (document.getElementById('attach-search')?.value || '').toLowerCase().trim();
    const terms = q.split(/\\s+/).filter(Boolean);
    const ctx = window._attachCtx || {};
    let rows = hbAllRoles.filter(r => r.key !== ctx.fromKey);
    if (terms.length) rows = rows.filter(r => {
      const hay = ((r.company||'') + ' ' + (r.role||'') + ' ' + (r.status||'') + ' ' + (r.num||'') + ' ' + (r.notes||'')).toLowerCase();
      return terms.every(t => hay.includes(t));
    });
    list.innerHTML = rows.slice(0, 60).map(r =>
      '<div class="hb-row hb-clickable" onclick="hbAttachPick(\\'' + esc(r.key) + '\\')">' +
      '<span class="hb-num" style="min-width:42px">' + (r.num != null ? '#' + r.num : 'pool') + '</span>' +
      '<span class="hb-co">' + esc(r.company) + '</span><span>' + esc(r.role) + '</span>' +
      '<span class="hb-chip">' + esc(r.status || '') + '</span>' +
      '<span class="hb-num" style="margin-left:auto">' + esc(r.date || '') + '</span></div>'
    ).join('') + (rows.length > 60 ? '<div class="hb-num" style="padding:6px">' + (rows.length - 60) + ' more — refine the search</div>' : '') ||
      '<div class="hb-empty">No roles match.</div>';
  }

  async function hbAttachPick(targetKey) {
    const ctx = window._attachCtx || {};
    const target = (hbAllRoles || []).find(r => r.key === targetKey);
    const label = target ? target.company + ' — ' + target.role : targetKey;
    if (!confirm('Attach to “' + label + '”? Everything from the source will fall under this record.')) return;
    try {
      if (ctx.sigMode) {
        const g = hbFindGroup(ctx.groupKey);
        if (!g) throw new Error('email group vanished');
        const res = await fetch('/api/assign', { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ids: g.emails.map(e => e.id).filter(Boolean), key: targetKey }) });
        const data = await res.json();
        if (!res.ok || !data.ok) throw new Error(data.error || 'assign failed');
        showToast('Emails attached to #' + data.num, 'success');
        await refresh(); await refreshBrain();
        location.hash = '#role/t' + data.num;
      } else {
        const res = await fetch('/api/attach', { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ from: ctx.fromKey, into: targetKey }) });
        const data = await res.json();
        if (!res.ok || !data.ok) throw new Error(data.error || 'attach failed');
        hbAllRoles = null; // index changed — reload next time
        showToast('Attached — duplicates collapsed' + (data.moved ? ', ' + data.moved + ' email(s) moved' : ''), 'success');
        await refresh(); await refreshBrain();
        location.hash = '#role/' + encodeURIComponent(targetKey);
      }
    } catch (e) { showToast('Attach failed: ' + e.message, 'error'); }
  }

  /* ── Create Role form (#create-role?company=…&role=…&ids=a,b) ────────── */
  function hbRenderCreate(query) {
    const host = document.getElementById('create-content');
    if (!host) return;
    const params = {};
    (query || '').split('&').forEach(kv => {
      const i = kv.indexOf('=');
      if (i > 0) params[kv.slice(0, i)] = decodeURIComponent(kv.slice(i + 1));
    });
    const val = (v) => esc(v || '');
    const field = (id, label, placeholder, value, type) =>
      '<div style="margin-bottom:10px"><label class="hb-kpi-l" for="' + id + '" style="display:block;margin-bottom:3px">' + label + '</label>' +
      '<input id="' + id + '" type="' + (type || 'text') + '" value="' + val(value) + '" placeholder="' + (placeholder || '') + '" aria-label="' + label + '"' +
      ' style="width:100%;max-width:480px;background:var(--hb-card);border:1px solid var(--hb-border);border-radius:8px;color:var(--hb-text);padding:8px 11px;font-size:13px"></div>';
    host.innerHTML =
      '<div style="display:flex;align-items:baseline;gap:10px;margin-bottom:4px"><button class="hb-btn hb-btn-ghost" onclick="history.back()">← back</button>' +
      '<span class="hb-greet" style="font-size:18px">Create a role</span></div>' +
      '<div class="hb-meta">Mints a tracker row (same numbering + dedup guarantees as the batch path). Tip: if the info lives in an email or a posting URL, paste what you have — or just tell the agent in chat and it will fill everything in for you.</div>' +
      field('cr-company', 'Company *', 'Acme Corp', params.company) +
      field('cr-role', 'Role title *', 'Senior Project Manager', params.role) +
      '<div style="margin-bottom:10px"><label class="hb-kpi-l" for="cr-status" style="display:block;margin-bottom:3px">Status</label>' +
      '<select id="cr-status" aria-label="Status" style="background:var(--hb-card);border:1px solid var(--hb-border);border-radius:8px;color:var(--hb-text);padding:8px 11px;font-size:13px">' +
      ['Applied', 'Evaluated', 'Responded', 'Interview', 'Offer', 'Rejected', 'Discarded', 'SKIP'].map(s => '<option' + (params.status === s ? ' selected' : '') + '>' + s + '</option>').join('') +
      '</select></div>' +
      field('cr-date', 'Date applied', new Date().toISOString().slice(0, 10), params.date, 'date') +
      field('cr-url', 'Posting URL', 'https://…', params.url, 'url') +
      field('cr-interview', 'Interview date + time (if scheduled)', 'YYYY-MM-DD HH:MM', params.interviewAt) +
      field('cr-notes', 'Notes', 'anything worth remembering', params.notes) +
      (params.ids ? '<div class="hb-num" style="margin-bottom:8px">✉ ' + params.ids.split(',').length + ' email(s) will be attached to the new row.</div>' : '') +
      '<div class="hb-mail-actions">' +
      '<button class="hb-btn hb-btn-respond" onclick="hbCreateSubmit(\\'' + val(params.ids) + '\\')">Create role</button>' +
      '<button class="hb-btn hb-btn-ghost" onclick="goAttach(\\'sig:\\' + (window._createGroupKey||\\'\\'))" ' + (params.ids ? '' : 'style="display:none"') + '>…or attach these emails to an existing role</button>' +
      '</div>';
    window._createGroupKey = params.groupKey || '';
  }

  async function hbCreateSubmit(idsCsv) {
    const v = (id) => (document.getElementById(id)?.value || '').trim();
    const company = v('cr-company'), role = v('cr-role');
    if (!company || !role) { showToast('Company and role are required', 'error'); return; }
    let interviewAt = v('cr-interview').replace(' ', 'T');
    if (interviewAt && !/^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}$/.test(interviewAt)) interviewAt = null;
    try {
      const res = await fetch('/api/role/create', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ company, role, status: v('cr-status'), date: v('cr-date'), url: v('cr-url'),
          notes: v('cr-notes'), interviewAt, ids: idsCsv ? idsCsv.split(',').filter(Boolean) : [] }) });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || 'create failed');
      hbAllRoles = null;
      showToast('Created #' + data.num, 'success');
      await refresh(); await refreshBrain();
      location.hash = '#role/t' + data.num;
    } catch (e) { showToast('Create failed: ' + e.message, 'error'); }
  }

  /* ════════════════════════════════════════════════════════════════════
     Settings (Phase A1) — profile editor, BYO API keys, CV, Gmail.
     Sectioned panel; each section fetches its own data on open.
     ════════════════════════════════════════════════════════════════════ */
  var hbSetSection = 'profile';
  var HB_SET_SECTIONS = [['profile','Profile'],['keys','API Keys'],['cv','CV / Résumé'],['scan','Scan & Portals'],['gmail','Gmail'],['diagnostics','Diagnostics']];

  function hbRenderSettings() {
    const host = document.getElementById('settings-content');
    if (!host) return;
    host.innerHTML =
      '<div style="margin-bottom:10px"><span class="hb-greet" style="font-size:20px">Settings</span>' +
      '<div class="hb-meta">Your config lives in the open project folder — this UI and the CLI both read and write it.</div></div>' +
      '<div class="hb-settings">' +
        '<nav class="hb-set-nav" aria-label="Settings sections">' +
          HB_SET_SECTIONS.map(s => '<button class="' + (s[0] === hbSetSection ? 'is-active' : '') + '" onclick="hbSetGo(\\'' + s[0] + '\\')">' + s[1] + '</button>').join('') +
        '</nav>' +
        '<div class="hb-set-panel" id="hb-set-panel"><span class="spinner"></span></div>' +
      '</div>';
    hbSetRenderSection();
  }
  function hbSetGo(id) { hbSetSection = id; hbRenderSettings(); }
  function hbSetRenderSection() {
    const p = document.getElementById('hb-set-panel');
    if (!p) return;
    p.innerHTML = '<span class="spinner"></span>';
    if (hbSetSection === 'profile') hbSetProfile(p);
    else if (hbSetSection === 'keys') hbSetKeys(p);
    else if (hbSetSection === 'cv') hbSetCV(p);
    else if (hbSetSection === 'scan') hbSetPortals(p);
    else if (hbSetSection === 'gmail') hbSetGmail(p);
    else if (hbSetSection === 'diagnostics') hbSetDiag(p);
  }

  /* ── API keys ─────────────────────────────────────────────────────── */
  async function hbSetKeys(p) {
    let d; try { d = await (await fetch('/api/settings/keys')).json(); } catch { d = null; }
    if (!d || !d.ok) { p.innerHTML = '<div class="hb-empty">Could not load key settings.</div>'; return; }
    window._hbKeys = d;
    const badge = (prov) => prov.source === 'app'
      ? '<span class="hb-badge ok">saved ' + esc(prov.masked) + '</span> <button class="hb-btn hb-btn-ghost" style="padding:1px 8px;font-size:10px" onclick="hbSetKeyClear(\\'' + esc(prov.env) + '\\')">clear</button>'
      : prov.source === 'env'
        ? '<span class="hb-badge env">from .env ' + esc(prov.masked) + '</span>'
        : '<span class="hb-badge none">not set</span>';
    const provRows = d.providers.map(prov =>
      '<div class="hb-field wide">' +
      '<label class="hb-label" for="key-' + prov.id + '">' + esc(prov.label) + ' &nbsp; ' + badge(prov) + '</label>' +
      '<input class="hb-input" id="key-' + prov.id + '" type="password" autocomplete="off" placeholder="' + esc(prov.placeholder) + '" data-env="' + esc(prov.env) + '">' +
      '<div class="hb-help">' + esc(prov.blurb) + (prov.source === 'env' ? ' Currently from .env — enter a value to manage it here instead.' : ' Leave blank to keep the saved value.') + '</div>' +
      '</div>'
    ).join('');
    const extraRows = d.extras.map(ex =>
      '<div class="hb-field">' +
      '<label class="hb-label" for="ex-' + ex.env + '">' + esc(ex.label) + '</label>' +
      '<input class="hb-input" id="ex-' + ex.env + '" type="text" value="' + esc(ex.value) + '" placeholder="' + esc(ex.placeholder) + '" data-env="' + esc(ex.env) + '">' +
      '</div>'
    ).join('');
    const routingRows = d.tasks.map(t =>
      '<div class="hb-field"><label class="hb-label" for="rt-' + t.id + '">' + esc(t.label) + '</label>' +
      '<select class="hb-select" id="rt-' + t.id + '">' +
        d.providers.map(pr => '<option value="' + pr.id + '"' + (d.routing[t.id] === pr.id ? ' selected' : '') + '>' + esc(pr.label) + '</option>').join('') +
      '</select></div>'
    ).join('');
    p.innerHTML =
      '<div class="hb-set-card"><h3 class="hb-set-h">API keys — bring your own</h3>' +
        '<p class="hb-set-sub">Stored in <code>config/secrets.json</code> (gitignored, 0600) and injected into the engine at runtime — they never leave your machine. OS-keychain storage arrives when Hireloom is packaged as a desktop app.</p>' +
        provRows +
      '</div>' +
      '<div class="hb-set-card"><h3 class="hb-set-h">Provider tuning</h3>' +
        '<p class="hb-set-sub">Optional overrides for the NIM-hosted Kimi endpoint and model names.</p>' +
        extraRows +
      '</div>' +
      '<div class="hb-set-card"><h3 class="hb-set-h">Model routing per task</h3>' +
        '<p class="hb-set-sub">Which provider runs each job. Free-tier sweet spot: Gemini Flash scores, NIM-Kimi tailors, a premium key for deep evals. Takes effect once the LLM seam ships (A2).</p>' +
        routingRows +
      '</div>' +
      '<div class="hb-set-actions"><button class="hb-btn hb-btn-respond" onclick="hbSetKeysSave()">Save keys</button></div>';
  }
  async function hbSetKeysSave() {
    const values = {};
    document.querySelectorAll('#hb-set-panel input[data-env]').forEach(el => {
      const env = el.getAttribute('data-env');
      if (el.type === 'password') { if (el.value) values[env] = el.value; } // blank = keep
      else { values[env] = el.value; }
    });
    const routing = {};
    (window._hbKeys && window._hbKeys.tasks || []).forEach(t => { const s = document.getElementById('rt-' + t.id); if (s) routing[t.id] = s.value; });
    try {
      const res = await fetch('/api/settings/keys', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ values, routing }) });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || 'save failed');
      showToast('Keys saved', 'success');
      hbSetRenderSection();
    } catch (e) { showToast('Save failed: ' + e.message, 'error'); }
  }
  async function hbSetKeyClear(env) {
    try {
      const res = await fetch('/api/settings/keys', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ values: { [env]: '' } }) });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || 'clear failed');
      showToast('Cleared ' + env, 'info');
      hbSetRenderSection();
    } catch (e) { showToast('Clear failed: ' + e.message, 'error'); }
  }

  /* ── Profile editor (non-destructive) ─────────────────────────────── */
  async function hbSetProfile(p) {
    let d; try { d = await (await fetch('/api/profile/full')).json(); } catch { d = null; }
    if (!d || !d.ok) { p.innerHTML = '<div class="hb-empty">Could not load profile.</div>'; return; }
    if (!d.exists) {
      p.innerHTML = '<div class="hb-set-card"><h3 class="hb-set-h">No profile yet</h3><p class="hb-set-sub">Run onboarding first to create config/profile.yml.</p><button class="hb-btn hb-btn-respond" onclick="openOnboard()">⊕ Open onboarding</button></div>';
      return;
    }
    const f = d.fields;
    window._hbProf = {
      roles: (f.target_roles.primary || []).slice(),
      supers: (f.narrative.superpowers || []).slice(),
      langFluent: ((f.languages || {}).fluent || []).slice(),
      langNone: ((f.languages || {}).none || []).slice(),
    };
    const inp = (id, label, value, ph) => '<div class="hb-field"><label class="hb-label" for="' + id + '">' + label + '</label><input class="hb-input" id="' + id + '" value="' + esc(value || '') + '" placeholder="' + (ph || '') + '"></div>';
    const ta = (id, label, value, ph) => '<div class="hb-field wide"><label class="hb-label" for="' + id + '">' + label + '</label><textarea class="hb-textarea" id="' + id + '" placeholder="' + (ph || '') + '">' + esc(value || '') + '</textarea></div>';
    const sel = (id, label, value, opts) => '<div class="hb-field"><label class="hb-label" for="' + id + '">' + label + '</label><select class="hb-select" id="' + id + '">' + opts.map(o => '<option' + (value === o ? ' selected' : '') + '>' + o + '</option>').join('') + '</select></div>';
    const chips = (listId, addId, kind, ph) =>
      '<div class="hb-set-rolelist" id="' + listId + '"></div>' +
      '<div class="hb-keyrow"><div class="hb-field" style="margin-bottom:0"><input class="hb-input" id="' + addId + '" placeholder="' + ph + '"></div>' +
      '<button class="hb-btn" onclick="hbProfAdd(\\'' + kind + '\\',\\'' + addId + '\\')">＋ Add</button></div>';
    p.innerHTML =
      '<div class="hb-set-card"><h3 class="hb-set-h">Identity</h3>' +
        inp('pf-name', 'Full name', f.candidate.full_name) +
        inp('pf-email', 'Email', f.candidate.email) +
        inp('pf-phone', 'Phone', f.candidate.phone) +
        inp('pf-location', 'Location', f.candidate.location) +
        inp('pf-linkedin', 'LinkedIn', f.candidate.linkedin) +
      '</div>' +
      '<div class="hb-set-card"><h3 class="hb-set-h">Target roles</h3>' +
        '<p class="hb-set-sub">Titles the scanner and scoring weight toward.</p>' +
        chips('pf-roles', 'pf-role-add', 'roles', 'Add a role…') +
      '</div>' +
      '<div class="hb-set-card"><h3 class="hb-set-h">Narrative</h3>' +
        inp('pf-headline', 'Headline', f.narrative.headline) +
        '<div class="hb-field wide"><label class="hb-label">Superpowers</label>' + chips('pf-supers', 'pf-super-add', 'supers', 'Add a superpower…') + '</div>' +
        ta('pf-best', 'Best achievement', f.narrative.best_achievement) +
      '</div>' +
      '<div class="hb-set-card"><h3 class="hb-set-h">Compensation</h3>' +
        inp('pf-comp-target', 'Target', f.compensation.target_range, '$100,000') +
        inp('pf-comp-min', 'Minimum', f.compensation.minimum, '$65,000') +
        sel('pf-comp-cur', 'Currency', f.compensation.currency, ['USD', 'CAD', 'EUR', 'GBP', 'CHF', 'AUD']) +
        ta('pf-comp-loc', 'Location flexibility', f.compensation.location_flexibility) +
      '</div>' +
      '<div class="hb-set-card"><h3 class="hb-set-h">Work authorization</h3>' +
        sel('pf-auth', 'Legally authorized to work', f.work_authorization.legally_authorized_to_work, ['', 'Yes', 'No']) +
        sel('pf-spon', 'Require sponsorship', f.work_authorization.require_sponsorship, ['', 'No', 'Yes']) +
        inp('pf-permit', 'Work permit / status', f.work_authorization.work_permit_type, 'Canadian Citizen') +
      '</div>' +
      '<div class="hb-set-card"><h3 class="hb-set-h">Application answers</h3>' +
        '<p class="hb-set-sub">The logistics every form asks. Filling these means the autofiller never has to guess them.</p>' +
        sel('pf-aa-over18', 'Over 18', (f.application_answers || {}).over_18, ['', 'Yes', 'No']) +
        sel('pf-aa-relocate', 'Willing to relocate', (f.application_answers || {}).willing_to_relocate, ['', 'Yes', 'No']) +
        inp('pf-aa-notice', 'Notice period', (f.application_answers || {}).notice_period, 'e.g. 2 weeks') +
        inp('pf-aa-start', 'Earliest start date', (f.application_answers || {}).earliest_start_date, 'e.g. 2 weeks from offer') +
        sel('pf-aa-criminal', 'Criminal record', (f.application_answers || {}).criminal_record, ['', 'No', 'Yes']) +
        sel('pf-aa-bg', 'Background-check consent', (f.application_answers || {}).background_check_consent, ['', 'Yes', 'No']) +
        inp('pf-aa-company', 'Current company', (f.application_answers || {}).current_company) +
        sel('pf-aa-license', 'Drivers license', (f.application_answers || {}).drivers_license, ['', 'Yes', 'No']) +
        sel('pf-aa-vehicle', 'Access to a vehicle', (f.application_answers || {}).own_vehicle, ['', 'Yes', 'No']) +
        sel('pf-aa-transport', 'Reliable transportation', (f.application_answers || {}).reliable_transportation, ['', 'Yes', 'No']) +
        inp('pf-aa-citizenship', 'Citizenship', (f.application_answers || {}).citizenship, 'e.g. Canadian citizen') +
        inp('pf-aa-nationality', 'Nationality', (f.application_answers || {}).nationality) +
        sel('pf-aa-sanctioned', 'Sanctioned-country national', (f.application_answers || {}).sanctioned_country_national, ['', 'No', 'Yes']) +
      '</div>' +
      '<div class="hb-set-card"><h3 class="hb-set-h">Voluntary self-ID <span class="hb-num">(EEO — all optional)</span></h3>' +
        '<p class="hb-set-sub">EEO sections render these; "decline to self-identify" is always valid. Set only what you are comfortable with.</p>' +
        inp('pf-eeo-gender', 'Gender', (f.eeo_voluntary || {}).gender, 'or Decline to self-identify') +
        inp('pf-eeo-race', 'Race / ethnicity', (f.eeo_voluntary || {}).race_ethnicity) +
        inp('pf-eeo-racefb', 'Race fallback (if first not offered)', (f.eeo_voluntary || {}).race_ethnicity_fallback) +
        sel('pf-eeo-hispanic', 'Hispanic / Latino', (f.eeo_voluntary || {}).hispanic_latino, ['', 'No', 'Yes']) +
        inp('pf-eeo-veteran', 'Veteran status', (f.eeo_voluntary || {}).veteran_status) +
        inp('pf-eeo-disability', 'Disability status', (f.eeo_voluntary || {}).disability_status) +
        inp('pf-eeo-orientation', 'Sexual orientation', (f.eeo_voluntary || {}).sexual_orientation) +
        sel('pf-eeo-transgender', 'Transgender', (f.eeo_voluntary || {}).transgender, ['', 'No', 'Yes']) +
        inp('pf-eeo-pronouns', 'Pronouns', (f.eeo_voluntary || {}).pronouns) +
      '</div>' +
      '<div class="hb-set-card"><h3 class="hb-set-h">Languages</h3>' +
        '<div class="hb-field wide"><label class="hb-label">Fluent</label>' + chips('pf-langfluent', 'pf-langfluent-add', 'langFluent', 'Add a language…') + '</div>' +
        '<div class="hb-field wide"><label class="hb-label">Not spoken (hard gate — down-ranks roles that require these)</label>' + chips('pf-langnone', 'pf-langnone-add', 'langNone', 'Add a language…') + '</div>' +
      '</div>' +
      '<div class="hb-set-card"><h3 class="hb-set-h">Additional context <span class="hb-num">(free-text — yours)</span></h3>' +
        '<p class="hb-set-sub">Anything else about you, in your own words. Saved verbatim into your profile and never auto-edited — this is where you add answers the autofiller flagged as missing.</p>' +
        '<div class="hb-field wide" style="max-width:100%"><textarea class="hb-textarea" id="pf-freetext" style="min-height:120px" placeholder="e.g. Open to contract-to-hire. Strong preference for async teams. Reachable for a 3pm ET call most days…">' + esc(f.additional_context || '') + '</textarea></div>' +
      '</div>' +
      '<div class="hb-set-card"><h3 class="hb-set-h">Custom answers <span class="hb-num">(question → answer)</span></h3>' +
        '<p class="hb-set-sub">Specific questions you keep getting asked, with the exact answer you want given. The autofiller matches these first.</p>' +
        '<div id="pf-customqa">' + (f.custom_answers || []).map(qa => qaRowHtml(qa.question, qa.answer)).join('') + '</div>' +
        '<button class="hb-btn" onclick="hbProfAddQA()">＋ Add question</button>' +
      '</div>' +
      '<div class="hb-set-actions"><button class="hb-btn hb-btn-respond" onclick="hbSetProfileSave()">Save profile</button>' +
      '<span class="hb-help">Surgical save — only the fields shown here change, in place. Comments and anything not shown stay exactly as they are.</span></div>';
    hbProfRenderChips();
  }
  function qaRowHtml(q, a) {
    return '<div class="pf-qa-row hb-keyrow" style="margin-bottom:8px">' +
      '<div class="hb-field" style="margin-bottom:0;flex:1"><input class="hb-input pf-qa-q" placeholder="Question" value="' + esc(q || '') + '"></div>' +
      '<div class="hb-field" style="margin-bottom:0;flex:1"><input class="hb-input pf-qa-a" placeholder="Answer to give" value="' + esc(a || '') + '"></div>' +
      '<button class="hb-btn hb-btn-ghost" title="remove" onclick="this.closest(\\'.pf-qa-row\\').remove()">×</button></div>';
  }
  function hbProfAddQA() {
    const host = document.getElementById('pf-customqa'); if (!host) return;
    host.insertAdjacentHTML('beforeend', qaRowHtml('', ''));
  }
  function hbProfRenderChips() {
    const render = (listId, kind) => {
      const host = document.getElementById(listId); if (!host) return;
      const arr = (window._hbProf && window._hbProf[kind]) || [];
      host.innerHTML = arr.length
        ? arr.map((v, i) => '<span class="hb-rolechip">' + esc(v) + '<button title="remove" onclick="hbProfRemove(\\'' + kind + '\\',' + i + ')">×</button></span>').join('')
        : '<span class="hb-help">none yet</span>';
    };
    render('pf-roles', 'roles'); render('pf-supers', 'supers');
    render('pf-langfluent', 'langFluent'); render('pf-langnone', 'langNone');
  }
  function hbProfAdd(kind, inputId) {
    const el = document.getElementById(inputId); if (!el) return;
    const v = (el.value || '').trim(); if (!v) return;
    window._hbProf[kind].push(v); el.value = ''; hbProfRenderChips();
  }
  function hbProfRemove(kind, i) { window._hbProf[kind].splice(i, 1); hbProfRenderChips(); }
  async function hbSetProfileSave() {
    const v = (id) => (document.getElementById(id) && document.getElementById(id).value || '').trim();
    const raw = (id) => (document.getElementById(id) && document.getElementById(id).value) || '';
    const payload = {
      candidate: { full_name: v('pf-name'), email: v('pf-email'), phone: v('pf-phone'), location: v('pf-location'), linkedin: v('pf-linkedin') },
      target_roles: { primary: window._hbProf.roles },
      narrative: { headline: v('pf-headline'), superpowers: window._hbProf.supers, best_achievement: raw('pf-best') },
      compensation: { target_range: v('pf-comp-target'), minimum: v('pf-comp-min'), currency: v('pf-comp-cur'), location_flexibility: raw('pf-comp-loc') },
      work_authorization: { legally_authorized_to_work: v('pf-auth'), require_sponsorship: v('pf-spon'), work_permit_type: v('pf-permit') },
      application_answers: {
        over_18: v('pf-aa-over18'), willing_to_relocate: v('pf-aa-relocate'), notice_period: v('pf-aa-notice'),
        earliest_start_date: v('pf-aa-start'), criminal_record: v('pf-aa-criminal'), background_check_consent: v('pf-aa-bg'),
        current_company: v('pf-aa-company'), drivers_license: v('pf-aa-license'), own_vehicle: v('pf-aa-vehicle'),
        reliable_transportation: v('pf-aa-transport'), citizenship: v('pf-aa-citizenship'), nationality: v('pf-aa-nationality'),
        sanctioned_country_national: v('pf-aa-sanctioned'),
      },
      eeo_voluntary: {
        gender: v('pf-eeo-gender'), race_ethnicity: v('pf-eeo-race'), race_ethnicity_fallback: v('pf-eeo-racefb'),
        hispanic_latino: v('pf-eeo-hispanic'), veteran_status: v('pf-eeo-veteran'), disability_status: v('pf-eeo-disability'),
        sexual_orientation: v('pf-eeo-orientation'), transgender: v('pf-eeo-transgender'), pronouns: v('pf-eeo-pronouns'),
      },
      languages: { fluent: window._hbProf.langFluent, none: window._hbProf.langNone },
      additional_context: raw('pf-freetext'),
      custom_answers: [...document.querySelectorAll('#pf-customqa .pf-qa-row')].map(r => ({
        question: (r.querySelector('.pf-qa-q') || {}).value || '',
        answer: (r.querySelector('.pf-qa-a') || {}).value || '',
      })).filter(qa => (qa.question || '').trim() || (qa.answer || '').trim()),
    };
    try {
      const res = await fetch('/api/profile/update', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || 'save failed');
      showToast('Profile saved', 'success');
    } catch (e) { showToast('Save failed: ' + e.message, 'error'); }
  }

  /* ── CV editor ────────────────────────────────────────────────────── */
  async function hbSetCV(p) {
    let d; try { d = await (await fetch('/api/cv')).json(); } catch { d = null; }
    if (!d || !d.ok) { p.innerHTML = '<div class="hb-empty">Could not load cv.md.</div>'; return; }
    p.innerHTML =
      '<div class="hb-set-card"><h3 class="hb-set-h">CV / Résumé — cv.md</h3>' +
      '<p class="hb-set-sub">The canonical markdown every tailored CV is built from. ' + (d.exists ? ('Currently ' + d.bytes + ' bytes.') : 'Not created yet.') + ' A timestamped backup is kept on every save. Saving the markdown does not re-render PDFs — regenerate from onboarding or the CLI when ready.</p>' +
      '<div class="hb-field wide" style="max-width:100%"><textarea class="hb-textarea code" id="cv-edit">' + esc(d.content || '') + '</textarea></div>' +
      '<div class="hb-set-actions"><button class="hb-btn hb-btn-respond" onclick="hbSetCVSave()">Save cv.md</button></div>' +
      '</div>';
  }
  async function hbSetCVSave() {
    const content = (document.getElementById('cv-edit') && document.getElementById('cv-edit').value) || '';
    try {
      const res = await fetch('/api/cv', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content }) });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || 'save failed');
      showToast('Saved cv.md (' + data.bytes + ' bytes)', 'success');
    } catch (e) { showToast('Save failed: ' + e.message, 'error'); }
  }

  /* ── Gmail ────────────────────────────────────────────────────────── */
  async function hbSetGmail(p) {
    let s; try { s = await (await fetch('/api/gmail/status')).json(); } catch { s = null; }
    if (!s) { p.innerHTML = '<div class="hb-empty">Could not load Gmail status.</div>'; return; }
    let body;
    if (!s.configured) {
      body = '<p class="hb-set-sub">Gmail OAuth credentials are not configured. Add ' + (s.missingEnv || []).map(e => '<code>' + esc(e) + '</code>').join(' and ') + ' to your <code>.env</code>, then restart. A connect-from-the-UI flow lands in a later step (A3).</p>';
    } else if (!s.hasTokens || s.refreshFailed) {
      body = '<p class="hb-set-sub">' + (s.refreshFailed ? 'Saved tokens expired (' + esc(s.refreshError || 'reauth needed') + '). ' : 'Credentials set, not yet authorized. ') + 'Authorize read-only access to auto-sort interview, rejection, and response emails.</p>' +
        '<a class="hb-btn hb-btn-respond" href="/auth/gmail">🔗 Connect Gmail</a>';
    } else {
      body = '<p class="hb-set-sub"><span class="hb-badge ok">connected</span> &nbsp; Read-only inbox sync is active.</p>' +
        '<div class="hb-statgrid" style="max-width:380px;margin-bottom:12px">' +
        '<span class="k">Polling</span><span class="v">' + (s.polling ? 'on' : 'off') + (s.fastPolling ? ' (fast)' : '') + '</span>' +
        '<span class="k">Last scan</span><span class="v">' + (s.lastScannedAt ? hbDT(s.lastScannedAt) : '—') + '</span>' +
        '<span class="k">Cached signals</span><span class="v">' + (s.cachedSignalCount != null ? s.cachedSignalCount : '—') + '</span>' +
        '<span class="k">Active signals</span><span class="v">' + (s.activeSignalCount != null ? s.activeSignalCount : '—') + '</span>' +
        '</div>' +
        '<div class="hb-set-actions"><a class="hb-btn" href="/auth/gmail">↻ Re-authorize</a>' +
        '<button class="hb-btn hb-btn-ghost" onclick="hbSetGmailDisconnect()">Disconnect</button></div>';
    }
    p.innerHTML = '<div class="hb-set-card"><h3 class="hb-set-h">Gmail integration</h3>' + body + '</div>';
  }
  async function hbSetGmailDisconnect() {
    if (!confirm('Disconnect Gmail? This removes the saved tokens.')) return;
    try {
      const res = await fetch('/api/gmail/disconnect', { method: 'POST', headers: { 'Content-Type': 'application/json' } });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || 'disconnect failed');
      showToast('Gmail disconnected', 'info');
      hbSetRenderSection();
    } catch (e) { showToast('Disconnect failed: ' + e.message, 'error'); }
  }

  /* ── Scan & Portals ───────────────────────────────────────────────── */
  async function hbSetPortals(p) {
    let d; try { d = await (await fetch('/api/portals')).json(); } catch { d = null; }
    if (!d || !d.ok) { p.innerHTML = '<div class="hb-empty">Could not load portals.yml.</div>'; return; }
    if (!d.exists) { p.innerHTML = '<div class="hb-set-card"><h3 class="hb-set-h">No portals.yml yet</h3><p class="hb-set-sub">Copy templates/portals.example.yml to portals.yml first (or ask the agent in chat).</p></div>'; return; }
    const termCard = (group, kind, label) => {
      const arr = (d[group] && d[group][kind]) || [];
      return '<div class="hb-field wide"><label class="hb-label">' + label + '</label>' +
        '<div class="hb-set-rolelist">' + (arr.length
          ? arr.map(t => '<span class="hb-rolechip">' + esc(t) + '<button title="remove" data-term="' + esc(t) + '" onclick="hbPortRemoveTerm(\\'' + group + '\\',\\'' + kind + '\\',this)">×</button></span>').join('')
          : '<span class="hb-help">none</span>') + '</div>' +
        '<div class="hb-keyrow"><div class="hb-field" style="margin-bottom:0"><input class="hb-input" placeholder="Add term…"></div>' +
        '<button class="hb-btn" onclick="hbPortAddTerm(\\'' + group + '\\',\\'' + kind + '\\',this)">＋ Add</button></div></div>';
    };
    const toggleRow = (list, item, sub) =>
      '<div class="hb-row" data-name="' + esc(item.name) + '" style="justify-content:space-between">' +
      '<div><span class="hb-co">' + esc(item.name) + '</span>' + (sub ? ' <span class="hb-num">' + esc(sub) + '</span>' : '') + '</div>' +
      '<button class="hb-btn ' + (item.enabled ? 'hb-btn-respond' : 'hb-btn-ghost') + '" data-on="' + (item.enabled ? '1' : '0') + '" onclick="hbPortToggle(\\'' + list + '\\',this)">' + (item.enabled ? 'enabled' : 'disabled') + '</button></div>';
    const queries = (d.search_queries || []).map(q => toggleRow('search_queries', q, q.query)).join('') || '<div class="hb-empty">none</div>';
    const companies = (d.tracked_companies || []).map(c => toggleRow('tracked_companies', c, c.api_provider || '')).join('') || '<div class="hb-empty">none</div>';
    p.innerHTML =
      '<div class="hb-set-card"><h3 class="hb-set-h">Title filter</h3>' +
        '<p class="hb-set-sub">Keywords the scanner matches role titles against. Your section comments in portals.yml are preserved.</p>' +
        termCard('title_filter', 'positive', 'Positive (match these)') +
        termCard('title_filter', 'negative', 'Negative (reject these)') +
        termCard('title_filter', 'seniority_boost', 'Seniority boost') +
      '</div>' +
      '<div class="hb-set-card"><h3 class="hb-set-h">Location filter</h3>' +
        termCard('location_filter', 'positive', 'Positive') +
        termCard('location_filter', 'negative', 'Negative') +
      '</div>' +
      '<div class="hb-set-card"><h3 class="hb-set-h">Search queries <span class="hb-num">(' + (d.search_queries || []).length + ')</span></h3>' +
        '<p class="hb-set-sub">Toggle a stream on/off, or add one.</p>' + queries +
        '<div class="hb-keyrow" style="margin-top:10px"><div class="hb-field" style="margin-bottom:0"><input class="hb-input" id="port-q-name" placeholder="Query name"></div>' +
        '<div class="hb-field" style="margin-bottom:0;flex:2"><input class="hb-input" id="port-q-query" placeholder="Query text, e.g. site:greenhouse.io Project Manager Canada"></div>' +
        '<button class="hb-btn" onclick="hbPortAddQuery()">＋ Add query</button></div>' +
      '</div>' +
      '<div class="hb-set-card"><h3 class="hb-set-h">Tracked companies <span class="hb-num">(' + (d.tracked_companies || []).length + ')</span></h3>' +
        '<p class="hb-set-sub">Toggle a company on/off, or add one. Greenhouse / Ashby / Lever / Workday providers scan for zero tokens.</p>' + companies +
        '<div style="margin-top:10px">' +
        '<div class="hb-keyrow"><div class="hb-field" style="margin-bottom:0"><input class="hb-input" id="port-c-name" placeholder="Company"></div>' +
        '<div class="hb-field" style="margin-bottom:0;flex:2"><input class="hb-input" id="port-c-url" placeholder="Careers URL"></div></div>' +
        '<div class="hb-keyrow"><div class="hb-field" style="margin-bottom:0"><input class="hb-input" id="port-c-provider" placeholder="api_provider (greenhouse / ashby / lever / workday)"></div>' +
        '<div class="hb-field" style="margin-bottom:0;flex:2"><input class="hb-input" id="port-c-notes" placeholder="notes (optional)"></div>' +
        '<button class="hb-btn" onclick="hbPortAddCompany()">＋ Add company</button></div></div>' +
      '</div>';
  }
  async function hbPortPost(body, okMsg) {
    try {
      const res = await fetch('/api/portals', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || 'update failed');
      if (okMsg) showToast(okMsg, 'success');
      hbSetRenderSection();
    } catch (e) { showToast('Portals update failed: ' + e.message, 'error'); }
  }
  function hbPortToggle(list, btn) {
    const name = btn.closest('[data-name]').dataset.name;
    hbPortPost({ action: 'toggle', list, name, enabled: btn.getAttribute('data-on') !== '1' });
  }
  function hbPortAddTerm(group, kind, btn) {
    const inp = btn.closest('.hb-keyrow').querySelector('input');
    const v = (inp.value || '').trim(); if (!v) return;
    hbPortPost({ action: 'add-term', group, kind, value: v });
  }
  function hbPortRemoveTerm(group, kind, btn) {
    hbPortPost({ action: 'remove-term', group, kind, value: btn.dataset.term });
  }
  function hbPortAddQuery() {
    const name = (document.getElementById('port-q-name').value || '').trim();
    const query = (document.getElementById('port-q-query').value || '').trim();
    if (!name || !query) { showToast('Query name + text required', 'error'); return; }
    hbPortPost({ action: 'add-query', name, query }, 'Query added');
  }
  function hbPortAddCompany() {
    const name = (document.getElementById('port-c-name').value || '').trim();
    if (!name) { showToast('Company name required', 'error'); return; }
    hbPortPost({ action: 'add-company', name,
      careers_url: (document.getElementById('port-c-url').value || '').trim(),
      api_provider: (document.getElementById('port-c-provider').value || '').trim(),
      notes: (document.getElementById('port-c-notes').value || '').trim() }, 'Company added');
  }

  /* ── Diagnostics ──────────────────────────────────────────────────── */
  function hbSetDiag(p) {
    p.innerHTML =
      '<div class="hb-set-card"><h3 class="hb-set-h">Diagnostics</h3>' +
      '<p class="hb-set-sub">Checks your setup, pings your API key to confirm it actually answers, and finds gaps in your profile that would make the autofiller guess.</p>' +
      '<div class="hb-set-actions"><button class="hb-btn hb-btn-respond" onclick="hbRunDiag()">▶ Run diagnostics</button>' +
      '<a class="hb-btn" href="/api/diagnostics/export" download>⬇ Export for support</a></div>' +
      '<div id="hb-diag-out" style="margin-top:14px"></div></div>';
  }
  async function hbRunDiag() {
    const out = document.getElementById('hb-diag-out'); if (!out) return;
    out.innerHTML = '<span class="spinner"></span> Running — probing your API key, this can take a few seconds…';
    let d; try { d = await (await fetch('/api/diagnostics')).json(); } catch { d = null; }
    if (!d || !d.ok) { out.innerHTML = '<div class="hb-empty">Diagnostics failed to run.</div>'; return; }
    const ic = (ok, warn) => ok ? '<span style="color:var(--hb-green)">✓</span>' : warn ? '<span style="color:var(--hb-orange)">⚠</span>' : '<span style="color:var(--hb-red)">✗</span>';
    const apiRows = d.api.map(a =>
      '<div class="hb-line"><span class="hb-co">' + ic(a.status === 'ok', a.status === 'unset' || a.status === 'ratelimited') + ' ' + esc(a.label) + '</span>' +
      '<span class="hb-num">' + esc(a.message || a.status) + '</span></div>').join('');
    const c = d.profile.completeness;
    const gapRows = d.profile.gaps.length
      ? d.profile.gaps.map(g => {
          const hi = g.severity === 'high';
          return '<div class="hb-review-card"><div><span class="hb-badge ' + (hi ? 'none' : 'env') + '"' + (hi ? ' style="color:var(--hb-red);border-color:var(--hb-red)"' : '') + '>' + esc(g.severity) + '</span> <strong>' + esc(g.label) + '</strong></div>' +
            '<div class="hb-review-snip">' + esc(g.why) + ' <span class="hb-link hb-clickable" onclick="hbSetGo(\\'profile\\')">→ ' + esc(g.fix) + '</span></div></div>';
        }).join('')
      : '<div class="hb-line"><span style="color:var(--hb-green)">✓ Every common application answer is filled.</span></div>';
    const optNote = d.profile.optional.length
      ? '<div class="hb-help" style="margin-top:6px">' + d.profile.optional.length + ' optional self-ID field(s) unset — fine to leave; "decline" is always valid.</div>' : '';
    const setupRows = d.setup.map(s =>
      '<div class="hb-line"><span class="hb-co">' + ic(s.status === 'pass', s.status === 'warn') + ' ' + esc(s.label) + '</span>' +
      (s.status !== 'pass' && s.fix ? '<span class="hb-num">' + esc(s.fix) + '</span>' : '') + '</div>').join('');
    out.innerHTML =
      '<div class="hb-section-h">Your API key</div>' + apiRows +
      '<div class="hb-section-h" style="margin-top:14px">Profile completeness — ' + c.filled + '/' + c.total + ' (' + c.pct + '%)</div>' +
      '<div style="background:var(--hb-card2);border-radius:6px;overflow:hidden;margin-bottom:10px"><div class="hb-bar" style="width:' + c.pct + '%"></div></div>' +
      gapRows + optNote +
      '<div class="hb-section-h" style="margin-top:14px">Setup</div>' + setupRows;
  }

  // Boot
  refresh().then(scheduleRefresh);
  checkSetupStatus();
  refreshGmail();
  refreshBrain();
  renderVerificationCodes();
  checkAutopilotStatus();
  checkPipelineStatus();
  renderManualQueue();
  window.addEventListener('hashchange', hbRoute);
  hbRoute();
  setInterval(refreshGmail, 5 * 60 * 1000);
  setInterval(refreshBrain, 60 * 1000);
  setInterval(renderVerificationCodes, 15 * 1000);
  setInterval(checkPipelineStatus, 30 * 1000);
  setInterval(renderManualQueue, 60 * 1000);
</script>

<!-- ── Footer credit ───────────────────────────────────────────────
     The two-author product: Tony Walteur + Ramy Sherif. Lives outside
     the main grid so it doesn't compete with the data table; each
     name opens its LinkedIn in a new tab. ──────────────────────── -->
<footer class="built-by" role="contentinfo">
  <span class="built-by-pill">
    <span class="built-by-dot" aria-hidden="true"></span>
    Built by
    <a href="https://www.linkedin.com/in/tonywalteur/" target="_blank" rel="noopener noreferrer"
       title="Tony Walteur — open LinkedIn profile in new tab"
       style="font-weight:600;color:var(--text);text-decoration:none">Tony Walteur&nbsp;↗</a>
    <span style="opacity:.5">·</span>
    <a href="https://www.linkedin.com/in/ramy-sherif/" target="_blank" rel="noopener noreferrer"
       title="Ramy Sherif — open LinkedIn profile in new tab"
       style="font-weight:600;color:var(--text);text-decoration:none">Ramy Sherif&nbsp;↗</a>
  </span>
</footer>

</body>
</html>`;

// ── Route handler ─────────────────────────────────────────────────────────────

// ── Security middleware ──────────────────────────────────────────────────────
// Applied via setHeader at the top of every request, so any subsequent
// res.writeHead(status, extraHeaders) call automatically inherits these.

const CSP_DIRECTIVES = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",   // dashboard uses inline <script> blocks
  // Style: own + inline + Google Fonts CSS (Fraunces, DM Sans, JetBrains Mono)
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "style-src-elem 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "img-src 'self' data: https:",
  // Font files are served from fonts.gstatic.com after the CSS resolves
  "font-src 'self' data: https://fonts.gstatic.com",
  "connect-src 'self'",                  // Gmail API runs server-side, not browser-side
  "frame-ancestors 'none'",              // clickjacking protection
  "base-uri 'self'",
  "form-action 'self'",
].join('; ');

function applySecurityHeaders(req, res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), interest-cohort=()');
  res.setHeader('Content-Security-Policy', CSP_DIRECTIVES);
  // HSTS — only when terminating TLS (or behind a TLS-terminating proxy
  // signaling via X-Forwarded-Proto). Never on plain http://localhost
  // because Chrome would refuse to downgrade to http on later visits.
  const proto = req.headers['x-forwarded-proto'];
  if (proto === 'https' || req.socket.encrypted) {
    res.setHeader('Strict-Transport-Security', 'max-age=63072000; includeSubDomains');
  }
}

// Allowed Origin values for state-changing POST requests. Empty Origin
// (same-origin fetch) is also permitted. Configurable via env for users who
// front the dashboard with a reverse proxy. ALLOWED_ORIGIN accepts a
// comma-separated list so users with multiple front-end hosts (preview +
// prod) don't have to fork the env var.
const ALLOWED_ORIGINS = new Set([
  `http://localhost:${PORT}`,
  `http://127.0.0.1:${PORT}`,
  ...(process.env.ALLOWED_ORIGIN
    ? process.env.ALLOWED_ORIGIN.split(',').map(s => s.trim()).filter(Boolean)
    : []),
]);

function isOriginAllowed(req) {
  const origin = req.headers.origin;
  if (!origin) return true; // same-origin fetch / curl / direct request
  return ALLOWED_ORIGINS.has(origin);
}

// Generic error responder — never leak err.message to the client.
function sendJsonError(res, status, publicMessage, err) {
  // Increment the route-error counter so /api/health surfaces the rate.
  // ERROR_COUNTERS is initialized later (module load order) but the guard
  // keeps this safe during early boot when no requests have hit yet.
  if (typeof ERROR_COUNTERS !== 'undefined') {
    ERROR_COUNTERS.routeError += 1;
  }
  if (err) {
    console.error(`[api ${status}] ${publicMessage}:`, err.message);
    // Persist 5xx errors to the structured log — these are the ones worth
    // post-mortem'ing. 4xx are user errors and would just be noise.
    if (status >= 500 && typeof ERROR_LOG !== 'undefined') {
      ERROR_LOG.log({
        kind:    'route-error',
        message: publicMessage,
        stack:   err.stack || null,
        ctx:     { status },
      });
    }
  }
  if (!res.headersSent) {
    res.writeHead(status, { 'Content-Type': 'application/json' });
  }
  res.end(JSON.stringify({ ok: false, error: publicMessage }));
}

// Path-traversal defense: bound to REPORTS_DIR. Logic in lib/path-safety.mjs
// so it can be unit-tested without booting the server.
const resolveSafeReportPath = makeSafeResolver(REPORTS_DIR);

// Onboard wizard helpers (validateOnboardPayload, serializeProfileYaml,
// extractProfileFromResume) live in ./lib/onboard.mjs so they're testable
// without booting the HTTP server.

// ── Non-loopback auth gate ──────────────────────────────────────────────
// When HOST is anything other than 127.0.0.1 or ::1 (e.g. Docker default
// 0.0.0.0, k8s, behind reverse proxy), the dashboard MUST present an
// AUTH_TOKEN to access any route. This prevents accidental public
// exposure when the Dockerfile sets HOST=0.0.0.0. /api/health stays
// unauthenticated so monitors can reach it.
const NON_LOOPBACK = HOST !== '127.0.0.1' && HOST !== 'localhost' && HOST !== '::1';
const AUTH_TOKEN   = process.env.AUTH_TOKEN || '';

if (NON_LOOPBACK && !AUTH_TOKEN) {
  console.error(
    '[security] Refusing to start: HOST=' + HOST + ' is non-loopback but no\n' +
    '            AUTH_TOKEN env var was provided. Set AUTH_TOKEN to a long\n' +
    '            random string (e.g. `openssl rand -hex 32`) and restart, or\n' +
    '            front this server with a reverse-proxy that handles auth.'
  );
  process.exit(2);
}

function isAuthorized(req) {
  if (!NON_LOOPBACK) return true;                       // localhost: open
  const provided = req.headers['authorization'] || '';
  // Accept either "Bearer <token>" or a ?token= query param (for browsers).
  if (provided === `Bearer ${AUTH_TOKEN}`) return true;
  const url = new URL(req.url, `http://${HOST}:${PORT}`);
  if (url.searchParams.get('token') === AUTH_TOKEN) return true;
  return false;
}

// ── Token-bucket rate limiter ───────────────────────────────────────────
// Per-IP bucket: 60 GET req/min, 10 mutating req/min. In-memory only, so
// it resets on restart — fine for single-instance deployments. Buckets
// expire after 5 min idle to bound memory.
const RATE_BUCKETS = new Map();
const RATE_GET_PER_MIN  = Number(process.env.RATE_GET_PER_MIN  || 60);
// 60/min: a single user working the dashboard (dismiss sprees, batch status
// updates) legitimately fires bursts of mutating requests; 10/min tripped 429s
// in normal use. Still bounded enough to blunt abuse on exposed deployments.
const RATE_POST_PER_MIN = Number(process.env.RATE_POST_PER_MIN || 60);
const RATE_BUCKET_TTL_MS = 5 * 60_000;

// Janitor: sweep stale rate-limit buckets every 60 s. Without this, a
// stream of unique source IPs (NAT churn, scanners, attackers rotating
// addresses) grows the Map unbounded — which is itself a memory DoS
// vector once the dashboard is exposed beyond loopback.
const RATE_JANITOR = setInterval(() => {
  const cutoff = Date.now() - RATE_BUCKET_TTL_MS;
  for (const [ip, bucket] of RATE_BUCKETS) {
    if (bucket.last < cutoff) RATE_BUCKETS.delete(ip);
  }
}, 60_000);
// Don't keep the process alive just to run the janitor.
RATE_JANITOR.unref?.();

function checkRateLimit(req) {
  const ip = req.socket.remoteAddress || 'unknown';
  const now = Date.now();
  let bucket = RATE_BUCKETS.get(ip);
  if (!bucket || (now - bucket.last) > RATE_BUCKET_TTL_MS) {
    bucket = { tokensGet: RATE_GET_PER_MIN, tokensPost: RATE_POST_PER_MIN, last: now };
    RATE_BUCKETS.set(ip, bucket);
  }
  // Refill: linear interpolation over 60s window.
  const elapsedMs = now - bucket.last;
  bucket.tokensGet  = Math.min(RATE_GET_PER_MIN,  bucket.tokensGet  + (elapsedMs / 60_000) * RATE_GET_PER_MIN);
  bucket.tokensPost = Math.min(RATE_POST_PER_MIN, bucket.tokensPost + (elapsedMs / 60_000) * RATE_POST_PER_MIN);
  bucket.last = now;
  const isPost = req.method !== 'GET' && req.method !== 'HEAD';
  if (isPost) {
    if (bucket.tokensPost < 1) return false;
    bucket.tokensPost -= 1;
  } else {
    if (bucket.tokensGet < 1) return false;
    bucket.tokensGet -= 1;
  }
  return true;
}

// Track unhandledRejection state for /api/health introspection.
let LAST_UNHANDLED_REJECTION = null;

// Structured error log: writes one JSON line per error to data/errors.log
// with size-based rotation. The handler from process.on('unhandledRejection')
// pushes here so we have a durable trail across restarts.
const ERROR_LOG = makeErrorLogger(path.join(DATA_DIR, 'errors.log'));

// Counters surfaced by /api/health so monitors can graph error rates.
const ERROR_COUNTERS = {
  unhandledRejection: 0,
  uncaughtException:  0,
  routeError:         0,
};

// Snapshot → rotate (keep newest 10) → atomic write (temp + rename). Used by
// the Settings editors so a bad save or an app+CLI race never clobbers a user
// file (the PRODUCT-BUILD-PATH safety law). Backups are `<file>.bak.{stamp}`.
async function atomicWriteWithBackup(filePath, content) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  try {
    const existing = await fs.readFile(filePath, 'utf8');
    if (existing && existing.length > 0) {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      await fs.writeFile(`${filePath}.bak.${stamp}`, existing, 'utf8');
      try {
        const dir = path.dirname(filePath);
        const base = path.basename(filePath) + '.bak.';
        const baks = (await fs.readdir(dir)).filter(f => f.startsWith(base)).map(f => path.join(dir, f));
        if (baks.length > 10) {
          const stats = await Promise.all(baks.map(async f => ({ f, m: (await fs.stat(f)).mtimeMs })));
          stats.sort((a, b) => b.m - a.m);
          for (const { f } of stats.slice(10)) await fs.unlink(f).catch(() => {});
        }
      } catch { /* GC best-effort */ }
    }
  } catch { /* no existing file — first write */ }
  const tmp = `${filePath}.tmp`;
  await fs.writeFile(tmp, content, 'utf8');
  await fs.rename(tmp, filePath);
}

async function handleRequest(req, res) {
  applySecurityHeaders(req, res);
  // Auth gate: only allow /api/health unauthenticated when bound to a
  // non-loopback address. Everything else needs the token.
  const urlForAuth = new URL(req.url, `http://${HOST}:${PORT}`);
  if (NON_LOOPBACK && urlForAuth.pathname !== '/api/health' && !isAuthorized(req)) {
    res.writeHead(401, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'WWW-Authenticate': 'Bearer realm="Hireloom"' });
    res.end(JSON.stringify({ ok: false, error: 'authentication required' }));
    return;
  }
  // Rate limit
  if (!checkRateLimit(req)) {
    res.writeHead(429, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Retry-After': '60' });
    res.end(JSON.stringify({ ok: false, error: 'rate limit exceeded' }));
    return;
  }
  const urlObj = new URL(req.url, `http://localhost:${PORT}`);
  const pathname = urlObj.pathname;

  // Reject state-changing requests from disallowed origins (CSRF defense).
  // Methods that mutate state must come from a trusted Origin or be
  // same-origin (no Origin header).
  if (req.method !== 'GET' && req.method !== 'HEAD' && !isOriginAllowed(req)) {
    return sendJsonError(res, 403, 'origin not allowed');
  }

  // ── API: Data ──
  if (pathname === '/api/data') {
    try {
      const data = await loadData();
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(data));
    } catch (err) {
      sendJsonError(res, 500, 'failed to load data', err);
    }
    return;
  }

  // ── API: Get job URL from a row's report (for one-click Open) ──
  if (pathname === '/api/job-url') {
    const num = urlObj.searchParams.get('num') || '';
    if (!/^\d{1,5}$/.test(num)) {
      return sendJsonError(res, 400, 'num required (digits only)');
    }
    try {
      let url = null;
      const files = await fs.readdir(REPORTS_DIR).catch(() => []);
      const candidate = files.find(f => f.startsWith(String(num).padStart(3, '0') + '-') || f.startsWith(num + '-'));
      if (candidate) {
        const safePath = resolveSafeReportPath(candidate);
        if (safePath) {
          const text = await fs.readFile(safePath, 'utf8');
          const m = text.match(/\*\*URL[^:*]*:\*\*\s*(https?:\/\/[^\s|]+)/);
          url = m ? m[1].trim() : null;
        }
      }
      // Pool/Indeed-lane rows have no report — resolve through the role index
      // ("No URL found in report for #120" was every pool row's Open story).
      if (!url) {
        const index = await getRoleIndex();
        const role = index.byKey ? index.byKey['t' + num] : null;
        if (role && role.url) url = role.url;
      }
      if (!url) return sendJsonError(res, 404, 'no posting URL on file');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, url }));
    } catch (err) {
      sendJsonError(res, 500, 'failed to read report', err);
    }
    return;
  }

  // ── API: Email groups (Inbox / Needs Review / Radar payload) ──
  if (pathname === '/api/groups') {
    try {
      const index = await getRoleIndex();
      const hist = loadHistory(HISTORY_FILE);
      const touches = await readTouchesByNum();
      const sentIdx = buildSentIndex(gmailCache.sentIndex || []);
      const groups = groupSignals({ signals: gmailCache.signals || [], sentIndex: sentIdx, touchesByNum: touches });
      for (const g of groups) {
        const poolKey = g.emails.map(e => e.poolKey).find(Boolean);
        const liveRole = (g.num != null && index.byKey) ? index.byKey['t' + g.num]
          : (poolKey && index.byKey) ? index.byKey[poolKey] : null;
        if (liveRole) {
          g.status = liveRole.status;
          g.roleKey = liveRole.key;
          if (!g.roles.length && liveRole.role) g.roles = [liveRole.role];
          if (g.num != null) {
            const ts = latestStatusDate(hist, g.num, liveRole.status);
            g.statusDate = ts ? String(ts).slice(0, 10) : null;
          }
        } else if (poolKey) { g.roleKey = poolKey; }
      }
      const inbox = groupsForInbox(groups);
      const review = groupsForReview(groups);
      const radar = await runAnalyzer('engine/tracker/followup-cadence.mjs', 60_000);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        connected: !!(gmailTokens && gmailTokens.refresh_token),
        scannedAt: gmailCache.scanned_at || null,
        inbox, review,
        radar: radar && radar.entries
          // Actionable rows always; 'waiting' rows only for LIVE
          // conversations (responded/interview) so their nudge countdown is
          // visible — plain Applied stays out (no-cadence policy, PR #16).
          ? { metadata: radar.metadata || {}, entries: radar.entries.filter(e =>
              (e.urgency && e.urgency !== 'waiting') ||
              (e.urgency === 'waiting' && ['responded', 'interview'].includes(e.status))
            ).slice(0, 60) }
          : { metadata: {}, entries: [] },
      }));
    } catch (err) { sendJsonError(res, 500, 'groups failed', err); }
    return;
  }

  // ── API: Classify a reviewed email group (the 4-button desk) ──
  // interview-scheduled → Interview (+interview_at) · follow-up → Responded ·
  // rejection → Rejected · confirmation → filed, status untouched.
  // Pool-only / unmatched groups get their tracker row created here — the
  // USER's click is what mints rows, never the scanner.
  if (pathname === '/api/classify' && req.method === 'POST') {
    try {
      const body = await readJsonBody(req);
      const { action, ids, poolKey, company, role, interviewAt } = body;
      const ACTIONS = { 'interview-scheduled': 'Interview', 'follow-up': 'Responded', 'rejection': 'Rejected', 'confirmation': null };
      if (!(action in ACTIONS)) return sendJsonError(res, 400, 'invalid action');
      if (!Array.isArray(ids) || !ids.length || ids.length > 100) return sendJsonError(res, 400, 'ids required');
      let num = body.num != null && /^\d{1,5}$/.test(String(body.num)) ? String(body.num) : null;
      if (!num) num = await createTrackerRowFor({ poolKey, company, role });
      const index = await getRoleIndex();
      const liveRole = index.byKey ? index.byKey['t' + num] : null;
      const current = liveRole ? String(liveRole.status || '').toLowerCase() : '';
      const target = ACTIONS[action];
      if (target) {
        // follow-up never downgrades a live conversation; the others are the
        // user's explicit call on what the email WAS.
        const write = action === 'follow-up'
          ? ['applied', 'evaluated', 'submitted'].includes(current)
          : current !== target.toLowerCase();
        if (write) await updateApplicationStatus(num, target, 'classify');
      }
      if (action === 'interview-scheduled' && interviewAt && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(String(interviewAt))) {
        try {
          setInterviewDate(HISTORY_FILE, {
            ts: new Date().toISOString().slice(0, 16), num,
            company: (liveRole && liveRole.company) || company || '',
            role: (liveRole && liveRole.role) || role || '',
            neu: String(interviewAt).slice(0, 16), source: 'classify',
          });
        } catch { /* best-effort */ }
      }
      let marked = 0;
      for (const s of (gmailCache.signals || [])) {
        if (!ids.includes(s.id)) continue;
        s.classified = action; s.dismissed = true;
        if (!s.num) s.num = num;
        marked++;
      }
      await saveGmailCache();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, num, marked }));
    } catch (err) { sendJsonError(res, 400, 'classify failed', err); }
    return;
  }

  // ── API: Dismiss inbox signals (unlimited — only unhandled mail shows) ──
  if (pathname === '/api/inbox/dismiss' && req.method === 'POST') {
    try {
      const { ids } = await readJsonBody(req);
      if (!Array.isArray(ids) || !ids.length || ids.length > 200) return sendJsonError(res, 400, 'ids required');
      let n = 0;
      for (const s of (gmailCache.signals || [])) {
        if (ids.includes(s.id) && !s.dismissed) { s.dismissed = true; n++; }
      }
      await saveGmailCache();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, dismissed: n }));
    } catch (err) { sendJsonError(res, 400, 'dismiss failed', err); }
    return;
  }

  // ── API: Follow-up radar touch — "Responded" / "Acknowledge" ──
  // Logs a touch to data/follow-ups.md (resets the cadence clock so the row leaves
  // the radar and re-surfaces in 7 days if still silent) AND dismisses any pending
  // Gmail next-step signal for the role (the radar honors gmail flags over cadence,
  // so the clock reset alone wouldn't clear a flagged row). 'acknowledged' = no
  // reply needed but keep tracking; 'responded' = the user replied.
  if (pathname === '/api/followup/touch' && req.method === 'POST') {
    try {
      const { num, kind } = await readJsonBody(req);
      if (!num || !/^\d{1,5}$/.test(String(num))) return sendJsonError(res, 400, 'valid num required');
      const k = kind === 'responded' ? 'responded' : 'acknowledged';
      await logRadarTouch(String(num), k);
      let cleared = 0;
      for (const s of (gmailCache.signals || [])) {
        if (!s.dismissed && String(s.num) === String(num) && ['interview', 'unknown'].includes(s.signal)) { s.dismissed = true; cleared++; }
      }
      if (cleared) await saveGmailCache();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, kind: k, clearedSignals: cleared }));
    } catch (err) { sendJsonError(res, 400, 'touch failed', err); }
    return;
  }

  // ── API: Apply queue (pool) — full ranked list, head for the overview ──
  if (pathname === '/api/queue') {
    try {
      let pool = null;
      try { pool = JSON.parse(await fs.readFile(POOL_FILE, 'utf8')); } catch {}
      const rows = (pool && pool.rows) || [];
      const shape = (r) => ({
        // Key by rank to match buildRoleIndex (n is not unique in the pool — see
        // role-index.mjs) so apply-queue rows click through to the right role.
        key: 'p' + (r.rank ?? r.n), rank: r.rank, n: r.n, company: r.company, title: (r.title || '').trim(),
        ats: r.ats, loc: r.loc, tier: r.tier,
        url: r.ats === 'indeed' ? (r.indeed || r.url) : r.url,
        // 'Discarded'/'discarded' case drift exists in the wild — normalize.
        status: (r.status || '').toLowerCase() || 'pending',
        appliedOn: (r.appliedAt || '').slice(0, 10) || r.appliedDate || null,
      });
      const pending = rows.filter(r => !r.status && !r.applied && !r.skipped);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        nextRank: pool ? pool.nextRank ?? null : null,
        total: rows.length,
        pendingCount: pending.length,
        head: pending.slice(0, 25).map(shape),
        // The WHOLE ranked queue, rank order — the tab paginates through it.
        rows: rows.map(shape),
      }));
    } catch (err) { sendJsonError(res, 500, 'queue failed', err); }
    return;
  }

  // ── API: Scan feed ──
  if (pathname === '/api/scanfeed') {
    try {
      let lines = [];
      try { lines = (await fs.readFile(path.join(DATA_DIR, 'scan-history.tsv'), 'utf8')).trim().split('\n'); } catch {}
      if (lines.length < 2) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ total: 0, lastSeen: null, recent: [] }));
        return;
      }
      const header = lines[0].split('\t');
      const rows = lines.slice(1).map(l => {
        const c = l.split('\t');
        return Object.fromEntries(header.map((h, i) => [h, c[i] ?? '']));
      });
      rows.sort((a, b) => (b.first_seen || '').localeCompare(a.first_seen || ''));
      // Join each discovery to the role index so the feed shows where it
      // WENT (status) and rows click through to the role page.
      const index = await getRoleIndex();
      for (const r of rows) {
        const hit = (index.roles || []).find(x =>
          companiesMatch(x.company, r.company) && titlesSimilar(x.role, r.title));
        r.roleKey = hit ? hit.key : null;
        r.roleStatus = hit ? hit.status : null;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ total: rows.length, lastSeen: rows[0]?.first_seen ?? null, recent: rows }));
    } catch (err) { sendJsonError(res, 500, 'scanfeed failed', err); }
    return;
  }

  // ── API: Patterns (analyzer, cached 5 min) ──
  if (pathname === '/api/patterns') {
    try {
      const data = await runAnalyzer('engine/tracker/analyze-patterns.mjs', 5 * 60_000);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data || { error: 'analyzer unavailable' }));
    } catch (err) { sendJsonError(res, 500, 'patterns failed', err); }
    return;
  }

  // ── API: Interviews (rows + dates + prep coverage) ──
  if (pathname === '/api/interviews') {
    try {
      const index = await getRoleIndex();
      const hist = loadHistory(HISTORY_FILE);
      let prepFiles = [];
      try { prepFiles = (await fs.readdir(path.join(ROOT, 'interview-prep'))).filter(f => !f.startsWith('.') && !f.startsWith('_')); } catch {}
      const rows = (index.roles || [])
        .filter(r => r.num != null && String(r.status).toLowerCase() === 'interview')
        .map(r => {
          const slug = String(r.company).toLowerCase().replace(/[^a-z0-9]+/g, '-');
          const prep = prepFiles.filter(f => f.toLowerCase().includes(slug.split('-')[0]));
          return {
            key: 't' + r.num, num: r.num, company: r.company, role: r.role,
            date: r.date, notes: r.notes || '',
            interviewAt: interviewDateFor(hist, r.num)
              || extractInterviewDateFromText(r.notes || '', { referenceDate: new Date().toISOString().slice(0, 10) }),
            prepFiles: prep.slice(0, 6),
          };
        })
        .sort((a, b) => String(a.interviewAt || '9999').localeCompare(String(b.interviewAt || '9999')));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ count: rows.length, rows }));
    } catch (err) { sendJsonError(res, 500, 'interviews failed', err); }
    return;
  }

  // ── API: All-in-one role page payload ──
  if (pathname === '/api/role') {
    try {
      const key = urlObj.searchParams.get('key') || '';
      if (!ROLE_KEY_RE.test(key)) return sendJsonError(res, 400, 'invalid key');
      const index = await getRoleIndex();
      const role = index.byKey ? index.byKey[key] : null;
      if (!role) return sendJsonError(res, 404, 'role not found');
      const num = role.num != null ? String(role.num) : null;
      const hist = loadHistory(HISTORY_FILE);

      // Report intelligence (rank rationale, legitimacy, posting URL) + comp.
      let report = null, comp = null, postingUrl = role.url || null;
      if (role.reportLink) {
        try {
          const safe = resolveSafeReportPath(role.reportLink);
          if (safe) {
            const text = await fs.readFile(safe, 'utf8');
            report = parseReportRationale(text);
            report.link = role.reportLink;
            const u = text.match(/\*\*URL[^:*]*:\*\*\s*(https?:\/\/[^\s|]+)/);
            if (u && !postingUrl) postingUrl = u[1].trim();
          }
        } catch { /* report optional */ }
        try { comp = await getCompForReport(role.reportLink, role.company); } catch {}
      }

      // Local JD (we saved every JD we applied to — pool lane by rank,
      // Indeed lane by row n). Feeds the JD panel, the real Indeed posting
      // link, and a comp read when the report has none.
      let jd = null;
      try { jd = await readJdForRole(role); } catch { /* JD optional */ }
      if (jd && jd.url && (!postingUrl || /google\.com\/search/.test(postingUrl))) postingUrl = jd.url;
      if ((!comp || !comp.display || comp.display === '—') && jd) {
        try {
          const fromJd = extractCompFromReport(jd.text, role.company);
          if (fromJd && fromJd.display) comp = { ...fromJd, kind: (fromJd.kind === 'unknown' ? '' : fromJd.kind + ', ') + 'from the saved JD' };
          // Indeed's salary field is often junk ("Permanent", "Temporary +1")
          // — only trust it when it actually prices something.
          else if (jd.salary && /[$€£]\s*\d/.test(jd.salary)) comp = { display: jd.salary, kind: 'listed on Indeed' };
        } catch { /* comp stays unset */ }
      }
      // Nothing listed anywhere → suggest his own target, clearly labeled.
      let compSuggested = null;
      if (!comp || !comp.display || comp.display === '—') compSuggested = await profileCompSuggestion();

      // No evaluation report → explain the ranking we DID do (the pool
      // heuristic ran over every queue role) instead of "no eval report".
      const fitInput = {
        title: role.role,
        tier: role.tier ?? (role.pool && role.pool.tier) ?? null,
        archetype: role.archetype || (role.pool && role.pool.archetype) || null,
        ats: role.ats || null,
      };
      const poolRationale = (!report || (!report.rationale && !report.verdict))
        ? explainFit({ ...fitInput, rank: role.rank ?? (role.pool && role.pool.rank) ?? null })
        : null;
      const autoFit = autoFitScore(fitInput);

      // Pending-review roles show NO real status until the user classifies.
      // Known/closed statuses are exempt (same rule as the review desk) —
      // otherwise a Discarded role with stale chatter would show "pending"
      // forever with no card anywhere to resolve it.
      const reviewKeys = pendingReviewKeys();
      const pendingReview = !NO_REVIEW_STATUSES.has(String(role.status || '').toLowerCase()) && (
        reviewKeys.has(role.key) ||
        (num != null && reviewKeys.has('t' + num)) ||
        Boolean(role.pool && reviewKeys.has(role.pool.key)));

      // Auto-apply package (the ready-to-paste salary + why answers).
      let pkg = null;
      if (num) {
        try {
          const raw = await fs.readFile(path.join(ROOT, 'output', 'autoapply', num + '.json'), 'utf8');
          const j = JSON.parse(raw);
          pkg = { salary: j.salary || null, why: j.why || null, cvPath: j.cvPath || null, coverPath: j.coverPath || null };
        } catch { /* most roles have no autoapply package */ }
      }

      // Files on disk — existence-checked so "Show in Finder" never 404s.
      const fileSlots = [];
      const addSlot = async (slot, label, rel) => {
        if (!rel) return;
        const abs = path.isAbsolute(rel) ? rel : path.join(ROOT, rel);
        try { await fs.access(abs); fileSlots.push({ slot, label, rel }); } catch {}
      };
      await addSlot('cv', 'CV used', role.cvPath || (pkg && pkg.cvPath));
      await addSlot('cover', 'Cover letter', role.coverPath || (pkg && pkg.coverPath));
      await addSlot('folder', 'Application folder', role.folder);
      let prepFiles = [];
      try {
        const all = (await fs.readdir(path.join(ROOT, 'interview-prep'))).filter(f => !f.startsWith('.') && !f.startsWith('_'));
        const slug = String(role.company).toLowerCase().replace(/[^a-z0-9]+/g, '-').split('-')[0];
        prepFiles = all.filter(f => slug && f.toLowerCase().includes(slug)).slice(0, 8);
        for (const f of prepFiles) await addSlot('prep:' + f, 'Prep — ' + f, path.join('interview-prep', f));
      } catch {}

      // Emails + touches for this role.
      const emails = (gmailCache.signals || []).filter(s =>
        (num && String(s.num) === num) || (s.poolKey && s.poolKey === role.key) ||
        (role.pool && s.poolKey === role.pool.key)
      ).map(s => ({
        id: s.id, kind: s.signal, subject: s.subject, snippet: s.snippet, from: s.from,
        date: s.date, dismissed: s.dismissed, classified: s.classified || null,
        autoApplied: s.autoApplied || null, userResponded: !!s.userResponded,
      })).sort((a, b) => new Date(b.date || 0) - new Date(a.date || 0));
      let touches = [];
      try {
        const fuContent = await fs.readFile(path.join(DATA_DIR, 'follow-ups.md'), 'utf8');
        touches = parseMarkdownTable(fuContent)
          .filter(r => num && stripMd(r['app_'] || r['app_num'] || '') === num)
          .map(r => ({ date: stripMd(r['date'] || ''), channel: stripMd(r['channel'] || ''), contact: stripMd(r['contact'] || ''), notes: stripMd(r['notes'] || '') }));
      } catch {}

      // Timeline: status changes + interview dates + touches + emails, newest first.
      const timeline = [];
      if (num) for (const h of hist.filter(e => String(e.num) === num)) {
        timeline.push({ at: h.ts, kind: h.field === 'interview_at' ? 'interview-set' : 'status', text: h.field === 'interview_at' ? 'Interview scheduled for ' + h.neu : (h.old ? h.old + ' → ' : '') + h.neu, source: h.source });
      }
      for (const t of touches) timeline.push({ at: t.date, kind: 'touch', text: (t.channel || 'touch') + (t.contact ? ' — ' + t.contact : '') + (t.notes ? ': ' + t.notes.slice(0, 120) : '') });
      for (const e of emails) timeline.push({ at: (new Date(e.date || 0)).toISOString().slice(0, 16), kind: 'email', text: '[' + e.kind + '] ' + e.subject, id: e.id });
      timeline.sort((a, b) => String(b.at).localeCompare(String(a.at)));

      // Same catalog number the All Roles table shows, so table↔page agree.
      const catIndex = catalogOrder(index.roles).findIndex(x => x.key === role.key) + 1;
      // A user-set comp override wins over the report/JD-derived value.
      const compOut = role.compOverride ? { display: role.compOverride, kind: 'you set this' }
        : comp ? { display: comp.display, kind: comp.kind } : null;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        key: role.key, index: catIndex || null, num, company: role.company, role: role.role,
        source: role.source, lanes: role.lanes || [role.source],
        status: role.status, date: role.date || (role.pool && role.pool.appliedOn) || role.appliedOn || null,
        statusDate: num ? (() => { const ts = latestStatusDate(hist, num, role.status); return ts ? String(ts).slice(0, 10) : null; })() : null,
        interviewAt: num ? (interviewDateFor(hist, num) || extractInterviewDateFromText(role.notes || '', { referenceDate: new Date().toISOString().slice(0, 10) })) : null,
        score: (role.score && role.score !== 'N/A' ? role.score : null) || (report && report.score) || autoFit.display,
        notes: role.notes || role.note || (role.pool && role.pool.note) || null,
        postingUrl, ats: role.ats || null, loc: role.loc || (role.pool && role.pool.loc) || null,
        rank: role.rank ?? (role.pool && role.pool.rank) ?? null,
        archetype: role.archetype || (role.pool && role.pool.archetype) || null,
        tier: role.tier ?? (role.pool && role.pool.tier) ?? null,
        report, comp: compOut,
        compSuggested, poolRationale, pendingReview,
        jd: jd ? { text: String(jd.text).slice(0, 20000), source: jd.source } : null,
        pkg, files: fileSlots, emails, touches, timeline,
        absorbed: (role.absorbed || []).map(a => ({ key: a.key, company: a.company, role: a.role })),
      }));
    } catch (err) { sendJsonError(res, 500, 'role payload failed', err); }
    return;
  }

  // ── API: Reveal a role file in Finder ──
  // The client sends a role key + a SLOT name; the server resolves the actual
  // path from its own role index — no client-supplied paths, ever.
  if (pathname === '/api/reveal' && req.method === 'POST') {
    try {
      const { key, slot } = await readJsonBody(req);
      if (!ROLE_KEY_RE.test(String(key || ''))) return sendJsonError(res, 400, 'invalid key');
      if (typeof slot !== 'string' || slot.length > 120) return sendJsonError(res, 400, 'invalid slot');
      const index = await getRoleIndex();
      const role = index.byKey ? index.byKey[key] : null;
      if (!role) return sendJsonError(res, 404, 'role not found');
      let rel = null;
      if (slot === 'cv') rel = role.cvPath;
      else if (slot === 'cover') rel = role.coverPath;
      else if (slot === 'folder') rel = role.folder;
      else if (slot === 'report') rel = role.reportLink ? path.join('reports', path.basename(role.reportLink)) : null;
      else if (slot.startsWith('prep:')) {
        // Filename only, validated against the actual directory listing.
        const name = path.basename(slot.slice(5));
        const all = (await fs.readdir(path.join(ROOT, 'interview-prep')).catch(() => []));
        if (all.includes(name)) rel = path.join('interview-prep', name);
      }
      if (!rel) return sendJsonError(res, 404, 'no file in that slot');
      const abs = path.resolve(ROOT, rel);
      if (abs !== path.resolve(ROOT) && !abs.startsWith(path.resolve(ROOT) + path.sep)) {
        return sendJsonError(res, 400, 'path escapes project root');
      }
      try { await fs.access(abs); } catch { return sendJsonError(res, 404, 'file missing on disk'); }
      if (process.env.REVEAL_DRY_RUN) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, dryRun: true }));
        return;
      }
      spawn('open', ['-R', abs], { stdio: 'ignore', detached: true }).unref();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    } catch (err) { sendJsonError(res, 400, 'reveal failed', err); }
    return;
  }

  // ── API: All roles (the attach picker + All Roles surfaces) ──
  if (pathname === '/api/roles') {
    try {
      const index = await getRoleIndex();
      const hist = loadHistory(HISTORY_FILE);
      const reviewKeys = pendingReviewKeys();
      const roles = (index.roles || []).map(r => ({
        key: r.key, num: r.num ?? null, company: r.company, role: r.role,
        status: r.status, date: r.date || r.appliedOn || null,
        lastEdited: r.num != null ? (() => { const e = hist.filter(h => String(h.num) === String(r.num)).pop(); return e ? String(e.ts).slice(0, 10) : (r.date || null); })() : (r.appliedOn || null),
        notes: (r.notes || r.note || '').slice(0, 160),
        // source = primary lane; lanes = every queue this role appears in (one
        // role, many pipelines folded together).
        source: r.source, lanes: r.lanes || [r.source], rank: r.rank ?? null,
        comp: r.compOverride || null, edited: !!r.edited,
        // Score (eval-report value or auto-fit estimate) + pending-review
        // flag so every row renders the same whatever lane it came from.
        score: (r.score && r.score !== 'N/A' ? r.score : null) || autoFitScore({
          title: r.role,
          tier: r.tier ?? (r.pool && r.pool.tier) ?? null,
          archetype: r.archetype || (r.pool && r.pool.archetype) || null,
          ats: r.ats || null,
        }).display,
        pendingReview: !NO_REVIEW_STATUSES.has(String(r.status || '').toLowerCase()) &&
          (reviewKeys.has(r.key) || Boolean(r.pool && reviewKeys.has(r.pool.key))),
      }));
      // Stable catalog order → the gapless 1→N index. The `index` is a
      // permanent catalog number; the table may re-sort by any column but
      // every role keeps its number and the set stays 1..N with no gaps.
      const ordered = catalogOrder(roles);
      ordered.forEach((r, i) => { r.index = i + 1; });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ count: roles.length, roles }));
    } catch (err) { sendJsonError(res, 500, 'roles failed', err); }
    return;
  }

  // ── API: Attach (merge) one role into another ──
  // Writes data/role-links.json; the role index applies the user's merge
  // rules (incoming file paths overwrite, blanks defer, conflicts stay
  // visible via the absorbed list on the role page).
  if (pathname === '/api/attach' && req.method === 'POST') {
    try {
      const { from, into } = await readJsonBody(req);
      if (!ROLE_KEY_RE.test(String(from || '')) || !ROLE_KEY_RE.test(String(into || ''))) {
        return sendJsonError(res, 400, 'invalid keys');
      }
      const index = await getRoleIndex(true);
      const f = index.byKey[from], t = index.byKey[into];
      if (!f || !t) return sendJsonError(res, 404, 'role not found');
      if (f === t) {
        // Already one record — either previously attached or pool-joined.
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, already: true }));
        return;
      }
      let links = { merges: [] };
      try { links = JSON.parse(await fs.readFile(LINKS_FILE, 'utf8')); } catch {}
      if (!Array.isArray(links.merges)) links.merges = [];
      if (links.merges.some(m => m.from === from && m.into === into)) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, already: true }));
        return;
      }
      // Record what each side was: lane keys are positional and renumber when
      // folders are added, so the key alone cannot be trusted later.
      links.merges.push({
        from, into, at: new Date().toISOString().slice(0, 16),
        fromId: { company: f.company, role: f.role },
        intoId: { company: t.company, role: t.role },
      });
      await fs.writeFile(LINKS_FILE, JSON.stringify(links, null, 2), 'utf8');
      invalidateRoleIndex();
      // Signals carried by the absorbed role follow it.
      let moved = 0;
      const intoNum = t.num != null ? String(t.num) : null;
      for (const s of (gmailCache.signals || [])) {
        if ((s.poolKey && s.poolKey === from) || (f.num != null && String(s.num) === String(f.num))) {
          if (intoNum) s.num = intoNum;
          moved++;
        }
      }
      if (moved) await saveGmailCache();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, into, moved }));
    } catch (err) { sendJsonError(res, 400, 'attach failed', err); }
    return;
  }

  // ── API: Create a tracker row by hand (the Create Role form) ──
  if (pathname === '/api/role/create' && req.method === 'POST') {
    try {
      const { company, role, status, date, url, notes, ids, poolKey, interviewAt } = await readJsonBody(req);
      const noteBits = [];
      if (notes) noteBits.push(String(notes).slice(0, 300));
      if (url) noteBits.push('URL: ' + String(url).slice(0, 200));
      const num = await createTrackerRowFor({
        poolKey: poolKey || null, company, role,
        date: date && /^\d{4}-\d{2}-\d{2}$/.test(String(date)) ? date : null,
        note: noteBits.join(' · ') || null,
      });
      const allowed = ['Evaluated', 'Applied', 'Responded', 'Interview', 'Offer', 'Rejected', 'Discarded', 'SKIP'];
      if (status && allowed.includes(String(status)) && status !== 'Applied') {
        await updateApplicationStatus(num, String(status), 'create-form');
      }
      if (interviewAt && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(String(interviewAt))) {
        try { setInterviewDate(HISTORY_FILE, { ts: new Date().toISOString().slice(0, 16), num, company: company || '', role: role || '', neu: String(interviewAt).slice(0, 16), source: 'create-form' }); } catch {}
      }
      if (Array.isArray(ids) && ids.length && ids.length <= 100) {
        for (const s of (gmailCache.signals || [])) {
          if (ids.includes(s.id)) { s.num = num; s.unmatched = false; }
        }
        await saveGmailCache();
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, num }));
    } catch (err) { sendJsonError(res, 400, 'create failed', err); }
    return;
  }

  // ── API: Assign loose emails to a role (the review-desk attach path) ──
  if (pathname === '/api/assign' && req.method === 'POST') {
    try {
      const { ids, key } = await readJsonBody(req);
      if (!Array.isArray(ids) || !ids.length || ids.length > 100) return sendJsonError(res, 400, 'ids required');
      if (!ROLE_KEY_RE.test(String(key || ''))) return sendJsonError(res, 400, 'invalid key');
      const index = await getRoleIndex();
      const role = index.byKey ? index.byKey[key] : null;
      if (!role) return sendJsonError(res, 404, 'role not found');
      // Pool-only target: the assignment is what makes it real — mint the row.
      const num = role.num != null ? String(role.num) : await createTrackerRowFor({ poolKey: role.key });
      let n = 0;
      for (const s of (gmailCache.signals || [])) {
        if (ids.includes(s.id)) { s.num = num; s.unmatched = false; n++; }
      }
      await saveGmailCache();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, num, assigned: n }));
    } catch (err) { sendJsonError(res, 400, 'assign failed', err); }
    return;
  }

  // ── API: Update status ──
  if (pathname === '/api/update-status' && req.method === 'POST') {
    try {
      const { num, status } = await readJsonBody(req);
      if (!num || !status) return sendJsonError(res, 400, 'num and status required');
      if (!/^\d{1,5}$/.test(String(num))) return sendJsonError(res, 400, 'invalid num');
      const allowedStatuses = ['Evaluated','Applied','Responded','Interview','Offer','Rejected','Discarded','SKIP'];
      if (!allowedStatuses.includes(String(status))) return sendJsonError(res, 400, 'invalid status');
      await updateApplicationStatus(num, status);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    } catch (err) {
      sendJsonError(res, 400, 'update failed', err);
    }
    return;
  }

  // ── API: edit a role (status + fields) for ANY lane ──
  // The dashboard is the home now, so every role is editable in place. Tracker
  // status stays canonical in applications.md (via updateApplicationStatus);
  // every other lane's status, plus notes/comp/url/company/role edits on any
  // lane, are stored in data/role-overrides.json and applied last by the role
  // index (overrides win). Keyed by the canonical role key.
  if (pathname === '/api/role/update' && req.method === 'POST') {
    try {
      const body = await readJsonBody(req);
      const key = String(body.key || '');
      if (!ROLE_KEY_RE.test(key)) return sendJsonError(res, 400, 'invalid key');
      const index = await getRoleIndex();
      if (!index.byKey[key]) return sendJsonError(res, 404, 'role not found');
      const CANON = ['Evaluated', 'Applied', 'Responded', 'Interview', 'Offer', 'Rejected', 'Discarded', 'SKIP'];
      const POOLISH = ['pending', 'expired'];
      let status = body.status != null ? String(body.status).trim() : null;
      if (status) {
        const canon = CANON.find(s => s.toLowerCase() === status.toLowerCase());
        const poolish = POOLISH.find(s => s === status.toLowerCase());
        if (!canon && !poolish) return sendJsonError(res, 400, 'invalid status');
        status = canon || poolish;
      }
      // Tracker status → applications.md; it never becomes an override.
      if (/^t\d/.test(key) && status && CANON.includes(status)) { await updateApplicationStatus(key.slice(1), status); status = null; }
      const fields = {};
      if (status) fields.status = status;
      for (const f of ['company', 'role', 'notes', 'url', 'comp']) {
        if (body[f] != null) fields[f] = String(body[f]).trim();
      }
      if (Object.keys(fields).length) {
        let store = { overrides: [] };
        try { store = JSON.parse(await fs.readFile(OVERRIDES_FILE, 'utf8')); } catch {}
        if (!Array.isArray(store.overrides)) store.overrides = [];
        const at = new Date().toISOString().slice(0, 16);
        const existing = store.overrides.find(o => o.key === key);
        if (existing) Object.assign(existing, fields, { at });
        else store.overrides.push({ key, ...fields, at });
        await fs.writeFile(OVERRIDES_FILE, JSON.stringify(store, null, 2), 'utf8');
      }
      // Setting a definite status resolves any still-pending Gmail review signals
      // for this role. Otherwise a stale signal keeps it flagged "pending your
      // review" with NO card to act on (it isn't in the live review list), and
      // changing the status never clears it — the Aritzia ghost (2026-06-17).
      if (body.status) {
        const role = index.byKey[key];
        const num = role && role.num != null ? String(role.num) : null;
        const poolKey = role && role.pool && role.pool.key ? role.pool.key : null;
        let dz = 0;
        for (const s of (gmailCache.signals || [])) {
          if (s.dismissed) continue;
          if ((num && String(s.num) === num) || (s.poolKey && (s.poolKey === key || s.poolKey === poolKey))) { s.dismissed = true; dz++; }
        }
        if (dz) await saveGmailCache();
      }
      invalidateRoleIndex();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    } catch (err) { sendJsonError(res, 400, 'update failed', err); }
    return;
  }

  // ── API: Gmail inbox ──
  if (pathname === '/api/gmail/inbox') {
    const token = await getAccessToken();
    if (!token && !gmailTokens) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ connected: false, signals: [] }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ connected: true, signals: gmailCache.signals || [], scanned_at: gmailCache.scanned_at }));
    return;
  }

  // ── API: Gmail status (diagnostic) ──
  // Returns a structured snapshot the UI can show without leaking secrets.
  // Used by the inline "Connect Gmail" panel + the in-app setup modal.
  if (pathname === '/api/gmail/status') {
    const status = buildGmailStatus({
      clientId: GMAIL_CLIENT_ID,
      clientSecret: GMAIL_CLIENT_SECRET,
      scope: GMAIL_SCOPE,
      redirectUri: GMAIL_REDIRECT_URI,
      tokens: gmailTokens,
      polling: !!scanInterval,
      fastPolling: fastPollingActive,
      cache: gmailCache,
    });
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(status));
    return;
  }

  // ── API: Gmail disconnect ──
  // Wipes the saved OAuth tokens. The user can reconnect via /auth/gmail.
  // Does NOT revoke at Google's end (privacy.google.com handles that) — but
  // documents the link so users can do a clean revocation if they want to.
  if (pathname === '/api/gmail/disconnect' && req.method === 'POST') {
    try {
      gmailTokens = null;
      try { await fs.unlink(TOKENS_FILE); } catch { /* already absent */ }
      clearInterval(scanInterval);
      scanInterval = null;
      fastPollingActive = false;
      gmailCache = { signals: [], scanned_at: null };
      try { await saveGmailCache(); } catch { /* non-fatal */ }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        revokeUrl: 'https://myaccount.google.com/permissions',
      }));
    } catch (err) {
      sendJsonError(res, 500, 'disconnect failed', err);
    }
    return;
  }

  // ── API: Gmail dismiss ──
  if (pathname === '/api/gmail/dismiss' && req.method === 'POST') {
    try {
      const { id } = await readJsonBody(req);
      if (typeof id !== 'string' || id.length > 200) return sendJsonError(res, 400, 'invalid id');
      const sig = (gmailCache.signals || []).find(s => s.id === id);
      if (sig) sig.dismissed = true;
      await saveGmailCache();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    } catch (err) {
      sendJsonError(res, 400, 'dismiss failed', err);
    }
    return;
  }

  // ── API: Gmail verification codes ──
  if (pathname === '/api/gmail/codes') {
    const now = Date.now();
    verificationCodes = verificationCodes.filter(v => v.expiresAt > now);
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ codes: verificationCodes }));
    return;
  }

  // ── API: Gmail fast-poll toggle ──
  if (pathname === '/api/gmail/fast-poll' && req.method === 'POST') {
    try {
      const { active } = await readJsonBody(req);
      setFastPolling(!!active);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, fast: fastPollingActive }));
    } catch (err) {
      sendJsonError(res, 400, 'fast-poll toggle failed', err);
    }
    return;
  }

  // ── API: Auto-apply start ──
  if (pathname === '/api/auto-apply' && req.method === 'POST') {
    try {
      if (autoApplyState.active) return sendJsonError(res, 409, 'auto-apply already running');
      const { nums, mode } = await readJsonBody(req);
      if (!Array.isArray(nums) || !nums.length) return sendJsonError(res, 400, 'nums array required');
      if (nums.length > 500) return sendJsonError(res, 400, 'too many nums (max 500)');

      const queue = [];
      const allData = await loadData();
      for (const num of nums) {
        if (!/^\d{1,5}$/.test(String(num))) continue;
        const app = allData.applications.find(a => a.num === String(num));
        if (!app) continue;
        let url = null;
        if (app.reportLink) {
          const safe = resolveSafeReportPath(app.reportLink);
          if (safe) {
            try {
              const content = await fs.readFile(safe, 'utf8');
              const m = content.match(/\*\*URL[^:*]*:\*\*\s*(https?:\/\/[^\s|]+)/);
              url = m ? m[1].trim() : null;
            } catch {}
          }
        }
        if (!url) {
          const files = await fs.readdir(REPORTS_DIR).catch(() => []);
          const reportFile = files.find(f => f.startsWith(String(num).padStart(3, '0') + '-') || f.startsWith(num + '-'));
          if (reportFile) {
            const safe = resolveSafeReportPath(reportFile);
            if (safe) {
              const content = await fs.readFile(safe, 'utf8');
              const m = content.match(/\*\*URL[^:*]*:\*\*\s*(https?:\/\/[^\s|]+)/);
              url = m ? m[1].trim() : null;
            }
          }
        }
        if (url) queue.push({ num: String(num), company: app.company, role: app.role, url });
      }
      if (!queue.length) return sendJsonError(res, 400, 'no valid URLs found in reports');

      const safeMode = mode === 'manual' ? 'manual' : 'auto';
      autoApplyState = { active: true, mode: safeMode, queue, current: null, completed: [], startedAt: new Date().toISOString(), stoppable: true, skipCurrent: false };
      setFastPolling(true);

      runAutoApply().catch(err => {
        autoApplyState.active = false;
        setFastPolling(false);
        console.error('Auto-apply error:', err.message);
      });

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, queued: queue.length }));
    } catch (err) {
      sendJsonError(res, 400, 'auto-apply failed to start', err);
    }
    return;
  }

  // ── API: Auto-apply status ──
  if (pathname === '/api/auto-apply/status') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({
      active: autoApplyState.active,
      mode: autoApplyState.mode,
      current: autoApplyState.current,
      completed: autoApplyState.completed,
      remaining: autoApplyState.queue.length,
      startedAt: autoApplyState.startedAt,
    }));
    return;
  }

  // ── API: Auto-apply stop ──
  if (pathname === '/api/auto-apply/stop' && req.method === 'POST') {
    autoApplyState.stoppable = false;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  // ── API: Auto-apply skip current role (assisted mode) ──
  if (pathname === '/api/auto-apply/skip' && req.method === 'POST') {
    autoApplyState.skipCurrent = true;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, skipped: autoApplyState.current ? autoApplyState.current.num : null }));
    return;
  }

  // ── API: Autopilot toggle ──
  if (pathname === '/api/autopilot/toggle' && req.method === 'POST') {
    if (autopilotState.running) {
      autopilotState.running = false;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, running: false }));
    } else {
      runAutopilot().catch(err => console.error('Autopilot crash:', err.message));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, running: true }));
    }
    return;
  }

  // ── API: Autopilot status ──
  if (pathname === '/api/autopilot/status') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({
      running: autopilotState.running,
      applied: autopilotState.applied,
      failed: autopilotState.failed,
      skipped: autopilotState.skipped,
      cycles: autopilotState.cycles,
      currentCompany: autopilotState.currentCompany,
      currentStep: autopilotState.currentStep,
      startedAt: autopilotState.startedAt,
      log: autopilotState.log.slice(-50),
    }));
    return;
  }

  // ── API: Manual apply queue (view + clear) ──
  if (pathname === '/api/autopilot/manual') {
    if (req.method === 'GET') {
      let manualData = { nums: [], reasons: {} };
      try {
        const raw = await fs.readFile(AUTOPILOT_MANUAL_FILE, 'utf8');
        manualData = JSON.parse(raw);
      } catch {}
      // Enrich with app info from tracker + URL from report file
      const apps = await loadData().then(d => d.applications).catch(() => []);
      const reportFiles = await fs.readdir(REPORTS_DIR).catch(() => []);
      const enriched = await Promise.all((manualData.nums || []).map(async num => {
        const app = apps.find(a => String(a.num) === String(num));
        // Extract URL from report file
        let url = null;
        let reportLink = app?.reportLink || '';
        if (!reportLink) {
          // fallback: find by num prefix
          const rf = reportFiles.find(f => f.startsWith(String(num).padStart(3, '0') + '-') || f.startsWith(num + '-'));
          reportLink = rf ? 'reports/' + rf : '';
        }
        if (reportLink) {
          try {
            const rContent = await fs.readFile(path.join(ROOT, reportLink), 'utf8');
            const m = rContent.match(/\*\*URL[^:*]*:\*\*\s*(https?:\/\/[^\s|]+)/);
            if (m) url = m[1].trim();
          } catch {}
        }
        return {
          num,
          company: app?.company || '?',
          role: app?.role || '?',
          score: app?.score || '?',
          reason: (manualData.reasons || {})[num] || 'needs manual apply',
          url,
          reportLink,
        };
      }));
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ queue: enriched }));
      return;
    }
    if (req.method === 'DELETE') {
      // Clear a specific num from the manual queue: DELETE /api/autopilot/manual?num=32
      const num = urlObj.searchParams.get('num');
      if (num) {
        try {
          const raw = await fs.readFile(AUTOPILOT_MANUAL_FILE, 'utf8');
          const data = JSON.parse(raw);
          data.nums = (data.nums || []).filter(n => n !== String(num));
          if (data.reasons) delete data.reasons[String(num)];
          await fs.writeFile(AUTOPILOT_MANUAL_FILE, JSON.stringify(data, null, 2), 'utf8');
        } catch {}
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
  }

  // ── API: Pipeline status ──
  if (pathname === '/api/pipeline/status') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(getPipelineStatus()));
    return;
  }

  // ── Gmail OAuth: Init ──
  // If credentials are configured, redirect to Google's consent screen.
  // Otherwise, render an actually-helpful setup page (not a wall of code).
  if (pathname === '/auth/gmail') {
    if (!GMAIL_CLIENT_ID || !GMAIL_CLIENT_SECRET) {
      const missing = [
        GMAIL_CLIENT_ID ? null : 'GMAIL_CLIENT_ID',
        GMAIL_CLIENT_SECRET ? null : 'GMAIL_CLIENT_SECRET',
      ].filter(Boolean);
      const redirect = GMAIL_REDIRECT_URI;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Hireloom — Gmail Setup</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body {
    font: 15px/1.55 -apple-system, system-ui, "Segoe UI", sans-serif;
    /* Hireloom heritage: warm walnut canvas, not pure black */
    background: #0e0a08; color: rgba(245,235,225,.96); margin: 0;
    min-height: 100vh; display: grid; place-items: start center; padding: 48px 20px;
  }
  .card {
    width: 100%; max-width: 640px;
    background: rgba(34,24,20,.78); border: .5px solid rgba(201,168,106,.12);
    border-radius: 16px; padding: 32px;
    box-shadow:
      inset 0 .5px 0 rgba(201,168,106,.08),
      0 10px 40px rgba(0,0,0,.5);
  }
  h1 {
    font-family: "New York", "Big Caslon", "Hoefler Text", "Cormorant Garamond", Georgia, "Times New Roman", serif;
    font-size: 24px; font-weight: 600; margin: 0 0 6px; letter-spacing: .005em;
  }
  .sub { color: rgba(220,200,185,.65); font-size: 14px; margin-bottom: 24px; }
  ol { padding-left: 22px; margin: 0 0 24px; }
  ol li { margin-bottom: 14px; line-height: 1.6; }
  ol li code { background: #221814; color: rgba(245,235,225,.96); padding: 2px 7px; border-radius: 5px; font-size: 13px; border: .5px solid rgba(201,168,106,.10); }
  /* Champagne links — heritage equivalent of the old Apple cyan */
  a { color: #c9a86a; text-decoration: none; font-weight: 500; }
  a:hover { color: #d8bb7e; text-decoration: underline; }
  .copy-row {
    display: flex; align-items: stretch; gap: 8px; margin: 8px 0 0;
    background: #181210; border: .5px solid rgba(201,168,106,.10);
    border-radius: 8px; overflow: hidden;
  }
  .copy-val {
    flex: 1; font: 13px/1.4 ui-monospace, "SF Mono", monospace;
    padding: 10px 12px; color: rgba(245,235,225,.96); user-select: all; word-break: break-all;
  }
  .copy-btn {
    border: none; background: rgba(201,168,106,.12); color: #c9a86a;
    padding: 0 14px; font-size: 13px; font-weight: 600; cursor: pointer;
    transition: background .15s;
  }
  .copy-btn:hover { background: rgba(201,168,106,.20); }
  .copy-btn.copied { background: rgba(110,155,91,.18); color: #6e9b5b; }
  /* Honey alert — heritage equivalent of the old Apple orange */
  .alert {
    background: rgba(212,168,67,.10); border: .5px solid rgba(212,168,67,.30);
    border-radius: 10px; padding: 12px 14px; margin-bottom: 20px;
    font-size: 13px; color: #e6c47a;
  }
  .alert strong { color: #d4a843; }
  pre {
    background: #181210; border: .5px solid rgba(201,168,106,.10);
    padding: 14px; border-radius: 10px;
    font: 13px/1.6 ui-monospace, "SF Mono", monospace;
    overflow-x: auto; margin: 8px 0 0;
  }
  .btn-back {
    display: inline-flex; align-items: center; gap: 6px;
    padding: 10px 16px; border-radius: 8px;
    background: rgba(201,168,106,.08); color: rgba(245,235,225,.96);
    border: .5px solid rgba(201,168,106,.14);
    text-decoration: none; font-size: 13px; font-weight: 500;
    transition: background .15s;
  }
  .btn-back:hover { background: rgba(201,168,106,.14); text-decoration: none; }
  /* Sage scope pill — heritage equivalent of the old Apple green */
  .scope-pill {
    display: inline-block; padding: 2px 9px; border-radius: 999px;
    background: rgba(110,155,91,.12); color: #8fbf78;
    font-size: 11px; font-weight: 600; letter-spacing: .02em;
  }
</style></head><body>
<div class="card">
  <h1>Connect Gmail to Hireloom</h1>
  <p class="sub">We watch for recruiter replies, interview invites, and verification codes — never message bodies past 7&nbsp;days.</p>

  <div class="alert"><strong>Setup required.</strong> Missing: ${missing.map(m => `<code>${m}</code>`).join(' and ')} in your <code>.env</code> file.</div>

  <ol>
    <li>Open <a href="https://console.cloud.google.com/apis/credentials" target="_blank" rel="noopener">Google Cloud Console → Credentials</a> in a new tab.</li>
    <li>Create a project (or pick one) and click <strong>+ Create Credentials → OAuth client ID</strong>. App type: <strong>Web application</strong>.</li>
    <li>Under <strong>Authorized redirect URIs</strong>, add this exact value:
      <div class="copy-row">
        <div class="copy-val" id="redirect-uri">${redirect}</div>
        <button class="copy-btn" data-copy-target="redirect-uri">Copy</button>
      </div>
    </li>
    <li>Enable the Gmail API: <a href="https://console.cloud.google.com/apis/library/gmail.googleapis.com" target="_blank" rel="noopener">cloud.google.com → Gmail API → Enable</a>.</li>
    <li>Copy the generated Client ID + Client Secret into your <code>.env</code> at the project root:
<pre id="env-snippet">GMAIL_CLIENT_ID=your-client-id.apps.googleusercontent.com
GMAIL_CLIENT_SECRET=your-client-secret
GMAIL_REDIRECT_URI=${redirect}</pre>
      <div class="copy-row" style="margin-top:8px"><div class="copy-val">.env</div><button class="copy-btn" data-copy-target="env-snippet">Copy block</button></div>
    </li>
    <li>Restart the dashboard, then click <a href="/auth/gmail">Connect Gmail</a> again — it will redirect to Google's consent screen.</li>
  </ol>

  <p style="font-size: 12px; color: #6e6e73; margin: 16px 0 24px">
    Scope requested: <span class="scope-pill">gmail.readonly</span> · We can read messages but never send, reply, or delete from your account.
  </p>

  <a class="btn-back" href="/">← Back to dashboard</a>
</div>
<script>
  document.querySelectorAll('.copy-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      const targetId = btn.dataset.copyTarget;
      const text = document.getElementById(targetId).textContent.trim();
      try {
        await navigator.clipboard.writeText(text);
        const orig = btn.textContent;
        btn.textContent = '✓ Copied';
        btn.classList.add('copied');
        setTimeout(() => { btn.textContent = orig; btn.classList.remove('copied'); }, 1500);
      } catch {
        btn.textContent = 'Press ⌘C';
      }
    });
  });
</script>
</body></html>`);
      return;
    }
    // Issue a single-use, time-limited state token so the callback can
    // verify the response matches a flow we initiated.
    const authUrl = getAuthUrl(issueOAuthState());
    res.writeHead(302, { Location: authUrl });
    res.end();
    return;
  }

  // ── Gmail OAuth: Callback ──
  if (pathname === '/auth/gmail/callback') {
    const code = urlObj.searchParams.get('code');
    const error = urlObj.searchParams.get('error');
    const state = urlObj.searchParams.get('state');
    if (error || !code) {
      res.writeHead(302, { Location: '/?gmail=error' });
      res.end();
      return;
    }
    // Verify state token before doing anything else. A missing or invalid
    // state means the callback wasn't initiated by this server — reject
    // it rather than blindly exchange the code (which would bind whatever
    // Google account the attacker authorized to this dashboard).
    if (!consumeOAuthState(state)) {
      ERROR_LOG.log({
        kind: 'oauth-state-mismatch',
        message: 'Gmail OAuth callback rejected — state token missing or expired',
        tag: '/auth/gmail/callback',
      });
      res.writeHead(302, { Location: '/?gmail=error&reason=state' });
      res.end();
      return;
    }
    try {
      await exchangeCode(code);
      startGmailPolling();
      res.writeHead(302, { Location: '/?gmail=connected' });
    } catch {
      res.writeHead(302, { Location: '/?gmail=error' });
    }
    res.end();
    return;
  }

  // ── API: Get report URL ──
  if (pathname === '/api/report-url' && req.method === 'POST') {
    try {
      const { num } = await readJsonBody(req);
      if (!/^\d{1,5}$/.test(String(num))) return sendJsonError(res, 400, 'num required (digits only)');

      const files = await fs.readdir(REPORTS_DIR).catch(() => []);
      const reportFile = files.find(f => f.startsWith(String(num).padStart(3, '0') + '-') || f.startsWith(num + '-'));
      if (!reportFile) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, url: null, reason: 'no-report' }));
        return;
      }

      const safe = resolveSafeReportPath(reportFile);
      if (!safe) return sendJsonError(res, 400, 'invalid report path');

      const content = await fs.readFile(safe, 'utf8');
      const match = content.match(/\*\*URL[^:*]*:\*\*\s*(https?:\/\/[^\s|]+)/);
      const url = match ? match[1].trim() : null;

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, url, file: reportFile }));
    } catch (err) {
      sendJsonError(res, 400, 'report-url lookup failed', err);
    }
    return;
  }

  // ── API: Apply (mark as Applied) ──
  if (pathname === '/api/apply' && req.method === 'POST') {
    try {
      const { nums } = await readJsonBody(req);
      if (!Array.isArray(nums) || !nums.length) return sendJsonError(res, 400, 'nums array required');
      if (nums.length > 500) return sendJsonError(res, 400, 'too many nums (max 500)');

      const applied = [], errors = [];
      for (const num of nums) {
        if (!/^\d{1,5}$/.test(String(num))) {
          errors.push({ num, error: 'invalid num' });
          continue;
        }
        try {
          await updateApplicationStatus(String(num), 'Applied');
          applied.push(num);
        } catch (err) {
          console.error('[api 400] apply failed:', err.message);
          errors.push({ num, error: 'update failed' });
        }
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: errors.length === 0, applied, errors }));
    } catch (err) {
      sendJsonError(res, 400, 'apply failed', err);
    }
    return;
  }

  // ── Brand assets (favicon, OG image, manifest) ──
  // Served with a long cache TTL + ETag — the assets are immutable for the
  // lifetime of a deploy and pre-gzipped at boot so the hot path is zero
  // CPU. ETag varies by encoding so a client that switches Accept-Encoding
  // can't get a 304 against bytes it can't decode.
  if (BRAND_ASSETS[pathname]) {
    const asset = BRAND_ASSETS[pathname];
    const acceptsGzip = (req.headers['accept-encoding'] || '').includes('gzip');
    const wantedEtag = acceptsGzip ? asset.etagGzipped : asset.etag;

    if (req.headers['if-none-match'] === wantedEtag) {
      res.writeHead(304, {
        'ETag': wantedEtag,
        'Cache-Control': 'public, max-age=86400',
        'Vary': 'Accept-Encoding',
        // Lock down what the SVG can do — it's served same-origin and
        // could in principle execute scripts. Prevent that by default.
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'",
        'Cross-Origin-Resource-Policy': 'same-origin',
      });
      res.end();
      return;
    }
    const headers = {
      'Content-Type': asset.contentType,
      'ETag': wantedEtag,
      'Cache-Control': 'public, max-age=86400',
      'Vary': 'Accept-Encoding',
      // Hardened SVG/manifest delivery: even if a future commit templates
      // user input into the SVG body, scripts inside won't execute.
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'",
      'Cross-Origin-Resource-Policy': 'same-origin',
      'X-Content-Type-Options': 'nosniff',
    };
    if (acceptsGzip) {
      headers['Content-Encoding'] = 'gzip';
      headers['Content-Length'] = asset.bodyGzipped.length;
      res.writeHead(200, headers);
      res.end(asset.bodyGzipped);
    } else {
      headers['Content-Length'] = asset.body.length;
      res.writeHead(200, headers);
      res.end(asset.body);
    }
    return;
  }

  // ── /favicon.ico fallback ──
  // Some browsers still request /favicon.ico before reading the SVG <link>.
  // Redirect to /favicon.svg (302) so we don't ship a separate ICO file —
  // every modern browser supports SVG favicons.
  if (pathname === '/favicon.ico') {
    res.writeHead(302, { 'Location': '/favicon.svg', 'Cache-Control': 'public, max-age=86400' });
    res.end();
    return;
  }

  // ── API: Health check ──
  // Lightweight liveness probe for Docker HEALTHCHECK / load balancers.
  // Never touches disk or external services; just proves the event loop
  // is alive. Returns 200 + uptime so monitors can graph it.
  if (pathname === '/api/health') {
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
    });
    // Surface unhandled-rejection state so monitors can alert when the
    // process is silently degrading. lastUnhandledRejection is null
    // until something fires; staleSinceMs is undefined when null.
    const lastRej = LAST_UNHANDLED_REJECTION;
    // Sanitize recent error entries before exposing them on the only
    // unauthenticated route. Stacks contain absolute filesystem paths,
    // function names, and library internals — leaking them helps an
    // attacker fingerprint the deploy. Counters are always safe.
    //
    // On loopback we still drop stacks; the dashboard doesn't need them
    // (it's already inside the trust boundary, and operators who want
    // full traces tail data/errors.log directly).
    const publicErrors = ERROR_LOG.recent({ limit: 8 }).map(e => ({
      t:       e.t,
      iso:     e.iso,
      level:   e.level,
      kind:    e.kind,
      // Truncate message so a verbose error (e.g. a 4 KB JSON parse error
      // including raw user input) can't be used as a side-channel.
      message: typeof e.message === 'string' && e.message.length > 200
        ? e.message.slice(0, 200) + '…'
        : e.message,
    }));
    res.end(JSON.stringify({
      ok: true,
      app: 'Hireloom',
      uptime: Math.round(process.uptime()),
      version: APP_VERSION,
      now: new Date().toISOString(),
      lastUnhandledRejection: lastRej ? lastRej.iso : null,
      lastUnhandledRejectionAgoMs: lastRej ? (Date.now() - lastRej.t) : null,
      lastUnhandledRejectionMessage: lastRej && typeof lastRej.message === 'string' && lastRej.message.length > 200
        ? lastRej.message.slice(0, 200) + '…'
        : (lastRej ? lastRej.message : null),
      authMode: NON_LOOPBACK ? 'token' : 'loopback',
      // Error counters survive logger writes so monitors can alert when
      // the deltas spike. Recent entries are sanitized (no stacks, no ctx,
      // truncated messages).
      errorCounters: { ...ERROR_COUNTERS },
      recentErrors: publicErrors,
    }));
    return;
  }

  // ── API: Setup status ──
  if (pathname === '/api/setup-status') {
    // Parallel — two independent file-existence checks (Vercel `async-parallel`).
    const [cvExists, profileExists] = await Promise.all([
      fs.access(path.join(ROOT, 'cv.md')).then(() => true).catch(() => false),
      fs.access(path.join(CONFIG_DIR, 'profile.yml')).then(() => true).catch(() => false),
    ]);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ cvExists, profileExists }));
    return;
  }

  // ── API: PDF status (poll while wizard is finalizing) ──
  if (pathname === '/api/onboard/pdf-status') {
    if (lastPdfGenError) {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ready: false, error: lastPdfGenError }));
      return;
    }
    // Check the candidate PDF filenames for a fresh mtime.
    // Order: kebab-of-current-profile.full_name first, then generic cv.pdf.
    const profileForPdf = await loadProfile();
    const candidates = resumeCandidatePaths(profileForPdf);
    let ready = false;
    for (const p of candidates) {
      try {
        const st = await fs.stat(p);
        if (st.mtimeMs >= (lastPdfGenStart || 0)) { ready = true; break; }
      } catch {}
    }
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ ready, since: lastPdfGenStart || null }));
    return;
  }

  // ── API: Profile summary (so wizard can detect existing data) ──
  if (pathname === '/api/onboard/profile-summary') {
    const profilePath = path.join(CONFIG_DIR, 'profile.yml');
    let yml = '';
    try { yml = await fs.readFile(profilePath, 'utf8'); } catch {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ exists: false }));
      return;
    }
    const summary = parseProfileSummary(yml);
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(summary));
    return;
  }

  // ── API: Onboard (resume drop → cv.md + profile.yml — no AI needed) ──
  if (pathname === '/api/onboard' && req.method === 'POST') {
    try {
      const { text } = await readJsonBody(req);
      if (!text || typeof text !== 'string' || text.trim().length < 80) {
        return sendJsonError(res, 400, 'Resume text too short — paste the full text.');
      }
      if (text.length > 200_000) {
        return sendJsonError(res, 400, 'Resume text too long.');
      }

      const profile = extractProfileFromResume(text);

      const cvHeader = profile.full_name ? `# ${profile.full_name}\n\n` : '# Resume\n\n';
      await fs.writeFile(path.join(ROOT, 'cv.md'), cvHeader + text.trim() + '\n', 'utf8');

      // Lightly patch existing profile.yml — the wizard will fully overwrite via
      // /api/onboard/finalize, but this keeps single-shot extraction usable.
      const profilePath = path.join(CONFIG_DIR, 'profile.yml');
      let yml = '';
      try { yml = await fs.readFile(profilePath, 'utf8'); } catch {}
      const patch = (yaml, key, val) => {
        if (!val) return yaml;
        // yamlQuote escapes backslashes/quotes/newlines; the replacer function
        // keeps $-sequences in user values out of String.replace's pattern logic.
        return yaml.replace(new RegExp(`(${key}:\\s*).*`), (_m, p1) => p1 + yamlQuote(val));
      };
      if (yml) {
        if (profile.full_name) yml = patch(yml, 'full_name', profile.full_name);
        if (profile.email) yml = patch(yml, 'email', profile.email);
        if (profile.phone) yml = patch(yml, 'phone', profile.phone);
        if (profile.linkedin) yml = patch(yml, 'linkedin', profile.linkedin);
        if (profile.location) yml = patch(yml, 'location', profile.location);
        await fs.writeFile(profilePath, yml, 'utf8');
      }

      // Did we get anything substantive? Tell the client so the wizard can
      // show a friendly empty-state message rather than auto-advancing into
      // a step full of blank fields.
      const extractedCount =
        (profile.full_name ? 1 : 0) + (profile.email ? 1 : 0) +
        (profile.phone ? 1 : 0) + (profile.linkedin ? 1 : 0) +
        (profile.location ? 1 : 0) + (profile.headline ? 1 : 0) +
        (profile.education?.length ? 1 : 0) + (profile.certifications?.length ? 1 : 0);

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, profile, extractedCount }));
    } catch (err) {
      sendJsonError(res, 400, 'onboard failed', err);
    }
    return;
  }

  // ── API: Onboard finalize (full structured profile from wizard) ──
  if (pathname === '/api/onboard/finalize' && req.method === 'POST') {
    try {
      const payload = await readJsonBody(req);
      const errors = validateOnboardPayload(payload);
      if (errors.length) return sendJsonError(res, 400, errors[0]);

      // Track this finalize so /api/onboard/pdf-status can tell "still generating"
      // (PDF mtime older than this) from "ready" (mtime newer).
      lastPdfGenStart = Date.now();
      lastPdfGenError = null;

      const yml = serializeProfileYaml(payload);
      const profilePath = path.join(CONFIG_DIR, 'profile.yml');
      // Some deployments (custom CONFIG_DIR, fresh tmpfs) lack the directory.
      // mkdir -p so a virgin filesystem can finalize without ENOENT.
      await fs.mkdir(CONFIG_DIR, { recursive: true });
      // Safety: never silently overwrite an existing profile. Snapshot to
      // profile.yml.bak.{timestamp}, then rotate older backups (keep last 10).
      try {
        const existing = await fs.readFile(profilePath, 'utf8');
        if (existing && existing.length > 0) {
          const stamp = new Date().toISOString().replace(/[:.]/g, '-');
          await fs.writeFile(`${profilePath}.bak.${stamp}`, existing, 'utf8');
          // GC: keep newest 10 backups, delete older.
          try {
            const dirEntries = await fs.readdir(CONFIG_DIR);
            const baks = dirEntries
              .filter(f => f.startsWith('profile.yml.bak.'))
              .map(f => path.join(CONFIG_DIR, f));
            if (baks.length > 10) {
              const stats = await Promise.all(baks.map(async f => ({ f, m: (await fs.stat(f)).mtimeMs })));
              stats.sort((a, b) => b.m - a.m); // newest first
              for (const { f } of stats.slice(10)) await fs.unlink(f).catch(() => {});
            }
          } catch { /* GC is best-effort */ }
        }
      } catch { /* no existing file — first run */ }
      await fs.writeFile(profilePath, yml, 'utf8');

      // Kick off the resume PDF in the background — don't block the wizard.
      // Track exit code so /api/onboard/pdf-status can surface failures.
      const pdfProc = spawn('node', [path.join(ROOT, 'engine', 'render', 'generate-cv-pdf.mjs')], {
        cwd: ROOT, stdio: 'pipe', detached: false,
      });
      pdfProc.on('error', (e) => { lastPdfGenError = e.message; });
      pdfProc.on('exit', (code) => {
        if (code !== 0 && code !== null) lastPdfGenError = 'generate-cv-pdf.mjs exited ' + code;
      });

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    } catch (err) {
      // Pick a public message that hints at the cause without leaking paths.
      // Validation errors are returned earlier — anything reaching here is an
      // I/O / permission / disk-space problem, so respond 500.
      const code = err && err.code ? err.code : '';
      let msg = 'finalize failed';
      if (code === 'ENOENT')      msg = 'config directory missing — restart the server in your project root';
      else if (code === 'EACCES') msg = 'permission denied writing config/profile.yml';
      else if (code === 'EROFS')  msg = 'config directory is read-only';
      else if (code === 'ENOSPC') msg = 'no disk space to write profile';
      sendJsonError(res, 500, msg, err);
    }
    return;
  }

  // ── API: Settings — BYO API keys (status / save) ──
  if (pathname === '/api/settings/keys' && req.method === 'GET') {
    try {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: true, ...keyStatus(CONFIG_DIR) }));
    } catch (err) { sendJsonError(res, 500, 'could not read key settings', err); }
    return;
  }
  if (pathname === '/api/settings/keys' && req.method === 'POST') {
    try {
      const payload = await readJsonBody(req);
      const errors = validateKeysPayload(payload);
      if (errors.length) return sendJsonError(res, 400, errors[0]);
      const status = applyKeysPayload(CONFIG_DIR, payload);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, ...status }));
    } catch (err) { sendJsonError(res, 400, 'could not save keys', err); }
    return;
  }

  // ── API: Settings — Profile (read managed surface / NON-DESTRUCTIVE save) ──
  if (pathname === '/api/profile/full' && req.method === 'GET') {
    try {
      let text = '';
      try { text = await fs.readFile(path.join(CONFIG_DIR, 'profile.yml'), 'utf8'); } catch {}
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: true, exists: !!text, fields: readProfileFields(text) }));
    } catch (err) { sendJsonError(res, 500, 'could not read profile', err); }
    return;
  }
  if (pathname === '/api/profile/update' && req.method === 'POST') {
    try {
      const payload = await readJsonBody(req);
      const errors = validateProfileEdits(payload);
      if (errors.length) return sendJsonError(res, 400, errors[0]);
      const profilePath = path.join(CONFIG_DIR, 'profile.yml');
      let text = '';
      try { text = await fs.readFile(profilePath, 'utf8'); } catch {}
      if (!text) return sendJsonError(res, 400, 'no profile.yml yet — run the onboarding wizard (⊕ Profile) first');
      const updated = applyProfileEdits(text, payload);
      await atomicWriteWithBackup(profilePath, updated);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, fields: readProfileFields(updated) }));
    } catch (err) { sendJsonError(res, 500, 'could not save profile', err); }
    return;
  }

  // ── API: Settings — Diagnostics (setup + live API probe + profile gaps) ──
  if (pathname === '/api/diagnostics' && req.method === 'GET') {
    try {
      const setup = (await runDoctorChecks()).map(r => ({
        label: r.label,
        status: r.warn ? 'warn' : (r.pass ? 'pass' : 'fail'),
        fix: Array.isArray(r.fix) ? r.fix.join(' ') : (r.fix || ''),
      }));
      let text = '';
      try { text = await fs.readFile(path.join(CONFIG_DIR, 'profile.yml'), 'utf8'); } catch {}
      const profile = analyzeProfile(readProfileFields(text));
      // Live, token-free probe of each CONFIGURED provider (reads its real
      // response so we can tell the user exactly what's wrong with their key).
      const api = await Promise.all(PROVIDERS.map(async p => {
        const key = process.env[p.env] || '';
        if (!key) return { id: p.id, label: p.label, status: 'unset', message: 'No key set.' };
        const baseUrl = p.id === 'nim' ? process.env.KIMI_BASE_URL : undefined;
        const r = await probeProvider(p.id, key, { baseUrl, timeoutMs: 6000 });
        return { id: p.id, label: p.label, ...r };
      }));
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: true, setup, profile, api }));
    } catch (err) { sendJsonError(res, 500, 'diagnostics failed', err); }
    return;
  }

  // ── API: Settings — Export diagnostics (sanitized bundle for support) ──
  if (pathname === '/api/diagnostics/export' && req.method === 'GET') {
    try {
      const setup = (await runDoctorChecks()).map(r =>
        `${r.warn ? 'WARN' : (r.pass ? 'PASS' : 'FAIL')}  ${r.label}` +
        ((!r.pass || r.warn) && r.fix ? `  → ${Array.isArray(r.fix) ? r.fix.join(' ') : r.fix}` : ''));
      let text = '';
      try { text = await fs.readFile(path.join(CONFIG_DIR, 'profile.yml'), 'utf8'); } catch {}
      const profile = analyzeProfile(readProfileFields(text));
      let version = ''; try { version = (await fs.readFile(path.join(ROOT, 'VERSION'), 'utf8')).trim(); } catch {}
      let errlog = 'none'; try { errlog = (await fs.readFile(path.join(DATA_DIR, 'errors.log'), 'utf8')).split('\n').filter(Boolean).slice(-40).join('\n') || 'none'; } catch {}
      // Keys: configured/source ONLY — never values. Profile: gap STRUCTURE
      // only — never the user's actual answers. No secrets, no PII values.
      const keys = keyStatus(CONFIG_DIR).providers.map(p => `  ${p.label}: ${p.configured ? `set (${p.source})` : 'not set'}`).join('\n');
      const bundle = [
        'HIRELOOM DIAGNOSTICS EXPORT',
        `generated:  ${new Date().toISOString()}`,
        `version:    ${version || 'unknown'}`,
        `node:       ${process.version}`,
        `platform:   ${process.platform} ${process.arch}`,
        '',
        '--- SETUP CHECKS ---',
        ...setup,
        '',
        '--- API KEYS (configured + source only; values never exported) ---',
        keys,
        '',
        '--- PROFILE COMPLETENESS (structure only; your answers are NOT exported) ---',
        `filled ${profile.completeness.filled}/${profile.completeness.total} (${profile.completeness.pct}%)`,
        `required gaps: ${profile.gaps.map(g => g.id).join(', ') || 'none'}`,
        `optional gaps: ${profile.optional.map(g => g.id).join(', ') || 'none'}`,
        `custom answers: ${profile.customAnswerCount} · free-text notes: ${profile.hasFreeText ? 'yes' : 'no'}`,
        '',
        '--- RECENT ERRORS (last 40 log lines) ---',
        errlog,
        '',
      ].join('\n');
      res.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Disposition': 'attachment; filename="hireloom-diagnostics.txt"',
        'Cache-Control': 'no-store',
      });
      res.end(bundle);
    } catch (err) { sendJsonError(res, 500, 'diagnostics export failed', err); }
    return;
  }

  // ── API: Settings — CV (read / save cv.md) ──
  if (pathname === '/api/cv' && req.method === 'GET') {
    try {
      let content = '';
      try { content = await fs.readFile(path.join(ROOT, 'cv.md'), 'utf8'); } catch {}
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: true, exists: !!content, content, bytes: Buffer.byteLength(content) }));
    } catch (err) { sendJsonError(res, 500, 'could not read cv.md', err); }
    return;
  }
  if (pathname === '/api/cv' && req.method === 'POST') {
    try {
      const { content } = await readJsonBody(req);
      if (typeof content !== 'string') return sendJsonError(res, 400, 'content required');
      if (content.length > 400000) return sendJsonError(res, 400, 'cv.md too large (>400KB)');
      await atomicWriteWithBackup(path.join(ROOT, 'cv.md'), content);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, bytes: Buffer.byteLength(content) }));
    } catch (err) { sendJsonError(res, 500, 'could not save cv.md', err); }
    return;
  }

  // ── API: Settings — Scan & Portals (read / surgical item-level edit) ──
  if (pathname === '/api/portals' && req.method === 'GET') {
    try {
      let text = '';
      try { text = await fs.readFile(path.join(ROOT, 'portals.yml'), 'utf8'); } catch {}
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: true, exists: !!text, ...readPortals(text) }));
    } catch (err) { sendJsonError(res, 500, 'could not read portals.yml', err); }
    return;
  }
  if (pathname === '/api/portals' && req.method === 'POST') {
    try {
      const payload = await readJsonBody(req);
      const errors = validatePortalsAction(payload);
      if (errors.length) return sendJsonError(res, 400, errors[0]);
      const portalsPath = path.join(ROOT, 'portals.yml');
      let text = '';
      try { text = await fs.readFile(portalsPath, 'utf8'); } catch {}
      if (!text) return sendJsonError(res, 400, 'no portals.yml yet — copy templates/portals.example.yml first');
      const updated = applyPortalsAction(text, payload);
      await atomicWriteWithBackup(portalsPath, updated);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, ...readPortals(updated) }));
    } catch (err) { sendJsonError(res, 500, 'could not update portals.yml', err); }
    return;
  }

  // ── Reports ──
  if (pathname.startsWith('/reports/')) {
    const rawName = decodeURIComponent(path.basename(pathname));
    const filepath = resolveSafeReportPath(rawName);
    if (!filepath) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Report not found');
      return;
    }
    const filename = path.basename(filepath);
    try {
      const content = await fs.readFile(filepath, 'utf8');
      // HTML-escape — defense-in-depth: even though path-safety blocks
      // dangerous chars at the filesystem layer, HTML-escape is the
      // contract for any value placed in a markup context.
      const htmlEscape = s => s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;');
      const safeFilename = htmlEscape(filename);
      const safeTitle    = htmlEscape(filename.replace(/-/g,' ').replace('.md',''));
      const safeBody     = htmlEscape(content);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8">
        <title>${safeFilename}</title>
        <link rel="preconnect" href="https://fonts.googleapis.com">
        <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
        <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Fraunces:opsz,wght,SOFT@9..144,400,0..100;9..144,500,0..100;9..144,600,0..100&family=DM+Sans:wght@400;500;600&family=JetBrains+Mono:wght@400;500&display=swap">
        <style>
          /* Heritage palette — auto-respects prefers-color-scheme + theme attr.
             Mirrors the dashboard so report links don't feel like a different
             app. */
          :root{
            --bg:#0e0a08; --surface:#221814; --hairline:rgba(201,168,106,.10);
            --text:rgba(245,235,225,.96); --text-sec:rgba(220,200,185,.65);
            --link:#c9a86a; --link-hover:#d8bb7e;
          }
          @media (prefers-color-scheme: light){
            :root:not([data-theme="dark"]){
              --bg:#faf6f0; --surface:#f3ece1; --hairline:rgba(58,30,15,.10);
              --text:rgba(38,24,12,.92); --text-sec:rgba(72,52,38,.72);
              --link:#7a1424; --link-hover:#5a0e1c;
            }
          }
          [data-theme="light"]{
            --bg:#faf6f0; --surface:#f3ece1; --hairline:rgba(58,30,15,.10);
            --text:rgba(38,24,12,.92); --text-sec:rgba(72,52,38,.72);
            --link:#7a1424; --link-hover:#5a0e1c;
          }
          *{box-sizing:border-box;margin:0;padding:0}
          body{background:var(--bg);color:var(--text);font-family:"DM Sans",-apple-system,system-ui,sans-serif;
               max-width:760px;margin:0 auto;padding:40px 24px 80px;line-height:1.7;font-size:14px;-webkit-font-smoothing:antialiased}
          h1{font-family:"Fraunces",Georgia,serif;font-variation-settings:"opsz" 48,"SOFT" 50;font-weight:500;font-size:32px;letter-spacing:-.015em;margin:0 0 12px}
          a{color:var(--link);text-decoration:none}a:hover{color:var(--link-hover);text-decoration:underline}
          hr{border:none;border-top:1px solid var(--hairline);margin:24px 0}
          pre{background:var(--surface);border:1px solid var(--hairline);border-radius:8px;padding:18px 20px;
              font-family:"JetBrains Mono","SF Mono",ui-monospace,monospace;font-size:13px;line-height:1.6;
              white-space:pre-wrap;word-wrap:break-word}
          .back{display:inline-flex;align-items:center;gap:6px;margin-bottom:24px;color:var(--link);font-size:13px;font-weight:500}
        </style>
      </head><body>
        <a class="back" href="/">← Atelier</a>
        <h1>${safeTitle}</h1>
        <hr>
        <pre>${safeBody}</pre>
      </body></html>`);
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Report not found');
    }
    return;
  }

  // ── Unknown /api/* → JSON 404 ──
  // Without this, every typo-route falls through to the HTML payload below
  // and the frontend's `await res.json()` dies in a silent catch{}, so the
  // user just sees stale data with no error feedback.
  if (pathname.startsWith('/api/')) {
    return sendJsonError(res, 404, 'not found');
  }

  // ── Main HTML ── gzip + ETag, both precomputed at boot.
  // Browsers send If-None-Match on subsequent loads; we 304 in 0ms.
  // The ETag is invalidated automatically every server restart.
  const ifNoneMatch = req.headers['if-none-match'];
  if (ifNoneMatch === HTML_ETAG) {
    res.writeHead(304, { 'ETag': HTML_ETAG, 'Cache-Control': 'private, max-age=60' });
    res.end();
    return;
  }
  const acceptsGzip = (req.headers['accept-encoding'] || '').includes('gzip');
  const headers = {
    'Content-Type': 'text/html; charset=utf-8',
    'ETag': HTML_ETAG,
    'Cache-Control': 'private, max-age=60',
    'Vary': 'Accept-Encoding',
  };
  if (acceptsGzip) {
    headers['Content-Encoding'] = 'gzip';
    headers['Content-Length']   = HTML_GZIPPED.length;
    res.writeHead(200, headers);
    res.end(HTML_GZIPPED);
  } else {
    res.writeHead(200, headers);
    res.end(HTML);
  }
}

// Precompute compression + content hash so the hot path is ~zero work.
const HTML_GZIPPED = zlib.gzipSync(HTML, { level: 9 });
const HTML_ETAG    = '"' + crypto.createHash('sha1').update(HTML).digest('hex').slice(0, 16) + '"';

// ── Autonomous pipeline cycle (scan → eval → CL → assemble) ──────────────────

let pipelineRunning = false;
let pipelineLastRun = null;
let pipelineNextRun = null;
const PIPELINE_INTERVAL_MS = 6 * 60 * 60 * 1000; // 6 hours

async function runPipelineCycle() {
  if (pipelineRunning) {
    console.log('[pipeline] Already running — skipping cycle');
    return;
  }
  pipelineRunning = true;
  pipelineLastRun = new Date().toISOString();
  pipelineNextRun = new Date(Date.now() + PIPELINE_INTERVAL_MS).toISOString();
  console.log('[pipeline] Starting autonomous cycle (scan → eval → CL → assemble)...');
  try {
    await new Promise((resolve) => {
      const args = ['jobseeker.mjs', '--model', process.env.CAREER_OPS_MODEL || 'kimi'];
      const p = spawn('node', args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
      p.stdout.on('data', d => process.stdout.write('[pipeline] ' + d));
      p.stderr.on('data', d => process.stderr.write('[pipeline] ' + d));
      p.on('close', code => {
        console.log(`[pipeline] Cycle complete (exit ${code}) — next run at ${pipelineNextRun}`);
        resolve();
      });
      p.on('error', err => {
        console.error('[pipeline] Spawn error:', err.message);
        resolve();
      });
    });
  } finally {
    pipelineRunning = false;
  }
}

// Expose pipeline status for dashboard
function getPipelineStatus() {
  return { running: pipelineRunning, lastRun: pipelineLastRun, nextRun: pipelineNextRun };
}

// ── Start ─────────────────────────────────────────────────────────────────────

async function start() {
  // Process-level error sinks. Without these, a stray rejection from
  // autopilot/pipeline async chains crashes the whole server (Node 22+ default
  // for unhandledRejection is exit code 1). We log + survive instead. Audit Q2.
  process.on('unhandledRejection', (reason) => {
    const message = reason instanceof Error ? (reason.message || String(reason)) : String(reason);
    const stack = reason instanceof Error ? reason.stack : null;
    ERROR_COUNTERS.unhandledRejection += 1;
    console.error('[unhandledRejection]', stack || message);
    // Also expose to /api/health for external monitors.
    LAST_UNHANDLED_REJECTION = { t: Date.now(), iso: new Date().toISOString(), message };
    // Persist to disk for post-mortem.
    ERROR_LOG.log({ kind: 'unhandledRejection', message, stack });
  });
  process.on('uncaughtException', (err) => {
    // Truly unexpected. Log it, but DO exit — uncaught sync errors leave the
    // process in an undefined state and supervisord/systemd will restart us.
    ERROR_COUNTERS.uncaughtException += 1;
    const message = err && err.message || String(err);
    const stack = err && err.stack || null;
    console.error('[uncaughtException]', stack || message);
    ERROR_LOG.log({ kind: 'uncaughtException', message, stack });
    setTimeout(() => process.exit(1), 100); // give the log a chance to flush
  });

  await loadTokens();
  await loadGmailCache();
  // One-shot heal for the n→rank pool re-key: rewrite any stale p<n> poolKey on
  // a persisted signal to its role's canonical key (no-op once clean).
  try {
    const healed = reconcilePoolKeys(gmailCache.signals, await getRoleIndex(true));
    if (healed) { await saveGmailCache(); console.log(`[startup] reconciled ${healed} stale pool key(s) on Gmail signals`); }
  } catch (err) { console.error('[startup] poolKey reconcile skipped:', err?.message || err); }
  await loadAutopilotLog();
  if (gmailTokens?.refresh_token) startGmailPolling();

  const server = http.createServer(handleRequest);
  server.listen(PORT, HOST, () => {
    const shownHost = HOST === '0.0.0.0' ? 'localhost' : HOST;
    // PORT=0 asks the OS for an ephemeral port (used by the test harness to
    // avoid collisions) — report the port actually bound, not the request,
    // and allow Origins on the bound port (the load-time allowlist was built
    // from the PORT env, which is "0" in that case).
    const actualPort = server.address().port;
    ALLOWED_ORIGINS.add(`http://localhost:${actualPort}`);
    ALLOWED_ORIGINS.add(`http://127.0.0.1:${actualPort}`);
    console.log(`Hireloom Atelier → http://${shownHost}:${actualPort}  (bound to ${HOST})`);
    console.log(`Gmail: ${gmailTokens ? 'connected' : GMAIL_CLIENT_ID ? 'credentials set, not yet authorized' : 'not configured'}`);
    console.log(`Data: ${DATA_DIR} | Reports: ${REPORTS_DIR}`);
    console.log(`Autopilot: trying Visible browser (CAPTCHA-ready)...`);
  });

  // ── Auto-start: Autopilot (applies evaluated jobs automatically) ──
  // Disabled by default — opt in with AUTOPILOT_AUTOSTART=1. Without this gate
  // a fresh dev box without Chrome/Playwright would log "browser crash" every
  // 10s in a hot loop, which looks scary and burns CPU during quick installs.
  if (process.env.AUTOPILOT_AUTOSTART === '1') {
    setTimeout(() => {
      console.log('[autopilot] Auto-starting...');
      runAutopilot().catch(err => console.error('[autopilot] Crash:', err.message));
    }, 15000);
  } else {
    console.log('[autopilot] Auto-start disabled (set AUTOPILOT_AUTOSTART=1 to enable)');
  }

  // ── Auto-start: Pipeline loop (scan → eval → CL, every 6h) ──
  // Same gate — opt in with PIPELINE_AUTOSTART=1.
  if (process.env.PIPELINE_AUTOSTART === '1') {
    setTimeout(() => {
      runPipelineCycle().catch(err => console.error('[pipeline] Startup error:', err.message));
      setInterval(() => runPipelineCycle().catch(err => console.error('[pipeline] Error:', err.message)), PIPELINE_INTERVAL_MS);
    }, 60000);
  } else {
    console.log('[pipeline] Auto-start disabled (set PIPELINE_AUTOSTART=1 to enable)');
  }
}

start().catch(err => { console.error('Startup error:', err); process.exit(1); });
