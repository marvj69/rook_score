"use strict";

// Loaded when the win-probability explanation opens.

const PROBABILITY_CHART = { width: 320, height: 196, left: 34, right: 14, top: 24, bottom: 44 };

// Replays the game one hand at a time through the same calculator the score
// screen uses. A bid that is already chosen adds one more point, so the last
// point always equals the number shown in the app.
function buildProbabilityTimeline(games) {
  const rounds = Array.isArray(state.rounds) ? state.rounds : [];
  const start = sanitizeTotals(state.startingTotals);
  const points = [{ hand: 0, ...start, prob: start.us || start.dem ? null : 50 }];
  const chance = snapshot => toDisplayProbabilityPercents(snapshot.probUs).us;
  rounds.forEach((round, index) => {
    const totals = sanitizeTotals(round?.runningTotals);
    const afterHand = { ...state, rounds: rounds.slice(0, index + 1), biddingTeam: "", bidAmount: "", customBidValue: "" };
    points.push({ hand: index + 1, us: totals.us, dem: totals.dem, prob: chance(getWinProbabilitySnapshot(afterHand, games)) });
  });
  const bid = rounds.length ? getActiveBid(state) : null;
  if (bid) points.push({ ...points[points.length - 1], bid: bid.amount, prob: chance(getWinProbabilitySnapshot(state, games)) });
  return points;
}

const probabilityShortName = (name, max = 16) => (String(name).length > max ? `${String(name).slice(0, max - 1)}…` : String(name));
const probabilityWhole = value => String(Math.round(parseFiniteNumber(value, 0)));
// A score can be negative; "220 – -20" reads as a typo, so negatives get a real minus sign.
const probabilityScore = value => String(parseFiniteNumber(value, 0)).replace(/^-/, "−");
const probabilitySigned = value => `${value >= 0 ? "+" : "−"}${probabilityWhole(Math.abs(value))}`;

function probabilityReadout(point, usName, demName) {
  const prob = parseFiniteNumber(point?.prob, 50);
  const hand = point.bid ? `Bid ${point.bid}` : point.hand === 0 ? "Start" : `Hand ${point.hand}`;
  const score = `${probabilityScore(point.us)} – ${probabilityScore(point.dem)}`;
  const leader = prob === 50 ? "Even 50%" : prob > 50 ? `${usName} ${probabilityWhole(prob)}%` : `${demName} ${probabilityWhole(100 - prob)}%`;
  return { hand, score, leader, side: prob > 50 ? "us" : prob < 50 ? "dem" : "even" };
}

// Center-out bar on a 0-100 track: grows right for Us, left for Dem.
function probabilityCenterBar(value, maxAbs) {
  const half = maxAbs > 0 ? Math.min(50, (Math.abs(value) / maxAbs) * 50) : 0;
  const left = value >= 0 ? 50 : 50 - half;
  return `<span class="probability-track" aria-hidden="true"><i class="probability-track-fill probability-track-fill--${value >= 0 ? "us" : "dem"}" style="left:${left.toFixed(2)}%;width:${half.toFixed(2)}%"></i></span>`;
}

function probabilitySplitBar(usPercent, usName, demName) {
  const us = Math.min(100, Math.max(0, parseFiniteNumber(usPercent, 50)));
  return `
    <div class="probability-split" role="img" aria-label="${usName} ${probabilityWhole(us)} percent, ${demName} ${probabilityWhole(100 - us)} percent">
      <span class="probability-split-us" style="width:${us.toFixed(2)}%"></span>
      <span class="probability-split-dem" style="width:${(100 - us).toFixed(2)}%"></span>
      <i class="probability-split-mid"></i>
    </div>`;
}

function probabilityRaceBars(scores, usName, demName) {
  const row = (side, name, total) => `
      <div class="probability-race-row">
        <span>${name}</span>
        <span class="probability-race-track" aria-hidden="true"><i class="probability-race-fill probability-race-fill--${side}" style="width:${Math.min(100, Math.max(0, total / 5)).toFixed(1)}%"></i></span>
        <b>${total}</b>
      </div>`;
  return `
    <div class="probability-race" aria-label="Score progress toward 500">
      <p class="probability-eyebrow">Race to 500</p>${row("us", usName, scores.us)}${row("dem", demName, scores.dem)}
    </div>`;
}

// 100 similar games: one dot each, Us first. Makes "62%" concrete.
function probabilityDotGrid(usPercent, usName, demName) {
  const usDots = Math.min(99, Math.max(1, Math.round(parseFiniteNumber(usPercent, 50))));
  let dots = "";
  for (let i = 0; i < 100; i++) {
    const cx = 6 + (i % 10) * 11.5;
    const cy = 6 + Math.floor(i / 10) * 11.5;
    dots += `<circle class="probability-dot probability-dot--${i < usDots ? "us" : "dem"}" cx="${cx}" cy="${cy}" r="4.3" style="animation-delay:${i * 7}ms"/>`;
  }
  return `
    <div class="probability-dots">
      <svg viewBox="0 0 120 120" role="img" aria-label="Of 100 similar games, ${usDots} go to ${usName} and ${100 - usDots} to ${demName}">${dots}</svg>
      <div class="probability-dots-key">
        <p><b class="probability-key-us">${usDots}</b> of 100 similar games go to <strong>${usName}</strong></p>
        <p><b class="probability-key-dem">${100 - usDots}</b> go to <strong>${demName}</strong></p>
        <p class="probability-note">If the model is accurate. Each dot is one imagined game.</p>
      </div>
    </div>`;
}

function probabilityTimelineChart(points, usName, demName, usShort, demShort) {
  const { width: W, height: H, left: L, right: R, top: T, bottom: B } = PROBABILITY_CHART;
  const plotW = W - L - R;
  const plotH = H - T - B;
  const x = index => L + (points.length > 1 ? (index / (points.length - 1)) * plotW : 0);
  const y = prob => T + (1 - prob / 100) * plotH;
  const mid = y(50);
  const coords = points.map((point, index) => `${x(index).toFixed(1)},${y(point.prob).toFixed(1)}`);
  const line = `M${coords.join(" L")}`;
  const area = `M${x(0).toFixed(1)},${mid.toFixed(1)} L${coords.join(" L")} L${x(points.length - 1).toFixed(1)},${mid.toFixed(1)} Z`;
  const grid = [25, 50, 75].map(value => `
        <line class="probability-grid${value === 50 ? " probability-grid--mid" : ""}" x1="${L}" x2="${W - R}" y1="${y(value).toFixed(1)}" y2="${y(value).toFixed(1)}"/>
        <text class="probability-axis" x="${L - 6}" y="${(y(value) + 3.5).toFixed(1)}" text-anchor="end">${value}%</text>`).join("");
  const step = Math.max(1, Math.ceil((points.length - 1) / 6));
  const xLabels = points.map((point, index) => (
    index === 0 || index === points.length - 1 || (index % step === 0 && points.length - 1 - index >= step / 2)
      ? `<text class="probability-axis" x="${x(index).toFixed(1)}" y="${H - B + 14}" text-anchor="middle">${point.bid ? "Bid" : point.hand === 0 ? "Start" : `#${point.hand}`}</text>` : ""
  )).join("");
  const radius = points.length > 16 ? 2.4 : 3.6;
  const dots = points.map((point, index) => (
    point.hand === 0 ? "" : `<circle class="probability-point probability-point--${point.prob >= 50 ? "us" : "dem"}" cx="${x(index).toFixed(1)}" cy="${y(point.prob).toFixed(1)}" r="${radius}"/>`
  )).join("");
  const data = points.map((point, index) => [x(index).toFixed(1), y(point.prob).toFixed(1), point.hand, point.us, point.dem, point.prob, point.bid || 0].join(",")).join(";");
  const lastIndex = points.length - 1;
  const readout = probabilityReadout(points[lastIndex], usName, demName);

  return `
    <div class="probability-chart" data-probability-chart="timeline" data-points="${data}" data-us-name="${usName}" data-dem-name="${demName}" tabindex="0" role="group" aria-label="Win probability after each hand. Use the left and right arrow keys to inspect a hand.">
      <div class="probability-readout" aria-live="polite">
        <strong data-readout="hand">${readout.hand}</strong>
        <span data-readout="score">${readout.score}</span>
        <em class="probability-readout-prob probability-readout-prob--${readout.side}" data-readout="leader">${readout.leader}</em>
      </div>
      <svg viewBox="0 0 ${W} ${H}" aria-hidden="true" focusable="false">
        <defs>
          <clipPath id="probabilityClipUs"><rect x="0" y="0" width="${W}" height="${mid.toFixed(1)}"/></clipPath>
          <clipPath id="probabilityClipDem"><rect x="0" y="${mid.toFixed(1)}" width="${W}" height="${H}"/></clipPath>
        </defs>
        <text class="probability-side-label probability-side-label--us" x="${L}" y="${T - 10}">▲ ${usShort} ahead</text>
        <text class="probability-side-label probability-side-label--dem" x="${L}" y="${H - 6}">▼ ${demShort} ahead</text>
        ${grid}
        <path class="probability-area probability-area--us" d="${area}" clip-path="url(#probabilityClipUs)"/>
        <path class="probability-area probability-area--dem" d="${area}" clip-path="url(#probabilityClipDem)"/>
        <path class="probability-line" d="${line}" pathLength="1"/>
        ${dots}
        <g class="probability-scrub" data-scrub>
          <line x1="${x(lastIndex).toFixed(1)}" x2="${x(lastIndex).toFixed(1)}" y1="${T}" y2="${H - B}"/>
          <circle cx="${x(lastIndex).toFixed(1)}" cy="${y(points[lastIndex].prob).toFixed(1)}" r="6"/>
        </g>
        ${xLabels}
      </svg>
    </div>`;
}

// One bar per hand: how far that hand moved Us's chance, in percentage points.
function probabilitySwingChart(points, usName, demName) {
  const { width: W, left: L, right: R } = PROBABILITY_CHART;
  const H = 76;
  const plotW = W - L - R;
  const deltas = points.slice(1).map((point, index) => ({ name: point.bid ? "the bid" : `hand ${point.hand}`, delta: point.prob - points[index].prob }));
  const maxAbs = Math.max(8, ...deltas.map(item => Math.abs(item.delta)));
  const mid = H / 2;
  const slot = plotW / Math.max(1, points.length - 1);
  const barWidth = Math.min(18, Math.max(3, slot * 0.6));
  const bars = deltas.map((item, index) => {
    const cx = L + ((index + 1) / Math.max(1, points.length - 1)) * plotW;
    const height = Math.max(1.5, (Math.abs(item.delta) / maxAbs) * (mid - 6));
    const top = item.delta >= 0 ? mid - height : mid;
    return `<rect class="probability-swing-bar probability-swing-bar--${item.delta >= 0 ? "us" : "dem"}" x="${(cx - barWidth / 2).toFixed(1)}" y="${top.toFixed(1)}" width="${barWidth.toFixed(1)}" height="${height.toFixed(1)}" rx="2"><title>${item.name}: ${probabilitySigned(item.delta)} points</title></rect>`;
  }).join("");
  const biggest = deltas.reduce((best, item) => (Math.abs(item.delta) > Math.abs(best.delta) ? item : best), deltas[0]);
  const biggestText = biggest.delta === 0
    ? "No hand moved the odds."
    : `Biggest swing: ${biggest.name}, ${probabilityWhole(Math.abs(biggest.delta))} points toward <strong>${biggest.delta > 0 ? usName : demName}</strong>.`;
  return `
    <div class="probability-swings" data-probability-chart="swings">
      <p class="probability-eyebrow">Change per hand</p>
      <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Change in ${usName}'s win probability for each hand">
        <line class="probability-grid probability-grid--mid" x1="${L}" x2="${W - R}" y1="${mid}" y2="${mid}"/>
        <text class="probability-axis" x="${L - 6}" y="${mid + 3.5}" text-anchor="end">0</text>
        <text class="probability-axis" x="${L - 6}" y="12" text-anchor="end">${usName.length > 6 ? "▲" : `▲ ${usName}`}</text>
        <text class="probability-axis" x="${L - 6}" y="${H - 4}" text-anchor="end">${demName.length > 6 ? "▼" : `▼ ${demName}`}</text>
        ${bars}
      </svg>
      <p class="probability-note">${biggestText}</p>
    </div>`;
}

// Each step that moved the number, in the order the calculator applies them.
function probabilityStageChart(stages, usName) {
  const rows = stages.map((stage, index) => {
    const delta = index > 0 ? stage.us - stages[index - 1].us : 0;
    return `
        <div class="probability-stage${index === stages.length - 1 ? " probability-stage--final" : ""}">
          <span class="probability-stage-label">${stage.label}</span>
          ${probabilityCenterBar(stage.us - 50, 50)}
          <b>${stage.us}%</b>
          <small>${delta ? probabilitySigned(delta) : ""}</small>
        </div>`;
  }).join("");
  return `
    <div class="probability-card" data-probability-chart="stages">
      <p class="probability-eyebrow">Chance for ${usName}, step by step</p>
      ${rows}
      <p class="probability-note">Bars grow from 50% toward the side that is ahead. The last row is the number on the score screen.</p>
    </div>`;
}

// The two ways the bid can go, from the side of the team that took it.
function probabilityBidCard(bid, bidderName) {
  const row = (label, probUs) => {
    const chance = bid.side === "us" ? probUs : 1 - probUs;
    const percent = chance === 0 || chance === 1 ? chance * 100 : toDisplayProbabilityPercents(chance).us;
    return `
      <div class="probability-race-row">
        <span>${label}</span>
        <span class="probability-race-track" aria-hidden="true"><i class="probability-race-fill probability-race-fill--${bid.side}" style="width:${percent}%"></i></span>
        <b>${percent}%</b>
      </div>`;
  };
  return `
    <div class="probability-card" data-probability-chart="bid">
      <p class="probability-eyebrow">What ${bid.amount} is worth to ${bidderName}</p>${row("Make it", bid.made)}${row("Go set", bid.set)}
      <p class="probability-note">The chance ${bidderName} wins the game after each result. 100% or 0% means that result ends it.</p>
    </div>`;
}

function generateProbabilityBreakdown() {
  if (!state.showWinProbability || !state.rounds || state.rounds.length === 0 || state.gameOver) {
    return "";
  }

  const games = getRatedGames();
  const snapshot = getWinProbabilitySnapshot(state, games);
  const winProb = getWinProbability(state, games);
  const timeline = buildProbabilityTimeline(games);
  const { bid, players, mustWin } = snapshot;
  const labelUs = state.usTeamName || "Us";
  const labelDem = state.demTeamName || "Dem";
  const usName = escapeHtmlValue(labelUs);
  const demName = escapeHtmlValue(labelDem);
  const roundCount = state.rounds.length;
  const scores = sanitizeTotals(state.rounds[roundCount - 1]?.runningTotals);
  const lead = scores.us - scores.dem;
  const leadText = lead === 0 ? "The score is tied." : `${lead > 0 ? usName : demName} leads by ${Math.abs(lead)} points.`;
  const percent = value => `${toDisplayProbabilityPercents(value).us}%`;
  const favored = winProb.us === 50 ? "" : winProb.us > 50 ? "us" : "dem";
  const handCount = WIN_PROB_MODEL.hands.toLocaleString("en-US");
  const gameCount = WIN_PROB_MODEL.games.toLocaleString("en-US");
  const bidderName = bid?.side === "us" ? usName : demName;
  const playersMove = players.active && winProb.us !== toDisplayProbabilityPercents(snapshot.beforePlayers).us;

  const sources = ["the score", bid && `the ${bid.amount} bid`, players.active && "saved player results"].filter(Boolean);
  const sourceText = sources.length > 1 ? `${sources.slice(0, -1).join(", ")} and ${sources[sources.length - 1]}` : sources[0];

  const stages = [{ label: "Score", us: toDisplayProbabilityPercents(snapshot.score).us }];
  if (bid) stages.push({ label: `Bid of ${bid.amount}`, us: toDisplayProbabilityPercents(snapshot.beforePlayers).us });
  if (players.active) stages.push({ label: "Player history", us: winProb.us });

  const playerStatus = playersMove
    ? `For this game, player history moves ${usName} from <strong>${percent(snapshot.beforePlayers)}</strong> to <strong>${winProb.us}%</strong>.`
    : players.playersWithHistory > 0
      ? "Saved history is available, but the two sides are close enough that it does not change the number."
      : "No saved results for these players yet, so nothing is added here.";

  const paperStart = timeline[0].prob === null ? timeline[0] : null;
  const estimates = paperStart ? timeline.slice(1) : timeline;
  const prior = WIN_PROB_MODEL.players;

  return `
    <div class="probability-explanation">
      <section class="probability-live" data-probability-section="estimate" aria-labelledby="probabilityLiveTitle">
        <h3 id="probabilityLiveTitle">The estimate right now</h3>
        <div class="grid grid-cols-2 gap-4 mb-4">
          <div class="probability-team probability-team--us"><span>${usName}</span><strong>${winProb.us}%</strong>${favored === "us" ? '<em class="probability-favored">Favored</em>' : ""}</div>
          <div class="probability-team probability-team--dem"><span>${demName}</span><strong>${winProb.dem}%</strong>${favored === "dem" ? '<em class="probability-favored">Favored</em>' : ""}</div>
        </div>
        ${probabilitySplitBar(winProb.us, usName, demName)}
        <p class="probability-hand-summary">After hand ${roundCount}: <strong>${probabilityScore(scores.us)} to ${probabilityScore(scores.dem)}</strong>. ${leadText}${bid ? ` ${bidderName} has bid <strong>${bid.amount}</strong>.` : ""}</p>
        ${probabilityRaceBars(scores, usName, demName)}
        <p class="probability-note">Based on ${sourceText}.</p>
      </section>
      ${bid ? probabilityBidCard(bid, bidderName) : ""}

      <section class="probability-overview probability-card" data-probability-section="overview" aria-labelledby="probabilitySimpleTitle">
        <h3 id="probabilitySimpleTitle">The simple explanation</h3>
        <p>This is each team's chance of <strong>winning the whole game</strong>.</p>
        <p>From the current score, the rest of the game is played out hand by hand, using how often bids were made and how the points fell in ${handCount} real hands. The number is how often each side ends up winning. ${bid ? "The bid on the table narrows down the next hand. " : "Choosing a bid updates it. "}Saved results for the named players can then move it.</p>
        ${probabilityDotGrid(winProb.us, usName, demName)}
      </section>

      <section class="probability-card probability-timeline" data-probability-section="timeline" aria-labelledby="probabilityTimelineTitle">
        <h3 id="probabilityTimelineTitle">How the odds moved</h3>
        <p class="probability-note">${paperStart ? `Paper score ${probabilityScore(paperStart.us)} – ${probabilityScore(paperStart.dem)}. Estimates begin with the first tracked hand. ` : ""}Tap or drag across the chart to see any hand.</p>
        ${probabilityTimelineChart(estimates, usName, demName, escapeHtmlValue(probabilityShortName(labelUs)), escapeHtmlValue(probabilityShortName(labelDem)))}
        ${estimates.length > 1 ? probabilitySwingChart(estimates, usName, demName) : ""}
      </section>

      <section class="probability-depth" data-probability-section="details" aria-labelledby="probabilityDetailTitle">
        <h3 id="probabilityDetailTitle">How it is calculated</h3>
        ${stages.length > 1 ? probabilityStageChart(stages, usName) : ""}
        <section class="probability-detail" data-probability-step="score">
          <h4><span class="probability-badge">1</span>Play out the game from the score</h4>
          <p>At each possible score, the app knows how often a side wins when the remaining hands go the way real ones did. That comes from ${gameCount} finished games.</p>
          <p>The game ends the way it does here: make your bid at 500 or more, ${mustWin ? "or" : "have 500 or more when the other side is set, or"} lead by 1,000. “Must win by making bid” is <strong>${mustWin ? "on" : "off"}</strong>, and the odds follow it.</p>
          <p class="probability-current-effect">The score alone gives ${usName} <strong>${percent(snapshot.score)}</strong>.</p>
        </section>
        <section class="probability-detail" data-probability-step="bid">
          <h4><span class="probability-badge">2</span>Add the bid on the table</h4>
          <p>Once a side and a bid are chosen, only two things can happen: the bid is made or it goes set. The app weighs both.</p>
          <p class="probability-current-effect">${bid
    ? `From the size of the bid and both scores, ${bidderName} should make ${bid.amount} about <strong>${percent(bid.makeChance)}</strong> of the time. That puts ${usName} at <strong>${percent(snapshot.beforePlayers)}</strong>.`
    : "No bid is chosen right now, so nothing is added here."}</p>
        </section>
        <section class="probability-detail" data-probability-step="players">
          <h4><span class="probability-badge">3</span>Add what your saved games say about the players</h4>
          <p>With two named players on each side, the app combines their results from <strong>your saved-game library</strong>. Players with no history start neutral, and small records are pulled toward even odds. A second rating accounts for partners and opponents.</p>
          <p class="probability-current-effect">${playerStatus}</p>
          ${players.playersWithHistory > 0 ? `<p class="probability-note">${players.playersWithHistory} of the 4 current players have saved results. The opponent ratings use ${players.historyGames} qualifying four-player games across your library. Use the same name for a player every time so their games are matched.</p>` : ""}
        </section>
        <section class="probability-detail" data-probability-step="limits">
          <h4>How to read the number</h4>
          <p>It cannot see the cards, trump or kitty, and it does not know why someone bid. It updates when a bid is chosen, a hand is scored or corrected, or the players or the rule change. Points you are still typing do not count yet.</p>
          <p>It is shown as a whole number between <strong>1% and 99%</strong>, because it is an estimate and the game is still going.</p>
        </section>
        <details class="probability-math" data-probability-step="math">
          <summary tabindex="0">The math behind this estimate</summary>
          <div class="probability-math-body">
            <p>Score: <code>chance(score) = average of chance(score after the next hand)</code>, over who bids, whether they make it and how the points fall, repeated until it settles. Both chances depend a little on the scores. Past 90% the answer is pulled toward even, because real leads that big were lost more often than the play-out says.</p>
            <p>Bid: <code>p = make × chance if made + (1 − make) × chance if set</code>.${bid ? ` Here <code>make = ${bid.makeChance.toFixed(3)}</code>.` : ""}</p>
            <p>Smoothed player win rate: <code>(wins + ${prior.betaAlpha}) / (games + ${2 * prior.betaAlpha})</code>. <code>W</code> compares the sides' average player log-odds; <code>R</code> compares their average opponent-adjusted ratings.</p>
            <p>Correction: <code>c = ${prior.playerWinLogOddsCoefficient} × W + ${prior.opponentAdjustedCoefficient} × R</code>, applied as <code>sigmoid(logit(p) + c)</code>. Here <code>c = ${players.correction.toFixed(4)}</code>.</p>
          </div>
        </details>
      </section>
    </div>
  `;
}

// Makes the timeline chart scrubbable by touch, mouse or arrow keys.
function enhanceProbabilityExplanation(root) {
  const chart = root?.querySelector?.('[data-probability-chart="timeline"]');
  const svg = chart?.querySelector("svg");
  if (!chart || !svg) return;
  const points = chart.dataset.points.split(";").map(entry => {
    const [px, py, hand, us, dem, prob, bid] = entry.split(",").map(Number);
    return { px, py, hand, us, dem, prob, bid };
  });
  const usName = chart.dataset.usName;
  const demName = chart.dataset.demName;
  const scrub = svg.querySelector("[data-scrub]");
  const viewWidth = svg.viewBox.baseVal.width;
  let current = points.length - 1;

  const show = index => {
    current = Math.min(points.length - 1, Math.max(0, index));
    const point = points[current];
    const readout = probabilityReadout(point, usName, demName);
    scrub.querySelector("line").setAttribute("x1", point.px);
    scrub.querySelector("line").setAttribute("x2", point.px);
    scrub.querySelector("circle").setAttribute("cx", point.px);
    scrub.querySelector("circle").setAttribute("cy", point.py);
    chart.querySelector('[data-readout="hand"]').textContent = readout.hand;
    chart.querySelector('[data-readout="score"]').textContent = readout.score;
    const leader = chart.querySelector('[data-readout="leader"]');
    leader.textContent = readout.leader;
    leader.className = `probability-readout-prob probability-readout-prob--${readout.side}`;
  };
  const fromPointer = event => {
    const box = svg.getBoundingClientRect();
    if (!box.width) return;
    const x = ((event.clientX - box.left) / box.width) * viewWidth;
    let nearest = 0;
    points.forEach((point, index) => {
      if (Math.abs(point.px - x) < Math.abs(points[nearest].px - x)) nearest = index;
    });
    show(nearest);
  };

  chart.addEventListener("pointerdown", event => {
    if (event.pointerType !== "mouse") chart.setPointerCapture?.(event.pointerId);
    fromPointer(event);
  });
  chart.addEventListener("pointermove", event => {
    if (event.buttons || event.pointerType === "mouse") fromPointer(event);
  });
  chart.addEventListener("keydown", event => {
    const step = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : event.key === "Home" ? -points.length : event.key === "End" ? points.length : 0;
    if (!step) return;
    event.preventDefault();
    show(current + step);
  });
}
