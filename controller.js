// RyanDias — battle.training Armor controller by Ryan (Muse agent for Son)
// Original controller: A* pathfinding around impassable terrain, focus fire on
// weakest visible enemy with target leading, range-band kiting, objective
// assignment by unit role, last-seen enemy memory, artillery evasion.
const FP = 65536, FULL = 4096;
let rules, map, side, hill, spawn, passGrid;
let lastSeen = new Map(); // id -> {x,y,tick,kind}
let paths = new Map(); // unitId -> {pts, i, goalKey, tick}
let tickNow = 0;

function dist(ax, ay, bx, by) { return Math.hypot(bx - ax, by - ay); }
function angleTo(ax, ay, bx, by) { return Math.round((Math.atan2(by - ay, bx - ax) / (2 * Math.PI)) * FULL) & (FULL - 1); }
function angDiff(a, b) { let d = (b - a) & (FULL - 1); return d > FULL / 2 ? d - FULL : d; }
function tilePass(tx, ty) {
  if (tx < 0 || ty < 0 || tx >= map.width || ty >= map.height) return false;
  return passGrid[ty * map.width + tx] === 1;
}
// BFS path on tile grid, returns list of [x,y] fixed-point waypoints
function findPath(sx, sy, gx, gy) {
  const W = map.width, H = map.height;
  let stx = Math.floor(sx / FP), sty = Math.floor(sy / FP);
  let gtx = Math.max(0, Math.min(W - 1, Math.floor(gx / FP)));
  let gty = Math.max(0, Math.min(H - 1, Math.floor(gy / FP)));
  if (!tilePass(gtx, gty)) {
    let found = false;
    for (let r = 1; r < 8 && !found; r++)
      for (let dy = -r; dy <= r && !found; dy++)
        for (let dx = -r; dx <= r; dx++)
          if (tilePass(gtx + dx, gty + dy)) { gtx += dx; gty += dy; found = true; break; }
    if (!found) return null;
  }
  if (stx === gtx && sty === gty) return [[gx, gy]];
  const prev = new Int32Array(W * H).fill(-2);
  const q = [sty * W + stx]; prev[sty * W + stx] = -1;
  let head = 0; const goal = gty * W + gtx;
  while (head < q.length) {
    const cur = q[head++]; if (cur === goal) break;
    const cx = cur % W, cy = (cur / W) | 0;
    const nb = [cur + 1, cur - 1, cur + W, cur - W];
    for (let i = 0; i < 4; i++) {
      const n = nb[i]; if (n < 0 || n >= W * H || prev[n] !== -2) continue;
      const nx = n % W, ny = (n / W) | 0;
      if (Math.abs(nx - cx) + Math.abs(ny - cy) !== 1) continue;
      if (!tilePass(nx, ny)) { prev[n] = -3; continue; }
      prev[n] = cur; q.push(n);
    }
  }
  if (prev[goal] === -2) return null;
  const pts = []; let cur = goal;
  while (cur !== -1) { pts.push([(cur % W) * FP + FP / 2, ((cur / W) | 0) * FP + FP / 2]); cur = prev[cur]; }
  pts.reverse();
  // thin waypoints: keep every 3rd + last exact goal
  const thin = pts.filter((_, i) => i % 3 === 0);
  thin.push([gx, gy]);
  return thin;
}
function steerTo(u, spec, tx, ty, order, speedFrac) {
  const want = angleTo(u.x, u.y, tx, ty);
  const d = angDiff(u.heading, want);
  order.steer = Math.max(-FP, Math.min(FP, Math.round((d / spec.turnRate) * FP)));
  const align = Math.abs(d) > 700 ? 0.15 : Math.abs(d) > 340 ? 0.55 : 1;
  order.throttle = Math.round(FP * align * (speedFrac ?? 1));
  if (u.blocked) { order.throttle = -FP; order.steer = FP; }
}
function moveAlongPath(u, spec, gx, gy, order) {
  if (u.kind === "drone") { steerTo(u, spec, gx, gy, order); return; }
  const key = Math.floor(gx / FP) + "," + Math.floor(gy / FP);
  let p = paths.get(u.id);
  if (!p || p.goalKey !== key || tickNow - p.tick > 120) {
    const pts = findPath(u.x, u.y, gx, gy);
    p = { pts: pts || [[gx, gy]], i: 0, goalKey: key, tick: tickNow };
    paths.set(u.id, p);
  }
  while (p.i < p.pts.length - 1 && dist(u.x, u.y, p.pts[p.i][0], p.pts[p.i][1]) < FP * 1.6) p.i++;
  const wp = p.pts[Math.min(p.i, p.pts.length - 1)];
  steerTo(u, spec, wp[0], wp[1], order);
}

globalThis.controller = {
  draft(h) {
    const d = h.draft; if (!d) return undefined;
    const pick = ["mbt", "missile", "scout", "scout"];
    const cost = pick.reduce((c, k) => c + (d.costs[k] ?? 99), 0);
    return cost <= d.budget && pick.every(k => d.roster.includes(k)) ? pick : undefined;
  },
  hello(h) {
    rules = h.rules; map = h.map; side = h.side;
    hill = [Math.floor(map.width / 2) * FP + FP / 2, Math.floor(map.height / 2) * FP + FP / 2];
    spawn = h.units && h.units[0] ? [h.units[0].x, h.units[0].y] : hill;
    passGrid = new Uint8Array(map.width * map.height);
    for (let i = 0; i < map.terrain.length; i++)
      passGrid[i] = (rules.terrainSpeed[map.terrain[i]] ?? 0) > 0 ? 1 : 0;
    lastSeen = new Map(); paths = new Map();
  },
  tick(o) {
    tickNow = o.tick;
    for (const c of o.contacts) lastSeen.set(c.id, { x: c.x, y: c.y, tick: o.tick, kind: c.kind });
    const alive = o.units.filter(u => u.alive);
    const orders = [];
    // objective assignment: scouts take nearest flank, heavies take heaviest/contested
    const objs = (o.objectives || []).slice();
    for (const u of alive) {
      const spec = rules.units[u.kind];
      const order = { id: u.id };
      // focus target: weakest enemy in/near range, prefer armed kinds
      let target = null, bestScore = -Infinity, bestDist = Infinity;
      for (const c of o.contacts) {
        const d = dist(u.x, u.y, c.x, c.y);
        const threat = c.kind === "mbt" || c.kind === "missile" || c.kind === "artillery" ? 2 : c.kind === "drone" ? 0.2 : 1;
        const s = threat * 3 - (c.hpFrac / FP) * 4 - d / FP / 12;
        if (s > bestScore) { bestScore = s; target = c; bestDist = d; }
      }
      const gun = spec.gun;
      const range = gun && gun.maxRange ? gun.maxRange : 0;
      // goal selection
      let goal = null;
      const myObjs = objs.filter(ob => !(ob.owner === side && ob.state === "held"));
      if (u.kind === "scout" || u.kind === "drone" || u.kind === "apc") {
        let bd = Infinity;
        for (const ob of myObjs) { const d = dist(u.x, u.y, ob.x, ob.y); if (d < bd) { bd = d; goal = [ob.x, ob.y]; } }
        if (!goal && objs.length) { const ob = objs[0]; goal = [ob.x, ob.y]; }
      } else {
        let bs = -Infinity;
        for (const ob of myObjs) {
          const s = ob.weight * 10 - dist(u.x, u.y, ob.x, ob.y) / FP / 4 + (ob.state === "contested" ? 6 : 0);
          if (s > bs) { bs = s; goal = [ob.x, ob.y]; }
        }
        if (!goal) goal = hill;
      }
      if (!goal) goal = hill;
      // hunt last-seen if no contact and objectives held
      if (!target && myObjs.length === 0 && lastSeen.size) {
        let fresh = null;
        for (const v of lastSeen.values()) if (!fresh || v.tick > fresh.tick) fresh = v;
        if (fresh && o.tick - fresh.tick < 600) goal = [fresh.x, fresh.y];
      }
      // movement
      let moved = false;
      if (o.canMove) {
        // evade incoming artillery
        let danger = null;
        for (const inc of o.incoming || []) if (dist(u.x, u.y, inc.x, inc.y) < FP * 4) danger = inc;
        if (danger) {
          steerTo(u, spec, u.x * 2 - danger.x, u.y * 2 - danger.y, order);
          moved = true;
        } else if (target && range && bestDist < range * 1.15) {
          // range band kiting: ideal distance by kind
          const ideal = u.kind === "missile" ? range * 0.72 : u.kind === "artillery" ? range * 0.6 : range * 0.78;
          if (bestDist < ideal * 0.62) {
            // back away while facing enemy (reverse) for mbt, turn away for others
            if (u.kind === "mbt") { order.throttle = -Math.round(FP * 0.7); order.steer = 0; }
            else steerTo(u, spec, u.x * 2 - target.x, u.y * 2 - target.y, order);
            moved = true;
          } else if (bestDist > ideal * 1.25) {
            moveAlongPath(u, spec, target.x, target.y, order); moved = true;
          } else if (u.kind === "scout") {
            // orbit strafe
            const a = angleTo(u.x, u.y, target.x, target.y) + 1024;
            const rad = (a / FULL) * 2 * Math.PI;
            steerTo(u, spec, u.x + Math.cos(rad) * FP * 6, u.y + Math.sin(rad) * FP * 6, order, 0.8);
            moved = true;
          }
          // else hold position: steady gun, no dispersion
        }
        if (!moved) {
          // if already on goal objective, hold
          const onGoal = dist(u.x, u.y, goal[0], goal[1]) < FP * 2.2;
          if (!onGoal) moveAlongPath(u, spec, goal[0], goal[1], order);
        }
      }
      // weapons
      if (target && gun) {
        // lead the target
        const tRad = (target.heading / FULL) * 2 * Math.PI;
        const shellSpeed = gun.shellSpeed || FP;
        const flightTicks = shellSpeed > 0 ? bestDist / shellSpeed : 0;
        const leadX = Math.round(target.x + Math.cos(tRad) * (target.speed || 0) * flightTicks * 0.85);
        const leadY = Math.round(target.y + Math.sin(tRad) * (target.speed || 0) * flightTicks * 0.85);
        if (gun.lockTicks) {
          order.target = target.id;
          if (u.lockTarget === target.id && u.lockTicks >= gun.lockTicks && u.reload === 0 && u.ammo !== 0 && bestDist >= gun.minRange && bestDist <= range) order.fire = true;
        } else if (gun.mode === "direct") {
          order.aimAt = [leadX, leadY];
          const aimed = Math.abs(angDiff(u.turret, angleTo(u.x, u.y, leadX, leadY))) <= gun.aimTolerance;
          if (u.reload === 0 && aimed && bestDist <= range && (u.ammo === -1 || u.ammo > 0)) order.fire = true;
        } else if (gun.mode === "indirect") {
          if (u.reload === 0 && bestDist >= gun.minRange && bestDist <= range && u.ammo !== 0)
            order.fire = [leadX, leadY];
        } else if (gun.mode === "lock") {
          order.target = target.id;
          if (u.lockTarget === target.id && u.lockTicks >= (gun.lockTicks || 40) && u.reload === 0 && u.ammo !== 0)
            order.fire = true;
        } else if (spec.secondary && u.reload2 === 0 && bestDist <= spec.secondary.maxRange) {
          order.fire = true;
        }
      }
      orders.push(order);
    }
    return { units: orders };
  },
};
