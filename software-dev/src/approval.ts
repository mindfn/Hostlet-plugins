import { OWNER_ID } from 'hostlet/sdk';
import type { Caller, Cards } from 'hostlet/sdk';

/** During replay the answer has been written, but the operation has not reported its outcome yet.
 * A quorum identifies its own card. The owner's ID alone never identifies one. */
export function originalApproval(cards: Cards, caller: Caller & { approvalCard?: string }) {
  const { member, topicId, approved, approvalCard } = caller;
  if (!member || !topicId || !approved) return;
  const id = approved.startsWith('card:') ? approved.slice('card:'.length) : approvalCard;
  if (!id || (approvalCard !== undefined && approvalCard !== id)) return;
  const message = cards.get(id);
  if (message?.topicId !== topicId) return;
  const card = message.parts.find((part) => part.type === 'card');
  if (card?.kind !== 'approval' || card.by !== member.id || card.state !== 'answered'
      || !card.answer?.approved || card.outcome) return;
  if (card.answer.via === 'quorum' ? approved !== 'card:' + id
      : approved !== OWNER_ID || card.answer.by !== OWNER_ID) return;
  return { id, card };
}
