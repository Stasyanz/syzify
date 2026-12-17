// A check for the spike (#434), run from the browser's console on the spike page:
//   await import('/spike/probe.js'); probe(); ...later: probeResult
// It counts the road's stations that have ground above the asphalt, and the places
// beside the road where the drawn ground is far from the ground's own height (a pit or a fin).
window.probe = async () => {
  window.probeResult = "running";
  const T = await import("/node_modules/.vite/deps/three.js");
  const w = globalThis.__world;
  const road = w.road;
  const meshes = [];
  w.group.traverse((o) => {
    if (o.isMesh && !o.isInstancedMesh) meshes.push(o);
  });
  const rc = new T.Raycaster();
  const down = new T.Vector3(0, -1, 0);
  const top = (x, y, z) => {
    rc.set(new T.Vector3(x, y + 400, z), down);
    const h = rc.intersectObjects(meshes, false);
    return h.length ? h[0].point.y : NaN;
  };
  const over = [];
  const off = [];
  let stations = 0;
  let sides = 0;
  let last = performance.now();
  for (let s = 0; s < road.n; s += 3) {
    stations++;
    const o = top(road.x[s], road.y[s], road.z[s]) - road.y[s];
    if (!(o < 0.3)) over.push([s, +o.toFixed(1)]);
    if (s % 12 === 0) {
      for (const d of [12, 40, 120]) {
        for (const side of [-1, 1]) {
          sides++;
          const x = road.x[s] + road.nx[s] * d * side;
          const z = road.z[s] + road.nz[s] * d * side;
          const want = w.ground.height(x, z);
          const got = top(x, want, z);
          if (!(Math.abs(got - want) < 3 + d * 0.15)) off.push([s, d * side, +(got - want).toFixed(1)]);
        }
      }
    }
    if (performance.now() - last > 30) {
      await new Promise((r) => setTimeout(r));
      last = performance.now();
    }
  }
  window.probeResult = JSON.stringify({ stations, over: over.length, sides, off: off.length, overFirst: over.slice(0, 10), offFirst: off.slice(0, 10) });
};
