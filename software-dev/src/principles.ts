/** Standing engineering principles for topics where collaborative development is switched on. */
export const principles = {
  zh: [
    '工程原则（协作开发主题）：',
    '- 单一归属：数据和决策只在源头维护一处；不为消费方省事跨模块拷字段、造组合接口或塞进无关全局配置。',
    '- 减法优先：加字段、状态、协议、配置或兼容层前，先看能否复用现有原语或删掉旧逻辑；不改落盘格式的改动直接改到位，不留双轨。',
    '- 旧代码不是规范：相邻写法违背上面两条时，先指出并简化，不照抄。',
    '- 按真实规模：多主题、长历史下不做无分页、无判重、无范围裁剪的全量拉取或广播；性能与体验问题先实测定位再归因。',
    '- 涉及新机制、跨模块数据形状或通道协议时，动代码前先写一页纸（边界、复用什么、不做什么）给跨系列看；小修直接做。',
  ].join('\n'),
  en: [
    'Engineering principles (collaborative development topics):',
    '- Single ownership: keep each piece of data or decision at its source, once; do not copy fields across modules, build combined interfaces or stuff unrelated global config just to ease a consumer.',
    '- Subtract first: before adding a field, state, protocol, setting or compatibility layer, check whether an existing primitive or deleting old logic solves it; changes that do not touch on-disk formats go straight to the end state, no dual paths.',
    '- Old code is not the spec: when neighbouring code breaks the two rules above, point it out and simplify instead of copying it.',
    '- Real scale: with many topics and long histories, avoid full fetches or broadcasts without paging, dedup or scoping; measure before attributing performance or UX problems.',
    '- For new mechanisms, cross-module data shapes or channel protocols, write a one-page note (boundaries, what is reused, what is not done) for cross-family review before coding; small fixes go straight in.',
  ].join('\n'),
};

/** Nothing for topics where the plugin is switched off, so their prompt and fingerprint stay untouched. */
export const principlesFor = (enabled: boolean, lang: string | undefined) =>
  !enabled ? undefined : lang === 'en' ? principles.en : principles.zh;
