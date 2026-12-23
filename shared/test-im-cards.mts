import type { Services } from 'hostlet/sdk';

/** Exercise both a named review and an owner card that opens to signers before the queue drains. */
export function signingCards(cards: Services['cards'], topicId: string, by: string, signer: string) {
  const request = {
    topicId, from: { kind: 'member' as const, id: by }, replyTo: null,
    card: {
      kind: 'approval.review', by, title: '会签验收',
      items: [{ fields: [{ label: '目标', value: '候选提交' }], code: { label: 'JSON', text: '{"private":"payload"}' } }],
    },
  };
  const quorum = { need: 1, who: [signer], openedAt: Date.now() };
  const named = cards.send({ ...request, card: { ...request.card, quorum } });
  const delayed = cards.send({ ...request, card: { ...request.card, title: '延后会签验收', quorum: { need: 1, who: [] } } });
  const opened = cards.update(delayed.id, { quorum });
  return {
    ids: [named.id, delayed.id],
    block() {
      for (const message of [named, opened]) {
        const card = message.parts[0];
        if (card?.type !== 'card') throw new Error('Missing test approval');
        cards.answer(message.id, signer, { rev: card.rev, approved: false, text: '请机主决定' });
      }
    },
  };
}
