import { useCallback } from 'react'
import { supabase } from './supabase'
import type { Department } from './types'
import { queryClient, useLiveQuery } from './live'

async function loadDepartments(): Promise<Department[]> {
  if (!supabase) return []
  const { data, error } = await supabase
    .from('departments')
    .select('id, name, sort_order, default_permissions, archived, manager_email, department_managers(user_email, added_at)')
    .order('sort_order')
    .order('name')
  if (error) throw error
  type Row = Department & { department_managers?: { user_email: string; added_at: string }[] }
  return ((data as Row[]) ?? []).map(({ department_managers, ...d }) => ({
    ...d,
    managers: [...(department_managers ?? [])].sort((a, b) => a.added_at.localeCompare(b.added_at)).map((m) => m.user_email),
  }))
}

/** All departments in display order (archived ones too; filter with `.archived`). One shared copy, kept up to date live. */
export function useDepartments() {
  const q = useLiveQuery(['departments'], ['departments', 'department_managers'], loadDepartments)
  const reload = useCallback(() => queryClient.invalidateQueries({ queryKey: ['departments'] }), [])
  return { departments: q.data ?? [], loading: q.isPending, reload }
}
