import type { ChipGroup, PlaceholderTargets } from '../../lib/placeholders'

/**
 * The placeholders a text may use, as buttons: selecting one types it where
 * the cursor is in the last box used (the subject or the message), or in
 * `fallback`. They are filled in when the email is sent.
 */
/* @layout-helper */
export default function PlaceholderChips({ groups, targets, fallback, note }: { groups: ChipGroup[]; targets: PlaceholderTargets; fallback?: string; note?: string }) {
  return (
    <div className="space-y-1.5 text-xs" data-print="hide">
      <p className="text-slate-500">{note ?? 'Select a placeholder to add it where the cursor is. It is filled in when the email is sent.'}</p>
      {groups
        .filter((g) => g.items.length)
        .map((g) => (
          <div key={g.title} className="flex flex-wrap items-center gap-1.5">
            <span className="font-medium text-slate-600">{g.title}:</span>
            {g.items.map((c) => (
              <button
                key={c.key}
                type="button"
                title={`${c.label}: adds {${c.key}}`}
                // Keeps the cursor in the box the chip goes into.
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => targets.insert(`{${c.key}}`, fallback)}
                className="rounded-full border border-blue-200 bg-blue-50 px-2 py-0.5 font-mono text-[0.6875rem] text-blue-800 hover:bg-blue-100"
              >
                {`{${c.key}}`}
              </button>
            ))}
          </div>
        ))}
    </div>
  )
}
