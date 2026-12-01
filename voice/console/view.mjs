/* The settings page and workbench share the capability panel and member voice editor. */
export default function (ui) {
  const t = ui.t;
  const api = path => '/api/plugins/voice/' + path;
  const topicApi = (topic, path) => api('topics/' + encodeURIComponent(topic) + '/' + path);
  const currentTopic = () => S.route === 'chat' ? HL.topic?.id || '' : '';
  const shown = () => ui.shown('voice') || ui.shown('voice.manage');
  let board, boardError = '', reading, timer, tab = 'services', wasShown = false;
  let enabled = { asr: false, tts: false, autoRead: false }, stateRevision = 0, preview;
  let topic = currentTopic(), recording, requesting, captureJob;
  let playing, queue = [], seen = new Set();

  function updateState(next) {
    if ((enabled.tts && !next.tts) || (enabled.autoRead && !next.autoRead)) stopPlayback();
    const changed = enabled.asr !== next.asr || enabled.tts !== next.tts;
    enabled = next;
    if (!next.asr) {
      if (requesting) requesting.cancelled = true;
      if (captureJob) captureJob.cancelled = true;
      if (recording) { release(recording); recording = undefined; mark(); }
    }
    if (changed) render(true);
  }
  async function refreshState() {
    const revision = ++stateRevision;
    const data = await ui.request('GET', api('state'));
    if (revision === stateRevision) updateState(data);
  }
  function refresh() {
    if (reading) return reading;
    clearTimeout(timer);
    const revision = stateRevision;
    reading = ui.request('GET', api('dashboard')).then(data => {
      board = data; boardError = '';
      if (revision === stateRevision) updateState({ asr: service('asr').effective !== 'off', tts: service('tts').effective !== 'off', autoRead: data.autoRead });
    }, error => { boardError = error.message; }).finally(() => {
      reading = undefined;
      if (!ui.signal.aborted) {
        render(true);
        if (shown() && board?.local.some(m => m.busy)) timer = setTimeout(refresh, 1000);
      }
    });
    return reading;
  }
  async function change(path, data) {
    await ui.request('POST', api(path), data);
    await refreshState();
    if (reading) await reading;
    await refresh();
  }
  function settingsChanged({ stop }) {
    if (stop) stopPlayback();
    refreshState().then(async () => { if (reading) await reading; if (shown()) await refresh(); }).catch(ui.fail);
  }
  refreshState().catch(ui.fail);

  const service = name => board?.services.find(s => s.service === name);
  const preference = (member, provider) => board?.profiles.find(p => p.member === member && p.provider === provider)?.voice || '';
  function panel() {
    const tabs = ['services', 'members', 'terms'].map(id => ({ id, label: t(id), selected: id === tab }));
    const vm = { tabs, loading: !board && !boardError, error: boardError, servicesTab: !!board && tab === 'services',
      membersTab: !!board && tab === 'members', termsTab: !!board && tab === 'terms', device: board?.device || '' };
    if (!board) return vm;
    vm.capabilities = board.services.map(s => {
      const provider = s.options.find(o => o.id === s.resolved)?.label;
      const detail = s.enabled ? provider || t('needService') : [t('paused'), provider].filter(Boolean).join(' · ');
      return { id: s.service, label: t(s.service), enabled: s.enabled, detail };
    });
    vm.installations = board.local.filter(m => m.ready || m.busy || m.log).map(m => {
      const active = service(m.service).effective === m.id;
      let status = active ? t('selectedModel') : m.ready ? t('installedState') : t('failed');
      if (m.busy) status = t('progress', m.step, t('step' + m.step));
      const size = m.bytes ? t('sizeOnDisk', Math.round(m.bytes / (1024 * 1024))) : '';
      return { ...m, detail: [t(m.service), status, size].filter(Boolean).join(' · '),
        canRemove: m.ready && !active && !m.inUse && !m.busy, failed: !m.ready && !m.busy, hasLog: !!m.log };
    });
    vm.ttsOn = service('tts').enabled;
    const config = hlConfigGroup('plugin:voice'), autoField = hlConfigField('plugin:voice', 'autoRead'), cloudField = hlConfigField('plugin:voice', 'cloudKey');
    vm.autoReadForm = autoField ? cfModel({ ...config, stateKey: 'voice:autoRead', steps: [], fields: [{ ...autoField, hidden: false, value: board.autoRead }] }) : null;
    vm.cloudForm = cloudField ? cfModel({ ...config, stateKey: 'voice:cloud', steps: [], fields: [cloudField] }) : null;
    vm.glossary = board.glossary;
    vm.terms = board.glossaryRecords;
    const provider = service('tts').resolved;
    vm.members = [{ id: '*', name: t('defaultVoice') }, ...board.members].map(m => {
      const saved = preference(m.id, provider);
      const valid = saved && board.voices.some(v => v.id === saved);
      return { ...m, detail: valid ? saved : (m.id === '*' ? '' : t('follow') + ' · ') + (board.defaultVoice || t('paused')) };
    });
    return vm;
  }
  function install({ service: id, id: retry }) {
    const candidates = board.local.filter(m => m.service === id && m.fits && !m.ready && !m.busy);
    if (!candidates.length) { ui.dialog({ title: t('modelInstall'), text: t('noneToInstall') }); return; }
    const initial = candidates.find(m => m.id === retry) || candidates.find(m => m.recommended) || candidates[0];
    return modelInstallDialog(ui.dialog, {
      id: 'voice-install-' + id, title: t(id) + ' · ' + t('modelInstall'), ok: t('install'), environment: board.device,
      items: candidates.map(m => ({ v: m.id, title: m.label + (m.recommended ? ' · ' + t('recommend') : ''),
        sub: m.size + ' · ' + t('requirement', m.memory, m.disk) })), selected: initial.id, missing: t('needService'),
      install: model => change('models/install', { id: model })
    });
  }
  function configure({ service: id }) {
    const s = service(id);
    const parameters = { asr: ['language', 'asrModel', 'whisperCli', 'whisperModel'], tts: ['ttsModel', 'ttsRate'], polish: ['polishModel'] }[id];
    const providerKey = { asr: 'asrProvider', tts: 'ttsProvider', polish: 'polishProvider' }[id];
    const initial = { ...board.settings };
    const value = s.selected === 'off' && id !== 'polish' ? 'auto' : s.selected;
    const choices = s.options.filter(o => o.ready || o.id === value || o.id === 'whisper-cpp');
    const scope = 'voice-configure:' + id;
    const fields = [providerKey, ...parameters].map(key => {
      const field = hlConfigField('plugin:voice', key);
      if (!field) return null;
      return { ...field, hidden: false, value: key === providerKey ? value : initial[key],
        ...(key === providerKey ? { options: choices.map(o => ({ value: o.id, label: o.label })) } : {}) };
    }).filter(Boolean);
    const detail = { scope, stateKey: scope, steps: [], fields, commitMode: 'external' };
    cfReset(scope);
    const popup = { title: t(id) + ' · ' + t('settings'), ok: t('save'), fields: [], on: () => {
      const values = cfValues(detail), settings = {};
      for (const key of parameters) {
        const raw = values[key];
        if (String(raw ?? '') === String(initial[key])) continue;
        if (key === 'ttsRate' && (!Number.isFinite(raw) || raw < 0)) throw Error(t('rateError'));
        settings[key] = raw;
      }
      return change('service', { service: id, id: values[providerKey], settings });
    } };
    Object.defineProperty(popup, 'voiceConfigForm', { get: () => cfModel(detail) });
    popup.body = { type: 'component', use: 'configForm', props: '$.voiceConfigForm' };
    ui.dialog(popup);
  }
  function editTerm({ term }) {
    const previous = board.glossaryRecords.find(r => r.term === term);
    ui.dialog({ title: t(previous ? 'editTerm' : 'newTerm'), ok: t('save'), fields: [
      { id: 'voice-term', label: t('standard'), value: previous?.term || '', req: true },
      { id: 'voice-aliases', label: t('aliases'), value: previous?.aliases || '' }
    ], on: () => change('term', { previous, record: { term: val('voice-term'), aliases: val('voice-aliases') } }) });
  }
  async function memberVoice({ memberId }) {
    await refresh();
    if (!board || boardError) throw Error(boardError || t('loading'));
    const provider = service('tts').resolved;
    const member = memberId === '*' ? { name: t('defaultVoice') } : board.members.find(m => m.id === memberId);
    if (!member) return;
    if (!board.voices.length) {
      ui.dialog({ title: t('voice'), text: t('modelUnavailable'), ok: t('openPanel'), on: () => A.hlGo({ a: '#voice' }) }); return;
    }
    const voices = board.voices;
    const saved = preference(memberId, provider), initial = voices.some(v => v.id === saved) ? saved : '';
    const label = memberId === '*' ? '服务默认' : t('follow');
    preview = { provider, fallback: memberId === '*' ? board.serviceVoice : board.defaultVoice };
    ui.dialog({ title: member.name + ' · ' + t('voice'), ok: t('save'), fields: [{
      id: 'voice-choice', label: t('voice'), value: initial,
      options: [['', label], ...voices.map(v => [v.id, v.id + (v.locale ? ' · ' + v.locale : '')])],
      links: service('tts').enabled ? [{ label: t('listen'), act: ui.key('testVoice') }] : [],
    }], on: () => change('profile', { member: memberId, provider, voice: val('voice-choice') || '' }).catch(ui.fail) });
  }

  function stopPlayback() {
    queue = [];
    clearPlayer();
  }
  function clearPlayer() {
    const old = playing; playing = undefined;
    if (!old) return;
    old.controller.abort();
    if (old.audio) {
      old.audio.onended = old.audio.onerror = null;
      old.audio.pause(); old.audio.removeAttribute('src'); old.audio.load();
    }
    if (old.url) URL.revokeObjectURL(old.url);
  }
  function idle(item) {
    if (playing !== item) return;
    clearPlayer();
    if (queue.length && enabled.autoRead && currentTopic() === topic && !document.hidden && document.hasFocus()) playNext();
  }
  function startAudio(item, url) {
    if (playing !== item) return;
    const audio = new Audio(url); item.audio = audio;
    audio.onended = () => idle(item);
    audio.onerror = () => { if (playing === item) { ui.fail(Error('音频播放失败')); idle(item); } };
    audio.play().catch(error => {
      if (playing !== item || error.name === 'AbortError') return;
      if (error.name !== 'NotAllowedError') { ui.fail(error); idle(item); return; }
      ui.dialog({ title: t('read'), text: t('autoplay'), ok: t('manual'), on: () => {
        if (playing === item) audio.play().catch(e => { ui.fail(e); idle(item); });
      } });
    });
  }
  async function response(r) {
    if (!r.ok) throw Error((await r.json().catch(() => ({}))).error || r.statusText);
    return r;
  }
  async function playNext() {
    const next = queue.shift();
    if (!next) return;
    const item = { ...next, controller: new AbortController() };
    playing = item;
    const signal = AbortSignal.any([ui.signal, item.controller.signal]);
    try {
      const input = item.gist ? { sourceMessageId: item.mid, text: item.gist } : { messageId: item.mid };
      const result = await (await response(await fetch(topicApi(item.topic, 'speak'), {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...input, purpose: 'preview' }), signal,
      }))).json();
      const info = await ui.request('GET', '/api/topics/' + encodeURIComponent(item.topic) + '/file?resource=' + encodeURIComponent(result.resource));
      if (currentTopic() === item.topic) startAudio(item, info.url);
    } catch (error) { if (playing === item) { ui.fail(error); idle(item); } }
  }
  function manual(mid) {
    const same = playing?.mid === mid;
    stopPlayback();
    if (same || !enabled.tts || !currentTopic() || !mid) return;
    queue.push({ mid, topic: currentTopic() }); playNext();
  }
  async function testVoice() {
    if (!preview) return;
    const { provider, fallback } = preview;
    const voice = val('voice-choice') || fallback;
    if (!voice) return;
    stopPlayback();
    const item = { controller: new AbortController() }; playing = item;
    try {
      const signal = AbortSignal.any([ui.signal, item.controller.signal]);
      const r = await response(await fetch(api('preview'), { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ provider, voice }), signal }));
      const blob = await r.blob();
      if (playing !== item) return;
      item.url = URL.createObjectURL(blob); startAudio(item, item.url);
    } catch (error) { if (playing === item) { ui.fail(error); idle(item); } }
  }
  function event(data, appended = false) {
    const m = data?.message;
    if (!m || m.topicId !== currentTopic()) return;
    for (const job of [recording, captureJob]) {
      if (job && appended && m.from?.kind === 'person' && (m.thread === m.id ? '' : m.thread || '') === job.thread) job.sent = true;
    }
    if (!enabled.autoRead || !enabled.tts || document.hidden || !document.hasFocus() || !m.id || seen.has(m.id) ||
      m.from?.kind !== 'member' || m.status !== 'completed' || !(m.gist || '').trim() || m.gist.trim() === 'NO_REPLY' ||
      !HL.members.some(x => x.id === m.from.id && x.kind === 'agent')) return;
    seen.add(m.id);
    queue.push({ mid: m.id, topic: m.topicId, gist: m.gist });
    if (!playing) playNext();
  }

  function mark() {
    for (const el of document.querySelectorAll('[data-act="plugin:voice/mic"]')) {
      el.classList.toggle('on', !!recording);
      el.setAttribute('aria-pressed', String(!!recording));
      el.title = recording ? t('recording') : t('mic');
    }
  }
  function release(r) {
    if (r.processor) { r.processor.onaudioprocess = null; r.processor.disconnect(); }
    r.source?.disconnect(); r.silent?.disconnect();
    r.stream?.getTracks().forEach(track => track.stop());
    if (r.ctx && r.ctx.state !== 'closed') r.ctx.close().catch(() => {});
  }
  function wav(r) {
    const buffer = new ArrayBuffer(44 + r.frames * 2), view = new DataView(buffer);
    const tag = (i, s) => { for (const c of s) view.setUint8(i++, c.charCodeAt(0)); };
    tag(0, 'RIFF'); view.setUint32(4, 36 + r.frames * 2, true); tag(8, 'WAVEfmt ');
    view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
    view.setUint32(24, r.rate, true); view.setUint32(28, 2 * r.rate, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
    tag(36, 'data'); view.setUint32(40, r.frames * 2, true);
    let at = 44;
    for (const chunk of r.chunks) for (const f of chunk) { view.setInt16(at, Math.round(Math.max(-1, Math.min(1, f)) * (f < 0 ? 32768 : 32767)), true); at += 2; }
    return new Blob([buffer], { type: 'audio/wav' });
  }
  async function record(field) {
    if (requesting || captureJob) return;
    const topicId = currentTopic(), draft = hlComposerDraft();
    if (!topicId || !draft) { toast(t('noTopic')); return; }
    const r = { topic: topicId, draft, thread: HU.floor?.thread || '', field: field || 'hl-input', chunks: [], frames: 0 };
    requesting = r;
    try {
      await refreshState();
      if (!enabled.asr) { toast(t('asrOff')); return; }
      r.stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1 } });
      if (r.cancelled || !enabled.asr || ui.signal.aborted || currentTopic() !== r.topic || hlComposerDraft() !== draft) { release(r); return; }
      r.ctx = new AudioContext({ sampleRate: 16000 });
      r.rate = r.ctx.sampleRate;
      r.source = r.ctx.createMediaStreamSource(r.stream);
      r.processor = r.ctx.createScriptProcessor(4096, 1, 1);
      r.silent = r.ctx.createGain(); r.silent.gain.value = 0;
      r.processor.onaudioprocess = e => {
        const samples = e.inputBuffer.getChannelData(0).slice();
        if ((r.frames + samples.length) * 2 + 44 >= 25 * 1024 ** 2) { finish().catch(ui.fail); return; }
        if (!r.hasSignal) r.hasSignal = samples.some(v => Math.abs(v) > 0.0003);
        r.chunks.push(samples); r.frames += samples.length;
      };
      r.source.connect(r.processor); r.processor.connect(r.silent); r.silent.connect(r.ctx.destination);
      if (r.ctx.state === 'suspended') await r.ctx.resume();
      if (r.cancelled || !enabled.asr || ui.signal.aborted) { release(r); return; }
      recording = r; mark(); toast(t('recording'));
    } catch (error) { release(r); if (error.name === 'NotAllowedError') toast(t('noMic')); else ui.fail(error); }
    finally { requesting = undefined; }
  }
  async function finish() {
    const r = recording;
    if (!r) return;
    recording = undefined; captureJob = r; release(r); mark();
    try {
      if (!r.frames || !r.hasSignal) { toast(t('empty')); return; }
      const file = wav(r); r.chunks = [];
      toast(t('transcribing'));
      const upload = await response(await fetch('/api/topics/' + encodeURIComponent(r.topic) + '/attachments?name=voice-' + Date.now() + '.wav',
        { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: file, signal: ui.signal }));
      const asset = await upload.json();
      if (r.cancelled) return;
      const result = await ui.request('POST', topicApi(r.topic, 'transcribe'), { file: asset.path });
      if (r.cancelled || ui.signal.aborted) return;
      if (!result.text?.trim()) { toast(t('empty')); return; }
      if (!r.sent && !r.moved && currentTopic() === r.topic && hlComposerDraft() === r.draft && document.getElementById(r.field)) {
        A.insert({ into: r.field, text: result.text });
      } else {
        ui.dialog({ title: t('retain'), fields: [{ id: 'voice-kept-text', label: t('mic'), value: result.text, area: true }],
          ok: t('copy'), on: () => navigator.clipboard.writeText(val('voice-kept-text') || result.text).catch(ui.fail) });
      }
    } finally { captureJob = undefined; }
  }
  function visibility() { if (document.hidden) stopPlayback(); }
  document.addEventListener('visibilitychange', visibility);
  return {
    models: { panel },
    conditions: { asrOn: () => enabled.asr, ttsOn: () => enabled.tts },
    actions: {
      mic({ field }) { (recording ? finish() : record(field)).catch(ui.fail); },
      readAloud({ mid }) { manual(mid); },
      tab({ tab: id }) { tab = id; render(true); },
      refresh, memberVoice: args => memberVoice(args).catch(ui.fail), testVoice, install, configure, editTerm,
      toggle({ service: id }) {
        const s = service(id);
        if (!s.enabled && id !== 'polish' && !s.options.some(o => o.ready && o.id === s.resolved)) {
          if (s.options.some(o => o.ready && o.id !== 'auto')) configure({ service: id });
          else install({ service: id });
          return;
        }
        change('capability', { service: id, enabled: !s.enabled }).catch(ui.fail);
      },
      glossary() { change('glossary', { enabled: !board.glossary }).catch(ui.fail); },
      deleteTerm({ term }) {
        const previous = board.glossaryRecords.find(r => r.term === term);
        if (previous) ui.dialog({ title: t('deleteTerm'), text: term, ok: t('deleteTerm'), danger: true,
          on: () => change('term', { previous }) });
      },
      removeModel({ id }) {
        const model = board.local.find(m => m.id === id);
        if (model) ui.dialog({ title: t('removeModel'), text: t('removeDetail', model.label),
          ok: t('remove'), danger: true, on: () => change('models/remove', { id }) });
      },
      logs({ id }) { const m = board?.local.find(x => x.id === id); if (m) ui.dialog({ title: m.label, text: m.log || '尚无安装记录' }); },
    },
    events: { 'voice.settings.changed': settingsChanged, 'message.appended': e => event(e, true), 'message.changed': event, 'turn.ended': event },
    update() {
      const id = currentTopic(), visible = shown();
      if (id !== topic) { topic = id; stopPlayback(); seen = new Set(); }
      for (const r of [recording, captureJob]) if (r && (r.topic !== id || r.draft !== hlComposerDraft())) r.moved = true;
      if (visible && !wasShown) { wasShown = true; refresh(); }
      if (!visible) wasShown = false;
      if (recording) mark();
    },
    dispose() {
      clearTimeout(timer); stopPlayback();
      if (recording) release(recording);
      recording = undefined; mark(); document.removeEventListener('visibilitychange', visibility);
    },
  };
}
