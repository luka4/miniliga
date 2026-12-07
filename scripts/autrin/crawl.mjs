#!/usr/bin/env node
// Scrapes autrin.sk (Miniliga) and FILLS GAPS in docs/data/matches.json: a team match is only
// written when matches.json has no real rows for it yet (missing, or only WO/WO placeholder rows).
// Existing rows with real data are never modified; placeholders follow autrin's date/time/place.
// Placeholders for a pairing autrin no longer lists in that round (e.g. moved with home/away swapped) are removed.
// One autrin "ročník" holds two of our seasons:
//   - "Základné" rounds (regular season, all 16 teams)  -> --season       (e.g. "JESEŇ 2026"), group ""
//   - "Nadstavba" rounds (second phase, two groups)      -> --nadstavba    (e.g. "JAR 2027"),  group "A" (Nadst_hore,
//     top 8 of the regular season) or "B" (Nadst_dole, the other 8); rounds are numbered from 1 again.
// Usage: node crawl.mjs [--out docs/data/matches.json] [--rocnik 4] [--season "JESEŇ 2026"] [--nadstavba "JAR 2027"]
//        [--notify-out played.json]
// Writes nothing (exit 1) when a safety check fails, so a failed run keeps the last good data.
import { readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { parseRounds, parseRound, parseProtocol } from './parse.mjs';
import { loadRoster, makeResolver, location } from './names.mjs';

const arg = (n, d) => { const i = process.argv.indexOf('--' + n); return i > 0 ? process.argv[i + 1] : d; };
const OUT = arg('out', 'docs/data/matches.json');
const NOTIFY_OUT = arg('notify-out', ''); // optional: JSON list of newly played team matches, read by notify.mjs
const ROCNIK = arg('rocnik', '4');
const SEASON = arg('season', 'JESEŇ 2026');
const NADSTAVBA = arg('nadstavba', 'JAR 2027');
const SHEET_ID = '1lFPZ5yyC6Zt1_d8MxOriGBH4v9G07bXetwjCtWGcPUw'; // same spreadsheet as googleSheetsLoader.js
const BASE = `http://www.autrin.sk/miniligake_app.php?sport_id=1&sutaz_id=1&rocnik_id=${ROCNIK}&druzstvo_id=0`;
const EXPECTED_TEAMS = 16, EXPECTED_ROUNDS = 15, GROUP_TEAMS = 8;
// round phase on autrin -> our season; match stage (first column) -> our group
const PHASES = { 'Základné': SEASON, 'Nadstavba': NADSTAVBA };
const STAGES = { 'Nadstavba': { 'Nadst_hore': 'A', 'Nadst_dole': 'B' } };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function get(url) {
  await sleep(300);
  const res = await fetch(url, { signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.text();
}
// Python json.dumps style (", " / ": "), as the file is currently written
const dump = (rows) => '[' + rows.map((r) => '{' + Object.entries(r).map(([k, v]) => `${JSON.stringify(k)}: ${JSON.stringify(v)}`).join(', ') + '}').join(', ') + ']';

async function main() {
  const raw = readFileSync(OUT, 'utf8');
  const all = JSON.parse(raw);
  if (dump(all) !== raw) console.warn('WARN: file formatting differs from the serializer; the diff will include whitespace changes');
  const managed = new Set(Object.values(PHASES));
  const old = all.filter((m) => managed.has(m.season));
  const rest = all.filter((m) => !managed.has(m.season));

  // Names: the regular-season roster (the same players play the second phase; a missing DB_ tab is not detectable,
  // gviz silently returns another sheet instead)
  const roster = await loadRoster(SHEET_ID, SEASON);
  const existingNames = all.flatMap((m) => [m.player_a, m.player_b].flatMap((p) => p.split('/'))).filter((n) => n !== 'WO');
  const res = makeResolver({ roster, existingNames });

  const rounds = parseRounds(await get(`${BASE}&kola_zobr=1`));
  const unknown = rounds.filter((r) => !PHASES[r.phase]);
  if (unknown.length) throw new Error(`Unknown round type(s): ${[...new Set(unknown.map((r) => r.phase))].join(', ')}`);
  const regular = rounds.filter((r) => r.phase === 'Základné').length;
  if (regular !== EXPECTED_ROUNDS) throw new Error(`Expected ${EXPECTED_ROUNDS} regular rounds, found ${regular}`);
  if (rounds.slice(0, regular).some((r) => r.phase !== 'Základné')) throw new Error('Regular rounds are not listed first');

  const mkey = (r) => `${r.season}|${r.group || ''}|${r.round}|${r.player_a_team}|${r.player_b_team}`;
  const existing = new Map(); // match key -> has real (non-placeholder) rows
  for (const r of old) existing.set(mkey(r), existing.get(mkey(r)) || r.player_a !== 'WO' || r.player_b !== 'WO');
  const fills = new Map(); // match key -> rows replacing the placeholder / filling the gap
  const filled = [];
  const played = []; // team matches that got real results in this run (for notifications)
  const teamsSeen = new Set();
  const groupOf = new Map(); // second phase: team -> group
  const listed = new Set(); // match keys autrin lists this run
  const phaseRound = {}; // rounds are numbered per phase
  for (const { id, phase } of rounds) {
    const season = PHASES[phase];
    const round = `${(phaseRound[phase] = (phaseRound[phase] || 0) + 1)} kolo`;
    const label = `${season} ${round}`;
    for (const tm of parseRound(await get(`${BASE}&kola_zobr=1&zobr_kolo_id=${id}`))) {
      const [ta, tb] = [res.team(tm.home), res.team(tm.away)];
      let group = '';
      if (STAGES[phase]) {
        group = STAGES[phase][tm.stage];
        if (!group) throw new Error(`${label} ${tm.home}-${tm.away}: unknown stage "${tm.stage}"`);
        for (const t of [ta, tb]) {
          if (!teamsSeen.has(t)) throw new Error(`${label}: team ${t} is not in the regular season`);
          if (groupOf.has(t) && groupOf.get(t) !== group) throw new Error(`${label}: team ${t} plays in groups ${groupOf.get(t)} and ${group}`);
          groupOf.set(t, group);
        }
      } else {
        teamsSeen.add(ta); teamsSeen.add(tb);
      }
      const where = `${label}${group ? ` (${group})` : ''} ${tm.home} - ${tm.away}`;
      const mk = (a, b, sa, sb, doubles) => ({
        score_a: sa, score_b: sb, player_a: a, player_b: b, round, player_a_team: ta, player_b_team: tb,
        ...(doubles ? { doubles: true } : {}), date: tm.date, location: location(tm.location), season, group,
      });
      const key = mkey({ season, group, round, player_a_team: ta, player_b_team: tb });
      listed.add(key);
      if (existing.get(key)) continue; // already filled: leave untouched
      const rows = [];
      const games = tm.score && tm.id ? parseProtocol(await get(`${BASE}&zapis_zobr=1&zapas_zobr_id=${tm.id}`)) : [];
      if (!games.length) { // not played yet, or played without a protocol: one placeholder row
        // placeholder (or gap): rewritten every run so schedule changes (date/time/place) are picked up
        const prev = old.find((r) => mkey(r) === key);
        if (prev && (prev.date !== tm.date || prev.location !== location(tm.location))) filled.push(`${where}: rescheduled ${prev.date} -> ${tm.date}`);
        if (!prev) filled.push(`${where}: new fixture ${tm.date}`);
        rows.push(mk('WO', 'WO', tm.score?.[0] ?? 0, tm.score?.[1] ?? 0, false));
        fills.set(key, rows);
        continue;
      }
      let wa = 0, wb = 0;
      for (const g of games) {
        const [a, b] = [g.a.map(res.player).join('/'), g.b.map(res.player).join('/')];
        rows.push(mk(a, b, g.sets[0], g.sets[1], g.doubles));
        if (g.sets[0] > g.sets[1]) wa++; else if (g.sets[1] > g.sets[0]) wb++;
      }
      fills.set(key, rows);
      filled.push(where);
      played.push({ season, group, round, home: ta, away: tb, score_a: tm.score[0], score_b: tm.score[1] });
      if (wa !== tm.score[0] || wb !== tm.score[1]) {
        throw new Error(`${where}: protocol wins ${wa}:${wb} != team score ${tm.score.join(':')}`);
      }
    }
  }
  if (teamsSeen.size !== EXPECTED_TEAMS) throw new Error(`Expected ${EXPECTED_TEAMS} teams, found ${teamsSeen.size}`);
  for (const g of new Set(groupOf.values())) {
    const n = [...groupOf.values()].filter((x) => x === g).length;
    if (n > GROUP_TEAMS) throw new Error(`Group ${g} has ${n} teams, expected at most ${GROUP_TEAMS}`);
  }

  // Stale placeholders: WO/WO rows whose season|group|round|home|away autrin no longer lists (the match was rescheduled,
  // e.g. with home/away swapped and a new place). Rows with real data are never removed, only reported.
  const isPlaceholder = (r) => r.player_a === 'WO' && r.player_b === 'WO';
  const desc = (r) => `${r.season} ${r.round}${r.group ? ` (${r.group})` : ''} ${r.player_a_team} - ${r.player_b_team}`;
  const stale = new Set();
  for (const r of old) {
    const k = mkey(r);
    if (listed.has(k) || stale.has(k)) continue;
    if (old.some((x) => mkey(x) === k && !isPlaceholder(x))) {
      filled.push(`WARN ${desc(r)}: has results but autrin does not list it; kept`);
      stale.add(k); // report once
      continue;
    }
    stale.add(k);
    // the swapped pairing takes over this position when it is a new placeholder/fill
    const swapped = mkey({ ...r, player_a_team: r.player_b_team, player_b_team: r.player_a_team });
    const moved = fills.has(swapped) && !old.some((x) => mkey(x) === swapped) ? swapped : null;
    filled.push(`removed stale placeholder: ${desc(r)} (${r.date}, ${r.location})` +
      (moved ? ' -> replaced by swapped home/away fixture' : ''));
    if (moved) fills.set(k, fills.get(moved)), fills.delete(moved); // emitted at this row's position below
    else fills.set(k, []); // just dropped
  }

  // Merge in place: a fill replaces the match's existing placeholder rows at their position;
  // matches not in the file yet go after the last row of their round (same season + round + group, else same
  // season + round, else end of the season, else end of the file).
  const merged = [];
  for (const r of old) {
    const k = mkey(r);
    if (!fills.has(k)) { merged.push(r); continue; }
    if (fills.get(k)) { merged.push(...fills.get(k)); fills.set(k, null); } // first placeholder row emits the fill
  }
  const lastIndex = (pred) => merged.findLastIndex(pred);
  for (const [k, rows] of fills) {
    if (!rows?.length) continue;
    const f = rows[0];
    let at = lastIndex((r) => r.season === f.season && r.round === f.round && (r.group || '') === f.group);
    if (at < 0) at = lastIndex((r) => r.season === f.season && r.round === f.round);
    if (at < 0) at = lastIndex((r) => r.season === f.season);
    merged.splice(at < 0 ? merged.length : at + 1, 0, ...rows);
  }
  const all2 = [...rest, ...merged];
  writeFileSync(OUT, dump(all2));
  if (NOTIFY_OUT) writeFileSync(NOTIFY_OUT, JSON.stringify(played));
  const count = (rows, season) => rows.filter((r) => r.season === season).length;
  const summary = [...managed].map((x) => `${x}: ${count(old, x)} -> ${count(merged, x)} rows`);
  summary.push(...filled.map((f) => `  filled: ${f}`));
  if (res.fresh.size) {
    summary.push('NEW names (not in roster/matches.json; add overrides to scripts/autrin/name-map.json if wrong):',
      ...[...res.fresh].map(([a, g]) => `  ${a} -> ${g}`));
  }
  console.log(summary.join('\n'));
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, '```\n' + summary.join('\n') + '\n```\n');
}
main().catch((e) => { console.error('FAILED:', e.message); process.exit(1); });
