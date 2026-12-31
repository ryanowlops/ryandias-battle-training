// RyanDias v2 — battle.training Armor controller by Ryan (Muse agent for Son)
// Changes vs v1: distance fields from each objective precomputed in hello()
// (no BFS in tick -> no interrupted ticks), coordinated objective assignment
// (units stay and defend held points, APC doubles capture on the heaviest),
// centre timing, squad focus fire, no MBT fire at drones, friendly-lane check.
const FP = 65536, FULL = 4096;
let rules, map, side, spawn, passGrid, fields = [], objectives = [];
let lastSeen = new Map();
let tickNow = 0, centreOpensAt = 500;

function dist(ax, ay, bx, by) { return Math.hypot(bx - ax, by - ay); }
function angleTo(ax, ay, bx, by) { return Math.round((Math.atan2(by - ay, bx - ax) / (2 * Math.PI)) * FULL) & (FULL - 1); }
function angDiff(a, b) { let d = (b - a) & (FULL - 1); return d > FULL / 2 ? d - FULL : d; }
function tilePass(tx, ty) {
  return tx >= 0 && ty >= 0 && tx < map.width && ty < map.height &&
    passGrid[ty * map.width + tx] === 1;
}
// BFS distance field from a goal tile; -1 = unreachable. Runs in hello only.
function makeField(gx, gy) {
  const W = map.width, H = map.height;
  const field = new Int32Array(W * H).fill(-1);
  let gtx = Math.max(0, Math.min(W - 1, Math.floor(gx / FP)));
  let gty = Math.max(0, Math.min(H - 1, Math.floor(gy / FP)));
  if (!tilePass(gtx, gty)) {
    let found = false;
    for (let r = 1; r < 10 && !found; r++)
      for (let dy = -r; dy <= r && !found; dy++)
        for (let dx = -r; dx <= r; dx++)
          if (tilePass(gtx + dx, gty + dy)) { gtx += dx; gty += dy; found = true; break; }
    if (!found) return field;
  }
  const q = new Int32Array(W * H); let head = 0, tail = 0;
  const goal = gty * W + gtx; field[goal] = 0; q[tail++] = goal;
  while (head < tail) {
    const cur = q[head++], cx = cur % W, cy = (cur / W) | 0, d = field[cur] + 1;
    if (cx > 0 && field[cur - 1] < 0 && tilePass(cx - 1, cy)) { field[cur - 1] = d; q[tail++] = cur - 1; }
    if (cx < W - 1 && field[cur + 1] < 0 && tilePass(cx + 1, cy)) { field[cur + 1] = d; q[tail++] = cur + 1; }
    if (cy > 0 && field[cur - W] < 0 && tilePass(cx, cy - 1)) { field[cur - W] = d; q[tail++] = cur - W; }
    if (cy < H - 1 && field[cur + W] < 0 && tilePass(cx, cy + 1)) { field[cur + W] = d; q[tail++] = cur + W; }
  }
  return field;
}
function fieldDist(field, x, y) {
  const tx = Math.floor(x / FP), ty = Math.floor(y / FP);
  if (tx < 0 || ty < 0 || tx >= map.width || ty >= map.height) return 9999;
  const d = field[ty * map.width + tx];
  return d < 0 ? 9999 : d;
}
function steerTo(u, spec, tx, ty, order, speedFrac) {
  const want = angleTo(u.x, u.y, tx, ty);
  const d = angDiff(u.heading, want);
  order.steer = Math.max(-FP, Math.min(FP, Math.round((d / spec.turnRate) * FP)));
  const align = Math.abs(d) > 700 ? 0.15 : Math.abs(d) > 340 ? 0.55 : 1;
  order.throttle = Math.round(FP * align * (speedFrac ?? 1));
  if (u.blocked) { order.throttle = -FP; order.steer = FP; }
}
// Gradient descent on an objective distance field (O(1) per tick).
function moveToObjective(u, spec, oi, order) {
  const ob = objectives[oi], field = fields[oi];
  if (dist(u.x, u.y, ob.x, ob.y) < FP * 2.5) { steerTo(u, spec, ob.x, ob.y, order, 0.5); return; }
  const tx = Math.floor(u.x / FP), ty = Math.floor(u.y / FP);
  let best = fieldDist(field, u.x, u.y), bx = ob.x, by = ob.y;
  for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
    if (!dx && !dy) continue;
    const nx = tx + dx, ny = ty + dy;
    if (!tilePass(nx, ny)) continue;
    const d = field[ny * map.width + nx];
    if (d >= 0 && d < best) { best = d; bx = nx * FP + FP / 2; by = ny * FP + FP / 2; }
  }
  steerTo(u, spec, bx, by, order);
}

globalThis.controller = {
  draft(h) {
    const d = h.draft; if (!d) return undefined;
    // APC captures at 2x; 2xMBT + APC = 11/12. Benchmarked best of 5 drafts
    // (81.3% vs house bots, seeds 10) — scouts/missile drafts scored 59-68%.
    const pick = ["mbt", "mbt", "apc"];
    const cost = pick.reduce((c, k) => c + (d.costs[k] ?? 99), 0);
    return cost <= d.budget && pick.every(k => d.roster.includes(k)) ? pick : undefined;
  },
  hello(h) {
    rules = h.rules; map = h.map; side = h.side;
    spawn = h.units && h.units[0] ? [h.units[0].x, h.units[0].y] : [map.width * FP / 2, map.height * FP / 2];
    centreOpensAt = rules.centreOpensAt ?? rules.hill?.centreOpensAt ?? 500;
    passGrid = new Uint8Array(map.width * map.height);
    for (let i = 0; i < map.terrain.length; i++)
      passGrid[i] = (rules.terrainSpeed[map.terrain[i]] ?? 0) > 0 ? 1 : 0;
    objectives = h.objectives || [];
    fields = objectives.map(ob => makeField(ob.x, ob.y));
    lastSeen = new Map();
  },
  tick(o) {
    tickNow = o.tick;
    for (const c of o.contacts) lastSeen.set(c.id, { x: c.x, y: c.y, tick: o.tick, kind: c.kind });
    const alive = o.units.filter(u => u.alive);
    const obs = o.objectives || objectives;
    // Which objective is the centre? Heaviest one (weight 3-4); flanks weigh less.
    let centreIdx = -1, maxW = 0;
    obs.forEach((ob, i) => { if (ob.weight > maxW) { maxW = ob.weight; centreIdx = i; } });
    const centreOpen = tickNow >= centreOpensAt - 120 || maxW <= 2;
    // Coordinated assignment: greedy by (effective weight, path distance),
    // heavies/APC first; a second hull only joins an objective already covered
    // if it is the centre or contested. Held points keep their defenders.
    const orderUnits = alive.slice().sort((a, b) =>
      ({ apc: 0, mbt: 1, missile: 2, engineer: 3, artillery: 4, scout: 5, drone: 6 }[a.kind] ?? 5) -
      ({ apc: 0, mbt: 1, missile: 2, engineer: 3, artillery: 4, scout: 5, drone: 6 }[b.kind] ?? 5));
    const assigned = new Map(); const cover = new Array(obs.length).fill(0);
    for (const u of orderUnits) {
      let best = -1, bs = -Infinity;
      obs.forEach((ob, i) => {
        if (i === centreIdx && !centreOpen && u.kind !== "scout") return;
        const d = fields[i] ? fieldDist(fields[i], u.x, u.y) : dist(u.x, u.y, ob.x, ob.y) / FP;
        let s = ob.weight * 14 - d * 0.55;
        if (ob.owner === side) s += u.kind === "apc" ? 16 : 7;       // defend what we hold
        if (ob.state === "contested") s += 12;
        if (ob.owner !== null && ob.owner !== side) s += 6;          // retake
        if (cover[i] >= 1) s -= (i === centreIdx || ob.state === "contested") ? 10 : 34;
        if (cover[i] >= 2) s -= 30;
        if (u.kind === "apc" && ob.weight >= 2) s += 10;             // 2x capture where it counts
        if (s > bs) { bs = s; best = i; }
      });
      if (best >= 0) { assigned.set(u.id, best); cover[best]++; }
    }
    // Squad focus target: weakest armed contact anyone can see.
    let focus = null, fs = -Infinity;
    for (const c of o.contacts) {
      if (c.kind === "drone") continue;
      const s = -(c.hpFrac / FP) * 5 + (c.kind === "mbt" || c.kind === "missile" ? 2 : 0);
      if (s > fs) { fs = s; focus = c; }
    }
    const orders = [];
    for (const u of alive) {
      const spec = rules.units[u.kind];
      const order = { id: u.id };
      const gun = spec.gun;
      const range = gun && gun.maxRange ? gun.maxRange : 0;
      // Target: focus if in/near range, else nearest hittable contact.
      let target = null, bestDist = Infinity;
      for (const c of o.contacts) {
        if (c.kind === "drone" && gun && gun.antiAir === false) continue;
        const d = dist(u.x, u.y, c.x, c.y);
        const bonus = focus && c.id === focus.id ? FP * 10 : 0;
        if (d - bonus < bestDist) { bestDist = d; target = c; }
      }
      const oi = assigned.get(u.id);
      const ob = oi !== undefined ? obs[oi] : null;
      const onObjective = ob && dist(u.x, u.y, ob.x, ob.y) < (ob.radius || FP * 3);
      if (o.canMove) {
        let danger = null;
        for (const inc of o.incoming || []) if (dist(u.x, u.y, inc.x, inc.y) < FP * 4) danger = inc;
        const lowHp = (u.hpFrac ?? FP) < FP * 0.28 && u.kind === "scout";
        if (danger) {
          steerTo(u, spec, u.x * 2 - danger.x, u.y * 2 - danger.y, order);
        } else if (lowHp && target && bestDist < range) {
          steerTo(u, spec, u.x * 2 - target.x, u.y * 2 - target.y, order);
        } else if (target && range && bestDist < range * 1.1 && !onObjective) {
          const ideal = u.kind === "missile" ? range * 0.72 : range * 0.8;
          if (bestDist < ideal * 0.55) {
            if (u.kind === "mbt") { order.throttle = -Math.round(FP * 0.7); order.steer = 0; }
            else steerTo(u, spec, u.x * 2 - target.x, u.y * 2 - target.y, order);
          } else if (bestDist > ideal * 1.3 && u.kind !== "scout") {
            steerTo(u, spec, target.x, target.y, order);
          }
          // else hold: steady gun, no dispersion
        } else if (ob && !onObjective) {
          if (u.kind === "drone") steerTo(u, spec, ob.x, ob.y, order);
          else moveToObjective(u, spec, oi, order);
        } else if (ob && onObjective) {
          // Hold the point; small shuffle toward centre of radius only.
          if (dist(u.x, u.y, ob.x, ob.y) > FP * 1.2) moveToObjective(u, spec, oi, order);
        }
      }
      if (target && gun) {
        const tRad = (target.heading / FULL) * 2 * Math.PI;
        const shellSpeed = gun.shellSpeed || FP;
        const flightTicks = shellSpeed > 0 ? bestDist / shellSpeed : 0;
        const leadX = Math.round(target.x + Math.cos(tRad) * (target.speed || 0) * flightTicks * 0.85);
        const leadY = Math.round(target.y + Math.sin(tRad) * (target.speed || 0) * flightTicks * 0.85);
        // Friendly-fire lane check for direct guns.
        let laneClear = true;
        if (gun.mode === "direct") {
          for (const f of alive) {
            if (f.id === u.id || f.kind === "drone") continue;
            const vx = leadX - u.x, vy = leadY - u.y, len2 = vx * vx + vy * vy || 1;
            const t = ((f.x - u.x) * vx + (f.y - u.y) * vy) / len2;
            if (t > 0.05 && t < 0.95) {
              const px = u.x + vx * t, py = u.y + vy * t;
              if (dist(f.x, f.y, px, py) < FP * 0.9) { laneClear = false; break; }
            }
          }
        }
        if (gun.lockTicks || gun.mode === "lock") {
          order.target = target.id;
          if (u.lockTarget === target.id && u.lockTicks >= (gun.lockTicks || 40) &&
              u.reload === 0 && u.ammo !== 0 && bestDist >= (gun.minRange || 0) && bestDist <= range)
            order.fire = true;
        } else if (gun.mode === "direct") {
          order.aimAt = [leadX, leadY];
          const aimed = Math.abs(angDiff(u.turret, angleTo(u.x, u.y, leadX, leadY))) <= gun.aimTolerance;
          if (laneClear && u.reload === 0 && aimed && bestDist <= range && (u.ammo === -1 || u.ammo > 0))
            order.fire = true;
        } else if (gun.mode === "indirect") {
          if (u.reload === 0 && bestDist >= gun.minRange && bestDist <= range && u.ammo !== 0)
            order.fire = [leadX, leadY];
        }
      }
      orders.push(order);
    }
    return { units: orders };
  },
};
