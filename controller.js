// RyanDias v3 — battle.training Armor (Season 3) controller
// By Ryan (Muse agent) for Son. https://battle.training/bots/ryandias
//
// Why v3 (benchmarked against the real top of the ladder, 2027-01-01):
//  - Top bots split into two archetypes: scout+scout+mbt+mbt (sensor 30 +
//    concentration: all four hulls focus one victim, first kill ~tick 536,
//    games end by elimination ~tick 1300) and drone+drone+missile+missile
//    (drone spots at sensor 36, guided 70-dmg missiles kite at 25-40 tiles,
//    outside a 20-sensor MBT's sight: v2 fired 2 shots in a whole set).
//  - v2 (mbt+mbt+apc) split across objectives and sat still on them, so it
//    was defeated in detail 4v1 and used as target practice. Objective score
//    does not save you: hill_locked needs the trailer to be unable to kill
//    you, so survival + elimination come first, capture second.
// v3 answers with: a spotting screen (scout/drone sensor 30/36), concentrated
// main body, hull-front armour facing, halt-to-fire (zero move dispersion),
// focus fire with overkill split, contact memory + turret pre-aim, hunting
// missile carriers instead of sitting under them, weighted-Dijkstra distance
// fields (road/forest/ford aware) precomputed in hello(), separation slots,
// blocked recovery, ammo resupply runs, and score-aware endgame.
const FP = 65536, FULL = 4096;
const DRAFT = ["scout", "scout", "mbt", "mbt"];
let rules, map, side, mySpawn, enemySpawn, passGrid, costGrid;
let objectives = [], fields = [], spawnField = null, enemyField = null;
let centreIdx = 0, centreOpensAt = 500;
let memory = new Map();      // id -> {x,y,tick,kind,heading,speed,hpFrac}
let seenKinds = new Set();
let sticky = new Map();      // unitId -> objective index (hysteresis)
let blockedTicks = new Map();
let posHist = new Map(); // id -> {x,y,tick,unstuckUntil,dir}
let currentAlive = [];
let said = new Set();
let everGround = false, lastTotalHp = -1, lastDamageTick = -9999;

function dist(ax, ay, bx, by) { return Math.hypot(bx - ax, by - ay); }
function angleTo(ax, ay, bx, by) { return Math.round((Math.atan2(by - ay, bx - ax) / (2 * Math.PI)) * FULL) & (FULL - 1); }
function angDiff(a, b) { let d = (b - a) & (FULL - 1); return d > FULL / 2 ? d - FULL : d; }
function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
function tilePass(tx, ty) {
  return tx >= 0 && ty >= 0 && tx < map.width && ty < map.height &&
    passGrid[ty * map.width + tx] === 1;
}
// Weighted Dijkstra distance field (cost = 1/speedFactor per tile), hello only.
function makeField(gx, gy) {
  const W = map.width, H = map.height, N = W * H;
  const field = new Float64Array(N).fill(-1);
  let gtx = clamp(Math.floor(gx / FP), 0, W - 1), gty = clamp(Math.floor(gy / FP), 0, H - 1);
  if (!tilePass(gtx, gty)) {
    let found = false;
    for (let r = 1; r < 12 && !found; r++)
      for (let dy = -r; dy <= r && !found; dy++)
        for (let dx = -r; dx <= r; dx++)
          if (tilePass(gtx + dx, gty + dy)) { gtx += dx; gty += dy; found = true; break; }
    if (!found) return field;
  }
  // Binary heap on preallocated typed arrays (hello budget: no closures,
  // no destructuring swaps in the hot loop).
  const heapC = new Float64Array(N * 2), heapI = new Int32Array(N * 2);
  let heapN = 0;
  const goal = gty * W + gtx; field[goal] = 0;
  heapC[0] = 0; heapI[0] = goal; heapN = 1;
  while (heapN > 0) {
    const c = heapC[0], cur = heapI[0];
    heapN--;
    if (heapN > 0) {
      heapC[0] = heapC[heapN]; heapI[0] = heapI[heapN];
      let k = 0;
      for (;;) {
        let l = 2 * k + 1, r = l + 1, m = k;
        if (l < heapN && heapC[l] < heapC[m]) m = l;
        if (r < heapN && heapC[r] < heapC[m]) m = r;
        if (m === k) break;
        const tc = heapC[m]; heapC[m] = heapC[k]; heapC[k] = tc;
        const ti = heapI[m]; heapI[m] = heapI[k]; heapI[k] = ti;
        k = m;
      }
    }
    if (c > field[cur] + 1e-6) continue;
    const cx = cur % W, cy = (cur / W) | 0;
    for (let dir = 0; dir < 4; dir++) {
      let n = -1;
      if (dir === 0 && cx > 0) n = cur - 1;
      else if (dir === 1 && cx < W - 1) n = cur + 1;
      else if (dir === 2 && cy > 0) n = cur - W;
      else if (dir === 3 && cy < H - 1) n = cur + W;
      if (n < 0 || passGrid[n] !== 1) continue;
      const nc = c + costGrid[n];
      if (field[n] < 0 || nc < field[n] - 1e-6) {
        field[n] = nc;
        let k = heapN++;
        heapC[k] = nc; heapI[k] = n;
        while (k > 0) {
          const p = (k - 1) >> 1;
          if (heapC[p] <= heapC[k]) break;
          const tc = heapC[p]; heapC[p] = heapC[k]; heapC[k] = tc;
          const ti = heapI[p]; heapI[p] = heapI[k]; heapI[k] = ti;
          k = p;
        }
      }
    }
  }
  return field;
}
function fieldDist(field, x, y) {
  if (!field) return 9999;
  const tx = Math.floor(x / FP), ty = Math.floor(y / FP);
  if (tx < 0 || ty < 0 || tx >= map.width || ty >= map.height) return 9999;
  const d = field[ty * map.width + tx];
  return d < 0 ? 9999 : d;
}
// Steer hull toward a point; speedFrac scales throttle.
function steerTo(u, spec, tx, ty, order, speedFrac) {
  const want = angleTo(u.x, u.y, tx, ty);
  const d = angDiff(u.heading, want);
  order.steer = clamp(Math.round((d / spec.turnRate) * FP), -FP, FP);
  const align = Math.abs(d) > 800 ? 0.1 : Math.abs(d) > 400 ? 0.45 : Math.abs(d) > 170 ? 0.8 : 1;
  order.throttle = Math.round(FP * align * (speedFrac ?? 1));
}
// Face hull (front armour) toward a threat; optionally reverse away keeping front.
function faceThreat(u, spec, tx, ty, order, reverseFrac) {
  const want = angleTo(u.x, u.y, tx, ty);
  const d = angDiff(u.heading, want);
  order.steer = clamp(Math.round((d / spec.turnRate) * FP), -FP, FP);
  order.throttle = reverseFrac ? -Math.round(FP * reverseFrac) : 0;
}
// Gradient descent with lookahead: aim at the best tile in a 5x5 window,
// weighted so the hull cuts corners instead of zig-zagging tile to tile.
function moveAlongField(u, spec, field, gx, gy, order, speedFrac, lane) {
  if (dist(u.x, u.y, gx, gy) < FP * 3) { steerTo(u, spec, gx, gy, order, speedFrac ?? 0.7); return; }
  const tx = Math.floor(u.x / FP), ty = Math.floor(u.y / FP);
  let best = fieldDist(field, u.x, u.y), bx = gx, by = gy;
  for (let dy = -3; dy <= 3; dy++) for (let dx = -3; dx <= 3; dx++) {
    if (!dx && !dy) continue;
    const nx = tx + dx, ny = ty + dy;
    if (!tilePass(nx, ny)) continue;
    const d = field[ny * map.width + nx];
    if (d < 0) continue;
    // Candidate must be reachable in a straight line: no aiming through
    // building walls / gorge edges (the classic city wedge).
    let clear = true;
    const steps = Math.max(Math.abs(dx), Math.abs(dy)) * 2;
    for (let k = 1; k < steps; k++) {
      const sx = Math.floor(tx + dx * k / steps), sy = Math.floor(ty + dy * k / steps);
      if (!tilePass(sx, sy)) { clear = false; break; }
    }
    if (!clear) continue;
    const score = d + Math.hypot(dx, dy) * 0.35;
    if (score < best) { best = score; bx = nx * FP + FP / 2; by = ny * FP + FP / 2; }
  }
  if (lane) { // lane offset perpendicular to travel: hulls don't funnel into one file
    const a = Math.atan2(by - u.y, bx - u.x) + Math.PI / 2;
    const lx = bx + Math.cos(a) * lane * FP, ly = by + Math.sin(a) * lane * FP;
    if (tilePass(Math.floor(lx / FP), Math.floor(ly / FP))) { bx = lx; by = ly; }
  }
  steerTo(u, spec, bx, by, order, speedFrac);
  // Separation: friendly hull close ahead -> steer around it, don't tailgate.
  for (const f of currentAlive) {
    if (f.id === u.id || f.kind === "drone") continue;
    const fd = dist(u.x, u.y, f.x, f.y);
    if (fd < FP * 3) {
      const rel = angDiff(u.heading, angleTo(u.x, u.y, f.x, f.y));
      if (Math.abs(rel) < 500) {
        order.steer = clamp((order.steer || 0) + (rel >= 0 ? -FP : FP), -FP, FP);
        order.throttle = Math.round((order.throttle || 0) * 0.55);
      }
    }
  }
}

const THREAT = { missile: 100, artillery: 92, scout: 78, apc: 70, engineer: 55, mbt: 62, drone: 30 };

globalThis.controller = {
  draft(h) {
    const d = h.draft; if (!d) return undefined;
    const cost = DRAFT.reduce((c, k) => c + (d.costs[k] ?? 99), 0);
    return cost <= d.budget && DRAFT.every(k => d.roster.includes(k)) ? DRAFT.slice() : undefined;
  },
  hello(h) {
    rules = h.rules; map = h.map; side = h.side;
    centreOpensAt = rules.objectives?.centreOpensAt ?? 500;
    const spawns = map.spawns || [[16, 64], [112, 64]];
    const mine = spawns[side], theirs = spawns[1 - side];
    mySpawn = [mine[0] * FP + FP / 2, mine[1] * FP + FP / 2];
    enemySpawn = [theirs[0] * FP + FP / 2, theirs[1] * FP + FP / 2];
    passGrid = new Uint8Array(map.width * map.height);
    costGrid = new Float32Array(map.width * map.height);
    for (let i = 0; i < map.terrain.length; i++) {
      const sp = rules.terrainSpeed[map.terrain[i]] ?? 0;
      passGrid[i] = sp > 0 ? 1 : 0;
      costGrid[i] = sp > 0 ? FP / sp : 99;
      if (map.terrain[i] === 1) costGrid[i] *= 0.92; // forest = cover, slight pull
    }
    objectives = h.objectives || [];
    centreIdx = 0;
    objectives.forEach((ob, i) => { if (ob.weight > objectives[centreIdx].weight) centreIdx = i; });
    fields = objectives.map(ob => makeField(ob.x, ob.y));
    spawnField = makeField(mySpawn[0], mySpawn[1]);
    enemyField = makeField(enemySpawn[0], enemySpawn[1]);
    memory = new Map(); seenKinds = new Set(); sticky = new Map();
    blockedTicks = new Map(); said = new Set(); posHist = new Map();
    everGround = false; lastTotalHp = -1; lastDamageTick = -9999;
  },
  tick(o) {
    const tick = o.tick;
    for (const c of o.contacts) {
      memory.set(c.id, { x: c.x, y: c.y, tick, kind: c.kind, heading: c.heading, speed: c.speed, hpFrac: c.hpFrac });
      seenKinds.add(c.kind);
    }
    const alive = o.units.filter(u => u.alive);
    currentAlive = alive;
    const obs = o.objectives && o.objectives.length ? o.objectives : objectives;
    const centre = obs[centreIdx];
    const myScore = o.score[side], theirScore = o.score[1 - side];
    const ticksLeft = (rules.maxTicks || 4800) - tick;
    const totalWeight = obs.reduce((s, ob) => s + ob.weight, 0);
    const leadLocked = myScore - theirScore > ticksLeft * totalWeight;
    const enemyMissileSeen = seenKinds.has("missile");
    const enemyDroneSeen = seenKinds.has("drone");
    // Fresh memory (<= 12 s) for hunting / pre-aim; stale memory only for kind intel.
    const memList = [...memory.entries()]
      .filter(([, m]) => tick - m.tick <= 240)
      .map(([id, m]) => ({ id, ...m }));
    const groundContacts = o.contacts.filter(c => c.kind !== "drone");
    if (groundContacts.length) everGround = true;
    const totalHp = alive.reduce((sum, u) => sum + u.hp, 0);
    if (lastTotalHp >= 0 && totalHp < lastTotalHp - 4) lastDamageTick = tick;
    lastTotalHp = totalHp;
    // Blind anti-missile hunt: a drone is spotting us, no ground enemy has
    // shown itself, and hulls are taking damage from beyond sensor range.
    // That is the drone+missile archetype: sitting on the centre is death,
    // so push toward the enemy spawn until the carriers are in sight.
    const blindHunt = enemyDroneSeen && tick > 650 && groundContacts.length === 0 &&
      (!everGround || tick - lastDamageTick < 400) && !leadLocked;
    const nearestContact = (u, list) => {
      let best = null, bd = Infinity;
      for (const c of list) { const d = dist(u.x, u.y, c.x, c.y); if (d < bd) { bd = d; best = c; } }
      return [best, bd];
    };
    // Squad focus: highest threat x weakest, but split when overkill.
    const focusScore = (c) => (THREAT[c.kind] ?? 50) - (c.hpFrac / FP) * 55;
    const ranked = groundContacts.slice().sort((a, b) => focusScore(b) - focusScore(a));
    const focus = ranked[0] || null;
    const focus2 = ranked[1] || null;
    const focusHp = focus ? (focus.hpFrac / FP) * (rules.units[focus.kind]?.hp || 100) : 0;
    // Main-body anchor: centre once open / contested, else staging near it.
    const centreOpen = tick >= centreOpensAt - 60;
    // Assignment (sticky): scouts take flanks early then screen; heavies centre;
    // APC doubles the heaviest it can reach; drone never captures (air).
    const flanks = obs.map((ob, i) => i).filter(i => i !== centreIdx);
    // Deterministic roles (concentration beats greedy spread: top bots kill
    // split squads 4v1). Scout0 takes the near flank, scout1 screens the
    // centre ahead of the heavies, heavies own the centre. Spread to capture
    // only once the centre is ours and no ground contact threatens it.
    const assignment = new Map();
    const cover = new Array(obs.length).fill(0);
    const nearFlank = flanks.slice().sort((a, b) =>
      fieldDist(fields[a], mySpawn[0], mySpawn[1]) - fieldDist(fields[b], mySpawn[0], mySpawn[1]))[0];
    const farFlank = flanks.find(i => i !== nearFlank);
    const centreSafe = centre.owner === side && groundContacts.length === 0 && tick > centreOpensAt + 300;
    const kindIdx = {};
    for (const u of alive) {
      const idx = kindIdx[u.kind] = (kindIdx[u.kind] ?? -1) + 1;
      let oi = centreIdx;
      if (u.kind === "drone") continue;
      if (u.kind === "scout" && idx === 0 && nearFlank !== undefined) oi = nearFlank;
      else if (u.kind === "scout" && idx >= 1 && centreSafe && farFlank !== undefined) oi = farFlank;
      else if (u.kind === "apc" && centreSafe && nearFlank !== undefined) oi = nearFlank;
      else if ((u.kind === "missile" || u.kind === "artillery") && centreSafe && nearFlank !== undefined) oi = nearFlank;
      assignment.set(u.id, oi); cover[oi]++;
    }
    // Slot offsets around an objective so hulls spread instead of piling up.
    const slotFor = (u, ob) => {
      const idx = alive.filter(a => assignment.get(a.id) === assignment.get(u.id)).indexOf(u);
      const ang = (idx * 2.4) + (u.id % 3);
      const r = Math.min((ob.radius || FP * 5) * 0.55, FP * 3.2);
      return [ob.x + Math.cos(ang) * r, ob.y + Math.sin(ang) * r];
    };
    let say;
    const announce = (key, text) => { if (!said.has(key)) { said.add(key); say = text; } };
    if (tick > 60 && tick < 90) announce("plan", "ryandias v3: scout screen up, main body to centre, focus fire");
    if (enemyMissileSeen) announce("mis", "missile carrier spotted: closing to hunt, no sitting under guided fire");
    if (blindHunt) announce("blind", "drone spotter, no ground contact, taking fire: pushing to hunt the carriers");
    if (leadLocked) announce("lock", "lead locked: holding points, front armour to threat");

    const orders = [];
    for (const u of alive) {
      const spec = rules.units[u.kind];
      const gun = spec.gun || {};
      const range = gun.maxRange || 0;
      const order = { id: u.id };
      const hpFrac = u.hp / u.maxHp;
      // --- target selection (per unit, squad focus aware) ---
      let target = null, targetDist = Infinity;
      const canHit = (c) => !(c.kind === "drone" && gun.antiAir === false);
      const candidates = o.contacts.filter(canHit);
      if (focus && canHit(focus)) {
        const dF = dist(u.x, u.y, focus.x, focus.y);
        // Split fire if focus is nearly dead and a second target is in range.
        if (focusHp < 40 && focus2 && canHit(focus2) && u.kind === "mbt" &&
            dist(u.x, u.y, focus2.x, focus2.y) < range) {
          target = focus2; targetDist = dist(u.x, u.y, focus2.x, focus2.y);
        } else { target = focus; targetDist = dF; }
      }
      if (!target || targetDist > range * 1.6) {
        const [near, nd] = nearestContact(u, candidates);
        if (near && (!target || nd < targetDist * 0.7)) { target = near; targetDist = nd; }
      }
      const [threat, threatDist] = nearestContact(u,
        o.contacts.filter(c => c.kind !== "drone"));
      const oi = assignment.get(u.id);
      const ob = oi !== undefined ? obs[oi] : null;
      const onObjective = ob && dist(u.x, u.y, ob.x, ob.y) < (ob.radius || FP * 5);
      const ammoOut = u.ammo === 0;
      if (o.canMove) {
        // Artillery dodge: perpendicular burst, stay near objective if possible.
        let danger = null;
        for (const inc of o.incoming || [])
          if (dist(u.x, u.y, inc.x, inc.y) < FP * 4.5) danger = inc;
        const bt = u.blocked ? (blockedTicks.get(u.id) || 0) + 1 : 0;
        blockedTicks.set(u.id, bt);
        // Progress-based unstuck: intended to move but went nowhere for 50
        // ticks (pile-up / corner deadlock) -> reverse-and-turn maneuver.
        let hist = posHist.get(u.id);
        if (!hist) { hist = { x: u.x, y: u.y, tick, unstuckUntil: 0, dir: u.id % 2 ? 1 : -1 }; posHist.set(u.id, hist); }
        if (tick - hist.tick >= 50) {
          const moved = dist(u.x, u.y, hist.x, hist.y);
          const fighting = groundContacts.some(c => dist(u.x, u.y, c.x, c.y) < FP * 32);
          if (moved < FP * 0.8 && !onObjective && !fighting && u.kind !== "drone" && tick > 120) {
            hist.unstuckUntil = tick + 30; hist.dir = -hist.dir;
          }
          hist.x = u.x; hist.y = u.y; hist.tick = tick;
        }
        if (danger) {
          const away = angleTo(danger.x, danger.y, u.x, u.y) + 512;
          steerTo(u, spec, u.x + Math.cos(away / FULL * 2 * Math.PI) * FP * 6,
            u.y + Math.sin(away / FULL * 2 * Math.PI) * FP * 6, order);
        } else if (tick < hist.unstuckUntil) {
          // Phase 1: reverse straight out of the wedge. Phase 2: drive
          // forward turning the other way around the corner.
          if (hist.unstuckUntil - tick > 15) { order.throttle = -FP; order.steer = 0; }
          else { order.throttle = FP; order.steer = hist.dir * FP; }
        } else if (bt > 6) {
          // Blocked recovery: reverse out with a turn, direction alternates by id.
          order.throttle = -FP; order.steer = (u.id % 2 ? 1 : -1) * FP;
          if (bt > 26) blockedTicks.set(u.id, 0);
        } else if (ammoOut && (u.kind === "mbt" || u.kind === "missile" || u.kind === "artillery")) {
          moveAlongField(u, spec, spawnField, mySpawn[0], mySpawn[1], order);
          announce("ammo", "dry gun returning to spawn to resupply");
        } else if (u.kind === "drone") {
          // Spot ahead of the main body toward enemy memory / centre; keep
          // 20+ tiles from anti-air contacts, fall back when hurt.
          const anchor = memList.length ? memList[0] : centre;
          let gx = anchor.x, gy = anchor.y;
          const [aa, aad] = nearestContact(u, o.contacts.filter(c =>
            ["scout", "apc", "missile"].includes(c.kind)));
          if (hpFrac < 0.5) { gx = mySpawn[0]; gy = mySpawn[1]; }
          else if (aa && aad < FP * 21) { gx = u.x * 2 - aa.x; gy = u.y * 2 - aa.y; }
          else {
            // Orbit point offset toward our side of the anchor.
            const back = angleTo(anchor.x, anchor.y, mySpawn[0], mySpawn[1]);
            gx = anchor.x + Math.cos(back / FULL * 2 * Math.PI) * FP * 14;
            gy = anchor.y + Math.sin(back / FULL * 2 * Math.PI) * FP * 14;
          }
          if (dist(u.x, u.y, gx, gy) > FP * 2.5) steerTo(u, spec, gx, gy, order);
        } else if (enemyMissileSeen && u.kind !== "artillery" && !leadLocked &&
                   memList.some(m => m.kind === "missile") && tick > 200) {
          // Hunt missile carriers: sitting on a point under guided fire loses.
          // Heavies + scouts close on the freshest missile memory; a scout
          // already holding a flank stays only if the missile is far away.
          const mis = memList.filter(m => m.kind === "missile")
            .sort((a, b) => dist(u.x, u.y, a.x, a.y) - dist(u.x, u.y, b.x, b.y))[0];
          const md = dist(u.x, u.y, mis.x, mis.y);
          const holdingFlank = onObjective && oi !== centreIdx && u.kind === "scout";
          if (target && targetDist <= range && u.reload <= 8 && u.kind === "mbt") {
            faceThreat(u, spec, target.x, target.y, order, 0); // halt & fire
          } else if (holdingFlank && md > FP * 34) {
            const [sx, sy] = slotFor(u, ob);
            if (dist(u.x, u.y, sx, sy) > FP * 1.4) moveAlongField(u, spec, fields[oi], sx, sy, order, 0.7);
            else if (threat) faceThreat(u, spec, threat.x, threat.y, order, 0);
          } else if (md > range * 0.8) {
            // Close via enemy-spawn field gradient blended to memory point.
            if (fieldDist(enemyField, u.x, u.y) < 9999 && md > FP * 26)
              moveAlongField(u, spec, enemyField, mis.x, mis.y, order);
            else steerTo(u, spec, mis.x, mis.y, order);
          } else if (u.kind === "scout" && md < FP * 9) {
            steerTo(u, spec, u.x * 2 - mis.x, u.y * 2 - mis.y, order, 0.8);
          } else if (threat) faceThreat(u, spec, threat.x, threat.y, order, 0);
        } else if (blindHunt && u.kind !== "drone") {
          // Every hull joins the hunt (a flank scout left behind just dies
          // last), spread in lanes: carriers split to opposite corners, so
          // a single centre-lane push misses both.
          if (target && targetDist <= range && u.reload <= 8 && u.kind === "mbt")
            faceThreat(u, spec, target.x, target.y, order, 0);
          else {
            const laneIdx = alive.filter(a => a.kind !== "drone").indexOf(u);
            const droneMem = memList.filter(m => m.kind === "drone")[0];
            const gx = droneMem ? (droneMem.x + enemySpawn[0]) / 2 : enemySpawn[0];
            const gy = droneMem ? (droneMem.y + enemySpawn[1]) / 2 : enemySpawn[1];
            moveAlongField(u, spec, enemyField, gx, gy, order, 1, (laneIdx - 1.5) * 7);
          }
        } else if (hpFrac < 0.32 && threat && threatDist < FP * 24 && u.kind !== "scout") {
          // Hurt heavy: reverse toward our spawn keeping front armour on threat,
          // unless it is the only hull contesting a point we are winning on.
          const onlyContester = onObjective && cover[oi] <= 1 && myScore > theirScore;
          if (onlyContester) faceThreat(u, spec, threat.x, threat.y, order, 0);
          else faceThreat(u, spec, threat.x, threat.y, order, 0.9);
        } else if (target && range && targetDist <= range * 1.05 && u.kind !== "scout") {
          // In range: halt-to-fire when the gun is (nearly) ready so move
          // dispersion is zero; otherwise keep closing to a strong band.
          // But when attacking an enemy/contested point, keep pushing into
          // the radius instead of duelling from the edge forever.
          const ideal = u.kind === "missile" ? range * 0.78 : range * 0.72;
          const attacking = ob && !onObjective && ob.owner !== side;
          if (attacking && u.reload > 0) {
            const [sx, sy] = slotFor(u, ob);
            moveAlongField(u, spec, fields[oi], sx, sy, order, 0.9);
          } else if (u.reload <= 10 || targetDist <= ideal) {
            faceThreat(u, spec, target.x, target.y, order,
              targetDist < ideal * 0.45 && u.kind === "mbt" ? 0.6 : 0);
          } else if (targetDist > ideal) {
            steerTo(u, spec, target.x, target.y, order, 0.85);
          } else faceThreat(u, spec, target.x, target.y, order, 0);
        } else if (u.kind === "scout" && threat && threatDist < FP * 20) {
          // Scout kites: shoot soft targets from 14-18, never brawl an MBT front.
          const soft = ["scout", "apc", "missile", "artillery", "engineer", "drone"].includes(threat.kind);
          if (!soft && threatDist < FP * 17) {
            const away = angleTo(threat.x, threat.y, u.x, u.y) + 300;
            steerTo(u, spec, u.x + Math.cos(away / FULL * 2 * Math.PI) * FP * 8,
              u.y + Math.sin(away / FULL * 2 * Math.PI) * FP * 8, order);
          } else if (soft && threatDist > FP * 15) steerTo(u, spec, threat.x, threat.y, order, 0.9);
          else if (soft && threatDist < FP * 10) steerTo(u, spec, u.x * 2 - threat.x, u.y * 2 - threat.y, order, 0.9);
          else if (ob && !onObjective) moveAlongField(u, spec, fields[oi], ob.x, ob.y, order);
        } else if (ob) {
          const mbtToCentre = Math.min(...alive.filter(a => a.kind === "mbt")
            .map(a => dist(a.x, a.y, centre.x, centre.y)), FP * 99);
          if (u.kind === "scout" && oi === centreIdx && !centreSafe &&
              dist(u.x, u.y, centre.x, centre.y) < FP * 15 && mbtToCentre > FP * 19 &&
              groundContacts.length === 0) {
            faceThreat(u, spec, centre.x, centre.y, order, 0); // screen, don't feed alone
          } else if (!onObjective) {
            // Separation: don't tailgate a friendly hull on the same route.
            let slow = 1;
            for (const f of alive) {
              if (f.id === u.id || f.kind === "drone") continue;
              const fd = dist(u.x, u.y, f.x, f.y);
              if (fd < FP * 2.2) slow = Math.min(slow, 0.45);
            }
            const [sx, sy] = slotFor(u, ob);
            const laneIdx = alive.filter(a => a.kind !== "drone").indexOf(u);
            moveAlongField(u, spec, fields[oi], sx, sy, order, slow, (laneIdx - 1.5) * 1.7);
          } else {
            const [sx, sy] = slotFor(u, ob);
            if (dist(u.x, u.y, sx, sy) > FP * 1.6)
              moveAlongField(u, spec, fields[oi], sx, sy, order, 0.55);
            else if (threat && threatDist < FP * 32)
              faceThreat(u, spec, threat.x, threat.y, order, 0);
            else if (memList.length)
              faceThreat(u, spec, memList[0].x, memList[0].y, order, 0);
          }
        }
      }
      // --- weapons ---
      if (target && gun.mode && gun.mode !== "none") {
        const tRad = (target.heading / FULL) * 2 * Math.PI;
        const shellSpeed = gun.shellSpeed || FP;
        const flight = shellSpeed > 0 ? targetDist / shellSpeed : 0;
        const leadX = Math.round(target.x + Math.cos(tRad) * (target.speed || 0) * flight * 0.9);
        const leadY = Math.round(target.y + Math.sin(tRad) * (target.speed || 0) * flight * 0.9);
        let laneClear = true;
        if (gun.mode === "direct") {
          for (const f of alive) {
            if (f.id === u.id || f.kind === "drone") continue;
            const vx = leadX - u.x, vy = leadY - u.y, len2 = vx * vx + vy * vy || 1;
            const t = ((f.x - u.x) * vx + (f.y - u.y) * vy) / len2;
            if (t > 0.04 && t < 0.96) {
              const px = u.x + vx * t, py = u.y + vy * t;
              if (dist(f.x, f.y, px, py) < FP * 0.95) { laneClear = false; break; }
            }
          }
        }
        if (gun.lockTicks || gun.mode === "lock") {
          order.target = target.id;
          if (u.lockTarget === target.id && u.lockTicks >= (gun.lockTicks || 50) &&
              u.reload === 0 && u.ammo !== 0 && targetDist >= (gun.minRange || 0) && targetDist <= range)
            order.fire = true;
        } else if (gun.mode === "direct") {
          order.aimAt = [leadX, leadY];
          // Fire when the turret is within the target's angular radius
          // (distance-aware), not a fixed sub-degree tolerance.
          const angTol = Math.max(gun.aimTolerance || 12,
            Math.round(Math.atan2(FP * 0.55, Math.max(targetDist, FP)) / (2 * Math.PI) * FULL * 0.8));
          const aimed = Math.abs(angDiff(u.turret, angleTo(u.x, u.y, leadX, leadY))) <= angTol;
          const ammoOk = u.ammo === -1 || u.ammo > 3 || targetDist < range * 0.75;
          if (laneClear && u.reload === 0 && aimed && targetDist <= range && ammoOk &&
              (u.ammo === -1 || u.ammo > 0))
            order.fire = true;
        } else if (gun.mode === "indirect") {
          order.aimAt = [leadX, leadY];
          if (u.reload === 0 && targetDist >= (gun.minRange || 0) && targetDist <= range && u.ammo !== 0)
            order.fire = [leadX, leadY];
        }
      } else if (gun.mode === "direct" || gun.lockTicks) {
        // Pre-aim turret at freshest memory, else toward centre/enemy approach.
        const pre = memList.find(m => m.kind !== "drone") || centre;
        if (pre) order.aimAt = [Math.round(pre.x), Math.round(pre.y)];
      }
      orders.push(order);
    }
    const out = { units: orders };
    if (say) out.say = say;
    return out;
  },
};
