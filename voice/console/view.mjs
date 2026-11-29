/* 语音输入与朗读：输入框旁的麦克风、消息悬停条上的朗读、可选的自动朗读。 */
export default function (ui) {
  const t = ui.t;
  const api = (path) => '/api/plugins/voice/' + path;
  let recording = null;   // { recorder, stream, chunks, topicId, input }
  let playing = null;     // { audio, mid }
  let state = null;
  const spoken = new Set();

  const refresh = () => ui.request('GET', api('state')).then((s) => { state = s; return s; }, () => state);
  refresh();

  const pick = () => ['audio/webm;codecs=opus', 'audio/mp4', 'audio/ogg;codecs=opus', 'audio/webm'].find((m) => window.MediaRecorder?.isTypeSupported?.(m)) || '';

  async function start(input) {
    const topicId = HL.topic?.id;
    if (!topicId) { toast(t('noTopic')); return; }
    const s = await refresh();
    if (s && !s.asr) { toast(t('asrOff')); return; }
    let stream;
    try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }); }
    catch { toast(t('noMic')); return; }
    const mime = pick();
    const recorder = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
    const chunks = [];
    recorder.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
    recording = { recorder, stream, chunks, topicId, input };
    recorder.start();
    mark(true);
    toast(t('recording'));
  }

  function stop() {
    const r = recording; recording = null; mark(false);
    if (!r) return;
    r.recorder.onstop = () => {
      r.stream.getTracks().forEach((x) => x.stop());
      const type = (r.recorder.mimeType || 'audio/webm').split(';')[0];
      const blob = new Blob(r.chunks, { type });
      if (!blob.size) { toast(t('empty')); return; }
      toast(t('transcribing'));
      fetch(api('topics/' + encodeURIComponent(r.topicId) + '/dictate?type=' + encodeURIComponent(type)), {
        method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: blob, signal: ui.signal,
      })
        .then((res) => res.json().catch(() => ({})).then((j) => { if (!res.ok) throw new Error(j.error || res.statusText); return j; }))
        .then((j) => {
          const text = (j.text || '').trim();
          if (!text) { toast(t('empty')); return; }
          /* 只写进草稿，由人确认后发送；录音换了主题就不写进别的草稿 */
          if (HL.topic?.id !== r.topicId) return;
          A.insert({ into: r.input || 'hl-input', text });
        })
        .catch(ui.fail);
    };
    r.recorder.stop();
  }

  /* 录音中给按钮一个可见状态；节点重画时按 recording 补回 */
  function mark(on) {
    document.querySelectorAll('[data-act="plugin:voice/mic"]').forEach((el) => {
      el.classList.toggle('on', on);
      el.style.color = on ? 'var(--danger, #d33)' : '';
    });
  }

  function halt() {
    if (!playing) return;
    playing.audio.pause();
    playing = null;
  }

  function play(mid, quiet) {
    const topicId = HL.topic?.id;
    if (!topicId || !mid) return;
    if (playing && playing.mid === mid) { halt(); return; }
    halt();
    const audio = new Audio(api('topics/' + encodeURIComponent(topicId) + '/messages/' + encodeURIComponent(mid) + '/speech'));
    playing = { audio, mid };
    audio.onended = () => { if (playing?.audio === audio) playing = null; };
    audio.onerror = () => {
      if (playing?.audio === audio) playing = null;
      if (!quiet) fetch(audio.src).then((r) => r.json()).then((j) => toast(j.error || t('read')), () => {});
    };
    audio.play().then(() => { if (!quiet) toast(t('playing')); }, (e) => { if (!quiet && e?.name !== 'AbortError') ui.fail(e); });
  }

  return {
    actions: {
      mic(args) { if (recording) stop(); else start(args && args.field).catch(ui.fail); },
      readAloud(args) { play(args && args.mid, false); },
    },
    events: {
      /* 自动朗读：只读当前打开主题里成员回复的结论（一轮结束时的那条），不读过程消息 */
      'turn.ended'(e) {
        const m = e && e.message;
        if (!m || !m.id || spoken.has(m.id) || m.topicId !== HL.topic?.id) return;
        if (m.from?.kind === 'person' || m.status === 'failed') return;
        if (!(m.parts || []).some((p) => p.type === 'text' && p.text.trim() && p.text.trim() !== 'NO_REPLY')) return;
        refresh().then((s) => {
          if (!s?.autoRead || document.hidden) return;
          spoken.add(m.id);
          play(m.id, true);
        });
      },
    },
    update() { if (recording) mark(true); },
    dispose() {
      halt();
      if (recording) { recording.recorder.onstop = null; try { recording.recorder.stop(); } catch {} recording.stream.getTracks().forEach((x) => x.stop()); recording = null; }
    },
  };
}
