export default function (ui) {
  const endpoint = '/api/weixin';
  let view;
  const draw = () => hlDrawSoon();

  function schedule(page, callback, ms) {
    clearTimeout(page.timer);
    page.timer = setTimeout(() => { if (view === page) void callback(page); }, ms);
  }

  async function read(page) {
    try {
      const status = await ui.request('GET', endpoint + '/status');
      if (view !== page || page.login || page.busy) return;
      page.status = status;
      page.readError = undefined;
    } catch (error) {
      if (view !== page) return;
      page.readError = error.message;
    }
    if (view === page && !page.login && !page.busy) schedule(page, read, 3_000);
    draw();
  }

  async function poll(page, pin) {
    const login = page.login;
    if (!login || (login.state === 'pin' && !pin)) return;
    page.busy = !!pin;
    draw();
    try {
      const result = await ui.request('POST', endpoint + '/login/poll', { id: login.id, ...(pin ? { pin } : {}) });
      if (view !== page || page.login !== login) return;
      page.error = result.error;
      if (result.id) {
        Object.assign(login, result);
        if (login.state !== 'pin') schedule(page, poll, 1_200);
      } else {
        page.login = undefined;
        page.result = result.state === 'expired' ? 'qrExpired' : result.state === 'already_bound' ? result.state : undefined;
        schedule(page, read, 0);
      }
    } catch (error) {
      if (view !== page || page.login !== login) return;
      page.error = error.message;
      if (login.state !== 'pin') schedule(page, poll, 1_200);
    } finally {
      if (view === page) {
        page.busy = false;
        page.pin = '';
        draw();
      }
    }
  }

  async function start() {
    const page = view;
    if (!page?.status || page.busy) return;
    page.busy = true;
    page.result = 'generating';
    page.error = undefined;
    clearTimeout(page.timer);
    draw();
    try {
      const result = await ui.request('POST', endpoint + '/login', { topicId: page.topicId });
      if (view !== page) return;
      page.error = result.error;
      if (result.id) {
        page.login = result;
        if (result.state !== 'pin') schedule(page, poll, 0);
      } else schedule(page, read, 0);
    } catch (error) {
      if (view !== page) return;
      page.error = error.message;
      schedule(page, read, 0);
    } finally {
      if (view === page) {
        page.result = undefined;
        page.busy = false;
        draw();
      }
    }
  }

  async function disconnect() {
    const page = view;
    if (!page || page.busy) return;
    page.busy = true;
    page.login = undefined;
    page.result = undefined;
    page.error = undefined;
    clearTimeout(page.timer);
    draw();
    try {
      await ui.request('POST', endpoint + '/disconnect', {});
    } catch (error) {
      if (view === page) page.error = error.message;
    } finally {
      if (view === page) {
        page.busy = false;
        schedule(page, read, 0);
        draw();
      }
    }
  }

  return {
    models: { connection() {
      const page = view;
      if (!page) return { status: ui.t('loading'), tone: 'info' };
      const { status, login } = page;
      const state = login?.state || page.result || status?.state || 'loading';
      const connected = status && status.state !== 'idle';
      const inThisTopic = status?.topicId === page.topicId;
      const canStart = status && !connected && !login && (!status.loginTopicId || status.loginTopicId === page.topicId);
      const canDisconnect = !!(connected || login || status?.loginTopicId);
      return {
        status: ui.t(state), tone: state === 'bound' ? 'ok' : 'info',
        error: page.error || page.readError || status?.error,
        topic: status?.topicId && ui.t('boundTopic', status.topicTitle || status.topicId),
        next: inThisTopic && state === 'bound' ? status.contextReady
          ? ui.t('canSend', status.handle) : ui.t('firstMessage') : undefined,
        qr: login?.image && !['pin', 'saving'].includes(state) ? { src: login.image, alt: ui.t('qr') } : undefined,
        pin: login?.state === 'pin', pinValue: page.pin, busy: page.busy,
        canStart, canDisconnect, showActions: canStart || canDisconnect,
        startLabel: ui.t(status?.loginTopicId ? 'resume' : 'start'),
        disconnectLabel: ui.t(connected ? 'disconnect' : 'cancel'),
      };
    } },
    actions: {
      start, disconnect,
      verify() {
        const page = view;
        if (!page?.login || page.busy) return;
        if (!/^[0-9]{4,8}$/.test(page.pin)) {
          page.error = ui.t('pinInvalid');
          draw();
          return;
        }
        return poll(page, page.pin);
      },
    },
    inputs: { pin(event) { if (view) view.pin = event.target.value; } },
    update() {
      const topicId = ui.shown('weixin') ? HL.topic?.id : undefined;
      if (topicId === view?.topicId) return;
      clearTimeout(view?.timer);
      view = topicId ? { topicId, pin: '' } : undefined;
      if (view) void read(view);
    },
    dispose() {
      clearTimeout(view?.timer);
      view = undefined;
    },
  };
}
