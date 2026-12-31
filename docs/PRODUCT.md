# Odds Gods — Product Specification

**Status:** living document. Last verified against the running product on
2026-08-31, after the pre-launch punch list (see §8 for what it closed).

**How to keep it alive:** this file is the source of truth. When a surface
ships, changes, or is removed, update the relevant section *and* the
"Substantiated claims" table at the bottom, because that table is what
marketing copy is allowed to say. If a claim is not in that table, it has not
been verified and must not be printed.

**How this was written:** by reading the codebase and by running the product
locally and walking every screen, not by reading its documentation. Several
things the documentation asserted turned out to be false, and they are listed
under "Known drift."

---

# 1. What Odds Gods is

**One line:** it prices your fantasy football league like a sportsbook.

**One paragraph:** You connect a Sleeper or ESPN league. Odds Gods runs a
player-level Monte Carlo simulation of your specific league and returns a
complete book on it: a moneyline, spread and total on every matchup;
championship and playoff odds for every team, moving all week; trades worth
making, priced from both sides *and* scored on whether the other manager would
accept; a predictor that lets you call the rest of the season and watch the
bracket re-form; and a bet slip that lets you parlay your own league at fair
odds. No money changes hands anywhere in the product.

**What it is not:** it is not a sportsbook, not a DFS operator, and not a
gambling product. There is no stake, no wager, no deposit, no payout, and no
mechanism to place one. The sportsbook vocabulary is the *interface* — the unit
the numbers are quoted in — not the transaction.

**The wedge:** every fantasy platform already computes win probability, and
nobody reads it. A percentage is a number about a model; an American odds line
is a number about a claim. `+900` carries a stance and starts an argument.
`10.0%` carries a footnote. The product's whole thesis is that the audience
already speaks the sportsbook dialect fluently, so rendering their league in it
costs zero education and buys instant legibility.

---

# 2. Core value propositions

These are ordered by how defensible they are, which is not the same as how
exciting they sound. Each is followed by what actually backs it.

### 2.1 Your league, not the player

Almost everything in this category values a *player* in the abstract — across
every league, every scoring setting, every roster. Odds Gods conditions every
number on **your** league: your managers, your scoring family, your roster
slots and flex eligibility, your schedule, your playoff structure and start
week.

*Backing:* the provider layer reads `scoringSettings`, `rosterPositions` and
`playoffWeekStart` per league; flex eligibility (`FLEX`, `WRRB_FLEX`,
`REC_FLEX`, `SUPER_FLEX`) is resolved per slot; playoff settings are separately
readable and writable per league.

### 2.2 One currency: everything is priced in championship probability

This is the strongest structural claim in the product. Competitors quote a
trade in arbitrary value points and a start/sit in projected points, which are
incommensurable units. Odds Gods denominates a trade, a matchup, a lineup swap,
a predictor pick and a season outlook in the *same* thing: what it does to your
title odds.

That makes a question askable that a player ranking cannot express: *"should I
make this trade, or is my remaining schedule soft enough that I don't need
to?"*

*Backing:* one engine (`server/engine/engine.js`) produces matchup lines, swap
deltas and season futures from the same prepared context. The trade surfaces
all run at the same sim count and seed so a trade prices identically wherever
it appears.

### 2.3 It finds the trade, and tells you whether he will take it

Every trade tool on the market is an *evaluator*: you bring it a trade, it
grades it. That is backwards, because judging a trade was never the hard part —
finding one is, and getting it accepted is harder still.

The finder enumerates candidate trades across shapes (1-for-1 up to 3-for-2 and
3-for-1, so lopsided rosters can match), re-simulates each, and surfaces deals
that raise **both** sides' title price. Each carries an **acceptance
probability**: a logistic over how much the deal helps *them*, shifted by two
per-manager reads you set yourself — trade-friendliness and relationship, 0 to
10.

Nothing else in the category prices acceptance, because everything else treats
a league as a market rather than as twelve people who know each other.

*Backing:* `src/utils/tradeAcceptance.ts` (logistic, output clamped to 3–97),
`src/utils/tradeTraits.ts` (the per-manager reads), `POST
/api/league/:id/trade-suggestions`, and the observed finder funnel
(enumerate → scan → re-sim → keep positive). The finder's candidate filters
(`position`, `givePosition`, `shape`, pinned players) narrow what gets
simmed and never change how a combo is valued.

### 2.4 The line moves all week

The book opens and then re-prices: on every projection refresh, waiver run and
lineup change, plus a scheduled repricing every six hours whether or not anyone
is looking. Line history accumulates, so the charts gain points over time and
"opened at / now" is a real comparison rather than a decoration.

**What gets written down, and for how long.** Warming and stamping are separate
jobs. Warming keeps the served price fresh for a league nobody is looking at:
one pass a minute after boot, then every six hours, writing nothing. Stamping
is the history, and it records the moments worth recording - once a day at 4am
ET (after Monday night and after waivers, so Tuesday's point is also the week's
closing line), every half hour while games are being played, and once at the
very beginning. Retention matches what the UI offers: a full season, by time
rather than by count, and the opening entry is never trimmed because
"opened at" and Your Ticket's multiple are measured from it.

It used to keep the last 200 entries and stamp one a minute after every boot.
Deploys run several times a day, so restarts wrote most of the history: measured
on production, 200 entries exactly, spanning 15.5 days, every one written by the
scheduler, median gap 28 minutes against a six-hour cadence. The futures chart
offers Week, Month and Season and the Time Machine offers any prior week, so the
app was offering ranges it could not fill - Month showed eleven days - and
"opened at" quietly meant "the oldest snapshot still on disk".

*Backing:* `server/scheduler.js` (`stampReason`, and warming that writes
nothing), `server/engine/lineStore.js` (`retain`), and an `inputsHash` on every
line record so movement is diffable.

### 2.5 It says "I don't know"

Dynasty and keeper leagues get no trade prices at all, because the engine
simulates a rest-of-season and dynasty assets include picks and future years.
Absurd prices render as a dash rather than a number. A league connected in a
prior season is detected and announced instead of being confidently priced.

*Backing:* `src/utils/leagueCapabilities.ts`, `OFF_THE_BOARD` in
`src/utils/formatOdds.ts`, `server/leagueSuccession.js` and
`StaleSeasonNotice`.

### 2.6 The output is social

Every rival's deliverable is a private dashboard. Odds Gods' deliverable is a
share card built to be thrown into the league group chat, carrying the URL. In
a category that exists only because a dozen people talk to each other
constantly, that is the difference between a tool and a tool with a
distribution channel inside it.

*Backing:* three card generators on a shared kit (`shareCard.ts`,
`tradeCard.ts`, `parlayCard.ts`, `cardKit.ts`), each 1080x1350 except the
parlay card, whose height is computed from leg count.

---

# 3. Who it is for

**Primary:** the most engaged manager in a 10–14 team redraft league — the one
who already argues about this stuff, already checks projections midweek, and
is the person their league asks. They bring the league with them.

**Secondary:** commissioners. One commissioner can carry eleven other accounts,
which is why the pricing model leans toward per-league or commissioner-pays.

**Explicitly out of scope today:** dynasty and keeper managers get a
deliberately reduced product (no trade pricing). Best-ball and DFS are not
addressed at all.

---

# 4. Front end

## 4.1 Stack

React 19 · TypeScript 5.8 · Vite 7 · React Router 7 · plain CSS with a design
token layer. Supabase JS for auth. Capacitor 8 wraps the same bundle as an iOS
app. No component library, no CSS framework, no state library — context plus
hooks.

## 4.2 Routes

| Route | Surface | Gate |
|---|---|---|
| `/` | Landing page (signed out) or Hub (signed in) | — |
| `/signin` | Auth (create account / log in) | — |
| `/connect` | Provider chooser and connect wizard | signed in |
| `/matchup` | **Hub** — your week, everything at once | league connected |
| `/league` | **League** — the whole book | league connected |
| `/market` | **Trades** — finder and builder | league connected, redraft only |
| `/rankings` | **Board** — player values | league connected |
| `/season` | Season detail | league connected |
| `/more` | Settings, odds format, scoring, support | league connected |
| `/demo` | Demo league, Hub only | — |
| `/admin/projections` | Projection import and activation | admin |
| `/design/*` | Design fixtures | dev builds only |

Legacy routes (`/trade`, `/trade-analyzer`, `/projections`) redirect rather
than 404, because they shipped and are in people's history.

Primary navigation is five tabs: **Hub · League · Trades · Board · More**. The
Trades tab is removed entirely for dynasty and keeper leagues rather than shown
disabled. When no league is connected the bar collapses to a single Connect
entry.

## 4.2a The landing page: the ticket window

The signed-out `/` on desktop and tablet. Its whole job is to get one string
typed.

**What it replaced.** A page that described the product beside a demo league:
a real futures board running on twelve invented teams, a rotating trade card, a
line that moved. It was the best-looking thing shipped and it sold the wrong
thing. A stranger read about Mount Olympus, which is nobody's league, and the
argument the page had to win was never "is this well made", it was "does this
know anything about MY team".

**State 1, the window.** One viewport, no scrolling. The mark at several times
the size it was, the wordmark under it, one sentence, and the field.

The headline is **"Somewhere in your league sits the championship favorite.
Odds are it isn't you."** It replaced a first attempt ("Ten thousand
simulations are about to have an opinion about your team") that sold the
machine rather than the book: a sentence a data scientist would write, walking
away from the sportsbook framing the whole product rests on.

It sets in two tiers, because the sentence has two jobs. The setup runs small,
tracked and muted; the payoff gets its own line at roughly four times the size.
Staatliches has a single weight and no lowercase, so the hierarchy is built out
of scale, tracking and colour rather than a bolder cut. That is the only lever
there is and it is enough.

Under the field, one quiet door: **My league is on ESPN**. A second door,
"Just looking?", pointed at the demo and is gone: it offered a stranger
somebody else's league at the exact moment they were deciding whether to type
their own. Then "Already have an account? Sign in" at a size somebody can
read, and one line of ticket small print in mono: "Completely free during the
beta." The other two clauses it used to carry were answering questions nobody
had asked yet: a simulation count means nothing before you have seen a number,
and "no money anywhere in this" raises the spectre of money on a screen that
had not mentioned it. Nothing else. No feature grid, no screenshots, no second
fold.

**State 2, pricing.** The book's ritual, run in place: the mark rolls (the dice
are what roll ten thousand times) and the lines cycle. Two or three seconds is
the point, not the cost. The lines are shared with the connected-league curtain
so the two cannot drift.

**State 3, their book.** The page becomes the product, pointed at their league:
their current-week matchup priced on both sides with projected points and the
win bar, their championship price at full size, and the whole title-odds table
with real leaguemates. Their row is amber and priced; every other row is a
name and a lock.

Two actions, and they are not rivals. **Create a free account** is the
conversion and stays the filled one, carrying the username through so it is
never typed twice. **Share my card** is the loop: it draws the Hub's own share
card, from the same generator, so the advert for the product looks like the
product. The person most likely to send one is somebody who just watched their
own price appear and has not committed to anything yet, and the card carries
the address into a group chat. Every card's plug bar now says the product is
free, because that is the objection it has to answer in the half second a
forwarded image is looked at.

**The doors.** ESPN opens an interstitial, never a credential field: ESPN needs
a signed-in browser session, which an account and a computer can do and a
landing page must not ask for. "Just looking?" goes to `/demo`, which the
visitor has chosen knowing it is not their league.

**Sleeper and ESPN are the only platforms this page acknowledges.**

**Shared with the phone gate.** Both screens run the identical five-state
machine in `usePeek`: connect, bootstrap, lines, the mid-sync retry, and the
failure copy. They look nothing alike and should not; they must behave
identically, which two copies would not have.

## 4.3 The Hub (`/matchup`)

The densest screen in the product; the one a returning user lands on. Verified
modules, top to bottom:

- **Futures strip** — championship price, make playoffs %, reach the final %,
  projected finish, average seed, and a title-odds sparkline for the season to
  date, with a "Your card" share button.
- **Head-to-head hero** — both teams, records, moneyline on each side,
  projected points, a win-probability bar, the spread and the total.
- **The slot board** — your starters against theirs slot by slot, with each
  player's projection, NFL opponent and kickoff time, and a per-slot edge
  arrow. Untitled since 2026-10-09: it was headed "Lineup vs lineup", which
  two columns of faces under You and Them already say. Once anybody in the
  matchup has kicked off, every number says what it is: "proj" under a
  projection, "proj 17.1" under a live score, "final" under a settled one, and
  the finished row also recedes. Before kickoff nothing is labelled, because
  every number is a projection. The fade used to be the only final signal and
  two finished 9:30 players read as projections among the rest. The "if we
  both start our best" control goes once games start; it used to leave a note
  saying why, which was a sentence about a control the board no longer has.
  Any two of your players can be tapped to compare, and a one-line hint
  says so. A player whose game has kicked off cannot be picked, on the board
  or on the bench: a kickoff locks him into or out of the lineup, so there is
  no start/sit question to ask about him. His card simply stops responding (no
  lift, no pointer) and keeps its live or finished look; once some games are
  under way the hint says the tap is for players whose games haven't started.
  With no bench option anywhere, which is where every lineup ends up once its
  starters have kicked off, there is nothing to compare and no hint is
  printed. It used to say "No bench options this week" over a drawer holding
  six bench players.
- **Bench comparison** — bench counts on both sides and the single best
  start/sit swap available to you, priced: the moneyline before, the moneyline
  after, and the win-probability delta.
- **Trades to try** — a rotating rail of concrete offers with send/get,
  points-per-week delta, an acceptance read in words ("Likely", "Coin flip",
  "Doubtful") and a "Why this trade?" explainer.
- **Suggested trades** — a compact second surface priced in title-odds delta.
- **Title odds table** — every team, ranked, with price and movement.
- **Line movement chart** — your win probability held between updates, with
  open-vs-now and a range band.

## 4.4 League (`/league`) — four views

**This week.** The full board for the current week. A playoff-swing chart
showing, per team, where their playoff odds land if they win versus if they
lose. Then a matchup card per game carrying spread, total and moneyline on both
sides, with movement arrows. A "week at a glance" summary (biggest favourite,
closest line, highest total, biggest move). The cards stay live; the glance
is a summary of the market, so once a game kicks off it reads that game at
its closing line, the last snapshot recorded before anyone in it kicked off.
Its header says which lines it is reading ("pregame lines" once the week has
started, "closing lines" once every game has), and a started game with no
close on record sits out rather than being read live. One game per week
carries a **Game of the Week** ribbon — by definition, the game producing the
largest league-wide change in championship and playoff odds.

Pressing any card **opens that game** as a dialog over a blurred board: the
Hub's own head-to-head card, then the Hub's own lineup board with both
starting lineups paired slot by slot, headshots and crests included. It is
literally the same markup and the same stylesheet, not a second pair that
resemble them, which is why `TeamCrest` was lifted out of MatchupPage into a
shared component. What it leaves out is the Hub's interaction - no compare, no
bench swaps, no preview - because those price YOUR decisions and you cannot
set another manager's lineup.

**Emphasis keys off whose team it is, not which seat it is in.** The Hub's
card is built around "left is you": your price glows amber, your lineup cards
lift under the pointer, the other side is dimmed to reference material so the
eye lands on yours first. This board seats the FAVOURITE on the left, so
inheriting that put the whole left column in the treatment that means "this
one is yours" on every game that was not. Layout still follows the seat -
which side the crest sits on, which way the text runs - while colour, contrast
and glow follow `isUser`. On your own game it reads exactly like the Hub; on
anyone else's the two sides are weighted the same. Neither lineup lifts under
the pointer either: on the Hub a starter card is a button that picks a player
to compare, and here nothing is pressable, so the hover was a promise no click
would keep.

A dialog rather than a panel under the cards: the board is a grid two and
three across, so an expanding block below pushed the rest of the week down the
page and moved the card you had just pressed off screen. Escape, the close
button and the scrim all dismiss it; the scrim only acts on a press that began
on the scrim, or the press that opened the dialog dismisses it on its way up
and a text selection dragged out of the panel closes it too. The page behind
is scroll-locked while it is open. It is the same lineup-versus-lineup
read the Hub gives you for your own game, given for anyone else's — the answer
to "why is that team favoured" is eleven names and eleven numbers, not a
moneyline. The stronger side of each slot is marked by weight, never by colour:
green and red mean money everywhere in this product and a projection edge is
not money. Player names use the same short forms the Hub's rows use
(`playerShortName`), team names wrap rather than truncate, and an unset
starting slot or an unpriced starter prints `—` rather than a zero that would
read as a projection nobody made. The lineups follow their teams across the
board's favourite-on-the-left seating swap, which `boardSides.teamsFor` now
carries for them.

The rail beside the board keeps what is genuinely narrow: conditional playoff
odds (now / if win / if lose), the line-movement chart, and a title-market
before-and-after list.

Lineups are present only on a connected league. The demo board has no rosters
behind it, and the panel says so rather than inventing eighteen players.

The **bet slip** lives here: prices on the cards are clickable, legs accumulate
into a parlay priced at fair odds, and the slip exports as a share card. Legs
from the same game are allowed; contradictory legs are refused. Spreads and
totals price at even money. The slip persists per league and per week, and each
leg keeps the price it was taken at.

**Futures.** Your projected wins, championship price, playoff probability and
league rank, then the full league table: projected wins, average seed, playoff
%, opening price, current title price and movement. Below it, a title-odds
chart with week / month / season ranges. Your line is the amber hero; tap any
number of rivals in the table to add their lines (2026-12-26, user request),
or "Add every team" / "Clear". Each rival keeps a colour slot while it is on
the chart (seven neutral hues, then the same seven dashed, never amber, green
or red); a matching swatch sits by its name in the table, and a legend under
the plot reads every line at the scrubbed date with a remove button each. The
selection is saved per league in localStorage (`og.futures.compare.v1:<league>`).
`OddsChart` takes `comparisons[]` for this; the single `comparison` prop still
works for other callers. Then **Your Ticket** — a futures-slip treatment of your own team showing where
your price opened, where it is now, and the multiple since.

**Season.** A luck board separating scoring from schedule: real record,
all-play record (your record against every team every week), expected W-L from
scoring, and schedule luck as the difference. Then the week-by-week season
strip — results for played weeks, win probability for future ones, colour-graded
— with a takeaway line ("Favored in N of M weeks", softest and toughest week).
Then per-week rows with opponent, result or line. Then **League records**
(which start when pricing starts and are never backfilled) and **The Time
Machine** (rewind the board to any prior week and see what has moved).

**Predictor.** Call the rest of the season game by game, optionally with
scores. Called games are treated as decided; everything else stays simulated.
The standings, playoff odds and title odds re-derive on each call, and your
title price sits pinned in the corner so you can watch it move.

A current-week game the engine already prices at 100.0% against 0.0% (over, or
out of reach on banked points) is shown locked and is never asked for. It is
left out of the "called" counts and sent to the engine as a forced result, so
the bracket can still open (`src/utils/predictorLocks.ts`). The figure beside
each team is labelled "Proj": this week it is the lineup as set, every later
week the best lineup the roster can field with bye and empty slots filled at
replacement, which is the engine's own rule (`teamWeekProjection`). Under each
team the card names its key players on bye that week: the would-be starters
whose NFL team is off, every one of them, each with a headshot
(`server/services/predictorByes.js`, served on `projected-scores`).

Saved calls are kept in the browser, so only calls for a game still on the
board are counted or sent, matched on week and matchup id together
(`picksOnBoard`). A call left over from a week that has since been played used
to be forced a second time and put one game too many on both teams' records.
Such calls are also deleted from storage once the schedule has loaded, and a
week already settled into every record is not offered even while the provider
still names it current (`firstOpenWeek`, the engine's own start-week rule).
A finished week the provider has not yet settled into the records (the gap
after the app has moved to the next week) is served on `projected-scores` as
`settled`, from the same final matchups the sim pins
(`server/services/predictorSettled.js`). Those games show as "Final" at the
real score, are counted in the standings before any call, and are sent as
forced results with their scores. Without them every team reads one game
short. Design flag: `?unsettled`.

"Reset to now" clears every call and the bracket and returns the picker to the
week being played; "Clear week" / "Clear bracket" clear only the step on
screen.

The playoffs are one step, a bracket (`PredictorBracket`, laid out by
`src/utils/bracketLayout.ts`). Its frame is drawn from the start with seed
numbers in it; once every regular-season game is called the engine returns the
seeded bracket and a pick carries its team into the next column. A matchup can
be picked only when the engine has served it, so the round and index a pick is
sent under are always the engine's own. A reseeding league gets the same
columns without connector lines, since its next round is redrawn.

Design flags: `?decided` settles one of the fixture week's games;
`?playoffTeams=6` widens the fixture playoffs to six, the shape with byes.

*Standings* exists as a fifth view but is reachable only by URL and only for
admins.

## 4.5 Trades (`/market`) — two views

**Trade finder.** A ticket on the left, the deals on the right.

The ticket is the only box on the tab: a slip with an amber top rule, "Your
ask" as a small bold label, the legs on hairlines, and one amber button
("Show deals" when the background scan already answers the ask, "Find
trades" when a leg needs a live walk, "Price this trade" when every leg is
exact). The deals are not in a card. They are a header line ("Deals that help
you", or the ask restated: "To get Drake London", "Best RB you can land") with
the scanned-at stamp under it and Scan again beside it, then rows
on hairlines, the best deal carrying a 3px amber rule on its left. Nothing on
the page is called "the board" any more (user, 2026-10-08). The starting
points under the ticket are a list on hairlines, not cards.

The ticket is three legs, each with a count: *Partner*, *You send*, *You
get* (anything, a position, or named players). The send and get legs carry
"any 1 2 3" on their right, how many go out and how many come back, and the
pair picks the package sizes (since 2026-10-09; it was a *Shape* row of
eight chips, which the user called a headache). A count the engine cannot
price beside the other leg's count is greyed (no 3 for 1 or 1 for 3), as is
a count under the players already named on that leg. A line under the legs
reads the ask back as a sentence ("With anyone, send WR, get RB, 2 for 1").
Under the hood the pair is still a set of shapes, so the walk and the board
filter are unchanged. A leg takes one pick with one
tap and the sheet closes; the pick sits on the leg as a chip with its own
cross, and a dashed "+" reopens the sheet to add more, so multi-select exists
without a Done button. A pinned player you want fixes the partner to his
owner. Three *starting points* under the ticket are derived from roster
facts: the starting slot furthest under the league median, the position with
the most bench bodies, and the manager whose surplus and shortage mirror
yours.

The board answers the ticket two ways, and says which:

- **Nothing on either leg** (open, or only managers and shapes) reads the
  **background scan**: every other manager, scanned on the sender's
  per-manager search with no rules, keeping every deal that lifts your title
  odds. It is there before the finger lifts, stamped "Scanned 7:40 PM, after
  a projections update", with Scan again beside it. The scan runs for anyone
  who has opened the Trades tab: on first look (the board shows the scan as a
  screen, every manager's crest, until it lands), thirty minutes after a
  projections push settles, and every three hours; a board nobody has opened
  in two weeks stops being kept warm. Same worker, same sim count, same
  context as the analyzer, so a board deal prices as the analyzer prices it.
- **A position or a named player** on either leg walks the league live, one
  request per manager who can deliver it, two at a time, with the position
  or player as the engine's rule. A position is not a filter over the board:
  the engine builds its candidates from the pools it is given, so "their RBs"
  as a rule sims running-back packages the open scan never tried, and
  filtering the open scan down to them left two or three deals (user,
  2026-10-05). Managers and shapes are lossless filters, because the open
  scan already covered every manager and every shape. The walk is the screen while it
  runs: each manager's crest lights as it is done, the current one named,
  "Manager 4 of 11, 7 deals found so far", one bar, and Stop and show what's
  found. Nothing lands until it finishes, so the board never moves under you.

Deals are **lanes**, one per player you would land, the same five columns
every time: what you get, the shape, what you send, your title, and who. The
best package leads and the other ways to get him fold under it. Inside a
package there is no hierarchy: every player on a side is the same row at the
same size with his own name and line, whether the side holds one player or
three (user, 2026-10-05: no headline player with the rest as bullets). The
lane groups under the most valuable incoming player only to decide which
lane a deal belongs to; nothing on screen says so. Swings under a point of
title odds (the engine's sampling noise) sit below a line that calls them
ties rather than being ranked. A lane **opens in place**: every player on
both sides as an equal block with rest-of-season per game and the lineup
consequence (your RB2 now; who starts instead), your title with playoffs and this week, his side with a
plain-language read on what he is playing for, "Will he take it" as a word,
the other packages, and Dismiss, Share and Build, which exist only there.

**Limits** are part of the ticket (since 2026-10-09; they were behind a
button on the results, with sliders, and reset with every ask). A line under
the legs says both numbers in words, "Your title up 0.0 pp or more, theirs
down no limit", and Change opens steppers in place: your minimum gain (0,
0.5, 1, 2, 3, 5), their maximum loss (the same, then no limit at the top),
net projected points you give up, and the lopsided checkbox. Each stepper
has its meaning under it and the ends of its scale named, because 0.0 is the
loose end of your row and the strict end of theirs. Out of the box: every
deal that helps you at all, no limit on what the other side gives up, and
lopsided deals hidden (a manager out of the race has no title odds to lose,
so a robbery of him is caught on roster value instead, four points a game).
The defaults were 2 pp on their side; the user asked for 0.0 on both and,
told that 0.0 on their side keeps only deals the other manager also gains
from, took no limit. Limits stay with the ticket from one ask to the next; a
moved number turns amber on the line.

**Build trades.** A market and a slip (user, 2026-10-09: "let's do the
slip", from five mocked directions). The market is the left two thirds of
the tab. Every manager in the league sits across the top as a pill (crest,
name, record); one press picks a partner and nothing else asks for one. Under
the pills a line on the manager picked, in the display face: their name, then
title and playoff odds in the book's format and the starter they are thinnest
at (the starter at QB, RB, WR or TE ranked lowest at his position by
rest-of-season per game, named with his slot and rank). Then two tabs, *Their
roster* and *Your roster*, with a search field at the right, and one roster
at a time as a priced list grouped by position, starters first: face, name
and line, the **slot he holds in the lineup his manager set** (QB, RB1, WR2,
FLEX, Bench, IR; read off the provider's starters against the league's slot
order, never inferred), per game from here with his rank at the position
(the finder's sheet), his bye, and a dashed plus that becomes an amber check.
Before a manager is picked the market shows your roster and the title says
"Pick a manager".

The slip is the right rail, under an amber top rule like the finder's
ticket, and it stays stuck to the top of the screen while the roster scrolls.
It has no title. *You get* (from the partner, named) and *You send* each carry
the side's per-game total at the right, then a row per player (face, name,
position, team, bye, rank, a cross to remove him) with **one line under him
on what he does to your lineup**: an outgoing starter is "Your WR1. Terry
McLaurin starts instead (14.3)", the best bench player by value who could
fill that slot; an outgoing bench player is "From your bench"; an incoming
player "Starts at RB1" if a sent player vacated that slot, "Starts at RB2.
Bijan Robinson to the bench" if he is worth more per game than your weakest
starter there, or "Bench, behind Derrick Henry (12.1)" if not. The slot names
agree with the roster list because both read the provider's lineup. Empty
legs say what to do ("Pick a manager", "Pick from their roster", "Pick from
your roster"). Between the legs a hairline carries the swap glyph and the
shape ("1 for 1"); under them one line of weight, "You send 6.1 more per
game" or "Even per game", in a neutral tone because per-game production is
not money. The amber "Price this trade" button fills the slip's width, set in
the display face. A pricing failure or an unpriceable result reports under
the button, where it was pressed, with Try again.

Priced, the market folds away and the **verdict takes its place** in the left
column; the slip keeps the trade and its button becomes the number: your
title delta as the big mono figure with the ± beside it and the partner's
delta under it, with Edit trade beneath, which opens the rosters again
without clearing the price. Any change to the trade clears it. The verdict is
as before: the book's word as a plain heading with no colour, one line with
both sides' championship deltas, Even out this trade and Share this trade,
the counter's card, and the season impact as a ledger (one row per metric,
one column per side, before → after with the change underneath and "noise"
where the change sits inside its own 95% range) with the rest of the league
as a compact table. "Price this trade" returns both sides' title, playoff and
this-week deltas; a counter-offer search exists as a separate endpoint.

On a tablet or phone the builder is one column with the slip first and not
stuck; rank and bye drop off the roster row. Trades are a laptop surface in
any case (4.9).

**What a player is worth, in the finder.** Wherever the finder puts a number
beside a player (the picker's list, the pinned-player header, the position
tiles, and the roster reads the starting points are derived from) it is
**projected fantasy points per game over the games still to come**, with his
rank at the position by that figure, and his bye when it is still ahead. It
comes from the board's week-by-week sheet, the one the engine prices with. A
bye is not a game; a week whose game is already final is not still to come.
It used to be pricing's per-player mean, which is the current week alone and
is replaced by the real score once a game ends, so from Sunday night the list
was box scores and one bad Sunday could name the wrong position as your
weakest. If the board cannot be reached the weekly number stands in, and the
labels say "this week" rather than claiming a season read.

Both views are unreachable in dynasty and keeper leagues.

*Backing:* `src/components/trade/TradeFinder.tsx`, the builder in
`src/pages/TradePage.tsx` with the slip's lineup reads in `src/utils/tradeSlip.ts`
(unit-tested in `test/tradeSlip.test.mjs`, rendered in `test/tradeBuilderSlip.test.mjs`),
the pure query, board and
deal-reading logic in `src/utils/tradeFinderQuery.ts`, `GET
/api/league/:id/trade-board` and `POST .../trade-board/scan` over
`server/engine/tradeBoardStore.js` (the scan runs in the sender's worker,
`runTradeBoardSweep` on the sender's tick), and `POST
/api/league/:id/trade-finder` for the live walk. Fixture flags `?boardScanning`
and `?slowFinder` reach the two waiting states.

## 4.6 Board (`/rankings`)

Player values from the Gods' projections, in **Cards** or **Table** form,
filtered by position and sorted by board order, projected points, floor or
ceiling. The table exposes per-stat projections appropriate to the position
(pass yards and TDs for quarterbacks, receptions and receiving yards for
receivers, and so on). Scoring family follows the connected league.

## 4.7 More (`/more`)

Account, **odds format** toggle (American odds vs percentages — never both at
once), **scoring** override, league sync and reconnect, player votes, support
and bug reporting, and a labs section.

## 4.8 Connecting a league

**Sleeper** is a username. That is the entire flow: type it, tick the leagues
you want, done.

Sleeper answers a username with every league the account is in, and showing
all of them was the complaint. Which leagues appear is a choice, made in three
places that share one checklist (`LeagueChecklist`):

- **The connect wizard** asks on the way in. Nothing is ticked for you, and
  leagues already on the account show as locked rather than being offered
  twice.
- **The anonymous peek** (landing page and phone gate) lets somebody pick one
  league to see priced. After sign-up the app opens on that league only, and
  the league sheet appears once to ask about the rest. It closes itself when
  the account has no others. The peek used to attach every league to the
  connection it handed over, which is how a switcher filled with thirteen.
- **The league sheet** (`SleeperLeaguePicker`) is the same choice at any later
  time: every league Sleeper lists, the ones already here ticked. Ticking
  adds, unticking removes, nothing happens until Save, and the button says
  what it will do ("Add 2, remove 1"). The open league stays open unless it
  was unticked, which the sheet warns about first. It opens from "Choose
  Sleeper leagues" in the account menu, and from the league list on the phone
  Hub, which has no header and so hosts the sheet itself. A league Sleeper no
  longer lists is not on the sheet, and it does not need to be: the next name
  refresh drops it from the account, along with any row filed under an
  earlier season than the newest one Sleeper lists. The hydrate applies the
  same season rule by the calendar (January and February belong to the season
  before), so last season's copies go on the next load even before Sleeper
  answers. Not this season, not a league.

**Pinning.** Any league can be pinned to the top of the switcher, from its row
in the account menu or the phone Hub's list. Pinned leagues lead in the order
they were pinned; the rest keep their order. Pins are per device (local
storage), like the removal tombstones and the name cache: the account table
has no column for one yet.

*Backing:* `src/contexts/leagueSelection.ts` (pure: pin order, the selection
diff, narrowing the peek's connection) and `applySleeperSelection`,
`togglePin`, `openLeaguePicker` on the league connection context.

**ESPN** is harder because ESPN requires an authenticated cookie pair
(`espn_s2` and `SWID`). Three paths exist:

1. **Chrome extension** ("Odds Gods ESPN Connector", MV3, `cookies` permission,
   `*.espn.com` host permission, read-only). The site detects the extension by
   postMessage and requests the session. **Published to the Chrome Web Store as
   `Published - unlisted`**, id `hcjemdgdjdfdjcpjliffkfboolebbidn`, verified end
   to end on production: the ping is answered and both ESPN cookies come back.

   Unlisted means it will never appear in Web Store search, so the direct link
   is the only way anybody reaches it. That link is a BUILD-time constant
   (`VITE_ESPN_EXTENSION_URL`), which is why the connect screen told every ESPN
   user the connector was unpublished for the eleven days after it went live.
2. **Hosted login worker** — a separate Render service running Playwright that
   performs the ESPN sign-in server-side and returns the cookies. Rate-limited
   to 2 concurrent logins, queue of 10, 30-second timeout.
3. **Manual paste** — the fallback, where the user copies the cookies
   themselves.

ESPN cannot be connected from a phone browser, and the mobile screen says so
rather than offering it and failing.

## 4.9 Phone behaviour

The web layout targets a screen that can hold a whole book. Phones get a
dedicated gate instead of a cramped version.

**The window, same as desktop.** The mark, the wordmark, the same two-tier
headline, and the same field asking for the same thing in the same words:
"Your Sleeper username" and **Price my league**. Under it the same quiet ESPN
door, "Already have an account? Sign in", and "Completely free during the
beta." Then one phone-specific line about where the rest of it lives.

This screen used to be a pitch with a door in it: five value propositions and a
"See your odds" button that revealed the field. Every one of those steps existed
because a phone could not use the product, so the screen had to argue for a
laptop before it could ask for anything. A phone can use the product now.

**ESPN** opens the same interstitial the desktop page does, and never a
credential field. It used to be one grey line saying that one needs a laptop,
which is a door with no handle on it.

**Sign in** was missing entirely, on the screen every returning visit starts at,
and `/signin` was gated on phones so a link would not have worked anyway. Both
fixed: a signed-in phone gets the Hub, so the account being asked for buys
something on the device it is asked on.

**What comes back, top to bottom:**

1. **One whole matchup, priced and unlocked.** The current week's head to head:
   both teams, records, the moneyline on each side, projected points, and a win
   probability bar. Real numbers from their real league. This is the part that
   earns the rest: a championship price on its own is one number from a machine
   nobody has watched work, so the locks under it are asking for an account on
   trust. A priced game against a manager they know is the product doing the
   thing it claims to do, before anything is asked of them.
2. **Their championship price**, at the largest size on the screen.
3. **The pitch for what is behind the lock**, in two sentences.
4. **The rest of the league by name**, every price behind a lock icon. Names
   shown, because a list of nobody proves nothing; prices hidden, because that
   is the thing being sold. You can count the rows and see exactly what an
   account buys.
5. **Create a free account**, which carries the username through so it is never
   typed twice, then: "The full book opens on a laptop or desktop. Free during
   the beta."

**Units on the gate:** American odds only. The win bar carries the only
percentage on the screen and there is no price beside it, so the reader is
never asked to reconcile two numbers.

**Signed in, a phone gets the Hub.** Not the desktop layout reflowed: a
one-column short version with the three questions somebody opens the app on a
phone to answer, each of them one number. This week priced on both sides, the
season in a championship price plus playoff odds, projected finish and average
seed, and the full title board with their row in amber. A share card, and one
line at the bottom saying where the rest is. The league name is the switcher
when the account holds more than one league, and a plain label when it does
not.

Deliberately absent, each for its own reason: **trades** (a decision made with
two rosters open), the **start/sit swap** (needs the lineup beside it), the
**line-movement chart** (a thirty-point sparkline in a 340px column is a
smudge), and **lineup vs lineup** (the most desktop-shaped thing in the
product). Guarded by a test, because the list of what is left out is a product
decision rather than an unfinished screen.

**Mid-sync:** a league whose projections have not landed is waited for, not
guessed at. See §8.

**Dynasty and keeper leagues** carry a dismissible note at the top of every
screen saying trade pricing is off and that player values are scoped to this
season. See §8.

**The handoff.** `/signin` is the one route exempt from the phone gate, and only
when it arrives carrying `?sleeper=`, which nothing but the peek's button sets.
A bare `/signin` on a phone still gets the pitch: the objection to showing a
phone a sign-up form was never about the form, it was about the order. Somebody
arriving cold has been given nothing yet. Somebody arriving from the peek has
watched their own league get priced. The username rides the URL (so the handoff
survives a device change) and localStorage (so it survives the sign-up itself),
and the connect screen consumes it on read.



## 4.10 Cross-cutting UI systems

- **The autopilots are off, behind a switch, behind an admin account.** "Set
  optimal lineup on ESPN" and the trade sender appear on the Hub only when the
  account is in `AGREEMENT_ADMIN_EMAILS` **and** Autopilot tools is switched on
  in More > Labs. Off by default, including for us: being allowed to see a tool
  that acts on a real league on somebody's behalf is not the same as wanting it
  on screen every time the Hub opens. The preference is per device
  (`src/utils/autopilotPreference.ts`), because the machine you demo on is not
  the machine you develop on, and flipping it moves the Hub without a reload.
  Hidden, not removed: the endpoints, the background scan and the saved
  per-manager settings are untouched and still run for accounts that have them
  on. The multi-move start/sit note drops its reference to the "Set optimal
  lineup" button when the button is not there.

- **Fantasy Risk (prototype, More > Labs, `/risk`).** Open to anyone with
  the link, on any device: `/risk` and `/risk/draft` are served by
  `RiskStandalone` in `src/App.tsx` ahead of the auth gate, the phone gate
  and the league bootstrap, since the game runs entirely in the browser and
  uses no account or league data (state is per browser). A Risk-style league
  format under discussion. The 32 NFL teams are territories: each owns the land
  closer to its stadium than to any other (a Voronoi map clipped to the lower
  48), and two teams can attack each other when their land touches (67
  borders). NFL divisions are not used: teams are grouped into 9 regions by US
  geography, each worth a number of stolen players (1 to 3) set by how hard it
  is to defend (front-line territories, attack routes in). Only the board
  exists (`src/pages/FantasyRiskPage.tsx`): territory and region borders,
  attack lines, tap a team to see who it can attack, tap a region to see its
  front line and attack routes. Shapes and borders are generated by
  `scripts/risk/generate_risk_map.py` into `src/data/riskMap.ts` (stadiums in
  `src/data/nflTerritories.ts`); re-run it after changing a stadium or region.
  Dev fixture: `/design/risk`.

  **Drafts (`/risk/draft`, dev fixture `/design/risk-draft`).** You against
  11 AI managers, all in the browser (state in localStorage under
  `og.risk.draft.v1`), engine in `src/risk/engine.ts`. A random-order snake
  draft of 9 starters each (QB, 2 RB, 2 WR, TE, FLEX, K, DEF); a player is
  worth his 2026 average PPR (5+ games), exported by
  `NFL/export_risk_players.py` into `src/data/riskPlayers.ts` with each
  position's real weekly score distribution as the margin of error: a
  player's SD grows with his average (fitted per position, sd = a + b x avg),
  and a draw is his average plus his SD times a standardized residual taken
  from that position's empirical quantiles (so RB/WR/TE keep their right
  skew and DEF can go negative), floored at the position's minimum. The AI picks
  by look-ahead: for the best two players at each open position it plays the
  rest of the draft out (every team greedy on value over replacement) and
  keeps the pick that leaves it the highest 9-man total; each AI has a small
  seeded taste noise. Then a new random-order snake draft of 2 territories
  each (24 taken, 8 left open); the AI plays that out too, valuing stacking
  in a region (share squared times steal value, halved if contested),
  contiguity, exposure and blocking. Every AI pick carries its reason, and
  the AI suggests a pick for you.

  Then the open territories are bid for (`src/risk/bidding.ts`, UI in
  `src/components/risk/RiskBidding.tsx`): every manager secretly sends each
  of his 9 players to one open territory (any split), every bid player draws
  one simulated week, and the highest total on each territory wins it (exact
  tie: random). A team can win several; territories nobody bid on go to
  another round with full teams until all 32 are owned. The AI treats it as
  a Colonel Blotto game: a worth matrix (own map gain, harm to rivals,
  denying the team that wants it most, a base value), fictitious play to
  predict everyone's bids (3 rounds of best replies, you modelled the same
  way), then its own best reply by hill-climbing single-player moves from
  several starting splits, with a per-round random tilt on worth so it
  cannot be read. Win chances in planning use a normal approximation; the
  real reveal uses the empirical draws. You get an AI suggested split and a
  live win chance per territory against the predicted (not real) field. The
  reveal is live: players score one at a time, weakest first, with running
  totals per bidder and the winner called per territory (Skip to the end).
  The result shows each lineup, expected total with an 80% range,
  territories and regions held, and a simulated week. The bidding map is full
  width with open territories lit.

  **War (`src/risk/war.ts`, UI `src/components/risk/RiskWar.tsx`).** "Start
  the war" from the finished board. Sequential prototype: the turn order is
  drawn once when the war starts and kept every round. Every roster is
  always exactly one legal lineup (QB, 2 RB, 2 WR, TE, FLEX of RB/WR/TE, K,
  DEF), so no team ever has more than 9 players. At the start of a turn,
  each region held whole (checked at that moment; completing one mid-turn
  pays next turn) gives the team its value in TRADES. A trade is a CHALLENGE: name one
  player on any other team (eliminated teams included: their rosters stay on
  the board) and one of yours to offer, legal only if both lineups would
  stay legal after the swap (`lineupLegal` / `tradeLegal`; positions need
  not match when the FLEX absorbs it). The two play one simulated week
  (`duelOdds` gives the exact chance on the quantile grid); if yours
  outscores his (exact tie: coin flip) the swap happens, otherwise nothing
  changes. Either way the trade is spent. Trades are optional ("Done
  trading"). History (2026-12-24): unlimited steals made rosters balloon;
  free trades kept rosters at 9 but let the team on the clock pull stars at
  will (two 10-man teams under steal-to-10 met at 93% median); the
  challenge rule (user's idea) cut the battle favourite to a 60% median
  and 97.6% max (4% of battles over 95%), with wars a median 38 rounds
  (90% by 48) and about 28% of challenges won. Then the team must attack one enemy territory bordering one of its
  own: 9 against 9, one simulated week each (empirical draws), exact tie
  random; win and it changes hands, lose and nothing else happens. No
  territories left = eliminated (it never plays again, but its roster stays
  tradeable); the last team
  standing wins. The AI scores a board per team in trade units (held regions
  times trade value over a few turns, discounted by survival odds against
  bordering enemies; partial regions by share squared; a little per
  territory; pressure on bordering enemy land; elimination very negative)
  and maximizes its own value minus a weighted sum of rivals' (more weight
  on leaders and neighbours). Attacks: chance to win (normal approximation on
  exact per-player moments) times the change in that utility, small noise.
  Trades: for each player it could take it picks who to offer by chance to
  win the duel times points gained, re-rates the board with the deal done
  for the most promising few, takes the best chance-times-gain challenge and
  passes when none helps (a retune under the challenge rule found nothing
  better than the trade-tuned weights: 51.0% +/- 2.5). Weights live in `AiParams` / `DEFAULT_AI` and are
  tuned by self-play: `npx tsx scripts/risk/tune_war_ai.ts [generations]
  [games]` (16 weight sets per generation in all-AI wars, best 6 survive and
  mutate, then the winner plays the default head to head). Your turn shows
  the trade market (pick who to challenge for, then who to offer, each with
  its chance to win, or the AI's pick) and a card with each challenge's two
  scores, every attack with its chance, both expected totals and
  SDs, region notes, the AI's pick and attack lines; battles you are in play
  live; every team's lineup is listed below the board, then every region
  with its territories and who owns each (whole or split). AI turns play
  themselves (Pause, Fast).
  **Board colours (`src/risk/colors.ts`).** A deliberate exception to the
  colour rule, limited to the Fantasy Risk game pages, asked for by the user:
  each AI owns a hue (land and number badge), you stay amber, open land is
  red, territories are separated by dark seams, and a region held whole gets
  a thick outline in its holder's colour plus a "holds it" label. The hues
  carry no money meaning here.
- **Looking ahead.** The Hub's hero carries a "Week N >" control, and pressing
  it swaps the main column for that week: the line (optimal-vs-optimal, said out
  loud), the opponent's name, record and projected total, **what the week is
  worth** (your playoff odds if you win against if you lose, from the same
  conditioned run the League tab's fork graphic uses, `GET
  /league/:id/forks?week=N`), and your best lineup for that week with anybody
  promoted into it marked `IN`. Forward only: a played week is a result rather
  than a price, and results live on the Season tab. The widgets anchored to now
  do not come with it - no board, no start/sit call, no line-movement chart,
  since a future week has no history to chart and no lineup to set. It came from
  a beta user asking for "a page where you only see your team", who then said
  what he meant: clicking through weeks to see what is coming.

- **A slot nobody filled stays where it is.** Both providers drop an empty
  starting slot (Sleeper strips the `'0'`, ESPN simply has no entry), so a
  manager whose quarterback is on bye sends eight players for nine slots. The
  board works each starter's slot out from what he plays
  (`src/utils/lineupSlots.ts`), and the two lineups are paired slot against
  slot rather than row against row, so the empty slot sits at QB facing their
  quarterback. Counting labels off the array instead put his running back in the
  QB row, shifted every row below it up one, and stranded a "no starter" row
  under the kicker. Design flag: `?byeQb`.

- **Reserve players have their own group.** IR and taxi players are on the
  roster but cannot be started from where they sit, so they are not bench depth:
  they sit below the bench under "Reserve", tagged `IR` or `TAXI`, with a dash
  where a projection would go. They are out of the bench count and out of the
  start/sit comparison. They used to arrive as ordinary bench players printed at
  0.0, which claimed both that they were an option this week and that the engine
  projected them to score nothing. The provider contract always carried
  `reserve`, but the ESPN adapter shipped it empty (it is lineup slot 21, taxi
  is 24) and Sleeper's `taxi` was dropped; nothing downstream read either.
  Design flag: the fixture league puts one QB on IR per side.

- **"If we both start our best"** sits on the Hub's lineup board, closed until
  it is asked for. It prices THIS week with both managers fielding their best
  lineup, names the swaps on each side, and shows the move from the price
  already on the board. Both sides, because optimising only yours prices a
  mistake the opponent has not made and banks it as your edge; when the benched
  stud is theirs, the number goes down, which is the useful half nobody else
  shows. The engine returns a MOVEMENT in percentage points, priced off one
  seed for both lineups (common random numbers), so an already-optimal pair
  reads exactly zero rather than the few tenths a second independent sim would
  invent; the resulting price is converted from the resulting probability, never
  offset in odds-space (`src/utils/matchupSides.ts`). It is a pregame tool: once
  anybody in the matchup kicks off it says so and stops, because a best lineup
  that benches a player who has already played is not a lineup anyone can set.
  Engine: the current week's `weeklyLines[].optimal` (future weeks were always
  optimal-vs-optimal). Design flag: `?pregame`.
- **Live scoring** follows one rule on the Hub rows, the League board and the
  game dialog (`src/utils/liveScoreline.ts`). Each player follows his own game.
  Before kickoff the big number is his projection and the meta line carries the
  kickoff time. Once his game is live, points scored take the big number, the
  projected final sits beneath it labelled `proj`, and a tag with a pulsing dot
  carries the quarter and clock (`Q3 4:12`, `Half`, `OT 2:00`). Once it is
  over, the row shows the score and nothing else, and its contents fade to 60%,
  so the eye lands on the games still to be decided. Scores and projections
  share a column only because every row showing a score is marked as one, by
  its live tag or by its fade; a screen reader, which cannot see a fade, still
  hears "Final". The game dialog's bench rows print scores too, and fade the
  same way.

  A finished row used to carry a `FINAL` tag and a `proj`, and neither earned
  its place: the tag repeated what the settled score already said, and on the
  Hub the `proj` had converged on the score, so every finished row read
  `15.9 / proj 15.9`. Live rows used to be outlined and tagged in cyan (a cyan
  bar on a phone) until it was called off-palette on 2026-09-28. Amber is you
  and green and red are money, so live has no colour of its own: it carries
  itself on bright type, the pulsing dot, and the quiet of the finished rows
  around it. `test/liveGameTags.test.mjs` fails on a FINAL tag, a `proj` on a
  finished row, a finished row that does not fade (bench included), a live row
  that does, and a live row framed or tinted differently from its neighbours.

  Game state comes from `GET /api/nfl/game-state`, served from the scoreboard
  cache the live cycle already keeps and polled once a minute by an open page.
  Without it, a passed kickoff or points on the board mark a row `Started`
  without claiming live or final. Zero points are not evidence a game has
  started: in live mode every player carries a live block, and one with
  `current: 0` for a Monday player once turned a whole Thursday lineup into
  STARTED over 0.0. On a phone the tag replaces the opponent in the short meta
  line while a game runs, because the line cannot hold both; a finished row has
  no tag, so it keeps its opponent.

- **Odds format** is global and exclusive: American odds or percentages, never
  both on screen at once.
- **Colour semantics** are enforced: amber is you, brand, CTA and selection;
  green and red mean favoured/underdog and positive/negative movement, and are
  used for nothing else.
- **Share cards** are generated on canvas at 1080x1350 (the parlay card's
  height is computed from leg count), each carrying the plug bar.
- **Pricing curtain** — a themed loading state rotating through "Setting the
  line", "Balancing the book" and similar, shown once per session.
- **The product tour** — one short tour per tab, each offered the first time
  you arrive on that tab and replayable forever from the account menu ("How
  this works") or More. Hub is four stops, League four, Trades three, Board
  two; four is a ceiling `test/tourState.test.mjs` enforces, because length is
  what loses people. It teaches only what a screen cannot explain about
  itself: where the numbers come from. A matchup is the week played ten
  thousand times; a starter is a range, not a number, and each play draws a
  score from it; the season is the remaining schedule played ten thousand
  times; a game's worth is playoff odds on both branches; a trade is the
  change in title odds, priced from both sides. Every count the tour quotes is
  in the substantiated-claims table (§7), said in words rather than as a sim
  count, and the trade stop quotes none because `TRADE_SIMS` is not the
  figure the Hub gives.

  **The Hub asks first.** Its tour opens on a centred intro card with nothing
  spotlit ("How to read this": one sentence on what a line is and that no
  money moves, then "Show me" or "Not now") before any ring appears. The Hub
  is the tab everybody lands on, and coach marks that open themselves over a
  page you have just arrived on are being talked at. "Not now" counts as
  skipping and is remembered. The other tabs open straight on their first
  stop.

  It started as five stops on the Hub alone, which meant the Hub carried a
  stop describing the other three tabs from a distance - a tour about screens
  you cannot see. Each tab now explains itself at the only moment the
  explanation can point at anything. Seen-ness is recorded per tour, so
  finishing the Hub does not spend the other three.

  **The card is a ticket, not a tooltip**: a tracked mono eyebrow naming the
  tab and the stop ("HUB · 1 OF 4"), a heading in the UI face, one short
  paragraph, a segmented progress bar, Back and one filled amber action, and a
  caret on whichever edge faces the ring. Placement is a preference per stop
  (right, left, below, above); the overlay takes the first side where the
  whole card fits on screen, so the card never covers its own target, and
  `test/productTour.test.mjs` asserts that. On a phone the card is a sheet
  docked to the foot of the screen and the target is scrolled into the room
  above it. The scrim is one SVG sheet with a rounded hole cut out, not four
  panels: the hole is unpainted, so the spotlit control is genuinely
  pressable where a stop asks for it.

  Stops anchor by CSS selector rather than by `data-tour` attributes across
  the pages, so every word and every target lives in one file. The first
  VISIBLE match wins, not the first match: `.matchup-page__hero-number` is
  also the price inside a game opened on the League board, and resolving to
  a hidden node dropped the stop as absent. `test/productTour.test.mjs`
  resolves every selector against the real pages so a class rename fails
  there instead of silently shortening a tour. A stop whose target is missing
  is dropped rather than spotlit empty, and a tour with no resolvable stops
  says nothing at all unless somebody asked for it by name.

  **Ring geometry is a guarded invariant.** Rings were drawn around whole page
  containers (843px of a 900px viewport) and at `top: -8`, which is not a
  highlight but a box around the page with a missing edge. Stops now anchor
  the smallest element that makes the point - one lineup card, not the whole
  board - and a stop can ask for `fit: 'text'`, which rings the glyphs rather
  than the element (the hero price is a span stretched across its column; a
  ring around that was four digits and 300px of air). The rect is clamped to
  the viewport so an oversized target still gets four visible edges, and the
  card is clamped so it can never leave the screen. The test asserts every
  ring is on screen, is centred on its target, covers at most 35% of the
  viewport, hugs the text where asked, and never overlaps the card.

  **The ring is re-measured every frame** while a stop is on screen. The Hub
  keeps assembling after the tour opens: the season band lands when the
  season sim does and pushes the hero down by its own height, with no scroll
  or resize event to say so. Measured once, the ring stayed where the price
  had been, a box around the team name with the card over the number the stop
  was about, which is the screenshot that prompted the rebuild. The test grows
  a block above the hero mid-stop and asserts the ring follows.

  Presence and geometry are asked separately and at different times. Presence
  is about the document, before the tour opens; the clamp is about the paint,
  after it has scrolled the target into view. Conflating them dropped every
  stop that happened to be below the fold, which is what left the Hub tour
  claiming to be shorter than it is. The step list is not shown until it
  settles (up to 8s), and a stop that lands after that still joins the walk on
  the next press, appended after the stop being left: the count can grow but
  never renumbers the stop you are on (`mergeSteps`, tested with the season
  band hidden until the tour gives up on it).

  A clear panel covers the target on every stop that is not about pressing
  it (`interactive` is opt-in and only the format toggle has it), because one
  press on a spotlit nav or card would leave the page the tour is describing.
  Tab is trapped inside the card, arrow keys step, Esc skips. Leaving the tab
  closes the tour and counts as skipping it. Offered only to a signed-in
  account with a league, which is also what keeps it off the design fixtures
  the rendered suite measures. `?tour=<id>` forces one open for review,
  naming the tour outright because the fixtures live at `/design/matchup`
  rather than `/matchup`.

  It replaces the old static `WelcomeCard`, which was a wall of text behind
  the same two entry points.
- **Design fixtures** — `/design/:scene` renders any real page against a fixed
  fixture league, so layout can be tested deterministically. This is what the
  rendered test suite drives. Query flags: `?staleSeason`, `?notRolledOver`,
  `?syncing`, `?dynasty`, `?multiLeague`, `?sleeper`, `?private`, `?slowForks`, `?tour`,
  `?desktop=1|0`.

---

# 5. Back end

## 5.1 Shape

A single Express 5 server (Node 22) that serves the built SPA and brokers every
piece of provider traffic. **The browser never calls Sleeper or ESPN
directly.** Frontend is served from a CDN at `oddsgods.net`; the API answers on
its own Render address.

```
browser ──▶ Express ──▶ provider adapter ──▶ Sleeper / ESPN
                 │
                 ├─▶ pricing engine (Monte Carlo)
                 ├─▶ projections store (xlsx imports)
                 ├─▶ line store (history on disk)
                 └─▶ Supabase (auth, scouting, agreement)
```

## 5.2 The pricing engine

`server/engine/engine.js`, ~3,000 lines. Franco owns it; the frontend performs
display transforms only and never computes a probability.

**Inputs per matchup:** both rosters' starters plus the user's bench for swap
pricing, a per-player projection (mean and standard deviation) from the active
import, and the league's scoring family.

**Simulation counts, as they actually are in the code:**

| Purpose | Sims |
|---|---|
| Matchup lines | 10,000 |
| Season futures and movers | 10,000 |
| Every trade evaluation | 4,000 |
| Live in-game futures | 2,500 |

Matchup lines are a Monte Carlo over split-normal player scores, and a
player's simulated score can go below 0 (interceptions, fumbles, a defense's
points allowed, a kicker's misses): no sim in the app floors a score at 0. Lineup
swap deltas use an analytic normal approximation — exact under the same model,
and fast enough to keep a full-league recompute under two seconds. Title odds
are derived as playoff probability times strength share among playoff teams, a
documented simplification.

The matchup lines and the season futures read the same simulated games. Each
team's score for the current week is drawn once per sim from its own stream
(same seed, same player draw), and both the line's win% and the
futures sim use those draws. So when one game decides an outcome, most visibly
the championship final, a finalist's matchup win% and its title odds are the
same number rather than two independent 10,000-sim estimates a few tenths apart.
The user's margin chart is built from the same draws, so its win% is the line's.
The draw is centred on each player's mean, so a simulated total already averages
its displayed projection; the score ribbons are nudged by the leftover sampling
noise (hundredths of a point) so their averages read the line's number exactly.

Every trade surface — finder, analyzer, counter-offer search — runs at the same
sim count and seed with common random numbers, so a given trade prices
identically everywhere it appears.

Outputs carry an `inputsHash` so any movement between two snapshots is
attributable.

## 5.3 Live mode

Separate path, separate maths. `server/live/liveEngine.js` runs a 30-second
loop that scrapes the NFL scoreboard once and recomputes a live overlay per
registered league. Matchup win probability is **closed form**, not simulated:
each team's total is a normal, win% is the normal CDF of the difference. It is
time-aware — a player's mean converges toward their actual score and variance
shrinks as their game clock runs — so the number updates by the play and lands
exactly on the decided outcome at final.

The reason for two engines is a product one: you cannot run ten thousand sims
per play, and a number that lags on Sunday afternoon is worse than a simpler
number that is genuinely live.

Live mode is **admin-toggled**, not automatic. Off, the module does nothing.

## 5.4 Provider layer

`server/providers/leagueProvider.js` defines the contract; nothing outside
`server/providers/` may reference provider-specific endpoints or id formats.
Every method returns provider-agnostic shapes. Sleeper and ESPN implementations
sit behind it.

Sleeper league summaries carry `previousLeagueId`, which is the only thread
back through a dynasty chain (Sleeper issues a new league id every season).
`server/leagueSuccession.js` walks that chain — bounded at six steps, with a
visited set so two leagues naming each other terminate — to find this season's
league and offer a one-click switch.

## 5.5 Projections

Six `.xlsx` files under `projections/` (QB, RB, WR, TE, K, DEF) currently
totalling **415 players**: 63 QB, 96 RB, 128 WR, 64 TE, 32 K, 32 DEF. Each row
carries per-stat projections and, crucially, a **point, floor and ceiling in
three scoring formats** (PPR, half-PPR, standard) — which is what lets the same
import serve leagues with different settings.

Admin flow: upload → preview with name-match reconciliation → confirm → import
→ activate. Confirmed name matches persist so the same reconciliation is not
re-done every week. There is also an "agreement" layer (a consensus/adjustment
tilt) with its own store and export.

## 5.6 Scouting

Harvests transaction and roster events from Sleeper and ESPN into Supabase, and
derives per-manager signals weighted by league format (redraft 1.0, keeper 0.5,
dynasty 0.25). Combined with the two subjective reads the user sets themselves
— trade-friendliness and relationship — this feeds the trade acceptance model.
Superlatives are derived per league.

## 5.7 Storage and persistence

- **Supabase** — auth (email and password), plus tables for scouting harvest,
  league agreement and league names. Three migrations.
- **Persistent disk on Render** (1 GB, mounted at `server/data`) — projection
  imports, confirmed name matches, line history, the daily player-catalog
  snapshot, and bug reports. Without the disk these are wiped every deploy.
- **localStorage** — the connected league, model overlay, per-manager trade
  reads, dismissed trade suggestions, the bet slip, and labs flags. Every read
  and write is guarded, since storage throws outright in private windows and
  some embedded webviews.

## 5.8 Operational discipline

- **TTL cache** over all provider calls, with call accounting from day one so
  aggregate volume can be watched against Sleeper's guidance of under 1,000
  calls per minute per IP. Exposed at `/api/metrics`.
- **Errors distinguish upstream from ours.** A provider timeout returns 502
  with "the league provider did not respond"; a bug in our own mapping returns
  500 and says so. They used to be indistinguishable, which sent debugging to
  Sleeper's status page for our own faults.
- **Fingerprinted assets** cached for a year, everything else briefly.
- **CORS** is mounted before every route and before any body parser.
- **Build stamp** compiled into the bundle so a device can say which build it
  is running.

## 5.9 API surface

Roughly fifty endpoints. The load-bearing ones:

**Connect and identity** — `GET /connect/:username`, `GET
/espn/connect/:leagueId`, `POST /espn/login/start`, `GET /state`, `GET
/league/:id/successor`

**Pricing** — `GET /league/:id/bootstrap`, `GET /league/:id/lines`, `GET
/league/:id/forks`, `GET /league/:id/projected-scores`, `GET
/league/:id/line-history`, `POST /league/:id/refresh`

**Trades** — `POST /league/:id/trade`, `/trade-analyze`, `/trade-counter`,
`/trade-suggestions`, `/trade-rationale`

**Season** — `POST /league/:id/predictor`, `GET /league/:id/schedule`,
`/matchups/:week`, `/transactions/:week`, `GET|POST
/league/:id/playoff-settings`

**Scouting** — `POST /scouting/harvest`, `GET /scouting/league/:id`, `PUT
/scouting/edits/:id/:managerKey`, `GET /scouting/league/:id/superlatives`

**Projections** — `GET /projections`, `/projections/consensus`,
`/projections/agreement/*`, `GET /rankings`

**Admin** — projection preview/confirm/import/activate, `POST /admin/reprice`,
`POST /admin/live`, bug reports

**Ops** — `GET /health`, `/metrics`, `/live/status`, `/nfl/schedule`, `POST
/telemetry/event`, `POST /support/bug-report`, image proxy at `/img/*`

## 5.10 Platforms

- **Web** — the primary and only complete surface. Desktop and tablet.
- **Phone web** — the gate plus the league peek. Deliberately limited.
- **iOS** — Capacitor 8 wraps the same bundle, pointed at the production API.
  Builds and runs; not submitted to the App Store.
- **Chrome extension** — published to the Chrome Web Store, unlisted, id
  `hcjemdgdjdfdjcpjliffkfboolebbidn`. Verified working against production.

## 5.11 Testing

**71 test files** run under `node --test`. Roughly half are rendered browser
tests driven by Playwright against the design fixtures; the rest are unit
tests. Alongside them: `tsc -b` as the real typecheck, an ESLint pass, a brand
check, a CSS token check, a CSS brace-balance check, and a copy scan that reads
JSX comments as UI text and enforces the product's language rules.

---

# 6. Business model

**Today:** free during the beta. Worded that way everywhere on purpose — free
that will not always be free — so introducing a price later is not a betrayal.

**Direction, not yet committed:**
- Free tier keeps the hook and the loop: your odds, your league, the share
  cards. The cards should probably never be paywalled, since they are the
  acquisition channel.
- Paid unlocks depth: full league pricing, the predictor, trade pricing.
- Seasonal rather than monthly, because fantasy is a seventeen-week spike and a
  monthly subscription bleeds churn in February.
- Likely per-league or commissioner-pays, since one commissioner brings eleven
  other people.

**Acquisition:** mobile social, and share cards forwarded into league group
chats. The product is desktop-first and the advertising is phone-first, which
is the central go-to-market tension and the reason the phone gate is a pitch
with a door rather than a wall.

---

# 7. Substantiated claims

**Marketing may print these.** Each has been verified against the running
product, not against documentation. Anything not on this list needs verifying
and adding before it is used.

| Claim | Verified as |
|---|---|
| "Priced like a sportsbook" — moneyline, spread and total on every matchup | Yes, League → This week |
| "Championship odds for every team, moving all week" | Yes, Futures view plus daily and in-game stamping |
| "10,000 simulations per matchup" | Yes, `MATCHUP_SIMS` |
| "10,000 season simulations" | Yes, `SEASON_SIMS` |
| "Works with Sleeper and ESPN" | Yes, both providers implemented |
| "Connect with just a Sleeper username" | Yes |
| "Trades priced from both sides" | Yes, both sides' title delta returned |
| "Tells you whether he'll accept" | Yes, acceptance probability on every suggestion |
| "Call the rest of the season and watch the bracket move" | Yes, Predictor |
| "Parlay your own league at fair odds" | Yes, bet slip |
| "No money, no wagering" | Yes, nothing in the product accepts a stake |
| "Free during the beta" | Yes |
| "Read-only access to your league" | Yes, no write path to any provider |
| "See your own matchup priced, with no account" | Yes, on the landing page and the phone gate |
| "One Sleeper username. No card, no account to look" | Yes |

**Do not print:**

- Any user, traction, retention or conversion figure. There are none.
- "Available on iPhone" or "in the Chrome Web Store." Neither is submitted.
- Any claim about dynasty or keeper trade pricing. It is deliberately absent.

---

# 8. Known drift and open items

## Closed by the pre-launch punch list

1. **`/demo` rendered a blank screen for anyone signed in.** ~~Open.~~
   **Fixed.** The signed-in route tree had no `/demo` and no catch-all at all,
   and a React Router `<Routes>` with nothing to match renders *null*: no error,
   no redirect, a page painted in the background colour. The bug was never
   really about `/demo`. Any typo, any stale bookmark, any renamed route did the
   same thing silently. Both trees now answer for `/demo` and both send unknown
   paths somewhere real. `test/routeCoverage.test.mjs` reads the route table
   itself, because the signed-in tree cannot be rendered without a real session,
   which is exactly how the gap survived a suite this size.
2. **The landing page understated the engine.** ~~Open.~~ **Fixed.** It read
   "5,000 per matchup" against a `MATCHUP_SIMS` of 10,000. The engine's own
   header comment (futures at "2,000-sim") and a comment in the distributions
   chart ("5,000-run sample") were stale in the same direction.
3. **A debug line shipped in the trade finder UI.** ~~Open.~~ **Fixed.** The
   funnel counts now go to the console. They are worth having when a league
   legitimately finds no deals; they are not worth showing a stranger.
4. **The Board could render as a silent empty screen.** ~~Open.~~ **Fixed, as a
   guard.** Production is healthy (`available: true`, 346 of 415 matched,
   agreement-weighted), so this was local-only: a clean checkout has no
   confirmed name matches on disk. The Board now distinguishes "the source has
   nothing" from "your filter matched nothing" rather than sending someone to
   clear filters they never set.
5. **The mobile peek's CTA had no destination.** ~~Open.~~ **Fixed.** See §4.9.
6. **Provisional pricing showed confidently wrong numbers.** ~~Open.~~
   **Fixed, and it was not what it looked like.** The reported hero at -311
   that "repriced" to +169 was not the engine and not the provisional line: both
   were frames of the loading placeholder, which drew random magnitudes between
   105 and 365 with a random sign, i.e. exactly the range real prices live in.
   It was built that way on purpose ("a book's board does not sit still while it
   works") and the reasoning was sound about a static placeholder reading as
   broken. It was wrong about the cost: a placeholder that impersonates a price
   gets screenshotted as one, and the book looks like it changed its mind by
   five hundred points. It is now a dash, with the motion carried by opacity.
   The win bar, spread, total and every projection are dashed in the same state,
   because three surviving numbers next to a dash read as the parts that are
   known, and none of them is.
7. **No rate limiting on the unauthenticated pricing path.** ~~Open.~~
   **Fixed.** A fixed window, 20 requests per IP per minute, on
   `/connect/:username`, `/league/:id/bootstrap` and `/league/:id/lines`. Those
   three are everything the phone gate touches and the only expensive routes a
   stranger can reach without an account. `trust proxy` is now set, without
   which `req.ip` is the proxy for every request and the limiter counts the
   entire internet as one visitor, refusing real people during exactly the spike
   it exists to survive.

## Found on the way, and fixed

8. **The Hub priced both teams as the favourite.** The opponent's moneyline was
   derived by subtracting a delta measured in odds-space from a baseline price.
   American odds are not linear, so the result was not the price of anything;
   at baseline the delta is zero and it looked correct, so it only went wrong
   once somebody changed a lineup, which is the entire point of that screen.
   From -260/+210 a swap could produce two underdogs in one game, and the demo
   is a marketing destination. It is now converted from the opponent's win
   probability, which cannot break the invariant: the two probabilities sum to
   100, so exactly one side is above even money. Extracted to
   `src/utils/matchupSides.ts` and unit tested.
9. **The phone peek blamed the user for a league that was merely syncing.** With
   pricing unavailable the futures list is empty, the user is not found in it,
   and the screen said "we found your league but could not find your team in
   it". Untrue, and on the surface most paid traffic lands on. It now waits
   (six tries, two seconds apart) and, if the import really is stuck, says the
   league is still being priced.
10. **`NO_VALUE`.** The two copy checks disagreed about a bare dash: `copyScan`
    exempts it by design, `brand-check` has no exemption and scans a fixed file
    list, so the identical literal was legal in one component and a failure in
    its neighbour. The mark now has one definition in `formatOdds.ts`, which is
    where a shared product convention belonged anyway.

11. **The season is followed automatically, not offered.** A dynasty or keeper
    league whose season has rolled over is switched to the current one on load:
    we know what season it is, Sleeper's chain is public, and there is nothing
    for a person to decide. Asking someone to confirm the repair is asking them
    to approve a fault they did not cause. It leaves a short amber receipt
    naming the league it moved to, because a board that silently fills with
    different teams is indistinguishable from a bug. The receipt lives in
    sessionStorage, since switching leagues remounts the component that set it.
    The loud red warning survives only for a league nobody has rolled over yet.
12. **The shell's notice strip was invisible, for the second time.** It was
    sticky at the header's height, which double-counts the header because the
    scrollport already starts below it: the strip reserved its slot at the top
    of the content and painted itself 80px lower, behind the Hub's own sticky
    season band, which had the same z-index and came later in the document. The
    user saw an empty gap and no message, which is exactly what it looks like.
    It is now a single fixed strip (`ShellNotices`) that measures itself and
    publishes `--shell-notice-height` so the shell can pad the content. The
    Hub's band keeps `top: 0`, which is already correct because a sticky offset
    measures from the scrollport's padded content box; offsetting it again by
    the strip's height was what left a band of empty page under the notice.
13. **Dynasty leagues now say what they are missing.** Trades are hidden in
    these leagues and that call stands, but hiding a tab explains nothing. An
    amber, dismissible note says trade pricing is off until the engine can
    value picks and future seasons, and that every player value and ranking is
    for this season alone. Amber rather than red: a healthy league on a
    supported path is not an alarm, and an alarm that fires on one teaches
    people to stop reading alarms.
14. **The pricing placeholder is back, in costume.** Removing the churn was the
    wrong fix for the right diagnosis. The reported "-311 repricing to +169"
    really was two frames of the loading state, but the fault was never the
    movement: it was that every frame drew a real-looking magnitude in the same
    face and colour as a settled price. A frozen board reads as broken, so the
    churn is the design. It now runs dimmed and in the mono face rather than
    the display face every real price uses.

20. **The landing page is the ticket window.** See §4.2a. Two engineering
    notes ride with it: `GET /connect/:username` is now cached for five
    minutes, because `/` is the first thing every ad click touches and the
    lookup is three upstream calls; and the anonymous funnel fires telemetry
    (view, username submitted, priced, account-create clicked, and each door),
    since peek-to-signup is the headline metric and the ESPN door's click rate
    is what says how urgent the Chrome Web Store submission is.
21. **`brand-check` is not in `npm test`.** It is a separate script, so a stale
    file path in its target list (which the landing rewrite created) fails only
    when someone runs it by hand. Worth folding into the suite.

22. **A dynasty league was offered twice, a year apart.** The username lookup
    merges this season and last on purpose (Sleeper's idea of the current
    season can lag in the off-season), and Sleeper does not roll a dynasty
    league forward: each season is a new league with the same name. So a
    dynasty manager saw two identical entries and no way to tell which was
    current. `visibleLeagues` now drops any league another league in the list
    replaced, using `previous_league_id`, which both ends of are already in
    hand, and then shows only the current season **when there is one**. The
    blunt season filter alone would have resurrected the off-season bug the
    merge exists to solve.
23. **The dynasty scope note reached the app but not the funnel.** Both
    anonymous screens render above the app shell, which is where the note
    lives, so a dynasty manager arriving from an advert saw trade and ranking
    claims that do not apply to their league. The peek and the landing book now
    carry a short version, and the pitch beside it drops the trade-finder
    sentence in those leagues: saying "trade pricing is off" and "plus a trade
    finder" two sentences apart is the product contradicting itself on the
    screen where it is asking to be believed.
24. **The sign-up exemption disabled the phone gate for the whole visit.**
    `useIsPhone` read `window.location` once in an effect with no dependencies,
    which was fine while every exemption was a property of the visit. The
    sign-up exemption is a property of one path, so a phone that reached
    `/signin?sleeper=` and then navigated got the entire desktop app, which is
    the outcome the gate exists to prevent, through the door added to help
    them. It now reads the router and re-evaluates on every route, in both
    directions.

22. **The published connector was older than the source.** The 1.0.0 zip was
    made by hand, so the localhost content-script matches added afterwards were
    never in it: the connector could not be exercised against a dev server at
    all, which is why the ESPN path had only ever been tested by clicking
    production. `npm run package-extension` builds the zip now, and does the
    one thing a hand-made zip cannot: it STRIPS localhost from what ships.
    Granting it to every installed copy would hand the user's ESPN cookies to
    anything serving on those ports on their machine, which contradicts the one
    sentence the extension is sold on. The source keeps it so the path stays
    developable, and a test asserts the two cannot drift.
23. **The connector's welcome page was three steps, and the first was
    housekeeping.** "Pin it, so you can see it working" is a thing nobody has
    to do, in the position of the thing everybody has to do; the last step said
    "paste your league URL" without saying where a league URL comes from, which
    is the only part anybody was stuck on. It is two steps now, the first ticks
    itself off when ESPN is already signed in (an extension page can simply
    look), and the league link is shown as the thing it looks like in the
    address bar.

24. **The Hub's loading state was a different page from the Hub.** Switching
    leagues clears bootstrap outright, so this screen is what every switch
    passes through, and it had drifted from the page it precedes in two ways
    at once. It carried its own two-column root grid at 1024px and 400px
    against the loaded page's 1200px and 384px, so between those breakpoints
    the skeleton drew a rail beside the hero that the real Hub stacks below
    the main column: measured, the rail moved 1265px down the page when the
    league landed, and even on a wide desktop every column shifted. And the
    card it drew on the right was "Your lineup", a module the Hub stopped
    having when the lineup became "Lineup vs lineup" in the main column, so
    the wait was spent learning a shape that was not coming. It now renders
    inside `matchup-page__frame`, the loaded page's own layout, and skeletons
    the modules that actually arrive at the heights they actually have (65px
    slot rows, read off the real board). It also said "Pricing your league"
    three times at once, once as an amber chip styled exactly like a live
    price, beneath a header already carrying a SYNCING chip; the page says it
    once now, dimmed and in mono, which is the treatment the pricing
    placeholder settled on in 14. `test/hubColdFrame.test.mjs` measures the
    two states of one page load against each other, which is the only way
    either fault is visible: both states look fine on their own.

25. **The week at a glance read Monday night off the scoreboard.** Reported
    midway through Monday Night Football: the biggest favourite was a team
    that had already won, printed as a check, the closest line was -313, and
    the biggest move was 59.9pp. All four cards were reductions over the live
    board, and after kickoff a game's price is the engine reading the score.
    Static pricing pins every player who has played to his real points
    (`pinLeagueActuals`), the live overlay does the same by the play, and the
    six-hour scheduler keeps stamping those prices into line history, so the
    served line and the latest snapshot the move was measured to both had
    Sunday in them. The glance now reads each game at its own close: the
    last snapshot strictly before the first kickoff among both lineups'
    starters, with kickoff times from `/api/nfl/schedule` and the scoreboard
    and points as a backstop. A game that has not started still reads the
    board, so its move is still the card's own arrow. The rule is
    `src/utils/weekGlance.ts`; `test/weekGlance.test.mjs` fails on reading a
    started game live, on a close stamped at the kickoff itself, on a move
    measured past kickoff, on seating a closed game by the live leader, on a
    missing close falling back to the live line, and on the League page no
    longer passing its kickoffs. `test/weekGlanceKickoff.test.mjs` draws that
    Monday at `/design/board-row/kickoff` and fails when the kickoffs do not
    reach the rule.
26. **"Who do I start?" weighed players who had already played.** Tap a
    starter whose game was over, then a bench player whose game was also
    over, and the sheet opened with a verdict on projection about two settled
    scores. Every row already showed where its game stood; who could be picked
    was decided by position alone. A player whose game has kicked off is now
    out of the comparison, read off the same scoreline the row draws, so a row
    cannot show its game under way and still offer itself. The lock takes the
    tap away and nothing else: no lift under the pointer, no pointer cursor,
    and no extra dimming, because live rows are meant to stand out once the
    finished ones fade. The hint that counts who could take your pick's slot
    counted starters only and ignored kickoffs, so by Sunday afternoon it sent
    you to pick players who could not be picked; it now counts the bench too
    and skips anyone locked. The engine was already right: its swap
    suggestions never offered a locked starter or bench player.
    `test/hubLockedCompare.test.mjs` runs a Sunday afternoon at
    `/design/matchup?pregame&liveGames` and fails on a locked player being
    pickable, on a locked card lifting or dimming, and on the old count.

## Still open

15. **`server/engine/leverage.js` is not wired to a route.** The file documents
    this itself, along with the reason and the two ways through, both Franco's
    call.
16. **The demo is Hub-only.** Clicking League, Trades or Board from `/demo`
    still bounces to the sign-up wall. That is now deliberate rather than
    accidental: the wall says "Sign in to open the full book" instead of
    silently swapping in a form.
17. **Not shipped:** App Store submission, and a `/parlay` engine endpoint for
    exact same-game pricing. The Chrome extension is published (unlisted).
18. **The store URL was a build-time variable with a blank default.**
    ~~Open.~~ **Fixed, and the fix was to stop it being configuration.** The
    value lived in `render.yaml`, which manages staging only; production is
    configured in the Render dashboard and the frontend is a separately built
    CDN bundle, so the variable could be "set" while the shipped bundle still
    carried an empty string. It did: production was polled for twenty minutes
    and served the same bundle hash (`index-D910g9HW.js`) throughout with the
    extension id absent, because a build-time variable also needs a **rebuild**
    after it is set. Meanwhile the connect screen told every ESPN user the
    connector was unpublished while it sat published in the store - a silent
    failure that said something reassuring. The published id is a public
    constant that does not change for the life of the listing, so it is now
    the default in `src/utils/espnExtension.ts`; the environment variable
    survives only as an override for pointing staging at a test listing. The
    "not published yet" branch is gone from the connect screen, because it
    could now only fire as a lie. `test/connectorStoreUrl.test.mjs` runs
    against a default build with no variable set, which is the build that
    broke, and welds `render.yaml` to the code so the two cannot drift.
19. **The connector's fonts shipped as system stacks.** Only the colours were
    copied from the app's tokens; the two font tokens were left as
    `ui-sans-serif` and `ui-monospace`, so the one screen that exists to
    reassure somebody they installed the right thing looked like a stranger's.
    Fixed in 1.0.1, packaged by `npm run package-extension` and uploaded to
    the store by Andre. Not independently verifiable from here: the store's
    listing page is client-rendered and answers 200 for any id, real or not,
    so a fetch proves nothing about whether a listing exists.
20. **The rate limiter is per instance.** In memory, so the real ceiling is
    20/min x instances. Worth knowing rather than a reason to reach for a
    shared store on a service running one box.
21. **The switcher named leagues after the manager.** ~~Open.~~ **Fixed.**
    `leagueLabel` fell back to `displayName`, which is the account holder's
    name and byte-identical on every row, so an account with fifteen leagues
    showed "Andre Vla..." where the league name goes. It distinguished
    nothing and read as a league actually called that. The row with no
    `leagueName` yet is exactly the unconfirmed ESPN row, so the one row that
    most needed identifying was the one guaranteed to wear somebody's name.
    The fallback now carries the league id, which is ugly and is the only
    thing to hand that differs between two unnamed leagues.
22. **"Action needed" was a dead end.** ~~Open.~~ **Fixed.** Pressing an
    unconfirmed ESPN row routed to a bare `/league#connect-espn`, which opens
    the empty "Bring your ESPN league in" form and asks somebody to paste a
    URL for a league the account is already showing them a row for. The route
    now carries `espnLeagueId` and `espnSeason`, the League page hands them to
    `EspnConnect`, and the connect screen looks the league up on arrival, so
    the row lands on that league's team picker. Pre-filling alone was not
    enough: a filled form with a button still asks someone to re-submit a
    league they did not type.
23. **Full dynasty support.** Pick and future-season valuation is the missing
    piece, and until it exists the note in 13 is the honest position.
24. **Everything else that reads a week's close still reads the scoreboard.**
    Found while fixing 25. `closingLine` in `src/utils/vsBook.ts` is the last
    snapshot of the week, and every snapshot after a game kicks off has its
    played points pinned in. So the record against the book grades against a
    spread already close to the final margin, the Book's "longest price to
    come in" and "worst beat" read closing probabilities that are mostly 0 or
    100 by then, and the Time Machine's matchup lines are post-game. (Its
    futures, and the ticket, are right to read the end of the week: results
    are supposed to move a title price.) On the board itself, the card arrows
    and the rail's line-movement chart also run on past kickoff; the kickoff
    fixture shows a decided game at ▲41.9. The fix is the rule the glance now
    uses, and `/api/nfl/schedule` serves past weeks' kickoffs. Separately,
    found by reading and not yet checked against a real week's grades: the
    engine stores a favourite's spread as positive (`a.mean - b.mean`), while
    `covered()` and `test/vsBook.test.mjs` assume the board's sign, negative
    for the favourite, which would grade every game the wrong way round.
27. **The finder's two new candidate filters live in the engine file.**
    `givePosition` and `shape` in `suggestTrades` (`server/engine/engine.js`)
    are the same kind of thing as the existing `position` filter: they skip
    combos before the sim and touch no simulation, pricing or odds maths.
    They were added for the ticket without Franco's sign-off, so they want a
    look. Related and open: the design fixture answers every
    `trade-suggestions` call with the same five deals regardless of the ask,
    so the position and player legs are only exercised against a real league;
    `server/` has no test for the two filters (nothing under `server/` runs in
    `npm test` anyway, see above); and `src/components/trade/LeagueDealBoard.tsx`
    was already orphaned before the ticket and still is.
28. **Pins do not follow you to another device.** They live in local storage
    because `olympus_leagues` has no column for one. Adding `pinned_at
    timestamptz` and syncing it is the fix, with the same tolerate-the-missing-
    column handling `league_name` got. Related: the account menu's pin button
    and "Choose Sleeper leagues" action have no rendered test, because the
    design fixtures have no signed-in session and the menu draws nothing
    without one. The same controls on the phone Hub and the sheet itself are
    covered by `test/leaguePicker.test.mjs`. And without an account (fixtures
    only; the app sits behind sign-in) leagues ticked on in the sheet last
    the session, since the list is rebuilt from account rows on load.
29. **The trade board is desktop-first and the phone has not been reviewed.**
    The lanes stack at narrow widths and the sheets become bottom sheets, but
    nobody has looked at the board on a phone since the lanes replaced the
    cards (user: desktop only for now, 2026-10-05). Related and open: the
    board is registered for a manager only when they open the Trades tab, so
    the first open shows the scan as a screen for about a minute rather than
    a board; the trade sender's own UI (autopilot, offers) is still there and
    the user considers it a side project to remove; and the live walk's
    acceptance word reads from your saved manager reads, which only the
    builder's scouting panel sets, so most lanes say "Unread" until then.
30. **The visual pass is half done.** On 2026-10-08 a design critique
    (`docs/design-critique-2026-10-08.md`) found the app's generated feel came
    from tracked uppercase everywhere, 9 to 10px type, bold on everything,
    the price face doing every job, and sheen, glow and grain on every
    surface. The token and CSS sweep landed (one eyebrow style, 11px floor,
    decoration removed, the green header dot gone, `scripts/css-check.mjs`
    in `npm run lint`). Staatliches stays on titles, team names and buttons
    by the user's choice; a Hanken version was tried and reverted. Still
    open, in order: the 13px body floor and a 400/500 weight default; the
    layout pass (rows become rows with dividers, one surface per region, one
    home per number, the line movement chart collapses to a sparkline until
    it moves); spacing and radius snapped to the token scale; and two calls
    for the user, the landing page (left-aligned, the real board beside the
    form, no blobs) and the Sign-in card (no card, build string behind a dev
    flag). Board values are still set in the price face, whose 1 reads as an
    I, until the layout pass moves them to mono.
31. **The switcher kept leagues for ever.** ~~Open.~~ **Fixed 2026-10-09.**
    Andre's phone showed fifteen rows, ten of them bare ids: five 2025 copies
    of leagues he also held for 2026 (Sleeper mints a new league every
    season), three test leagues deleted in July, and two private ESPN
    leagues. Nothing on the client ever asked whether a row still meant
    anything: the league sheet only removes what Sleeper still lists, and
    the name refresh only asks about the current season, so an old row could
    never be named and never be removed. `priorSeasonLeagues` and
    `deadSleeperLeagues` (`src/contexts/leagueRows.ts`) now prune on both
    reads, the account rows and the Sleeper answer, through the same
    tombstone-and-delete a manual removal uses, and the open league is
    released if it was one of them. The `league_name` column was added to
    `olympus_leagues` the same day, and a device that knows a name for a
    nameless row writes it back once, which is how the ESPN rows get named
    on a second device. Still open: a private ESPN league connected on one
    device shows its id on another until the first device opens the app
    again; a server-side name fetch with the stored cookies would close
    that. Guard: `test/leaguePruning.test.mjs`.
