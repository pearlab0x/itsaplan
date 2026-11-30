import { ArrowRight } from 'lucide-react';
import { useTranslations } from 'next-intl';
import type { Column } from '@/lib/api/endpoints/columns';
import { Pill } from '@/components/common/fields/Pill';
import PopoverPick from '@/components/common/fields/PopoverPick';
import { StateIcon } from '@/features/issue/components/shared/IssueIcons';

// The states an issue in `column` may move to next: the column's part of the project's
// workflow. null allows every move; ticking states limits the moves to them.
export default function SettingsNextStatesField({
  column,
  columns,
  value,
  onChange,
}: {
  column: Column;
  columns: Column[];
  value: number[] | null;
  onChange: (next: number[] | null) => void;
}) {
  const t = useTranslations('settings.states.transitions');
  const others = columns.filter((c) => c.id !== column.id);
  const names = others.filter((c) => value?.includes(c.id)).map((c) => c.name);
  const toggle = (id: number) => {
    const list = value ?? [];
    onChange(list.includes(id) ? list.filter((next) => next !== id) : [...list, id]);
  };

  return (
    <PopoverPick
      closeOnSelect={false}
      contentClassName="w-64"
      trigger={
        <Pill active={value != null}>
          <ArrowRight />
          <span className="truncate">
            {value == null ? t('any') : names.length > 0 ? names.join(', ') : t('none')}
          </span>
        </Pill>
      }
      inputPlaceholder={t('placeholder')}
      items={[
        {
          key: 'any',
          search: t('any'),
          icon: <ArrowRight />,
          label: t('any'),
          selected: value == null,
          onSelect: () => onChange(null),
        },
      ]}
      groups={[
        {
          heading: t('heading'),
          items: others.map((c) => ({
            key: String(c.id),
            search: c.name,
            icon: <StateIcon stateType={c.stateType} color={c.color} className="size-3.5" />,
            label: c.name,
            selected: value?.includes(c.id) ?? false,
            onSelect: () => toggle(c.id),
          })),
        },
      ]}
    />
  );
}
