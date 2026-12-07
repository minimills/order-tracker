import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { friendlyError } from './format'
import { usePermissions } from './permissions'
import { supabase } from './supabase'
import type { OptionItem, OptionListName } from './types'

/**
 * Lists where "Create “…”" in the dropdown makes sense (categories and kinds
 * that grow over time). Fixed business values (voltage, delivery equipment,
 * freight type, payment type) are only changed in Admin → Dropdown Lists.
 */
const CREATABLE: OptionListName[] = [
  'notice_category',
  'incoming_delivery_type',
  'proto_cost_category',
  'proto_log_kind',
  'proto_program',
  'machine_condition',
  'tax_region',
  'contact_language',
  'contact_tag',
]

/**
 * Loads one dropdown list from option_lists, in display order.
 * Archived values are left out unless `keepValue` is one of them
 * (so a record still shows the value it already has).
 * `create` adds a value to the end of the list; it is only given for the
 * lists above and to people allowed to edit Admin → Dropdown Lists (the
 * database checks the same, can_admin('dropdowns')).
 */
export function useOptionList(listName: OptionListName, keepValue?: string | null) {
  const { can } = usePermissions()
  const [items, setItems] = useState<OptionItem[]>([])
  const [loading, setLoading] = useState(true)
  const [version, setVersion] = useState(0)

  useEffect(() => {
    if (!supabase) return
    let cancelled = false
    supabase
      .from('option_lists')
      .select('id, list_name, value, sort_order, locked, archived')
      .eq('list_name', listName)
      .order('sort_order')
      .order('value')
      .then(({ data }) => {
        if (cancelled) return
        setItems((data as OptionItem[]) ?? [])
        setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [listName, version])

  async function create(text: string): Promise<string | undefined> {
    const value = text.trim()
    if (!supabase || !value) return
    const existing = items.find((o) => o.value.toLowerCase() === value.toLowerCase())
    if (existing) return existing.value
    const sort = Math.max(0, ...items.map((o) => o.sort_order ?? 0)) + 1
    const { error } = await supabase.from('option_lists').insert({ list_name: listName, value, sort_order: sort })
    if (error) {
      toast.error(friendlyError(error))
      return
    }
    setItems((list) => [...list, { id: `new-${value}`, list_name: listName, value, sort_order: sort, locked: false, archived: false } as OptionItem])
    setVersion((v) => v + 1)
    toast.success(`"${value}" added to the list.`)
    return value
  }

  const visible = items.filter((o) => !o.archived || o.value === keepValue)
  return {
    options: visible.map((o) => o.value),
    loading,
    create: CREATABLE.includes(listName) && can('admin.dropdowns', 'edit') ? create : undefined,
  }
}
