/* The shared graph draws and pans. This component adds dragging a single bubble. */
(() => {
  'use strict';
  PDL_COMPONENTS['plugin:memory-atlas/nodeDragGraph'] = (props, scope, root) =>
    '<div data-atlas-drag="' + h(props.drag) + '">' + PDL_COMPONENTS.graph(props, scope, root) + '</div>';

  const bound = new WeakSet();
  treeMatch('[data-atlas-drag] svg.graph', (svg) => {
    if (bound.has(svg)) return;
    bound.add(svg);
    let drag;
    svg.addEventListener('pointerdown', (event) => {
      const node = event.target.closest('.g-node');
      if (!node || !event.isPrimary || event.button !== 0) return;
      const circle = node.querySelector('circle'), x = +circle.getAttribute('cx'), y = +circle.getAttribute('cy');
      const matrix = svg.getScreenCTM().inverse();
      const start = new DOMPoint(event.clientX, event.clientY).matrixTransform(matrix);
      const ends = [...svg.querySelectorAll('line')].flatMap((line) => [1, 2]
        .filter((end) => +line.getAttribute('x' + end) === x && +line.getAttribute('y' + end) === y)
        .map((end) => [line, end]));
      drag = { node, x, y, start, matrix, ends, pointer: event.pointerId, moved: false, clientX: event.clientX, clientY: event.clientY };
    });
    const draw = (drag, x, y) => {
      drag.node.setAttribute('transform', 'translate(' + (x - drag.x) + ' ' + (y - drag.y) + ')');
      for (const [line, end] of drag.ends) {
        line.setAttribute('x' + end, x);
        line.setAttribute('y' + end, y);
      }
    };
    svg.addEventListener('pointermove', (event) => {
      if (!drag || event.pointerId !== drag.pointer) return;
      if (!drag.moved) {
        if (Math.hypot(event.clientX - drag.clientX, event.clientY - drag.clientY) < 5) return;
        drag.moved = true;
        svg.setPointerCapture(drag.pointer);
      }
      const at = new DOMPoint(event.clientX, event.clientY).matrixTransform(drag.matrix);
      drag.next = [Math.round(drag.x + at.x - drag.start.x), Math.round(drag.y + at.y - drag.start.y)];
      draw(drag, ...drag.next);
    });
    svg.addEventListener('pointerup', (event) => {
      if (!drag || event.pointerId !== drag.pointer) return;
      const finished = drag;
      drag = undefined;
      if (!finished.moved) return;
      const [x, y] = finished.next;
      actFn(svg.closest('[data-atlas-drag]').dataset.atlasDrag)({ id: finished.node.dataset.id, x, y });
    });
    svg.addEventListener('pointercancel', () => {
      if (drag?.moved) draw(drag, drag.x, drag.y);
      drag = undefined;
    });
  });
})();
