const waveDirections = Array.from({ length: 8 }, (_, i) => {
  const angle = i * Math.PI / 4;
  return [Math.cos(angle), Math.sin(angle)];
});
const waveCenter = 'M12 0.5a11.5 11.5 0 1 1 0 23a11.5 11.5 0 1 1 0 -23Z';

export function sampleMicWave(samples, levels, reducedMotion) {
  const length = samples.length / levels.length;
  let total = 0;
  for (let i = 0; i < levels.length; i++) {
    let energy = 0;
    for (let j = i * length; j < (i + 1) * length; j++) energy += samples[j] * samples[j];
    // Each sector follows its part of the PCM window, from -55 to -12 dBFS.
    const target = Math.max(0, Math.min(1, (10 * Math.log10(energy / length) + 55) / 43));
    const previous = levels[i];
    const next = previous + (target - previous) * (target > previous ? 0.72 : 0.48);
    levels[i] = next < 0.018 ? 0 : next;
    total += levels[i];
  }
  const strength = total / levels.length;
  const opacity = Math.min(1, Math.round(strength * 125) / 100);
  if (!opacity) return { path: '', opacity: 0 };
  if (reducedMotion) return { path: 'M12 -4a16 16 0 1 1 0 32a16 16 0 1 1 0 -32Z' + waveCenter, opacity };

  const points = waveDirections.map(([x, y], i) => {
    // A syllable's louder and softer sections form the crests around the fixed glyph.
    const variation = Math.max(-1, Math.min(1, (levels[i] - strength) * 7));
    const radius = Math.max(13, Math.min(23, 13.4 + 6.6 * strength + 5 * variation));
    return [12 + x * radius, 12 + y * radius];
  });
  const middle = ([x, y], [u, v]) => ((x + u) / 2).toFixed(2) + ' ' + ((y + v) / 2).toFixed(2);
  let path = 'M' + middle(points.at(-1), points[0]);
  for (const [i, point] of points.entries()) {
    path += 'Q' + point[0].toFixed(2) + ' ' + point[1].toFixed(2) + ' ' + middle(point, points[(i + 1) % points.length]);
  }
  return { path: path + 'Z' + waveCenter, opacity };
}

export default function (ui) {
  const t = ui.t;
  const api = path => '/api/plugins/voice/' + path;
  const topicApi = (topic, path) => api('topics/' + encodeURIComponent(topic) + '/' + path);
  const currentTopic = () => S.route === 'chat' ? HL.topic?.id || '' : '';
  const shown = () => ui.shown('voice');
  const draftSupport = typeof ui.refreshDraftPreview === 'function' && typeof ui.addDraftAttachment === 'function';
  let board, boardError = '', reading, readingFresh = false, timer, tab = 'services', wasShown = false;
  let enabled = { asr: false, tts: false, autoRead: false }, stateRevision = 0, preview, dismissConfiguration;
  let topic = currentTopic(), capture;
  let playing, queue = [], seen = new Set();

  function updateState(next) {
    if ((enabled.tts && !next.tts) || (enabled.autoRead && !next.autoRead)) stopPlayback();
    const changed = enabled.asr !== next.asr || enabled.tts !== next.tts;
    enabled = next;
    if (!next.asr) cancelCapture();
    if (changed) render(true);
  }
  async function refreshState() {
    const revision = ++stateRevision;
    const data = await ui.request('GET', api('state'));
    if (revision === stateRevision) updateState(data);
  }
  async function refresh(fresh = false) {
    while (reading) {
      if (!fresh || readingFresh) return reading;
      await reading;
    }
    clearTimeout(timer);
    readingFresh = fresh;
    const revision = stateRevision;
    const path = fresh ? api('dashboard?fresh=true') : api('dashboard');
    reading = ui.request('GET', path).then(data => {
      board = data; boardError = '';
      if (revision === stateRevision) updateState({ asr: service('asr').effective !== 'off', tts: service('tts').effective !== 'off', autoRead: data.autoRead });
    }, error => { boardError = error.message; }).finally(() => {
      reading = undefined;
      readingFresh = false;
      if (!ui.signal.aborted) {
        render(true);
        if (shown() && board?.local.some(m => m.busy)) timer = setTimeout(() => refresh(), 1000);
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
    const vm = { tab, loading: !board && !boardError, error: boardError, servicesTab: !!board && tab === 'services',
      membersTab: !!board && tab === 'members', termsTab: !!board && tab === 'terms' };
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
    const config = hlConfigGroup('plugin:voice'), autoField = hlConfigField('plugin:voice', 'autoRead');
    vm.autoReadForm = autoField ? cfModel({ ...config, stateKey: 'voice:autoRead', steps: [], fields: [autoField] }) : null;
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
  async function configure({ service: id }) {
    const registry = await hlMemberCredentialsRead();
    if (ui.signal.aborted || !shown()) return;
    const s = service(id);
    const parameters = {
      asr: { language: null, asrModel: ['openai', 'gemini'], whisperCli: ['whisper-cpp'], whisperModel: ['whisper-cpp'] },
      tts: { ttsModel: ['openai'], ttsRate: ['auto', 'system'] },
      polish: { polishModel: ['openai', 'gemini', 'anthropic'] }
    }[id];
    const parametersFor = provider => Object.keys(parameters).filter(key => !parameters[key] || parameters[key].includes(provider));
    const providerKey = { asr: 'asrProvider', tts: 'ttsProvider', polish: 'polishProvider' }[id];
    const initial = { ...board.settings };
    const value = s.selected === 'off' && id !== 'polish' ? 'auto' : s.selected;
    const choices = s.options.filter(o => o.ready || o.cloud || o.id === value || o.id === 'whisper-cpp');
    const scope = 'voice-configure:' + id;
    const keyField = vendor => 'credential-' + vendor;
    const credentials = new Map();
    for (const option of choices) {
      if (!option.cloud || credentials.has(option.vendor)) continue;
      const matches = registry.filter(k => option.protocols.includes(k.protocol));
      credentials.set(option.vendor, {
        key: keyField(option.vendor), kind: 'select', label: t('apiKey'), required: true,
        value: matches.some(k => k.id === option.keyId) ? option.keyId : '',
        options: [{ value: '', label: t(matches.length ? 'chooseKey' : 'noKeys') },
          ...matches.map(k => ({ value: k.id, label: matches.some(other => other.id !== k.id && other.name === k.name)
            ? k.name + ' (' + k.id + ')' : k.name }))]
      });
    }
    const fields = [providerKey, ...Object.keys(parameters)].map(key => {
      const field = hlConfigField('plugin:voice', key);
      if (!field) return null;
      return { ...field, hidden: false, value: key === providerKey ? value : initial[key],
        ...(key === providerKey ? { options: choices.map(o => ({
          value: o.id, label: o.label, hint: field.options?.find(option => option.value === o.id)?.hint
        })) } : {}) };
    }).filter(Boolean);
    fields.splice(1, 0, ...credentials.values());
    const variants = { discriminator: providerKey, branches: choices.map(o => ({
      id: o.id, when: { properties: { [providerKey]: { const: o.id } } },
      fields: o.cloud ? [keyField(o.vendor), ...parametersFor(o.id)] : parametersFor(o.id)
    })) };
    const detail = { scope, stateKey: scope, steps: [], fields, variants, commitMode: 'external' };
    cfReset(scope);
    const popup = { title: t(id) + ' · ' + t('settings'), ok: t('save'), fields: [], on: () => {
      const values = cfValues(detail), settings = {};
      const selected = choices.find(o => o.id === values[providerKey]);
      const keyId = selected?.cloud ? values[keyField(selected.vendor)] : undefined;
      if (selected?.cloud && !keyId) throw Error(t('chooseKey'));
      for (const key of parametersFor(values[providerKey])) {
        const raw = values[key];
        if (String(raw ?? '') === String(initial[key])) continue;
        if (key === 'ttsRate' && (!Number.isFinite(raw) || raw < 0)) throw Error(t('rateError'));
        settings[key] = raw;
      }
      return change('service', { service: id, id: values[providerKey], settings, keyId });
    } };
    Object.defineProperty(popup, 'voiceConfigForm', { get: () => cfModel(detail) });
    Object.defineProperty(popup, 'needsKey', { get() {
      const provider = cfValues(detail)[providerKey];
      const selected = choices.find(o => o.id === provider);
      return selected?.cloud && credentials.get(selected.vendor).options.length === 1;
    } });
    popup.body = { type: 'box', blocks: [
      { type: 'component', use: 'configForm', props: '$.voiceConfigForm' },
      { type: 'button', label: t('addKey'), act: ui.key('addKey'), when: '$.needsKey' }
    ] };
    dismissConfiguration = ui.dialog(popup);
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
    if (appended && m?.from?.kind === 'person' && capture?.topic === m.topicId) capture.sent = true;
    if (!m || m.topicId !== currentTopic()) return;
    if (!enabled.autoRead || !enabled.tts || document.hidden || !document.hasFocus() || !m.id || seen.has(m.id) ||
      m.from?.kind !== 'member' || m.status !== 'completed' || !(m.gist || '').trim() || m.gist.trim() === 'NO_REPLY' ||
      !HL.members.some(x => x.id === m.from.id && x.kind === 'agent')) return;
    seen.add(m.id);
    queue.push({ mid: m.id, topic: m.topicId, gist: m.gist });
    if (!playing) playNext();
  }

  function paintWave(halo, wave) {
    halo.setAttribute('opacity', String(wave?.opacity || 0));
    for (const layer of halo.children) {
      if (wave?.path) layer.setAttribute('d', wave.path);
      else layer.removeAttribute('d');
    }
  }
  function mark() {
    const recording = capture?.phase === 'recording';
    if (recording) capture.halos = [];
    for (const el of document.querySelectorAll('[data-act="plugin:voice/mic"]')) {
      el.classList.toggle('on', recording);
      el.setAttribute('aria-pressed', String(recording));
      el.title = recording ? t('recording') : t('mic');
      el.setAttribute('aria-label', el.title);
      const halo = el.querySelector('[data-voice-halo]');
      if (!halo) continue;
      const svg = halo.ownerSVGElement;
      svg.style.overflow = recording ? 'visible' : '';
      if (recording) {
        const gradient = svg.querySelector('linearGradient');
        if (!gradient.id) gradient.id = 'voice-mic-' + crypto.randomUUID();
        halo.setAttribute('fill', 'url(#' + gradient.id + ')');
        capture.halos.push(halo);
      }
      paintWave(halo, recording ? capture.wave : undefined);
    }
  }
  function startMeter(r) {
    const samples = new Float32Array(r.analyser.fftSize);
    const levels = new Float32Array(waveDirections.length);
    const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
    function sampleLevel() {
      r.analyser.getFloatTimeDomainData(samples);
      const wave = sampleMicWave(samples, levels, reducedMotion.matches);
      if (r.wave && wave.path === r.wave.path && wave.opacity === r.wave.opacity) return;
      r.wave = wave;
      for (const halo of r.halos) paintWave(halo, wave);
    }
    sampleLevel();
    r.levelTimer = setInterval(sampleLevel, 50);
  }
  function position() {
    const topic = currentTopic();
    const reply = HU.floor?.mid || HU.floor?.thread || '';
    return { topic, draft: hlComposerDraft(), key: JSON.stringify([topic, reply, reply ? '' : HU.quote || '']) };
  }
  function samePosition(r) {
    const here = position();
    return r.key === here.key && r.draft === here.draft;
  }
  function canWrite(r) {
    return samePosition(r) && !r.moved && !r.sent && !r.draft.draft?.sending && !!document.getElementById(r.field);
  }
  function draftPreview(field) {
    return capture?.field === field && canWrite(capture) ? capture.partial || '' : '';
  }
  function showPartial({ id, text }) {
    if (capture?.id !== id || !canWrite(capture)) return;
    capture.partial = text;
    ui.refreshDraftPreview();
  }
  function release(r) {
    clearInterval(r.levelTimer);
    if (r.processor) { r.processor.onaudioprocess = null; r.processor.disconnect(); }
    r.source?.disconnect(); r.analyser?.disconnect(); r.silent?.disconnect();
    r.stream?.getTracks().forEach(track => track.stop());
    if (r.ctx && r.ctx.state !== 'closed') r.ctx.close().catch(() => {});
  }
  function closeSession(r) {
    if (r.id) fetch(r.url, { method: 'DELETE', keepalive: true }).catch(() => {});
  }
  function cancelCapture() {
    const r = capture;
    if (!r) return;
    capture = undefined;
    r.controller.abort();
    release(r);
    closeSession(r);
    mark();
    ui.refreshDraftPreview();
  }
  async function captureRequest(r, path, bytes, timeout) {
    const send = () => fetch(r.url + path, {
      method: 'POST',
      ...(bytes && { headers: { 'content-type': 'application/octet-stream' }, body: bytes }),
      signal: AbortSignal.any([ui.signal, r.controller.signal, AbortSignal.timeout(timeout)]),
    });
    let res;
    try { res = await send(); }
    catch (error) {
      if (r.controller.signal.aborted || ui.signal.aborted) throw error;
      res = await send();
    }
    return (await response(res)).json();
  }
  function collect(r, samples) {
    const size = samples.length * 2;
    if (r.bytes + size + 44 > 25 * 1024 ** 2) {
      finish().catch(ui.fail);
      return;
    }
    const pcm = new DataView(new ArrayBuffer(size));
    for (let i = 0; i < samples.length; i++) {
      const sample = Math.max(-1, Math.min(1, samples[i]));
      pcm.setInt16(i * 2, Math.round(sample * (sample < 0 ? 32768 : 32767)), true);
    }
    const seq = r.seq++;
    r.bytes += size;
    r.upload = r.upload.then(() => {
      if (capture === r && !r.uploadError) return captureRequest(r, '/chunk?seq=' + seq, pcm.buffer, 8000);
    }).catch(error => {
      r.uploadError = error;
      if (capture === r && r.phase === 'recording') finish().catch(ui.fail);
    });
  }
  async function record(field) {
    if (capture) return;
    const origin = position();
    if (!origin.topic || !origin.draft) { toast(t('noTopic')); return; }
    const r = capture = { ...origin, field, phase: 'starting', controller: new AbortController(),
      bytes: 0, seq: 0, upload: Promise.resolve() };
    try {
      if (!enabled.asr) { toast(t('asrOff')); return; }
      if (capture !== r) return;
      r.stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1 } });
      if (capture !== r || !canWrite(r)) return;
      const url = topicApi(r.topic, 'recordings');
      const { id, rate } = await ui.request('POST', url, {});
      r.id = id;
      r.url = url + '/' + id;
      if (capture !== r || !canWrite(r)) return;
      r.ctx = new AudioContext({ sampleRate: rate });
      r.source = r.ctx.createMediaStreamSource(r.stream);
      r.analyser = r.ctx.createAnalyser();
      r.analyser.fftSize = 1024;
      r.processor = r.ctx.createScriptProcessor(4096, 1, 1);
      r.silent = r.ctx.createGain(); r.silent.gain.value = 0;
      r.processor.onaudioprocess = e => {
        if (capture === r && r.phase === 'recording') collect(r, e.inputBuffer.getChannelData(0));
      };
      r.source.connect(r.analyser).connect(r.processor); r.processor.connect(r.silent); r.silent.connect(r.ctx.destination);
      if (r.ctx.state === 'suspended') await r.ctx.resume();
      if (capture !== r || !canWrite(r)) return;
      r.phase = 'recording';
      mark();
      startMeter(r);
      toast(t('recording'));
    } catch (error) {
      if (capture === r) {
        if (error.name === 'NotAllowedError') toast(t('noMic'));
        else ui.fail(error);
      }
    } finally {
      if (r.phase === 'starting') {
        if (capture === r) cancelCapture();
        else { release(r); closeSession(r); }
      }
    }
  }
  async function finish() {
    const r = capture;
    if (r?.phase !== 'recording') return;
    r.phase = 'finishing';
    release(r);
    mark();
    try {
      if (r.bytes) toast(t('transcribing'));
      await r.upload;
      if (capture !== r) return;
      const { path, transcript: result, error } = await captureRequest(r, '/finish', null, 360_000);
      if (capture !== r) return;
      let attachment, uploadError;
      if (path && canWrite(r)) {
        try { attachment = await ui.request('POST', topicApi(r.topic, 'recordings/' + r.id + '/attachment'), {}); }
        catch (e) { uploadError = e; }
      }
      if (capture !== r) return;
      capture = undefined;
      const write = canWrite(r);
      if (attachment && write) ui.addDraftAttachment(r.field, attachment);
      if (r.uploadError || error) { ui.fail(r.uploadError || Error(error)); return; }
      if (uploadError) ui.fail(uploadError);
      if (result?.warning) toast(result.warning);
      if (!result?.text.trim()) { toast(t('empty')); return; }
      if (write) {
        A.insert({ into: r.field, text: result.text });
      } else {
        ui.dialog({ title: t('retain'), fields: [{ id: 'voice-kept-text', label: t('mic'), value: result.text, area: true }],
          ok: t('copy'), on: () => navigator.clipboard.writeText(val('voice-kept-text') || result.text).catch(ui.fail) });
      }
    } catch (error) {
      if (capture === r) {
        closeSession(r);
        ui.fail(error);
      }
    } finally {
      if (capture === r) capture = undefined;
      ui.refreshDraftPreview();
    }
  }
  function visibility() { if (document.hidden) stopPlayback(); }
  document.addEventListener('visibilitychange', visibility);
  return {
    models: { panel },
    conditions: { asrOn: () => enabled.asr, ttsOn: () => enabled.tts },
    draftPreview,
    actions: {
      mic({ field }) {
        if (!draftSupport) { toast(t('refreshConsole')); return; }
        (capture?.phase === 'recording' ? finish() : record(field)).catch(ui.fail);
      },
      readAloud({ mid }) { manual(mid); },
      tab({ v }) { if (v && v !== tab) { tab = v; render(true); } },
      refresh: () => refresh(true), memberVoice: args => memberVoice(args).catch(ui.fail), testVoice, install, configure: args => configure(args).catch(ui.fail), editTerm,
      addKey() { dismissConfiguration?.(); A.hlGo({ a: '#keys' }); },
      toggle({ service: id }) {
        const s = service(id);
        if (!s.enabled && id !== 'polish' && !s.options.some(o => o.ready && o.id === s.resolved)) {
          if (s.options.some(o => o.ready && o.id !== 'auto')) configure({ service: id }).catch(ui.fail);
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
    events: { 'voice.settings.changed': settingsChanged, 'voice.recording.partial': showPartial,
      'message.appended': e => event(e, true), 'message.changed': event, 'turn.ended': event },
    update() {
      const id = currentTopic(), visible = shown();
      if (id !== topic) { topic = id; stopPlayback(); seen = new Set(); }
      if (capture && !samePosition(capture)) capture.moved = true;
      if (capture?.draft.draft?.sending) capture.sent = true;
      if (visible && !wasShown) { wasShown = true; refresh(); }
      if (!visible) wasShown = false;
      mark();
    },
    dispose() {
      clearTimeout(timer); stopPlayback();
      cancelCapture();
      document.removeEventListener('visibilitychange', visibility);
    },
  };
}
