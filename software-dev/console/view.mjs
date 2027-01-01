export default function (ui) {
  const t = ui.t;
  let state, generation = 0;
  const path = (topic, scan) => ui.apiPath(scan ? '/api/plugins/software-dev/projects/:topic/scan'
    : '/api/plugins/software-dev/projects/:topic', { topic });
  const timestamp = (at) => t('base') + ' · ' + new Date(at).toLocaleString();

  async function read(topic, dir, action) {
    const rev = ++generation;
    const s = state = { topic, dir, busy: true, detail: !!dir, rows: [], items: [] };
    ui.render('health');
    try {
      const report = dir ? await ui.request('POST', path(topic, action === 'scan'),
        action === 'scan' ? { dir } : { dir, action }) : null;
      if (rev !== generation) return;
      if (report?.removed) return read(topic);
      if (report) {
        s.status = report.title || timestamp(report.at);
        s.coverage = report.coverage;
        s.totals = report.totals;
        for (const [field, label] of [['broken', 'miss'], ['changes', 'changed'], ['hotspots', 'existing']]) {
          for (const text of report[field]) s.rows.push({ id: String(s.rows.length), text, label: t(label) });
        }
      } else {
        const { items } = await ui.request('GET', path(topic));
        s.items = items.map((item) => ({
          ...item, name: item.dir.split(/[\\/]/).at(-1) || item.dir, status: item.at ? timestamp(item.at) : t('new'),
        }));
      }
    } catch (error) { s.error = error.message; }
    finally {
      if (rev === generation) { s.busy = false; ui.render('health'); }
    }
  }
  function confirm(action) {
    const { topic, dir } = state;
    const remove = action === 'remove', label = t(remove ? 'remove' : 'reset');
    ui.dialog({
      title: label, text: ui.escapeHtml(dir + '\n' + t('confirm')), ok: label, danger: remove,
      on: () => {
        if (!ui.signal.aborted && ui.topic()?.id === topic && state?.dir === dir) return read(topic, dir, action);
      },
    });
  }
  ui.onTopicChange(() => { generation++; state = undefined; ui.render('health'); });
  return {
    models: {
      health() {
        const topic = ui.topic()?.id;
        if (!topic) return {};
        if (state?.topic !== topic) {
          state = { topic, busy: true };
          queueMicrotask(() => { if (topic === ui.topic()?.id && !ui.signal.aborted) void read(topic); });
        }
        return state;
      },
    },
    actions: {
      reload: () => read(ui.topic().id),
      open({ dir }) {
        if (state.busy) return;
        const project = state.items.find((item) => item.dir === dir);
        if (project) return read(state.topic, dir, project.at ? 'scan' : 'register');
      },
      scan: () => read(state.topic, state.dir, 'scan'),
      baseline: () => confirm('baseline'),
      remove: () => confirm('remove'),
    },
    dispose() { generation++; },
  };
}
