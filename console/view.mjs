export default function (ui) {
  const path = '/api/plugins/feishu';
  let page;

  function settings() { location.hash = '#plugins/feishu'; }

  async function read(current) {
    try {
      const [connection, login] = await Promise.all([
        ui.request('GET', path + '/status?topicId=' + encodeURIComponent(current.topicId)),
        ui.request('POST', path + '/qr/state', {}),
      ]);
      if (current !== page) return;
      Object.assign(current, { connection, step: login.step, readError: undefined });
    } catch (error) {
      if (current !== page) return;
      current.readError = error.message;
    }
    if (current === page) {
      current.timer = setTimeout(() => read(current), 3000);
      hlDrawSoon();
    }
  }

  async function act(action) {
    const current = page;
    if (!current || current.busy) return;
    current.busy = true;
    current.error = undefined;
    hlDrawSoon();
    try {
      const start = action === 'generate';
      const result = await ui.request('POST', path + '/qr/' + action, start ? { topicId: current.topicId } : {});
      if (current !== page) return;
      if (result.state === 'error') current.error = result.label;
      else if (start) settings();
    } catch (error) {
      if (page === current) current.error = error.message;
    } finally {
      if (page === current) { current.busy = false; hlDrawSoon(); }
    }
  }

  return {
    models: { connection() {
      const connection = page?.connection;
      const waiting = page?.step === 'qr-status';
      const canStart = page?.step === 'qr-generate';
      const names = connection?.bindings.map((binding) => binding.name).join('、');
      return {
        status: ui.t(waiting ? 'waiting' : connection?.state ?? 'loading'),
        tone: ['connected', 'listening'].includes(connection?.state) ? 'ok' : 'info',
        binding: names ? ui.t('bound', names) : canStart ? ui.t('share') : connection && !waiting ? ui.t('outside') : undefined,
        canStart, canDisconnect: !!names && page?.step === 'disconnect',
        busy: page?.busy, settingsLabel: ui.t(waiting ? 'resume' : 'settings'),
        error: page?.error || page?.readError,
      };
    } },
    actions: { settings, start: () => act('generate'), disconnect: () => act('disconnect') },
    update() {
      const topicId = ui.shown('feishu') ? HL.topic?.id : undefined;
      if (topicId === page?.topicId) return;
      clearTimeout(page?.timer);
      page = topicId ? { topicId } : undefined;
      if (page) void read(page);
    },
    dispose() { clearTimeout(page?.timer); page = undefined; },
  };
}
