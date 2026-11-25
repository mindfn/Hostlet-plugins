// A bounded force layout for the neighborhood returned by the Atlas API.
export function graphCanvas(canvas, graph, palette, onSelect) {
  const ctx = canvas.getContext('2d'), controller = new AbortController();
  const points = new Map(graph.nodes.map((node, i) => {
    const radius = node.id === graph.focus ? 0 : 32 + Math.sqrt(i + 1) * 25;
    const angle = i * Math.PI * (3 - Math.sqrt(5));
    return [node.id, { ...node, x: Math.cos(angle) * radius, y: Math.sin(angle) * radius, vx: 0, vy: 0 }];
  }));
  let width = 0, height = 0, ratio = 1, panX = 0, panY = 0, zoom = 1, frame = 0, heat = 1;
  let shown = [...points.values()], links = graph.edges, selected, drag, hover;
  const root = () => [width / 2 + panX, height / 2 + panY];
  const color = (kind) => palette[kind] || palette.document;
  const radius = (node) => node.kind === 'entity' ? 7.5 : 5.2;
  const schedule = () => { if (!frame) frame = requestAnimationFrame(paint); };
  function draw() {
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, width, height);
    const [x, y] = root();
    ctx.translate(x, y);
    ctx.scale(zoom, zoom);
    ctx.lineWidth = 1 / zoom;
    for (const { source, target, kind } of links) {
      const a = points.get(source), b = points.get(target);
      const hot = selected === source || selected === target;
      ctx.strokeStyle = hot ? palette.entity : palette.edge;
      ctx.setLineDash(kind === 'about' ? [3 / zoom, 3 / zoom] : []);
      ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
    }
    ctx.setLineDash([]);
    for (const node of shown) {
      const r = radius(node) / Math.sqrt(zoom);
      ctx.beginPath(); ctx.arc(node.x, node.y, r, 0, Math.PI * 2);
      ctx.fillStyle = color(node.kind); ctx.fill();
      if (node.id === selected || node.id === graph.focus) {
        ctx.beginPath(); ctx.arc(node.x, node.y, r + 3 / zoom, 0, Math.PI * 2);
        ctx.strokeStyle = color(node.kind); ctx.lineWidth = 1.6 / zoom; ctx.stroke();
      }
      if (node.id === selected || node.id === hover || node.id === graph.focus || (shown.length <= 26 && node.kind === 'entity')) {
        ctx.font = (12 / zoom) + 'px system-ui, sans-serif';
        ctx.textBaseline = 'middle';
        ctx.strokeStyle = palette.background; ctx.lineWidth = 3 / zoom;
        const label = node.label.length > 23 ? node.label.slice(0, 22) + '…' : node.label;
        ctx.strokeText(label, node.x + r + 4 / zoom, node.y);
        ctx.fillStyle = palette.text; ctx.fillText(label, node.x + r + 4 / zoom, node.y);
      }
    }
  }
  function simulate() {
    for (let i = 0; i < shown.length; i++) {
      const a = shown[i];
      for (let j = i + 1; j < shown.length; j++) {
        const b = shown[j], dx = a.x - b.x, dy = a.y - b.y, d = Math.max(12, Math.hypot(dx, dy));
        const k = 720 * heat / (d * d * d);
        a.vx += dx * k; a.vy += dy * k;
        b.vx -= dx * k; b.vy -= dy * k;
      }
    }
    for (const { source, target } of links) {
      const a = points.get(source), b = points.get(target);
      const dx = b.x - a.x, dy = b.y - a.y, d = Math.max(1, Math.hypot(dx, dy));
      const k = .014 * heat * (d - 74) / d;
      a.vx += dx * k; a.vy += dy * k;
      b.vx -= dx * k; b.vy -= dy * k;
    }
    for (const point of shown) {
      if (point === drag?.node) continue;
      const gravity = point.id === graph.focus ? .020 : .005;
      point.vx = .78 * (point.vx - point.x * gravity * heat);
      point.vy = .78 * (point.vy - point.y * gravity * heat);
      point.x += point.vx; point.y += point.vy;
    }
  }
  function paint() {
    frame = 0;
    if (heat > .025) { simulate(); heat *= .975; }
    draw();
    if (heat > .025) schedule();
  }
  function resize() {
    const rect = canvas.getBoundingClientRect();
    width = rect.width; height = rect.height; ratio = window.devicePixelRatio || 1;
    canvas.width = Math.round(width * ratio); canvas.height = Math.round(height * ratio);
    schedule();
  }
  const observer = new ResizeObserver(resize);
  observer.observe(canvas);
  const listen = (name, fn, options) => canvas.addEventListener(name, fn, { ...options, signal: controller.signal });
  const coords = (event) => {
    const rect = canvas.getBoundingClientRect();
    return [event.clientX - rect.left, event.clientY - rect.top];
  };
  const targetAt = (x, y) => {
    const [ox, oy] = root();
    return shown.slice().reverse().find((node) => Math.hypot(ox + node.x * zoom - x, oy + node.y * zoom - y) <= Math.max(10, radius(node) * Math.sqrt(zoom)));
  };
  const select = (id) => { selected = id; onSelect(id); schedule(); };
  listen('pointerdown', (event) => {
    const [x, y] = coords(event);
    drag = { x, y, distance: 0, node: targetAt(x, y) };
    canvas.setPointerCapture(event.pointerId);
    canvas.dataset.grabbing = '';
  });
  listen('pointermove', (event) => {
    const [x, y] = coords(event);
    if (drag) {
      const dx = x - drag.x, dy = y - drag.y;
      drag.distance += Math.hypot(dx, dy);
      if (drag.node) { drag.node.x += dx / zoom; drag.node.y += dy / zoom; heat = Math.max(heat, .3); }
      else { panX += dx; panY += dy; }
      drag.x = x; drag.y = y;
    } else { hover = targetAt(x, y)?.id; }
    schedule();
  });
  function release(event) {
    if (event.type === 'pointerup' && drag?.node && drag.distance < 5) select(drag.node.id);
    drag = undefined;
    delete canvas.dataset.grabbing;
  }
  listen('pointerup', release);
  listen('pointercancel', release);
  listen('pointerleave', () => { hover = undefined; schedule(); });
  function scale(factor, point = [width / 2, height / 2]) {
    const [ox, oy] = root(), next = Math.max(.35, Math.min(4, zoom * factor));
    panX += (point[0] - ox) * (1 - next / zoom);
    panY += (point[1] - oy) * (1 - next / zoom);
    zoom = next;
    schedule();
  }
  listen('wheel', (event) => {
    event.preventDefault();
    scale(Math.exp(-event.deltaY * .001), coords(event));
  }, { passive: false });
  resize();
  return {
    select, scale,
    center() { panX = 0; panY = 0; zoom = 1; schedule(); },
    filters(kinds, edgeKinds) {
      shown = [...points.values()].filter((node) => kinds.has(node.kind));
      const ids = new Set(shown.map(({ id }) => id));
      links = graph.edges.filter((edge) => edgeKinds.has(edge.kind) && ids.has(edge.source) && ids.has(edge.target));
      heat = Math.max(heat, .32);
      schedule();
    },
    dispose() { controller.abort(); observer.disconnect(); cancelAnimationFrame(frame); },
  };
}
