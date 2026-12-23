// Browser half of the plugin. The console imports this module and binds what it returns under `plugin:starter/`:
// `models` feed views (`vm`), `actions` handle `act`, `changes` handle select `change`, `conditions` back `when`.
// Globals provided by the console: VM (view-model helpers), HL (host state such as HL.topic and HL.members), val(id).
export default function (ui) {
  const t = ui.t;
  const api = (path) => '/api/plugins/starter/' + path;
  const memberName = (id) => id === 'owner' ? '' : HL.members.find((m) => m.id === id)?.name ?? id;

  return {
    models: {
      notes() {
        // Reads the `notes` request declared in pdl.json once; the host pushes the whole view again when it changes (`pushed`).
        const { notes, load } = VM.plugin('starter', { notes: 'notes' });
        return {
          loading: load === 'loading',
          notes: (notes?.notes ?? []).map((note) => ({
            ...note,
            sub: [memberName(note.by), new Date(note.at).toLocaleString()].filter(Boolean).join(' · '),
          })),
        };
      },
    },
    actions: {
      add() {
        const topicId = HL.topic?.id;
        if (!topicId) return;
        ui.dialog({
          title: t('add'), ok: t('add'),
          fields: [{ id: 'starter-text', label: t('text'), area: true, rows: 3, req: true }],
          on: () => ui.request('POST', api('notes'), { topicId, text: val('starter-text') }),
        });
      },
      clear() {
        const topicId = HL.topic?.id;
        if (!topicId) return;
        ui.dialog({
          title: t('clearAsk'), ok: t('clear'), danger: true,
          on: () => ui.request('POST', api('notes/clear'), { topicId }),
        });
      },
      remove({ id }) {
        const topicId = HL.topic?.id;
        if (!topicId) return;
        ui.dialog({
          title: t('remove'), ok: t('delete'), danger: true,
          on: () => ui.request('POST', api('notes/remove'), { topicId, id }),
        });
      },
    },
  };
}
