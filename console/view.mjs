export default function (ui) {
  let data, visible = false, request = 0;
  function refresh() {
    if (!ui.shown('memory')) return;
    const current = ++request;
    return ui.request('GET', '/api/memory-atlas/overview').then((value) => {
      if (current !== request) return;
      data = value;
      render(true);
    }).catch(ui.fail);
  }
  return {
    models: {
      overview() {
        const active = data?.engineId === 'atlas';
        if (!active) return { active, hasRecent: false };
        const recent = [
          ...data.recentEvents.slice(0, 2).map((event) => ({ id: event.id, title: event.title, sub: event.whoName + ' · 最近事件' })),
          ...data.recentProfiles.slice(0, 2).map((profile) => ({ id: profile.id, title: profile.text.slice(0, 80), sub: profile.subjectName + ' · 人物画像' })),
        ];
        return { active, hasRecent: recent.length > 0, recent, coverage: data.aliases + ' 个别名 · ' + data.missingSources.length + ' 条出处待核查' };
      },
    },
    events: { 'memory.changed': refresh },
    update() {
      const shown = ui.shown('memory');
      if (shown && !visible) refresh();
      visible = shown;
    },
  };
}
