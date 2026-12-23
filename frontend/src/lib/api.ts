const BASE = '/api'

export type AppConfig = { mode: 'selfhosted' | 'saas'; umami: { src: string; websiteId: string } | null }
export type Activity = { id: number; name: string; room_token?: string; expires_at?: string; created_at: string }
export type CreatedRoom = Activity & { mail_queued: boolean }
export type Participant = { id: number; activity_id: number; name: string }
export type Expense = { id: number; activity_id: number; paid_by: number; paid_by_name: string; amount: number; description: string; created_at: string }
export type Balance = { id: number; name: string; paid: number; share: number; net: number }
export type Settlement = { from: string; to: string; amount: number }
export type Balances = { balances: Balance[]; settlements: Settlement[]; total: number }
export type AdminActivity = Activity & { participant_count: number; expense_count: number; total: number }

export class AuthError extends Error {}

export class ApiError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

// Im saas-Modus identifiziert der Room-Token die aktive Gruppe gegenüber dem
// Backend (siehe requireRoomToken in backend/src/index.ts).
let roomToken: string | null = null
export function setRoomToken(token: string | null) {
  roomToken = token
}

// Fehlerantworten des Backends haben die Form { "error": "<deutsche Meldung>" }
export function errorMessage(body: string): string {
  try {
    const parsed: unknown = JSON.parse(body)
    if (parsed && typeof parsed === 'object' && typeof (parsed as { error?: unknown }).error === 'string') {
      return (parsed as { error: string }).error
    }
  } catch {}
  return body
}

async function req<T>(path: string, options?: RequestInit): Promise<T> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (roomToken) headers['X-Room-Token'] = roomToken
  const res = await fetch(BASE + path, {
    headers,
    credentials: 'include',
    ...options,
  })
  if (res.status === 401) throw new AuthError('Nicht eingeloggt')
  if (!res.ok) throw new ApiError(res.status, errorMessage(await res.text()))
  return res.json()
}

export const api = {
  config: {
    get: () => req<AppConfig>('/config'),
  },
  auth: {
    login:  (password: string) => req<void>('/login',  { method: 'POST', body: JSON.stringify({ password }) }),
    logout: ()                 => req<void>('/logout', { method: 'POST' }),
  },
  rooms: {
    create: (name: string, email?: string) => req<CreatedRoom>('/rooms', { method: 'POST', body: JSON.stringify({ name, email }) }),
    get:    (token: string) => req<Activity>(`/rooms/${token}`),
  },
  activities: {
    list:   ()             => req<Activity[]>('/activities'),
    create: (name: string) => req<Activity>('/activities',     { method: 'POST',   body: JSON.stringify({ name }) }),
    delete: (id: number)   => req<void>(`/activities/${id}`,   { method: 'DELETE' }),
  },
  participants: {
    list:   (activityId: number)               => req<Participant[]>(`/activities/${activityId}/participants`),
    create: (activityId: number, name: string) => req<Participant>(`/activities/${activityId}/participants`, { method: 'POST', body: JSON.stringify({ name }) }),
    delete: (id: number)                       => req<void>(`/participants/${id}`, { method: 'DELETE' }),
  },
  expenses: {
    list:   (activityId: number)                                                    => req<Expense[]>(`/activities/${activityId}/expenses`),
    create: (activityId: number, paid_by: number, amount: number, description: string) =>
      req<Expense>(`/activities/${activityId}/expenses`, { method: 'POST', body: JSON.stringify({ paid_by, amount, description }) }),
    delete: (id: number) => req<void>(`/expenses/${id}`, { method: 'DELETE' }),
  },
  balances: {
    get: (activityId: number) => req<Balances>(`/activities/${activityId}/balances`),
  },
  admin: {
    login:  (password: string) => req<void>('/admin/login',  { method: 'POST', body: JSON.stringify({ password }) }),
    logout: ()                 => req<void>('/admin/logout', { method: 'POST' }),
    activities: {
      list:   ()           => req<AdminActivity[]>('/admin/activities'),
      delete: (id: number) => req<void>(`/admin/activities/${id}`, { method: 'DELETE' }),
    },
  },
}
