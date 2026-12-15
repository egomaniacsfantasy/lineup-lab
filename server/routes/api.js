/**
 * Provider-agnostic API surface for the client.
 * The client only ever talks to these routes - never to provider APIs.
 */
import crypto from 'node:crypto';
import os from 'node:os';
import { Router } from 'express';
import { sleeperProvider } from '../providers/sleeperProvider.js';
import { createEspnProvider, espnConnect } from '../providers/espnProvider.js';
import { saveEspnCreds, getEspnCreds, getEspnCredsFor, normSwid } from '../providers/espnCredStore.js';
import { getAutopilot, setAutopilot, listEnabledAutopilot } from '../engine/autopilotStore.js';
import {
  DEFAULT_SENDER_SETTINGS, getTradeSender, setTradeSender, logSentOffer, listEnabledTradeSenders,
  noteProjectionsFingerprint, getProjectionsMeta, updateSentOffers, listWatchedTradeSenders, senderKey, listTradeSenders,
} from '../engine/tradeSenderStore.js';
import { classifyOffer, autoSendCandidates, incomingOffers, recommendIncoming } from '../engine/tradeWatch.js';
import { TRADE_DROP_CONFIRMED, TRADE_RESPONSE_CONFIRMED } from '../providers/espnProvider.js';
import { runTradeScan } from '../engine/tradeScanWorker.js';
import { getTradeBoard, registerTradeBoard, setTradeBoard, listTradeBoards, boardKey } from '../engine/tradeBoardStore.js';
import { projectionsFingerprint } from '../projections/loadFromRepo.js';
import { withByeWeeks, byeWeekFor } from '../config/byes.js';
import { cached, callLog, callsInLastMinute, invalidate } from '../cache.js';
import { isGameWindow } from '../gameWindows.js';
import {
  getLeaguePricing, priceTrade, analyzeTrade, suggestCounter, suggestTrades,
  computeSeasonBaseline, buildLiveProjectionInputs, priceLiveOverlay, LIVE_SIMS,
  prepareLeagueCtx, playerScoreDistribution, optimalAssign, computeLineupMoves,
} from '../engine/engine.js';
import { predictSeason, weekForks, weekProjections, PREDICTOR_SIMS } from '../engine/leverage.js';
import { keyByesByWeek } from '../services/predictorByes.js';
import { settledResults } from '../services/predictorSettled.js';
import { findSuccessorLeague } from '../leagueSuccession.js';
import { readHistory, readTitleHistory, recordPricing } from '../engine/lineStore.js';
import { registerLeague, readRegistry } from '../engine/leagueRegistry.js';
import {
  isLiveOn, liveStatus, getOverlay, setOverlay, getBaseline, mergeLiveOverlay,
  setLiveMode, registerCycle,
} from '../live/liveEngine.js';
import { SEASON_ANCHORS, computeSeasonState, resolveFantasyWeek, isPreseason, resolvePricingWeek } from '../config/season.js';
import { getActiveProjections } from '../projections/store.js';
import { getAdjustedProjections, getModelProjections } from '../projections/adjusted.js';
import { restOfSeasonPoints } from '../projections/restOfSeason.js';
import {
  getFinalNflTeams,
  getCurrentNflWeek,
  advanceWeekIfComplete,
  awaitFinalNflTeams,
  awaitNflGameState,
  getNflGameState,
  getNflGameStateSnapshot,
  finalTeamsSignature,
  getLockedNflTeams,
  lockedTeamsSignature,
  buildLiveLocks,
  normalizeTeam,
} from '../live/nflGameStatus.js';
import { awaitNflInjuries, getRuledOut, isRuledOut, getInjuryStatus, getInjuryStatuses } from '../live/nflInjuries.js';
import {
  readPlayoffSettings,
  writePlayoffSettings,
  playoffSettingsSignature,
} from '../engine/playoffSettingsStore.js';
import { getNflSchedule } from '../services/nflSchedule.js';
import { getRequestUserId } from '../services/supabaseAdmin.js';
import { runScoutingHarvest } from '../services/scoutingHarvest/index.js';
import {
  buildTradeRationaleFactors,
  maybeNarrateTradeRationale,
  renderStructuredTradeRationale,
} from '../services/tradeRationale.js';
import {
  getScoutingEdits,
  getScoutingReads,
  mergeReadAndEdit,
  upsertScoutingEdit,
} from '../services/scoutingStore.js';
import { computeRosterNeeds, computeSuperlatives } from '../services/scoutingSignals.js';
import { seasonParam } from '../season.js';
import { CONNECT_LIMIT, LEAGUE_LIMIT, rateLimitPricing } from '../rateLimit.js';
import { visibleLeagues } from '../leagueChoices.js';

const DAY = 24 * 60 * 60_000;
const autoHarvested = new Set();
const DEFAULT_ESPN_LOGIN_WORKER_URL = 'https://odds-gods-espn-login-worker.onrender.com';
const ESPN_LOGIN_ENABLED = process.env.ESPN_LOGIN_ENABLED !== 'false';
const ESPN_LOGIN_WORKER_URL = process.env.ESPN_LOGIN_WORKER_URL || DEFAULT_ESPN_LOGIN_WORKER_URL;
const TRADE_RATIONALE_NARRATION_ENABLED = process.env.TRADE_RATIONALE_NARRATION_ENABLED === 'true';
const TRADE_RATIONALE_PROVIDER = process.env.TRADE_RATIONALE_PROVIDER || 'structured';
const TRADE_RATIONALE_MODEL = process.env.TRADE_RATIONALE_MODEL || '';
const TRADE_RATIONALE_API_KEY = process.env.TRADE_RATIONALE_API_KEY || process.env.OPENAI_API_KEY || '';

function espnLoginWorkerEndpoint() {
  if (!ESPN_LOGIN_WORKER_URL) return '';
  const trimmed = ESPN_LOGIN_WORKER_URL.replace(/\/+$/, '');
  return trimmed.endsWith('/login') ? trimmed : `${trimmed}/login`;
}

/**
 * A user's "Build Your Own Rankings" overlay rides on a base64 JSON header so
 * the polled GET /lines stays a GET. Deltas-only (just the players the user
 * touched), so it stays small. Shape: { [playerId]: { base?, weekly? } }.
 */
function parseOverlayHeader(req) {
  const raw = req.get('x-olympus-overlay');
  if (!raw) return null;
  try {
    const obj = JSON.parse(Buffer.from(raw, 'base64').toString('utf8'));
    return obj && typeof obj === 'object' && Object.keys(obj).length ? obj : null;
  } catch {
    return null;
  }
}

/* A trade is one fact about the league: both managers must read the SAME numbers.
   Every trade endpoint therefore prices on the shared house projections and never on
   the viewer's personal "My board" overlay. The overlay used to ride along on these
   requests, so the same deal was priced on each manager's own lines (and, since the
   overlay is part of the sim seed, on a different random stream): Breece Hall for
   George Kittle read +0.1 / +2.3 on one screen and +0.9 / +0.7 on the other.
   The background trade sender already priced on the house line, so this also makes
   the analyzer, the finder and the sender agree. test/tradeSymmetry.test.mjs. */
const TRADE_OVERLAY = null;

function overlayHash(overlay) {
  if (!overlay) return 'base';
  return crypto.createHash('sha1').update(JSON.stringify(overlay)).digest('hex').slice(0, 12);
}

/** League scoring family -> the adjusted-projections suffix for that format. */
function scoringSuffix(scoringFamily) {
  if (scoringFamily === 'half-ppr') return '_half';
  if (scoringFamily === 'standard') return '_nonppr';
  return ''; // ppr
}

/**
 * Pick the provider for this request. ESPN needs a per-request instance bound
 * to the season and (for private leagues) the user's own cookies, passed as
 * headers so they never land in a URL or a log.
 */
function getProvider(req, actAs = null) {
  if (req.query.provider === 'espn') {
    return createEspnProvider({
      season: seasonParam(req.query.season),
      espnS2: req.get('x-espn-s2') || null,
      swid: req.get('x-espn-swid') || null,
      actAs,
    });
  }
  return sleeperProvider;
}

/* The client sends ITS OWN ESPN cookies on every request. Keep them on file
   under that manager, so his background writes (autopilot, trade watcher) act
   with his login and never a league-mate's. Only writes when new or changed. */
function rememberOwnEspnCreds(req, leagueId) {
  const espnS2 = req.get('x-espn-s2');
  const swid = req.get('x-espn-swid');
  if (req.query.provider !== 'espn' || !espnS2 || !swid || !leagueId) return;
  const onFile = getEspnCredsFor(leagueId, swid);
  if (!onFile || onFile.espnS2 !== espnS2) saveEspnCreds(leagueId, { espnS2, swid });
}

/** Whether the server can write for this manager (his own login is on file). */
function canWriteFor(req, leagueId, userId) {
  if (!userId) return false;
  const headerSwid = req.get('x-espn-swid');
  if (req.get('x-espn-s2') && headerSwid && normSwid(headerSwid) === normSwid(userId)) return true;
  return Boolean(getEspnCredsFor(leagueId, userId));
}

export const apiRouter = Router();

/* Two different jobs, two different allowances. See server/rateLimit.js.
   
   The lookup is the anonymous entry point and is one call per attempt. The
   league routes are what the signed-in app lives on, and putting them on the
   same allowance meant a real account with several leagues could be refused
   for clicking around, which the app then reported as a broken connection. */
const connectLimit = rateLimitPricing(CONNECT_LIMIT, 'connect');
const leagueLimit = rateLimitPricing(LEAGUE_LIMIT, 'league');

function providerName(req) {
  return req.query.provider === 'espn' || req.body?.provider === 'espn' ? 'espn' : 'sleeper';
}

function scoutingError(res, error) {
  if (error.message === 'scouting_store_unconfigured') {
    res.status(503).json({
      error: 'scouting_store_unconfigured',
      message: 'Scouting storage is not configured on this server.',
    });
    return true;
  }
  return false;
}

apiRouter.get('/health', (_req, res) => {
  res.json({
    ok: true,
    gameWindow: isGameWindow(),
    // Deployed commit (Render sets RENDER_GIT_COMMIT) so we can confirm what's live.
    commit: process.env.RENDER_GIT_COMMIT ?? 'local',
    // Cores this instance can run trade-scan workers on (sizing parallel scans).
    cpus: os.availableParallelism?.() ?? os.cpus().length,
  });
});

apiRouter.get('/metrics', (_req, res) => {
  res.json({
    upstreamCalls: callLog.total,
    byEndpoint: callLog.byEndpoint,
    callsInLastMinute: callsInLastMinute(),
    gameWindow: isGameWindow(),
  });
});

apiRouter.post('/telemetry/event', (req, res) => {
  const { area, event, payload = {}, at } = req.body ?? {};
  const cleanPayload = {};
  for (const [key, value] of Object.entries(payload)) {
    if (/password|espnS2|espn_s2|swid|token|cookie|paste/i.test(key)) continue;
    cleanPayload[key] = value;
  }
  console.log('[telemetry]', {
    area: String(area ?? 'unknown').slice(0, 80),
    event: String(event ?? 'unknown').slice(0, 120),
    at: Number(at) || Date.now(),
    payload: cleanPayload,
  });
  res.json({ ok: true });
});

apiRouter.get('/state', async (req, res, next) => {
  try {
    const state = await getProvider(req).getSeasonState();
    res.json({
      ...state,
      anchors: SEASON_ANCHORS,
      seasonState: computeSeasonState(state),
      /* The NFL's week is not the fantasy week. In August Sleeper answers
         preseason week 2, and using that to index a league's schedule prices a
         week that has not happened.

         advanceWeekIfComplete rolls the badge to the next week the moment the
         current week's games are all final -- the SAME advance the pricing path
         applies (loadLeagueContext) -- so the header week never disagrees with
         the week the matchup is actually priced for. Without it, in the Tue-after
         window the provider reports week=N+1 but display_week=N, so the badge sat
         on the finished week (showing "WEEK 1" with 0-1 records and week-2 zeros)
         while the matchup priced N+1. */
      displayWeek: advanceWeekIfComplete(resolveFantasyWeek(state)),
      isPreseason: isPreseason(state),
      serverTime: Date.now(),
    });
  } catch (error) {
    next(error);
  }
});

/* Whether each NFL team's game is not started, live or final, with the quarter
   and clock. Drives the per-player game tag on lineup rows. Served from the
   scoreboard cache the live cycle already keeps warm, and cached briefly at the
   edge because every open Hub polls it. */
apiRouter.get('/nfl/game-state', (_req, res) => {
  res.set('Cache-Control', 'public, max-age=30');
  res.json(getNflGameStateSnapshot());
});

apiRouter.get('/nfl/schedule', async (req, res) => {
  const schedule = await getNflSchedule({
    season: req.query.season,
    week: req.query.week,
  });

  if (!schedule.available) {
    res.status(503).json({ available: false });
    return;
  }

  res.json(schedule);
});

/** Active projection model served as a ranking board ("Odds Gods model"). */
apiRouter.get('/rankings', async (req, res, next) => {
  try {
    // The SAME set pricing/trades use: the pure model, scoring-specific
    // (PPR / half / standard, from ?scoring=). Falls back to the
    // raw snapshot only if the adjusted set is unavailable.
    const suf = scoringSuffix(String(req.query.scoring ?? ''));
    // ?model=1 is kept for old clients; both paths are the pure model now.
    const modelOnly = String(req.query.model ?? '') === '1';
    let active = null;
    let source = 'Odds Gods model';
    try {
      const adjusted = modelOnly ? await getModelProjections(suf) : await getAdjustedProjections(suf);
      if (adjusted && adjusted.matched > 0) {
        active = adjusted;
        source = 'Odds Gods model';
      }
    } catch (err) {
      console.error('[rankings] adjusted projections failed; using snapshot', err);
    }
    if (!active) active = getActiveProjections();

    if (!active) {
      res.json({ available: false, rankings: [] });
      return;
    }

    // Dedupe by playerId - a player can land in the sheet twice (depth-chart
    // quirks); the rankings board must show each exactly once or React key
    // collisions glitch the list.
    const byId = new Map();
    for (const p of active.projections) {
      if (!byId.has(p.playerId)) byId.set(p.playerId, p);
    }

    // Rest-of-season value: the board's headline points drop the weeks already
    // played, per-team, so a player's value shrinks live as the season runs (see
    // restOfSeason.js). Off-season (currentWeek null) => nothing elapsed =>
    // rest-of-season == seasonTotal, so the board is unchanged until games post.
    const currentWeek = getCurrentNflWeek();
    const finalTeams = getFinalNflTeams();

    const limit = Math.min(Number(req.query.limit ?? 100), 800);
    const rankings = [...byId.values()]
      .sort((a, b) => b.mean - a.mean)
      .slice(0, limit)
      .map((p, index) => {
        const full = p.seasonTotal ?? null;
        const teamFinal = p.team ? finalTeams.has(normalizeTeam(p.team)) : false;
        const ros = restOfSeasonPoints(full, p.weekly, currentWeek, teamFinal);
        // Scale floor/ceiling by the same shrink so they stay consistent with the
        // rest-of-season headline (ratio is 1 pre-season -> no change).
        const ratio = full && full > 0 && ros != null ? ros / full : 1;
        return {
          rank: index + 1,
          playerId: p.playerId,
          name: p.name,
          position: p.position,
          team: p.team,
          mean: p.mean,
          stdev: p.stdev ?? null,
          floor: p.floor != null ? Number((p.floor * ratio).toFixed(2)) : null,
          ceiling: p.ceiling != null ? Number((p.ceiling * ratio).toFixed(2)) : null,
          // seasonTotal carries REST-OF-SEASON points (what the board values +
          // displays); seasonTotalFull keeps the untouched full-season figure.
          seasonTotal: ros,
          seasonTotalFull: full,
          weekly: p.weekly ?? {},
          tier: p.tier,
          derived: p.derived,
        };
      });

    // Never let a browser serve a stale board (e.g. a raw-projection response
    // cached before the live set was available).
    res.set('Cache-Control', 'no-store');
    res.json({ available: true, source, version: active.version, rankings });
  } catch (error) {
    next(error);
  }
});

/**
 * Connect step 1: username → user + their leagues.
 * Tries the current season; if the user has none yet (offseason), falls
 * back to the previous season so the app still has something real to show.
 */
/**
 * How long a username lookup is worth keeping.
 *
 * This is now the first thing every ad click and every forwarded card touches,
 * and it is three upstream calls: the user, the season state, and the league
 * list for two seasons. The answer changes when somebody joins a league, which
 * is not a thing that happens between two page loads.
 *
 * Five minutes is the whole point of the cache rather than a hedge: a creator
 * link means the SAME handful of usernames arriving hundreds of times in a
 * burst, and without this each one is three round trips to Sleeper against a
 * published limit of under 1,000 calls a minute for the whole box.
 */
const CONNECT_TTL_MS = 5 * 60_000;

apiRouter.get('/connect/:username', connectLimit, async (req, res, next) => {
  try {
    const provider = getProvider(req);
    const handle = req.params.username.trim();

    /* Keyed by provider as well as handle: an ESPN request never shares an
       answer with a Sleeper one, however alike the two names look. */
    const answer = await cached(
      `connect:${providerName(req)}:${handle.toLowerCase()}`,
      CONNECT_TTL_MS,
      () => resolveConnect(provider, handle),
    );

    if (answer.error) {
      res.status(answer.status).json({ error: answer.error, message: answer.message });
      return;
    }
    res.json(answer.body);
  } catch (error) {
    next(error);
  }
});

/**
 * The username lookup itself, split out so the cache has a plain function to
 * call and so a "we could not find that" answer is cached too. A misspelling
 * that a creator link repeats is exactly as expensive as a real one otherwise,
 * and it is the case a burst is most likely to contain.
 */
async function resolveConnect(provider, username) {
  {
    const user = await provider.getUser(username);

    if (!user) {
      return {
        status: 404,
        error: 'unknown_username',
        message:
          "We couldn't find that Sleeper username. Check the spelling. Use the name you log in with, not your team name.",
      };
    }

    const state = await provider.getSeasonState();
    const season = state.season;

    // Merge the current AND previous season, deduped, instead of only falling
    // back to the previous season when the current is empty. In the off-season
    // Sleeper's "current" season can lag the season a freshly-created/-joined
    // league is filed under, so a league you just joined could sit in the other
    // season while you already have leagues in this one - and never show. Each
    // league carries its own season, so the picker connects to the right one.
    const seasons = [season, state.previousSeason].filter(Boolean);
    const byId = new Map();
    for (const s of seasons) {
      for (const lg of await provider.getLeagues(user.id, s)) {
        if (!byId.has(lg.id)) byId.set(lg.id, lg);
      }
    }
    /* Both seasons in hand, so a dynasty chain can be collapsed to the season
       it is in now rather than listed twice. See visibleLeagues. */
    const leagues = visibleLeagues([...byId.values()], season);

    if (leagues.length === 0) {
      return {
        status: 404,
        error: 'no_leagues',
        message: `${user.displayName} has no Sleeper leagues for ${state.season} or ${state.previousSeason}. Join or create a league in Sleeper first.`,
      };
    }

    return { body: { user, season, leagues } };
  }
}

/**
 * ESPN connect: there's no username lookup, so the user supplies their league
 * id (from the league URL). We return the league + its teams so they can pick
 * which one is theirs. A private league answers 401/403 - we say so plainly so
 * the UI can escalate to the ESPN-site connector and retry.
 */
apiRouter.get('/espn/connect/:leagueId', async (req, res, next) => {
  try {
    const leagueId = req.params.leagueId.trim();
    const espnS2 = req.get('x-espn-s2') || null;
    const swid = req.get('x-espn-swid') || null;
    const result = await espnConnect({
      season: seasonParam(req.query.season),
      leagueId,
      espnS2,
      swid,
    });

    if (!result) {
      res.status(404).json({
        error: 'league_not_found',
        message:
          "We couldn't find that ESPN league. Double-check the league ID from your league URL and the season.",
      });
      return;
    }

    // Linked with fresh cookies → persist them so every later request (any
    // device) authenticates from the server store.
    if (espnS2 && swid) saveEspnCreds(leagueId, { espnS2, swid });

    res.json(result);
  } catch (error) {
    if (error.isPrivate) {
      res.status(403).json({
        error: 'espn_private',
        message:
          "This ESPN league is private. Connect from ESPN's site to sync it.",
      });
      return;
    }
    if (String(error.message).startsWith('espn_')) {
      res.status(404).json({
        error: 'league_not_found',
        message:
          "We couldn't reach that ESPN league. Check the league ID and season, then try again.",
      });
      return;
    }
    next(error);
  }
});

apiRouter.post('/espn/login/start', async (req, res, next) => {
  if (!ESPN_LOGIN_ENABLED) {
    res.status(503).json({
      error: 'espn_login_disabled',
      status: 'fallback',
      reason: 'disabled',
      message: "Log in with ESPN is off for this deploy. Use the ESPN-site connector below.",
    });
    return;
  }

  const { leagueId, season, email, password, otp, challengeId } = req.body ?? {};
  const isOtpContinuation = Boolean(challengeId && otp);
  if (!leagueId || !season || (!isOtpContinuation && (!email || !password))) {
    res.status(400).json({
      error: 'espn_login_missing_fields',
      status: 'fallback',
      reason: 'missing_fields',
      message: isOtpContinuation
        ? 'Enter the ESPN code to continue.'
        : 'Enter your ESPN email and password, then try again.',
    });
    return;
  }

  const workerUrl = espnLoginWorkerEndpoint();
  if (!workerUrl) {
    res.status(501).json({
      error: 'espn_login_worker_unavailable',
      status: 'fallback',
      reason: 'worker_unavailable',
      message: 'Log in with ESPN is not mounted on this server yet. Use the ESPN-site connector below.',
    });
    return;
  }

  try {
    const workerResponse = await fetch(workerUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ leagueId, season, email, password, otp, challengeId }),
    });
    const body = await workerResponse.json().catch(() => ({}));

    if (!workerResponse.ok) {
      res.status(workerResponse.status).json({
        error: body.error ?? 'espn_login_failed',
        status: body.status ?? 'fallback',
        reason: body.reason ?? 'worker_error',
        message: body.message ?? 'ESPN would not complete that login. Use the ESPN-site connector below.',
      });
      return;
    }

    if (body.status === 'connected' && body.espnS2 && body.swid) {
      saveEspnCreds(leagueId, { espnS2: body.espnS2, swid: body.swid });
      const result = await espnConnect({
        season,
        leagueId,
        espnS2: body.espnS2,
        swid: body.swid,
      });
      res.json({ status: 'connected', ...result });
      return;
    }

    res.json(body);
  } catch (error) {
    next(error);
  }
});

async function loadLeagueContext(provider, leagueId, userId, weekOverride = null) {
  const league = await provider.getLeague(leagueId);
  if (!league) return null;

  // Layer any user-set playoff-structure override onto the detected config.
  const poOverride = readPlayoffSettings(leagueId);
  if (poOverride) {
    if (poOverride.divisionWinnerPriority != null) league.divisionWinnerPriority = poOverride.divisionWinnerPriority;
    if (poOverride.playoffReseed != null) league.playoffReseed = poOverride.playoffReseed;
  }

  const [rosters, users, state] = await Promise.all([
    provider.getRosters(leagueId),
    provider.getUsers(leagueId),
    provider.getSeasonState(),
  ]);

  const usersByOwner = new Map(users.map((u) => [u.ownerId, u]));
  const teams = rosters.map((r) => {
    const owner = r.ownerId ? usersByOwner.get(r.ownerId) : null;
    return {
      ...r,
      /* `?? 'Unmanaged team'` collapsed two different facts into one label. A
         team can have an owner whose name we cannot honestly print (ESPN hands
         back a machine handle for accounts that never set a display name), and
         that team is managed - it just has nobody to name. Only a team with no
         owner record at all is unmanaged. */
      ownerName: owner ? owner.ownerName ?? null : 'Unmanaged team',
      teamName: owner?.teamName ?? `Roster ${r.rosterId}`,
      avatarUrl: owner?.avatarUrl ?? null,
      isUser:
        userId !== null &&
        userId !== undefined &&
        (r.ownerId === userId || (r.coOwners ?? []).includes(userId)),
    };
  });

  // Use the week the caller already resolved (so the pricing cache key and this
  // context can never disagree about which week to sim); otherwise resolve it here.
  // advanceWeekIfComplete rolls to the next week the moment the current week's games
  // are all final, instead of waiting ~a day for Sleeper/ESPN to bump state.week.
  const week = weekOverride ?? advanceWeekIfComplete(resolvePricingWeek(league, state));

  const matchups = await provider.getMatchups(leagueId, week);

  // If we've rolled past a week the provider hasn't settled into the win/loss record
  // yet (the Mon-night -> Tue window: week done, records still 0-0, state.week not yet
  // bumped), that week is still in the sim's "remaining" set but has no grid rows. Fetch
  // its final matchups so its actual points can be PINNED, keeping the standings correct
  // (otherwise it would score as zeros and re-inflate playoff odds). Usually one week.
  const gamesRecorded = Math.max(0, ...teams.map((t) => {
    const r = t.record;
    if (!r) return NaN;
    const g = (r.wins ?? 0) + (r.losses ?? 0) + (r.ties ?? 0);
    return Number.isFinite(g) ? g : NaN;
  }));
  const priorFinalMatchups = {};
  if (Number.isFinite(gamesRecorded)) {
    for (let w = gamesRecorded + 1; w < week; w += 1) {
      try { priorFinalMatchups[w] = await provider.getMatchups(leagueId, w); } catch { /* skip */ }
    }
  }

  const rosteredIds = [...new Set(teams.flatMap((t) => t.players))];
  const players = withByeWeeks(await provider.getPlayerCatalog(rosteredIds));

  // real draft (when complete): picks feed the computed Draft Wrapped
  let draftPicks = null;
  try {
    const drafts = await provider.getDrafts(leagueId);
    const done = drafts.find((d) => d.status === 'complete');
    if (done) {
      draftPicks = await provider.getDraftPicks(done.draftId);
    }
  } catch {
    draftPicks = null;
  }

  return {
    league,
    teams,
    week,
    matchups,
    priorFinalMatchups,
    players,
    state,
    draftPicks,
    seasonState: computeSeasonState(state, league),
    anchors: SEASON_ANCHORS,
  };
}

// A provider built WITHOUT a request, for the scheduled repricer. ESPN uses the
// creds saved on connect (espnProvider falls back to the cred store when the
// header creds are null); Sleeper needs none.
export function buildHeadlessProvider(providerKind, season, actAs = null) {
  if (providerKind === 'espn') {
    return createEspnProvider({
      season: seasonParam(season),
      espnS2: null,
      swid: null,
      actAs,
    });
  }
  return sleeperProvider;
}

// Replace a roster catalog's injury flag (from the league DB, which is stale and
// PERSISTS a week-1 injury into later weeks) with the FRESH ESPN injury designation,
// so the badge shows the player's TRUE current status (Zay Flowers "Questionable",
// A.J. Brown "IR") and the projection stays honest. For each player:
//   - on the current ESPN report -> use that designation (Out/Questionable/Doubtful/IR/PUP)
//   - not on the report          -> clear a stale out/ir flag (he's active again)
//                                   (leave a non-out/ir stale value alone as a fallback)
// playerDistribution now defers its out/ir zero to the injury-aware weekly grid, so a
// returning player (grid: 0 while out, real once back) is never stranded at 0.0 by the
// designation. Only reconcile when the scrape returned data, so a failed/empty scrape
// never wholesale-rewrites real flags. `statuses` is the fresh ESPN designation map.
// Mutates in place.
export function reconcileInjuryFlags(players, statuses) {
  if (!players || !statuses || statuses.size === 0) return players;
  for (const p of Object.values(players)) {
    const fresh = getInjuryStatus(p.name, p.team, statuses);
    if (fresh != null) {
      p.injuryStatus = fresh;
    } else {
      const stale = (p?.injuryStatus ?? '').toLowerCase();
      if (stale === 'out' || stale === 'ir') p.injuryStatus = null;
    }
  }
  return players;
}

// Build + price a league's lines (shared by the /lines route and the 6h
// scheduler). getLeaguePricing caches 60s, so the scheduler always recomputes.
// Assemble the full pricing context (league + rosters + schedule + adjusted
// projections + any final-game locks). Shared by the cached static price and the
// live overlay so the two never build a different context.
async function assembleLeagueCtx(provider, leagueId, userId, overlay, finalTeams, weekOverride = null) {
  const ctx = await loadLeagueContext(provider, leagueId, userId, weekOverride);
  if (!ctx) throw new Error('league_not_found');

  const lastWeek = Math.min((ctx.league.playoffWeekStart ?? 15) + 2, 18);
  const scheduleWeeks = await cached(`agg:schedule:${leagueId}`, 24 * 60 * 60_000, async () => {
    const all = [];
    for (let week = 1; week <= lastWeek; week += 1) {
      all.push({ week, matchups: await provider.getMatchups(leagueId, week) });
    }
    return all;
  });

  let liveProjections;
  try {
    const adjusted = await getAdjustedProjections(scoringSuffix(ctx.league?.scoringFamily));
    if (adjusted && adjusted.matched > 0) liveProjections = adjusted;
  } catch (err) {
    console.error('[pricing] adjusted projections failed; using snapshot', err);
  }
  // Only apply the scoreboard's "game final" locks when the scoreboard is on the SAME
  // week we're pricing. After a week rolls over, the priced week advances to the next
  // week while the scoreboard still shows the prior week's games as final -- applying
  // those "final" flags to the new week's matchup feed (which has 0 points, unplayed)
  // would lock EVERY player to 0 (the "everyone shows 0.0 / FINAL in week 2" bug). When
  // the weeks disagree, skip these locks; the projection grid + pinPlayedCurrentWeek +
  // priorFinalMatchups already handle the played/unplayed split correctly.
  const sbWeek = getCurrentNflWeek();
  const liveLocks = (sbWeek == null || sbWeek === ctx.week)
    ? buildLiveLocks(ctx.matchups, ctx.players, finalTeams)
    : {};

  // Reconcile the roster catalog's injury flag (from the league DB, which is often
  // stale and PERSISTS a week-1 injury into later weeks -- the "Zay Flowers projects
  // 0.0 in week 2 though he's due back 9/20" bug) against the FRESH ESPN injury
  // report. playerDistribution() blanket-zeroes any player flagged out/ir for EVERY
  // week, so a stale flag silently kills a returning player's whole rest-of-season.
  // If the current ESPN report does NOT rule a flagged player out, clear the stale
  // flag so the (injury-aware) projection grid drives instead -- it already zeroes the
  // weeks he'll actually miss and projects the weeks he returns. Only reconcile when
  // the scrape returned data, so a failed/empty scrape never wholesale-clears real
  // out flags (players genuinely out this week stay in ruledOut and keep their flag).
  try {
    await awaitNflInjuries();
    reconcileInjuryFlags(ctx.players, getInjuryStatuses());
  } catch (err) {
    console.error('[pricing] injury reconciliation failed; using catalog flags', err);
  }

  // Teams whose game has KICKED OFF (in progress or final). A player on one of these
  // is LOCKED for movement, so the start/sit + waiver recommenders must not suggest
  // benching/starting/adding/dropping him (you can't move a player who's already
  // playing or done). Only applied when the scoreboard is on the priced week -- same
  // guard as the score locks above, so a rolled-over week never freezes the new lineup.
  const lockedTeams = (sbWeek == null || sbWeek === ctx.week) ? getLockedNflTeams() : new Set();

  return { ...ctx, catalog: ctx.players, scheduleWeeks, overlay, projections: liveProjections, liveLocks, lockedTeams };
}

export async function computeLeaguePricing(provider, leagueId, userId, overlay = null) {
  // Cheap, non-blocking read of which NFL teams' games are final (empty outside a
  // live regular-season game window). Folded into the cache key so a newly-final
  // game busts the price and re-locks those players.
  const finalTeams = getFinalNflTeams();
  const liveSig = finalTeamsSignature();
  // Kicked-off ('in'|'post') team set, folded into the key too so the swap/waiver
  // recommendations re-price the instant a game starts and its players lock out of
  // the candidate pools (finalTeamsSignature alone only moves when a game goes FINAL).
  const lockSig = lockedTeamsSignature();
  // Resolve the fantasy week UP FRONT (both reads are provider-cached, so this is
  // cheap) and fold it into the cache key AND the built context. Without the week
  // in the key, a preseason week-1 price and a rollover-lag lastScoredWeek price
  // could share one cache slot and be served interchangeably - the title-odds flip
  // (~12% <-> ~6%, from a remaining week being dropped from the sim).
  let week = null;
  try {
    const [league, state] = await Promise.all([
      provider.getLeague(leagueId),
      provider.getSeasonState(),
    ]);
    if (league && state) week = advanceWeekIfComplete(resolvePricingWeek(league, state));
  } catch {
    // Fall back to letting the context resolve the week itself (key omits it).
  }
  return getLeaguePricing(
    () => assembleLeagueCtx(provider, leagueId, userId, overlay, finalTeams, week),
    `${leagueId}:${userId}:${overlayHash(overlay)}:${liveSig}:${lockSig}:${playoffSettingsSignature(leagueId)}:w${week ?? '-'}`,
  );
}

/**
 * Compute ONE league's live overlay for the current game state: each team's live
 * distribution from the game clock + points so far, closed-form matchup win%, and
 * simulateSeasonLive futures off a cached baseline. Returns null off-season.
 */
export async function computeLeagueLiveOverlay(provider, leagueId, userId, gameState) {
  const finalTeams = getFinalNflTeams();
  const ctx = await assembleLeagueCtx(provider, leagueId, userId, null, finalTeams);
  const inputs = buildLiveProjectionInputs(ctx);
  if (!inputs) return null; // no projections (off-season)

  // Baseline signature: recomputes when projections, week, any lineup, or playoff
  // settings change. Stable while a game plays, so it's reused every 30s cycle.
  // .sort() so the baseline cache key is independent of the provider's team order
  // (matches the seed hash, which is now order-independent) - otherwise the cache
  // misses every cycle and re-simulates the season.
  const rosterSig = ctx.teams.map((t) => `${t.rosterId}:${(t.starters ?? []).join('-')}`).sort().join('|');
  const sig = `${inputs.version}:${ctx.week}:${rosterSig}:${playoffSettingsSignature(leagueId)}`;
  const baseline = getBaseline(leagueId, sig, () =>
    computeSeasonBaseline({
      league: ctx.league, teams: ctx.teams, scheduleWeeks: ctx.scheduleWeeks, week: ctx.week,
      projectionMap: inputs.projectionMap, catalog: ctx.catalog, slotLabels: inputs.slotLabels,
      seed: inputs.seed, sims: LIVE_SIMS, priorFinalMatchups: ctx.priorFinalMatchups,
    }),
  );

  // Per-player points so far (from the week's matchups) and fraction of game left
  // (from the player's NFL team's live game state; default 1 = not started).
  const pointsByPlayer = {};
  for (const m of ctx.matchups ?? []) Object.assign(pointsByPlayer, m.playersPoints ?? {});
  const ruledOut = getRuledOut();
  const fFor = (id) => {
    const p = ctx.catalog?.[id];
    // Ruled OUT -> f = 0, which makes livePlayerScore lock the player to their
    // current points with ZERO variance - identical to a finished game, but for
    // one player. So their score is a fixed constant in the matchup line AND in
    // every futures sim (buildLiveTeamDistribution sums per-player mean/variance;
    // a 0-variance player never varies across the thousands of iterations).
    if (p && isRuledOut(p.name, p.team, ruledOut)) return 0;
    const team = normalizeTeam(p?.team);
    const st = team ? gameState.get(team) : null;
    return st ? st.f : 1;
  };
  const live = { pointsForPlayer: (id) => pointsByPlayer[id] ?? 0, fForPlayer: fFor };
  return priceLiveOverlay(ctx, inputs, live, baseline);
}

/**
 * One live cycle (driven by the 30s loop while live mode is on): one shared
 * scoreboard read, then recompute + store an overlay for every registered league.
 */
async function runLiveCycle() {
  // One shared scoreboard read (game clock/final teams) + one shared injuries read
  // (ruled-out players) for the whole batch, in parallel.
  await Promise.all([awaitNflGameState(), awaitNflInjuries()]);
  const gameState = getNflGameState();
  const registry = readRegistry();
  for (const leagueId of Object.keys(registry)) {
    const { userId, provider, season } = registry[leagueId] ?? {};
    try {
      const providerObj = buildHeadlessProvider(provider, season);
      const overlay = await computeLeagueLiveOverlay(providerObj, leagueId, userId ?? null, gameState);
      if (overlay) setOverlay(leagueId, overlay);
    } catch (err) {
      console.error(`[live] ${leagueId} overlay failed:`, err?.message ?? err);
    }
    // Yield to the event loop between leagues. Each league's season sim is
    // synchronous; pricing many leagues back-to-back blocks the loop long enough
    // that the platform health check can time out and RESTART the instance (which
    // silently wipes live mode). setImmediate lets health checks + client requests
    // be served between leagues, so a big batch degrades to "slower" not "crash".
    await new Promise((resolve) => setImmediate(resolve));
  }
}
registerCycle(runLiveCycle);

/**
 * Admin-only: force a LIVE reprice of every registered league. Reads the NFL
 * scoreboard fresh, locks any player whose game is final into the current week,
 * then re-sims (matchup + playoff + title) and records a line-history point.
 * Meant to be pressed after each game wave concludes. Staggered so a big batch
 * doesn't spike CPU.
 */
apiRouter.post('/admin/reprice', async (req, res, next) => {
  try {
    const expected = (process.env.ADMIN_PASSWORD ?? 'olympus-admin').trim();
    if ((req.get('x-admin-password') ?? '').trim() !== expected) {
      res.status(401).json({ error: 'unauthorized', message: 'Wrong admin password.' });
      return;
    }
    // Dynamic import avoids a static api.js <-> scheduler.js circular dependency.
    const { repriceAllLeagues } = await import('../scheduler.js');
    // stamp:false -> live numbers update everywhere, but the futures title/playoff
    // charts stay on the 6h line-history cadence (they only chart matters).
    const summary = await repriceAllLeagues({ live: true, staggerMs: 250, stamp: false });
    res.json({ ok: true, ...summary, finalTeams: [...getFinalNflTeams()] });
  } catch (err) {
    next(err);
  }
});

/**
 * Admin-only: turn LIVE mode on/off. ON starts a 30s loop that scrapes the NFL
 * scoreboard once and refreshes every league's live matchup win% + futures; OFF
 * stops the loop and clears overlays so the app reverts to the static price. Flip
 * it ON before a game window, OFF after.
 */
apiRouter.post('/admin/live', (req, res) => {
  const expected = (process.env.ADMIN_PASSWORD ?? 'olympus-admin').trim();
  if ((req.get('x-admin-password') ?? '').trim() !== expected) {
    res.status(401).json({ error: 'unauthorized', message: 'Wrong admin password.' });
    return;
  }
  const on = req.body?.on === true || req.body?.on === 'true';
  res.json(setLiveMode(on));
});

/** Public: is live mode on right now (so the client knows to poll ~30s). */
apiRouter.get('/live/status', (_req, res) => {
  res.json(liveStatus());
});

/**
 * Playoff-structure settings for a league: what we detected + the effective values
 * (detected + any user override). Lets the UI show and edit the settings the sim
 * uses for seeding, so a user can correct them when we can't detect them.
 */
apiRouter.get('/league/:leagueId/playoff-settings', async (req, res, next) => {
  try {
    const provider = getProvider(req);
    const league = await provider.getLeague(req.params.leagueId);
    if (!league) {
      res.status(404).json({
        error: 'league_not_found',
        message:
          "We couldn't find that league on this account. Reconnect it and try again.",
      });
      return;
    }
    const override = readPlayoffSettings(req.params.leagueId);
    const divisions = league.divisions ?? null;
    const hasDivisions = (divisions ?? 0) >= 2;
    // Effective values (override wins; else detected; else engine default).
    const divisionWinnerPriority = hasDivisions
      ? (override?.divisionWinnerPriority ?? true) // default ON with divisions
      : null;
    const playoffReseed = override?.playoffReseed ?? league.playoffReseed ?? false;
    res.json({
      divisions,
      hasDivisions,
      divisionWinnerPriority,
      playoffReseed,
      detected: { playoffReseed: league.playoffReseed ?? null },
      override: override ?? null,
    });
  } catch (err) {
    next(err);
  }
});

apiRouter.post('/league/:leagueId/playoff-settings', async (req, res, next) => {
  try {
    const body = req.body ?? {};
    const patch = {};
    if ('divisionWinnerPriority' in body) patch.divisionWinnerPriority = body.divisionWinnerPriority;
    if ('playoffReseed' in body) patch.playoffReseed = body.playoffReseed;
    const saved = writePlayoffSettings(req.params.leagueId, patch);
    res.json({ ok: true, override: saved });
  } catch (err) {
    next(err);
  }
});

/** Everything one league needs to render: league, teams, week matchups, players. */
/**
 * The league that replaced this one.
 *
 * Sleeper gives a league a new id every season and threads them together with
 * previous_league_id, so a dynasty league connected last year keeps answering
 * for ever with last year's rosters. Nothing errors; it is a healthy response
 * about the wrong year. This walks the chain the other way: of the leagues
 * this user is in THIS season, which one traces back to the one they have
 * connected.
 *
 * Answers with a reason rather than a bare null, because the two ways of
 * finding nothing need different things said to the user: a league whose
 * commissioner has not rolled it over yet is not the same as one we failed to
 * look for.
 */
apiRouter.get('/league/:leagueId/successor', async (req, res, next) => {
  try {
    const result = await findSuccessorLeague(
      getProvider(req),
      req.params.leagueId,
      req.query.userId,
    );
    if (result.reason === 'league_not_found') {
      res.status(404).json({
        error: 'league_not_found',
        message: 'That league is no longer on Sleeper.',
      });
      return;
    }
    res.json(result);
  } catch (error) {
    next(error);
  }
});

apiRouter.get('/league/:leagueId/bootstrap', leagueLimit, async (req, res, next) => {
  try {
    const provider = getProvider(req);
    const ctx = await loadLeagueContext(
      provider,
      req.params.leagueId,
      req.query.userId ?? null,
    );

    if (!ctx) {
      res.status(404).json({
        error: 'league_not_found',
        message: 'That league does not exist or is no longer available on Sleeper.',
      });
      return;
    }

    res.json({ ...ctx, players: ctx.players, lastUpdated: Date.now() });

    const key = `${provider.providerId}:${req.params.leagueId}`;
    if (!autoHarvested.has(key)) {
      autoHarvested.add(key);
      runScoutingHarvest({
        provider: provider.providerId,
        leagueId: req.params.leagueId,
        season: req.query.season,
        espnS2: req.get('x-espn-s2') || null,
        swid: req.get('x-espn-swid') || null,
      }).catch((error) => {
        if (error.message !== 'scouting_store_unconfigured') {
          console.error('[scouting] background harvest failed', error);
        }
      });
    }
  } catch (error) {
    next(error);
  }
});

// Per-player scoring distribution for a week: an over/under ladder (floor->ceiling in
// 0.5-pt rungs, each with P(exceeds)/P(falls short)) plus a probability histogram, all
// off the SAME split-normal the matchup sims draw from. Powers the League tab's
// "click a player -> see his lines" panel. week defaults to the league's priced week.
apiRouter.get('/league/:leagueId/player/:playerId/distribution', leagueLimit, async (req, res, next) => {
  try {
    const provider = getProvider(req);
    const finalTeams = getFinalNflTeams();
    const ctx = await assembleLeagueCtx(provider, req.params.leagueId, req.query.userId ?? null, null, finalTeams);
    if (!ctx) {
      res.status(404).json({ available: false, reason: 'league_not_found' });
      return;
    }
    const prepared = prepareLeagueCtx(ctx);
    if (!prepared) {
      res.json({ available: false, reason: 'no_projections' });
      return;
    }
    const { projectionMap, catalog, week } = prepared;
    const wk = Number.isFinite(Number(req.query.week)) ? Number(req.query.week) : week;
    const playerId = String(req.params.playerId);
    const dist = playerScoreDistribution(playerId, projectionMap, catalog?.[playerId], wk);
    res.set('Cache-Control', 'no-store');
    res.json({ ...dist, week: wk, playerId, name: catalog?.[playerId]?.name ?? playerId });
  } catch (error) {
    next(error);
  }
});

apiRouter.post('/scouting/harvest', async (req, res, next) => {
  try {
    const ownerUserId = await getRequestUserId(req);
    if (!ownerUserId) {
      res.status(401).json({ error: 'unauthorized', message: 'Sign in before harvesting scouting reports.' });
      return;
    }

    const leagueId = req.body?.leagueId ?? req.query.leagueId;
    if (!leagueId) {
      res.status(400).json({
        error: 'missing_league_id',
        message: 'That request arrived without a league. Reload and try again.',
      });
      return;
    }

    const result = await runScoutingHarvest({
      provider: providerName(req),
      leagueId,
      season: req.body?.season ?? req.query.season,
      espnS2: req.get('x-espn-s2') || null,
      swid: req.get('x-espn-swid') || null,
    });

    res.json({
      ok: true,
      provider: result.provider,
      leagueId: result.leagueId,
      eventCount: result.eventCount,
      readCount: result.readCount,
      report: result.report,
      reads: result.reads,
      scheduler: { available: false, note: 'No existing scheduled-job convention is present; use this route for refreshes.' },
    });
  } catch (error) {
    if (!scoutingError(res, error)) next(error);
  }
});

apiRouter.get('/scouting/league/:leagueId', async (req, res, next) => {
  try {
    const provider = getProvider(req);
    const ownerUserId = await getRequestUserId(req);
    const ctx = await loadLeagueContext(provider, req.params.leagueId, req.query.userId ?? null);
    if (!ctx) {
      res.status(404).json({
        error: 'league_not_found',
        message:
          "We couldn't find that league on this account. Reconnect it and try again.",
      });
      return;
    }

    const [reads, edits] = await Promise.all([
      getScoutingReads({ provider: provider.providerId, leagueId: req.params.leagueId }),
      getScoutingEdits({ ownerUserId, leagueId: req.params.leagueId }),
    ]);
    const readsByManager = new Map(reads.map((read) => [read.manager_key, read]));
    const editsByManager = new Map(edits.map((edit) => [edit.manager_key, edit]));
    const identity = new Map(
      ctx.teams.map((team) => [team.ownerId ?? `vacant:${team.rosterId}`, team]),
    );

    res.json([...identity.keys()].map((managerKey) => {
      const team = identity.get(managerKey) ?? {};
      const ownedManagerKey = String(managerKey).startsWith('vacant:') ? null : managerKey;
      const effective = mergeReadAndEdit(
        ownedManagerKey ? readsByManager.get(ownedManagerKey) : null,
        ownedManagerKey ? editsByManager.get(ownedManagerKey) : null,
        ownedManagerKey ? computeRosterNeeds(ownedManagerKey, ctx) : null,
      );
      return {
        ...effective,
        manager_key: ownedManagerKey ?? managerKey,
        provider: provider.providerId,
        league_id: req.params.leagueId,
        manager: {
          manager_key: managerKey,
          name: team.ownerName ?? 'Manager',
          team_name: team.teamName ?? 'Team',
          roster_id: team.rosterId ?? null,
          avatar_url: team.avatarUrl ?? null,
          record: team.record
            ? `${team.record.wins}-${team.record.losses}${team.record.ties ? `-${team.record.ties}` : ''}`
            : '0-0',
        },
      };
    }));
  } catch (error) {
    if (!scoutingError(res, error)) next(error);
  }
});

apiRouter.put('/scouting/edits/:leagueId/:managerKey', async (req, res, next) => {
  try {
    const ownerUserId = await getRequestUserId(req);
    if (!ownerUserId) {
      res.status(401).json({ error: 'unauthorized', message: 'Sign in before editing scouting reports.' });
      return;
    }

    const saved = await upsertScoutingEdit({
      ownerUserId,
      leagueId: req.params.leagueId,
      managerKey: req.params.managerKey,
      overrides: req.body?.overrides ?? {},
      untouchables: req.body?.untouchables ?? [],
      favoriteTeam: req.body?.favorite_team ?? req.body?.favoriteTeam ?? null,
      negotiationStyle: req.body?.negotiation_style ?? req.body?.negotiationStyle ?? null,
      notes: req.body?.notes ?? null,
    });

    res.json({ ok: true, edit: saved });
  } catch (error) {
    if (!scoutingError(res, error)) next(error);
  }
});

apiRouter.get('/scouting/league/:leagueId/superlatives', async (req, res, next) => {
  try {
    const provider = getProvider(req);
    const ctx = await loadLeagueContext(provider, req.params.leagueId, req.query.userId ?? null);
    if (!ctx) {
      res.status(404).json({
        error: 'league_not_found',
        message:
          "We couldn't find that league on this account. Reconnect it and try again.",
      });
      return;
    }
    const managerKeys = new Set(ctx.teams.map((team) => team.ownerId).filter(Boolean));
    const reads = await getScoutingReads({ provider: provider.providerId, leagueId: req.params.leagueId });
    res.json({ superlatives: computeSuperlatives(reads.filter((read) => managerKeys.has(read.manager_key))) });
  } catch (error) {
    if (!scoutingError(res, error)) next(error);
  }
});

/** Engine-priced lines for a league (requires an active projection import). */
apiRouter.get('/league/:leagueId/lines', leagueLimit, async (req, res, next) => {
  try {
    const provider = getProvider(req);
    const { leagueId } = req.params;
    const userId = req.query.userId ?? null;
    const overlay = parseOverlayHeader(req);

    const pricing = await computeLeaguePricing(provider, leagueId, userId, overlay);

    if (pricing.available) {
      recordPricing(leagueId, pricing);
      // Remember this league so the 6h scheduler keeps its charts fed.
      registerLeague(leagueId, {
        userId,
        provider: req.query.provider === 'espn' ? 'espn' : 'sleeper',
        season: req.query.season ?? null,
      });
    }

    // Live mode: overlay live matchup win% + live futures onto the RESPONSE only
    // (line history above stays on the static/6h price). No-op when live is off or
    // this league has no overlay yet.
    const served =
      pricing.available && isLiveOn()
        ? mergeLiveOverlay(pricing, getOverlay(leagueId))
        : pricing;

    res.json(
      served.available
        ? { ...served, titleHistory: readTitleHistory(leagueId) }
        : served,
    );
  } catch (error) {
    next(error);
  }
});

/** Price a proposed trade for both sides (Market). */
apiRouter.post('/league/:leagueId/trade', async (req, res, next) => {
  try {
    const provider = getProvider(req);
    const { leagueId } = req.params;
    const { userId, partnerRosterId, give = [], get = [], traits = {} } = req.body ?? {};
    const overlay = TRADE_OVERLAY;

    // Same context the hub's odds are priced on (live final-game locks, fresh
    // injury flags, schedule, projections).
    const ctx = await assembleLeagueCtx(provider, leagueId, userId, overlay, getFinalNflTeams());
    const userRosterId = ctx.teams.find((t) => t.isUser)?.rosterId ?? null;

    res.json(
      priceTrade(ctx, {
        userRosterId,
        partnerRosterId: Number(partnerRosterId),
        give,
        get,
        traits,
      }),
    );
  } catch (error) {
    next(error);
  }
});

/**
 * ESPN "set optimal lineup" (WRITE). confirm:false previews the exact moves;
 * confirm:true APPLIES them to the real ESPN team. ESPN has no dry-run, so an
 * applied move is live -- the client always previews and asks first, and this
 * only ever fires on an explicit user confirmation. ESPN-only.
 */
const LINEUP_SLOT_UI = { 0: 'QB', 2: 'RB', 4: 'WR', 6: 'TE', 16: 'D/ST', 17: 'K', 23: 'FLEX', 3: 'RB/WR', 5: 'W/R/T', 7: 'SUPERFLEX', 20: 'Bench' };

/**
 * Compute the optimal-lineup moves for the user's team and, when confirm is
 * true, apply them via the provider. Shared by the /set-lineup endpoint and the
 * autopilot sweep. Read-first: a write only happens on confirm AND when the
 * lineup is actually sub-optimal. Returns a plain result; throws provider
 * errors (with .status) for the caller to map.
 */
async function setLineupFor(provider, leagueId, userId, confirm) {
  if (typeof provider.setLineup !== 'function' || typeof provider.getTeamLineup !== 'function') {
    return { available: false, reason: 'unsupported_provider' };
  }
  const ctxBase = await loadLeagueContext(provider, leagueId, userId);
  if (!ctxBase) return { available: false, reason: 'league_not_found' };
  const userTeam = ctxBase.teams.find((t) => t.isUser);
  if (!userTeam) return { available: false, reason: 'team_not_found' };

  let liveProjections;
  try {
    const adjusted = await getModelProjections(scoringSuffix(ctxBase.league?.scoringFamily));
    if (adjusted && adjusted.matched > 0) liveProjections = adjusted;
  } catch (err) {
    console.error('[set-lineup] projections failed; using snapshot', err);
  }
  const active = liveProjections ?? getActiveProjections();
  const projectionMap = new Map((active?.projections ?? []).map((p) => [p.playerId, p]));
  const catalog = ctxBase.players;
  const week = ctxBase.week;
  const slotLabels = (ctxBase.league.rosterPositions ?? []).filter((p) => !['BN', 'IR', 'TAXI'].includes(p));

  const rosterSlots = await provider.getTeamLineup(leagueId, userTeam.rosterId);
  if (!rosterSlots) return { available: false, reason: 'roster_not_found' };
  const optimal = optimalAssign(userTeam.players, slotLabels, projectionMap, catalog, week);

  // Never move a player whose NFL game has already kicked off -- ESPN rejects it
  // and it would fail the whole transaction.
  const locked = getLockedNflTeams();
  const lockedIds = new Set(
    rosterSlots
      .filter((rs) => locked.has(String(catalog[rs.id]?.team ?? '').toUpperCase()))
      .map((rs) => String(rs.id)),
  );
  const { moves, readable } = computeLineupMoves(rosterSlots, optimal, lockedIds);
  const summary = readable.map((m) => ({
    name: m.name,
    from: LINEUP_SLOT_UI[m.from] ?? `slot ${m.from}`,
    to: LINEUP_SLOT_UI[m.to] ?? `slot ${m.to}`,
    benched: m.benched,
  }));

  if (!confirm) return { available: true, applied: false, moves: summary, count: moves.length };
  if (moves.length === 0) return { available: true, applied: false, reason: 'already_optimal', moves: [], count: 0 };
  await provider.setLineup(leagueId, userTeam.rosterId, week, moves);
  return { available: true, applied: true, moves: summary, count: moves.length };
}

/**
 * Autopilot sweep: for every league that opted in, build an ESPN provider from
 * the STORED cookies and apply the optimal lineup. Read-first, so a write only
 * fires when the lineup is actually sub-optimal (and never for a locked player).
 * Records each result for the audit; stale cookies (401) disable the opt-in and
 * flag for re-link. Scheduled hourly from index.js.
 */
export async function runAutopilotSweep() {
  const entries = listEnabledAutopilot();
  for (const entry of entries) {
    try {
      const provider = createEspnProvider({ season: seasonParam(entry.season), actAs: entry.userId });
      const result = await setLineupFor(provider, entry.leagueId, entry.userId, true);
      setAutopilot(entry.leagueId, entry.userId, {
        lastRun: Date.now(),
        lastResult: {
          at: Date.now(),
          applied: Boolean(result.applied),
          count: result.count ?? 0,
          moves: result.moves ?? [],
          reason: result.reason ?? (result.applied ? null : 'no_change'),
        },
      });
      if (result.applied) console.log(`[autopilot] ${entry.leagueId}: set ${result.count} move(s)`);
    } catch (err) {
      // No login of HIS on file yet (only a league-mate's): pause, stay enabled;
      // it resumes the next time he opens the app and his own login is saved.
      const needsOwn = err?.message === 'espn_creds_not_yours';
      const stale = err?.status === 401 && !needsOwn;
      setAutopilot(entry.leagueId, entry.userId, {
        ...(stale ? { enabled: false } : {}),
        lastRun: Date.now(),
        lastResult: {
          at: Date.now(),
          applied: false,
          reason: needsOwn ? 'needs_own_login' : stale ? 'creds_stale_relink' : (err?.message ?? 'error'),
        },
      });
      console.error(`[autopilot] ${entry.leagueId} failed: ${err?.message}`);
    }
  }
}

apiRouter.post('/league/:leagueId/set-lineup', async (req, res, next) => {
  try {
    const { leagueId } = req.params;
    const { userId, confirm = false } = req.body ?? {};
    rememberOwnEspnCreds(req, leagueId);
    const provider = getProvider(req, userId);
    const result = await setLineupFor(provider, leagueId, userId, confirm);
    res.status(result.available ? 200 : 400).json(result);
  } catch (error) {
    if (error?.status) {
      res.status(error.status === 401 ? 401 : 502)
        .json({ available: false, reason: error.message, detail: error.detail ?? null });
      return;
    }
    next(error);
  }
});

/**
 * Link THIS manager's own ESPN login to the league (the hub's "Link my ESPN
 * login" button). The normal connect flow never asks for a login when the
 * server can already read the league with a league-mate's, so a manager could
 * never hand over his own. Body: { espnS2, swid, userId } read by the ESPN
 * connector from his browser. Refuses a different account than his team's and
 * checks the login really reads the league before saving it under him.
 */
apiRouter.post('/league/:leagueId/espn-link', async (req, res, next) => {
  try {
    const { leagueId } = req.params;
    const { espnS2, swid, userId } = req.body ?? {};
    if (!espnS2 || !swid) { res.json({ linked: false, reason: 'no_session' }); return; }
    if (userId && normSwid(swid) !== normSwid(userId)) { res.json({ linked: false, reason: 'different_account' }); return; }
    let result;
    try {
      result = await espnConnect({ season: seasonParam(req.query.season), leagueId, espnS2, swid });
    } catch (err) {
      res.json({ linked: false, reason: 'espn_rejected', detail: err?.message ?? null });
      return;
    }
    if (!result) { res.json({ linked: false, reason: 'league_not_found' }); return; }
    saveEspnCreds(leagueId, { espnS2, swid });
    res.json({ linked: true, yourRosterId: result.yourRosterId ?? null });
  } catch (error) {
    next(error);
  }
});

/** Autopilot opt-in: read the current state (enabled + last sweep result). */
apiRouter.get('/league/:leagueId/autopilot', (req, res) => {
  rememberOwnEspnCreds(req, req.params.leagueId);
  const entry = getAutopilot(req.params.leagueId, req.query.userId ?? null);
  res.json({
    enabled: Boolean(entry?.enabled),
    lastRun: entry?.lastRun ?? null,
    lastResult: entry?.lastResult ?? null,
    canWrite: canWriteFor(req, req.params.leagueId, req.query.userId ?? null),
  });
});

/** Autopilot opt-in: give (or revoke) reign to auto-set the optimal lineup. ESPN
 *  only, and only when we hold the league's cookies to act with. */
apiRouter.post('/league/:leagueId/autopilot', (req, res) => {
  const { leagueId } = req.params;
  const { userId, enabled } = req.body ?? {};
  rememberOwnEspnCreds(req, leagueId);
  // Only with THIS manager's own login on file: never a league-mate's.
  if (enabled && !getEspnCredsFor(leagueId, userId)) {
    res.status(400).json({ ok: false, reason: 'no_espn_creds' });
    return;
  }
  const entry = setAutopilot(leagueId, userId ?? null, { enabled: Boolean(enabled), season: seasonParam(undefined) });
  res.json({ enabled: Boolean(entry.enabled) });
});

/* ── Trade sender ────────────────────────────────────────────────────────────
 * Standing rules per league -> a background scan of each allowed manager, one at
 * a time, exactly as clicking that manager in the Trade tab scans him (in a
 * worker thread, so the site stays responsive) -> suggested offers on the hub ->
 * "Send on ESPN" behind an explicit confirm.
 *
 * When: every sweep tick checks the projections fingerprint. A new push starts a
 * quiet period; once nothing new has landed for SENDER_QUIET_MS the league is
 * rescanned (so a position-by-position rerun triggers ONE scan, after the last
 * position). SENDER_EVERY_MS is the recurring backstop. */
const SENDER_QUIET_MS = 30 * 60_000;
const SENDER_EVERY_MS = 3 * 60 * 60_000;
const SENDER_TRADEABLE = ['QB', 'RB', 'WR', 'TE'];
const senderScanning = new Set();

/** The league context every trade endpoint sims on (schedule + live projections). */
async function buildTradeCtx(provider, leagueId, userId) {
  // Exactly the analyzer's context (which is the hub's pricing context).
  return assembleLeagueCtx(provider, leagueId, userId, null, getFinalNflTeams());
}

// Open roster spots ESPN is holding for this manager's pending offers: each
// pending trade that adds bodies net of its own drops reserves that many.
function reservedSlotsOf(entry) {
  return (entry?.sent ?? [])
    .filter((r) => r.state === 'pending')
    .reduce((n, r) => n + Math.max(0, (r.get?.length ?? 0) - (r.give?.length ?? 0) - (r.drops?.length ?? 0)), 0);
}

// A package's identity: same partner + same players both ways = same offer.
const offerKey = (s) =>
  `${s.partnerRosterId}|${s.give.map((p) => p.id).sort().join('+')}|${s.get.map((p) => p.id).sort().join('+')}`;

function sanitizeSenderSettings(raw = {}) {
  const ids = (v) => (Array.isArray(v) ? v.map(String).slice(0, 60) : []);
  const positions = (v) => (Array.isArray(v) ? v.filter((p) => SENDER_TRADEABLE.includes(p)) : []);
  const pts = (v, fallback) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.max(0, Math.min(100, n)) : fallback;
  };
  return {
    partners: (Array.isArray(raw.partners) ? raw.partners : []).map(Number).filter(Number.isFinite),
    giveAllow: ids(raw.giveAllow),
    protect: ids(raw.protect),
    givePositions: positions(raw.givePositions),
    getPositions: positions(raw.getPositions),
    minYouDelta: pts(raw.minYouDelta, DEFAULT_SENDER_SETTINGS.minYouDelta),
    maxPartnerLoss: pts(raw.maxPartnerLoss, DEFAULT_SENDER_SETTINGS.maxPartnerLoss),
    mode: raw.mode === 'auto' ? 'auto' : 'suggest',
    // Offers auto-sent per rolling 7 days; null/blank = unlimited.
    autoCap: raw.autoCap === null || raw.autoCap === '' || raw.autoCap === undefined
      ? null
      : Math.max(0, Math.min(100, Math.round(Number(raw.autoCap)) || 0)),
  };
}

/**
 * Offers already out, re-priced by this scan. If one no longer clears the
 * user's minimum gain (X): with Trade autopilot on, withdraw it on ESPN (as
 * him); otherwise flag it for him to decide. The partner side is his call, so
 * only the user's own gain is checked.
 */
async function applyRecheck(leagueId, userId, entry, rechecked) {
  if (!rechecked.length) return;
  const minYou = Number(entry.settings?.minYouDelta ?? 0);
  const auto = entry.settings?.mode === 'auto' && entry.enabled;
  const provider = auto ? buildHeadlessProvider('espn', entry.season, userId) : null;
  const patches = {};
  for (const r of rechecked) {
    if (r.youDelta == null) continue;
    const below = r.youDelta < minYou;
    const patch = { recheck: { at: Date.now(), youDelta: r.youDelta, partnerDelta: r.partnerDelta }, belowRules: below };
    if (below && auto) {
      try {
        await provider.cancelTrade(leagueId, entry.lastScan?.userRosterId, entry.lastScan?.week, r.espnTransactionId);
        Object.assign(patch, { state: 'canceled', closedAt: Date.now(), closedBy: 'autopilot_value_dropped' });
        console.log(`[trade-sender] ${leagueId}: withdrew ${r.espnTransactionId} (now ${r.youDelta}% < ${minYou}%)`);
      } catch (err) {
        console.error(`[trade-sender] ${leagueId}: withdraw ${r.espnTransactionId} failed: ${err?.message}`);
      }
    }
    patches[r.espnTransactionId] = patch;
  }
  if (Object.keys(patches).length) updateSentOffers(leagueId, userId, patches);
}

/** Scan one league's allowed managers and store the offers that clear the rules. */
async function scanTradeSender(leagueId, userId, reason) {
  const key = senderKey(leagueId, userId);
  if (senderScanning.has(key)) return false;
  const entry = getTradeSender(leagueId, userId);
  if (!entry) return false;
  senderScanning.add(key);
  let scanned = false;
  const t0 = Date.now();
  const fingerprint = getProjectionsMeta()?.fingerprint ?? null;
  try {
    const provider = buildHeadlessProvider(entry.provider ?? 'espn', entry.season);
    const ctx = await buildTradeCtx(provider, String(leagueId), entry.userId);
    const userTeam = ctx.teams.find((t) => t.isUser);
    if (!userTeam) throw new Error('team_not_found');
    const s = entry.settings;
    const partnerRosterIds = ctx.teams
      .filter((t) => !t.isUser && (!s.partners.length || s.partners.includes(t.rosterId)))
      .map((t) => t.rosterId);
    const pendingOut = (entry.sent ?? []).filter((r) => r.state === 'pending' && r.espnTransactionId);
    const { suggestions, perManager, rechecked } = await runTradeScan({
      // Only the plain-data fields the sim reads cross the thread boundary.
      ctx: {
        league: ctx.league, teams: ctx.teams, week: ctx.week, catalog: ctx.catalog,
        scheduleWeeks: ctx.scheduleWeeks, overlay: null, projections: ctx.projections, matchups: ctx.matchups,
        liveLocks: ctx.liveLocks, priorFinalMatchups: ctx.priorFinalMatchups,
      },
      partnerRosterIds,
      sender: { ...s, reservedSlots: reservedSlotsOf(entry) },
      recheck: pendingOut.map((r) => ({
        espnTransactionId: r.espnTransactionId,
        partnerRosterId: r.partnerRosterId,
        give: r.give.map((p) => p.id),
        get: r.get.map((p) => p.id),
        userDrops: (r.drops ?? []).map((p) => p.id),
      })),
    });
    await applyRecheck(leagueId, userId, entry, rechecked ?? []);
    // An offer already sent keeps its "sent" marker across rescans.
    const sentById = new Map((entry.sent ?? []).map((r) => [r.offerId, r]));
    const offers = suggestions.map((sug) => {
      const id = offerKey(sug);
      const sent = sentById.get(id);
      return { ...sug, id, sent: sent ? { at: sent.at, espnTransactionId: sent.espnTransactionId, state: sent.state ?? 'pending' } : null };
    });
    setTradeSender(leagueId, userId, {
      suggestions: offers,
      lastScan: {
        at: Date.now(), reason, fingerprint, ms: Date.now() - t0, week: ctx.week,
        userRosterId: userTeam.rosterId, managers: perManager.length, perManager, error: null,
      },
    });
    console.log(`[trade-sender] ${key}: ${offers.length} offer(s) from ${perManager.length} manager(s) in ${Date.now() - t0}ms (${reason})`);
    scanned = true;
  } catch (err) {
    const stale = err?.status === 401;
    setTradeSender(leagueId, userId, {
      lastScan: {
        ...(entry.lastScan ?? {}), at: Date.now(), reason, fingerprint, ms: Date.now() - t0,
        error: stale ? 'creds_stale_relink' : String(err?.message ?? err),
      },
    });
    console.error(`[trade-sender] ${key} scan failed: ${err?.message}`);
  } finally {
    senderScanning.delete(key);
  }
  if (scanned) {
    try {
      await autoSendOffers(leagueId, userId);
    } catch (err) {
      console.error(`[trade-sender] ${key} auto-send failed: ${err?.message}`);
    }
    try {
      await refreshIncoming(leagueId, userId);
    } catch (err) {
      console.error(`[trade-sender] ${key} incoming refresh failed: ${err?.message}`);
    }
  }
  return true;
}

/** Scheduled from index.js every few minutes; scans leagues whose turn it is. */
export async function runTradeSenderSweep() {
  let meta = getProjectionsMeta();
  try {
    meta = noteProjectionsFingerprint(projectionsFingerprint());
  } catch (err) {
    console.error('[trade-sender] fingerprint failed', err);
  }
  const now = Date.now();
  // Projections landed recently: more positions may still be on the way. Wait.
  if (meta?.changedAt && now - meta.changedAt < SENDER_QUIET_MS) return;
  // Every manager who uses the trade sender gets fresh suggestions in the
  // background (user 2026-09-26), autopilot or not. Only SENDING is autopilot-only
  // (autoSendOffers checks the mode). Skip anyone waiting on an accepted trade.
  for (const entry of listTradeSenders()) {
    if (entry.awaitingTrade) continue;
    const last = entry.lastScan;
    const reason = !last?.at
      ? 'first'
      : meta?.fingerprint && last.fingerprint !== meta.fingerprint
        ? 'projections_updated'
        : now - last.at >= SENDER_EVERY_MS ? 'recurring' : null;
    if (reason) await scanTradeSender(entry.leagueId, entry.userId, reason); // one at a time
  }
}

/* ── The trade board ────────────────────────────────────────────────────
   The Trades tab's open question, answered from a scan that already ran.
   Every manager who has opened the tab gets a board: every other manager
   scanned on the sender's per-manager search with no rules at all (any
   player, any position, any shape), keeping every deal that lifts their
   title odds. The client applies its own limits. Same worker, same sim
   count, same context as the finder and the analyzer, so a board deal
   prices exactly as the analyzer prices it. */
const BOARD_EVERY_MS = 3 * 60 * 60_000;
const BOARD_RULES = {
  partners: [], giveAllow: [], getAllow: [], protect: [],
  givePositions: [], getPositions: [],
  minYouDelta: 0,
  // Keep everything that helps the manager; the client decides what the other
  // side may give up. 100 points is "no limit" to a title probability.
  maxPartnerLoss: 100,
  reservedSlots: 0,
};
const boardScanning = new Set();

async function scanTradeBoard(leagueId, userId, reason) {
  const key = boardKey(leagueId, userId);
  if (boardScanning.has(key)) return false;
  const entry = getTradeBoard(leagueId, userId);
  if (!entry) return false;
  boardScanning.add(key);
  const t0 = Date.now();
  const fingerprint = getProjectionsMeta()?.fingerprint ?? null;
  try {
    const provider = buildHeadlessProvider(entry.provider ?? 'sleeper', entry.season);
    const ctx = await buildTradeCtx(provider, String(leagueId), entry.userId);
    const userTeam = ctx.teams.find((t) => t.isUser);
    if (!userTeam) throw new Error('team_not_found');
    if (!ctx.projections) throw new Error('no_projections');
    const partnerRosterIds = ctx.teams.filter((t) => !t.isUser).map((t) => t.rosterId);
    const { suggestions, perManager } = await runTradeScan({
      ctx: {
        league: ctx.league, teams: ctx.teams, week: ctx.week, catalog: ctx.catalog,
        scheduleWeeks: ctx.scheduleWeeks, overlay: null, projections: ctx.projections, matchups: ctx.matchups,
        liveLocks: ctx.liveLocks, priorFinalMatchups: ctx.priorFinalMatchups,
      },
      partnerRosterIds,
      sender: BOARD_RULES,
    });
    setTradeBoard(leagueId, userId, {
      suggestions,
      lastScan: {
        at: Date.now(), reason, fingerprint, ms: Date.now() - t0, week: ctx.week,
        projectionsVersion: ctx.projections?.version ?? null,
        managers: perManager.length, perManager, error: null,
      },
    });
    console.log(`[trade-board] ${key}: ${suggestions.length} deal(s) from ${perManager.length} manager(s) in ${Date.now() - t0}ms (${reason})`);
    return true;
  } catch (err) {
    setTradeBoard(leagueId, userId, {
      lastScan: {
        ...(entry.lastScan ?? {}), at: Date.now(), reason, fingerprint, ms: Date.now() - t0,
        error: String(err?.message ?? err),
      },
    });
    console.error(`[trade-board] ${key} scan failed: ${err?.message}`);
    return false;
  } finally {
    boardScanning.delete(key);
  }
}

/** Scheduled with the sender's sweep: every registered board whose turn it is. */
export async function runTradeBoardSweep() {
  const meta = getProjectionsMeta();
  const now = Date.now();
  if (meta?.changedAt && now - meta.changedAt < SENDER_QUIET_MS) return;
  for (const entry of listTradeBoards(now)) {
    const last = entry.lastScan;
    const reason = !last?.at
      ? 'first'
      : meta?.fingerprint && last.fingerprint !== meta.fingerprint
        ? 'projections_updated'
        : now - last.at >= BOARD_EVERY_MS ? 'recurring' : null;
    if (reason) await scanTradeBoard(entry.leagueId, entry.userId, reason); // one at a time
  }
}

/** The board as it stands. Registers the manager, and starts the first scan. */
apiRouter.get('/league/:leagueId/trade-board', async (req, res, next) => {
  try {
    const { leagueId } = req.params;
    const userId = req.query.userId ? String(req.query.userId) : null;
    if (!userId) { res.status(400).json({ error: 'bad_request', message: 'userId is required.' }); return; }
    rememberOwnEspnCreds(req, leagueId);
    const entry = registerTradeBoard(leagueId, {
      userId,
      provider: providerName(req),
      season: req.query.season ? String(req.query.season) : null,
    });
    const key = boardKey(leagueId, userId);
    if (!entry.lastScan?.at && !boardScanning.has(key)) void scanTradeBoard(leagueId, userId, 'first');
    res.set('Cache-Control', 'no-store');
    res.json({
      available: true,
      suggestions: entry.suggestions ?? [],
      lastScan: entry.lastScan ?? null,
      scanning: boardScanning.has(key) || !entry.lastScan?.at,
    });
  } catch (error) {
    next(error);
  }
});

/** "Scan again": a fresh scan now, whatever the schedule says. */
apiRouter.post('/league/:leagueId/trade-board/scan', (req, res) => {
  const { leagueId } = req.params;
  const userId = req.body?.userId ? String(req.body.userId) : null;
  if (!userId) { res.status(400).json({ error: 'bad_request', message: 'userId is required.' }); return; }
  rememberOwnEspnCreds(req, leagueId);
  registerTradeBoard(leagueId, { userId, provider: providerName(req), season: req.body?.season ? String(req.body.season) : null });
  const key = boardKey(leagueId, userId);
  if (!boardScanning.has(key)) void scanTradeBoard(leagueId, userId, 'requested');
  res.json({ scanning: true });
});

/** Settings, latest offers and the pickers' choices (my players, the managers). */
apiRouter.get('/league/:leagueId/trade-sender', async (req, res, next) => {
  try {
    const { leagueId } = req.params;
    const userId = req.query.userId ? String(req.query.userId) : null;
    rememberOwnEspnCreds(req, leagueId);
    const entry = getTradeSender(leagueId, userId);
    const provider = getProvider(req);
    const ctx = await loadLeagueContext(provider, leagueId, userId);
    if (!ctx) { res.status(404).json({ reason: 'league_not_found' }); return; }
    const me = ctx.teams.find((t) => t.isUser);
    const myPlayers = (me?.players ?? [])
      .map((id) => ({ id: String(id), name: ctx.players[id]?.name ?? String(id), position: ctx.players[id]?.position ?? null }))
      .filter((p) => SENDER_TRADEABLE.includes(p.position));
    const managers = ctx.teams
      .filter((t) => !t.isUser)
      .map((t) => ({ rosterId: t.rosterId, teamName: t.teamName, ownerName: t.ownerName }));
    // Bye weeks attached at READ time to every player the panel shows, so offers
    // saved before byes existed (or never repriced) still show them.
    const withBye = (list) => (Array.isArray(list) ? list.map((pl) => (pl && typeof pl === 'object'
      ? { ...pl, bye: pl.bye ?? ctx.players?.[pl.id]?.byeWeek ?? null } : pl)) : list);
    const withByes = (o) => (o ? {
      ...o,
      ...(o.give ? { give: withBye(o.give) } : {}),
      ...(o.get ? { get: withBye(o.get) } : {}),
      ...(Array.isArray(o.drops) ? { drops: withBye(o.drops) } : {}),
      ...(o.drops && !Array.isArray(o.drops) ? { drops: {
        ...o.drops,
        you: withBye(o.drops.you ?? []),
        youLater: withBye(o.drops.youLater ?? []),
        partner: withBye(o.drops.partner ?? []),
      } } : {}),
    } : o);
    res.json({
      enabled: Boolean(entry?.enabled),
      settings: entry?.settings ?? DEFAULT_SENDER_SETTINGS,
      suggestions: (entry?.suggestions ?? []).map(withByes),
      lastScan: entry?.lastScan ?? null,
      scanning: senderScanning.has(senderKey(leagueId, userId)),
      canSend: providerName(req) === 'espn' && canWriteFor(req, leagueId, userId),
      provider: providerName(req),
      sentOffers: (entry?.sent ?? []).slice(0, 20).map(withByes),
      awaitingTrade: entry?.awaitingTrade ?? null,
      autoSend: entry?.autoSend ?? null,
      incoming: (entry?.incoming ?? []).map(withByes),
      responseReady: TRADE_RESPONSE_CONFIRMED,
      dropSendReady: TRADE_DROP_CONFIRMED,
      myPlayers,
      managers,
    });
  } catch (error) {
    next(error);
  }
});

/** Save the rules and/or the on-off switch. Turning it on (or changing rules) rescans. */
apiRouter.post('/league/:leagueId/trade-sender', (req, res) => {
  const { leagueId } = req.params;
  const { userId, enabled, settings } = req.body ?? {};
  rememberOwnEspnCreds(req, leagueId);
  const patch = {
    provider: providerName(req),
    season: seasonParam(req.query.season),
  };
  if (enabled !== undefined) patch.enabled = Boolean(enabled);
  if (settings) patch.settings = sanitizeSenderSettings(settings);
  // ONE switch (Trade autopilot): mode 'auto' = background scans + auto-send;
  // mode 'suggest' = nothing in the background (Scan now + manual Send only).
  if (patch.settings?.mode === 'auto') {
    // Auto-send writes to ESPN as this manager: only with his own login on file.
    if (providerName(req) !== 'espn' || !canWriteFor(req, leagueId, userId)) {
      res.status(400).json({ ok: false, reason: 'no_espn_creds' });
      return;
    }
    patch.enabled = true;
  } else if (patch.settings?.mode === 'suggest') {
    patch.enabled = false;
  }
  const entry = setTradeSender(leagueId, userId ?? null, patch);
  // New rules make the stored offers stale; rescan in the background.
  if (settings || patch.enabled) void scanTradeSender(leagueId, userId ?? null, settings ? 'settings_changed' : 'enabled');
  res.json({ enabled: Boolean(entry.enabled), settings: entry.settings, scanning: true });
});

/** "Scan now": kick a background scan; the client polls GET for the result. */
apiRouter.post('/league/:leagueId/trade-sender/scan', (req, res) => {
  const { leagueId } = req.params;
  const userId = req.body?.userId ?? null;
  if (!getTradeSender(leagueId, userId)) {
    setTradeSender(leagueId, userId, { provider: providerName(req), season: seasonParam(req.query.season) });
  }
  const already = senderScanning.has(senderKey(leagueId, userId));
  if (!already) void scanTradeSender(leagueId, userId, 'manual');
  res.json({ scanning: true, already });
});

/**
 * Send one suggested offer to the partner on ESPN, as `userId` (his own login).
 * Shared by the hub's Send button (mode 'manual', after an explicit confirm) and
 * auto-send (mode 'auto', the user's standing opt-in). Re-verifies both rosters
 * still hold every player (and every drop) before the real write. Returns
 * { sent, reason?, espnTransactionId?, netAdd }; provider errors throw.
 */
async function sendOfferFor(provider, leagueId, userId, offerId, mode) {
  if (typeof provider.proposeTrade !== 'function') return { sent: false, reason: 'unsupported_provider' };
  const entry = getTradeSender(leagueId, userId);
  const offer = (entry?.suggestions ?? []).find((s) => s.id === offerId);
  if (!offer) return { sent: false, reason: 'offer_gone' };
  if (offer.sent) return { sent: false, reason: 'already_sent' };
  if (entry.awaitingTrade) return { sent: false, reason: 'trade_pending_processing' };
  const myDrops = offer.drops?.you ?? [];
  if (myDrops.length && !TRADE_DROP_CONFIRMED) return { sent: false, reason: 'drop_format_pending' };

  const myRosterId = entry.lastScan?.userRosterId;
  const idMap = await provider.getEspnIdMap(leagueId, { fresh: true });
  // Both rosters must still hold every player in the package (a waiver move or
  // another trade since the scan makes the offer invalid).
  const leg = (players, fromTeamId, toTeamId) => players.map((p) => {
    const hit = idMap.get(String(p.id));
    return hit && hit.teamId === fromTeamId ? { playerId: hit.espnId, type: 'TRADE', fromTeamId, toTeamId } : null;
  });
  const items = [
    ...leg(offer.give, myRosterId, offer.partnerRosterId),
    ...leg(offer.get, offer.partnerRosterId, myRosterId),
  ];
  const dropIds = myDrops.map((p) => {
    const hit = idMap.get(String(p.id));
    return hit && hit.teamId === myRosterId ? hit.espnId : null;
  });
  if (myRosterId == null || items.some((it) => it === null) || dropIds.some((d) => d === null)) {
    return { sent: false, reason: 'roster_changed' };
  }
  const EXPIRES_DAYS = 2;
  const result = await provider.proposeTrade(leagueId, myRosterId, entry.lastScan.week, items, { expiresInDays: EXPIRES_DAYS, drops: dropIds });
  const record = {
    at: Date.now(),
    offerId,
    partnerRosterId: offer.partnerRosterId,
    partnerName: offer.partnerName,
    give: offer.give,
    get: offer.get,
    youDelta: offer.youDelta,
    partnerDelta: offer.partnerDelta,
    drops: myDrops,
    espnTransactionId: result?.id ?? null,
    status: result?.status ?? null,
    state: 'pending',
    expiresAt: Date.now() + EXPIRES_DAYS * 24 * 60 * 60_000,
    mode,
  };
  logSentOffer(leagueId, userId, record);
  const fresh = getTradeSender(leagueId, userId);
  setTradeSender(leagueId, userId, {
    suggestions: (fresh?.suggestions ?? []).map((s) =>
      s.id === offerId ? { ...s, sent: { at: record.at, espnTransactionId: record.espnTransactionId, state: 'pending' } } : s),
  });
  // Net-add = the offer now holds one of the manager's open spots on ESPN.
  const netAdd = offer.get.length - offer.give.length - myDrops.length > 0;
  return { sent: true, espnTransactionId: record.espnTransactionId, status: record.status, netAdd };
}

/** Provider errors from a send, worded as reasons the hub can show. */
function mapSendError(error) {
  const rosterFull = /TRAN_ROSTER_LIMIT_EXCEEDED/.test(String(error?.detail ?? ''));
  return {
    sent: false,
    reason: error?.message === 'espn_creds_not_yours' ? 'needs_own_login'
      : error?.status === 401 ? 'creds_stale_relink'
        : rosterFull ? 'roster_reserved' : String(error?.message ?? 'error'),
    detail: error?.detail ?? null,
  };
}

/** Send one suggested offer to the partner on ESPN. A real write: confirm only. */
apiRouter.post('/league/:leagueId/trade-sender/send', async (req, res, next) => {
  try {
    const { leagueId } = req.params;
    const { offerId, userId = null, confirm = false } = req.body ?? {};
    rememberOwnEspnCreds(req, leagueId);
    if (!confirm) { res.json({ sent: false, reason: 'confirm_required' }); return; }
    const result = await sendOfferFor(getProvider(req, userId), leagueId, userId, offerId, 'manual');
    // The other suggestions need the drop ESPN will now demand: rescan.
    if (result.netAdd) void scanTradeSender(leagueId, userId, 'offer_sent');
    res.json(result);
  } catch (error) {
    if (error?.status) {
      res.json(mapSendError(error));
      return;
    }
    next(error);
  }
});

/**
 * Auto-send (the trade sender's autopilot): runs after every scan for a manager
 * whose mode is 'auto'. Sends the best offers that cleared his X/Y, best first,
 * as HIM, within his weekly cap. Never resends a package already sent (even a
 * declined one) and keeps at most one pending offer per partner. After an offer
 * that adds a body it stops and rescans, so the next offers carry the drop ESPN
 * will demand for the spot it now holds; that scan ends here again.
 */
async function autoSendOffers(leagueId, userId) {
  const entry = getTradeSender(leagueId, userId);
  const s = entry?.settings;
  if (!entry?.enabled || s?.mode !== 'auto' || entry.awaitingTrade) return;
  if ((entry.provider ?? 'espn') !== 'espn') return;
  const at = Date.now();
  if (!getEspnCredsFor(leagueId, userId)) {
    setTradeSender(leagueId, userId, { autoSend: { at, sent: 0, reason: 'needs_own_login' } });
    return;
  }
  const provider = buildHeadlessProvider('espn', entry.season, userId);
  const { offers, remaining } = autoSendCandidates(entry, at);
  let budget = remaining;
  const results = [];
  let rescan = false;
  let stopReason = remaining === 0 ? 'weekly_cap' : null;
  for (const offer of offers) {
    if (budget <= 0) { stopReason = 'weekly_cap'; break; }
    let r;
    try {
      r = await sendOfferFor(provider, leagueId, userId, offer.id, 'auto');
    } catch (err) {
      r = mapSendError(err);
    }
    results.push({ offerId: offer.id, partnerName: offer.partnerName, sent: r.sent, reason: r.reason ?? null });
    if (r.reason === 'needs_own_login' || r.reason === 'creds_stale_relink') { stopReason = r.reason; break; }
    if (!r.sent) continue;
    budget -= 1;
    console.log(`[trade-sender] ${leagueId}: auto-sent offer to ${offer.partnerName} (${r.espnTransactionId})`);
    if (r.netAdd) { rescan = true; break; }
  }
  const sentNow = results.filter((r) => r.sent).length;
  setTradeSender(leagueId, userId, {
    autoSend: { at, sent: sentNow, reason: stopReason, results: results.slice(0, 10) },
  });
  if (rescan) void scanTradeSender(leagueId, userId, 'offer_sent');
}

/** Withdraw one of our pending offers on ESPN. */
apiRouter.post('/league/:leagueId/trade-sender/cancel', async (req, res, next) => {
  try {
    const { leagueId } = req.params;
    const { espnTransactionId, userId = null } = req.body ?? {};
    rememberOwnEspnCreds(req, leagueId);
    const provider = getProvider(req, userId);
    const entry = getTradeSender(leagueId, userId);
    const record = (entry?.sent ?? []).find((r) => r.espnTransactionId === espnTransactionId);
    if (typeof provider.cancelTrade !== 'function' || !record || record.state !== 'pending') {
      res.json({ canceled: false, reason: record ? 'not_pending' : 'offer_gone' });
      return;
    }
    await provider.cancelTrade(leagueId, entry.lastScan?.userRosterId, entry.lastScan?.week, espnTransactionId);
    updateSentOffers(leagueId, userId, { [espnTransactionId]: { state: 'canceled', closedAt: Date.now(), closedBy: 'user' } });
    res.json({ canceled: true });
  } catch (error) {
    if (error?.status) {
      res.json({ canceled: false, reason: error.status === 401 ? 'creds_stale_relink' : error.message, detail: error.detail ?? null });
      return;
    }
    next(error);
  }
});

/**
 * Offer watcher (index.js, every 5 min). For every league with an offer out:
 * read ESPN's transaction feed + a fresh roster and classify each pending offer
 * (tradeWatch.classifyOffer). The moment one is ACCEPTED, cancel every other
 * pending offer (each was simulated against the pre-trade roster, so two
 * acceptances could stack into a trade nobody evaluated) and hold the sender
 * until the accepted trade actually processes; then rescan on the new roster.
 */
export async function runTradeWatcher() {
  for (const entry of listWatchedTradeSenders()) {
    const { leagueId, userId } = entry;
    const myTeamId = entry.lastScan?.userRosterId;
    const week = entry.lastScan?.week ?? null;
    try {
      // Acts (cancels) as THIS manager only; reads may use any linked login.
      const provider = buildHeadlessProvider('espn', entry.season, userId);
      if (typeof provider.getTradeActivity !== 'function') continue;
      const periods = week ? [week, week + 1] : [];
      const [activity, roster] = await Promise.all([
        provider.getTradeActivity(leagueId, periods),
        provider.getEspnIdMap(leagueId, { fresh: true }),
      ]);

      const patches = {};
      const stateOf = (r) => patches[r.espnTransactionId]?.state ?? r.state;
      let accepted = null;
      for (const record of entry.sent ?? []) {
        const isAwaited = entry.awaitingTrade && record.espnTransactionId === entry.awaitingTrade.espnTransactionId;
        if (record.state !== 'pending' && !isAwaited) continue;
        const verdict = classifyOffer(record, activity, roster, myTeamId);
        if (verdict.state !== record.state || verdict.espnStatus !== (record.espnStatus ?? null)) {
          patches[record.espnTransactionId] = {
            state: verdict.state,
            espnStatus: verdict.espnStatus,
            ...(verdict.state !== 'pending' ? { closedAt: Date.now() } : {}),
          };
        }
        if (!accepted && !isAwaited && (verdict.state === 'accepted' || verdict.state === 'processed')) {
          accepted = { record, verdict };
        }
      }

      let awaitingTrade = entry.awaitingTrade ?? null;
      let rescan = false;
      if (accepted && !awaitingTrade) {
        // Pull every OTHER still-pending offer before a second acceptance lands.
        for (const other of entry.sent ?? []) {
          if (other === accepted.record || stateOf(other) !== 'pending') continue;
          try {
            await provider.cancelTrade(leagueId, myTeamId, week, other.espnTransactionId);
            patches[other.espnTransactionId] = { state: 'canceled', closedAt: Date.now(), closedBy: 'watcher_after_accept' };
          } catch (err) {
            console.error(`[trade-watch] ${leagueId}: cancel ${other.espnTransactionId} failed: ${err?.message}`);
          }
        }
        await declineOtherIncoming(leagueId, userId, provider);
        console.log(`[trade-watch] ${leagueId}: offer ${accepted.record.espnTransactionId} ${accepted.verdict.state}; others pulled + incoming declined`);
        if (accepted.verdict.state === 'processed') rescan = true; // already on the roster
        else awaitingTrade = { offerId: accepted.record.offerId, espnTransactionId: accepted.record.espnTransactionId, since: Date.now() };
      } else if (awaitingTrade && awaitingTrade.kind !== 'incoming') {
        const awaited = (entry.sent ?? []).find((r) => r.espnTransactionId === awaitingTrade.espnTransactionId);
        const st = awaited ? stateOf(awaited) : 'processed';
        // Processed (rosters moved) or reversed (veto/decline): the hold ends either way.
        if (st === 'processed' || st === 'declined' || st === 'canceled' || st === 'expired') {
          rescan = true;
          awaitingTrade = null;
        }
      }

      if (Object.keys(patches).length) updateSentOffers(leagueId, userId, patches);
      const tradeTypes = {};
      for (const t of activity) {
        if (!/TRADE/i.test(t.type ?? '')) continue;
        const k = `${t.type}:${t.status}`;
        tradeTypes[k] = (tradeTypes[k] ?? 0) + 1;
      }
      setTradeSender(leagueId, userId, {
        awaitingTrade,
        // Suggestions were priced on the pre-trade roster: drop them once a deal lands.
        ...(accepted ? { suggestions: [] } : {}),
        lastWatch: { at: Date.now(), read: activity.length, tradeTypes, error: null },
      });
      if (rescan) void scanTradeSender(leagueId, userId, 'trade_processed');
    } catch (err) {
      const stale = err?.status === 401;
      setTradeSender(leagueId, userId, { lastWatch: { at: Date.now(), error: stale ? 'creds_stale_relink' : String(err?.message ?? err) } });
      console.error(`[trade-watch] ${leagueId} failed: ${err?.message}`);
    }
  }
}

/** Watcher diagnostics: this league's trade activity as ESPN reports it. Only
 *  for the linked account (userId must match the stored SWID). */
apiRouter.get('/league/:leagueId/trade-sender/activity', async (req, res, next) => {
  try {
    const { leagueId } = req.params;
    const creds = getEspnCreds(leagueId);
    const norm = normSwid;
    // Read with THIS manager's own login when linked (only members of a trade see
    // its players), else any linked login.
    const own = getEspnCredsFor(leagueId, req.query.userId);
    const provider = own
      ? createEspnProvider({ season: seasonParam(req.query.season), espnS2: own.espnS2, swid: own.swid })
      : buildHeadlessProvider('espn', seasonParam(req.query.season));
    // Gate: the caller must own a team in this league (by their SWID).
    const ctx = creds ? await loadLeagueContext(provider, leagueId, req.query.userId ?? null) : null;
    const myTeam = ctx?.teams.find((t) => t.isUser) ?? null;
    if (!myTeam) {
      res.status(403).json({ reason: 'forbidden' });
      return;
    }
    // Whose ESPN login does the server act with? Writes (lineups, offers) carry it.
    const credsOwner = ctx.teams.find((t) => t.ownerId && norm(t.ownerId) === norm(creds.swid))
      ?? ctx.teams.find((t) => (t.coOwners ?? []).some((o) => norm(o) === norm(creds.swid)))
      ?? null;
    const week = Number(req.query.week) || getTradeSender(leagueId, req.query.userId ?? null)?.lastScan?.week || null;
    const activity = await provider.getTradeActivity(leagueId, week ? [week - 1, week, week + 1].filter((w) => w >= 1) : []);
    res.json({
      credsMatchUser: Boolean(getEspnCredsFor(leagueId, req.query.userId)),
      credsTeam: credsOwner ? { rosterId: credsOwner.rosterId, teamName: credsOwner.teamName } : null,
      myTeam: { rosterId: myTeam.rosterId, teamName: myTeam.teamName },
      total: activity.length,
      trades: activity.filter((t) => /TRADE/i.test(t.type ?? '')),
    });
  } catch (error) {
    next(error);
  }
});

/* ── Offers sent TO the manager ───────────────────────────────────────────────
 * Same rules as the sender (X, protected players, the analyzer's drops), run on
 * offers other managers propose. Suggest-only by default; with Trade autopilot
 * on, it answers them. Reading needs HIS own login (only members of a trade see
 * its players), so nothing here runs until he has linked it. */
const INCOMING_REPRICE_MS = 30 * 60_000;

/**
 * After ANY acceptance (his offer accepted, or he accepted one): every OTHER
 * offer sent to him is declined. Each was priced on the roster that just
 * changed. Until the decline request is confirmed from a capture, they are
 * flagged for him to decline in ESPN instead.
 */
async function declineOtherIncoming(leagueId, userId, provider, exceptId = null) {
  const entry = getTradeSender(leagueId, userId);
  const updated = [];
  for (const o of entry?.incoming ?? []) {
    if (o.status !== 'pending' || o.id === exceptId) { updated.push(o); continue; }
    if (TRADE_RESPONSE_CONFIRMED && typeof provider.respondToTrade === 'function') {
      try {
        await provider.respondToTrade(leagueId, o.myTeamId, o.week, o.id, 'DECLINE');
        updated.push({ ...o, status: 'declined', handledAt: Date.now(), handledBy: 'after_accept' });
        continue;
      } catch (err) {
        console.error(`[trade-incoming] ${leagueId}: decline ${o.id} after accept failed: ${err?.message}`);
      }
    }
    updated.push({ ...o, staleAfterAccept: true });
  }
  setTradeSender(leagueId, userId, { incoming: updated });
}

/** After we accept an offer: pull our own pending offers and decline every other
 *  offer sent to us (all priced on the pre-trade roster), and hold the sender
 *  until the accepted trade processes. */
async function holdAfterIncomingAccept(leagueId, userId, entry, provider, offer) {
  const patches = {};
  for (const r of entry.sent ?? []) {
    if (r.state !== 'pending' || !r.espnTransactionId) continue;
    try {
      await provider.cancelTrade(leagueId, entry.lastScan?.userRosterId, entry.lastScan?.week, r.espnTransactionId);
      patches[r.espnTransactionId] = { state: 'canceled', closedAt: Date.now(), closedBy: 'accepted_incoming' };
    } catch (err) {
      console.error(`[trade-incoming] ${leagueId}: cancel ${r.espnTransactionId} failed: ${err?.message}`);
    }
  }
  if (Object.keys(patches).length) updateSentOffers(leagueId, userId, patches);
  await declineOtherIncoming(leagueId, userId, provider, offer.id);
  setTradeSender(leagueId, userId, {
    awaitingTrade: { kind: 'incoming', proposalId: offer.id, getIds: offer.get.map((p) => p.id), since: Date.now() },
    suggestions: [],
  });
}

/** Accept or decline one incoming offer on ESPN, as the manager. */
async function respondIncomingFor(provider, leagueId, userId, proposalId, action, handledBy) {
  if (!TRADE_RESPONSE_CONFIRMED) return { done: false, reason: 'response_format_pending' };
  if (typeof provider.respondToTrade !== 'function') return { done: false, reason: 'unsupported_provider' };
  const entry = getTradeSender(leagueId, userId);
  const offer = (entry?.incoming ?? []).find((o) => o.id === proposalId);
  if (!offer || offer.status !== 'pending') return { done: false, reason: 'offer_gone' };
  const myTeamId = offer.myTeamId;
  let dropIds = [];
  if (action === 'ACCEPT') {
    if (entry.awaitingTrade) return { done: false, reason: 'trade_pending_processing' };
    const idMap = await provider.getEspnIdMap(leagueId, { fresh: true });
    dropIds = (offer.drops ?? []).filter((d) => d.week == null).map((d) => {
      const hit = idMap.get(String(d.id));
      return hit && hit.teamId === myTeamId ? hit.espnId : null;
    });
    if (dropIds.some((d) => d === null)) return { done: false, reason: 'roster_changed' };
  }
  await provider.respondToTrade(leagueId, myTeamId, offer.week, proposalId, action, { drops: dropIds });
  const fresh = getTradeSender(leagueId, userId);
  setTradeSender(leagueId, userId, {
    incoming: (fresh?.incoming ?? []).map((o) => (o.id === proposalId
      ? { ...o, status: action === 'ACCEPT' ? 'accepted' : 'declined', handledAt: Date.now(), handledBy }
      : o)),
  });
  if (action === 'ACCEPT') await holdAfterIncomingAccept(leagueId, userId, getTradeSender(leagueId, userId), provider, offer);
  console.log(`[trade-incoming] ${leagueId}: ${action} ${proposalId} (${handledBy})`);
  return { done: true };
}

/**
 * Read + price the offers sent to this manager; with Trade autopilot on, answer
 * them (at most ONE accept per run: an accept changes the roster every other
 * offer was priced on). Runs every 5 min (index.js) and after every scan.
 */
export async function refreshIncoming(leagueId, userId) {
  const entry = getTradeSender(leagueId, userId);
  if (!entry || (entry.provider ?? 'espn') !== 'espn' || !getEspnCredsFor(leagueId, userId)) return;
  const provider = buildHeadlessProvider('espn', entry.season, userId);
  const week = entry.lastScan?.week ?? null;
  const myTeamId = entry.lastScan?.userRosterId ?? null;
  if (myTeamId == null) return; // needs one scan first (resolves his team + week)
  const [activity, idMap] = await Promise.all([
    provider.getTradeActivity(leagueId, week ? [week, week + 1] : []),
    provider.getEspnIdMap(leagueId, { fresh: true }),
  ]);

  // An accepted offer we're waiting on: done once its players are on our roster.
  if (entry.awaitingTrade?.kind === 'incoming') {
    const got = (entry.awaitingTrade.getIds ?? []).every((id) => idMap.get(String(id))?.teamId === myTeamId);
    const vetoed = activity.some((t) => t.relatedTransactionId === entry.awaitingTrade.proposalId && /VETO/i.test(t.type ?? ''));
    if (got || vetoed) {
      setTradeSender(leagueId, userId, { awaitingTrade: null });
      void scanTradeSender(leagueId, userId, 'trade_processed');
      return;
    }
  }

  const live = incomingOffers(activity, myTeamId);
  const byEspn = new Map([...idMap].map(([canon, v]) => [Number(v.espnId), canon]));
  const prev = new Map((entry.incoming ?? []).map((o) => [o.id, o]));
  const now = Date.now();
  // Offers that need (re)pricing; the rest keep their last price.
  const mapped = live.map((o) => ({
    ...o,
    give: o.giveEspn.map((e) => byEspn.get(Number(e)) ?? null),
    get: o.getEspn.map((e) => byEspn.get(Number(e)) ?? null),
  })).filter((o) => !o.give.includes(null) && !o.get.includes(null));
  const toPrice = mapped.filter((o) => {
    const p = prev.get(o.id);
    return !p || p.youDelta == null || now - (p.evaluatedAt ?? 0) > INCOMING_REPRICE_MS;
  });

  let priced = [];
  let ctx = null;
  if (toPrice.length) {
    ctx = await buildTradeCtx(provider, leagueId, userId);
    ({ incomingPriced: priced } = await runTradeScan({
      ctx: {
        league: ctx.league, teams: ctx.teams, week: ctx.week, catalog: ctx.catalog,
        scheduleWeeks: ctx.scheduleWeeks, overlay: null, projections: ctx.projections, matchups: ctx.matchups,
        liveLocks: ctx.liveLocks, priorFinalMatchups: ctx.priorFinalMatchups,
      },
      partnerRosterIds: [],
      sender: {},
      incoming: toPrice.map((o) => ({ id: o.id, partnerRosterId: o.fromTeamId, give: o.give, get: o.get })),
    }));
  }
  const priceById = new Map((priced ?? []).map((p) => [p.id, p]));
  const nameOf = (id) => ctx?.players?.[id]?.name ?? String(id);
  const teamName = (rid) => ctx?.teams?.find((t) => t.rosterId === rid)?.teamName ?? null;

  const liveIds = new Set(mapped.map((o) => o.id));
  const incoming = mapped.map((o) => {
    const p = prev.get(o.id);
    const fresh = priceById.get(o.id);
    const base = {
      id: o.id,
      myTeamId,
      week: ctx?.week ?? week,
      fromTeamId: o.fromTeamId,
      partnerName: teamName(o.fromTeamId) ?? p?.partnerName ?? `Team ${o.fromTeamId}`,
      give: o.give.map((id) => ({ id, name: fresh ? nameOf(id) : p?.give?.find((x) => x.id === id)?.name ?? nameOf(id), bye: ctx?.players?.[id]?.byeWeek ?? p?.give?.find((x) => x.id === id)?.bye ?? null })),
      get: o.get.map((id) => ({ id, name: fresh ? nameOf(id) : p?.get?.find((x) => x.id === id)?.name ?? nameOf(id), bye: ctx?.players?.[id]?.byeWeek ?? p?.get?.find((x) => x.id === id)?.bye ?? null })),
      expirationDate: o.expirationDate,
      status: p?.status ?? 'pending',
      handledAt: p?.handledAt ?? null,
      handledBy: p?.handledBy ?? null,
      staleAfterAccept: p?.staleAfterAccept ?? false,
    };
    const price = fresh
      ? { youDelta: fresh.youDelta, partnerDelta: fresh.partnerDelta, drops: fresh.drops ?? [], evaluatedAt: now }
      : { youDelta: p?.youDelta ?? null, partnerDelta: p?.partnerDelta ?? null, drops: p?.drops ?? [], evaluatedAt: p?.evaluatedAt ?? null };
    const rec = recommendIncoming({ youDelta: price.youDelta, givePlayerIds: o.give }, entry.settings);
    return { ...base, ...price, recommendation: rec.action, reason: rec.reason };
  });
  // Keep our own recent answers visible for two days after the offer leaves the feed.
  const history = (entry.incoming ?? []).filter((o) => !liveIds.has(o.id) && o.handledAt && now - o.handledAt < 2 * 86_400_000);
  setTradeSender(leagueId, userId, { incoming: [...incoming, ...history], lastIncoming: { at: now, live: incoming.length } });

  // Autopilot: answer for him.
  const fresh = getTradeSender(leagueId, userId);
  if (!(fresh.settings?.mode === 'auto' && fresh.enabled) || fresh.awaitingTrade || !TRADE_RESPONSE_CONFIRMED) return;
  const pending = (fresh.incoming ?? []).filter((o) => o.status === 'pending' && o.recommendation && !o.staleAfterAccept);
  const best = pending.filter((o) => o.recommendation === 'accept').sort((a, b) => b.youDelta - a.youDelta)[0];
  try {
    for (const o of pending.filter((x) => x.recommendation === 'decline')) {
      await respondIncomingFor(provider, leagueId, userId, o.id, 'DECLINE', 'autopilot');
    }
    if (best) await respondIncomingFor(provider, leagueId, userId, best.id, 'ACCEPT', 'autopilot');
  } catch (err) {
    console.error(`[trade-incoming] ${leagueId}: autopilot answer failed: ${err?.message}`);
  }
}

/** Every 5 min: offers to every linked ESPN manager who uses the trade sender. */
export async function runIncomingSweep() {
  for (const entry of listTradeSenders()) {
    try {
      await refreshIncoming(entry.leagueId, entry.userId);
    } catch (err) {
      console.error(`[trade-incoming] ${entry.leagueId} failed: ${err?.message}`);
    }
  }
}

/** The hub's Accept / Decline buttons (after an explicit confirm). */
apiRouter.post('/league/:leagueId/trade-sender/respond', async (req, res, next) => {
  try {
    const { leagueId } = req.params;
    const { userId = null, proposalId, action } = req.body ?? {};
    rememberOwnEspnCreds(req, leagueId);
    if (!['ACCEPT', 'DECLINE'].includes(action)) { res.json({ done: false, reason: 'bad_action' }); return; }
    const result = await respondIncomingFor(getProvider(req, userId), leagueId, userId, proposalId, action, 'manual');
    res.json(result);
  } catch (error) {
    if (error?.status) {
      const r = mapSendError(error);
      res.json({ done: false, reason: r.reason, detail: r.detail });
      return;
    }
    next(error);
  }
});

/** Trade analyzer: re-simulate the season with post-trade rosters, both sides. */
apiRouter.post('/league/:leagueId/trade-analyze', async (req, res, next) => {
  try {
    const provider = getProvider(req);
    const { leagueId } = req.params;
    const { userId, partnerRosterId, give = [], get = [], userDrops = null } = req.body ?? {};
    const overlay = TRADE_OVERLAY;

    // Same context the hub's odds are priced on (live final-game locks, fresh
    // injury flags, schedule, projections), so a trade's "before" == the hub.
    const ctx = await assembleLeagueCtx(provider, leagueId, userId, overlay, getFinalNflTeams());
    res.json(analyzeTrade(ctx, { partnerRosterId: Number(partnerRosterId), give, get, userDrops }));
  } catch (error) {
    next(error);
  }
});

/** Sim-based fair counter: the throw-in that best balances the two sides' Δ championship %. */
apiRouter.post('/league/:leagueId/trade-counter', async (req, res, next) => {
  try {
    const provider = getProvider(req);
    const { leagueId } = req.params;
    const { userId, partnerRosterId, give = [], get = [], userDrops = null, target = 0 } = req.body ?? {};
    const overlay = TRADE_OVERLAY;

    // Same context the hub's odds are priced on (live final-game locks, fresh
    // injury flags, schedule, projections), so a trade's "before" == the hub.
    const ctx = await assembleLeagueCtx(provider, leagueId, userId, overlay, getFinalNflTeams());
    res.json(suggestCounter(ctx, { partnerRosterId: Number(partnerRosterId), give, get, userDrops, target }));
  } catch (error) {
    next(error);
  }
});

/**
 * The Trades-tab finder, on the TRADE SENDER's logic. One opposing manager per
 * request (the client walks the managers it was asked for, one at a time), scanned
 * exactly as the sender scans him: the pinned per-manager search at the full
 * analyzer sim count, in the scan worker so the event loop stays free, kept only if
 * the user's title odds rise (by at least `minYouDelta`) and the partner's fall by
 * at most `maxPartnerLoss`, ranked by the user's title gain. No league-wide light
 * sweep and no acceptance model in the selection: every number is the analyzer's.
 *
 * Body: { userId, partnerRosterId, rules: { giveAllow, getAllow, giveMust, getMust,
 * protect, givePositions, getPositions, minYouDelta, maxPartnerLoss }, shapes: [{ give, get }],
 * readsByRoster }. Position pools are "any of these" (every player on that side is from
 * them); giveMust / getMust are players every deal must include (plus anything else);
 * protect are your players never offered.
 */
apiRouter.post('/league/:leagueId/trade-finder', async (req, res, next) => {
  try {
    const provider = getProvider(req);
    const { leagueId } = req.params;
    const { userId } = req.body ?? {};
    const partnerRosterId = Number(req.body?.partnerRosterId);
    if (!Number.isFinite(partnerRosterId)) {
      res.status(400).json({ error: 'bad_request', message: 'partnerRosterId is required.' });
      return;
    }
    const POS = ['QB', 'RB', 'WR', 'TE'];
    const ids = (v) => (Array.isArray(v) ? [...new Set(v.map(String))].slice(0, 60) : []);
    const positions = (v) => (Array.isArray(v) ? [...new Set(v.filter((p) => POS.includes(p)))] : []);
    const r = req.body?.rules ?? {};
    const minYou = Number(r.minYouDelta);
    const maxLoss = Number(r.maxPartnerLoss);
    const maxNet = r.maxNetPointsLoss == null || r.maxNetPointsLoss === '' ? NaN : Number(r.maxNetPointsLoss);
    const sender = {
      giveAllow: ids(r.giveAllow),
      getAllow: ids(r.getAllow),
      // Picked players must be IN every deal (alongside anything else); off-limits never go.
      giveMust: ids(r.giveMust).slice(0, 3),
      getMust: ids(r.getMust).slice(0, 3),
      protect: ids(r.protect),
      givePositions: positions(r.givePositions),
      getPositions: positions(r.getPositions),
      minYouDelta: Number.isFinite(minYou) && minYou > 0 ? minYou : 0,
      ...(Number.isFinite(maxLoss) && maxLoss >= 0 ? { maxPartnerLoss: maxLoss } : {}),
      // "I give up at most N projected points" (net, rest of season); screened before any sim.
      ...(Number.isFinite(maxNet) && maxNet >= 0 ? { maxNetPointsLoss: maxNet } : {}),
    };
    const shapes = (Array.isArray(req.body?.shapes) ? req.body.shapes : [])
      .map((sh) => ({ give: Number(sh?.give), get: Number(sh?.get) }))
      .filter((sh) => sh.give >= 1 && sh.give <= 3 && sh.get >= 1 && sh.get <= 3);
    const readsByRoster = req.body?.readsByRoster ?? {};

    const ctx = await assembleLeagueCtx(provider, leagueId, userId, TRADE_OVERLAY, getFinalNflTeams());
    if (!ctx.teams.some((t) => t.isUser)) { res.json({ available: false, reason: 'team_not_found' }); return; }
    if (!ctx.projections) { res.json({ available: false, reason: 'no_projections' }); return; }

    const build = process.env.RENDER_GIT_COMMIT?.slice(0, 7) ?? 'dev';
    const sig = crypto.createHash('sha1').update(JSON.stringify({ sender, shapes, readsByRoster })).digest('hex').slice(0, 12);
    const key = `agg:trade-finder:${leagueId}:${userId}:${partnerRosterId}:${sig}:${ctx.projections.version}:${build}:${finalTeamsSignature()}`;
    const result = await cached(key, 5 * 60_000, async () => {
      const { suggestions, perManager } = await runTradeScan({
        // Only the plain-data fields the sim reads cross the thread boundary
        // (the same set the background sender hands over).
        ctx: {
          league: ctx.league, teams: ctx.teams, week: ctx.week, catalog: ctx.catalog,
          scheduleWeeks: ctx.scheduleWeeks, overlay: null, projections: ctx.projections, matchups: ctx.matchups,
          liveLocks: ctx.liveLocks, priorFinalMatchups: ctx.priorFinalMatchups,
        },
        partnerRosterIds: [partnerRosterId],
        sender,
        shapes,
        readsByRoster,
      });
      return { available: true, suggestions, debug: perManager?.[0] ?? null };
    });
    res.json(result);
  } catch (error) {
    next(error);
  }
});

/** "Managers you match with": sim-scored trade suggestions (Δ championship % for
 *  both sides). The client applies acceptance + ranks by yourΔc × P(accept). */
apiRouter.post('/league/:leagueId/trade-suggestions', async (req, res, next) => {
  try {
    const provider = getProvider(req);
    const { leagueId } = req.params;
    const { userId } = req.body ?? {};
    const partnerRosterId = req.body?.partnerRosterId != null ? Number(req.body.partnerRosterId) : null;
    const position = ['QB', 'RB', 'WR', 'TE'].includes(req.body?.position) ? req.body.position : null;
    const givePosition = ['QB', 'RB', 'WR', 'TE'].includes(req.body?.givePosition) ? req.body.givePosition : null;
    // Package shape from the finder's ticket: { give, get } sizes, each 1..3.
    const shapeGive = Number(req.body?.shape?.give);
    const shapeGet = Number(req.body?.shape?.get);
    const shape = shapeGive >= 1 && shapeGive <= 3 && shapeGet >= 1 && shapeGet <= 3
      ? { give: shapeGive, get: shapeGet }
      : null;
    const givePlayerIds = Array.isArray(req.body?.givePlayerIds) ? req.body.givePlayerIds.map(String) : [];
    const getPlayerIds = Array.isArray(req.body?.getPlayerIds) ? req.body.getPlayerIds.map(String) : [];
    const overlay = TRADE_OVERLAY;

    // Same context the hub's odds are priced on (live final-game locks, fresh
    // injury flags, schedule, projections), so a trade's "before" == the hub.
    const ctx = await assembleLeagueCtx(provider, leagueId, userId, overlay, getFinalNflTeams());
    const liveProjections = ctx.projections;
    // The sim is expensive but input-stable; cache per league+user+overlay for 2 min.
    const version = liveProjections?.version ?? 'snapshot';
    // Include the deploy commit so a new deploy never serves finder numbers that
    // disagree with the (live) analyzer running the newer code.
    const build = process.env.RENDER_GIT_COMMIT?.slice(0, 7) ?? 'dev';
    // Your saved "read" per manager (friendliness/relationship) drives the accept %,
    // exactly like the Build-a-Trade analyzer. The client sends the reads it has;
    // absent, the scan falls back to neutral (5/5) = an un-scouted read.
    const readsByRoster = req.body?.readsByRoster ?? {};
    const readsSig = Object.entries(readsByRoster).sort()
      .map(([k, v]) => `${k}.${v?.friendliness ?? ''}.${v?.relationship ?? ''}`).join('_');
    const giveSig = [...givePlayerIds].sort().join('+') || 'nogive';
    const getSig = [...getPlayerIds].sort().join('+') || 'noget';
    const shapeSig = shape ? `${shape.give}for${shape.get}` : 'anyshape';
    const key = `agg:trade-suggestions:${leagueId}:${userId}:${partnerRosterId ?? 'all'}:${position ?? 'any'}:${givePosition ?? 'any'}:${shapeSig}:${giveSig}:${getSig}:${version}:${overlay ? 'ov' : 'base'}:${build}:${readsSig}:${finalTeamsSignature()}`;
    const result = await cached(key, 5 * 60_000, async () => suggestTrades(ctx, { maxSim: 20, partnerRosterId, position, givePosition, shape, givePlayerIds, getPlayerIds, readsByRoster }));
    res.json(result);
  } catch (error) {
    next(error);
  }
});

/**
 * Predictor: condition the season on user-chosen results and re-price playoff/title
 * odds for every team. Body: { userId, picks: [{week, matchupId, winnerRosterId,
 * winnerPoints?, loserPoints?}], fast? }. Runs PREDICTOR_SIMS (4k, not the pricing 10k)
 * every time: the seed is constant per league (CRN), so there is no fast-then-refine -
 * an identical pick set quotes identically and changing one pick leaves every other
 * game's draws untouched. `fast` is accepted for client compatibility but ignored.
 * pickSetHash echoes the picks the run used so the client can drop a stale response.
 */
apiRouter.post('/league/:leagueId/predictor', async (req, res, next) => {
  try {
    const provider = getProvider(req);
    const { leagueId } = req.params;
    const { userId, picks = [], bracketPicks = [] } = req.body ?? {};
    const ctx = await assembleLeagueCtx(provider, leagueId, userId, null, getFinalNflTeams());
    res.json(predictSeason(ctx, { picks, bracketPicks, sims: PREDICTOR_SIMS }));
  } catch (error) {
    next(error);
  }
});

/**
 * Week forks: both branches of every matchup in a week (each side's playoff prob now /
 * if-it-wins / if-it-loses) plus each matchup's 0-100 importance and the game of the week.
 * Drives the "This week" fork graphic. Query: userId, week? (defaults to the resolved week).
 * Cached per league/user/week/build/playoff-settings - same inputs as pricing, so an
 * override edit or a new deploy busts it.
 */
apiRouter.get('/league/:leagueId/forks', async (req, res, next) => {
  try {
    const provider = getProvider(req);
    const { leagueId } = req.params;
    const userId = req.query.userId;
    const week = req.query.week != null ? Number(req.query.week) : undefined;
    const ctx = await assembleLeagueCtx(provider, leagueId, userId, null, getFinalNflTeams());
    const build = process.env.RENDER_GIT_COMMIT?.slice(0, 7) ?? 'dev';
    const key = `agg:forks:${leagueId}:${userId}:${week ?? ctx.week ?? '-'}:${build}:${playoffSettingsSignature(leagueId)}`;
    const result = await cached(key, 5 * 60_000, () => weekForks(ctx, week));
    res.json(result);
  } catch (error) {
    next(error);
  }
});

/**
 * Each team's projected points per remaining week (no Monte Carlo - distribution
 * means). Drives the Predictor's per-matchup projection + the override-box default.
 * Each week also carries `byes`: per roster, the would-be starters whose NFL team is
 * off that week (see services/predictorByes.js). `settled` lists finished weeks that are
 * not in the records yet (see services/predictorSettled.js).
 * Query: userId. Cached 5m per league/user/build.
 */
apiRouter.get('/league/:leagueId/projected-scores', async (req, res, next) => {
  try {
    const provider = getProvider(req);
    const { leagueId } = req.params;
    const userId = req.query.userId;
    const ctx = await assembleLeagueCtx(provider, leagueId, userId, null, getFinalNflTeams());
    const build = process.env.RENDER_GIT_COMMIT?.slice(0, 7) ?? 'dev';
    const key = `agg:projscores:${leagueId}:${userId}:${build}`;
    const result = await cached(key, 5 * 60_000, () => {
      // Finished weeks the provider has not put in the records yet, at their real
      // scores, so the Predictor counts them as played (see predictorSettled.js).
      const projected = { ...weekProjections(ctx), settled: settledResults(ctx.priorFinalMatchups) };
      // Who is missing each week, beside the number it explains. Display only: the
      // projection above already benches a bye player and fills his slot. "Key" is
      // the lineup the engine's own optimalAssign picks on season-long means.
      const prepared = projected.available ? prepareLeagueCtx(ctx) : null;
      if (!prepared) return projected;
      const { teams, catalog, slotLabels, projectionMap } = prepared;
      const byes = keyByesByWeek({
        teams,
        catalog,
        weeks: projected.weeks.map((entry) => entry.week),
        assign: (playerIds) => optimalAssign(playerIds, slotLabels, projectionMap, catalog, null),
        meanOf: (playerId) => projectionMap.get(playerId)?.mean ?? 0,
      });
      return {
        ...projected,
        weeks: projected.weeks.map((entry) => ({ ...entry, byes: byes[entry.week] ?? {} })),
      };
    });
    res.json(result);
  } catch (error) {
    next(error);
  }
});

/** On-demand grounded trade rationale. Facts first, optional narration second. */
apiRouter.post('/league/:leagueId/trade-rationale', async (req, res, next) => {
  try {
    const provider = getProvider(req);
    const { leagueId } = req.params;
    const { userId, partnerRosterId, give = [], get = [], traits = {}, userDrops = null } = req.body ?? {};
    const overlay = TRADE_OVERLAY;

    // Same context the hub's odds are priced on (live final-game locks, fresh
    // injury flags, schedule, projections).
    const ctx = await assembleLeagueCtx(provider, leagueId, userId, overlay, getFinalNflTeams());
    const liveProjections = ctx.projections;
    const userRosterId = ctx.teams.find((t) => t.isUser)?.rosterId ?? null;
    const price = priceTrade(ctx, {
      userRosterId,
      partnerRosterId: Number(partnerRosterId),
      give,
      get,
      traits,
    });
    const analysis = analyzeTrade(ctx, { partnerRosterId: Number(partnerRosterId), give, get, userDrops });
    const active = Array.isArray(liveProjections)
      ? { version: 'ctx-projections', projections: liveProjections }
      : liveProjections ?? getActiveProjections();
    const factors = buildTradeRationaleFactors({
      leagueId,
      projectionVersion: price.projectionVersion ?? active?.version ?? null,
      league: ctx.league,
      teams: ctx.teams,
      catalog: ctx.catalog,
      projections: active?.projections ?? [],
      price,
      analysis,
      partnerRosterId: Number(partnerRosterId),
      give,
      get,
    });
    const structured = renderStructuredTradeRationale(factors);
    const narrated = await maybeNarrateTradeRationale(factors, {
      enabled: TRADE_RATIONALE_NARRATION_ENABLED,
      provider: TRADE_RATIONALE_PROVIDER,
      model: TRADE_RATIONALE_MODEL,
      apiKey: TRADE_RATIONALE_API_KEY,
    });

    res.json({
      available: factors.available,
      source: narrated ? 'narrated' : 'structured',
      factors,
      structured,
      narration: narrated?.text ?? null,
      cached: narrated?.cached ?? false,
    });
  } catch (error) {
    next(error);
  }
});

/** Full-season schedule for the schedule grid; aggregated server-side, daily cache. */
apiRouter.get('/league/:leagueId/schedule', async (req, res, next) => {
  try {
    const provider = getProvider(req);
    const { leagueId } = req.params;
    const league = await provider.getLeague(leagueId);

    if (!league) {
      res.status(404).json({
        error: 'league_not_found',
        message:
          "We couldn't find that league on this account. Reconnect it and try again.",
      });
      return;
    }

    const lastWeek = Math.min(
      (league.playoffWeekStart ?? 15) + 2,
      18,
    );

    const weeks = await cached(`agg:schedule:${leagueId}`, DAY, async () => {
      const all = [];
      for (let week = 1; week <= lastWeek; week += 1) {
        all.push({ week, matchups: await provider.getMatchups(leagueId, week) });
      }
      return all;
    });

    res.json({ leagueId, weeks, lastUpdated: Date.now() });
  } catch (error) {
    next(error);
  }
});

apiRouter.get('/league/:leagueId/matchups/:week', async (req, res, next) => {
  try {
    const matchups = await getProvider(req).getMatchups(
      req.params.leagueId,
      Number(req.params.week),
    );
    res.json({ matchups, lastUpdated: Date.now() });
  } catch (error) {
    next(error);
  }
});

apiRouter.get('/league/:leagueId/transactions/:week', async (req, res, next) => {
  try {
    res.json(
      await getProvider(req).getTransactions(req.params.leagueId, Number(req.params.week)),
    );
  } catch (error) {
    next(error);
  }
});

/** Line-movement history (inputsHash diffs) for the digest + notifications. */
apiRouter.get('/league/:leagueId/line-history', (req, res) => {
  res.json({ history: readHistory(req.params.leagueId) });
});

/** Force-refresh a league (drops caches); used by the manual refresh affordance. */
apiRouter.post('/league/:leagueId/refresh', (req, res) => {
  invalidate(`sleeper:rosters:${req.params.leagueId}`);
  invalidate(`sleeper:matchups:${req.params.leagueId}`);
  invalidate(`agg:schedule:${req.params.leagueId}`);
  invalidate(`pricing:${req.params.leagueId}`);
  res.json({ ok: true });
});
