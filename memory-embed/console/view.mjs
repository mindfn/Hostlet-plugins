const api = '/api/memory/engines/embed';

export default function (ui) {
  const { t } = ui;
  let current;
  function controls({ engine, busy }) {
    const on = engine.state === 'running' || engine.state === 'starting';
    const locked = busy || engine.state === 'installing' || engine.state === 'starting';
    const editable = !locked && !on;
    current = { on, locked, editable, missing: engine.state === 'missing', removable: editable && engine.canUninstall };
    return current;
  }

  async function configure() {
    if (!current.editable) return;
    try {
      const preview = await ui.request('GET', api + '/preview');
      if (ui.signal.aborted || !ui.shown('memory') || !current.editable) return;
      const env = preview.environment;
      const tools = [env.uv && 'uv', env.python3 && 'python3'].filter(Boolean).join(ui.lang() === 'en' ? ', ' : '、');
      const selected = preview.models.find(option => option.current);
      const items = preview.models.map(option => ({
        v: option.id, title: option.id + (option.recommended ? t('recommended') : '') + (option.current ? t('current') : ''),
        sub: [option.about, t('modelSpec', option.sizeGB, option.dimensions, option.contextTokens),
          t('modelReq', option.memoryGB, option.diskGB), option.hint].join(' · '),
      }));
      items.push({ v: 'custom', title: t('customModel'), sub: preview.customHint });
      const environment = [
        ({ darwin: 'macOS', win32: 'Windows', linux: 'Linux' })[env.os] || env.os, env.arch,
        t('envRam', env.memoryGB), t('envDisk', env.diskGB), tools || t('needPython'),
      ].join(' · ');
      ui.config.modelInstallDialog(ui.dialog, {
        id: 'hl-mem-model', title: t('title'), ok: t('install'), environment, items, selected: selected?.id || 'custom',
        custom: { id: 'hl-mem-custom-model', value: selected ? '' : preview.model, placeholder: t('customPlaceholder') },
        missing: t('errModelId'), install: model => ui.request('POST', api + '/configure', { model, install: true }),
      });
    } catch (error) { ui.fail(error); }
  }
  function toggle() {
    if (current.locked) return;
    if (current.missing) return configure();
    return ui.request('POST', api + '/model/' + (current.on ? 'stop' : 'start')).catch(ui.fail);
  }
  function uninstall() {
    if (current.removable) ui.dialog({ title: t('confirm'), ok: t('uninstall'), danger: true,
      on: () => ui.request('POST', api + '/model/uninstall') });
  }
  return { models: { controls }, actions: { configure, toggle, uninstall } };
}
