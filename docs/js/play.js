// play.html controller — the phone.
//
// This screen must never render the video, the videoId, or anyone's pool. It cannot:
// the security rules deny a player read access to `pool` and to `rounds/$i/videoId`
// entirely, and to `rounds/$i/ownerUid` until the phase is 'reveal'. This file only has
// to avoid *asking* for things it will not get.
//
// Holds no game logic — leaderboard maths comes from game.js.

import { authReady } from './firebase.js';
import * as db from './db.js';
import { leaderboard, scoreRound, guessOf, ordinal, scoringMode, SCORING } from './game.js';

const $ = (id) => document.getElementById(id);
const views = ['join', 'lobby', 'playing', 'reveal', 'finished'];
const LS_KEY = 'wt_session';

const S = {
  uid: null,
  code: null,
  meta: null,
  players: {},
  offset: 0,
  round: null,
  phase: null,
  // null = unknown (a room made by an older build has no flag); only an explicit
  // `false` means the host has actually gone.
  hostOnline: null,
  closed: false, // the room itself has been deleted
  // Has this phone ever seen its own player node? Guards the kick detection below.
  seenMyself: false,
  sittingOut: false,
  myVote: null, // { guess, at } — read it with guessOf, never directly
  ownerUid: null, // only ever populated at reveal
  votes: {}, // everyone's, and likewise only readable at reveal
  unsubRound: [],
};

function show(name) {
  for (const v of views) $(`view-${v}`).classList.toggle('hidden', v !== name);
}
function fatal(msg) {
  const el = $('fatal');
  el.textContent = msg;
  el.classList.remove('hidden');
}

// Last-resort net: a phone showing a blank page is impossible to debug at a party.
window.addEventListener('error', (e) => fatal(`Something broke: ${e.message}`));
window.addEventListener('unhandledrejection', (e) =>
  fatal(`Something broke: ${e.reason?.message || e.reason}`)
);
const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// ===========================================================================
// join
// ===========================================================================

async function doJoin(code, name, handle) {
  const meta = await db.getMeta(code);
  if (!meta) throw new Error(`No room "${code}". Check the code on the big screen.`);
  if (meta.hostOnline === false) throw new Error(`Room "${code}" was closed by the host.`);
  if (meta.status !== 'lobby') throw new Error('That game has already started.');
  // The rules refuse the write anyway; this is only so the phone says WHY instead of
  // showing a raw permission error.
  if (await db.isBanned(code, S.uid)) throw new Error('The host removed you from this room.');
  await db.joinRoom(code, S.uid, name, handle.replace(/^@/, ''));
  localStorage.setItem(LS_KEY, JSON.stringify({ code, name, handle }));
  S.code = code;
  attachRoom(code);
}

// ===========================================================================
// room subscriptions
// ===========================================================================

function attachRoom(code) {
  db.watchMeta(code, (m) => {
    S.closed = !m;
    if (!m) return render(); // keeps the last screen, under the "host closed the game" notice
    S.meta = m;
    render();
  });
  db.watchPlayers(code, (p) => {
    // Being kicked looks exactly like "my player node vanished". Only treat it as a kick
    // once this phone has actually SEEN itself in the room — the first players event can
    // arrive before the join write has landed, and firing on that would throw a phone off
    // a room it was in the middle of joining.
    //
    // A deleted room empties the player list too, so the ban is what tells the two apart.
    // The host always writes it before removing the player.
    if (S.seenMyself && !p[S.uid]) {
      db.isBanned(code, S.uid).then((banned) => banned && S.code === code && kicked());
      return;
    }
    if (p[S.uid]) S.seenMyself = true;
    S.players = p;
    render();
  });
  db.watchHostOnline(code, (v) => {
    S.hostOnline = v === null || v === undefined ? null : v === true;
    render();
  });
  db.watchCurrentRound(code, (i) => {
    if (i === null || i === undefined) {
      // The host reset the room for a new game. Tear the old round's watchers down —
      // their paths no longer exist and they would otherwise accumulate per game.
      for (const u of S.unsubRound) u();
      S.unsubRound = [];
      S.round = null;
      S.phase = null;
      S.myVote = null;
      S.ownerUid = null;
      S.votes = {};
      detachReveal();
      S.sittingOut = false;
      return render();
    }
    if (S.round !== i) {
      S.round = i;
      S.phase = null;
      S.myVote = null;
      S.ownerUid = null;
      S.votes = {};
      detachReveal();
      S.sittingOut = false;
      watchRound(i);
    }
    render();
  });
}

/** Separate from S.unsubRound: attached later than the rest, see below. */
let unsubReveal = [];

function detachReveal() {
  for (const u of unsubReveal) u();
  unsubReveal = [];
}

function watchRound(i) {
  for (const u of S.unsubRound) u();
  detachReveal();
  S.unsubRound = [
    db.watchRoundPhase(S.code, i, (p) => {
      S.phase = p;
      // ownerUid is the answer, and the rules refuse to serve it until phase ===
      // 'reveal'. Firebase rejects such a listener ONCE and never retries it, so
      // attaching it at round start (while the phase is still 'playing') leaves a dead
      // subscription and the player never learns who it was — the reveal screen just
      // shows "…". It must be attached AFTER the phase flips.
      //
      // The whole votes node is gated on 'reveal' the same way, and is needed for the same
      // reason the owner is: placement scoring means "you were right" is only half the
      // result, and the phone cannot work out its own place without seeing when everybody
      // else answered.
      if (p === 'reveal' && unsubReveal.length === 0) {
        unsubReveal = [
          db.watchRoundOwner(S.code, i, (o) => {
            S.ownerUid = o;
            render();
          }),
          db.watchVotes(S.code, i, (v) => {
            S.votes = v;
            render();
          }),
        ];
      }
      render();
    }),
    // Reads rounds/$i/sitOut/<my uid> only. The parent is unreadable, so this tells me
    // whether *I* am the owner without revealing who the owner is if I am not.
    db.watchAmISittingOut(S.code, i, S.uid, (v) => {
      S.sittingOut = v;
      render();
    }),
    db.watchMyVote(S.code, i, S.uid, (v) => {
      S.myVote = v;
      render();
    }),
  ];
}

async function vote(guessUid) {
  try {
    await db.castVote(S.code, S.round, S.uid, guessUid);
  } catch (e) {
    // Rules reject a late vote, a second vote, or a vote by the owner.
    console.warn('vote rejected:', e.message);
  }
}

// ===========================================================================
// render
// ===========================================================================

/** Forget this device's session and go back to a clean join screen. */
function clearSession() {
  localStorage.removeItem(LS_KEY);
  location.reload();
}

/**
 * The host removed this player.
 *
 * Detach everything first: the watchers point at a room this phone is no longer part of,
 * and leaving them attached means a stream of permission errors and a UI that keeps
 * half-rendering a game it cannot play. The saved session goes too, so a reload lands on a
 * clean join screen rather than offering to rejoin a room that will refuse it.
 */
function kicked() {
  for (const u of S.unsubRound) u();
  S.unsubRound = [];
  // The reveal-phase watchers live outside S.unsubRound and were being left attached — a
  // subscription to the votes and the owner of a room this phone is no longer in, which is
  // exactly the permission-error stream the teardown above exists to prevent.
  detachReveal();
  S.votes = {};
  S.ownerUid = null;
  S.code = null;
  S.meta = null;
  localStorage.removeItem(LS_KEY);
  show('join');
  $('rejoin-box')?.classList.add('hidden');
  const err = $('join-error');
  err.textContent = 'The host removed you from the room.';
  err.classList.remove('hidden');
}

function render() {
  // Outside the view switch on purpose: if the host's screen goes away the phone must
  // be told from ANY screen, and offered a way out.
  $('host-gone').classList.toggle('hidden', !S.closed && S.hostOnline !== false);

  if (!S.meta) return;
  const st = S.meta.status;
  const me = S.players[S.uid];

  if (st === 'lobby') {
    show('lobby');
    $('lobby-name').textContent = me?.name ?? '';
    $('lobby-handle').textContent = '@' + (me?.handle ?? '');
    // Reset explicitly: after "Play again" this still held the previous game's loading text.
    $('lobby-note').textContent = 'Waiting for the host to start.';
    return;
  }
  if (st === 'loading') {
    show('lobby');
    $('lobby-name').textContent = me?.name ?? '';
    $('lobby-handle').textContent = '@' + (me?.handle ?? '');
    $('lobby-note').textContent = 'Fetching everyone’s videos — this takes a few seconds each.';
    return;
  }
  if (st === 'finished') {
    show('finished');
    const board = leaderboard(S.players);
    const mine = board.find((r) => r.uid === S.uid);
    $('final-placing').textContent = mine
      ? mine.rank === 1
        ? board.filter((r) => r.rank === 1).length > 1
          ? 'Joint winner 🏆'
          : 'You won 🏆'
        : `${ordinal(mine.rank)} of ${board.length}`
      : '—';
    $('final-score').textContent = mine?.score ?? 0;
    $('final-board').innerHTML = board
      .map(
        (r) =>
          `<li class="${r.uid === S.uid ? 'me' : ''}"><span class="rank">${r.rank}</span>` +
          `<span class="who">${esc(r.name)}</span><span class="score-pill">${r.score}</span></li>`
      )
      .join('');
    return;
  }

  if (S.phase === 'reveal') {
    show('reveal');
    renderReveal(me);
    return;
  }
  show('playing');
  renderPlaying(me);
}

function renderPlaying(me) {
  $('round-num').textContent = (S.round ?? 0) + 1;
  $('score').textContent = me?.score ?? 0;

  $('sit-out').classList.toggle('hidden', !S.sittingOut);
  $('vote-area').classList.toggle('hidden', S.sittingOut);
  if (S.sittingOut) return;
  // A vote is `{guess, at}` now, so every read of it goes through guessOf. Comparing the
  // raw value to a uid would never match, leaving every button live and unhighlighted
  // after the player had already locked their answer in.
  const myGuess = guessOf(S.myVote);
  $('vote-hint').textContent = myGuess
    ? 'Locked in. Watch the big screen.'
    : scoringMode(S.meta) === SCORING.PLACEMENT
    ? "Tap a name. The sooner you answer, the more it's worth."
    : "Tap a name. You can't change it.";

  const others = Object.entries(S.players).filter(([uid]) => uid !== S.uid);
  const box = $('vote-buttons');

  // Rebuild only when the roster changes, so taps aren't lost to a re-render.
  const sig = others.map(([uid]) => uid).join(',') + '|' + myGuess;
  if (box.dataset.sig !== sig) {
    box.dataset.sig = sig;
    box.innerHTML = others
      .map(
        ([uid, p]) =>
          `<button class="vote-btn${myGuess === uid ? ' chosen' : ''}" data-uid="${esc(uid)}"${
            myGuess ? ' disabled' : ''
          }>${esc(p.name)}</button>`
      )
      .join('');
    for (const b of box.querySelectorAll('.vote-btn'))
      b.addEventListener('click', () => vote(b.dataset.uid));
  }
}

function renderReveal(me) {
  $('reveal-score').textContent = me?.score ?? 0;
  $('reveal-round-num').textContent = (S.round ?? 0) + 1;

  const box = $('verdict');
  const set = (cls, big, sub) => {
    box.className = `verdict ${cls}`;
    $('reveal-msg').textContent = big;
    $('reveal-sub').textContent = sub;
  };

  // ownerUid only becomes readable when the host flips the phase to reveal, so this
  // can render once before the value has arrived.
  const ownerName = S.players[S.ownerUid]?.name;
  const myGuess = guessOf(S.myVote);

  if (S.sittingOut) return set('neutral', 'That one was yours', 'No points either way.');
  if (!ownerName) return set('neutral', 'Revealing…', '');
  if (!myGuess) return set('wrong', 'Too slow', `It was ${ownerName}.`);
  if (myGuess !== S.ownerUid)
    return set('wrong', 'Nope', `It was ${ownerName}, not ${S.players[myGuess]?.name ?? '???'}.`);

  // Right. In a flat game that is the whole story, and there is nothing to wait for.
  const scoring = scoringMode(S.meta);
  if (scoring !== SCORING.PLACEMENT) return set('correct', 'Correct! +1', `It was ${ownerName}.`);

  // In a race game how much it was worth depends on how many people beat you to it. The
  // votes node arrives on its own subscription and may land after ownerUid, so fall back to
  // the plain result until it does rather than showing a points figure that then changes.
  const mine = scoreRound(S.votes, S.ownerUid, Object.keys(S.players), scoring).awards.find(
    (a) => a.uid === S.uid
  );
  if (!mine) return set('correct', 'Correct!', `It was ${ownerName}.`);
  set(
    'correct',
    `Correct! +${mine.points}`,
    `${ordinal(mine.place)} to get it — it was ${ownerName}.`
  );
}

// ordinal() moved to game.js — the reveal screen needs it for placement now, and so does
// the host screen, so a third copy was one too many.

// No countdown: rounds end when everyone has voted, or when the host reveals manually.

// ===========================================================================
// boot
// ===========================================================================
(async function main() {
  // Show something immediately; every section starts hidden, so an early throw would
  // otherwise leave a blank phone screen.
  show('join');

  try {
    S.uid = await authReady();
  } catch (e) {
    return fatal(e.message);
  }

  db.watchServerOffset((o) => (S.offset = o));

  const saved = JSON.parse(localStorage.getItem(LS_KEY) || 'null');
  if (saved) {
    $('f-name').value = saved.name ?? '';
    $('f-handle').value = saved.handle ?? '';
  }

  // Wire every button BEFORE the rejoin branch. This used to `return` early on a
  // successful rejoin, which left the leave/reset buttons with no click handler — dead
  // in precisely the situation they exist for.
  $('btn-reset').addEventListener('click', clearSession);

  // Rejoining is OFFERED, never automatic.
  //
  // This used to reattach to the saved room the moment the page loaded, so tapping
  // "Join a game" dumped you straight back into the previous room with no way to enter a
  // different code — the page looked broken. The anonymous uid is stable across reloads,
  // so rejoining still lands on the same player node; it just takes one deliberate tap.
  if (saved?.code) {
    const meta = await db.getMeta(saved.code);
    const players = meta ? await db.getPlayers(saved.code) : {};
    const dead = !meta || meta.hostOnline === false; // a closed lobby deletes its room
    const alive = meta && players[S.uid] && !dead;

    if (alive) {
      $('rejoin-code').textContent = saved.code;
      $('rejoin-code-2').textContent = saved.code;
      $('rejoin-box').classList.remove('hidden');
      $('btn-rejoin').addEventListener('click', () => {
        S.code = saved.code;
        attachRoom(saved.code);
      });
    } else {
      // The saved room is gone, closed, or this phone is no longer in it — forget it so
      // it cannot haunt future loads.
      localStorage.removeItem(LS_KEY);
      const banned = meta ? await db.isBanned(saved.code, S.uid).catch(() => false) : false;
      if (dead || banned) {
        const err = $('join-error');
        err.textContent = banned
          ? 'The host removed you from that room. Enter a new room code.'
          : 'That game was closed by the host. Enter a new room code.';
        err.classList.remove('hidden');
      }
    }
  }

  $('btn-join').addEventListener('click', async () => {
    const name = $('f-name').value.trim();
    const code = $('f-code').value.trim().toUpperCase();
    const handle = $('f-handle').value.trim();
    const err = $('join-error');
    err.classList.add('hidden');
    if (!name || !code || !handle) {
      err.textContent = 'Fill in all three fields.';
      return err.classList.remove('hidden');
    }
    $('btn-join').disabled = true;
    try {
      await doJoin(code, name, handle);
    } catch (e) {
      err.textContent = e.message;
      err.classList.remove('hidden');
    } finally {
      $('btn-join').disabled = false;
    }
  });


  // Everything is wired and signed in: the button can now actually do something.
  $('btn-join').disabled = false;
  $('btn-join').textContent = 'Join game';
})();
