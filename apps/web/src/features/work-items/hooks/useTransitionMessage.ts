'use client';

import { useTranslations } from 'next-intl';

// Why a card cannot enter a column: the project's workflow does not lead there from
// where the card is. Names the column, so the reader knows which move was refused.
export function useTransitionMessage() {
  const t = useTranslations('workItems');
  return (column: string) => t('transition.notAllowed', { column });
}
